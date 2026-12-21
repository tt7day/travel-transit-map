"use strict";
/* In-process daily scheduler: runs the update job every day around UPDATE_HOUR
 * (Asia/Shanghai). Use cron/systemd in production if preferred; this keeps a
 * single cloud server deployment self-contained. */
const { runUpdate } = require("./update");
const { createStorage } = require("../lib/storage");
const { createMeta } = require("../lib/meta");
const { config, ensureDirs } = require("../lib/config");

ensureDirs();
const [hour, minute] = config.updateHour.split(":").map(Number);

function nextRun(now = new Date()) {
  // compute next occurrence of HH:MM in Asia/Shanghai
  const shanghaiNow = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Shanghai" }));
  const next = new Date(shanghaiNow.getTime());
  next.setHours(hour, minute, 0, 0);
  if (next <= shanghaiNow) next.setDate(next.getDate() + 1);
  return new Date(now.getTime() + (next.getTime() - shanghaiNow.getTime()));
}

async function tick() {
  try {
    await runUpdate({ storage: createStorage(), meta: createMeta(), log: (m) => console.log(`[scheduler ${new Date().toISOString()}] ${m}`) });
  } catch (e) {
    console.error(`[scheduler] update failed: ${e.message}`);
  }
  schedule();
}

function schedule() {
  const at = nextRun();
  console.log(`[scheduler] next update at ${at.toISOString()}`);
  setTimeout(tick, Math.max(1000, at.getTime() - Date.now()));
}

if (require.main === module) {
  console.log(`[scheduler] daily update at ${config.updateHour} Asia/Shanghai`);
  schedule();
}

module.exports = { nextRun };
