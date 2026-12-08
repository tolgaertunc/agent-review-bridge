// The user's config.json against a throwaway config dir: no file means the
// defaults; a file that can't be used is never taken for "no settings".

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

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

  // 2 broken before anything was read: the defaults, and the problem is said
  put("{ not json");
  c = readConfig();
  assert.equal(c.openClosedApps, "ask");
  assert.match(c.error, /isn't valid JSON.*the defaults are used until it's fixed/);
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
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
