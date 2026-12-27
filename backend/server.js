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
  RAIL_LINES = { lines: d.lines || {}, coords, names: d.names || {} };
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
  const nameOf = (sid) => {
    const a = RAIL_LINES.names && RAIL_LINES.names[sid];
    const b = snapshot.stations[sid];
    const nm = (a && a !== sid ? a : "") || (b && b[0] !== sid ? b[0] : "");
    return nm && /[\u4e00-\u9fff]/.test(nm) ? nm : "";
  };

  // 3-hour circle = stations reachable by a direct G/D/C ride from the origin
  // within the snapshot's time limit (independent of date/time filters).
  // Only stations in this set may appear on the map: places without a direct
  // train must not show a railway line.
  const reachable = new Set([originStop]);
  for (const r of snapshot.__byOrigin.get(originStop) || []) {
    if (r[2] > 0 && r[2] <= snapshot.__max) reachable.add(r[1]);
  }

  // High-speed line station index (plus conventional-only stations that are
  // themselves reachable, e.g. 普速 邢台 if some D train stops there).
  const isHS = /高速线|客专|城际|高铁|客运专线/;
  // named intercity/high-speed corridors whose upstream name has no 高速线/客专
  // keyword (e.g. 广九线 carries D/C trains between 广州/广州东/新塘/东莞)
  const isHSNamed = new Set(["广九线", "广湛高速线", "广清城际线", "穗深城际线", "新塘联络线", "花广联络线", "霸徐线", "津保线"]);
  if (!RAIL_LINES.hsStations) {
    const hs = new Set();
    for (const [name, seq] of Object.entries(RAIL_LINES.lines)) {
      if (isHS.test(name) || isHSNamed.has(name)) seq.forEach((sid) => hs.add(sid));
    }
    RAIL_LINES.hsStations = hs;
  }
  const hsStations = RAIL_LINES.hsStations;

  // Build the "allowed" station set = reachable stations that can be named.
  const allowed = new Set();
  for (const sid of reachable) if (sid === originStop || nameOf(sid)) allowed.add(sid);

  // ---- 城市按一个点算：同一城市、同一主名的多座车站（淄博/淄博北、青州市/青州市北、
  // 天津/天津西/天津南、太原/太原南、滨海/滨海西/滨海北 等）只保留代表站点，
  // 其余同名站点的轨道直接接到代表站上。不同名站（石家庄/石家庄东/藁城南/正定机场）各算一个点。
  const baseNameOf = (nm) => String(nm || "")
    .replace(/站$/, "")
    .replace(/(?:航空港|机场)$/, "")
    .replace(/[东西南北]$/, "");
  const stationCityId = snapshot.station_city || {};
  const cityKeyOf = (sid) => {
    const nm = nameOf(sid);
    const base = baseNameOf(nm);
    const cid = stationCityId[sid] || "";
    return cid && base ? cid + "|" + base : "";
  };
  // choose representative per (city, base name) among allowed / hs stations
  const repOfKey = new Map();
  const rank = (sid) => {
    const nm = nameOf(sid);
    // 机场/航空港类车站不是城市主站：同城同名组里永远排在城区站之后（避免 郑州东 被
    // 郑州航空港 顶掉、导致 开封北 接到航空港而不是郑州东）——必须放在第一位比较，
    // 否则「无方位后缀」的航空港会在 r 上先赢。
    const isAir = /(?:航空港|机场)/.test(nm) ? 1 : 0;
    // exact name without suffix (淄博 > 淄博北), then shorter name, then origin
    let r = nm.endsWith("东") || nm.endsWith("西") || nm.endsWith("南") || nm.endsWith("北") ? 1 : 0;
    if (sid === originStop) r = -1;
    return [isAir, r, nm.length, sid];
  };
  const hsSidSet = new Set();
  for (const sid of allowed) if (RAIL_LINES.hsStations && RAIL_LINES.hsStations.has(sid)) hsSidSet.add(sid);
  for (const sid of hsSidSet) {
    const k = cityKeyOf(sid);
    if (!k) continue;
    const cur = repOfKey.get(k);
    if (!cur) { repOfKey.set(k, sid); continue; }
    const ra = rank(sid), rb = rank(cur);
    // 字典序比较：机场/航空港(isAir) → 方位后缀(r) → 名字长度 → sid
    let better = false;
    for (let i = 0; i < 4; i++) {
      if (ra[i] === rb[i]) continue;
      better = ra[i] < rb[i];
      break;
    }
    if (better) repOfKey.set(k, sid);
  }
  // origin itself is never collapsed into another station (keeps the departure
  // point exactly where the user picked it)
  if (originStop) { const ok = cityKeyOf(originStop); if (ok) repOfKey.set(ok, originStop); }
  // map each station to its representative (itself if not in a same-name group)
  const repIdOf = (sid) => {
    if (sid === originStop) return sid;
    const k = cityKeyOf(sid);
    if (!k) return sid;
    const r = repOfKey.get(k);
    // only collapse stations that are genuinely members of this group (same city + base name)
    return r && r !== sid ? r : sid;
  };
  // representative map is also needed by callers (frontend labels / results)

  // Adjacency of real consecutive stops on high-speed lines only.
  const hsAdj = new Map();
  for (const [name, seq] of Object.entries(RAIL_LINES.lines)) {
    if (!isHS.test(name) && !isHSNamed.has(name)) continue;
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

  // Draw only the high-speed track between allowed stations: a section is
  // drawn when both of its endpoints are allowed (so no stub leading to a
  // station outside the circle / without a direct train).
  const segments = [];
  const seenSeg = new Set();
  const coords = {};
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
  for (const [name, seq] of Object.entries(RAIL_LINES.lines)) {
    if (!isHS.test(name) && !isHSNamed.has(name)) continue;
    for (let i = 0; i < seq.length - 1; i++) {
      const a = seq[i], b = seq[i + 1];
      if (allowed.has(a) && allowed.has(b)) {
        // 同城同名的站点归并到代表站：淄博北/青州市北/天津/天津西 等直接接到代表站
        addSeg(repIdOf(a), repIdOf(b));
      }
    }
  }
  // Connect reachable stations that are not adjacent on the high-speed line
  // (a leap train, or stations in between that are outside the circle, e.g.
  // 济南东→(章丘北→邹平)→淄博北): walk the real HS-line station order from
  // one allowed station to the next allowed station along the line and add
  // every section in between. Never a straight line across the map.
  const aliveSet = () => { const s2 = new Set(); for (const [a, b] of segments) { s2.add(a); s2.add(b); } return s2; };
  for (let pass = 0; pass < 3; pass++) {
    const covered = aliveSet();
    const adjCovered = new Map();
    for (const [a, b] of segments) {
      if (!adjCovered.has(a)) adjCovered.set(a, new Set());
      if (!adjCovered.has(b)) adjCovered.set(b, new Set());
      adjCovered.get(a).add(b); adjCovered.get(b).add(a);
    }
    // A reachable station needs a fill when some other reachable station is
    // NOT reachable from it on the drawn network — e.g. 济南东 connects only
    // to 齐河, its 济青高速线 neighbours (章丘北→邹平) are outside the circle,
    // so 淄博北/青州市北 are unreachable from it. For every allowed station,
    // find the nearest allowed station along the HS network that is not yet
    // connected to it, and add the real sections in between.
    const reachFrom = (start) => {
      const seen = new Set([start]);
      const q = [start];
      while (q.length) {
        const cur = q.shift();
        for (const n of adjCovered.get(cur) || []) {
          if (seen.has(n)) continue;
          seen.add(n);
          q.push(n);
        }
      }
      return seen;
    };
    let added = 0;
    for (const sid of allowed) {
      if (sid === originStop) continue;
      if (repIdOf(sid) !== sid) continue;
      const reachSet = reachFrom(sid);
      // nearest allowed station that is NOT in the same drawn component
      let bestPath = null;
      const seen = new Set([sid]);
      const q = [[sid]];
      while (q.length) {
        const path = q.shift();
        const cur = path[path.length - 1];
        if (path.length > 1 && (allowed.has(cur) || cur === originStop) && !reachSet.has(repIdOf(cur))) { bestPath = path; break; }
        for (const n of hsAdj.get(cur) || []) {
          if (seen.has(n)) continue;
          seen.add(n);
          q.push(path.concat(n));
        }
      }
      if (!bestPath) continue;
      // only add the sections that lead into the other allowed station; do not
      // re-add already drawn sections
      for (let i = 0; i < bestPath.length - 1; i++) {
        if (addSeg(repIdOf(bestPath[i]), repIdOf(bestPath[i + 1]))) added++;
      }
    }
    if (!added) break;
  }
  // drop any section that ends at a station without a Chinese name (codes)
  for (let i = segments.length - 1; i >= 0; i--) {
    const [a, b] = segments[i];
    if (!nameOf(a) || !nameOf(b)) segments.splice(i, 1);
  }
  // 剪掉「不接可达站的折返岔」：圈外站（不在可达集合）度数 ==2 且两个邻居都是
  // 可达站，它只是补线在可达站之间多插的一个点（如 临淄北 夹在 淄博 与 青州市北
  // 之间、昌乐 夹在 青州市北 与 潍坊北 之间）。剪掉它两侧的边，两个可达站直接
  // 相连，避免地图上出现回头线/折返线。
  {
    const degMap = () => {
      const deg = new Map();
      const nbr = new Map();
      for (const [a, b] of segments) {
        deg.set(a, (deg.get(a) || 0) + 1);
        deg.set(b, (deg.get(b) || 0) + 1);
        if (!nbr.has(a)) nbr.set(a, []);
        if (!nbr.has(b)) nbr.set(b, []);
        nbr.get(a).push(b); nbr.get(b).push(a);
      }
      return { deg, nbr };
    };
    const hasSeg = (a, b) => segments.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
    for (let pass = 0; pass < 8; pass++) {
      const { deg, nbr } = degMap();
      // find a ghost station: not reachable, degree 2, both neighbours reachable
      let target = null;
      for (const [sid, d] of deg) {
        if (d !== 2) continue;
        if (reachable.has(sid)) continue;
        const ns = nbr.get(sid) || [];
        if (ns.length === 2 && ns.every((n) => reachable.has(n))) { target = { sid, ns }; break; }
      }
      if (!target) break;
      const { sid, ns } = target;
      // remove the two edges to sid, connect its two neighbours directly
      for (let i = segments.length - 1; i >= 0; i--) {
        const [a, b] = segments[i];
        if (a === sid || b === sid) segments.splice(i, 1);
      }
      if (!hasSeg(ns[0], ns[1])) segments.push([ns[0], ns[1]]);
    }
  }
  // 删掉「跳停直连」段（同一通道只画一条线）：
  // 一个段如果两端还能沿已画出的其它分段走通（2 站以上），它就是「跳停」造成
  // 的重复平行线（如 德州东—济南西 与 德州东—平原东—禹城东—齐河—济南西），
  // 删掉直连那条，保留逐站路径。
  // 注意：只删「不是该走廊唯一连接」的段 —— 也就是删除后 a、b 仍在同一连通分量里。
  {
    const segKeyOf = (a, b) => (a < b ? a + "|" + b : b + "|" + a);
    const adjMap = new Map();
    for (const [a, b] of segments) {
      if (!adjMap.has(a)) adjMap.set(a, []);
      if (!adjMap.has(b)) adjMap.set(b, []);
      adjMap.get(a).push(b); adjMap.get(b).push(a);
    }
    const connectedWithout = (a, b) => {
      const seen = new Set([a]);
      const q = [a];
      while (q.length) {
        const cur = q.shift();
        if (cur === b) return true;
        for (const nx of adjMap.get(cur) || []) {
          if (cur === a && nx === b) continue;
          if (!seen.has(nx)) { seen.add(nx); q.push(nx); }
        }
      }
      return false;
    };
    const removed = new Set();
    for (let i = segments.length - 1; i >= 0; i--) {
      const [a, b] = segments[i];
      const k = segKeyOf(a, b);
      if (removed.has(k)) continue;
      if (!connectedWithout(a, b)) continue;
      // rebuild adjacency without this edge to confirm connectivity is preserved
      const tmpAdj = new Map();
      for (let j = 0; j < segments.length; j++) {
        if (j === i) continue;
        const [x, y] = segments[j];
        if (!tmpAdj.has(x)) tmpAdj.set(x, []);
        if (!tmpAdj.has(y)) tmpAdj.set(y, []);
        tmpAdj.get(x).push(y); tmpAdj.get(y).push(x);
      }
      // BFS in tmpAdj
      const seen = new Set([a]); const q = [a]; let ok = false;
      while (q.length) {
        const cur = q.shift();
        if (cur === b) { ok = true; break; }
        for (const nx of tmpAdj.get(cur) || []) {
          if (!seen.has(nx)) { seen.add(nx); q.push(nx); }
        }
      }
      if (!ok) continue;
      // keep the edge if it is the only way (already checked); remove otherwise
      segments.splice(i, 1);
      removed.add(k);
      // rebuild adjacency map for next iterations
      adjMap.clear();
      for (const [x, y] of segments) {
        if (!adjMap.has(x)) adjMap.set(x, []);
        if (!adjMap.has(y)) adjMap.set(y, []);
        adjMap.get(x).push(y); adjMap.get(y).push(x);
      }
    }
  }
  // 剪掉没有站点的「死线头」：从圈外站（hidden 候选）出发逐层剥掉度数 0/1 的叶子，
  // 直到遇到可达站为止。这样 潍坊北→高密/胶州北/高密北 这种整段都不在 3 小时圈内、
  // 画出来也没有站点的补线尾巴会被剪掉，地图上就不会出现「有铁路没站点」的线头。
  {
    for (let pass = 0; pass < 20; pass++) {
      const deg = new Map();
      for (const [a, b] of segments) {
        deg.set(a, (deg.get(a) || 0) + 1);
        deg.set(b, (deg.get(b) || 0) + 1);
      }
      let cut = 0;
      for (let i = segments.length - 1; i >= 0; i--) {
        const [a, b] = segments[i];
        const da = deg.get(a) || 0, db = deg.get(b) || 0;
        // 一端是圈外叶子（度数 1）→ 剪掉这条边（反复剥，整条死链都会被剥掉；不影响可达站）
        if (da === 1 && !reachable.has(a)) { segments.splice(i, 1); cut++; continue; }
        if (db === 1 && !reachable.has(b)) { segments.splice(i, 1); cut++; continue; }
      }
      if (!cut) break;
    }
  }
  // recompute coords/names only for surviving stations
  const alive = new Set();
  for (const [a, b] of segments) { alive.add(a); alive.add(b); }
  const names = {};
  const cityOf = {};
  for (const sid of alive) {
    if (!coords[sid]) coords[sid] = coordOf(sid);
    const nm = nameOf(sid);
    if (nm) names[sid] = nm;
    cityOf[sid] = snapshot.station_city[sid] || "";
  }
  // only stations that actually ended up on the drawn network get collapsed
  const collapsed = {};
  for (const sid of alive) {
    if (sid === originStop) continue;
    const r = repIdOf(sid);
    if (r && r !== sid && alive.has(r) && names[r]) collapsed[sid] = r;
  }
  // 折中补线画上来的、不在 3 小时圈内的站点（如淄博北、临淄北、青州市）不进入
  // 站名表：地图上只保留可达站 + 代表站，避免出现圈外站名的文字。
  // 同时不对齐这些站名（它们不发言），并给前端一份隐藏名单。
  const hidden = [];
  for (const sid of alive) {
    if (!reachable.has(sid) && sid !== originStop) hidden.push(sid);
  }
  for (const sid of Object.keys(coords)) if (!alive.has(sid)) delete coords[sid];
  const lines = [];
  // one polyline per HS line cropped to its kept sections: split a line into
  // runs of consecutive stations whose connecting section was actually drawn,
  // so no straight jump is ever produced between two non-adjacent survivors
  const segKey = (a, b) => (a < b ? a + "|" + b : b + "|" + a);
  const drawnSegs = new Set(segments.map(([a, b]) => segKey(a, b)));
  for (const [name, seq] of Object.entries(RAIL_LINES.lines)) {
    if (!isHS.test(name) && !isHSNamed.has(name)) continue;
    let run = [];
    for (let i = 0; i < seq.length; i++) {
      const sid = repIdOf(seq[i]);
      const prev = i > 0 ? repIdOf(seq[i - 1]) : null;
      if (run.length && prev && drawnSegs.has(segKey(prev, sid))) {
        if (run[run.length - 1] !== sid) run.push(sid);
      } else {
        if (run.length >= 2) lines.push(run);
        run = alive.has(sid) ? [sid] : [];
      }
    }
    if (run.length >= 2) lines.push(run);
  }
  const result = { lines, segments, coords, names, cityOf, collapsed, hidden };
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
    collapsed: net.collapsed || {},
    hidden: net.hidden || [],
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
