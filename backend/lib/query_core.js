"use strict";
/* Shared nationwide query core (CommonJS).
 *
 * Loaded by the backend API and bundled by the WeChat mini program so both
 * platforms return identical results. All timetable logic lives here.
 */

function normalizeQuery(query) {
  return String(query == null ? "" : query).trim().toUpperCase();
}

function prep(snapshot) {
  if (!snapshot || snapshot.__prepared) return snapshot;
  const byOrigin = new Map(); // origin station id -> departure rows
  const index = new Map();     // origin station id -> arrival rows
  for (const row of snapshot.departures) {
    if (!byOrigin.has(row[0])) byOrigin.set(row[0], []);
    byOrigin.get(row[0]).push(row);
  }
  for (const row of snapshot.arrivals) {
    if (!index.has(row[1])) index.set(row[1], []);
    index.get(row[1]).push(row);
  }
  Object.defineProperty(snapshot, "__prepared", { value: true, enumerable: false });
  snapshot.__byOrigin = byOrigin;
  snapshot.__byArrival = index;
  snapshot.__max = (snapshot.window && snapshot.window.max_minutes) || 180;
  return snapshot;
}

/** Distinct direct trips leaving `originStop` within `maxMinutes` (one row per arrival station). */
function tripsFrom(snapshot, originStop, maxMinutes) {
  prep(snapshot);
  const rows = snapshot.__byOrigin.get(originStop) || [];
  const max = Math.max(1, Math.min(maxMinutes || snapshot.__max, snapshot.__max));
  const out = [];
  for (const r of rows) {
    if (r[2] > 0 && r[2] <= max) out.push({ code: r[3], depart: r[4], arrival: r[1], elapsed: r[2], days: r[5] });
  }
  return out;
}

/** Trips arriving at `stationStop` (used by the station detail page). */
function tripsTo(snapshot, stationStop, maxMinutes) {
  prep(snapshot);
  const rows = snapshot.__byArrival.get(stationStop) || [];
  const max = Math.max(1, Math.min(maxMinutes || snapshot.__max, snapshot.__max));
  return rows.filter((r) => r[2] > 0 && r[2] <= max)
    .map((r) => ({ origin: r[0], code: r[3], depart: r[4], elapsed: r[2], days: r[5] }))
    .sort((a, b) => a.elapsed - b.elapsed || a.depart - b.depart || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
}

function dayHas(days, dayIndex) {
  return dayIndex == null || dayIndex < 0 || (days & (1 << dayIndex)) !== 0;
}

function compareName(a, b) {
  return String(a).localeCompare(String(b), "zh-CN");
}

/**
 * Query one origin station.
 * options: {limit:'180'|'60'|'120'|'180-only', date:index|-1, kind:false|true,
 *           sort:'fast'|'slow'|'name', view:'station'|'city', query:''}
 * Returns {origin, originCity, dates, dateIndex, stations[], cities[], result[]}
 *   stations: [{id,name,coords,city,cityName,cityProvince,fastest,count,trips:[[code,depart,elapsed,days]]}]
 *   cities:   [{id,name,province,coords,fastest,stations:[...]}]
 *   result:   the view selected by options.view
 */
function queryOrigin(snapshot, originStop, options) {
  prep(snapshot);
  const opt = Object.assign({ limit: "180", date: -1, kind: false, sort: "fast", view: "station", query: "" }, options || {});
  const query = normalizeQuery(opt.query);
  const onlyBand = opt.limit === "180-only";
  const max = onlyBand ? snapshot.__max : Number(opt.limit) || snapshot.__max;
  const day = opt.date == null ? -1 : Number(opt.date);
  const byStation = new Map();
  for (const t of tripsFrom(snapshot, originStop, max)) {
    if (t.arrival === originStop) continue;
    if (opt.kind && t.code.charAt(0) !== "G") continue;
    if (!dayHas(t.days, day)) continue;
    const st = snapshot.stations[t.arrival];
    if (!st) continue;
    const cityId = snapshot.station_city[t.arrival] || "";
    const city = snapshot.cities[cityId] || [st[0], "", [st[1], st[2]]];
    if (query && !(st[0].includes(query) || city[0].includes(query) || t.code.includes(query))) continue;
    let entry = byStation.get(t.arrival);
    if (!entry) {
      entry = { id: t.arrival, name: st[0], coords: [st[1], st[2]], city: cityId, cityName: city[0], cityProvince: city[1], trips: [] };
      byStation.set(t.arrival, entry);
    }
    entry.trips.push([t.code, t.depart, t.elapsed, t.days]);
  }
  let stations = [];
  for (const s of byStation.values()) {
    s.trips.sort((a, b) => a[2] - b[2] || a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    if (onlyBand && !(s.trips[0][2] > 120)) continue;
    s.fastest = s.trips[0][2];
    s.count = s.trips.length;
    stations.push(s);
  }
  const groups = new Map();
  for (const s of stations) {
    let g = groups.get(s.city);
    if (!g) { g = { id: s.city, name: s.cityName, province: s.cityProvince, stations: [] }; groups.set(s.city, g); }
    g.stations.push(s);
  }
  const cities = [];
  for (const g of groups.values()) {
    g.stations.sort((a, b) => a.fastest - b.fastest || compareName(a.name, b.name));
    g.fastest = g.stations[0].fastest;
    g.coords = g.stations[0].coords;
    if (onlyBand && !(g.fastest > 120)) continue;
    cities.push(g);
  }
  if (onlyBand) {
    const ok = new Set(cities.map((c) => c.id));
    stations = stations.filter((s) => ok.has(s.city));
  }
  if (opt.sort === "name") {
    stations.sort((a, b) => compareName(a.name, b.name));
    cities.sort((a, b) => compareName(a.name, b.name));
  } else if (opt.sort === "slow") {
    stations.sort((a, b) => b.fastest - a.fastest || compareName(a.name, b.name));
    cities.sort((a, b) => b.fastest - a.fastest || compareName(a.name, b.name));
  } else {
    stations.sort((a, b) => a.fastest - b.fastest || compareName(a.name, b.name));
    cities.sort((a, b) => a.fastest - b.fastest || compareName(a.name, b.name));
  }
  return {
    origin: originStop, originCity: snapshot.station_city[originStop] || "", dates: snapshot.dates,
    dateIndex: day, stations, cities, result: opt.view === "city" ? cities : stations,
  };
}

module.exports = { normalizeQuery, prep, tripsFrom, tripsTo, queryOrigin, compareName, dayHas };
