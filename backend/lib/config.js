"use strict";
/* Runtime configuration. Everything has a working default so the service can
 * run locally (file storage + JSON metadata) and with object storage + database
 * (COS + PostgreSQL) when the corresponding env vars are set. */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");

function env(name, fallback) {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

const config = {
  root: ROOT,
  port: Number(env("PORT", 8787)),
  host: env("HOST", "0.0.0.0"),
  /* data directory: snapshot files (fallback when object storage is not set) */
  dataDir: env("DATA_DIR", path.join(ROOT, "data", "runtime")),
  /* daily job: window length, API key required for /api/admin/update */
  windowDays: Number(env("SNAPSHOT_DAYS", 14)),
  adminToken: env("ADMIN_TOKEN", ""),
  /* upstream data */
  gtfsRepo: env("GTFS_REPO", "wensimehrp/chinese-railway-gtfs"),
  gtfsToken: env("GTFS_TOKEN", ""),
  /* e.g. https://gh-proxy.com/  (mirror prefix for github download URLs) */
  gtfsMirror: env("GTFS_MIRROR", ""),
  updateHour: env("UPDATE_HOUR", "05:40"),
  publicBaseUrl: env("PUBLIC_BASE_URL", ""),
  /* CORS origins for the H5 page; "*" allows any */
  corsOrigin: env("CORS_ORIGIN", "*"),
  /* Tencent Cloud COS (optional): when set, snapshots are stored there */
  cos: {
    secretId: env("COS_SECRET_ID", ""),
    secretKey: env("COS_SECRET_KEY", ""),
    bucket: env("COS_BUCKET", ""),
    region: env("COS_REGION", ""),
    prefix: env("COS_PREFIX", "rail-data"),
    publicBase: env("COS_PUBLIC_BASE", ""),
  },
  /* PostgreSQL (optional); when missing, metadata is a JSON file */
  databaseUrl: env("DATABASE_URL", ""),
  pg: {
    host: env("PGHOST", ""),
    port: Number(env("PGPORT", 5432)),
    user: env("PGUSER", ""),
    password: env("PGPASSWORD", ""),
    database: env("PGDATABASE", ""),
  },
};

function ensureDirs() {
  fs.mkdirSync(config.dataDir, { recursive: true });
}

module.exports = { config, ensureDirs };
