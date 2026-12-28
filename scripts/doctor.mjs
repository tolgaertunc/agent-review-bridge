// Check that the bridge is installed and working on this machine, and say
// how to fix what isn't. Read-only: changes no config, never becomes the
// broker owner.
//   node scripts/doctor.mjs          (npm run doctor)
//   node scripts/doctor.mjs --json

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { execFileSync, spawnSync } from "node:child_process";
import { DATA_DIR, OUTBOX_DIR, PROTOCOL, readState, activeLinks, listenerAlive, CLAUDE_WHERE } from "../src/broker.mjs";
import { readRules, MAX_RULES } from "../src/rules.mjs";
import { readConfig, wakeHere, configFile, SETTINGS, valuesOf } from "../src/config.mjs";
import { autoKey } from "../src/auto.mjs";
import { checkDesktop, hasMacOs15Lockf } from "../src/claude-desktop.mjs";
import {
  IS_MAC,
  IS_WIN,
  POWERSHELL,
  rulesFile,
  configDir,
  defaultDataDir,
  bridgePort,
  SERVER_ENV,
  LISTEN_MAX_S,
  APP_HOOKS,
  samePath,
  pidAlive,
  processInfo,
  serverRecords,
  storePrivateCopies,
  claudeConfigDir,
  codexHome,
  findClaudeCli,
  locateCodexCli,
  onPath,
  runnable,
  antigravityConfigDir,
  antigravityPlugin,
  agentapiCommand,
  desktopHostOf,
  stableNode,
} from "../src/platform.mjs";
import { PLUGIN, SIDECAR } from "../src/antigravity.mjs";
import { HEADLESS, commandOf } from "../src/headless.mjs";

const asJson = process.argv.includes("--json");
const root = path.resolve(import.meta.dirname, "..");
const SERVER = path.join(root, "src", "server.mjs");
const HOOK = path.join(root, "src", "hook.mjs");
const PORT = bridgePort();

const results = [];
const add = (area, name, status, detail, fix) => results.push({ area, name, status, detail, ...(fix && { fix }) });
const ok = (area, name, detail) => add(area, name, "ok", detail);
const warn = (area, name, detail, fix) => add(area, name, "warn", detail, fix);
const fail = (area, name, detail, fix) => add(area, name, "fail", detail, fix);
const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const REINSTALL = "Run `node scripts/install.mjs` from this checkout, then restart both apps.";

// ------------------------------------------------------------- environment
{
  const A = "Environment";
  const major = Number(process.versions.node.split(".")[0]);
  major >= 22 ? ok(A, "Node.js", process.versions.node) : fail(A, "Node.js", `${process.versions.node} (22+ needed)`, "Install Node.js 22 or newer.");
  try {
    ok(A, "git", execFileSync("git", ["--version"], { encoding: "utf8" }).trim());
  } catch {
    warn(A, "git", "not found", "Install git; without it review requests carry no diffs.");
  }
}

// ------------------------------------------------------------------- rules
{
  const A = "Rules";
  const r = readRules();
  if (!r) ok(A, "rules file", `none (optional: ${rulesFile()})`);
  else if (r.truncated) warn(A, "rules file", `${r.path}, ${r.size} characters`, `Only the first ${MAX_RULES} reach the agents; shorten it.`);
  else ok(A, "rules file", `${r.path}, ${r.size} characters`);
}

// ---------------------------------------------------------------- settings
{
  const A = "Settings";
  const config = readConfig();
  const file = configFile();
  // what to fix in a file that can't be used (see readConfig's errorKind)
  const FILE_FIX = {
    unreadable: "Make it a file the bridge can read (check its permissions, and that it isn't a folder), or remove it to use the defaults.",
    json: "Fix the file's JSON, or remove it to use the defaults.",
  }[config.errorKind];
  // what each value means (codexSandbox: what the bridge asks for; what a chat
  // really runs with can't be seen here)
  const ASKED = "asked for ChatGPT chats the bridge makes, not checked in them:";
  const MEANS = {
    openClosedApps: { ask: "you are asked before a closed app or session is opened", always: "closed apps and sessions are opened without asking" },
    autoReviews: { "key-moments": "auto mode: the agent asks for reviews when it matters", "every-turn": "auto mode: every turn is reviewed" },
    geminiWebSearch: { on: "Gemini reviewers can search the web", off: "Gemini reviewers the bridge runs can't search the web; its chats in the Antigravity App are told not to" },
    codexWake: {
      auto:
        wakeHere(config.codexWake) === "never"
          ? "ChatGPT Desktop wasn't found where it installs its codex (AGENT_REVIEW_BRIDGE_CODEX_BIN only chooses the codex the bridge runs), so it is never woken; whoever has a Codex chat open runs its messages: acts as never"
          : "messages for Codex wake ChatGPT Desktop",
      never: "ChatGPT Desktop is never woken; whoever has a Codex chat open runs its messages",
    },
    codexSandbox: {
      "read-only": `${ASKED} no writing files, unless a request is approved`,
      "workspace-write": `${ASKED} writing in their folder and temporary folders, no network`,
      "danger-full-access": `${ASKED} no sandbox, so writing anywhere and the network`,
    },
    codexApprovals: { user: "you approve those chats' requests", auto: "ChatGPT's own reviewer approves those chats' requests for you" },
    antigravityApprovals: {
      user: "Gemini chats the bridge makes in the Antigravity App ask you before a command leaves the App's sandbox (without one, before every command)",
      auto: "Gemini chats the bridge makes in the Antigravity App leave its sandbox without asking for what the App finds safe",
      turbo: "Gemini chats the bridge makes in the Antigravity App run commands with no sandbox and hardly ever ask",
    },
    readChatsInReviewers: { allow: "chats that review for another chat can read your chats", "not set": "chats that review for another chat can't read your chats" },
    claudeDesktopAutomation: {
      off: "Claude Desktop UI automation is off (use reviewer='join', or set to 'on' to create/wake Desktop chats automatically)",
      on: "Claude Desktop UI automation is enabled (creating chats, connection checks, and background listener recovery)",
    },
  };
  // (a running bridge keeps what it last read from a file that broke since,
  // which this check, a new process, can't see: no setting is listed then)
  if (FILE_FIX) fail(A, "config.json", config.error, FILE_FIX);
  else {
    ok(A, "config.json", fs.existsSync(file) ? file : `none, so the defaults are used (optional: ${file})`);
    for (const name of Object.keys(SETTINGS)) {
      const set = `Set "${name}" to ${valuesOf(name)}${SETTINGS[name].standard === undefined ? ", or remove it" : ""}.`;
      // (codexWake unusable: said as that, before anything reads its value)
      if (name === "codexWake" && config.error) {
        fail(A, name, config.error, set);
        continue;
      }
      const value = config[name] ?? "not set";
      const now = `${value} (${MEANS[name][value]})`;
      if (config.invalid && name in config.invalid) warn(A, name, `${JSON.stringify(config.invalid[name])} isn't one of its values, so this is used: ${now}`, set);
      else ok(A, name, now);
    }
  }
}

// ------------------------------------------------------------------ broker
function ping() {
  let token;
  try {
    token = fs.readFileSync(path.join(DATA_DIR, "token"), "utf8").trim();
  } catch {
    return Promise.resolve({ error: "no token yet" });
  }
  return new Promise((resolve) => {
    const req = http.request(
      { host: "127.0.0.1", port: PORT, path: "/rpc", method: "POST", timeout: 2000, headers: { "x-bridge-token": token, "content-type": "application/json" } },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            resolve({ error: `HTTP ${res.statusCode}` });
          }
        });
      },
    );
    req.on("error", (e) => resolve({ error: e.code || e.message }));
    req.on("timeout", () => req.destroy(new Error("timeout")));
    // protocol 0: a probe must never make the owner step down
    req.end(JSON.stringify({ op: "ping", args: {}, protocol: 0 }));
  });
}

{
  const A = "Broker";
  try {
    const probe = path.join(DATA_DIR, `.doctor-${process.pid}`);
    fs.writeFileSync(probe, "");
    fs.rmSync(probe);
    ok(A, "data folder", DATA_DIR);
  } catch (e) {
    fail(A, "data folder", `${DATA_DIR}: ${e.message}`, "Make the folder writable, or set AGENT_REVIEW_BRIDGE_DIR.");
  }
  const r = await ping();
  if (r.ok && r.result.protocol === PROTOCOL) ok(A, "owner", `pid ${r.result.pid}, protocol ${r.result.protocol}`);
  else if (r.ok)
    warn(A, "owner", `pid ${r.result.pid} runs protocol ${r.result.protocol ?? "unknown"}, this checkout ${PROTOCOL}`, "Restart both apps so their servers load the current code.");
  else if (r.error === "ECONNREFUSED")
    warn(A, "owner", "none running", "Normal while neither app is open; otherwise open a chat in Claude Code or ChatGPT (their servers keep one alive).");
  else fail(A, "owner", r.error ?? r.error, "Another program may be using the port; set AGENT_REVIEW_BRIDGE_PORT for both apps.");
  let stale = [];
  try {
    stale = fs.readdirSync(OUTBOX_DIR).filter((f) => f.endsWith(".json") && Date.now() - fs.statSync(path.join(OUTBOX_DIR, f)).mtimeMs > 10_000);
  } catch {
    // no outbox yet
  }
  stale.length
    ? warn(A, "hook requests", `${stale.length} waiting longer than 10 s`, "No broker owner is processing them: open a chat in either app.")
    : ok(A, "hook requests", "none waiting");
}

// --------------------------------------------------------- hook commands
// Commands must point at this checkout's hook and an existing node
function commandTargets(cmd) {
  const quoted = [...cmd.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const first = cmd.startsWith('"') || cmd.startsWith('& "') ? quoted[0] : cmd.split(/\s+/)[0];
  return { node: first, hook: quoted.find((q) => q.endsWith("hook.mjs")) };
}

function checkCommand(A, label, cmd) {
  const { node, hook } = commandTargets(cmd);
  if (!hook || path.resolve(hook) !== HOOK) return fail(A, label, `points to ${hook ?? "?"}`, REINSTALL);
  if (node && node !== "node" && !fs.existsSync(node)) return fail(A, label, `node not found at ${node}`, REINSTALL);
  return true;
}

// Runs a hook command line with an empty hook input (no session: exits at once)
function runs(cmd, shell) {
  const r = IS_WIN && shell === "powershell"
    ? spawnSync(POWERSHELL, ["-NoProfile", "-Command", `'{}' | ${cmd}; exit $LASTEXITCODE`], { encoding: "utf8", timeout: 15_000 })
    : spawnSync(cmd, { shell: true, input: "{}", encoding: "utf8", timeout: 15_000 });
  return r.status === 0;
}

// ------------------------------------------------------------- Claude Code
{
  const A = "Claude Code";
  if (IS_MAC || IS_WIN) {
    if (readConfig().claudeDesktopAutomation !== "on") {
      ok(A, "Desktop automation", 'off in config.json (set "claudeDesktopAutomation": "on" to enable)');
    } else if (IS_MAC && !hasMacOs15Lockf()) {
      warn(
        A,
        "Desktop automation",
        "macOS 15 or newer is required (lockf fd support)",
        "Upgrade to macOS 15+, or set claudeDesktopAutomation to 'off' and use reviewer='join'.",
      );
    } else if (!process.env.AGENT_REVIEW_BRIDGE_FAKE_OPEN) {
      try {
        ok(
          A,
          "Desktop automation",
          (IS_WIN ? "" : "Swift and Accessibility available for this process (the host app running the bridge, e.g. ChatGPT Desktop, must also have Accessibility in macOS System Settings), ") + "Claude " + await checkDesktop({ compile: false }),
        );
      } catch (e) {
        warn(
          A,
          "Desktop automation",
          e.message,
          (IS_WIN ? "Unlock the computer, and check that Windows PowerShell may run the bridge's script" : "Check Swift and macOS Accessibility for the host app running the bridge (e.g. ChatGPT Desktop)") + ", or set claudeDesktopAutomation to 'off' and use reviewer='join'.",
        );
      }
    }
  }
  const cli = findClaudeCli();
  if (!cli) warn(A, "CLI", "not found; registration can't be checked", "Install Claude Code or set AGENT_REVIEW_BRIDGE_CLAUDE_BIN.");
  else {
    let out = "";
    try {
      out = execFileSync(...commandOf(cli, ["mcp", "get", "agent-review-bridge"]), { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      out = String(e.stdout ?? "") + String(e.stderr ?? "");
    }
    if (!/Scope: User/i.test(out)) fail(A, "MCP server", "not registered in user scope", REINSTALL);
    else if (!out.includes(SERVER)) fail(A, "MCP server", "registered, but for another checkout", REINSTALL);
    else if (/^\s*Status:.*Not checked \(folder not trusted/im.test(out))
      warn(A, "MCP server", "registered, but Claude skipped the connection check because this folder is not trusted", "Run doctor from a folder you trust in Claude Code.");
    else if (!/Connected/i.test(out)) fail(A, "MCP server", "registered, but doesn't start", "Run `node src/server.mjs --side claude` to see the error.");
    else ok(A, "MCP server", "user scope, connected");
  }
  const file = path.join(claudeConfigDir(), "settings.json");
  let settings = {};
  try {
    settings = readJson(file);
  } catch {
    // missing settings: reported below
  }
  settings.permissions?.allow?.includes("mcp__agent-review-bridge")
    ? ok(A, "tool permission", "mcp__agent-review-bridge allowed")
    : warn(A, "tool permission", "bridge tools will ask for approval", "A woken session can't wait for a click. " + REINSTALL);
  for (const { event, kind, wakes, matcher } of APP_HOOKS.claude) {
    const label = `${event} hook (${kind})`;
    const ours = (x) => x.command?.includes("hook.mjs") && x.command.includes(`--event ${kind}`);
    const group = (settings.hooks?.[event] ?? []).find((g) => (g.hooks ?? []).some(ours));
    const h = group?.hooks.find(ours);
    if (!h) {
      fail(A, label, "missing", REINSTALL);
      continue;
    }
    if (matcher && group.matcher !== matcher) {
      fail(A, label, `matcher is ${JSON.stringify(group.matcher ?? "")}, not "${matcher}"`, REINSTALL);
      continue;
    }
    if (wakes && !(h.timeout > 43200 && h.timeout <= LISTEN_MAX_S)) warn(A, label + " timeout", "Listener timeout is outdated or invalid.", REINSTALL);
    if (wakes && !h.asyncRewake) {
      fail(A, label, "not asyncRewake, so it can't wake the session", REINSTALL);
      continue;
    }
    if (checkCommand(A, label, h.command) !== true) continue;
    runs(h.command) ? ok(A, label, wakes ? "asyncRewake, runs" : "runs") : fail(A, label, "command fails", REINSTALL);
  }
}

// --------------------------------------------------------- ChatGPT Desktop
{
  const A = "ChatGPT Desktop";
  const codex = locateCodexCli();
  // (a codex AGENT_REVIEW_BRIDGE_CODEX_BIN names that is gone, likely an app
  // update's old folder: nothing below can run it)
  const gone = codex?.source === "override" && !fs.existsSync(codex.path);
  const cli = gone ? null : (codex?.path ?? null);
  // a codex file the bridge can start itself (not a shell shim). Which codex
  // it runs is all this chooses: ChatGPT Desktop counts as found only by its
  // own codex where the app installs it (see the Codex wake line)
  const CODEX_FILE = `set AGENT_REVIEW_BRIDGE_CODEX_BIN to the path of a codex${IS_WIN ? ".exe" : " executable"} or of the @openai/codex package's bin/codex.js`;
  // (one on PATH the bridge can't start: another package manager's shim, or
  // npm's without its package)
  const shim = !codex && onPath("codex");
  if (gone) fail(A, "bundled codex", `${codex.path} (set by AGENT_REVIEW_BRIDGE_CODEX_BIN) isn't there; an app update removes its old folder`, "Unset AGENT_REVIEW_BRIDGE_CODEX_BIN (ChatGPT Desktop's own codex is found without it), or point it to a codex that exists.");
  else if (shim) fail(A, "bundled codex", `not found, and the codex on PATH (${shim}) is a shim the bridge can't start`, `Only npm's shims are followed to their script: ${CODEX_FILE} (installed with pnpm: under the folder \`pnpm root -g\` prints).`);
  else if (!codex) fail(A, "bundled codex", "not found", `Install ChatGPT Desktop or the Codex CLI, or ${CODEX_FILE}.`);
  else if (codex.source === "app") ok(A, "bundled codex", cli);
  else if (codex.source === "override") ok(A, "bundled codex", `${cli} (set by AGENT_REVIEW_BRIDGE_CODEX_BIN)`);
  // (from PATH only where the app's own codex isn't found: the Codex CLI
  // alone, so no hint to use the app's)
  else ok(A, "bundled codex", `not found, using ${cli} from PATH (the Codex CLI's)`);
  const cfgFile = path.join(codexHome(), "config.toml");
  const toml = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, "utf8") : "";
  const block = toml.match(/# >>> agent-review-bridge[\s\S]*?# <<< agent-review-bridge/)?.[0];
  if (!block) fail(A, "MCP server", `not in ${cfgFile}`, REINSTALL);
  else if (!block.includes(SERVER)) fail(A, "MCP server", "registered for another checkout", REINSTALL);
  else {
    const command = block.match(/command = '([^']+)'/)?.[1];
    if (!command || !fs.existsSync(command)) fail(A, "MCP server", `node not found at ${command}`, REINSTALL);
    else if (stableNode(command) !== command) warn(A, "MCP server", `registered with ${command}, a version of Node that a brew upgrade can delete; the bridge's hooks may be too`, REINSTALL);
    else ok(A, "MCP server", "registered");
    /default_tools_approval_mode = "approve"/.test(block)
      ? ok(A, "tool approval", "approve")
      : warn(A, "tool approval", "bridge tools will ask for approval", "A woken thread can't wait for a click. " + REINSTALL);
  }
  // the server's entry as codex reads it
  let entry = null;
  if (cli && block) {
    try {
      const [cmd, args] = commandOf(cli, ["mcp", "get", "agent_review_bridge", "--json"]);
      const out = execFileSync(cmd, args, { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
      ok(A, "config", "codex accepts config.toml");
      try {
        entry = JSON.parse(out);
      } catch {
        // a codex that doesn't answer in JSON: what it passes isn't checked
      }
    } catch (e) {
      fail(A, "config", String(e.stderr || e.message).trim().split("\n").slice(-2).join(" "), "Fix the error in config.toml (a backup sits next to it).");
    }
  }

  // Where ChatGPT Desktop gets the bridge's variables from, for its servers
  // and its hooks alike
  const APP_ENV = "`launchctl setenv` on macOS, as an app opened from the Dock gets no shell variables; your user environment variables on Windows";
  // The bridge's variables config.toml has ChatGPT Desktop forward to the
  // server it starts (with nothing of its own user's environment otherwise):
  // by name (env_vars, which install.mjs writes). What a running server got
  // is checked below, from its record. One set in the server's env table
  // reaches that server only: Codex runs the bridge's hooks with its own
  // environment, so they would use another data folder, say.
  if (entry) {
    const t = entry.transport ?? {};
    const byName = (t.env_vars ?? []).map((v) => (typeof v === "string" ? v : v?.name));
    const inTable = SERVER_ENV.filter((k) => Object.hasOwn(t.env ?? {}, k));
    const passed = new Set([...byName, ...inTable]);
    const missing = SERVER_ENV.filter((k) => !passed.has(k));
    const setHere = missing.filter((k) => process.env[k] !== undefined);
    const V = "variables configured";
    if (inTable.length)
      fail(
        A,
        V,
        `${inTable.join(", ")} set only for the bridge's server in config.toml: ChatGPT Desktop doesn't pass that table to the bridge's hooks`,
        `Set ${inTable.length > 1 ? "them" : "it"} in ChatGPT Desktop's environment instead (${APP_ENV}), remove the table from config.toml, then restart ChatGPT Desktop.`,
      );
    else if (setHere.length)
      fail(
        A,
        V,
        `${setHere.join(", ")} set here, but config.toml doesn't forward ${setHere.length > 1 ? "them" : "it"} to the bridge`,
        "Run `node scripts/install.mjs` from this checkout (Codex then passes the bridge's variables by name), then restart ChatGPT Desktop.",
      );
    else if (missing.length) warn(A, V, `none of them set here, but the install is out of date: config.toml wouldn't forward ${missing.join(", ")}`, REINSTALL);
    else ok(A, V, `all ${SERVER_ENV.length} forwarded by config.toml`);
  }

  // What the running ChatGPT Desktop server resolved, from its own record
  // (see writeServerRecord): the broker can't tell, since it refuses a server
  // with another data folder. Looked for in this data folder, in the one a
  // server started without the user's variables uses, in the one the
  // server's env table names (absolute only), and in the Store app's private
  // copies of them: a record found there says the usual path (as the server
  // sees it), so where it was found decides; and a copy that is one of those
  // folders itself (the variable names it) is no other folder.
  // A record counts while its process runs and is the one that wrote it (the
  // same start: a pid can be reused). Check every Desktop process, using
  // its newest record when copies exist. Ignore CLI processes. One whose
  // process or app isn't known (still being looked up, or a server before
  // this version) is only said, never taken for ChatGPT Desktop's.
  if (block) {
    const here = { dataDir: path.resolve(DATA_DIR), configDir: path.resolve(configDir()), port: PORT };
    const named = entry?.transport?.env?.AGENT_REVIEW_BRIDGE_DIR;
    const dirs = [DATA_DIR, defaultDataDir(), ...(typeof named === "string" && path.isAbsolute(named) ? [named] : [])].filter((d, i, all) => all.findIndex((e) => samePath(path.resolve(e), path.resolve(d))) === i);
    const copies = dirs.flatMap(storePrivateCopies).filter((c) => !dirs.some((d) => samePath(path.resolve(d), c)));
    const records = [...dirs.map((dir) => ({ dir })), ...copies.map((dir) => ({ dir, copy: true }))]
      .flatMap(({ dir, copy }) => serverRecords(dir, "openai").map((r) => ({ ...r, copy: copy && dir })))
      .filter((r) => pidAlive(r.pid));
    // each one's process now: the one that wrote it (true), another one with
    // its pid (false), or not known (null)
    const starts = await Promise.all(records.map((r) => (r.processStart ? processInfo(r.pid).then((p) => p?.start ?? null) : null)));
    records.forEach((r, i) => (r.same = starts[i] ? starts[i] === r.processStart : null));
    const live = records.filter((r) => r.same !== false).sort((a, b) => b.startedAt - a.startedAt);
    const verified = new Map();
    for (const r of live) if (r.same && !verified.has(r.pid)) verified.set(r.pid, r);
    const apps = [...verified.values()].filter((r) => r.surface === "app");
    const unsure = live.filter((r) => !r.same || !["app", "cli"].includes(r.surface));
    const unsureDetail = `${unsure.length > 1 ? "servers were" : "a server was"} found (pid ${unsure.map((r) => r.pid).join(", ")}), but whether ChatGPT Desktop started ${unsure.length > 1 ? "them" : "it"} isn't known`;
    const UNSURE_FIX = "A server that just started is still being looked up: check again in a few seconds. If this stays, restart ChatGPT Desktop.";
    const FIELDS = { dataDir: "data folder", configDir: "settings folder", port: "port" };
    const problems = [];
    const fixes = new Set();
    for (const app of apps) {
      if (app.copy) {
        problems.push(`pid ${app.pid} keeps the bridge's data in ${app.copy}: ChatGPT Desktop (a Windows Store app) keeps it in its private copy of AppData, separate from the bridge's data folder ${here.dataDir}, so the apps don't share state`);
        fixes.add("Quit ChatGPT Desktop, move that private folder aside, run `node scripts/install.mjs` (it creates the real data folder), then open ChatGPT Desktop again.");
        continue;
      }
      const differ = Object.keys(FIELDS).filter((k) => (k === "port" ? app.port !== here.port : !samePath(app[k], here[k])));
      const lacking = SERVER_ENV.filter((k) => process.env[k] !== undefined && !app.envNames.includes(k));
      const issues = [];
      if (differ.length) issues.push(`uses ${differ.map((k) => `${FIELDS[k]} ${app[k]}, here ${here[k]}`).join("; ")}`);
      if (lacking.length) issues.push(`didn't get ${lacking.join(", ")} (set here)`);
      if (!issues.length) continue;
      problems.push(`pid ${app.pid} ${issues.join("; ")}`);
      fixes.add(`Restart ChatGPT Desktop after changing the bridge's variables. If it still differs, they aren't in its environment: run \`node scripts/install.mjs\` (Codex then passes them by name), and set them where ChatGPT Desktop gets them (${APP_ENV}); then restart it.`);
    }
    if (problems.length) fail(A, "running server", problems.join("; "), [...fixes].join(" "));
    else if (apps.length) ok(A, "running server", `pid ${apps.map((r) => r.pid).join(", ")}: same data folder, settings folder, port and expected variable names`);
    else if (!unsure.length) warn(A, "running server", "no running ChatGPT Desktop bridge server could be checked (none running, or started before this version)", "Open or restart ChatGPT Desktop, then check again.");
    if (unsure.length) warn(A, apps.length ? "other servers" : "running server", unsureDetail, UNSURE_FIX);
  }

  // hooks: as Codex sees them, including trust (a changed or new hook is
  // skipped until trusted, silently)
  const hooksFile = path.join(codexHome(), "hooks.json");
  const listed = [];
  let api = null;
  // (not before install: Codex refuses the -c override AppServer passes for a
  // server config.toml doesn't have; the MCP server line above says so)
  if (cli && block) {
    const { AppServer } = await import("../src/codex.mjs");
    let s;
    try {
      s = await Promise.race([AppServer.open(), new Promise((_, rej) => setTimeout(() => rej(new Error("app-server didn't start in 20 s")), 20_000))]);
      for (const e of (await s.rpc("hooks/list", { cwds: [root] })).data) listed.push(...e.hooks);
      try {
        await s.rpc("thread/queue/list", { threadId: "00000000-0000-0000-0000-000000000000" });
        api = true;
      } catch (e) {
        api = !/method not found|unknown method|unknown variant/i.test(e.message);
      }
    } catch (e) {
      fail(A, "app-server", e.message, "Update ChatGPT Desktop; the bridge needs its bundled app-server.");
    } finally {
      s?.close();
    }
  }
  if (api !== null)
    api
      ? ok(A, "thread queue API", "available (experimental)")
      : fail(A, "thread queue API", "missing in this app version", "This version of ChatGPT Desktop can't be driven; wakes won't work.");
  for (const { event: name, kind } of APP_HOOKS.openai) {
    const event = name[0].toLowerCase() + name.slice(1); // as Codex names it: sessionStart
    const label = `${event} hook`;
    const h = listed.find((x) => x.eventName === event && x.command?.includes("hook.mjs") && x.command.includes(`--event ${kind}`));
    if (!h) {
      const inFile = fs.existsSync(hooksFile) && fs.readFileSync(hooksFile, "utf8").includes(`--event ${kind}`);
      // (api is set only once Codex listed its hooks)
      api !== null ? fail(A, label, inFile ? "in hooks.json but not loaded by Codex" : "missing", REINSTALL) : warn(A, label, "can't check without codex's app-server", "");
      continue;
    }
    if (checkCommand(A, label, h.command) !== true) continue;
    if (!h.enabled) {
      fail(A, label, "disabled in Codex", "Enable it in ChatGPT's hook settings.");
      continue;
    }
    if (h.trustStatus !== "trusted" && h.trustStatus !== "managed") {
      fail(A, label, `${h.trustStatus}: Codex skips it`, "Open ChatGPT Desktop normally (with a window), review and trust the agent-review-bridge hooks in its hook settings, then restart it.");
      continue;
    }
    const shells = IS_WIN ? ["cmd", "powershell"].filter((sh) => runs(h.command, sh)) : runs(h.command) ? ["sh"] : [];
    shells.length
      ? ok(A, label, `trusted, runs (${shells.join(", ")})`)
      : fail(A, label, "trusted, but the command fails", REINSTALL);
  }
}

// ------------------------------------- reviewers the bridge runs itself
// (an area of their own: Claude Code's and ChatGPT Desktop's are the apps)
for (const h of Object.values(HEADLESS)) {
  const area = `${h.name} reviews`;
  const bin = h.find();
  if (!bin) ok(area, "CLI", "not found (optional: only needed for its reviews)");
  else {
    const [cmd, args] = commandOf(bin, ["--version"]);
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 15_000, windowsHide: true });
    r.status === 0 ? ok(area, "CLI", `${r.stdout.trim().split("\n")[0]} (${bin})`) : warn(area, "CLI", `${bin} doesn't run`, "Run it once in a terminal to see why.");
    // what it needs to run read-only (its flags; Codex's Windows sandbox)
    const lack = r.status === 0 && h.check?.(bin);
    if (r.status === 0) lack ? warn(area, "read-only run", lack, "Its reviews are refused until this is fixed.") : ok(area, "read-only run", "possible");
  }
}

// --------------------------------------------------------- Antigravity App
{
  const A = "Antigravity App";
  const plugin = antigravityPlugin();
  const again = "Run `node scripts/install.mjs --antigravity` from this checkout.";
  if (!plugin) ok(A, "plugin", "not set up (optional: `node scripts/install.mjs --antigravity`, to have Gemini chats there review)");
  else {
    const files = ["mcp_config.json", "hooks.json", path.join("sidecars", path.basename(SIDECAR), "sidecar.json")];
    const here = files.every((f) => {
      try {
        return fs.readFileSync(path.join(plugin, f), "utf8").includes(JSON.stringify(path.join(root, "src")).slice(1, -1));
      } catch {
        return false;
      }
    });
    here ? ok(A, "plugin", plugin) : fail(A, "plugin", `${plugin} is incomplete, or belongs to another checkout`, again);
    let cfg = {};
    try {
      cfg = readJson(path.join(antigravityConfigDir(), "config.json"));
    } catch {
      // nothing is on
    }
    const on = cfg.plugins?.[PLUGIN]?.enabled && cfg.sidecars?.[SIDECAR]?.enabled;
    on ? ok(A, "turned on", "plugin and sidecar") : fail(A, "turned on", "the plugin or its sidecar is off in the App's settings", `Turn it on there, or: ${again}`);
    if (IS_WIN) {
      const [agentapi] = agentapiCommand([]);
      runnable(agentapi) ? ok(A, "agentapi", agentapi) : warn(A, "agentapi", `${agentapi} isn't there, so no message can reach a chat`, "Install the Antigravity App, or set AGENT_REVIEW_BRIDGE_AGENTAPI_BIN to its agentapi.");
    }
    const beat = on ? listenerAlive({ app: "antigravity" }) : null;
    if (beat && (beat.protocol ?? 0) < PROTOCOL) warn(A, "sidecar", "runs an older version of the bridge", "Quit the Antigravity App and open it again.");
    else if (on) beat ? ok(A, "sidecar", "running") : warn(A, "sidecar", "not running", "Normal while the Antigravity App is closed; otherwise turn the plugin off and on in the App's settings.");
  }
}

// ------------------------------------------------------------------ links
{
  const A = "Links";
  const state = readState();
  const links = activeLinks(state);
  if (!links.length) ok(A, "active links", "none");
  for (const l of links) {
    // each side with where it was last seen calling from (app or CLI): an
    // observation, not who has it open now
    const side = (e) => {
      const seen = state?.endpoints?.[autoKey(e)]?.seen;
      return `${e.app} ${e.id.slice(0, 8)}…${seen ? ` (last seen: ${seen.surface})` : ""}`;
    };
    const ends = `${side(l.primary)} → ${l.advisor ? side(l.advisor) : "(waiting for join)"}`;
    const problems = [];
    if (l.health && !l.health.ok) problems.push(`last delivery failed: ${l.health.error}`);
    for (const [role, label] of [["primary", "requester"], ["advisor", "reviewer"]])
      if (l[role]?.app === "claude" && !listenerAlive(l[role])) problems.push(`Claude ${label} not listening${desktopHostOf(l[role].id, state?.hosts?.[l[role].id]) ? "" : ", and the bridge can't open it (no Claude Desktop id confirmed by Desktop's own record)"}`);
    if (l.advisor?.app === "antigravity" && !listenerAlive(l.advisor)) problems.push("the Antigravity App isn't open");
    problems.length
      ? warn(A, `${l.id} (${l.mode})`, `${ends}; ${problems.join("; ")}`, `Open the Claude Code session in ${CLAUDE_WHERE} (it re-arms on its next turn or start); check ChatGPT Desktop is installed and signed in; open the Antigravity App for a reviewer there.`)
      : ok(A, `${l.id} (${l.mode})`, ends);
  }
  const pending = (state?.notes ?? []).filter((n) => !n.deliveredAt).length;
  if (pending) ok(A, "pending notes", `${pending} waiting for the next prompt`);
}

// ------------------------------------------------------------------ report
const fails = results.filter((r) => r.status === "fail").length;
const warns = results.filter((r) => r.status === "warn").length;
if (asJson) console.log(JSON.stringify({ ok: !fails, fails, warns, results }, null, 2));
else {
  const mark = { ok: "✓", warn: "!", fail: "✗" };
  let area;
  for (const r of results) {
    if (r.area !== area) console.log(`\n${(area = r.area)}`);
    console.log(`  ${mark[r.status]} ${r.name}: ${r.detail}`);
    if (r.fix && r.status !== "ok") console.log(`      → ${r.fix}`);
  }
  console.log(`\n${fails ? `${fails} problem(s)` : "No problems"}${warns ? `, ${warns} warning(s)` : ""}.`);
}
process.exit(fails ? 1 : 0);
