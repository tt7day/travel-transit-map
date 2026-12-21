"use strict";
/* Snapshot metadata store.
 *
 * Two backends:
 *   - PostgreSQL (when DATABASE_URL or PG* env is set)  -> table rail_snapshots
 *   - JSON file (fallback: <dataDir>/meta.json)
 *
 * Metadata describes the published snapshots; the snapshot payload itself lives
 * in object storage at `snapshotKey(id)`.
 */
const fs = require("fs");
const path = require("path");
const { config } = require("./config");

function createMeta() {
  if (config.databaseUrl || config.pg.host) {
    return new PgMeta();
  }
  return new FileMeta(config.dataDir);
}

class FileMeta {
  constructor(dir) {
    this.file = path.join(dir, "meta.json");
  }
  _read() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      return Array.isArray(data.snapshots) ? data : { current: null, snapshots: [] };
    } catch {
      return { current: null, snapshots: [] };
    }
  }
  _write(data) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(data, null, 2));
  }
  async current() {
    const d = this._read();
    return d.snapshots.find((s) => s.id === d.current) || d.snapshots[d.snapshots.length - 1] || null;
  }
  async list() {
    return this._read().snapshots.slice().reverse();
  }
  async publish(meta) {
    const d = this._read();
    const idx = d.snapshots.findIndex((s) => s.id === meta.id);
    if (idx >= 0) d.snapshots[idx] = meta;
    else d.snapshots.push(meta);
    d.current = meta.id;
    d.snapshots = d.snapshots.slice(-30);
    this._write(d);
    return meta;
  }
  async fail(id, error) {
    const d = this._read();
    d.lastError = { id, error, at: new Date().toISOString() };
    this._write(d);
  }
  async lastError() {
    return this._read().lastError || null;
  }
}

class PgMeta {
  constructor() {
    this.pool = null;
  }
  async _pool() {
    if (!this.pool) {
      const { Pool } = require("pg");
      const opts = config.databaseUrl ? { connectionString: config.databaseUrl } : config.pg;
      this.pool = new Pool(Object.assign({ max: 5 }, opts));
      await this.pool.query(`CREATE TABLE IF NOT EXISTS rail_snapshots (
        id TEXT PRIMARY KEY,
        snapshot_date TEXT NOT NULL,
        dates JSONB NOT NULL,
        storage_key TEXT NOT NULL,
        plain_key TEXT,
        stations INTEGER NOT NULL DEFAULT 0,
        cities INTEGER NOT NULL DEFAULT 0,
        departures INTEGER NOT NULL DEFAULT 0,
        is_current BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await this.pool.query("ALTER TABLE rail_snapshots ADD COLUMN IF NOT EXISTS plain_key TEXT");
    }
    return this.pool;
  }
  async current() {
    const pool = await this._pool();
    const r = await pool.query("SELECT * FROM rail_snapshots WHERE is_current = TRUE ORDER BY created_at DESC LIMIT 1");
    return r.rows[0] ? this._row(r.rows[0]) : null;
  }
  async list() {
    const pool = await this._pool();
    const r = await pool.query("SELECT * FROM rail_snapshots ORDER BY created_at DESC LIMIT 30");
    return r.rows.map((row) => this._row(row));
  }
  _row(row) {
    return {
      id: row.id, snapshot: row.snapshot_date, dates: row.dates, key: row.storage_key,
      stations: row.stations, cities: row.cities, departures: row.departures, createdAt: row.created_at,
    };
  }
  async publish(meta) {
    const pool = await this._pool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE rail_snapshots SET is_current = FALSE WHERE is_current");
      await client.query(
        `INSERT INTO rail_snapshots (id, snapshot_date, dates, storage_key, plain_key, stations, cities, departures, is_current)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,TRUE)
         ON CONFLICT (id) DO UPDATE SET snapshot_date=EXCLUDED.snapshot_date, dates=EXCLUDED.dates,
           storage_key=EXCLUDED.storage_key, plain_key=EXCLUDED.plain_key, stations=EXCLUDED.stations, cities=EXCLUDED.cities,
           departures=EXCLUDED.departures, is_current=TRUE`,
        [meta.id, meta.snapshot, JSON.stringify(meta.dates), meta.key, meta.plainKey || null, meta.stations, meta.cities, meta.departures]
      );
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
    return meta;
  }
  async fail(id, error) {
    const pool = await this._pool();
    await pool.query(`CREATE TABLE IF NOT EXISTS rail_job_errors (id TEXT, error TEXT, created_at TIMESTAMPTZ DEFAULT now())`);
    await pool.query("INSERT INTO rail_job_errors (id, error) VALUES ($1,$2)", [id, String(error).slice(0, 2000)]);
  }
  async lastError() {
    try {
      const pool = await this._pool();
      const r = await pool.query("SELECT * FROM rail_job_errors ORDER BY created_at DESC LIMIT 1");
      return r.rows[0] || null;
    } catch {
      return null;
    }
  }
}

module.exports = { createMeta, FileMeta, PgMeta };
