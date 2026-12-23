"use strict";
/* Loads and caches the current snapshot plus the static geo/network data. */
const zlib = require("zlib");
const core = require("./query_core");

const SNAPSHOT_TTL_MS = 60 * 1000;

function createDataset(storage, meta) {
  let cache = { id: null, snapshot: null, at: 0 };
  let geoCache = null;

  async function snapshotKey() {
    const cur = await meta.current();
    return cur;
  }

  async function loadGeo() {
    if (geoCache) return geoCache;
    const buf = await storage.get("geo.json");
    if (!buf) throw new Error("geo.json missing from storage (run the update job once)");
    geoCache = JSON.parse(buf.toString("utf8"));
    return geoCache;
  }

  async function loadSnapshot(force = false) {
    const cur = await snapshotKey();
    if (!cur) return null;
    if (!force && cache.id === cur.id && Date.now() - cache.at < SNAPSHOT_TTL_MS) return cache.snapshot;
    const buf = await storage.get(cur.key);
    if (!buf) throw new Error(`snapshot ${cur.key} missing in storage`);
    const snapshot = JSON.parse(zlib.gunzipSync(buf).toString("utf8"));
    snapshot.__meta = { id: cur.id, key: cur.key };
    core.prep(snapshot);
    if (Array.isArray(snapshot.lines)) {
      const index = new Map();
      for (const [route, depart, chain] of snapshot.lines) index.set(route + "|" + depart, chain);
      snapshot.__linesIndex = index;
      delete snapshot.lines;
    }
    cache = { id: cur.id, snapshot, at: Date.now() };
    return snapshot;
  }

  return { loadGeo, loadSnapshot, current: snapshotKey };
}

module.exports = { createDataset };
