"use strict";
/* Rail transit API + static hosting.
 *
 *   GET  /api/health
 *   GET  /api/meta                         snapshot info (dates, counts, source)
 *   GET  /api/geo                          region list (admin areas)
 *   GET  /api/origins?q=                   city search (by city, province, station name)
 *   GET  /api/origin?city=&station=&limit=&date=&kind=&sort=&view=&q=
 *   GET  /api/stations/:stopId             station info + trips arriving here
 *   POST /api/admin/update                 trigger data update (ADMIN_TOKEN)
 *   GET  /api/admin/status                 job status (ADMIN_TOKEN)
 *
 *   static: /            -> web/  (H5 page)
 *           /data/:key    -> local file storage (when local storage is used)
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const url = require("url");
const { config, ensureDirs } = require("./lib/config");
const { createStorage } = require("./lib/storage");
const { createMeta } = require("./lib/meta");
const { createDataset } = require("./lib/dataset");
const core = require("./lib/query_core");

/* Fixed railway base network (from the upstream lines list, mapped to GTFS stop ids).
 * Loaded once at startup; independent of date / time filters. */
let RAIL_LINES = null;
let RAIL_SEGMENTS = null;
function loadRailLines() {
  if (RAIL_LINES) return;
  const f = path.join(__dirname, "data", "rail-lines.json");
  if (!fs.existsSync(f)) { RAIL_LINES = { lines: {}, coords: {}, segments: [] }; RAIL_SEGMENTS = []; return; }
  const d = JSON.parse(fs.readFileSync(f, "utf8"));
  const st = d.stations || {};
  const coords = d.coords || {};
  for (const [sid, stn] of Object.entries(st)) coords[sid] = [stn[1], stn[2]];
  RAIL_LINES = { lines: d.lines || {}, coords };
  RAIL_SEGMENTS = d.segments || [];
}

ensureDirs();
const storage = createStorage();
const meta = createMeta();
const dataset = createDataset(storage, meta);

/* coords of every station in the snapshot, for origin markers and station lists */
function stationIndex(snapshot) {
  return snapshot.stations || {};
}

/** Pick the main origin station of a city: prefer "X"/"X站"-like names (same as city name), then the busiest. */
function pickOrigin(snapshot, cityId, cityName) {
  const candidates = Object.keys(snapshot.station_city).filter((sid) => snapshot.station_city[sid] === cityId);
  const count = (sid) => (snapshot.__byOrigin.get(sid) || []).length;
  const name = (sid) => snapshot.stations[sid][0];
  return candidates.slice().sort((a, b) => {
    const na = name(a) === cityName ? 1 : name(a).startsWith(cityName) ? 0.5 : 0;
    const nb = name(b) === cityName ? 1 : name(b).startsWith(cityName) ? 0.5 : 0;
    return nb - na || count(b) - count(a) || a.localeCompare(b);
  })[0] || "";
}

function originSearch(geo, snapshot, q, limit = 14) {
  const query = core.normalizeQuery(q);
  const geoById = new Map(geo.cities.map((c) => [c.id, c]));
  const stationHits = new Map(); // cityId -> [station names]
  const names = new Map();
  const touch = (cityId) => {
    if (!names.has(cityId) && geoById.has(cityId)) {
      const c = geoById.get(cityId);
      names.set(cityId, { id: c.id, name: c.name, province: c.province, coords: c.coords, districts: c.districts || [], stations: [] });
    }
    return names.get(cityId);
  };
  // cities that can be origins: present in snapshot cities
  const usable = new Set(Object.keys(snapshot.cities || {}));
  const usableGeo = geo.cities.filter((c) => usable.has(c.id));
  if (!query) {
    // default list: major cities by departure count
    const counts = new Map();
    for (const sid of Object.keys(snapshot.station_city)) {
      const cid = snapshot.station_city[sid];
      counts.set(cid, (counts.get(cid) || 0) + (snapshot.__byOrigin.get(sid) || []).length);
    }
    return { cities: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id]) => touch(id)).filter(Boolean) };
  }
  // 1) station name first (more precise), 2) city name, 3) province name
  for (const sid of Object.keys(snapshot.stations)) {
    const st = snapshot.stations[sid];
    if (!st[0].includes(query)) continue;
    const cid = snapshot.station_city[sid];
    if (!cid) continue;
    // station matches: show the station's city (not municipality districts)
    const cityCid = cid;
    const item = touch(cityCid);
    if (!item) continue;
    if (item.stations.length < 5 && !item.stations.includes(st[0])) item.stations.push(st[0]);
  }
  for (const c of usableGeo) {
    if (c.name.includes(query)) touch(c.id);
  }
  const result = [...names.values()];
  const provinceHits = usableGeo.filter((c) => c.province.includes(query) && !names.has(c.id));
  if (provinceHits.length) {
    const counts = new Map();
    for (const sid of Object.keys(snapshot.station_city)) {
      const cid = snapshot.station_city[sid];
      counts.set(cid, (counts.get(cid) || 0) + (snapshot.__byOrigin.get(sid) || []).length);
    }
    provinceHits.sort((a, b) => (counts.get(b.id) || 0) - (counts.get(a.id) || 0));
    for (const c of provinceHits.slice(0, 8)) { const item = touch(c.id); if (item) result.push(item); }
  }
  return { cities: result.slice(0, limit) };
}

function parseLimit(v) {
  if (v === "180-only") return "180-only";
  return ["60", "120", "180"].includes(String(v)) ? String(v) : "180";
}

const lineCache = new Map();

/** Same rectangle the H5 map frames for a given origin city. */
function viewRectFor(snapshot, originStop) {
  const city = snapshot.station_city[originStop] || "";
  if (city === "130100") return [103, 28, 128, 44];
  return [73, 18, 135, 53.6];
}

/** Fixed railway base network for a given origin: rail lines from the
 * upstream line list mapped to GTFS stop ids, cropped to the map view.
 * Returns {lines: [[stationIds...], ...], coords: {sid:[lon,lat]}}. */
function lineNearOrigin(seq, originStop) {
  // stations of `seq` on both sides of the origin, up to 3 on each side
  const i = seq.indexOf(originStop);
  if (i < 0) return seq.slice(0, 6);
  return seq.slice(Math.max(0, i - 3), i + 4);
}
/** A conventional line is a duplicate of a high-speed corridor when its
 * station names (minus the 东/西/南/北 suffix) match high-speed stations. */
function overlapsHsNear(stations, hsStations) {
  if (!stations.length) return false;
  let hits = 0;
  for (const sid of stations) {
    if (hsStations.has(sid)) { hits++; continue; }
    const nm = (RAIL_LINES.names && RAIL_LINES.names[sid]) || "";
    if (!nm) continue;
    const base = nm.replace(/[东西南北]$/, "");
    // any high-speed station with the same base name nearby?
    for (const h of hsStations) {
      const hn = (RAIL_LINES.names && RAIL_LINES.names[h]) || "";
      if (!hn) continue;
      if (hn === base || hn.replace(/[东西南北]$/, "") === base) { hits++; break; }
    }
  }
  return hits >= Math.min(3, stations.length);
}

function networkLines(snapshot, originStop) {
  const cacheKey = (snapshot.__meta ? snapshot.__meta.id : "") + "|" + originStop;
  if (lineCache.has(cacheKey)) return lineCache.get(cacheKey);
  loadRailLines();
  const snapCoords = {};
  for (const [sid, v] of Object.entries(snapshot.stations || {})) snapCoords[sid] = [v[1], v[2]];
  const coordOf = (sid) => RAIL_LINES.coords[sid] || snapCoords[sid];

  // 3-hour circle = stations reachable by a direct G/D/C ride from the origin
  // within the snapshot's time limit (independent of date/time filters).
  const reachable = new Set([originStop]);
  for (const r of snapshot.__byOrigin.get(originStop) || []) {
    if (r[2] > 0 && r[2] <= snapshot.__max) reachable.add(r[1]);
  }

  // A track section is part of the corridor when it lies on one of the
  // curated rail lines (real station order), at least one endpoint is inside
  // the circle, and the section is not "leaping" over a reachable station that
  // the line itself passes through (no cross-station straight lines).
  const segments = [];
  const seenSeg = new Set();
  const coords = {};
  const inCircle = (sid) => reachable.has(sid);
  const addSeg = (a, b) => {
    if (a === b) return false;
    const k = a < b ? a + "|" + b : b + "|" + a;
    if (seenSeg.has(k)) return false;
    const ca = coordOf(a), cb = coordOf(b);
    if (!ca || !cb) return false;
    seenSeg.add(k);
    segments.push([a, b]);
    if (!coords[a]) coords[a] = ca;
    if (!coords[b]) coords[b] = cb;
    return true;
  };
  // High-speed corridors carry the 3-hour story; conventional lines are shown
  // only when they add a connection the high-speed network does not already
  // make (conventional-only stations, e.g. 普速 邢台/邯郸 next to 邢台东/邯郸东
  // are the old alignment of the same corridor and were showing as a second
  // line). Build the high-speed sub-graph first, then add a conventional
  // section only if both its endpoints are outside the high-speed network.
  if (!RAIL_LINES.hsStations) {
    const hs = new Set();
    for (const [name, seq] of Object.entries(RAIL_LINES.lines)) {
      if (/高速线|客专|城际|高铁|客运专线/.test(name)) seq.forEach((sid) => hs.add(sid));
    }
    RAIL_LINES.hsStations = hs;
  }
  const isHS = /高速线|客专|城际|高铁|客运专线/;
  const lines = [];
  const addLine = (seq) => {
    if (!(seq.length >= 2)) return;
    const kept = [];
    for (let i = 0; i < seq.length - 1; i++) {
      const a = seq[i], b = seq[i + 1];
      if (!(inCircle(a) || inCircle(b))) continue;
      if (addSeg(a, b)) { if (!kept.includes(a)) kept.push(a); if (!kept.includes(b)) kept.push(b); }
    }
    if (kept.length >= 2) lines.push(kept);
  };
  for (const [name, seq] of Object.entries(RAIL_LINES.lines)) if (isHS.test(name)) addLine(seq);
  // Conventional lines: only add a section when BOTH endpoints are outside
  // the high-speed network (new connections only). Sections touching a
  // high-speed station are the old parallel alignment (e.g. 京广线 邢台/邯郸
  // next to 京广高速线 邢台东/邯郸东) and must not be drawn a second time.
  // Conventional lines: skip any line that parallels a high-speed corridor —
  // detected by line NAME (京广线 vs 京广高速线, 京沪线 vs 京沪高速线, 石太线 vs
  // 石太客专线, 石德线 vs 石济客专线 …): strip the line-type suffix from both
  // and compare the corridor prefix. Remaining conventional lines only add
  // sections whose endpoints are outside the high-speed network.
  const hsStations = RAIL_LINES.hsStations;
  const namesLikeHs = (sid) => {
    if (hsStations.has(sid)) return true;
    const nm = (RAIL_LINES.names && RAIL_LINES.names[sid]) || "";
    if (!nm) return false;
    const base = nm.replace(/[东西南北]$/, "");
    for (const h of hsStations) {
      const hn = (RAIL_LINES.names && RAIL_LINES.names[h]) || "";
      if (hn && (hn === base || hn.replace(/[东西南北]$/, "") === base)) return true;
    }
    return false;
  };
  const corridorOf = (name) => name
    .replace(/(高速线|客运专线|客专线|城际线|线)$/, "")
    .replace(/(京沈段|京哈段|赣深段|武宜段|常长段|渝常段|绍台段|梅龙段|西吴段|南玉段|牡佳段|沪宁沿江)$/, "");
  if (!RAIL_LINES.hsCorridors) {
    const corridors = new Set();
    for (const name of Object.keys(RAIL_LINES.lines)) {
      if (isHS.test(name)) corridors.add(corridorOf(name));
    }
    RAIL_LINES.hsCorridors = corridors;
  }
  for (const [name, seq] of Object.entries(RAIL_LINES.lines)) {
    if (isHS.test(name)) continue;
    if (RAIL_LINES.hsCorridors.has(corridorOf(name))) continue; // old alignment of an HS corridor
    // belt and braces: if the line shares a long stretch of stations with a
    // high-speed corridor around this origin, it is the same corridor again
    // (e.g. 京广线 邢台/邯郸 duplicates 京广高速线 邢台东/邯郸东)
    if (overlapsHsNear(lineNearOrigin(seq, originStop), hsStations)) continue;
    const kept = [];
    for (let i = 0; i < seq.length - 1; i++) {
      const a = seq[i], b = seq[i + 1];
      if (!(inCircle(a) || inCircle(b))) continue;
      if (hsStations.has(a) || hsStations.has(b)) continue;
      if (addSeg(a, b)) { if (!kept.includes(a)) kept.push(a); if (!kept.includes(b)) kept.push(b); }
    }
    if (kept.length >= 2) lines.push(kept);
  }
  // Some trains serve a station that is not listed on the curated line
  // (e.g. through-running on a different corridor). Add exactly the
  // consecutive stop pairs of the trains that actually connect origin ->
  // reachable station, so a corridor can be followed end to end without ever
  // drawing a straight line between two non-adjacent stops.
  const chains = snapshot.__linesIndex || new Map();
  const activeKeys = new Set();
  for (const r of snapshot.__byOrigin.get(originStop) || []) {
    if (r[2] > 0 && r[2] <= snapshot.__max) activeKeys.add(r[3] + "|" + r[4]);
  }
  // Build an adjacency of real consecutive stops per line from the curated
  // station order (what stations actually sit next to each other).
  const adj = new Map();
  const adjKey = (a, b) => (a < b ? a + "|" + b : b + "|" + a);
  const adjSet = new Set();
  for (const [name, seq] of Object.entries(RAIL_LINES.lines)) {
    for (let i = 0; i < seq.length - 1; i++) {
      const k = adjKey(seq[i], seq[i + 1]);
      if (adjSet.has(k)) continue;
      adjSet.add(k);
      if (!adj.has(seq[i])) adj.set(seq[i], []);
      if (!adj.has(seq[i + 1])) adj.set(seq[i + 1], []);
      adj.get(seq[i]).push(seq[i + 1]);
      adj.get(seq[i + 1]).push(seq[i]);
    }
  }
  // Prefer the high-speed network when routing between two stops of a train:
  // a train stopping at a conventional station (e.g. D89 石家庄→邢台→邯郸 on
  // the old 京广线) must not pull the conventional alignment onto the map when
  // the high-speed corridor already connects both ends (石家庄→高邑西→邢台东→邯郸东).
  // BFS: high-speed edges first; conventional edges only used when no HS path exists.
  const hsAdj = new Map();
  for (const [name, seq] of Object.entries(RAIL_LINES.lines)) {
    if (!isHS.test(name)) continue;
    for (let i = 0; i < seq.length - 1; i++) {
      const a = seq[i], b = seq[i + 1];
      if (!hsAdj.has(a)) hsAdj.set(a, []);
      if (!hsAdj.has(b)) hsAdj.set(b, []);
      hsAdj.get(a).push(b); hsAdj.get(b).push(a);
    }
  }
  const bfsOn = (graph, from, to) => {
    const prev = new Map([[from, null]]);
    const q = [from];
    while (q.length) {
      const cur = q.shift();
      if (cur === to) break;
      for (const n of graph.get(cur) || []) {
        if (prev.has(n)) continue;
        prev.set(n, cur);
        q.push(n);
      }
    }
    if (!prev.has(to)) return null;
    const path = [];
    for (let cur = to; cur !== null; cur = prev.get(cur)) path.push(cur);
    return path.reverse();
  };
  const bfs = (from, to) => bfsOn(hsAdj, from, to) || bfsOn(adj, from, to);
  const drawn = new Set(segments.map(([a, b]) => adjKey(a, b)));
  for (const key of activeKeys) {
    const ch = chains.get(key);
    if (!ch) continue;
    const idx = ch.findIndex(([sid]) => sid === originStop);
    if (idx < 0) continue;
    for (let i = idx; i < ch.length - 1; i++) {
      const a = ch[i][0], b = ch[i + 1][0];
      const inA = inCircle(a), inB = inCircle(b);
      // A consecutive stop pair of a train: use the real curated-line route
      // between the two stations when they are not adjacent on it (the train
      // simply does not stop at the stations in between) — never a straight
      // line across the map.
      if (inA || inB) {
        // A train stop at a CONVENTIONAL-only station (e.g. D89 石家庄→邢台/邯郸
        // on old 京广线) that sits next to the same high-speed corridor must
        // not pull the old alignment onto the map: if the HS network already
        // connects the two ends, route along HS and ignore this detour.
        const hsOnlyA = hsStations.has(a) || !namesLikeHs(a);
        const hsOnlyB = hsStations.has(b) || !namesLikeHs(b);
        const useHsRoute = !adjSet.has(adjKey(a, b)) || !(hsStations.has(a) && hsStations.has(b));
        const hsPath = (hsStations.has(a) || hsStations.has(b)) ? (bfsOn(hsAdj, a, b) || bfsOn(hsAdj, b, a)) : null;
        if (!hsStations.has(a) && !hsStations.has(b) && !hsPath) {
          // both ends are conventional-only stations: keep (pure old line)
          if (adjSet.has(adjKey(a, b))) { if (!drawn.has(adjKey(a, b))) { addSeg(a, b); drawn.add(adjKey(a, b)); } }
        } else if (hsPath && hsPath.length >= 2 && (hsStations.has(a) || hsStations.has(b))) {
          // one end is on the HS network: follow the HS corridor, never the old line
          for (let j = 0; j < hsPath.length - 1; j++) {
            const pa = hsPath[j], pb = hsPath[j + 1];
            if (!drawn.has(adjKey(pa, pb)) && (hsStations.has(pa) && hsStations.has(pb))) { addSeg(pa, pb); drawn.add(adjKey(pa, pb)); }
          }
        } else if (adjSet.has(adjKey(a, b))) {
          // Adjacent on some (possibly conventional) line. If the pair is the
          // same corridor as a high-speed station (普速 邢台 next to 邢台东),
          // skip it — it is the old alignment, not a new connection.
          if (namesLikeHs(a) && namesLikeHs(b) && !(hsStations.has(a) && hsStations.has(b))) {
            // conventional-only pair duplicating an HS corridor: ignore
          } else if (!drawn.has(adjKey(a, b))) { addSeg(a, b); drawn.add(adjKey(a, b)); }
        } else {
          // The two stops are not adjacent on any curated rail line: route via the
          // high-speed network if possible; a route found only on old
          // conventional lines (e.g. 北京丰台→石家庄 普速 京广线) is not a
          // corridor of the 3-hour circle and must not be drawn.
          const path = bfsOn(hsAdj, a, b) || bfsOn(hsAdj, b, a);
          if (path && path.length >= 2) {
            for (let j = 0; j < path.length - 1; j++) {
              const pa = path[j], pb = path[j + 1];
              if (!drawn.has(adjKey(pa, pb)) && hsStations.has(pa) && hsStations.has(pb)) { addSeg(pa, pb); drawn.add(adjKey(pa, pb)); }
            }
          } else {
            // fall back: only draw if the two stations are within a short
            // distance (unknown section, e.g. brand-new station)
            const ca = coordOf(a), cb = coordOf(b);
            if (ca && cb) {
              const dx = (ca[0] - cb[0]) * Math.cos(((ca[1] + cb[1]) / 2) * Math.PI / 180);
              const dy = ca[1] - cb[1];
              if (Math.sqrt(dx * dx + dy * dy) * 111 < 60) { addSeg(a, b); drawn.add(adjKey(a, b)); }
            }
          }
        }
      }
      if (inB && !inA) break;
    }
  }

  const names = {};
  const cityOf = {};
  for (const sid of Object.keys(coords)) {
    const a = RAIL_LINES.names && RAIL_LINES.names[sid];
    const b = snapshot.stations[sid];
    const nm = (a && a !== sid ? a : "") || (b && b[0] !== sid ? b[0] : "");
    if (nm && /[\u4e00-\u9fff]/.test(nm)) names[sid] = nm;
    cityOf[sid] = snapshot.station_city[sid] || "";
  }
  // Prune dangling fragments: a station that is not reachable in the 3-hour
  // circle should not show up as a leaf hanging off the corridor (e.g. the
  // old 京广线 邢台/邯郸 remnants). Keep only sections on a path that contains
  // at least one circle station or the origin.
  {
    const g = new Map();
    const gk = (a, b) => (a < b ? a + "|" + b : b + "|" + a);
    for (const [a, b] of segments) {
      if (!g.has(a)) g.set(a, []);
      if (!g.has(b)) g.set(b, []);
      g.get(a).push(b); g.get(b).push(a);
    }
    // leaf-stripping: repeatedly remove endpoints (degree 1) that are not in
    // the circle; keep everything that remains.
    let changed = true;
    const dead = new Set();
    while (changed) {
      changed = false;
      for (const [node, nb] of g) {
        if (dead.has(node)) continue;
        const live = nb.filter((x) => !dead.has(x));
        if (live.length <= 1 && !inCircle(node)) {
          dead.add(node); changed = true;
        }
      }
    }
    if (dead.size) {
      for (let i = segments.length - 1; i >= 0; i--) {
        const [a, b] = segments[i];
        if (dead.has(a) || dead.has(b)) segments.splice(i, 1);
      }
    }
    // label/coord dictionaries contain only stations present in the final segments
    const alive = new Set();
    for (const [a, b] of segments) { alive.add(a); alive.add(b); }
    for (const sid of Object.keys(coords)) {
      if (!alive.has(sid)) { delete coords[sid]; delete names[sid]; delete cityOf[sid]; }
    }
  }
  const result = { lines, segments, coords, names, cityOf };
  lineCache.set(cacheKey, result);
  if (lineCache.size > 40) lineCache.delete(lineCache.keys().next().value);
  return result;
}

function respondOrigin(snapshot, geo, cityId, station, opt) {
  const city = geo.cities.find((c) => c.id === cityId);
  if (!city) return null;
  if (!station) station = pickOrigin(snapshot, cityId, city.name);
  if (!station || !snapshot.stations[station]) return null;
  const result = core.queryOrigin(snapshot, station, opt);
  const candidates = Object.keys(snapshot.station_city).filter((sid) => snapshot.station_city[sid] === cityId)
    .map((sid) => ({ id: sid, name: snapshot.stations[sid][0], coords: [snapshot.stations[sid][1], snapshot.stations[sid][2]] }))
    .sort((a, b) => (b.name === city.name ? 1 : 0) - (a.name === city.name ? 1 : 0) || (b.name.startsWith(city.name) ? 1 : 0) - (a.name.startsWith(city.name) ? 1 : 0) || a.name.localeCompare(b.name));
  const view = opt.view === "city" ? result.cities : result.stations;
  // schematic line network: direct edges between stations that appear together
  // on a direct train within the snapshot (multi-stop routes), capped for size.
  const net = networkLines(snapshot, station);
  const edges = null;
  const edgeStations = net.coords;
  return {
    origin: {
      city: city.id, name: city.name, province: city.province, station,
      stationName: snapshot.stations[station][0],
      coords: [snapshot.stations[station][1], snapshot.stations[station][2]],
      cityCoords: city.coords,
      stations: candidates,
    },
    dates: snapshot.dates, dateIndex: result.dateIndex, view: opt.view,
    date: opt.date, limit: opt.limit, kind: !!opt.kind, sort: opt.sort, query: opt.query || "",
    stations: result.stations.map((s) => ({ id: s.id, name: s.name, coords: s.coords, city: s.city, cityName: s.cityName, cityProvince: s.cityProvince, fastest: s.fastest, count: s.count, trips: s.trips })),
    cities: result.cities.map((c) => ({ id: c.id, name: c.name, province: c.province, coords: c.coords, fastest: c.fastest, stations: c.stations.map((s) => ({ id: s.id, name: s.name, fastest: s.fastest })) })),
    lines: net.lines,
    segments: net.segments,
    edgeStations,
    stationNames: net.names,
    stationCity: net.cityOf,
    result: view.map((x) => x.id),
  };
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon",
  ".gz": "application/gzip", ".webmanifest": "application/manifest+json", ".txt": "text/plain; charset=utf-8",
};

function send(res, status, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  res.writeHead(status, Object.assign({
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": config.corsOrigin,
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Token",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Cache-Control": "no-store",
  }, headers));
  res.end(buf);
}

async function handleApi(req, res, u) {
  const pathname = u.pathname;
  const q = u.searchParams;
  if (req.method === "OPTIONS") return send(res, 204, "");
  try {
    if (pathname === "/api/health") {
      const cur = await meta.current();
      return send(res, 200, { ok: true, snapshot: cur && cur.snapshot, dates: cur && cur.dates, time: new Date().toISOString() });
    }
    if (pathname === "/api/meta") {
      const snap = await dataset.loadSnapshot();
      return send(res, 200, {
        snapshot: snap.snapshot, feedVersion: snap.feed_version, dates: snap.dates, source: snap.source,
        window: snap.window, cities: Object.keys(snap.cities).length, stations: Object.keys(snap.stations).length,
        departures: snap.departures.length, lastError: await meta.lastError(),
      });
    }
    if (pathname.startsWith("/api/snapshot/") && pathname.endsWith(".json")) {
      const id = pathname.slice("/api/snapshot/".length, -".json".length);
      const buf = await storage.get(`snapshots/${id}.json`);
      if (!buf) return send(res, 404, { error: "snapshot not found" });
      return send(res, 200, buf, { "Content-Type": "application/json; charset=utf-8" });
    }
    if (pathname === "/api/borders") {
      const file = path.join(__dirname, "data", "province-borders.json");
      if (!fs.existsSync(file)) return send(res, 404, { error: "borders missing" });
      return send(res, 200, fs.readFileSync(file), { "Cache-Control": "public, max-age=86400" });
    }
    if (pathname === "/api/geo") {
      const geo = await dataset.loadGeo();
      return send(res, 200, { cities: geo.cities.map((c) => ({ id: c.id, name: c.name, province: c.province, coords: c.coords, bbox: c.bbox, districts: c.districts })) });
    }
    if (pathname === "/api/origins") {
      const snap = await dataset.loadSnapshot();
      if (!snap) return send(res, 503, { error: "no snapshot published yet" });
      const geo = await dataset.loadGeo();
      return send(res, 200, originSearch(geo, snap, q.get("q") || ""));
    }
    if (pathname === "/api/origin" || pathname === "/api/trips") {
      const snap = await dataset.loadSnapshot();
      if (!snap) return send(res, 503, { error: "no snapshot published yet" });
      const geo = await dataset.loadGeo();
      const opt = {
        limit: parseLimit(q.get("limit")), date: q.get("date") === null ? -1 : Number(q.get("date")),
        kind: q.get("kind") === "g" || q.get("kind") === "true", sort: ["fast", "slow", "name"].includes(q.get("sort")) ? q.get("sort") : "fast",
        view: q.get("view") === "city" ? "city" : "station", query: q.get("q") || "",
      };
      const out = respondOrigin(snap, geo, q.get("city") || "", q.get("station") || "", opt);
      if (!out) return send(res, 404, { error: "unknown city or station" });
      return send(res, 200, out);
    }
    if (pathname.startsWith("/api/stations/")) {
      const sid = decodeURIComponent(pathname.slice("/api/stations/".length));
      const snap = await dataset.loadSnapshot();
      if (!snap) return send(res, 503, { error: "no snapshot published yet" });
      const st = snap.stations[sid];
      if (!st) return send(res, 404, { error: "unknown station" });
      const trips = core.tripsTo(snap, sid, snap.__max).map((t) => ({
        origin: t.origin, originName: snap.stations[t.origin]?.[0] || t.origin, originCity: snap.cities[snap.station_city[t.origin]]?.[0] || "",
        code: t.code, depart: t.depart, elapsed: t.elapsed, days: t.days,
      }));
      return send(res, 200, { station: { id: sid, name: st[0], coords: [st[1], st[2]], city: snap.station_city[sid] }, dates: snap.dates, trips });
    }
    if (pathname.startsWith("/api/admin/")) {
      const token = req.headers["x-admin-token"] || q.get("token") || "";
      if (!config.adminToken || token !== config.adminToken) return send(res, 403, { error: "forbidden" });
      if (pathname === "/api/admin/status") {
        return send(res, 200, { current: await meta.current(), history: await meta.list(), lastError: await meta.lastError() });
      }
      if (pathname === "/api/admin/update" && req.method === "POST") {
        const job = require("./jobs/update");
        const result = await job.runUpdate({ storage, meta, log: (m) => console.log("[update]", m) });
        return send(res, 200, { ok: true, result });
      }
    }
    return send(res, 404, { error: "not found" });
  } catch (e) {
    console.error("[api]", e);
    return send(res, 500, { error: String(e.message || e) });
  }
}

function serveStatic(req, res, u) {
  const pathname = decodeURIComponent(u.pathname);
  let file;
  if (pathname === "/") file = path.join(__dirname, "..", "web", "index.html");
  else if (pathname.startsWith("/data/")) file = path.join(config.dataDir, pathname.slice("/data/".length));
  else file = path.join(__dirname, "..", "web", pathname);
  const root = path.resolve(__dirname, "..");
  if (!path.resolve(file).startsWith(root + path.sep)) return send(res, 403, "forbidden");
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, "not found");
    const type = MIME[path.extname(file)] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const u = new url.URL(req.url, "http://localhost");
  if (u.pathname.startsWith("/api/")) return handleApi(req, res, u);
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "method not allowed" });
  return serveStatic(req, res, u);
});

if (require.main === module) {
  server.listen(config.port, config.host, () => {
    console.log(`rail API listening on http://${config.host}:${config.port}`);
  });
}

module.exports = { server, storage, meta, dataset, stationIndex, stationIndexFn: stationIndex };
