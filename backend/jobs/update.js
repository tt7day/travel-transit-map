"use strict";
/* Daily data update job.
 *
 *   1. ask GitHub for the latest release of the China Railway GTFS repository
 *   2. download output_gtfs.zip (directly, or via the configured mirror)
 *   3. build the nationwide snapshot (snapshot.py) for TODAY .. TODAY+N-1
 *   4. gzip + upload to object storage, publish metadata row in database
 *
 * Standalone run:  node jobs/update.js [--force] [--today=2026-12-21]
 *                      [--gtfs=/path/gtfs.zip] [--no-download]
 * Server:          POST /api/admin/update  (ADMIN_TOKEN)
 * Schedule:        node jobs/scheduler.js  (or system cron / systemd timer)
 */
const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { promisify } = require("util");
const { config } = require("../lib/config");

const execFileP = promisify(execFile);
const PYTHON = process.env.PYTHON || "python3";

const API = "https://api.github.com";
const UA = "travel-transit-map-updater/1.0";

async function httpFetch(url, opts = {}) {
  const res = await fetch(url, Object.assign({ headers: Object.assign({ "User-Agent": UA }, opts.headers || {}) }, opts));
  return res;
}

function mirrorUrl(url) {
  const mirror = config.gtfsMirror;
  if (!mirror) return url;
  return mirror.replace(/\/$/, "") + "/" + url;
}

/** Find the newest release asset `output_gtfs.zip`. */
async function latestRelease() {
  const headers = { Accept: "application/vnd.github+json" };
  if (config.gtfsToken) headers.Authorization = `Bearer ${config.gtfsToken}`;
  const res = await httpFetch(`${API}/repos/${config.gtfsRepo}/releases?per_page=5`, { headers });
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${await res.text()}`);
  const releases = await res.json();
  if (!releases.length) throw new Error("no releases found");
  for (const rel of releases) {
    const asset = (rel.assets || []).find((a) => a.name === "output_gtfs.zip");
    if (!asset) continue;
    return {
      tag: rel.tag_name,
      publishedAt: rel.published_at,
      url: asset.browser_download_url,
      size: asset.size,
      // prefer a size consistent with the full feed (a truncated upload is ~1.3 MB)
      complete: asset.size > 50 * 1024 * 1024 || rel.tag_name > "gtfs-20261221",
      releaseUrl: rel.html_url,
    };
  }
  throw new Error("no output_gtfs.zip asset in recent releases");
}

async function download(url, dest, log) {
  const candidates = [url, mirrorUrl(url)];
  let lastErr;
  for (const candidate of candidates) {
    try {
      const res = await httpFetch(candidate, { redirect: "follow" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 1024 * 1024) throw new Error(`suspiciously small download (${buf.length} bytes)`);
      if (buf.readUInt32LE(0) !== 0x04034b50) throw new Error("not a zip file");
      await fs.promises.writeFile(dest, buf);
      log(`downloaded ${buf.length} bytes from ${candidate}`);
      return buf.length;
    } catch (e) {
      lastErr = e;
      log(`download failed: ${candidate}: ${e.message}`);
    }
  }
  throw lastErr;
}

async function python(args, log) {
  const { stdout, stderr } = await execFileP(PYTHON, args, { maxBuffer: 1024 * 1024 * 64 });
  if (stdout.trim()) log(stdout.trim());
  if (stderr.trim()) log(stderr.trim());
  return stdout;
}

async function runUpdate({ storage, meta, log = () => {}, today, gtfsZip, force = false } = {}) {
  const now = today ? new Date(today) : new Date();
  const id = formatDate(now);
  log(`update start; today=${id}, windowDays=${config.windowDays}`);

  const cur = await meta.current();
  if (cur && cur.snapshot === id && !force) {
    log(`snapshot for ${id} already published (${cur.id}); use --force to rebuild`);
    return { skipped: true, snapshot: cur.snapshot, id: cur.id };
  }

  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "rail-update-"));
  try {
    let release = null;
    let zip = gtfsZip;
    if (!zip) {
      release = await latestRelease();
      log(`latest release ${release.tag} published=${release.publishedAt} size=${release.size}`);
      zip = path.join(tmp, "output_gtfs.zip");
      await download(release.url, zip, log);
    } else {
      log(`using local gtfs zip ${zip}`);
    }

    // geo.json is static infrastructure; publish it with the first snapshot
    const geoLocal = path.join(config.root, "data", "geo.json");
    if (!(await storage.exists("geo.json"))) {
      const geoBuf = await fs.promises.readFile(geoLocal);
      await storage.put("geo.json", geoBuf, "application/json");
      log("uploaded geo.json");
    }

    const outTmp = path.join(tmp, "snapshot.json.gz");
    const libDir = path.join(config.root, "lib");
    const py = [
      "-c",
      `import json, sys; sys.path.insert(0, ${JSON.stringify(libDir)});
from datetime import datetime
from snapshot import build_snapshot, compress
geo = json.load(open(${JSON.stringify(geoLocal)}))
snap = build_snapshot(${JSON.stringify(zip)}, geo, today=datetime.strptime(${JSON.stringify(id)}, "%Y-%m-%d"),
                      source_url=${JSON.stringify(release ? release.releaseUrl : "")}, window_days=${Number(config.windowDays)})
data = compress(snap, ${JSON.stringify(outTmp)})
print(json.dumps({"snapshot": snap["snapshot"], "feed_version": snap["feed_version"], "dates": snap["dates"],
                  "cities": len(snap["cities"]), "stations": len(snap["stations"]), "departures": len(snap["departures"]),
                  "bytes": len(data)}))`,
    ];
    const out = await python(py, log);
    const info = JSON.parse(out.trim().split("\n").pop());

    const key = `snapshots/${id}.json.gz`;
    const gz = await fs.promises.readFile(outTmp);
    await storage.put(key, gz, "application/gzip");
    log(`uploaded ${key} (${gz.length} bytes)`);
    // plain JSON copy for clients that cannot gunzip (WeChat mini program)
    const plainKey = `snapshots/${id}.json`;
    const plain = require("zlib").gunzipSync(gz);
    await storage.put(plainKey, plain, "application/json");
    log(`uploaded ${plainKey} (${plain.length} bytes)`);

    const record = {
      id: info.snapshot, snapshot: info.snapshot, dates: info.dates, key, plainKey,
      stations: info.stations, cities: info.cities, departures: info.departures,
      feedVersion: info.feed_version, release: release && release.tag, createdAt: new Date().toISOString(),
    };
    await meta.publish(record);
    log(`published snapshot ${record.id}: ${record.stations} stations, ${record.cities} cities, ${record.departures} departures`);
    return { skipped: false, id: record.id, snapshot: record.snapshot, dates: record.dates, stations: record.stations, cities: record.cities, departures: record.departures, bytes: gz.length };
  } catch (e) {
    try {
      await meta.fail(id, e.stack || String(e));
    } catch {}
    throw e;
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

function formatDate(d) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

module.exports = { runUpdate, latestRelease, formatDate };

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    const arg = (name) => {
      const hit = args.find((a) => a === "--" + name || a.startsWith("--" + name + "="));
      if (!hit) return undefined;
      return hit.includes("=") ? hit.split("=").slice(1).join("=") : true;
    };
    const opts = {};
    if (arg("today")) opts.today = arg("today");
    if (arg("gtfs")) opts.gtfsZip = arg("gtfs");
    if (arg("force")) opts.force = true;
    const { createStorage } = require("../lib/storage");
    const { createMeta } = require("../lib/meta");
    const { ensureDirs } = require("../lib/config");
    ensureDirs();
    try {
      const result = await runUpdate(Object.assign(opts, {
        storage: createStorage(), meta: createMeta(), log: (m) => console.log(`[update] ${m}`),
      }));
      console.log(JSON.stringify(result));
      process.exit(0);
    } catch (e) {
      console.error("[update] FAILED:", e.message);
      process.exit(1);
    }
  })();
}
