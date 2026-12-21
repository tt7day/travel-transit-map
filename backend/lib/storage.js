"use strict";
/* Object storage abstraction.
 *
 * Two backends:
 *   - local (default): files under config.dataDir
 *   - Tencent COS (when COS_SECRET_ID/COS_SECRET_KEY/COS_BUCKET/COS_REGION are set)
 *
 * COS requests are signed with the COS v5 signature (q-sign-algorithm=sha1),
 * implemented here directly so no SDK dependency is needed. */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { config } = require("./config");

function sha1Hex(s) {
  return crypto.createHash("sha1").update(s).digest("hex");
}
function hmacSha1(key, s) {
  return crypto.createHmac("sha1", key).update(s).digest();
}

function cosAuth({ secretId, secretKey, method, pathname, headers, expire = 600 }) {
  const now = Math.floor(Date.now() / 1000);
  const keyTime = `${now - 60};${now + expire}`;
  const headerKeys = Object.keys(headers).map((k) => k.toLowerCase()).sort();
  const headerString = headerKeys.map((k) => `${k}=${encodeURIComponent(headers[k])}`).join("&");
  const httpString = `${method.toLowerCase()}\n${pathname}\n\n${headerString}\n`;
  const stringToSign = `sha1\n${keyTime}\n${sha1Hex(httpString)}\n`;
  const signKey = hmacSha1(secretKey, keyTime);
  const signature = hmacSha1(signKey, stringToSign).toString("hex");
  return [
    "q-sign-algorithm=sha1",
    `q-ak=${secretId}`,
    `q-sign-time=${keyTime}`,
    `q-key-time=${keyTime}`,
    `q-header-list=${headerKeys.join(";")}`,
    "q-url-param-list=",
    `q-signature=${signature}`,
  ].join("&");
}

class LocalStorage {
  constructor(dir) {
    this.dir = dir;
  }
  _file(key) {
    return path.join(this.dir, key);
  }
  async put(key, data, contentType) {
    const file = this._file(key);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, data);
    return { key, size: data.length, contentType };
  }
  async get(key) {
    try {
      return await fs.promises.readFile(this._file(key));
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  }
  async exists(key) {
    try {
      await fs.promises.access(this._file(key));
      return true;
    } catch {
      return false;
    }
  }
  publicUrl(key) {
    return `${config.publicBaseUrl || ""}/data/${key}`;
  }
}

class CosStorage {
  constructor(opts) {
    this.opts = opts;
    this.bucket = opts.bucket;
    this.region = opts.region;
    this.prefix = opts.prefix || "";
  }
  _path(key) {
    const p = "/" + [this.prefix, key].filter(Boolean).join("/");
    return p.split("/").map((seg) => encodeURIComponent(seg)).join("/");
  }
  _host() {
    return `${this.bucket}.cos.${this.region}.myqcloud.com`;
  }
  _signed(method, key, extraHeaders = {}) {
    const pathname = this._path(key);
    const headers = Object.assign({ host: this._host() }, extraHeaders);
    const auth = cosAuth({
      secretId: this.opts.secretId,
      secretKey: this.opts.secretKey,
      method,
      pathname,
      headers,
    });
    return { url: `https://${this._host()}${pathname}`, headers: Object.assign({ Authorization: auth }, extraHeaders) };
  }
  async put(key, data, contentType = "application/octet-stream") {
    const { url, headers } = this._signed("PUT", key, { "content-type": contentType });
    const res = await fetch(url, { method: "PUT", headers, body: data });
    if (!res.ok) throw new Error(`COS PUT ${key} failed: ${res.status} ${await res.text()}`);
    return { key, size: data.length, contentType };
  }
  async get(key) {
    const { url, headers } = this._signed("GET", key);
    const res = await fetch(url, { method: "GET", headers });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`COS GET ${key} failed: ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
  async exists(key) {
    const { url, headers } = this._signed("HEAD", key);
    const res = await fetch(url, { method: "HEAD", headers });
    return res.ok;
  }
  publicUrl(key) {
    const p = this._path(key);
    return this.opts.publicBase ? this.opts.publicBase.replace(/\/$/, "") + p : `https://${this._host()}${p}`;
  }
}

function createStorage() {
  const c = config.cos;
  if (c.secretId && c.secretKey && c.bucket && c.region) {
    return new CosStorage({ secretId: c.secretId, secretKey: c.secretKey, bucket: c.bucket, region: c.region, prefix: c.prefix });
  }
  return new LocalStorage(config.dataDir);
}

module.exports = { createStorage, LocalStorage, CosStorage, cosAuth };
