import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";

const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const browser = process.env.CHROME_BIN ?? (existsSync(macChrome) ? macChrome : "google-chrome");
const root = fileURLToPath(new URL("../",import.meta.url));
const profile = await mkdtemp(join(tmpdir(),"rail-ui-check-"));
let startError;
const chrome = spawn(browser,[
  "--headless","--disable-gpu","--no-first-run","--no-default-browser-check",
  "--remote-debugging-address=127.0.0.1","--remote-debugging-port=0",
  "--user-data-dir="+profile,"about:blank"
],{stdio:"ignore"});
chrome.on("error",(error) => { startError = error; });

async function readPort() {
  for (let attempt=0; attempt<80; attempt++) {
    if (startError) throw startError;
    if (chrome.exitCode !== null) throw new Error("Chrome exited during startup");
    try {
      const port = parseInt(await readFile(join(profile,"DevToolsActivePort"),"utf8"),10);
      if (Number.isInteger(port) && port > 0) return String(port);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await setTimeout(100);
  }
  throw new Error("Chrome debug port did not become available");
}

try {
  const port = await readPort();
  const child = spawn(process.execPath,["tests/chrome-check.mjs"],{
    cwd:root, stdio:"inherit",
    env:{...process.env, RAIL_TEST_PORT:port, RAIL_CAPTURE:process.argv.includes("--capture") ? "1" : ""}
  });
  const [code] = await once(child,"exit");
  process.exitCode = code === 0 ? 0 : 1;
} finally {
  if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
    const closed = once(chrome,"exit");
    chrome.kill();
    await closed;
  }
  await rm(profile,{recursive:true,force:true,maxRetries:3});
}
