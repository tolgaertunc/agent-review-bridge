// doctor against throwaway config dirs and broker: it must report what's
// missing, and catch Codex hooks that are installed but not trusted (Codex
// skips those silently).

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { findCodexCli, findClaudeCli } from "../src/platform.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-doctor-"));
const env = {
  ...process.env,
  CLAUDE_CONFIG_DIR: path.join(root, "claude"),
  CODEX_HOME: path.join(root, "codex"),
  AGENT_REVIEW_BRIDGE_ANTIGRAVITY_DIR: path.join(root, "antigravity"),
  AGENT_REVIEW_BRIDGE_DIR: path.join(root, "data"),
  AGENT_REVIEW_BRIDGE_PORT: "7489",
  AGENT_REVIEW_BRIDGE_CONFIG_DIR: path.join(root, "config"),
};
for (const d of [env.CLAUDE_CONFIG_DIR, env.CODEX_HOME]) fs.mkdirSync(d);
fs.writeFileSync(path.join(env.CODEX_HOME, "config.toml"), 'model = "x"\n');

// (`extra` replaces a variable whatever its case: Windows has Path, not PATH)
function doctor(extra = {}) {
  const names = Object.keys(extra).map((k) => k.toLowerCase());
  const e = { ...Object.fromEntries(Object.entries(env).filter(([k]) => !names.includes(k.toLowerCase()))), ...extra };
  const r = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "doctor.mjs"), "--json"], { env: e, encoding: "utf8", timeout: 180_000 });
  const report = JSON.parse(r.stdout);
  const get = (area, name) => report.results.find((x) => x.area === area && x.name === name);
  return { code: r.status, report, get };
}

// nothing installed
// without the Claude Code CLI (a CI runner) the registration can't be checked
const claudeCli = findClaudeCli();
let d = doctor();
assert.equal(d.code, 1);
if (claudeCli) assert.equal(d.get("Claude Code", "MCP server").status, "fail");
else assert.equal(d.get("Claude Code", "CLI").status, "warn");
assert.equal(d.get("Claude Code", "Stop hook (stop)").status, "fail");
assert.equal(d.get("ChatGPT Desktop", "MCP server").status, "fail");
assert.equal(d.get("Broker", "owner").status, "warn");
assert.match(d.get("Rules", "rules file").detail, /^none/, "no rules file: reported, not a problem");
assert.match(d.get("Rules", "closed apps").detail, /\(ask\)$/, "asking first is the default");
fs.mkdirSync(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR);
fs.writeFileSync(path.join(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR, "rules.md"), "x".repeat(9000));
assert.equal(doctor().get("Rules", "rules file").status, "warn", "a file over the cap is flagged");
fs.writeFileSync(path.join(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR, "rules.md"), "Answer in Turkish.");
assert.equal(doctor().get("Rules", "rules file").status, "ok");
// a config.json that can't be read: the setting a running bridge uses isn't
// known here, so it isn't reported as the default
fs.writeFileSync(path.join(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR, "config.json"), "{ not json");
const broken = doctor();
assert.equal(broken.get("Rules", "config.json").status, "fail");
assert.equal(broken.get("Rules", "closed apps").status, "warn", "closed apps: unknown, not the default");
fs.rmSync(path.join(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR, "config.json"));
// what to fix: the JSON when it isn't JSON, else the codexWake it doesn't take
const cfgFile = path.join(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR, "config.json");
// (the Codex wake row, unknown meanwhile, says the same as the file's row)
const fixes = (d = doctor()) => [d.get("Rules", "config.json").fix, d.get("Rules", "Codex wake").fix];
fs.writeFileSync(cfgFile, "{ not json");
let [fileFix, wakeFix] = fixes();
assert.match(fileFix, /Fix the file's JSON/);
assert.equal(wakeFix, fileFix, "Codex wake: fix the file first");
fs.writeFileSync(cfgFile, JSON.stringify({ codexWake: "sometimes" }));
[fileFix, wakeFix] = fixes();
assert.match(fileFix, /^Set "codexWake" to "auto" or "never"\.$/, "valid JSON: the setting is what's fixed");
assert.equal(wakeFix, fileFix);
fs.rmSync(cfgFile);
// one that can't be read at all (here a folder): its access or path, not its JSON
fs.mkdirSync(cfgFile);
const unreadableDoctor = doctor();
const unreadable = unreadableDoctor.get("Rules", "config.json");
assert.equal(unreadableDoctor.get("Rules", "Codex wake").fix, unreadable.fix);
assert.match(unreadable.detail, /can't be read \(EISDIR\)/);
assert.match(unreadable.fix, /permissions, and that it isn't a folder/);
assert.doesNotMatch(unreadable.fix, /JSON/);
fs.rmSync(cfgFile, { recursive: true });
// which codex, on a machine without ChatGPT Desktop (a throwaway
// LOCALAPPDATA and no Store package; on macOS a real ChatGPT.app would be found, so Windows only)
if (process.platform === "win32") {
  const cliOnly = (dir) => ({ PATH: [path.join(root, dir), path.dirname(process.execPath)].join(path.delimiter), LOCALAPPDATA: path.join(root, "local"), AGENT_REVIEW_BRIDGE_FAKE_STORE: "" });
  const codexRow = (dir) => doctor(cliOnly(dir)).get("ChatGPT Desktop", "bundled codex");
  const touch = (...p) => (fs.mkdirSync(path.join(root, ...p.slice(0, -1)), { recursive: true }), fs.writeFileSync(path.join(root, ...p), ""));
  // pnpm's shim only: named as what can't be started, with the file to name instead
  touch("pnpm", "codex.cmd");
  let row = codexRow("pnpm");
  assert.equal(row.status, "fail");
  assert.match(row.detail, /the codex on PATH \(.*codex\.cmd\) is a shim the bridge can't start/);
  assert.match(row.fix, /set AGENT_REVIEW_BRIDGE_CODEX_BIN to the path of a codex\.exe or of the @openai\/codex package's bin\/codex\.js \(installed with pnpm: under the folder `pnpm root -g` prints\)/);
  // npm's: the Codex CLI alone, with no hint to use the app's codex
  touch("npm", "codex.cmd");
  touch("npm", "node_modules", "@openai", "codex", "bin", "codex.js");
  const d2 = doctor(cliOnly("npm"));
  row = d2.get("ChatGPT Desktop", "bundled codex");
  assert.equal(row.status, "ok");
  assert.match(row.detail, /from PATH \(the Codex CLI's\)$/);
  assert.match(d2.get("Rules", "Codex wake").detail, /AGENT_REVIEW_BRIDGE_CODEX_BIN only chooses the codex the bridge runs\), so it is never woken.*\(auto acts as never\)$/);
  // none at all
  fs.mkdirSync(path.join(root, "empty"));
  row = codexRow("empty");
  assert.equal(row.status, "fail");
  assert.match(row.fix, /^Install ChatGPT Desktop or the Codex CLI, or set AGENT_REVIEW_BRIDGE_CODEX_BIN to the path of a codex\.exe/);
  console.log("doctor 1b which codex without ChatGPT Desktop: a shim it can't start, npm's script, none");
}
console.log(`doctor 1 nothing installed: ${d.report.fails} problems reported, exit 1`);

// installed into the throwaway configs: Claude side clean; Codex hooks are
// present but untrusted in this fresh CODEX_HOME, which doctor must flag
execFileSync(process.execPath, [path.resolve(import.meta.dirname, "install.mjs")], { env, stdio: "ignore" });
d = doctor();
for (const n of [...(claudeCli ? ["MCP server"] : []), "tool permission", "Stop hook (stop)", "Stop hook (listen)", "StopFailure hook (stopfail)", "SessionStart hook (listen)", "SessionStart hook (start)", "UserPromptSubmit hook (prompt)", "CwdChanged hook (cwd)", "PostToolUse hook (cwd)", "Notification hook (permission)"])
  assert.equal(d.get("Claude Code", n).status, "ok", `Claude Code ${n}: ${d.get("Claude Code", n).detail}`);
assert.equal(d.get("ChatGPT Desktop", "MCP server").status, "ok");
assert.equal(d.get("ChatGPT Desktop", "tool approval").status, "ok");
if (findCodexCli()) {
  const stop = d.get("ChatGPT Desktop", "stop hook");
  assert.equal(stop.status, "fail");
  assert.match(stop.detail, /untrusted|modified/);
  assert.match(stop.fix, /trust/);
  // the SessionStart hook is checked the same way
  assert.equal(d.get("ChatGPT Desktop", "sessionStart hook").status, "fail");
  assert.match(d.get("ChatGPT Desktop", "sessionStart hook").detail, /untrusted|modified/);
  console.log(`doctor 2 installed: Claude side clean; Codex hooks flagged as "${stop.detail}"`);
} else console.log("doctor 2 installed: Claude side clean (no codex here, trust not checked)");

// a codex that is a script (npm's on Windows, without ChatGPT Desktop) is run
// with node, not taken for a broken config.toml
{
  const js = path.join(root, "codex.js");
  fs.writeFileSync(js, 'process.stdout.write("{}");\n');
  env.AGENT_REVIEW_BRIDGE_CODEX_BIN = js;
  assert.equal(doctor().get("ChatGPT Desktop", "config").status, "ok");
  delete env.AGENT_REVIEW_BRIDGE_CODEX_BIN;
  console.log("doctor 2b a codex that is a node script is run with node");
}

// the Antigravity App: nothing to fix when it isn't set up; set up, its parts
// are checked
assert.equal(d.get("Antigravity App", "plugin").status, "ok");
const appDir = env.AGENT_REVIEW_BRIDGE_ANTIGRAVITY_DIR;
fs.mkdirSync(appDir);
fs.writeFileSync(path.join(appDir, "config.json"), "{}");
execFileSync(process.execPath, [path.resolve(import.meta.dirname, "install.mjs"), "--antigravity"], { env, stdio: "ignore" });
d = doctor();
assert.deepEqual(["plugin", "turned on", "sidecar"].map((n) => d.get("Antigravity App", n).status), ["ok", "ok", "warn"], "the App isn't open here");
fs.writeFileSync(path.join(appDir, "config.json"), "{}");
fs.writeFileSync(path.join(appDir, "plugins", "agent-review-bridge", "hooks.json"), "{}");
d = doctor();
assert.deepEqual(["plugin", "turned on"].map((n) => d.get("Antigravity App", n).status), ["fail", "fail"]);
console.log("doctor 3 the Antigravity App: optional; set up, its plugin, its setting and its sidecar are checked");

execFileSync(process.execPath, [path.resolve(import.meta.dirname, "install.mjs"), "--uninstall"], { env, stdio: "ignore" });
try {
  // a server the health check started may still hold a file for a moment
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
} catch {
  // leftovers in the temp dir are harmless
}
