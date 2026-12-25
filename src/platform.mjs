// Everything that differs between Windows, macOS and Linux lives here: where
// the apps keep their config, where their bundled CLIs are, and how to open a
// deep link. macOS locations were checked on a Mac (ChatGPT 26.1027, Claude
// Code 2.1.309 bundled with Claude Desktop). Each lookup has an env override
// for odd installs.

import { PLUGIN } from "./antigravity.mjs";
import { hostNames } from "./client-capabilities.mjs";
import { absent, listed } from "./files.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";

export const IS_WIN = process.platform === "win32";
export const IS_MAC = process.platform === "darwin";

const home = os.homedir();
const winAppData = () => process.env.APPDATA || path.join(home, "AppData", "Roaming");
const winLocalAppData = () => process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
// Windows PowerShell by its full path: by name alone, Windows would first run
// a powershell.exe in the current folder (a project's)
export const POWERSHELL = path.join(process.env.SystemRoot || String.raw`C:\Windows`, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const macAppSupport = path.join(home, "Library", "Application Support");

// Broker state shared by both apps' servers (one per user, not per checkout)
export const dataDir = () => process.env.AGENT_REVIEW_BRIDGE_DIR || defaultDataDir();
// ... where it is when AGENT_REVIEW_BRIDGE_DIR isn't set: where a server an app
// starts without the user's variables looks (tests:
// AGENT_REVIEW_BRIDGE_TEST_DEFAULT_DIR, never the user's own)
export function defaultDataDir() {
  if (process.env.AGENT_REVIEW_BRIDGE_TEST_DEFAULT_DIR) return process.env.AGENT_REVIEW_BRIDGE_TEST_DEFAULT_DIR;
  if (IS_WIN) return path.join(winLocalAppData(), "agent-review-bridge");
  if (IS_MAC) return path.join(macAppSupport, "agent-review-bridge");
  return path.join(process.env.XDG_STATE_HOME || path.join(home, ".local", "state"), "agent-review-bridge");
}

// The user's own settings for the bridge (rules.md), apart from its state
export function configDir() {
  if (process.env.AGENT_REVIEW_BRIDGE_CONFIG_DIR) return process.env.AGENT_REVIEW_BRIDGE_CONFIG_DIR;
  if (IS_WIN) return path.join(winAppData(), "agent-review-bridge");
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "agent-review-bridge");
}
export const rulesFile = () => path.join(configDir(), "rules.md");
// The broker's port on 127.0.0.1
export const bridgePort = () => Number(process.env.AGENT_REVIEW_BRIDGE_PORT || 7457);

// The variables a user may set for the bridge (docs/configuration.md lists
// them): every app must start the bridge's server with them. ChatGPT Desktop
// passes a server only what its entry names (env_vars), so install.mjs names
// these there and doctor checks they are
export const SERVER_ENV = [
  "AGENT_REVIEW_BRIDGE_CONFIG_DIR",
  "AGENT_REVIEW_BRIDGE_DIR",
  "AGENT_REVIEW_BRIDGE_PORT",
  "AGENT_REVIEW_BRIDGE_MAX_ROUNDS",
  "AGENT_REVIEW_BRIDGE_LISTEN_MAX_S",
  "AGENT_REVIEW_BRIDGE_CODEX_BIN",
  "AGENT_REVIEW_BRIDGE_CLAUDE_BIN",
  "AGENT_REVIEW_BRIDGE_AGY_BIN",
  "AGENT_REVIEW_BRIDGE_AGENTAPI_BIN",
  "AGENT_REVIEW_BRIDGE_ANTIGRAVITY_DIR",
  "AGENT_REVIEW_BRIDGE_CLAUDE_SESSIONS_DIR",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_SKIP_PROMPT_HISTORY",
  "ANTIGRAVITY_APP_DATA_DIR",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
];

// How long a Claude session's listener waits for a message, in seconds
// (AGENT_REVIEW_BRIDGE_LISTEN_MAX_S lowers it). Also its hook's time limit, which
// must never be shorter: the app would stop a listener still waiting
// Largest whole seconds below the signed 32-bit millisecond timer limit.
// A lost Desktop listener can also be restarted on demand.
export const LISTEN_MAX_S = 2_147_483;

// The hooks each app gets, by hook.mjs's --app: install.mjs writes them in
// this order, and doctor checks them. `event` is the app's, `kind` is
// hook.mjs's --event; one that `wakes` is a background listener
export const APP_HOOKS = {
  claude: [
    { event: "Stop", kind: "stop" },
    { event: "Stop", kind: "listen", wakes: true },
    // an API error (a usage limit) ended the turn: whoever waits is told
    { event: "StopFailure", kind: "stopfail" },
    { event: "SessionStart", kind: "listen", wakes: true },
    // the auto mode rules again after a compaction or a resumed session
    { event: "SessionStart", kind: "start" },
    { event: "UserPromptSubmit", kind: "prompt" },
    { event: "CwdChanged", kind: "cwd" },
    { event: "PostToolUse", kind: "cwd", matcher: "EnterWorktree|ExitWorktree" },
    // a chat working for another waits on the user to approve a tool: whoever
    // waits on it is told (only when the prompt is really shown and unanswered)
    { event: "Notification", kind: "permission", matcher: "permission_prompt" },
  ],
  openai: [
    { event: "Stop", kind: "stop" },
    { event: "UserPromptSubmit", kind: "prompt" },
    // the auto mode rules again after a compaction or a resumed chat
    { event: "SessionStart", kind: "start" },
  ],
};

// A path as the OS compares it: slashes either way, no trailing one, and on
// Windows case doesn't matter
export const pathKey = (p, win = IS_WIN) => {
  const s = String(p).replace(/[\\/]+/g, "/").replace(/\/$/, "");
  return win ? s.toLowerCase() : s;
};
export const samePath = (a, b, win = IS_WIN) => pathKey(a, win) === pathKey(b, win);

// ChatGPT Desktop from the Microsoft Store is a packaged app: a folder under
// LOCALAPPDATA that its processes create may go to the package's private copy
// (Packages\OpenAI.Codex_<id>\LocalCache\Local\...), which other apps don't
// see, while inside the package it is still seen at its usual path. Measured
// on Windows (November 2026) for the bridge's data folder when it didn't
// exist yet; not every time. Where such a copy of `dir` would be, one per
// package installed ([] elsewhere, or for a folder outside LOCALAPPDATA).
// (tests: AGENT_REVIEW_BRIDGE_TEST_PACKAGES_DIR for the Packages folder)
export function storePrivateCopies(dir) {
  if (!IS_WIN) return [];
  const rel = path.relative(winLocalAppData(), path.resolve(dir));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return [];
  const packages = process.env.AGENT_REVIEW_BRIDGE_TEST_PACKAGES_DIR || path.join(winLocalAppData(), "Packages");
  return subdirs(packages)
    .filter((p) => /^OpenAI\.Codex_/i.test(path.basename(p)))
    .map((p) => path.join(p, "LocalCache", "Local", rel));
}

// Is a process running (one not ours to signal counts)
export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// What each server resolved from its environment, in the data folder it
// resolved: servers/<side>-<pid>.json, one per process (an app may run
// several). Written before the server's first broker call: one that resolved
// another data folder has another token, so its broker calls are refused
// (403) and only this record says where it looks. Paths, a port and the names
// of the variables it got: no token, no value of a variable. Its surface
// (see surfaceFrom) is "pending" until looked up; then the server adds it, and
// its own start (processStart, see processInfo) with it.
const serverRecordsDir = (dir) => path.join(dir, "servers");
export function writeServerRecord(side, surface) {
  const dir = serverRecordsDir(dataDir());
  fs.mkdirSync(dir, { recursive: true });
  // (records of servers no longer running go)
  for (const r of serverRecords(dataDir())) if (!pidAlive(r.pid)) removeServerRecord(r.file);
  const file = path.join(dir, `${side}-${process.pid}.json`);
  const record = { pid: process.pid, startedAt: Date.now(), surface, dataDir: path.resolve(dataDir()), configDir: path.resolve(configDir()), port: bridgePort(), envNames: SERVER_ENV.filter((k) => process.env[k] !== undefined) };
  fs.writeFileSync(file, JSON.stringify(record));
  return file;
}
// Removes a server's record if it can: one that can't go now (on Windows,
// another process has it open) is left for the next server, and never stops
// this one from writing its own or from exiting.
export function removeServerRecord(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // left for the next server
  }
}
// Adds fields to a server's record (throws if it is gone)
export function updateServerRecord(file, fields) {
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...fields }));
}
// The records in a data folder (of one side, or all), each with its file.
// Only a server's own: named <side>-<pid>.json for a side a server takes,
// holding that pid, a start time, absolute folders, port and variable names.
// Leave incomplete records, links and unrelated files alone.
const RECORD_NAME = new RegExp(`^(${hostNames.join("|")})-(\\d+)\\.json$`);
export function serverRecords(dir, side = null) {
  return listed(serverRecordsDir(dir), { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isFile()) return [];
    const n = entry.name;
    const m = RECORD_NAME.exec(n);
    if (!m || (side && m[1] !== side)) return [];
    const file = path.join(serverRecordsDir(dir), n);
    try {
      const r = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!Number.isSafeInteger(r?.pid) || r.pid <= 0 || String(r.pid) !== m[2] || !Number.isFinite(r.startedAt) || r.startedAt <= 0) return [];
      if (![r.dataDir, r.configDir].every((p) => typeof p === "string" && path.isAbsolute(p))) return [];
      if (!Number.isInteger(r.port) || r.port < 1 || r.port > 65535 || !Array.isArray(r.envNames) || !r.envNames.every((k) => typeof k === "string")) return [];
      return [{ ...r, file }];
    } catch {
      return [];
    }
  });
}

export const codexHome = () => process.env.CODEX_HOME || path.join(home, ".codex");
export const claudeConfigDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");

const exe = (name) => (IS_WIN ? `${name}.exe` : name);
// a CLI that is a script, started with this node (see commandOf)
const SCRIPT = /\.m?js$/i;

// Can p be started as a command: a file (not a folder) and, outside Windows,
// one with the exec permission, unless it's a script run with node (see
// commandOf). Windows has no exec bit: its extension (PATHEXT) decides.
export function runnable(p, win = IS_WIN) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (!win && !SCRIPT.test(p)) fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Every file a command name finds on PATH that can be started, in the order
// the shell tries them: one that can't (a folder, no exec permission)
// doesn't hide one later on PATH
function* allOnPath(name) {
  const exts = IS_WIN ? (process.env.PATHEXT || ".EXE;.CMD").split(";") : [""];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    for (const ext of exts) {
      const p = path.join(dir, name + ext.toLowerCase());
      if (dir && runnable(p)) yield p;
    }
  }
}
export const onPath = (name) => allOnPath(name).next().value ?? null;

// The first of `names` in a folder or any folder above it, as a path, or
// null. The folders are the real ones (links and junctions followed), from
// the nearest one that exists: parts not made yet hold nothing.
// Only "not there" (ENOENT, ENOTDIR) counts as absence; anything else (no
// permission, a link whose target is gone, so whose real place isn't known, a
// drive that isn't there) throws: what is above it isn't known.
export function foundAbove(start, names) {
  // its stat (links followed or not), or null when it isn't there
  const statOf = (p, stat) => {
    try {
      return stat(p);
    } catch (e) {
      if (absent(e)) return null;
      throw new Error(`can't check ${p} (${e.code ?? e.message})`);
    }
  };
  // true, false (not there), or throws
  const there = (p) => {
    if (statOf(p, fs.statSync)) return true;
    if (statOf(p, fs.lstatSync)) throw new Error(`${p} is a link whose target isn't there`);
    return false;
  };
  let d = path.resolve(start);
  while (!there(d) && path.dirname(d) !== d) d = path.dirname(d);
  for (d = fs.realpathSync.native(d); ; d = path.dirname(d)) {
    const found = names.map((n) => path.join(d, n)).find(there);
    if (found) return found;
    if (path.dirname(d) === d) return null;
  }
}

// The folders right under d (none if it can't be read)
function subdirs(d) {
  return listed(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(d, e.name));
}

// <root>/<version>/<hash>/<file> layouts: newest file wins
function newestIn(root, depth, file) {
  let dirs = [root];
  for (let i = 0; i < depth; i++) dirs = dirs.flatMap(subdirs);
  return (
    dirs
      .map((d) => path.join(d, file))
      .filter((p) => fs.existsSync(p))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] ?? null
  );
}

// Claude Desktop's data folders, the current one first. On Windows that is one
// per package under LOCALAPPDATA (measured with 19.56994); 18.35 used APPDATA.
const claudeDesktopDirs = () =>
  IS_WIN ? [...subdirs(path.join(winLocalAppData(), "Claude-Data")), path.join(winAppData(), "Claude")] : IS_MAC ? [path.join(macAppSupport, "Claude")] : [];

const firstExisting = (paths) => paths.find((p) => p && fs.existsSync(p)) ?? null;

// Claude Code CLI: one on PATH (npm's, as its script), the standalone
// install's (~/.local/bin, which an app started from the desktop may not have
// on PATH), or the copy bundled with Claude Desktop (<version>/<hash>/claude.exe
// on Windows, .../claude.app on macOS). Started with commandOf.
export function findClaudeCli() {
  if (process.env.AGENT_REVIEW_BRIDGE_CLAUDE_BIN) return process.env.AGENT_REVIEW_BRIDGE_CLAUDE_BIN;
  const file = IS_MAC ? path.join("claude.app", "Contents", "MacOS", "claude") : exe("claude");
  return startableOnPath("claude") ?? firstExisting([path.join(home, ".local", "bin", exe("claude"))]) ?? claudeDesktopDirs().map((d) => newestIn(path.join(d, "claude-code"), 2, file)).find(Boolean) ?? process.env.CLAUDE_CODE_EXECPATH ?? null;
}

// Google's Antigravity CLI, for Gemini reviewers (see headless.mjs). An app
// started from the desktop may not have its folder on PATH.
export function findAgyCli() {
  if (process.env.AGENT_REVIEW_BRIDGE_AGY_BIN) return firstExisting([process.env.AGENT_REVIEW_BRIDGE_AGY_BIN]);
  return onPath("agy") ?? firstExisting([path.join(home, ".local", "bin", exe("agy")), IS_WIN && path.join(winLocalAppData(), "agy", "bin", "agy.exe")]);
}

// ChatGPT Desktop from the Microsoft Store keeps its codex in its package,
// whose folder changes with each update. The query takes about half a second:
// a path found is kept until its file is gone, none found is asked again after
// a minute (a query that failed, or an update half done).
let store = { path: undefined, at: 0 };
function storeCodex() {
  const stale = store.path ? !fs.existsSync(store.path) : store.path === undefined || Date.now() - store.at > 60_000;
  if (stale) {
    let found = null;
    try {
      // (tests: AGENT_REVIEW_BRIDGE_FAKE_STORE is the package's folder, "" none)
      const root = process.env.AGENT_REVIEW_BRIDGE_FAKE_STORE ?? execFileSync(POWERSHELL, ["-NoProfile", "-Command", "(Get-AppxPackage -Name OpenAI.Codex).InstallLocation"], PROC_OPTS).trim();
      found = root ? firstExisting([path.join(root, "app", "resources", "codex.exe")]) : null;
    } catch {
      // no PowerShell or no package query here: none found
    }
    store = { path: found, at: Date.now() };
  }
  return store.path;
}

// ChatGPT Desktop's own codex where the app installs it (on Windows the Store
// package's first: a codex left from an install before it can be older), or null
const desktopCodex = () =>
  IS_WIN ? storeCodex() ?? newestIn(path.join(winLocalAppData(), "OpenAI", "Codex", "bin"), 1, "codex.exe") : IS_MAC ? codexInMacApps(["/Applications", path.join(home, "Applications")]) : null;

// Codex CLI bundled with ChatGPT Desktop (the app server API we drive), and
// where it came from: "override" (AGENT_REVIEW_BRIDGE_CODEX_BIN), "app", or "path". A
// codex on PATH is a separate install whose version can differ from the app's.
export function locateCodexCli() {
  if (process.env.AGENT_REVIEW_BRIDGE_CODEX_BIN) return { path: process.env.AGENT_REVIEW_BRIDGE_CODEX_BIN, source: "override" };
  const app = desktopCodex();
  if (app) return { path: app, source: "app" };
  const found = startableOnPath("codex");
  return found ? { path: found, source: "path" } : null;
}

// npm installs a CLI on Windows as a .cmd shim, which can't be started without
// a shell (spawn fails with EINVAL; measured with @openai/codex 0.174): the
// package's own script, which the shim runs with node, is used instead (see
// commandOf). Anything else is left as it is. What each package's shim runs,
// as its package declares it (npm view <package> bin, December 2026): Claude
// Code's is a native claude.exe now (2.1.337), its cli.js before (2.0).
const NPM_SCRIPTS = { codex: [["@openai", "codex", "bin", "codex.js"]], claude: [["@anthropic-ai", "claude-code", "bin", "claude.exe"], ["@anthropic-ai", "claude-code", "cli.js"]] };
function npmShimScript(bin, name) {
  if (!bin || !IS_WIN || !/\.(cmd|bat)$/i.test(bin)) return bin;
  return firstExisting(NPM_SCRIPTS[name].map((parts) => path.join(path.dirname(bin), "node_modules", ...parts)));
}

// The first file a command name finds on PATH that can be started: one that
// can't (another package manager's shim, say) doesn't hide one later on PATH
function startableOnPath(name) {
  for (const bin of allOnPath(name)) {
    const found = npmShimScript(bin, name);
    if (found) return found;
  }
  return null;
}

// process.execPath has links resolved: for Homebrew's node a version's folder
// in the Cellar, which `brew upgrade` deletes, also under a running server.
// Its opt link stays. (The Cellar can be in <prefix>/Homebrew.)
export function stableNode(bin = process.execPath) {
  const [, prefix, own = "", formula] = /^(.*?)(\/Homebrew)?\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(bin) ?? [];
  return (formula && [prefix + own, prefix].map((d) => `${d}/opt/${formula}/bin/node`).find((p) => runnable(p))) || bin;
}

// How to start a CLI: a script with this node, anything else as it is
export const commandOf = (bin, args) => (SCRIPT.test(bin) ? [stableNode(), [bin, ...args]] : [bin, args]);

// How to start the Antigravity App's agentapi. On Windows it is a .bat around
// the App's own program, and cmd.exe cuts a message at its first line end and
// expands the %NAME%s in it (measured): that program is started itself.
export function agentapiCommand(args, win = IS_WIN) {
  const named = process.env.AGENT_REVIEW_BRIDGE_AGENTAPI_BIN;
  if (!win) return commandOf(named || "agentapi", args);
  for (const bin of named ? [named] : [...allOnPath("agentapi"), path.join(home, ".gemini", "antigravity", "bin", "agentapi.bat")]) {
    if (!/\.(bat|cmd)$/i.test(bin)) return commandOf(bin, args);
    const [, program, first] = /^\s*@?"([^"]+\.exe)"\s+(\S+)\s+%\*/im.exec(readText(bin)) ?? [];
    if (program && runnable(program)) return [program, [first, ...args]];
  }
  return [path.join(winLocalAppData(), "Programs", "antigravity", "resources", "bin", "language_server.exe"), ["agentapi", ...args]];
}
const readText = (p) => {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return "";
  }
};

export const findCodexCli = () => locateCodexCli()?.path ?? null;

// ChatGPT Desktop installed here: its own codex where the app installs it,
// whichever codex the bridge runs (one AGENT_REVIEW_BRIDGE_CODEX_BIN names
// may be the Codex CLI's, or gone). (tests: AGENT_REVIEW_BRIDGE_FAKE_DESKTOP
// "1" or "0")
export function chatgptDesktopInstalled() {
  const fake = process.env.AGENT_REVIEW_BRIDGE_FAKE_DESKTOP;
  if (fake) return fake === "1";
  return !!desktopCodex();
}

// ChatGPT.app first: the queue we drive is ChatGPT Desktop's. Current builds
// ship the CLI in Resources/codex-cli, described by codex-package.json; older
// ones as Resources/codex.
export function codexInMacApps(dirs) {
  const resources = ["ChatGPT.app", "Codex.app"].flatMap((app) => dirs.map((d) => path.join(d, app, "Contents", "Resources")));
  return firstExisting(resources.flatMap((r) => [codexEntrypoint(path.join(r, "codex-cli")), path.join(r, "codex")]));
}

function codexEntrypoint(dir) {
  try {
    const entry = JSON.parse(fs.readFileSync(path.join(dir, "codex-package.json"), "utf8")).entrypoint;
    if (typeof entry === "string" && entry) return path.join(dir, entry);
  } catch {
    // no manifest: fall back to the layout it describes today
  }
  return path.join(dir, "bin", "codex");
}

// Whether ChatGPT Desktop is running: true, false, or null when the check
// itself failed (callers treat that as closed). The app is recognised by its
// executable, not by name alone: the bundled codex CLI and app-server don't
// count.
export function chatgptRunning() {
  const fake = fakeRunning();
  if (fake !== undefined) return fake;
  if (!RUNNING) return null; // not detected on Linux
  try {
    return RUNNING.running(execFileSync(RUNNING.cmd, RUNNING.args, RUNNING.opts));
  } catch {
    return null;
  }
}

// The same, without blocking its caller (the broker's own loop: on Windows
// the check takes a while)
export function chatgptRunningAsync() {
  const fake = fakeRunning();
  if (fake !== undefined) return Promise.resolve(fake);
  if (!RUNNING) return Promise.resolve(null);
  return new Promise((resolve) => execFile(RUNNING.cmd, RUNNING.args, RUNNING.opts, (err, out) => resolve(err ? null : RUNNING.running(out))));
}

// How each OS tells: the command, and what its output means. On Windows a
// background (window-less) app counts; the bundled CLI doesn't (in either
// place desktopCodex looks: one the bridge started runs without the app).
const RUNNING = IS_WIN
  ? {
      cmd: POWERSHELL,
      args: ["-NoProfile", "-Command", "@(Get-Process -Name ChatGPT,Codex -ErrorAction SilentlyContinue | Where-Object { $_.Path -notmatch '\\\\OpenAI\\\\Codex\\\\bin\\\\|\\\\app\\\\resources\\\\codex\\.exe$' }).Count"],
      running: (out) => Number(out.trim()) > 0,
    }
  : IS_MAC
    ? { cmd: "ps", args: ["-axo", "command="], running: (out) => /\/(ChatGPT|Codex)\.app\/Contents\/MacOS\/(ChatGPT|Codex)(\s|$)/m.test(out) }
    : null;
// (how the OS process queries here run)
const PROC_OPTS = { encoding: "utf8", timeout: 10_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 };
if (RUNNING) RUNNING.opts = PROC_OPTS;

// A process's parent, executable ("" if not given), command line and start,
// { ppid, exe, command, start }, or null. Without blocking: on Windows the
// query takes about half a second. The start tells a process from a later one
// given the same pid: an opaque string, compared only for equality (null if
// not given). Windows's CreationDate as a UTC file time (100 ns); ps's lstart
// (1 s: a pid reused within the same second isn't told apart), in the same
// form whatever the caller's locale and time zone.
export const processInfo = (pid) => processChain(pid, 1).then((chain) => chain[0] ?? null);
// The same for a process and up to n - 1 processes above it, nearest first
// (fewer where the chain ends). On Windows one query for all of them: each
// PowerShell start costs about half a second.
async function processChain(pid, n) {
  const run = (cmd, args, opts = PROC_OPTS) => new Promise((resolve) => execFile(cmd, args, opts, (err, out) => resolve(err ? null : String(out ?? ""))));
  if (IS_WIN) {
    // four lines a process: parent, start, executable, command line (its own
    // line breaks made spaces)
    const out = await run(POWERSHELL, [
      "-NoProfile",
      "-Command",
      `$p = ${Number(pid)}; for ($i = 0; $i -lt ${Number(n)} -and $p; $i++) { $c = Get-CimInstance Win32_Process -Filter "ProcessId=$p"; if (-not $c) { break }; $c.ParentProcessId; if ($c.CreationDate) { $c.CreationDate.ToFileTimeUtc() } else { "" }; "$($c.ExecutablePath)"; $(if ($c.CommandLine) { $c.CommandLine } else { "$($c.ExecutablePath)" }) -replace '\\r?\\n', ' '; $p = $c.ParentProcessId }`,
    ]);
    const lines = (out ?? "").split(/\r?\n/);
    const chain = [];
    for (let i = 0; i + 4 <= lines.length && /^\d+$/.test(lines[i]); i += 4) chain.push({ ppid: Number(lines[i]), exe: lines[i + 2], command: lines[i + 3], start: lines[i + 1] || null });
    return chain;
  }
  // (Windows's executable is the OS's own full path; ps's comm is not: on
  // macOS it's argv[0], whatever the starter passed, on Linux only a name)
  const chain = [];
  for (let p = String(Number(pid)); chain.length < n && Number(p) > 0; p = String(chain.at(-1).ppid)) {
    const [out, comm, start] = await Promise.all([
      run("ps", ["-o", "ppid=,command=", "-p", p]),
      run("ps", ["-o", "comm=", "-p", p]),
      run("ps", ["-o", "lstart=", "-p", p], { ...PROC_OPTS, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }),
    ]);
    const m = /^\s*(\d+)\s+(.*)$/s.exec((out ?? "").trim());
    if (!m) break;
    chain.push({ ppid: Number(m[1]), exe: (comm ?? "").trim(), command: m[2], start: (start ?? "").trim() || null });
  }
  return chain;
}

// Where the chat a server serves runs, told from the processes above it:
// "app" (Claude Desktop, ChatGPT Desktop), "cli" (Claude Code CLI, Codex CLI)
// or "unknown". The server's own parent decides, never an ancestor further up
// (a CLI started from Claude Desktop's terminal has Desktop above it), and no
// environment variable (inherited by whatever a Desktop session starts):
// - Claude: the claude that started the server is Desktop's bundled copy
//   (…/Claude/claude-code/…, or …/Claude-Data/<package>/claude-code/…) or
//   another one;
// - Codex: the app-server that started it is the CLI's managed daemon
//   (--managed-daemon), or one ChatGPT Desktop started.
// Measured on Windows (December 2026); the macOS forms follow the same paths.
// Which app a process is comes from its program only, never a word among its
// arguments: its executable (see processInfo), else what its command line
// starts (quoted, or up to a space); and only from a full path: a bare name
// (a macOS argv[0] started from PATH, a `cmd.exe /c …`) is too weak to tell
// by, so it gives "" here and "unknown" there.
const programOf = (p) => {
  const program = (p?.exe ? String(p.exe) : String(p?.command ?? "").replace(/^"([^"]*)".*$|^(\S*).*$/s, "$1$2")).replace(/\\/g, "/");
  return /^(\/|[A-Za-z]:\/)/.test(program) ? program : "";
};
export function surfaceFrom(side, parent, grandparent) {
  const cmd = (p) => String(p?.command ?? "").replace(/\\/g, "/");
  if (side === "claude") {
    const program = programOf(parent);
    if (!/\/claude(\.exe)?$/i.test(program)) return "unknown";
    return /\/(Claude|Claude-Data\/[^/]+)\/claude-code\//i.test(program) ? "app" : "cli";
  }
  if (side === "openai") {
    if (!/\bapp-server\b/.test(cmd(parent))) return "unknown";
    if (/--managed-daemon\b/.test(cmd(parent))) return "cli";
    return /\/(ChatGPT|Codex)\.exe$|\/(ChatGPT|Codex)\.app\/Contents\/MacOS\/(ChatGPT|Codex)$/i.test(programOf(grandparent)) ? "app" : "unknown";
  }
  return "unknown";
}

// The process a Claude hook lives and dies with. On Windows Claude Code runs
// hooks in Git Bash, which goes on after a claude that was killed (measured):
// there it is the claude above the hook's shells, also one that has already
// ended: the shells stop at its pid.
export async function hookOwner(ppid, chainOf = IS_WIN ? processChain : null) {
  let pid = ppid;
  for (const p of (await chainOf?.(ppid, 6)) ?? []) {
    if (/\/claude(\.exe)?$/i.test(programOf(p))) return pid;
    if (!/\/(ba)?sh(\.exe)?$/i.test(programOf(p))) return ppid;
    pid = p.ppid;
  }
  return pid;
}

// Is the Claude Code above this hook a one-off `claude -p`? It waits for its
// background hooks before it answers (measured with 2.1.357), so a listener
// would hold it for as long as it listens. (The variable is 1 in Desktop's and
// terminal sessions, measured on macOS: they listen whatever their prompt says.)
export async function printMode(ppid) {
  if (process.env.CLAUDE_CODE_SESSION_ATTENDED !== "0") return false;
  const claude = await processInfo(Number(process.env.CLAUDE_PID) || (await hookOwner(ppid)));
  return hasPrintFlag(claude?.command ?? "");
}
// (Windows gives the arguments quoted: a prompt that mentions -p isn't the
// flag. ps doesn't, so there such a prompt counts as it)
export const hasPrintFlag = (command) =>
  /\s(-p|--print)(\s|$)/.test(command.replace(/"(-p|--print)"/g, "$1").replace(/"(?:\\[\s\S]|[^"\\])*"/g, '""'));

// This server's surface (see surfaceFrom) and its own start (see
// processInfo), { surface, start }, looked up once: a parent doesn't change
// for as long as its child runs
export async function serverIdentity(side) {
  const fake = process.env.AGENT_REVIEW_BRIDGE_TEST_SURFACE;
  const [self, parent, grandparent] = await processChain(process.pid, fake ? 1 : side === "openai" ? 3 : 2);
  return { surface: fake || surfaceFrom(side, parent, grandparent), start: self?.start ?? null };
}

// tests: AGENT_REVIEW_BRIDGE_FAKE_CHATGPT_RUNNING=1 running, =0 closed, other: unknown
function fakeRunning() {
  const fake = process.env.AGENT_REVIEW_BRIDGE_FAKE_CHATGPT_RUNNING;
  return fake === undefined ? undefined : fake === "1" ? true : fake === "0" ? false : null;
}

// Start ChatGPT Desktop in the background (its own delivery then wakes the
// thread). Throws if the OS can't.
export function openChatgpt() {
  if (fakeOpen("ChatGPT Desktop")) return;
  if (IS_MAC) execFileSync("open", ["-g", "-b", "com.openai.codex"], { stdio: "ignore" });
  else openUrl("codex://");
}

// The Antigravity App's own settings folder, and the bridge's plugin in it
// (null: not installed)
export const antigravityConfigDir = () => process.env.AGENT_REVIEW_BRIDGE_ANTIGRAVITY_DIR || path.join(home, ".gemini", "config");
export function antigravityPlugin() {
  const dir = path.join(antigravityConfigDir(), "plugins", PLUGIN);
  return fs.existsSync(path.join(dir, "plugin.json")) ? dir : null;
}

// Start the Antigravity App in the background; the bridge's plugin there then
// hands over what waits for its chats
export function openAntigravity() {
  if (fakeOpen("the Antigravity App")) return;
  if (IS_MAC) execFileSync("open", ["-g", "-b", "com.google.antigravity"], { stdio: "ignore" });
  else openUrl("antigravity://");
}

// Tests: AGENT_REVIEW_BRIDGE_FAKE_OPEN=1 opens nothing (what it would open is
// a line in <data dir>/fake-opened.log), =fail fails
function fakeOpen(what) {
  const fake = process.env.AGENT_REVIEW_BRIDGE_FAKE_OPEN;
  if (fake === "fail") throw new Error("can't open (test)");
  if (fake === "1") fs.appendFileSync(path.join(dataDir(), "fake-opened.log"), `${what}\n`);
  return fake === "1";
}

// What opens a Claude Code session in Claude Desktop, by Desktop's own id for it
export const claudeSessionUrl = (hostId) => `claude://code/continue?session=${hostId}`;
// Claude Desktop's session ids, as claude://code/continue?session= accepts them
export const HOST_ID = /^local_[A-Za-z0-9-]{1,64}$/;

// Claude Desktop keeps a record of each session of its Code tab in
// claude-code-sessions/<account>/<org>/<host id>.json, naming the Claude Code
// session it runs (cliSessionId; a session that moved into a worktree also
// has enteredWorktree.cliSessionId, the same id in every record measured).
// Undocumented; measured on Windows with Claude Desktop 18.35 (December 2026),
// and the same layout seen in a review on macOS, under Application Support.
function claudeDesktopSessionsDirs() {
  const named = process.env.AGENT_REVIEW_BRIDGE_CLAUDE_SESSIONS_DIR;
  return named ? [named] : claudeDesktopDirs().map((d) => path.join(d, "claude-code-sessions"));
}
export const claudeDesktopSessionsDir = () => claudeDesktopSessionsDirs()[0] ?? null;

// Is hostId Claude Desktop's own id for Claude Code session sessionId? Only
// Desktop's record says so: CLAUDE_CODE_HOST_SESSION_ID is inherited by
// whatever a Desktop session starts (a CLI run from its shell, or Desktop's own
// claude binary run by hand), so it alone proves nothing. A record naming two
// different sessions is ambiguous (which one Desktop opens wasn't measured),
// so it confirms neither.
// "match"; "other": Desktop's record is there and isn't this session's (an
// inherited id, or a record Desktop hasn't finished writing); "none": no
// record (yet: Desktop writes it as the session starts), or none that can be
// read. Neither is for good: a record seen early can match later.
export function desktopHostState(sessionId, hostId) {
  if (!sessionId || !HOST_ID.test(hostId ?? "")) return "none";
  let found = false;
  for (const org of claudeDesktopSessionsDirs().flatMap(subdirs).flatMap(subdirs)) {
    let rec;
    try {
      rec = JSON.parse(fs.readFileSync(path.join(org, `${hostId}.json`), "utf8"));
    } catch {
      continue;
    }
    if (rec?.sessionId !== hostId) continue; // not a record of that id
    const moved = rec.enteredWorktree?.cliSessionId;
    if (!rec.isArchived && rec.cliSessionId === sessionId && (!moved || moved === sessionId)) return "match";
    found = true;
  }
  return found ? "other" : "none";
}
export const desktopHostOf = (sessionId, hostId) => desktopHostState(sessionId, hostId) === "match";

// Hand a URL (codex://…) to the OS protocol handler
export function openUrl(url) {
  if (fakeOpen(url)) return;
  // empty title arg so `start` doesn't take the URL as the window title
  if (IS_WIN) execFileSync("cmd.exe", ["/d", "/c", "start", "", url], { stdio: "ignore" });
  else if (IS_MAC) execFileSync("open", ["-g", url], { stdio: "ignore" }); // -g: don't bring the app to the front
  else execFileSync("xdg-open", [url], { stdio: "ignore" });
}
