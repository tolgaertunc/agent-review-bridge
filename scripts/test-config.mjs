// The user's config.json against a throwaway config dir: no file means the
// defaults; a file that can't be used is never taken for "no settings".

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-config-"));
process.env.AGENT_REVIEW_BRIDGE_CONFIG_DIR = dir;
const { readConfig, writeConfig, configFile } = await import("../src/config.mjs");
const put = (text) => fs.writeFileSync(configFile(), text);

try {
  // 1 no file: the defaults, and nothing to report
  let c = readConfig();
  assert.equal(c.openClosedApps, "ask");
  assert.equal(c.error, undefined);
  console.log("1 no config.json: the defaults, no error");

  // 2 broken with no settings read before: the defaults, and the problem is
  // said; codexWake stays the default only in a process that read "no file"
  put("{ not json");
  c = readConfig();
  assert.equal(c.openClosedApps, "ask");
  assert.match(c.error, /isn't valid JSON.*; the defaults are used until it's fixed$/);
  assert.equal(c.codexWake, "auto", "no file was read before: its default stays");
  c = (await import("../src/config.mjs?start")).readConfig();
  assert.match(c.error, /the defaults are used, and messages for ChatGPT chats wait until it's fixed$/);
  assert.equal(c.codexWake, null, "a process that never read the file doesn't guess whether to wake ChatGPT Desktop");
  put("[1, 2]");
  assert.match(readConfig().error, /isn't a JSON object/);
  console.log("2 broken from the start: the defaults, with the error");

  // 2b a file as PowerShell saves it (with a byte order mark) is read; an
  // "error" key in a good file is no error reading it
  put('\uFEFF{ "openClosedApps": "always", "error": "mine" }');
  c = readConfig();
  assert.equal(c.openClosedApps, "always");
  assert.equal(c.error, undefined);
  console.log("2b a byte order mark is fine; a user's own \"error\" key isn't taken for a read error");
  // 2b codexWake: "auto" when unset; an invalid value is reported and keeps
  // the value last read (never the defaults'), and so does a broken file
  for (const [v, want] of [[undefined, "auto"], ["auto", "auto"], ["never", "never"], ["sometimes", "never"], [false, "never"]]) {
    put(JSON.stringify(v === undefined ? {} : { codexWake: v }));
    c = readConfig();
    assert.equal(c.codexWake, want, String(v));
    assert.equal(!!c.error, !["auto", "never", undefined].includes(v), `${v}: reported only when invalid`);
  }
  assert.match(c.error, /codexWake stays "never", as last read until it's fixed/);
  put("{ broken");
  assert.equal(readConfig().codexWake, "never", "never → invalid → broken: still never");
  // with no valid value read in this process: unknown (null), and said
  const fresh = await import("../src/config.mjs?fresh");
  put(JSON.stringify({ codexWake: "sometimes" }));
  c = fresh.readConfig();
  assert.equal(c.codexWake, null);
  assert.match(c.error, /messages for ChatGPT chats wait until it's fixed/);
  console.log("2b codexWake: auto when unset, the last valid value kept through invalid values and a broken file, else unknown");

  // 3 broken after a good read: the settings last read stay, not the defaults
  put(JSON.stringify({ openClosedApps: "always" }));
  assert.equal(readConfig().openClosedApps, "always");
  put('{ "openClosedApps": "always", ');
  c = readConfig();
  assert.equal(c.openClosedApps, "always", "a typo doesn't switch the user's choice back to the default");
  assert.match(c.error, /the settings last read from it are kept/);
  console.log("3 broken after a good read: the last settings stay, with the error");

  // 4 nothing is written over a file that can't be read; a good one keeps the
  // user's other keys
  assert.throws(() => writeConfig({ openClosedApps: "ask" }), /nothing was changed/);
  assert.equal(fs.readFileSync(configFile(), "utf8"), '{ "openClosedApps": "always", ', "the user's file is left as it was");
  put(JSON.stringify({ mine: 1 }));
  writeConfig({ openClosedApps: "always" });
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile(), "utf8")), { mine: 1, openClosedApps: "always" });
  console.log("4 writing: refused over a broken file, keeps other keys otherwise");

  // 5 a broker started with codexWake unknown sends nothing to a ChatGPT chat
  // (not even without the wake); fixed, what waited goes with the setting read
  const data = path.join(dir, "broker");
  const env = { ...process.env, AGENT_REVIEW_BRIDGE_DIR: data, AGENT_REVIEW_BRIDGE_CONFIG_DIR: path.join(data, "config"), AGENT_REVIEW_BRIDGE_PORT: "7487", AGENT_REVIEW_BRIDGE_FAKE_CODEX: "1" };
  fs.mkdirSync(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR, { recursive: true });
  const cfg = path.join(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR, "config.json");
  fs.writeFileSync(cfg, "{ broken");
  const brokerUrl = new URL("../src/broker.mjs", import.meta.url).href;
  const owner = spawn(
    process.execPath,
    ["--input-type=module", "-e", `const b = await import(${JSON.stringify(brokerUrl)}); await b.call("link_create", { primary: { app: "claude", id: "c" }, advisor: { app: "openai", id: "g" }, request: "Held." }); console.log("sent"); setInterval(() => b.call("status").catch(() => {}), 100);`],
    { env },
  );
  try {
    await new Promise((r, j) => (owner.stdout.once("data", r), owner.once("exit", () => j(new Error("the broker exited")))));
    const delivered = () => {
      try {
        return fs.readFileSync(path.join(data, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.op === "fake-codex-deliver");
      } catch {
        return [];
      }
    };
    await sleep(1500);
    assert.equal(delivered().length, 0, "nothing handed to the Codex queue while codexWake is unknown");
    fs.writeFileSync(cfg, JSON.stringify({ codexWake: "never" }));
    for (let i = 0; i < 50 && !delivered().length; i++) await sleep(100);
    assert.equal(delivered().length, 1, "sent once the setting is known");
    assert.equal(delivered()[0].wake, false, "with the setting then read");
  } finally {
    owner.kill();
  }
  console.log("5 a broker with codexWake unknown holds Codex deliveries, and sends them once it's known");
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
