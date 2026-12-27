"use strict";
/* 直达圈 · 全国城市高铁 3 小时圈 (H5).
 * Data comes from the backend API; the timetable query itself is resolved
 * server-side by lib/query_core.js so the H5 and the mini program agree. */

const API_BASE = (() => {
  const m = document.querySelector('meta[name="api-base"]');
  if (m && m.content) return m.content.replace(/\/$/, "");
  if (location.protocol === "file:") return "http://127.0.0.1:8787";
  return location.origin;
})();

const $ = (id) => document.getElementById(id);
const fmtDuration = (m) => (m < 60 ? m + " 分钟" : Math.floor(m / 60) + " 小时" + (m % 60 ? " " + (m % 60) + " 分" : ""));
const fmtClock = (minutes) => {
  const v = ((minutes % 1440) + 1440) % 1440;
  return String(Math.floor(v / 60)).padStart(2, "0") + ":" + String(v % 60).padStart(2, "0");
};
const bandOf = (minutes) => (minutes <= 60 ? "band-one" : minutes <= 120 ? "band-two" : "band-three");

const state = {
  origin: { city: "", name: "", province: "", station: "", stationName: "", stations: [] },
  geo: null,
  borders: null,   // province outline rings
  meta: null,
  dates: [],
  data: null, // latest /api/origin response
  query: "", limit: "180", date: -1, kind: false, sort: "fast", view: "station",
  mapStations: [], mapCities: [], mapReference: [],
  terrain: null,        // terrain raster (dark teal topographic base)
  terrainReady: false,
};

/* ---------------- API ---------------- */
async function api(path, params) {
  const url = new URL(API_BASE + path);
  if (params) for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
  }
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.json()).error || ""; } catch {}
    throw new Error(`${res.status} ${detail}`);
  }
  return res.json();
}

/* ---------------- map rendering ---------------- */
const mapStage = $("map-stage");
const markers = $("map-points");
const canvas = $("map");
const ctx = canvas.getContext("2d");
const camera = { zoom: 1, x: 0, y: 0, width: 0, height: 0, fitted: false, w: 0, s: 0, e: 0, n: 0 };
const CHINA = { w: 73, s: 18, e: 135, n: 53.6 };
const stationLayerZoom = 1.6;
const countyLayerZoom = 3.2;
const hovered = { item: null };

function viewBounds() {
  // national overview for every origin; the Shijiazhuang view uses the terrain
  // raster's own bounds so the imagery lines up exactly with the projection.
  return state.origin.city === "130100" ? [103, 28, 128, 44] : [CHINA.w, CHINA.s, CHINA.e, CHINA.n];
}
/* draw the terrain raster stretched to the current projection bounds */
function drawTerrainBase(width, height) {
  const t = state.terrain;
  if (!t || !t.complete || !t.naturalWidth) return false;
  const [w, s, e, n] = viewBounds();
  const p0 = project([w, n]);       // top-left (lon w, lat n)
  const p1 = project([e, s]);       // bottom-right (lon e, lat s)
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(t, p0[0], p0[1], p1[0] - p0[0], p1[1] - p0[1]);
  ctx.restore();
  return true;
}
function loadTerrain() {
  const img = new Image();
  img.onload = () => { state.terrainReady = true; if (state.data) drawMap(); };
  img.src = "/basemap.jpg";
  state.terrain = img;
}
function fitScale() {
  const [w, s, e, n] = viewBounds();
  const sx = camera.width / (e - w);
  const sy = camera.height / ((n - s) * 1.26);
  return Math.min(sx, sy) * 1.02;
}
function project([lon, lat]) {
  const [w, s, e, n] = viewBounds();
  const scale = fitScale() * camera.zoom;
  const cx = (w + e) / 2, cy = (n + s) / 2;
  return [camera.width / 2 + (lon - cx) * scale + camera.x, camera.height / 2 + (cy - lat) * scale * 1.26 + camera.y];
}
function unproject(x, y) {
  const [w, s, e, n] = viewBounds();
  const scale = fitScale() * camera.zoom;
  const cx = (w + e) / 2, cy = (n + s) / 2;
  return [cx + (x - camera.width / 2 - camera.x) / scale, cy - (y - camera.height / 2 - camera.y) / (scale * 1.26)];
}

function drawLine(points, closeLoop) {
  if (points.length < 2) return;
  ctx.beginPath();
  points.forEach(([lon, lat], i) => {
    const [x, y] = project([lon, lat]);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  if (closeLoop) ctx.closePath();
  ctx.stroke();
}

function drawMap() {
  if (!camera.width || !camera.height) return;
  clampCamera();
  const { width, height } = camera;
  mapStage.classList.toggle("is-zoomed", camera.zoom > 1);
  ctx.fillStyle = "#0c2426";
  ctx.fillRect(0, 0, width, height);
  const hasTerrain = drawTerrainBase(width, height);
  if (!hasTerrain) {
    const shade = ctx.createLinearGradient(0, 0, width, height);
    shade.addColorStop(0, "rgba(30,62,56,.55)");
    shade.addColorStop(.55, "rgba(14,40,38,.15)");
    shade.addColorStop(1, "rgba(8,28,26,.5)");
    ctx.fillStyle = shade;
    ctx.fillRect(0, 0, width, height);
  } else {
    // subtle vignette to keep the terrain moody under the railway layer
    const shade = ctx.createLinearGradient(0, 0, width, height);
    shade.addColorStop(0, "rgba(6,22,20,.18)");
    shade.addColorStop(.55, "rgba(6,22,20,.02)");
    shade.addColorStop(1, "rgba(4,18,16,.30)");
    ctx.fillStyle = shade;
    ctx.fillRect(0, 0, width, height);
  }
  // graticule (pressed down: thin + faint)
  ctx.strokeStyle = "rgba(177,232,210,.055)";
  ctx.lineWidth = 0.55;
  const [w, s, e, n] = viewBounds();
  const step = camera.zoom < 2 ? 5 : 1;
  for (let lon = Math.ceil(w / step) * step; lon <= e; lon += step) drawLine([[lon, s], [lon, n]]);
  for (let lat = Math.ceil(s / step) * step; lat <= n; lat += step) drawLine([[w, lat], [e, lat]]);
  // province outlines (simplified rings from DataV GeoAtlas)
  if (state.borders && state.borders.length) {
    ctx.strokeStyle = "rgba(204,239,215,.17)";
    ctx.lineWidth = 0.8;
    ctx.lineJoin = "round";
    for (const ring of state.borders) {
      ctx.beginPath();
      let started = false;
      for (const [lon, lat] of ring) {
        const [x, y] = project([lon, lat]);
        if (x < -60 || x > width + 60 || y < -60 || y > height + 60) {
          if (started) { ctx.lineTo(x, y); }
          continue;
        }
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
  }
  drawRailLines(width, height);
  // 先画 HTML 站标（决定哪些站名已有胶囊），再画兜底站名：只给没有胶囊的站补字，
  // 这样同一帧里不会出现 HTML 胶囊 + 画布同名站名各一份。
  drawMarkers();
  drawNetworkStations(width, height);
}

/* Fixed railway base map: one polyline per deduplicated track section
 * (segments), drawn once in a uniform light-cyan solid line. The network does
 * not depend on date / time filters — only the coloured station markers do. */
function railSegments() {
  // use the deduplicated segment list only (each track section once)
  const res = state.data;
  if (!res || !res.segments) return [];
  const coords = state.stationCoords || {};
  const out = [];
  for (const [a, b] of res.segments) {
    const ca = coords[a], cb = coords[b];
    if (ca && cb) out.push([project(ca), project(cb)]);
  }
  return out;
}

/* Draw the fixed railway base as channels: consecutive sections that meet at a
 * station are merged into one continuous path, so a corridor reads as a single
 * light-cyan line with a dark outline and rounded joins. A section shared by
 * two trains is drawn exactly once (segments are already deduplicated). */
function railChannels() {
  const res = state.data;
  if (!res || !res.segments) return [];
  const coords = state.stationCoords || {};
  const adj = new Map();
  for (const [a, b] of res.segments) {
    if (!coords[a] || !coords[b]) continue;
    if (!adj.has(a)) adj.set(a, []);
    if (!adj.has(b)) adj.set(b, []);
    adj.get(a).push(b); adj.get(b).push(a);
  }
  const used = new Set();
  const key = (a, b) => (a < b ? a + "|" + b : b + "|" + a);
  const channels = [];
  // walk each unused edge; extend at both ends while there is a unique
  // continuation (degree-2 station), producing one path per corridor to a junction
  for (const [a, b] of res.segments) {
    if (!coords[a] || !coords[b]) continue;
    if (used.has(key(a, b))) continue;
    const path = [a, b];
    used.add(key(a, b));
    // extend forward from b
    let cur = b;
    while (true) {
      const nb = (adj.get(cur) || []).filter((x) => !used.has(key(cur, x)));
      if (nb.length !== 1) break;
      const nx = nb[0];
      // stop extending at an origin/junction? keep going through degree-2 nodes
      used.add(key(cur, nx));
      path.push(nx);
      cur = nx;
    }
    // extend backward from a
    cur = a;
    while (true) {
      const nb = (adj.get(cur) || []).filter((x) => !used.has(key(cur, x)));
      if (nb.length !== 1) break;
      const nx = nb[0];
      used.add(key(cur, nx));
      path.unshift(nx);
      cur = nx;
    }
    channels.push(path);
  }
  return channels.map((p) => p.map((sid) => project(coords[sid])));
}

function drawRailLines(width, height) {
  const paths = railChannels();
  if (!paths.length) return;
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const strokeAll = (color, lineWidth) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    for (const pts of paths) {
      if (pts.length < 2) continue;
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.stroke();
    }
  };
  strokeAll("rgba(4,24,22,.92)", 4.6);
  strokeAll("#a4e8d5", 2.1);
  ctx.restore();
}

/* Station names along the base network, revealed progressively with zoom.
 * Labels prefer the nearest empty spot beside the station dot; a short thin
 * grey leader is drawn only when the label has to be pushed away. */
function drawNetworkStations(width, height) {
  const res = state.data;
  if (!res || !res.edgeStations) return;
  // 画布站名覆盖：底图边站(edgeStations) + 全部到达站(stations)，这样没有底图边
  // 的到达站（石家庄东/衡水南/邢台/保定/郑州东/太原/邯郸/北京/天津西/济南东…）
  // 在车站层和最大缩放也有站名，不会只剩一个点没名字。
  const coords = Object.assign({}, state.stationCoords || {}, res.edgeStations || {});
  for (const st1 of (res.stations || [])) if (st1.coords && !coords[st1.id]) coords[st1.id] = st1.coords;
  let names = Object.assign({}, state.labelStations || {});
  for (const st1 of (res.stations || [])) if (st1.name && !names[st1.id]) names[st1.id] = [st1.name];
  const dest = new Set((res.stations || []).map((s) => s.id));
  const origin = state.origin.station;
  // skip stations that already carry an HTML destination caption (they show the
  // name + fastest minutes; a duplicate canvas name would just be noise),
  // and skip everything at overview zoom — the base network only shows station
  // names from the station layer (after one click on 「+」).
  const captionIds = new Set();
  if (state.captionedIds) for (const id of state.captionedIds) captionIds.add(id);
  // HTML 胶囊实际显示的名字（含合并城市点的城市名）：任何画布站名与之同名都不再重复画
  const captionedNames = state.captionedNames || new Set();
  // 被「按城市合并」的 HTML 城市点覆盖的主城区站（同城市、站名基名==城市名，如 太原/太原南、晋中、邢台/邢台东）：
  // HTML 城市胶囊已经显示该城市，画布不再重复画站名。
  const captionedCityIds = new Set();
  for (const id of captionIds) if (!coords[id] || (res.stations || []).every((st) => st.id !== id)) captionedCityIds.add(id);
  if (camera.zoom < stationLayerZoom) return;
  const tiers = [];
  for (const sid of Object.keys(coords)) {
    if (sid === origin || captionIds.has(sid)) continue;
    const nm = names[sid] ? names[sid][0] : "";
    // HTML 胶囊已经显示了这个名字（站级或合并城市级）→ 画布不再重复画同名站名
    if (nm && captionedNames.has(nm)) continue;
    // 被合并城市点覆盖的主城区站不再画重复站名（县级站如 高邑西/定州东 仍保留）
    {
      // 站所属城市：优先 stationCity；没有则按站名基名在已合并城市点里找（太原南 → 太原等）
      const scid = (res.stationCity || {})[sid] || "";
      let stCity = scid ? (res.cities || []).find((c) => c.id === scid) : null;
      if (!stCity) {
        const base = stationBaseName(nm);
        stCity = (res.cities || []).find((c) => captionedCityIds.has(c.id) && stationBaseName(c.name) === base);
      }
      const cname = stCity ? stCity.name : "";
      // 线路末端站（三门峡南/长治东/襄阳东/开封北…）即使基名 == 城市名也不要跳，
      // 它们是线段端点、必须标名字。
      if (!isLineEnd(sid) && cname && captionedCityIds.has(stCity.id) && stationBaseName(nm) === stationBaseName(cname)) continue;
    }
    // only meaningful station names (skip codes such as "SMV" that have no Chinese name)
    if (!nm || !/[\u4e00-\u9fff]/.test(nm)) continue;
    // 城市按一个点算：被归并到代表站的站点（淄博北/天津西…）不再单独显示站名
    if (res.collapsed && res.collapsed[sid]) continue;
    // 圈外途经站（线路中段，如 邓州东/孝感北/章丘北）在车站层与较大缩放时隐藏，
    // 放到最大（>= countyLayerZoom）时全部显示出来，这样最远端的途经站也能看到站名。
    if (camera.zoom < countyLayerZoom && res.hidden && res.hidden.includes(sid)) continue;
    // 已经由 HTML 站标（深色胶囊 + 引线）显示的站（captionIds），不再在画布上重复；
    // 其余到达站在车站层/最大缩放照常画站名。
    // 线路末端站（度=1）无论时长/城市级别，在车站层也要标出名字，避免线头没名字
    // （三门峡南、长治东、原平西、襄阳东…）
    // 分级显示：车站层只标城市级主站（站名=城市名）；县级/次级站（东/西/南/北/机场等）
    // 只在最大缩放（>=4）时标注，避免中层级被小站名挤满。
    // 例外：线路末端站（度=1，如 三门峡南/长治东/原平西/襄阳东）在车站层也标名字，
    // 避免「线画到了、站名没有」的空线头。
    if (camera.zoom < countyLayerZoom && !isLineEnd(sid)) {
      const stCity = (res.stationCity || {})[sid] || "";
      const cityName = (state.data.cities || []).find((c) => c.id === stCity);
      const cname = cityName ? cityName.name : "";
      const stObj = (res.stations || []).find((s) => s.id === sid);
      const ok = isCityLevelStation(nm, cname) || dest.has(sid) || (stObj && (stObj.fastest <= 60 || (stObj.count || 0) >= 6));
      if (!ok) continue;
    }
    tiers.push({ sid, name: nm, coords: coords[sid], major: dest.has(sid) || isLineEnd(sid) });
  }
  tiers.sort((a, b) => (a.major === b.major ? a.name.length - b.name.length : a.major ? -1 : 1));
  // progressive reveal: 城市层以上（车站层）就显示画布站名，线路末端站优先；
  // 最大缩放显示全部（含县级/次级站）。
  const limit = camera.zoom >= stationLayerZoom ? Infinity : 0;
  const placed = [];
  const segs = railSegments();
  state.stationLabelBoxes = [];
  ctx.save();
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  let count = 0;
  const minGap = (w2, h2) => [8, 9, 10, 11, 12];
  for (const t of tiers) {
    if (count >= limit) break;
    const [x, y] = project(t.coords);
    if (x < 14 || x > width - 14 || y < 14 || y > height - 14) continue;
    const labelH = 13;
    const tw = Math.max(20, measureName(t.sid, t.name).width + 8);
    // 优先把标签紧贴圆点放（gap 8~12，短引线几乎看不出），实在放不下才用大 gap；
    // 兜底时先允许压到线路，再允许用远方空白位。
    let box = null;
    for (const gap of [8, 9, 10, 11, 12]) {
      box = placeLabel(x, y, tw, labelH, placed, null, gap);
      if (box) break;
    }
    if (!box) box = placeLabel(x, y, tw, labelH, placed, segs, 9);
    if (!box) box = placeLabel(x, y, tw, labelH, placed, null, 14);
    if (!box) continue;
    placed.push(box);
    state.stationLabelBoxes.push(box);
    count++;
    const w = box[2] - box[0], h = box[3] - box[1];
    const cx = box[0] + w / 2, cy = box[1] + h / 2;
    const px = Math.max(box[0] + 2, Math.min(x, box[2] - 2));
    const py = Math.max(box[1] + 2, Math.min(y, box[3] - 2));
    const moved = Math.hypot(px - x, py - y) > 26;
    if (moved) {
      // thin, pale leader from the dot to the label edge (closest point)
      ctx.strokeStyle = "rgba(210,222,216,.5)";
      ctx.lineWidth = 0.6;
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(px, py); ctx.stroke();
    }
    // dark label chip (like the reference: deep teal pill with light text)
    const rx = box[0] + 1, ry = box[1] + 1, rw = Math.max(10, w - 2), rh = h - 2;
    const r = 3.2;
    ctx.beginPath();
    ctx.moveTo(rx + r, ry);
    ctx.arcTo(rx + rw, ry, rx + rw, ry + rh, r);
    ctx.arcTo(rx + rw, ry + rh, rx, ry + rh, r);
    ctx.arcTo(rx, ry + rh, rx, ry, r);
    ctx.arcTo(rx, ry, rx + rw, ry, r);
    ctx.closePath();
    ctx.fillStyle = "rgba(7,26,25,.88)";
    ctx.fill();
    ctx.strokeStyle = "rgba(164,232,213,.22)";
    ctx.lineWidth = 0.6;
    ctx.stroke();
    // station dot
    const tx = x, ty = y;
    ctx.beginPath(); ctx.arc(tx, ty, 2.4, 0, Math.PI * 2);
    ctx.fillStyle = "#a4e8d5"; ctx.fill();
    ctx.strokeStyle = "rgba(4,24,22,.85)"; ctx.lineWidth = 0.8; ctx.stroke();
    // name text
    ctx.font = "600 9px sans-serif";
    ctx.fillStyle = "rgba(226,243,233,.92)";
    ctx.fillText(t.name, rx + 4, ry + rh / 2 + 0.3);
  }
  // dots for named stations without a label chip (collapsed / hidden stations)
  ctx.save();
  const labelled = new Set();
  for (const t of tiers) labelled.add(t.sid);
  for (const sid of Object.keys(coords)) {
    if (sid === origin || captionIds.has(sid)) continue;
    if (dest.has(sid)) continue;   // 到达站由 HTML 圆点显示，画布不再叠画圆点
    if (labelled.has(sid)) continue;
    const nm = names[sid] ? names[sid][0] : "";
    if (!nm || !/[\u4e00-\u9fff]/.test(nm)) continue;
    const [x, y] = project(coords[sid]);
    if (x < 8 || x > width - 8 || y < 8 || y > height - 8) continue;
    ctx.beginPath(); ctx.arc(x, y, 1.6, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(164,232,213,.75)";
    ctx.fill();
    ctx.strokeStyle = "rgba(4,24,22,.8)"; ctx.lineWidth = 0.7; ctx.stroke();
  }
  ctx.restore();
}

function segmentHitsBox(x1, y1, x2, y2, box) {
  const minX = Math.min(x1, x2), maxX = Math.max(x1, x2), minY = Math.min(y1, y2), maxY = Math.max(y1, y2);
  if (maxX < box[0] || minX > box[2] || maxY < box[1] || minY > box[3]) return false;
  // coarse: test the segment against the padded rectangle by sampling its bbox overlap + line test
  const [left, top, right, bottom] = box;
  if (left <= x1 && x1 <= right && top <= y1 && y1 <= bottom) return true;
  const dx = x2 - x1, dy = y2 - y1;
  const t1 = dx !== 0 ? (left - x1) / dx : 0, t2 = dx !== 0 ? (right - x1) / dx : 1;
  const t3 = dy !== 0 ? (top - y1) / dy : 0, t4 = dy !== 0 ? (bottom - y1) / dy : 1;
  const tMin = Math.max(Math.min(t1, t2), Math.min(t3, t4));
  const tMax = Math.min(Math.max(t1, t2), Math.max(t3, t4));
  return tMin <= tMax;
}

const nameCache = new Map();
function measureName(sid, text) {
  const key = sid + "|" + text;
  if (nameCache.has(key)) return nameCache.get(key);
  ctx.font = "600 10px sans-serif";
  const w = ctx.measureText(text || sid).width;
  const r = { text: text || sid, width: w };
  nameCache.set(key, r);
  return r;
}

function originCoords() {
  if (state.origin.coords) return state.origin.coords;
  const back = state.data && state.data.stations.find((x) => x.id === state.origin.station);
  return back ? back.coords : null;
}

/* 交通线末端的最远到达城市：城市层只把「最远」与「倒数第二远」的到达城市
 * （按最快直达车程排，如 襄阳 179′、武汉/临汾 174′）贴在线路末端，让首屏就知道
 * 最远能到哪里；其余线路上城市不标，避免满屏字。 */
function farthestEndCities() {
  const res = state.data;
  if (!res || !res.cities || !res.cities.length) return [];
  const cities = res.cities.slice().sort((a, b) => (b.fastest || 0) - (a.fastest || 0) || String(a.name).localeCompare(String(b.name)));
  if (!cities.length) return [];
  // 最远（耗时最长）一个 + 倒数第二远一个；次远时间并列时都算（如 临汾/武汉同为 174′）
  const top = cities[0];
  const secondTime = cities.find((c) => c !== top).fastest || 0;
  const picked = [top, ...cities.filter((c) => c !== top && (c.fastest || 0) === secondTime)];
  const byName = new Map((state.geo && state.geo.cities || []).map((c) => [c.name, c]));
  const edge = res.edgeStations || {};
  const out = [];
  for (const c of picked) {
    // 末端站：该城市在底图/到达站里的站（优先在线路上的站）
    const sts = (c.stations || []).map((s) => {
      const full = (res.stations || []).find((x) => x.id === s.id);
      return { id: s.id, name: s.name, coords: (full && full.coords) || edge[s.id] || (byName.get(c.name) || {}).coords };
    }).filter((s) => s.coords);
    if (!sts.length) continue;
    const rep = sts.find((s) => s.name === c.name) || sts[0];
    // 用于点选：与站点标记一致的 destination（车站视图下用站点 id）
    const dest = state.view === "station" ? rep.id : (state.view === "city" ? c.id : rep.id);
    out.push({ id: c.id, name: c.name, fastest: c.fastest, coords: rep.coords, sid: rep.id, station: rep.name, dest });
  }
  return out;
}

function visibleReferenceCities() {
  // 城市层：只保留交通线末端的最远两档到达城市（只要在视野内）
  return farthestEndCities().filter(({ coords: [lon, lat] }) => {
    const [x, y] = project([lon, lat]);
    return x >= 5 && x <= camera.width - 5 && y >= 5 && y <= camera.height - 5;
  });
}

/* 线路末端站（线段度=1）判定：车站层也标名字用。按当前线路分段缓存。 */
let _lineEndCache = { key: "", set: new Set() };
function lineEndSet() {
  const res = state.data;
  if (!res || !res.segments) return _lineEndCache.set;
  const key = res.__lineEndKey || (res.__lineEndKey = (res.segments.length + "|" + (res.origin && res.origin.station ? res.origin.station : "")));
  if (_lineEndCache.key === key) return _lineEndCache.set;
  const deg = new Map();
  for (const [a, b] of res.segments) {
    deg.set(a, (deg.get(a) || 0) + 1);
    deg.set(b, (deg.get(b) || 0) + 1);
  }
  const set = new Set();
  for (const [sid, d] of deg) if (d === 1) set.add(sid);
  _lineEndCache = { key, set };
  return set;
}
function isLineEnd(sid) { return lineEndSet().has(sid); }

/* 线路末端站点（度=1 的站点）里，属于「线路画到但没有城市标记」的末端：
 * 城市层只给 17 个最近城市做了城市标记，其余线端（如 三门峡南、襄阳东、周口东、
 * 潍坊北…）就会变成没有名字的空线头。这里把每条线路的末端站都补上站点式标记，
 * 让「铁路线画到哪里，末端就标到哪里」。 */
function lineEndStations() {
  const res = state.data;
  if (!res || !res.segments || !res.edgeStations) return [];
  const deg = new Map();
  for (const [a, b] of res.segments) {
    deg.set(a, (deg.get(a) || 0) + 1);
    deg.set(b, (deg.get(b) || 0) + 1);
  }
  const names = res.stationNames || {};
  const cityOf = res.stationCity || {};
  const cityById = new Map((res.cities || []).map((c) => [c.id, c]));
  const edge = res.edgeStations || {};
  const out = [];
  for (const [sid, d] of deg) {
    if (d !== 1) continue;
    if (!names[sid] || !edge[sid]) continue;
    const c = cityById.get(cityOf[sid]);
    out.push({
      sid,
      name: names[sid],
      coords: edge[sid],
      cityId: cityOf[sid],
      cityName: c ? c.name : "",
      fastest: c ? c.fastest : null,
      dest: sid,
    });
  }
  return out;
}

/* 线路末端「最远到达」标记：复用放大后站点标记的 HTML 胶囊（.map-pin 彩色圆点 +
 * .pin-caption 深色胶囊名称+时长），由 drawMarkers 统一创建并画在线路/站点之上，
 * 点击直接打开该城市直达车次（与站点标记同一套交互）。 */
function terminalMarkers() {
  const seen = new Set();
  const out = [];
  const push = (f) => {
    if (!f || !f.coords || seen.has(f.sid)) return;
    seen.add(f.sid);
    const item = { id: f.dest, name: f.name, fastest: f.fastest, coords: f.coords, _terminal: true };
    out.push(makeMarker(item, false));
  };
  // 1) 最远两档到达城市（襄阳/临汾/武汉…）
  for (const f of visibleReferenceCities()) push(f);
  // 2) 其余每条线路末端站点（三门峡南、襄阳东、周口东、潍坊北、开封北…）
  const shown = new Set(currentMapItems().map((x) => x.city || x.id));
  if (state.origin.city) shown.add(state.origin.city);
  for (const f of lineEndStations()) {
    if (f.cityId && shown.has(f.cityId)) continue;   // 已有城市标记的末端不重复
    push(f);
  }
  return out.filter((m) => m.x >= 8 && m.x <= camera.width - 8 && m.y >= 8 && m.y <= camera.height - 8);
}

/* ---------------- markers ---------------- */

/* 站点级别：站名与所属城市名相同（或为其简称）的算「城市级主站」，
 * 其余（东/西/南/北/机场/镇名等）算「县级/次级站」。放最大时才显示次级站。 */
function isCityLevelStation(name, cityName) {
  if (!cityName) return true;
  const base = String(cityName).replace(/市$/, "");
  return name === cityName || name === base || name === base + "站";
}
function isCityLevelItem(item) {
  if (item.stations) return true;                       // city-level item
  return isCityLevelStation(item.name, item.cityName);  // station item
}
/* 站名基名（去方位/机场后缀），用于判断「同城同站」：邢台东/邢台 → 邢台、安阳东/安阳 → 安阳。 */
function stationBaseName(nm) {
  return String(nm || "").replace(/站$/, "").replace(/(?:航空港|机场)$/, "").replace(/[东西南北]$/, "");
}
/* 同一城市的「主城区站」合并成一个城市点（取最快到达站）；
 * 县级/次级站（站名基名 ≠ 城市名，如 高邑西、定州东、白洋淀）各自独立。 */
function mergeCityStations(items) {
  const groups = new Map(); // key -> { rep, stations: [] }
  const out = [];
  for (const it of items) {
    if (it.stations) { out.push(it); continue; }
    const cname = it.cityName || "";
    const isMain = cname && stationBaseName(it.name) === stationBaseName(cname);
    if (!isMain) { out.push(it); continue; }
    const k = it.city || cname;
    let g = groups.get(k);
    if (!g) { g = { rep: it, stations: [it] }; groups.set(k, g); }
    else {
      g.stations.push(it);
      if ((it.fastest || 0) < (g.rep.fastest || 0)) g.rep = it;
    }
  }
  for (const g of groups.values()) {
    // 城市点以「城市名」显示，坐标落在最快到达站上，点击看同城全部车站
    const rep = g.rep;
    out.push(Object.assign({}, rep, {
      id: rep.city || rep.id,
      name: rep.cityName || rep.name,
      stations: g.stations.slice().sort((a, b) => (a.fastest || 0) - (b.fastest || 0)),
      _merged: true,
    }));
  }
  return out;
}



function currentMapItems() {
  if (!state.data) return [];
  // 最大缩放（>= 4）：显示全部车站（含县级/次级小站）；同城主城区多站按城市合并
  if (camera.zoom >= countyLayerZoom) {
    return state.query.trim() && state.view === "city" ? state.data.cities : mergeCityStations(state.data.stations);
  }
  // 车站层（1.6 起）：只显示城市级主站；县级/次级站（东/西/南/北/机场等）只在
  // 最大缩放（>=4）时展开，避免中层级就挤满小站。
  if (camera.zoom >= stationLayerZoom) {
    if (state.query.trim() && state.view === "city") return state.data.cities;
    const all = mergeCityStations(state.data.stations);
    if (camera.zoom >= countyLayerZoom) return all;
    // 车站层：城市级主站 + 60 分钟内或车次多的站（地级市重要站，如图片基准），
    // 县镇级（较小车程/车次少）只在最大缩放展开。
    return all.filter((s) => isCityLevelItem(s) || (s.fastest != null && s.fastest <= 60) || (s.count || 0) >= 6);
  }
  // 城市层：只显示主要目的地城市（按地区）
  if (state.view === "city" || !state.query.trim()) {
    const list = state.data.cities;
    if (!state.query.trim()) return list.slice(0, camera.width < 480 ? 13 : 17);
    return list;
  }
  return state.data.stations.filter((s) => isCityLevelItem(s));
}

function boxOverlap(a, b) { return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1]; }
function boxOverlapLoosely(a, b, tol) { return a[0] < b[2] - tol && a[2] > b[0] + tol && a[1] < b[3] - tol && a[3] > b[1] + tol; }

/* 城市按一个点算：同一站名（淄博/淄博北、天津/天津西…）在地图上只画一个点，
 * 取最快的一个作为代表（显示「城市名 最快时长」，点击可看同城全部车站）。 */
function buildMapMarkers(items) {
  if (!state.data) return items;
  const edge = (state.data.edgeStations || {});
  const groups = new Map();
  for (const it of items) {
    if (it.stations) { // city-level item
      if (!it.coords) continue;
      const k = "C|" + it.name;
      const cur = groups.get(k);
      if (!cur || (it.fastest || 0) < (cur.fastest || 0)) groups.set(k, it);
      continue;
    }
    if (!it.coords) continue;
    // 同名站（淄博/淄博北、天津/天津西…）在车站层各自显示各自的点与标签；
    // 只有「不在底图上且同名」时才并入底图代表站（避免画在没有线路的空白处）。
    let k;
    if (!edge[it.id]) {
      const base = baseCityName(it.name);
      const repId = Object.keys(edge).find((id) => (state.data.stationNames || {})[id] && baseCityName(state.data.stationNames[id][0]) === base && isRepName(state.data.stationNames[id][0]));
      k = "S|" + (it.city || "") + "|" + (repId || it.name);
    } else {
      k = "S|" + (it.city || "") + "|" + it.name;
    }
    const cur = groups.get(k);
    if (!cur) { groups.set(k, it); continue; }
    const aEdge = !!edge[it.id], bEdge = !!edge[cur.id];
    const better = (it.fastest || 0) < (cur.fastest || 0) || ((it.fastest || 0) === (cur.fastest || 0) && aEdge && !bEdge);
    if (better) groups.set(k, it);
  }
  // 若分组里代表条目不在底图上（被归并），则把坐标换成底图上同名代表站的坐标
  const out = [];
  for (const it of groups.values()) {
    if (!it.stations && !edge[it.id]) {
      const base = baseCityName(it.name);
      const repId = Object.keys(edge).find((id) => (state.data.stationNames || {})[id] && baseCityName(state.data.stationNames[id][0]) === base && isRepName(state.data.stationNames[id][0]));
      if (repId && edge[repId]) {
        const nm = (state.data.stationNames || {})[repId][0];
        out.push(Object.assign({}, it, { coords: edge[repId], name: nm, _repId: repId }));
        continue;
      }
    }
    out.push(it);
  }
  return out;
}


/* 同城同名的站名（淄博/淄博北、青州市/青州市北、天津/天津西/天津南…）在地图上
 * 只显示代表站名：去后缀后同名的站点只保留一个（优先不带方位后缀的）。 */
function baseCityName(nm) {
  return String(nm || "").replace(/站$/, "").replace(/(?:航空港|机场)$/, "").replace(/[东西南北]$/, "");
}
function sameNameStation() { return true; }
function isRepName(nm) {
  const b = baseCityName(nm);
  if (!b) return true;
  // representative when the name equals its base (no 东/西/南/北 suffix) and not a 机场/航空港
  return nm === b;
}

function markerCoords(item) {
  // 若该站名在底图上已有代表站，且本条目本身不在底图上（被归并），
  // 则将标记画在代表站位置，保持"站名 ↔ 点"一一对应；不同名站不受影响。
  if (item && !item.stations && item.title && item.id) return item.coords;
  return item.coords;
}
function makeMarker(item, isOrigin) {
  const el = document.createElement("button");
  el.type = "button";
  const [x, y] = project(isOrigin ? originCoords() : item.coords);
  el.className = "map-pin " + (isOrigin ? "origin-point" : bandOf(item.fastest));
  el.style.left = x + "px";
  el.style.top = y + "px";
  if (!isOrigin) {
    el.dataset.destination = item.id;
    if (!item.stations && item.name !== undefined) el.classList.add("station-pin");
    el.title = item.name + (item.cityName && item.cityName !== item.name ? "" : "") + " · 最快 " + fmtDuration(item.fastest);
    if (item._terminal) el.classList.add("terminal-pin");
  } else {
    el.title = "回到起点全览 · " + (state.origin.stationName || "");
  }
  el.setAttribute("aria-label", el.title);
  el.innerHTML = '<i class="dot" aria-hidden="true"></i><span class="pin-caption">' +
    (isOrigin ? (state.origin.stationName || "起点") + " · 起点" : item.name + "<em>" + item.fastest + "′</em>") + "</span>";
  return { el, caption: el.lastElementChild, x, y, isOrigin, item };
}

function drawMarkers() {
  const { width, height } = camera;
  const layer = $("map-layer");
  const status = camera.zoom >= stationLayerZoom ? "车站层 · 放大看更多站名" : "城市层 · 放大看车站";
  if (layer.textContent !== status) layer.textContent = status;
  const stageBounds = mapStage.getBoundingClientRect();
  const controls = Array.from(mapStage.querySelectorAll(".map-title,.map-list-link,.map-legend,.zoom,.north,.map-credit"));
  const occupied = controls.map((e) => e.getBoundingClientRect())
    .filter((r) => r.width && r.height)
    .map((r) => [r.left - stageBounds.left - 4, r.top - stageBounds.top - 4, r.right - stageBounds.left + 4, r.bottom - stageBounds.top + 4]);
  if (state.stationLabelBoxes) for (const b of state.stationLabelBoxes) occupied.push(b);
  const items = currentMapItems();
  const points = [];
  const oc = originCoords();
  if (state.origin.station && oc) {
    const o = makeMarker({ id: "__origin", name: state.origin.name, fastest: 0 }, true);
    if (o.x >= 8 && o.x <= width - 8 && o.y >= 8 && o.y <= height - 8) points.push(o);
  }
  for (const item of buildMapMarkers(items)) {
    if (!item.coords) continue;
    let coords = item.coords;
    if (item.stations && item.stations.length) {
      // 城市标记落在「最快到达站」的节点上（如 保定 → 保定东），与底图线路对齐
      const fast = item.stations.slice().sort((a, b) => (a.fastest || 0) - (b.fastest || 0))[0];
      const st = (state.data.stations || []).find((x) => x.id === fast.id);
      const edge = (state.data.edgeStations || {});
      if (st && edge[fast.id]) coords = edge[fast.id];
      else if (st && st.coords) coords = st.coords;
    }
    const m = makeMarker(Object.assign({}, item, { coords }), false);
    if (m.x >= 8 && m.x <= width - 8 && m.y >= 8 && m.y <= height - 8) points.push(m);
  }
  // 城市层：在线路末端追加「最远到达」标记（与站点标记同款 HTML 胶囊，画在最上面）
  if (camera.zoom < stationLayerZoom) {
    for (const tm of terminalMarkers()) points.push(tm);
  }
  markers.replaceChildren(...points.map((p) => p.el));
  // 每个 pin 的圆点占位单独标记，供标签判断时排除「自己的圆点」
  for (const p of points) {
    p.labelWidth = p.caption.offsetWidth;
    p.labelHeight = p.caption.offsetHeight;
    const gap = p.isOrigin ? 10 : 5;
    p._dotBox = [p.x - gap, p.y - gap, p.x + gap, p.y + gap];
  }
  ctx.save();
  ctx.lineWidth = 0.85;
  ctx.strokeStyle = "rgba(192,228,215,.73)";
  // 标签摆放：以圆点为中心，在 16 个方向上由近到远找空位（环半径 18–72px）。
  //  - 标签只要能在圆点旁放下，就直接贴着圆点（不画引线）；
  //  - 只有标签边沿离圆点超过 24px 时才补一条细短引线；
  //  - 放不下就只留圆点（不显示文字），不做长距离引线。
  const nearRings = [18, 22, 26, 30, 34, 38, 42, 46, 50, 55, 60, 66, 72];
  const midRings = [];
  const dirs = [];
  for (let deg = 0; deg < 360; deg += 22.5) {
    const rad = (deg * Math.PI) / 180;
    dirs.push([Math.cos(rad), Math.sin(rad)]);
  }
  const placed = [];
  const tryPlace = (p, rings) => {
    const w = p.labelWidth, h = p.labelHeight;
    for (const r of rings) {
      for (const [dx, dy] of dirs) {
        // 椭圆半径：横向需要更多空间（标签宽），纵向够高低即可
        const rx = dx * (r + w / 2 - 6), ry2 = dy * (r + h / 2 - 4);
        const left = p.x + rx - w / 2, top = p.y + ry2 - h / 2;
        const box = [left - 1, top - 1, left + w + 1, top + h + 1];
        if (box[0] < 3 || box[1] < 3 || box[2] > width - 3 || box[3] > height - 3) continue;
        if (occupied.some((o) => boxOverlap(box, o))) continue;
        // 允许压到别的圆点（圆点在标签下面仍然看得见），只避让别的标签与控件
        if (placed.some((o) => boxOverlap(box, o))) continue;
        return box;
      }
    }
    return null;
  };
  // 紧贴放置（允许 2px 轻微贴边，换取更多标签贴在圆点旁）
  const tryPlace2 = (p, rings) => {
    const w = p.labelWidth, h = p.labelHeight;
    for (const r of rings) {
      for (const [dx, dy] of dirs) {
        const rx = dx * (r + w / 2 - 6), ry2 = dy * (r + h / 2 - 4);
        const left = p.x + rx - w / 2, top = p.y + ry2 - h / 2;
        const box = [left - 1, top - 1, left + w + 1, top + h + 1];
        if (box[0] < 3 || box[1] < 3 || box[2] > width - 3 || box[3] > height - 3) continue;
        if (occupied.some((o) => boxOverlapLoosely(box, o, 2))) continue;
        if (placed.some((o) => boxOverlapLoosely(box, o, 2))) continue;
        return box;
      }
    }
    return null;
  };
  const showLabel = (p, box) => {
    const [left, top] = box;
    p.caption.style.left = left + 2 - p.x + "px";
    p.caption.style.top = top + 2 - p.y + "px";
    // 只有标签离圆点确实较远（> 15px）时才画一小段细引线；贴着的就不画
    const gx = Math.max(left + 2, Math.min(p.x, left + p.labelWidth));
    const gy = Math.max(top + 2, Math.min(p.y, top + p.labelHeight));
    const dist = Math.hypot(gx - p.x, gy - p.y);
    if (dist > 24) {
      ctx.strokeStyle = "rgba(192,228,215,.42)";
      ctx.lineWidth = 0.7;
      ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(gx, gy); ctx.stroke();
    }
    placed.push(box);
  };
  // 近位（无引线） → 放不下退到 34–44px（很短引线） → 再不行就只留圆点
  for (const p of points) {
    if (p.item && p.item._terminal) {
      // 最远到达标记：标签固定贴在圆点右侧（与放大后站点胶囊同一位置关系），必显
      const box = [p.x + 7, p.y - p.labelHeight / 2, p.x + 7 + p.labelWidth, p.y + p.labelHeight / 2];
      showLabel(p, box);
      continue;
    }
    let box = tryPlace(p, nearRings);
    if (!box) box = tryPlace2(p, nearRings);
    if (!box) box = tryPlace(p, midRings);
    if (box) { showLabel(p, box); continue; }
    p.caption.remove(); p.el.classList.add("simple");
  }
  ctx.restore();
  // 记录真正显示了 HTML 站名胶囊的站点（simple 的不算），供画布站名补位用
  const captioned = points.filter((p) => !p.isOrigin && p.el.dataset.destination && !p.el.classList.contains("simple"));
  state.captionedIds = new Set(captioned.map((p) => p.el.dataset.destination));
  state.captionedNames = new Set(captioned.map((p) => p.item && p.item.name).filter(Boolean));
}

function placeLabel(x, y, w, h, occupied, segs, forcedGap) {
  const { width, height } = camera;
  const gaps = forcedGap != null ? [forcedGap] : [9, 14, 21, 30, 42, 56];
  // try nearest-first: right, left, above, below, then the four corners at increasing distance
  for (const gap of gaps) {
    const positions = [
      [x + gap, y - h / 2], [x - gap - w, y - h / 2],
      [x - w / 2, y - gap - h], [x - w / 2, y + gap],
      [x + gap, y - gap - h], [x - gap - w, y - gap - h], [x + gap, y + gap], [x - gap - w, y + gap],
      // 紧贴圆点的少量偏移（标签压在圆点半边附近，仍不用引线）
      [x + gap * 0.55, y - h + 2], [x - w + gap * 0.55, y - h + 2],
      [x + gap * 0.55, y - 2], [x - w + gap * 0.55, y - 2],
      [x + gap, y - h * 0.78], [x - gap - w, y - h * 0.78],
    ];
    for (const [left, top] of positions) {
      const box = [left - 1, top - 1, left + w + 1, top + h + 1];
      if (box[0] < 3 || box[1] < 3 || box[2] > width - 3 || box[3] > height - 3) continue;
      if (occupied.some((o) => boxOverlap(box, o))) continue;
      if (segs && gap <= 14 && segs.some(([[x1, y1], [x2, y2]]) => segmentHitsBox(x1, y1, x2, y2, box))) continue;
      return box;
    }
  }
  return null;
}

function placeLabelFar(x, y, w, h, occupied) {
  const { width, height } = camera;
  for (const r of [58, 72, 88, 105, 125, 150]) {
    const cand = [];
    for (let a = 0; a < 16; a++) {
      const ang = (Math.PI * 2 * a) / 16;
      cand.push([x + Math.cos(ang) * r - w / 2, y + Math.sin(ang) * r - h / 2]);
    }
    for (const [left, top] of cand) {
      const box = [left - 1, top - 1, left + w + 1, top + h + 1];
      if (box[0] < 3 || box[1] < 3 || box[2] > width - 3 || box[3] > height - 3) continue;
      if (occupied.some((o) => boxOverlap(box, o))) continue;
      return box;
    }
  }
  return null;
}

function resizeMap() {
  camera.width = mapStage.clientWidth;
  camera.height = mapStage.clientHeight;
  const scale = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(camera.width * scale);
  canvas.height = Math.round(camera.height * scale);
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  drawMap();
}

/* 相机可移动的最大范围：放大到 z 时，地图内容比视口大 z 倍，最多只能把边
 * 对齐到视口边缘，也就是 |camera.x| <= width*(z-1)/2、|camera.y| <= height*(z-1)/2。
 * 超过就会出现「视野外的空白」，这里统一夹住（拖动、缩放、代码设置都走这里）。 */
function clampCamera() {
  if (camera.zoom <= 1) { camera.x = 0; camera.y = 0; return; }
  const [w, s, e, n] = viewBounds();
  const scale = fitScale() * camera.zoom;
  const cx = (w + e) / 2, cy = (n + s) / 2;
  // 视野内地图（地形底图）在 camera.x/y = 0 时的屏幕矩形
  const left0 = camera.width / 2 + (w - cx) * scale;
  const right0 = camera.width / 2 + (e - cx) * scale;
  const top0 = camera.height / 2 + (cy - n) * scale * 1.26;
  const bottom0 = camera.height / 2 + (cy - s) * scale * 1.26;
  // 平移 x ∈ [W - right0, -left0]：左右都不允许拖出底图；若底图比视口小（不会发生），则居中
  const minX = camera.width - right0, maxX = -left0;
  const minY = camera.height - bottom0, maxY = -top0;
  camera.x = minX <= maxX ? Math.max(minX, Math.min(maxX, camera.x)) : (minX + maxX) / 2;
  camera.y = minY <= maxY ? Math.max(minY, Math.min(maxY, camera.y)) : (minY + maxY) / 2;
}

function zoomMap(multiplier, px = camera.width / 2, py = camera.height / 2) {
  const before = camera.zoom;
  camera.zoom = Math.max(1, Math.min(8, camera.zoom * multiplier));
  if (camera.zoom <= 1) { camera.x = 0; camera.y = 0; drawMap(); return; }
  const k = camera.zoom / before;
  camera.x = (camera.x + camera.width / 2 - px) * k - camera.width / 2 + px;
  camera.y = (camera.y + camera.height / 2 - py) * k - camera.height / 2 + py;
  clampCamera();
  drawMap();
}

/* ---------------- origin picker ---------------- */
const originBtn = $("origin-btn");
const originPanel = $("origin-panel");
const originSearch = $("origin-search");
const originList = $("origin-list");
let originResults = [];

async function openOriginPanel() {
  originPanel.hidden = false;
  originBtn.setAttribute("aria-expanded", "true");
  originSearch.value = "";
  await loadOriginResults("");
  originSearch.focus();
}
function closeOriginPanel() {
  originPanel.hidden = true;
  originBtn.setAttribute("aria-expanded", "false");
}
async function loadOriginResults(q) {
  try {
    const res = await api("/api/origins", { q });
    originResults = res.cities || [];
    renderOriginList();
  } catch (e) {
    originList.innerHTML = '<div class="empty-origin">加载失败：' + e.message + "</div>";
  }
}
function renderOriginList() {
  if (!originResults.length) {
    originList.innerHTML = '<div class="empty-origin">没有找到匹配的城市或车站</div>';
    return;
  }
  originList.innerHTML = originResults.map((c) =>
    '<button type="button" class="origin-item' + (c.id === state.origin.city ? " active" : "") + '" role="option" data-city="' + c.id + '" data-name="' + c.name + '"><i class="dot"></i><b>' + c.name + "</b><small>" + (c.province && c.province !== c.name ? c.province : "") + "</small></button>"
  ).join("");
}
originBtn.addEventListener("click", () => (originPanel.hidden ? openOriginPanel() : closeOriginPanel()));
originBtn.addEventListener("keydown", (e) => { if (e.key === "ArrowDown" && originPanel.hidden) { e.preventDefault(); openOriginPanel(); } });
originSearch.addEventListener("input", () => loadOriginResults(originSearch.value));
originSearch.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && originResults.length) { e.preventDefault(); selectOrigin(originResults[0]); }
  if (e.key === "Escape") closeOriginPanel();
});
originList.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-city]");
  if (!btn) return;
  selectOrigin(originResults.find((c) => c.id === btn.dataset.city));
});
document.addEventListener("pointerdown", (e) => {
  if (!originPanel.hidden && !e.target.closest(".origin-box")) closeOriginPanel();
});

async function selectOrigin(city, station) {
  if (!city) return;
  closeOriginPanel();
  state.origin = { city: city.id, name: city.name, province: city.province || "", coords: city.coords || null, station: "?" };
  state.stationCoords = {}; state.labelStations = {}; state.stationCity = {};
  // update URL hash for sharing
  history.replaceState(null, "", "#city=" + encodeURIComponent(city.id));
  await reload();
}

function stationCoordLookup(sid) {
  const res = state.data;
  if (!res) return null;
  for (const stn of (res.stations || [])) if (stn.id === sid) return stn.coords;
  for (const c of (res.cities || [])) for (const stn of (c.stations || [])) if (stn.id === sid) return stn.coords;
  return null;
}

/* ---------------- data loading ---------------- */
async function reload() {
  if (!state.origin.city) return;
  try {
    const params = { city: state.origin.city, limit: state.limit, date: state.date, kind: state.kind ? "g" : "", sort: state.sort, view: state.view, q: state.query, station: state.origin.station && state.origin.station !== "?" ? state.origin.station : "" };
    const res = await api("/api/origin", params);
    state.data = res;
    state.dates = res.dates;
    state.stationCoords = {};
    for (const stn of (res.stations || [])) state.stationCoords[stn.id] = stn.coords;
    state.lineChains = res.lines || [];
    state.lineSegs = res.segments || [];
    state.labelStations = state.labelStations || {};
    state.stationCity = state.stationCity || {};
    for (const [sid, coords] of Object.entries(res.edgeStations || {})) {
      state.stationCoords[sid] = coords;
    }
    for (const [sid, name] of Object.entries(res.stationNames || {})) state.labelStations[sid] = [name];
    for (const [sid, cid] of Object.entries(res.stationCity || {})) state.stationCity[sid] = cid;
    // stations that appear in edges but not in the current view also need coords for lines
    for (const [sid, coords] of Object.entries(res.edgeStations || {})) {
      if (!state.stationCoords[sid]) state.stationCoords[sid] = coords;
    }
    // origin coords must exist for lines even when it is not a destination
    if (res.origin && res.origin.coords) state.stationCoords[res.origin.station] = state.stationCoords[res.origin.station] || res.origin.coords;
    state.origin = Object.assign({}, state.origin, {
      name: res.origin.name, province: res.origin.province, station: res.origin.station,
      stationName: res.origin.stationName, stations: res.origin.stations,
    });
    if (!state.origin.coords) {
      const originStation = res.stations.find((s) => s.id === res.origin.station);
      // origin station coordinates are not in results; derive from geo city center
      state.origin.coords = (state.geo ? (state.geo.cities.find((c) => c.id === res.origin.city) || {}).coords : null) || null;
    }
    applyMeta();
    render();
  } catch (e) {
    $("result-list").innerHTML = '<div class="empty">加载失败：' + e.message + '<br><button type="button" id="retry">重试</button></div>';
    const retry = $("retry"); if (retry) retry.addEventListener("click", reload);
  }
}

function applyMeta() {
  if (!state.data) return;
  $("origin-name").textContent = state.origin.name;
  $("origin-station").textContent = state.origin.stationName + (state.origin.stations.length > 1 ? "" : "");
  $("title-city").textContent = state.origin.name;
  document.title = state.origin.name + "高铁 3 小时直达圈 · 直达圈";
  $("stat-cities").textContent = state.data.cities.length;
  $("stat-stations").textContent = state.data.stations.length;
  $("snapshot-date").textContent = state.meta ? state.meta.snapshot : "";
  // origin station chips
  const chips = $("origin-stations");
  if (state.data.origin.stations.length > 1) {
    chips.innerHTML = "<span>出发站</span>" + state.data.origin.stations.map((s) =>
      '<button type="button" class="station-chip" data-station="' + s.id + '" aria-pressed="' + (s.id === state.origin.station) + '">' + s.name + "</button>"
    ).join("");
  } else chips.innerHTML = "";
  // date options
  if (state.dates.length) {
    const sel = $("date");
    if (sel.options.length !== state.dates.length + 1) {
      sel.innerHTML = '<option value="-1">全部日期</option>' + state.dates.map((d, i) => '<option value="' + i + '">' + d.slice(5).replace("-", " 月 ") + " 日</option>").join("");
      sel.value = String(state.date);
    }
  }
  if (state.meta) {
    const ga = state.meta.source;
    $("source-link").href = ga || "https://github.com/wensimehrp/chinese-railway-gtfs";
  }
}

function render() {
  const res = state.data;
  if (!res) return;
  const items = state.view === "city" ? res.cities : res.stations;
  const label = (res.dateIndex >= 0 ? state.dates[res.dateIndex].slice(5).replace("-", " 月 ") + " 日 · " : "") + (state.view === "station" ? "车站" : "地区");
  $("result-count").textContent = items.length;
  $("results-desc").textContent = label + " · 最快直达车程";
  const list = $("result-list");
  if (!items.length) {
    list.innerHTML = '<div class="empty">没有符合条件的目的地<br><button type="button" id="reset-filters">清除筛选</button></div>';
    $("reset-filters").addEventListener("click", resetFilters);
  } else {
    list.innerHTML = items.map((item) => {
      const subtitle = state.view === "city"
        ? (item.name === state.origin.name ? "本市" : item.province) + " · " + item.stations[0].name + (item.stations.length > 1 ? "等 " + item.stations.length + " 站" : "")
        : (item.cityName !== item.name ? item.cityName + " · " : "") + item.cityProvince + " · " + item.trips[0][0] + " " + fmtClock(item.trips[0][1] > 1440 ? item.trips[0][1] - 1440 : item.trips[0][1]) + " 发";
      return '<button type="button" class="city-row ' + bandOf(item.fastest) + '" data-destination="' + item.id + '"><i class="dot" aria-hidden="true"></i><span class="city-text"><b>' +
        item.name + "</b><small>" + subtitle + '</small></span><span class="duration">' + fmtDuration(item.fastest) + '</span><span class="chevron" aria-hidden="true">›</span></button>';
    }).join("");
  }
  list.scrollTop = 0;
  drawMap();
}

function resetFilters() {
  $("search").value = "";
  state.query = "";
  state.kind = false;
  state.limit = "180";
  state.date = -1;
  $("date").value = "-1";
  $("g-only").setAttribute("aria-pressed", "false");
  document.querySelectorAll("[data-limit]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.limit === "180")));
  reload();
}

/* ---------------- detail dialog ---------------- */
const dialog = $("city-dialog");
function findDestination(id) {
  const res = state.data;
  const inStations = res.stations.find((s) => s.id === id);
  const inCities = res.cities.find((c) => c.id === id);
  const inStationsView = state.view === "station";
  return { station: inStations, city: inCities, asCity: inStationsView && inCities ? false : !!inCities };
}
function tripTable(station) {
  const trips = station.trips;
  const dates = state.dates;
  $("station-summary").textContent = trips.length + " 条直达车次记录 · 最快 " + fmtDuration(station.fastest);
  const showDays = state.date < 0;
  $("trip-rows").innerHTML = trips.map(([code, depart, elapsed, days]) => {
    const arrival = depart + elapsed;
    const operating = dates.filter((_, i) => days & (1 << i)).map((d) => d.slice(5).replace("-", "/"));
    const dayCell = showDays
      ? '<td class="train-days" title="' + operating.join("、") + '">' + (operating.length === dates.length ? "每日" : operating.length + " 天") + "</td>"
      : "";
    return "<tr><th scope='row'>" + code + "</th><td>" + fmtClock(depart) + "</td><td>" + fmtClock(arrival) + (arrival >= 1440 ? " 次日" : "") + "</td><td>" + fmtDuration(elapsed) + "</td>" + dayCell + "</tr>";
  }).join("");
  if (!trips.length) $("trip-rows").innerHTML = '<tr><td colspan="5">当前筛选条件下没有车次</td></tr>';
}

/* 按城市合并后的点：车站层里同城主城区站（邢台/邢台东）只显示一个点，
 * 点击时需要把该城市在 stations 里的全部站（带 trips 完整数据）列出来。 */
function destinationStationsFor(id) {
  const res = state.data;
  const city = res.cities.find((c) => c.id === id);
  if (!city) return [];
  const ids = new Set((city.stations || []).map((s) => s.id));
  return res.stations.filter((s) => ids.has(s.id) || s.city === id);
}

function openDestination(id) {
  const pos = findDestination(id);
  if (!pos.station && !pos.city) return;
  const city = pos.city;
  // stations in city view are summary objects {id,name,fastest}; full trips are in res.stations
  const full = city ? destinationStationsFor(id).sort((a, b) => (a.fastest || 0) - (b.fastest || 0)) : [];
  const stations = city ? (full.length ? full : city.stations) : null;
  if (city && !stations) city.stations = [];
  const cityName = city ? city.name : pos.station.name;
  const detailLabel = city ? city.province + " · " + (stations.length > 1 ? stations.length + " 个到达站" : "1 个到达站") : (pos.station.cityName !== pos.station.name ? pos.station.cityName + " · " : "") + pos.station.cityProvince;
  const fastest = city ? city.fastest : pos.station.fastest;
  const list = full.length > 1 ? full : [];
  $("city-detail").innerHTML =
    '<form method="dialog"><button class="close" aria-label="关闭">×</button></form>' +
    '<h2 id="city-title">' + state.origin.name + " → " + cityName + "</h2>" +
    '<div class="route-summary"><b>最快 ' + fmtDuration(fastest) + "</b><span>" + detailLabel + "</span></div>" +
    (list.length > 1 ? '<label class="station-select">到达站<select id="city-station">' + list.map((s) => '<option value="' + s.id + '">' + s.name + " · " + fmtDuration(s.fastest) + "</option>").join("") + "</select></label>" : "") +
    '<p id="station-summary"></p><div class="train-list" tabindex="0" aria-label="直达车次"><table><thead><tr><th scope="col">车次</th><th scope="col">' + (state.origin.stationName || "出发") + '发</th><th scope="col">到站</th><th scope="col">车程</th>' + (state.date < 0 ? '<th scope="col">运行日</th>' : "") + '</tr></thead><tbody id="trip-rows"></tbody></table></div>' +
    '<p>' + (state.date < 0 ? "选择日期可查看当天车次。" : "乘车日期 " + state.dates[state.date] + "。") + " 以上为直达车次与车次时间。</p>";
  const target = list.length ? list : [pos.station];
  const select = $("city-station");
  if (select) {
    select.addEventListener("change", () => {
      const s = target.find((x) => x.id === select.value);
      if (s) tripTable(s);
      dialog.querySelector(".train-list").scrollTop = 0;
    });
  }
  if (target[0]) tripTable(target[0]);
  dialog.showModal();
}

/* ---------------- events ---------------- */
const search = $("search");
const dateSel = $("date");
search.addEventListener("input", () => {
  state.query = search.value;
  $("clear").hidden = !search.value;
  camera.zoom = 1; camera.x = 0; camera.y = 0;
  reload();
});
$("clear").addEventListener("click", () => { search.value = ""; state.query = ""; $("clear").hidden = true; reload(); search.focus(); });
dateSel.addEventListener("change", () => { state.date = Number(dateSel.value); reload(); });
$("sort").addEventListener("change", (e) => { state.sort = e.target.value; reload(); });
$("view").addEventListener("change", (e) => { state.view = e.target.value; reload(); });
document.querySelectorAll("[data-limit]").forEach((b) => b.addEventListener("click", () => {
  document.querySelector('[data-limit][aria-pressed="true"]').setAttribute("aria-pressed", "false");
  b.setAttribute("aria-pressed", "true");
  state.limit = b.dataset.limit;
  reload();
}));
$("g-only").addEventListener("click", (e) => { state.kind = !state.kind; e.currentTarget.setAttribute("aria-pressed", String(state.kind)); reload(); });
$("origin-stations").addEventListener("click", (e) => {
  const chip = e.target.closest("[data-station]");
  if (!chip || chip.dataset.station === state.origin.station) return;
  state.origin.station = chip.dataset.station;
  reload();
});
$("result-list").addEventListener("click", (e) => {
  const row = e.target.closest("[data-destination]");
  if (row) openDestination(row.dataset.destination);
});
markers.addEventListener("click", (e) => {
  const m = e.target.closest(".map-pin");
  if (!m) return;
  if (m.classList.contains("origin-point")) { $("map-reset").click(); return; }
  openDestination(m.dataset.destination);
});
$("about").addEventListener("click", () => $("about-dialog").showModal());
document.querySelectorAll("dialog").forEach((d) => d.addEventListener("click", (e) => { if (e.target === d) d.close(); }));
$("zoom-in").addEventListener("click", () => {
  // 点一次「＋」直接从城市层进入车站层，并聚焦到石家庄周边（北京/天津方向
  // 的霸州西、胜芳等站在视野内），再点继续放大细看。
  if (camera.zoom < stationLayerZoom) {
    camera.zoom = stationLayerZoom;
    camera.x = 0; camera.y = 0;
    drawMap();
    // focus around Hebei (116.3, 38.9) so 霸州西/胜芳 and 北京-石家庄 corridor are visible
    if (state.origin.city === "130100") {
      const [tx, ty] = project([116.15, 38.75]);
      camera.x -= (tx - camera.width / 2) * 0.55;
      camera.y -= (ty - camera.height / 2) * 0.55;
      clampCamera();
      drawMap();
    }
    return;
  }
  zoomMap(1.28);
});

$("zoom-out").addEventListener("click", () => zoomMap(1 / 1.28));
$("map-reset").addEventListener("click", () => { camera.zoom = 1; camera.x = 0; camera.y = 0; drawMap(); });
let drag;
mapStage.addEventListener("pointerdown", (e) => {
  if (e.target !== canvas || e.button !== 0) return;
  drag = { id: e.pointerId, x: e.clientX, y: e.clientY, ox: camera.x, oy: camera.y, moved: false };
  try { canvas.setPointerCapture(e.pointerId); } catch {}
  mapStage.classList.add("dragging");
});
mapStage.addEventListener("pointermove", (e) => {
  if (!drag || drag.id !== e.pointerId) return;
  camera.x = drag.ox + e.clientX - drag.x;
  camera.y = drag.oy + e.clientY - drag.y;
  clampCamera();
  drawMap();
});
for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) canvas.addEventListener(ev, () => { drag = undefined; mapStage.classList.remove("dragging"); });
// 滚轮缩放（以鼠标为中心，同样受最大视野边距限制）
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  const r = canvas.getBoundingClientRect();
  const px = e.clientX - r.left, py = e.clientY - r.top;
  zoomMap(e.deltaY < 0 ? 1.12 : 1 / 1.12, px, py);
}, { passive: false });
new ResizeObserver(resizeMap).observe(mapStage);

/* ---------------- boot ---------------- */
async function boot() {
  try {
    const [meta, geo, borders] = await Promise.all([api("/api/meta"), api("/api/geo"), api("/api/borders")]);
    state.meta = meta;
    state.geo = geo;
    state.borders = borders.rings || [];
    loadTerrain();
    fetch("/basemap.json").then((r) => (r.ok ? r.json() : null)).then((bm) => {
      if (bm && Array.isArray(bm.borders) && bm.borders.length) { state.borders = bm.borders; if (state.data) drawMap(); }
    }).catch(() => {});
    $("about-snapshot").textContent = "快照发布于 " + meta.snapshot + "，覆盖 " + meta.dates[0] + " 至 " + meta.dates[meta.dates.length - 1] + " 的直达车次记录。";
    // initial origin from URL hash or default Shijiazhuang
    let cityId = "130100";
    const m = /city=([0-9a-zA-Z]+)/.exec(location.hash || "");
    if (m) cityId = m[1];
    let city = geo.cities.find((c) => c.id === cityId) || geo.cities.find((c) => c.id === "130100") || geo.cities[0];
    state.origin = { city: city.id, name: city.name, province: city.province, coords: city.coords, station: "?" };
    resizeMap();
    await reload();
  } catch (e) {
    $("result-list").innerHTML = '<div class="empty">无法连接数据服务：' + e.message + "<br><small>请确认后端 API 已启动（默认 http://127.0.0.1:8787）</small></div>";
  }
}
window.addEventListener("hashchange", () => { const m = /city=([0-9a-zA-Z]+)/.exec(location.hash || ""); if (m && m[1] !== state.origin.city && state.geo) { const city = state.geo.cities.find((c) => c.id === m[1]); if (city) selectOrigin(city); } });
boot();
