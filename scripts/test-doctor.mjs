// doctor against throwaway config dirs and broker: it must report what's
// missing, and catch Codex hooks that are installed but not trusted (Codex
// skips those silently).

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { findCodexCli, findClaudeCli, commandOf, agentapiCommand, SERVER_ENV, samePath, processInfo } from "../src/platform.mjs";
import { SETTINGS, DEFAULTS } from "../src/config.mjs";
import { ports, sleep } from "./testkit.mjs";

const port = ports(import.meta.filename);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-doctor-"));
// None of the bridge's variables from this shell (one set here would change
// what the checks below expect), but where its CLIs are: doctor must find the
// same ones as this test. Windows names are case-insensitive.
const fromShell = new Set(SERVER_ENV.filter((k) => !k.endsWith("_BIN")).map((k) => k.toLowerCase()));
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !fromShell.has(k.toLowerCase()))),
  CLAUDE_CONFIG_DIR: path.join(root, "claude"),
  CODEX_HOME: path.join(root, "codex"),
  AGENT_REVIEW_BRIDGE_ANTIGRAVITY_DIR: path.join(root, "antigravity"),
  AGENT_REVIEW_BRIDGE_DIR: path.join(root, "data"),
  AGENT_REVIEW_BRIDGE_PORT: port(0),
  AGENT_REVIEW_BRIDGE_CONFIG_DIR: path.join(root, "config"),
  // where a server started without AGENT_REVIEW_BRIDGE_DIR looks: never the
  // user's own data folder
  AGENT_REVIEW_BRIDGE_TEST_DEFAULT_DIR: path.join(root, "default-data"),
  // the Store apps' private copies of AppData: never the user's own
  AGENT_REVIEW_BRIDGE_TEST_PACKAGES_DIR: path.join(root, "packages"),
  AGENT_REVIEW_BRIDGE_FAKE_OPEN: "1",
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
if (process.platform === "darwin") {
  assert.equal(d.get("Claude Code", "Desktop automation").status, "ok");
  assert.match(d.get("Claude Code", "Desktop automation").detail, /off in config\.json/);
}
// no config.json: each setting's default, nothing to fix
assert.match(d.get("Settings", "config.json").detail, /^none, so the defaults are used/);
const settings = (d) => Object.fromEntries(Object.keys(SETTINGS).map((n) => [n, d.get("Settings", n)]));
for (const [n, row] of Object.entries(settings(d))) {
  assert.equal(row.status, "ok", n);
  assert.ok(row.detail.startsWith(`${DEFAULTS[n] ?? "not set"} (`), `${n}: ${row.detail}`);
}
fs.mkdirSync(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR);
fs.writeFileSync(path.join(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR, "rules.md"), "x".repeat(9000));
assert.equal(doctor().get("Rules", "rules file").status, "warn", "a file over the cap is flagged");
fs.writeFileSync(path.join(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR, "rules.md"), "Answer in Turkish.");
assert.equal(doctor().get("Rules", "rules file").status, "ok");
// a config.json that can't be read: the settings a running bridge uses aren't
// known here, so none is reported as its default
const cfgFile = path.join(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR, "config.json");
fs.writeFileSync(cfgFile, "{ not json");
const broken = doctor();
assert.equal(broken.get("Settings", "config.json").status, "fail");
assert.match(broken.get("Settings", "config.json").fix, /Fix the file's JSON/);
assert.ok(Object.values(settings(broken)).every((row) => !row), "no setting listed");
// valid values: each said, with nothing to fix (false is geminiWebSearch's off)
const put = (cfg) => (fs.writeFileSync(cfgFile, JSON.stringify(cfg)), doctor());
const good = { openClosedApps: "always", autoReviews: "every-turn", geminiWebSearch: false, codexWake: "never", codexSandbox: "danger-full-access", codexApprovals: "auto", antigravityApprovals: "turbo", readChatsInReviewers: "allow", claudeDesktopAutomation: "on" };
assert.deepEqual(Object.keys(good), Object.keys(SETTINGS), "all of them");
const fine = put(good);
assert.equal(fine.get("Settings", "config.json").detail, cfgFile);
if (process.platform === "darwin") {
  assert.ok(!fs.existsSync(path.join(env.AGENT_REVIEW_BRIDGE_DIR, "bin")), "doctor stays read-only and does not compile wakeBinary");
  const oldMac = doctor({ AGENT_REVIEW_BRIDGE_TEST_DARWIN_MAJOR: "23" }).get("Claude Code", "Desktop automation");
  assert.equal(oldMac.status, "warn");
  assert.match(oldMac.detail, /macOS 15/);
}
for (const [n, row] of Object.entries(settings(fine))) {
  assert.equal(row.status, "ok", n);
  assert.ok(row.detail.startsWith(`${good[n] || "off"} (`) && !/undefined/.test(row.detail), `${n}: ${row.detail}`);
}
// every value the settings take has its meaning
for (let i = 0; i < Math.max(...Object.values(SETTINGS).map((s) => s.values.length)); i++)
  for (const [n, row] of Object.entries(settings(put(Object.fromEntries(Object.entries(SETTINGS).map(([n, s]) => [n, s.values[i] ?? s.values[0]]))))))
    assert.ok(row.status === "ok" && !/undefined/.test(row.detail), `${n}: ${row.detail}`);
// values they don't take: a warning with what is used instead and what they
// take; codexWake's is a problem, since messages may wait for it. A name the
// bridge doesn't know isn't looked at.
const wrong = put({ ...Object.fromEntries(Object.keys(SETTINGS).map((n) => [n, "wrong"])), codexSandbx: "read-only" });
for (const [n, row] of Object.entries(settings(wrong))) {
  const { standard, unclear = standard, values } = SETTINGS[n];
  assert.equal(row.status, n === "codexWake" ? "fail" : "warn", n);
  if (n !== "codexWake") assert.ok(row.detail.startsWith(`"wrong" isn't one of its values, so this is used: ${unclear ?? "not set"} (`), row.detail);
  for (const v of values) assert.ok(row.fix.includes(JSON.stringify(v)), `${n}: ${row.fix}`);
}
assert.equal(wrong.get("Settings", "codexSandbox").fix, 'Set "codexSandbox" to "read-only", "workspace-write" or "danger-full-access".');
assert.equal(wrong.get("Settings", "readChatsInReviewers").fix, 'Set "readChatsInReviewers" to "allow", or remove it.');
assert.equal(wrong.get("Settings", "config.json").status, "ok", "the file itself is fine");
assert.ok(!wrong.report.results.some((r) => /codexSandbx/.test(r.name + r.detail)));
fs.rmSync(cfgFile);
console.log("doctor 0 settings: each value said; one a setting doesn't take is a warning (codexWake's a problem); a broken file is a problem");
// one that can't be read at all (here a folder): its access or path, not its JSON
fs.mkdirSync(cfgFile);
const unreadable = doctor().get("Settings", "config.json");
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
  assert.match(d2.get("Settings", "codexWake").detail, /^auto \(.*AGENT_REVIEW_BRIDGE_CODEX_BIN only chooses the codex the bridge runs\), so it is never woken.*acts as never\)$/);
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
if (claudeCli) {
  const row = d.get("Claude Code", "MCP server");
  const out = execFileSync(...commandOf(claudeCli, ["mcp", "get", "agent-review-bridge"]), { env, encoding: "utf8", timeout: 60_000 });
  if (/Not checked \(folder not trusted/i.test(out)) {
    assert.equal(row.status, "warn", row.detail);
    assert.match(row.detail, /skipped the connection check/);
  } else {
    assert.match(out, /Connected/i);
    assert.equal(row.status, "ok", row.detail);
  }
}
for (const n of ["tool permission", "Stop hook (stop)", "Stop hook (listen)", "StopFailure hook (stopfail)", "SessionStart hook (listen)", "SessionStart hook (start)", "UserPromptSubmit hook (prompt)", "CwdChanged hook (cwd)", "PostToolUse hook (cwd)", "Notification hook (permission)"])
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
  // the bridge's variables, passed by name as installed (codex itself reads the entry)
  assert.equal(d.get("ChatGPT Desktop", "variables configured").status, "ok", d.get("ChatGPT Desktop", "variables configured").detail);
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

// a stand-in codex answering `mcp get --json` as 0.174 does, with the
// server's entry as given
const standIn = path.join(root, "codex.js");
const answerAs = (transport) => fs.writeFileSync(standIn, `process.stdout.write(${JSON.stringify(JSON.stringify({ name: "agent_review_bridge", transport: { type: "stdio", env: null, env_vars: [], ...transport } }))});\n`);

// what config.toml has ChatGPT Desktop forward to the bridge's server, as
// codex reads its entry: a variable set here and forwarded by name is fine;
// one not forwarded is a problem, one not set anywhere only makes the install
// out of date; one in the server's env table is a problem (it doesn't reach
// the hooks)
{
  const asCodex = (transport, extra = {}) => (answerAs(transport), doctor({ AGENT_REVIEW_BRIDGE_CODEX_BIN: standIn, ...extra }).get("ChatGPT Desktop", "variables configured"));
  const setHere = SERVER_ENV.filter((k) => k === "AGENT_REVIEW_BRIDGE_CODEX_BIN" || env[k] !== undefined);
  assert.ok(setHere.includes("AGENT_REVIEW_BRIDGE_DIR") && setHere.length < SERVER_ENV.length);
  let row = asCodex({ env_vars: SERVER_ENV });
  assert.equal(row.status, "ok", row.detail);
  assert.equal(row.detail, `all ${SERVER_ENV.length} forwarded by config.toml`);
  // by name what is set here only: the rest isn't set anywhere
  row = asCodex({ env_vars: setHere });
  assert.equal(row.status, "warn", row.detail);
  assert.match(row.detail, /install is out of date/);
  assert.ok(!setHere.some((k) => row.detail.includes(k)), row.detail);
  // neither: each one set here, named
  row = asCodex({});
  assert.equal(row.status, "fail");
  assert.equal(row.detail, `${setHere.join(", ")} set here, but config.toml doesn't forward them to the bridge`);
  assert.match(row.fix, /node scripts\/install\.mjs/);
  assert.doesNotMatch(row.fix, /env table/);
  // in its env table, by name too: Codex runs the hooks with its own
  // environment, so a hook started as the server is, but without the
  // variable, keeps its state in the default data folder
  row = asCodex({ env: Object.fromEntries(setHere.map((k) => [k, "x"])), env_vars: SERVER_ENV });
  assert.equal(row.status, "fail");
  assert.equal(row.detail, `${setHere.join(", ")} set only for the bridge's server in config.toml: ChatGPT Desktop doesn't pass that table to the bridge's hooks`);
  const table = path.join(root, "table-data");
  row = asCodex({ env: { AGENT_REVIEW_BRIDGE_DIR: table }, env_vars: SERVER_ENV }, { AGENT_REVIEW_BRIDGE_DIR: undefined });
  assert.equal(row.status, "fail");
  assert.equal(row.detail, "AGENT_REVIEW_BRIDGE_DIR set only for the bridge's server in config.toml: ChatGPT Desktop doesn't pass that table to the bridge's hooks");
  assert.match(row.fix, /^Set it in ChatGPT Desktop's environment instead \(`launchctl setenv` on macOS.*user environment variables on Windows\), remove the table from config\.toml, then restart ChatGPT Desktop\.$/);
  const hookDefault = path.join(root, "hook-default");
  const hookEnv = { ...Object.fromEntries(Object.entries(env).filter(([k]) => k !== "AGENT_REVIEW_BRIDGE_DIR")), AGENT_REVIEW_BRIDGE_TEST_DEFAULT_DIR: hookDefault };
  const hook = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "..", "src", "hook.mjs"), "--app", "openai", "--event", "prompt"], { env: hookEnv, input: JSON.stringify({ session_id: "s-hook", prompt: "hi" }), encoding: "utf8" });
  assert.equal(hook.status, 0, hook.stderr);
  assert.ok(fs.existsSync(path.join(hookDefault, "prompts", "openai-s-hook.json")) && !fs.existsSync(table), "the hook's prompt went to the default folder");
  console.log("doctor 2c the variables config.toml forwards: by name, neither, in the server's env table (a hook doesn't get those)");
}

// what the running ChatGPT Desktop server resolved: its own record, read from
// this data folder and the one a server started without the user's variables
// uses; the newest one ChatGPT Desktop started, still running, counts
{
  const server = path.resolve(import.meta.dirname, "..", "src", "server.mjs");
  const serverEnv = { ...env, AGENT_REVIEW_BRIDGE_TEST_SURFACE: "app", AGENT_REVIEW_BRIDGE_FAKE_OPEN: "1", AGENT_REVIEW_BRIDGE_FAKE_CHATGPT_RUNNING: "0" };
  const started = [];
  // a server as an app starts it (stdin kept open), with `drop` left out of its environment
  const startServer = (side, drop = [], extra = {}) => {
    const e = { ...Object.fromEntries(Object.entries(serverEnv).filter(([k]) => !drop.includes(k))), ...extra };
    const p = spawn(process.execPath, [server, "--side", side], { env: e, stdio: ["pipe", "ignore", "ignore"] });
    started.push(p);
    return p;
  };
  const until = async (what, test) => {
    for (let i = 0; i < 100; i++) {
      if (test()) return;
      await sleep(100);
    }
    throw new Error(`timed out waiting ${what}`);
  };
  const recordOf = (dir, side, pid) => path.join(dir, "servers", `${side}-${pid}.json`);
  // a server's record once it has looked itself up
  const settled = async (dir, side, pid) => {
    let rec = null;
    await until(`for the record of ${side} ${pid}`, () => {
      try {
        rec = JSON.parse(fs.readFileSync(recordOf(dir, side, pid), "utf8"));
      } catch {
        return false;
      }
      return rec.surface !== "pending";
    });
    return rec;
  };
  const ended = (p) => (p.exitCode !== null || p.signalCode !== null ? Promise.resolve() : new Promise((r) => p.once("exit", r)));
  const kill = async (p) => {
    p.kill("SIGKILL"); // as an app ending it does: no chance to tidy up
    await ended(p);
  };
  const servers = (extra) => {
    const d = doctor(extra);
    return { row: d.get("ChatGPT Desktop", "running server"), others: d.get("ChatGPT Desktop", "other servers") };
  };
  const running = (extra) => servers(extra).row;
  // this process's start, and the names of the variables set here
  const myStart = (await processInfo(process.pid)).start;
  const setHere = SERVER_ENV.filter((k) => env[k] !== undefined);
  const dataDir = env.AGENT_REVIEW_BRIDGE_DIR;
  const otherDir = env.AGENT_REVIEW_BRIDGE_TEST_DEFAULT_DIR;
  const events = () => (fs.existsSync(path.join(dataDir, "events.jsonl")) ? fs.readFileSync(path.join(dataDir, "events.jsonl"), "utf8") : "");
  try {
    // none running
    let row = running();
    assert.equal(row.status, "warn");
    assert.match(row.detail, /^no running ChatGPT Desktop bridge server could be checked \(none running, or started before this version\)$/);
    // a Claude Code server is the broker's owner; the ChatGPT one started with
    // the same variables as here matches
    const owner = startServer("claude");
    await until("for the broker owner", () => events().includes('"server-start"'));
    const same = startServer("openai");
    const rec = await settled(dataDir, "openai", same.pid);
    assert.deepEqual(Object.keys(rec).sort(), ["configDir", "dataDir", "envNames", "pid", "port", "processStart", "startedAt", "surface"]);
    assert.ok(rec.surface === "app" && typeof rec.processStart === "string" && rec.processStart, JSON.stringify(rec));
    assert.ok(rec.envNames.includes("AGENT_REVIEW_BRIDGE_DIR") && rec.envNames.every((k) => SERVER_ENV.includes(k)));
    assert.ok(!fs.readFileSync(recordOf(dataDir, "openai", same.pid), "utf8").includes(fs.readFileSync(path.join(dataDir, "token"), "utf8").trim()), "no token");
    row = running();
    assert.equal(row.status, "ok", row.detail);
    assert.equal(row.detail, `pid ${same.pid}: same data folder, settings folder, port and expected variable names`);
    // a newer one started without AGENT_REVIEW_BRIDGE_DIR (as ChatGPT Desktop
    // does without env_vars): another data folder, so another token, and the
    // broker refuses its calls (403), its server-start report too. Its record
    // is still written, where it looks, and is the one checked.
    const wrong = startServer("openai", ["AGENT_REVIEW_BRIDGE_DIR"]);
    await settled(otherDir, "openai", wrong.pid);
    const tokens = [dataDir, otherDir].map((d) => fs.readFileSync(path.join(d, "token"), "utf8").trim());
    assert.notEqual(tokens[0], tokens[1]);
    const status = await fetch(`http://127.0.0.1:${env.AGENT_REVIEW_BRIDGE_PORT}/rpc`, { method: "POST", headers: { "x-bridge-token": tokens[1] }, body: "{}" }).then((r) => r.status);
    assert.equal(status, 403, "the broker refuses that server's token");
    await sleep(2500); // its report and a keep-alive ping have been tried
    assert.ok(events().includes(`"pid":${same.pid}`) && !events().includes(`"pid":${wrong.pid}`), "its report never reached the broker");
    row = running();
    assert.equal(row.status, "fail");
    assert.equal(row.detail, `pid ${wrong.pid} uses data folder ${path.resolve(otherDir)}, here ${path.resolve(dataDir)}; didn't get AGENT_REVIEW_BRIDGE_DIR (set here)`);
    assert.match(row.fix, /^Restart ChatGPT Desktop after changing the bridge's variables\. If it still differs.*node scripts\/install\.mjs.*launchctl setenv.*user environment variables on Windows/);
    assert.doesNotMatch(row.fix, /env table/);
    // a newer, correct server of the Codex CLI hides nothing: only ChatGPT
    // Desktop's are checked
    const cli = startServer("openai", [], { AGENT_REVIEW_BRIDGE_TEST_SURFACE: "cli" });
    await settled(dataDir, "openai", cli.pid);
    let both = servers();
    assert.equal(both.row.status, "fail");
    assert.match(both.row.detail, new RegExp(`^pid ${wrong.pid} uses data folder`));
    assert.equal(both.others, undefined, "a CLI's server isn't reported");
    await kill(cli);
    // A new healthy Desktop process must not mask the broken one either.
    const newer = startServer("openai");
    await settled(dataDir, "openai", newer.pid);
    row = running();
    assert.equal(row.status, "fail", row.detail);
    assert.match(row.detail, new RegExp(`^pid ${wrong.pid} uses data folder`));
    await kill(newer);
    // a record whose process is gone, newer still (and another port): not checked
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    fs.writeFileSync(recordOf(otherDir, "openai", dead), JSON.stringify({ pid: dead, startedAt: Date.now() + 60_000, dataDir: otherDir, configDir: otherDir, port: 1, envNames: [] }));
    row = running();
    assert.equal(row.status, "fail");
    assert.match(row.detail, new RegExp(`^pid ${wrong.pid} uses data folder`));
    // the newer one ends first, without removing its record: the older one,
    // still running, is checked
    await kill(wrong);
    assert.ok(fs.existsSync(recordOf(otherDir, "openai", wrong.pid)));
    row = running();
    assert.equal(row.status, "ok", row.detail);
    assert.match(row.detail, new RegExp(`^pid ${same.pid}:`));
    // a variable set here that the server didn't get: named, its value not
    row = running({ AGENT_REVIEW_BRIDGE_MAX_ROUNDS: "12" });
    assert.equal(row.status, "fail");
    assert.equal(row.detail, `pid ${same.pid} didn't get AGENT_REVIEW_BRIDGE_MAX_ROUNDS (set here)`);
    // another one running whose app isn't known: said next to the one
    // checked, never taken for it
    const unknown = startServer("openai", ["AGENT_REVIEW_BRIDGE_DIR"], { AGENT_REVIEW_BRIDGE_TEST_SURFACE: "unknown" });
    await settled(otherDir, "openai", unknown.pid);
    both = servers();
    assert.equal(both.row.status, "ok", both.row.detail);
    assert.match(both.row.detail, new RegExp(`^pid ${same.pid}:`));
    assert.equal(both.others.status, "warn");
    assert.equal(both.others.detail, `a server was found (pid ${unknown.pid}), but whether ChatGPT Desktop started it isn't known`);
    await kill(unknown);
    // the next server to start in that folder removes the records of
    // processes that are gone, and keeps its own; files that aren't a
    // server's record stay, whatever they hold
    const gone2 = spawnSync(process.execPath, ["-e", ""]).pid;
    const foreign = {
      "worker-1.json": { pid: dead, startedAt: 1, dataDir: otherDir },
      [`claude-${gone2}.json`]: { pid: dead, startedAt: 1, dataDir: otherDir },
      [`openai-${gone2}.json`]: { pid: gone2, startedAt: "1", dataDir: otherDir },
      [`antigravity-${gone2}.json`]: { pid: gone2, startedAt: 1, dataDir: otherDir },
      [`claude-${dead}.json`]: { ...rec, pid: dead, envNames: {} },
    };
    for (const [n, r] of Object.entries(foreign)) fs.writeFileSync(path.join(otherDir, "servers", n), JSON.stringify(r));
    const next = startServer("claude", ["AGENT_REVIEW_BRIDGE_DIR"]);
    await until("for the next server's record", () => fs.existsSync(recordOf(otherDir, "claude", next.pid)));
    assert.ok(!fs.existsSync(recordOf(otherDir, "openai", dead)) && !fs.existsSync(recordOf(otherDir, "openai", wrong.pid)), "gone processes' records removed");
    assert.ok(fs.existsSync(recordOf(dataDir, "openai", same.pid)), "a running one's kept");
    for (const n of Object.keys(foreign)) assert.ok(fs.existsSync(path.join(otherDir, "servers", n)), `${n} kept`);
    await kill(next);
    console.log("doctor 2d the running server: none, the same, another data folder (refused by the broker, its record still read), a CLI's and an unknown one beside it, a variable it didn't get, a record of a gone process, the newer one ended first, other files kept");

    // paths compared as the OS does: on Windows case and slashes don't
    // matter; another port is a difference too (a record of this process,
    // the newest)
    const mine = recordOf(dataDir, "openai", process.pid);
    const put = (rec) => fs.writeFileSync(mine, JSON.stringify({ pid: process.pid, startedAt: Date.now() + 60_000, surface: "app", processStart: myStart, dataDir: path.resolve(dataDir), configDir: path.resolve(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR), port: Number(env.AGENT_REVIEW_BRIDGE_PORT), envNames: setHere, ...rec }));
    assert.ok(samePath("C:\\Users\\X\\Data\\", "c:/users/x/data", true) && !samePath("/Users/X/Data", "/users/x/data", false));
    put({ dataDir: path.resolve(dataDir).toUpperCase().replace(/\\/g, "/") + "/" });
    row = running();
    assert.equal(row.status, process.platform === "win32" ? "ok" : "fail", row.detail);
    put({ port: Number(env.AGENT_REVIEW_BRIDGE_PORT) + 1 });
    row = running();
    assert.equal(row.status, "fail");
    assert.equal(row.detail, `pid ${process.pid} uses port ${Number(env.AGENT_REVIEW_BRIDGE_PORT) + 1}, here ${env.AGENT_REVIEW_BRIDGE_PORT}`);
    fs.rmSync(mine);
    // none running any more
    await kill(same);
    await kill(owner);
    assert.equal(running().status, "warn");
    console.log("doctor 2e the running server: Windows paths compared without case or slashes; another port");

    // a record whose pid now belongs to another process (started a day, or
    // only a second, before or after it): not that server's, so not checked.
    // One that doesn't say its process's start: not known, said as that.
    const unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
    started.push(unrelated);
    await sleep(1100);
    const later = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
    started.push(later);
    const laterStart = (await processInfo(later.pid)).start;
    await kill(later);
    const theirs = recordOf(dataDir, "openai", unrelated.pid);
    const putTheirs = (rec) => fs.writeFileSync(theirs, JSON.stringify({ pid: unrelated.pid, startedAt: Date.now(), surface: "app", dataDir: path.resolve(otherDir), configDir: otherDir, port: 1, envNames: [], ...rec }));
    for (const rec of [{ startedAt: Date.now() - 86_400_000, processStart: myStart }, { processStart: myStart }, { processStart: laterStart }]) {
      putTheirs(rec);
      const { row: r, others } = servers();
      assert.equal(r.status, "warn", r.detail);
      assert.match(r.detail, /^no running ChatGPT Desktop bridge server could be checked/);
      assert.equal(others, undefined);
    }
    putTheirs({});
    row = running();
    assert.equal(row.status, "warn");
    assert.equal(row.detail, `a server was found (pid ${unrelated.pid}), but whether ChatGPT Desktop started it isn't known`);
    assert.doesNotMatch(row.fix, /move/);
    fs.rmSync(theirs);
    await kill(unrelated);
    console.log("doctor 2e2 the running server: a pid reused by another process isn't it; a record without its process's start isn't known");

    // ChatGPT Desktop from the Store, whose server made the default data
    // folder in its package's private copy of LOCALAPPDATA (here the
    // throwaway root): its record says the usual path, yet where it was found
    // decides. Only the Codex package's copies count; outside Windows there
    // are none.
    const local = { LOCALAPPDATA: root };
    const copyOf = (pkg, dir) => path.join(env.AGENT_REVIEW_BRIDGE_TEST_PACKAGES_DIR, pkg, "LocalCache", "Local", path.relative(root, dir));
    const copy = copyOf("OpenAI.Codex_test0id", otherDir);
    const putIn = (dir, rec) => {
      fs.mkdirSync(path.join(dir, "servers"), { recursive: true });
      fs.writeFileSync(recordOf(dir, "openai", process.pid), JSON.stringify({ pid: process.pid, startedAt: Date.now(), surface: "app", processStart: myStart, dataDir: path.resolve(otherDir), configDir: path.resolve(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR), port: Number(env.AGENT_REVIEW_BRIDGE_PORT), envNames: setHere, ...rec }));
    };
    putIn(copyOf("Other.App_test0id", dataDir), { startedAt: Date.now() + 120_000, dataDir: path.resolve(dataDir) });
    putIn(copy);
    row = doctor(local).get("ChatGPT Desktop", "running server");
    if (process.platform === "win32") {
      assert.equal(row.status, "fail");
      assert.equal(row.detail, `pid ${process.pid} keeps the bridge's data in ${copy}: ChatGPT Desktop (a Windows Store app) keeps it in its private copy of AppData, separate from the bridge's data folder ${path.resolve(dataDir)}, so the apps don't share state`);
      assert.equal(row.fix, "Quit ChatGPT Desktop, move that private folder aside, run `node scripts/install.mjs` (it creates the real data folder), then open ChatGPT Desktop again.");
      // its process not known: no folder to move
      putIn(copy, { processStart: null });
      row = doctor(local).get("ChatGPT Desktop", "running server");
      assert.equal(row.status, "warn");
      assert.match(row.detail, /isn't known$/);
      assert.doesNotMatch(row.fix, /move/);
      putIn(copy);
    } else assert.equal(row.status, "warn", row.detail);
    // a newer one running in the real folder is the one checked; a record
    // there of a process that is gone, newer still, is not
    putIn(dataDir, { startedAt: Date.now() + 60_000, dataDir: path.resolve(dataDir) });
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    fs.writeFileSync(recordOf(copy, "openai", gone), JSON.stringify({ pid: gone, startedAt: Date.now() + 90_000, dataDir: path.resolve(otherDir), configDir: otherDir, port: Number(env.AGENT_REVIEW_BRIDGE_PORT), envNames: [] }));
    row = doctor(local).get("ChatGPT Desktop", "running server");
    assert.equal(row.status, "ok", row.detail);
    fs.rmSync(recordOf(dataDir, "openai", process.pid));
    // the private copy named as the data folder here too (both sides pointed
    // there): the same folder, no other copy
    putIn(copy, { dataDir: copy });
    row = doctor({ ...local, AGENT_REVIEW_BRIDGE_DIR: copy }).get("ChatGPT Desktop", "running server");
    assert.equal(row.status, "ok", row.detail);
    console.log("doctor 2f the running server: a record in the Store app's private copy of AppData");

    // a data folder only the server's env table names: looked in too, and
    // compared with this one
    const third = path.join(root, "third-data");
    answerAs({ env_vars: SERVER_ENV, env: { AGENT_REVIEW_BRIDGE_DIR: third } });
    const thirds = startServer("openai", [], { AGENT_REVIEW_BRIDGE_DIR: third, AGENT_REVIEW_BRIDGE_CODEX_BIN: standIn });
    await settled(third, "openai", thirds.pid);
    const d3 = doctor({ AGENT_REVIEW_BRIDGE_CODEX_BIN: standIn });
    row = d3.get("ChatGPT Desktop", "running server");
    assert.equal(row.status, "fail");
    assert.equal(row.detail, `pid ${thirds.pid} uses data folder ${path.resolve(third)}, here ${path.resolve(dataDir)}`);
    assert.equal(d3.get("ChatGPT Desktop", "variables configured").status, "fail");
    await kill(thirds);
    console.log("doctor 2g the running server: in a data folder the server's env table names");
  } finally {
    for (const p of started) if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
  }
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
if (process.platform === "win32") {
  assert.equal(d.get("Antigravity App", "agentapi").status, fs.existsSync(agentapiCommand([])[0]) ? "ok" : "warn");
}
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
