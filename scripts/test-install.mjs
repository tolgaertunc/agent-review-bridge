// Install / reinstall / uninstall against throwaway config dirs. The env is
// built here and passed explicitly, so a failed setup step can never fall
// through to the real ~/.claude and ~/.codex.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { shellArg } from "../src/git.mjs";
import { DEFAULTS } from "../src/config.mjs";
import { SERVER_ENV, locateCodexCli, commandOf, stableNode } from "../src/platform.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-install-"));
const claudeDir = path.join(root, "claude");
const codexDir = path.join(root, "codex");
for (const d of [claudeDir, codexDir]) fs.mkdirSync(d);
const realHome = os.homedir();
assert.ok(!claudeDir.startsWith(path.join(realHome, ".claude")) && !codexDir.startsWith(path.join(realHome, ".codex")));

const otherClaudeHook = { type: "command", command: "echo other" };
const otherCodexHook = { type: "command", command: "echo keep" };
const legacyCodexHook = { type: "command", command: "node C:\\x\\codex-stop-hook.mjs", timeout: 330 };
const otherNotification = { matcher: "idle_prompt", hooks: [{ type: "command", command: "echo idle" }] };
// the bridge's hooks from a checkout that was somewhere else (moved, or a second one)
const movedClaudeHook = { type: "command", command: '"/usr/bin/node" "/old/place/agent-review-bridge/src/hook.mjs" --app claude --event stop', timeout: 10 };
const movedCodexHook = { type: "command", command: '"/usr/bin/node" "/old/place/agent-review-bridge/src/hook.mjs" --app openai --event prompt', timeout: 10 };
fs.writeFileSync(path.join(claudeDir, "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] }, hooks: { Stop: [{ hooks: [otherClaudeHook, movedClaudeHook] }], Notification: [otherNotification] } }));
fs.writeFileSync(path.join(codexDir, "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [legacyCodexHook] }], UserPromptSubmit: [{ hooks: [movedCodexHook] }], PreToolUse: [{ matcher: "Bash", hooks: [otherCodexHook] }] } }));
fs.writeFileSync(path.join(codexDir, "config.toml"), 'model = "x"\n');

// the Antigravity App's settings, as the App leaves them, with what isn't ours
const appDir = path.join(root, "antigravity");
const appConfig = { plugins: { other: { enabled: true } }, sidecars: { "other/x": { projectId: "p-other", schemaVersion: 1 } }, userSettings: { themeMode: "DARK" } };
fs.mkdirSync(path.join(appDir, "projects"), { recursive: true });
fs.writeFileSync(path.join(appDir, "config.json"), JSON.stringify(appConfig));
fs.writeFileSync(path.join(appDir, "projects", "mine.json"), JSON.stringify({ id: "mine", name: "agent-review-bridge/wake", note: { sidecarId: "agent-review-bridge/wake" } })); // looks like ours, isn't
const configDir = path.join(root, "config", "agent-review-bridge");
// the bridge's data folder: not there yet, so the install has to make it
const bridgeData = path.join(root, "bridge-data", "agent-review-bridge");
const env = { ...process.env, CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir, AGENT_REVIEW_BRIDGE_ANTIGRAVITY_DIR: appDir, AGENT_REVIEW_BRIDGE_CONFIG_DIR: configDir, AGENT_REVIEW_BRIDGE_DIR: bridgeData };
const install = (...a) => execFileSync(process.execPath, [path.resolve(import.meta.dirname, "install.mjs"), ...a], { env, encoding: "utf8", stdio: "pipe" });
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const ours = (h) => h.command.includes("hook.mjs");
const flat = (cfg) => Object.fromEntries(Object.entries(cfg.hooks ?? {}).map(([e, gs]) => [e, gs.flatMap((g) => g.hooks)]));

assert.ok(!fs.existsSync(bridgeData));
install();
// made outside ChatGPT Desktop, which on Windows could keep a folder it makes first to itself
assert.ok(fs.statSync(bridgeData).isDirectory(), "the install makes the bridge's data folder");
install(); // idempotent
let claude = flat(read(path.join(claudeDir, "settings.json")));
let codex = flat(read(path.join(codexDir, "hooks.json")));
assert.deepEqual(read(path.join(claudeDir, "settings.json")).permissions.allow, ["Bash(ls:*)", "mcp__agent-review-bridge"]);
assert.equal(claude.Stop.filter(ours).length, 2);
assert.ok(claude.Stop.some((h) => h.command === "echo other"));
assert.ok(claude.Stop.find((h) => h.command.includes("--event listen")).asyncRewake);
for (const event of ["SessionStart", "Stop"]) {
  const listener = claude[event].find((h) => h.command.includes("--event listen"));
  assert.ok(listener.timeout > 43200 && listener.timeout * 1000 <= 2 ** 31 - 1);
}
assert.equal(claude.SessionStart.filter(ours).length, 2, "the listener and the auto mode rules");
assert.ok(claude.SessionStart.some((h) => h.command.includes("--event start") && !h.asyncRewake));
assert.ok(claude.CwdChanged.some((h) => h.command.includes("--event cwd")));
assert.ok(read(path.join(claudeDir, "settings.json")).hooks.PostToolUse.some((g) =>
  g.matcher === "EnterWorktree|ExitWorktree" && g.hooks.some((h) => h.command.includes("--event cwd"))));
assert.ok(claude.StopFailure.filter(ours).length === 1 && claude.StopFailure[0].command.includes("--event stopfail"));
assert.equal(claude.UserPromptSubmit.filter(ours).length, 1);
// the approval notice: Notification, only for permission prompts
const groups = read(path.join(claudeDir, "settings.json")).hooks;
const ourGroup = (event) => groups[event].filter((g) => g.hooks.some(ours));
assert.deepEqual(ourGroup("Notification").map((g) => g.matcher), ["permission_prompt"]);
assert.ok(ourGroup("Notification")[0].hooks[0].command.includes("--event permission"));
assert.deepEqual(groups.Notification.find((g) => g.matcher === "idle_prompt"), otherNotification, "a foreign Notification hook stays");
assert.equal(codex.Stop.length, 1, "legacy blocking hook replaced");
assert.ok(codex.Stop[0].command.includes("--event stop"));
assert.ok(!codex.Stop[0].asyncRewake && codex.Stop[0].timeout === 10);
assert.equal(codex.UserPromptSubmit.length, 1);
assert.ok(![...Object.values(claude), ...Object.values(codex)].flat().some((h) => h.command.includes("/old/place/")), "hooks from a checkout that was elsewhere are replaced, not kept beside the new ones");
assert.ok(codex.SessionStart.length === 1 && codex.SessionStart[0].command.includes("--app openai --event start"), "ChatGPT gets auto mode's rules again too");
if (process.platform === "win32") {
  // PowerShell can't start a command line with a quoted path
  const w = codex.Stop[0].commandWindows;
  assert.ok(w && !w.startsWith('"'), `commandWindows must not start with a quote: ${w}`);
  execFileSync("powershell.exe", ["-NoProfile", "-Command", `'{}' | ${w}; exit $LASTEXITCODE`], { env: { ...env, AGENT_REVIEW_BRIDGE_DIR: root } });
}
assert.equal(codex.PreToolUse[0].command, "echo keep");
const toml = fs.readFileSync(path.join(codexDir, "config.toml"), "utf8");
assert.equal(toml.match(/>>> agent-review-bridge/g).length, 1);
assert.match(toml, /default_tools_approval_mode = "approve"/);
const envVars = [...toml.matchAll(/^env_vars = (.*)$/gm)];
assert.equal(envVars.length, 1, "one env_vars, after a reinstall too");
assert.deepEqual(JSON.parse(envVars[0][1]), SERVER_ENV, "every variable the bridge reads, set here or not");
console.log("install ×2: one copy of each hook, other hooks kept, legacy Codex hook replaced, approvals and passed variables set");

// docs/configuration.md's tables of variables are the names ChatGPT Desktop
// passes the bridge: the two lists can't drift apart
{
  const doc = fs.readFileSync(new URL("../docs/configuration.md", import.meta.url), "utf8");
  const section = doc.split(/^## Environment variables$/m)[1]?.split(/^## /m)[0] ?? "";
  const documented = [...section.matchAll(/^\| `([A-Z0-9_]+)`/gm)].map((m) => m[1]);
  assert.deepEqual([...documented].sort(), [...SERVER_ENV].sort(), "docs/configuration.md's variables and SERVER_ENV must name the same ones");
  console.log("docs/configuration.md documents exactly the variables ChatGPT Desktop passes");
}

// the bridge's own settings: made with the defaults where there are none,
// and from then on the user's, even when they can't be read
const settings = path.join(configDir, "config.json");
assert.deepEqual(read(settings), DEFAULTS);
const edited = '{ "autoReviews": "every-turn", "mine": 1 }';
fs.writeFileSync(settings, edited);
install();
assert.equal(fs.readFileSync(settings, "utf8"), edited, "the user's settings aren't touched");
fs.writeFileSync(settings, "{ not json");
install();
assert.equal(fs.readFileSync(settings, "utf8"), "{ not json", "nor a file that isn't valid JSON");
console.log("config.json: written with the defaults once, then left as the user has it");

// the Antigravity App: only when asked for, then kept up to date by every install
const plugin = path.join(appDir, "plugins", "agent-review-bridge");
const appNow = () => read(path.join(appDir, "config.json"));
assert.ok(!fs.existsSync(plugin), "not without --antigravity");
assert.deepEqual(appNow(), appConfig);
install("--antigravity");
const made = { plugin: read(path.join(plugin, "plugin.json")), mcp: read(path.join(plugin, "mcp_config.json")), hooks: read(path.join(plugin, "hooks.json")), sidecar: read(path.join(plugin, "sidecars", "wake", "sidecar.json")) };
assert.equal(made.plugin.name, "agent-review-bridge");
assert.deepEqual(made.mcp.mcpServers.bridge.args.slice(1), ["--side", "antigravity"]);
assert.match(made.hooks["agent-review-bridge"].Stop[0].command, /hook\.mjs" --app antigravity --event stop$/);
assert.match(made.hooks["agent-review-bridge"].PreToolUse[0].hooks[0].command, /--event approve$/);
for (const f of [made.sidecar.args[0], made.mcp.mcpServers.bridge.args[0]]) assert.ok(fs.existsSync(f), f);
assert.deepEqual(appNow(), { ...appConfig, plugins: { ...appConfig.plugins, "agent-review-bridge": { enabled: true } }, sidecars: { ...appConfig.sidecars, "agent-review-bridge/wake": { enabled: true } } });
// what the App adds of its own stays
const added = appNow();
added.sidecars["agent-review-bridge/wake"].projectId = "p-ours";
fs.writeFileSync(path.join(appDir, "config.json"), JSON.stringify(added));
fs.writeFileSync(path.join(appDir, "projects", "p-ours.json"), JSON.stringify({ id: "p-ours", name: "agent-review-bridge/wake", sidecar: { sidecarId: "agent-review-bridge/wake" } }));
fs.writeFileSync(path.join(plugin, "hooks.json"), "{}");
install();
assert.deepEqual(read(path.join(plugin, "hooks.json")), made.hooks, "updated by a plain install");
assert.equal(appNow().sidecars["agent-review-bridge/wake"].projectId, "p-ours");
console.log("Antigravity App: its plugin only when asked for, then updated by every install; the App's own settings kept");
// the cleanup command: a command, a skill and a plugin skill only the user runs
const cmdFile = path.join(claudeDir, "commands", "agent-review-bridge-cleanup.md");
const skillDir = path.join(codexDir, "skills", "agent-review-bridge-cleanup");
assert.match(fs.readFileSync(cmdFile, "utf8"), /^---\ndescription: [^\n]+\nargument-hint: [^\n]+\ndisable-model-invocation: true\n---\nCall agent-review-bridge's bridge_cleanup tool with app "\$ARGUMENTS"/);
assert.match(fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf8"), /^---\nname: agent-review-bridge-cleanup\n/);
assert.equal(fs.readFileSync(path.join(skillDir, "agents", "openai.yaml"), "utf8"), "policy:\n  allow_implicit_invocation: false\n");
assert.match(fs.readFileSync(path.join(plugin, "skills", "agent-review-bridge-cleanup", "SKILL.md"), "utf8"), /disable-model-invocation: true/);
console.log("the cleanup command installed in each app, for the user only");

install("--uninstall");
assert.ok(!fs.existsSync(plugin));
assert.deepEqual(appNow(), appConfig);
assert.deepEqual(fs.readdirSync(path.join(appDir, "projects")), ["mine.json"], "with the project the App made for the sidecar, no other");
claude = read(path.join(claudeDir, "settings.json"));
codex = read(path.join(codexDir, "hooks.json"));
assert.deepEqual(claude, { permissions: { allow: ["Bash(ls:*)"] }, hooks: { Stop: [{ hooks: [otherClaudeHook] }], Notification: [otherNotification] } });
assert.deepEqual(codex, { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [otherCodexHook] }] } });
assert.equal(fs.readFileSync(path.join(codexDir, "config.toml"), "utf8").trim(), 'model = "x"');
assert.ok(!fs.existsSync(cmdFile) && !fs.existsSync(skillDir), "the cleanup command goes too");
assert.equal(fs.readFileSync(settings, "utf8"), "{ not json", "the user's settings stay");
assert.ok(fs.existsSync(bridgeData), "the bridge's data folder stays");
console.log("uninstall: only our entries removed; the data folder the install made stays");

// with no folder named for them, the settings go where the bridge reads them:
// %APPDATA% on Windows, else $XDG_CONFIG_HOME (or ~/.config)
{
  const base = path.join(root, "user-config");
  const { AGENT_REVIEW_BRIDGE_CONFIG_DIR: _, ...plain } = env;
  const where = { ...plain, ...(process.platform === "win32" ? { APPDATA: base } : { XDG_CONFIG_HOME: base }) };
  const run = (...a) => execFileSync(process.execPath, [path.resolve(import.meta.dirname, "install.mjs"), ...a], { env: where, encoding: "utf8" });
  run();
  assert.deepEqual(read(path.join(base, "agent-review-bridge", "config.json")), DEFAULTS);
  run("--uninstall");
  console.log("config.json: in the bridge's own config folder when none is named");
}

// An old unmarked registration must not make the next install invalid TOML.
fs.writeFileSync(path.join(codexDir, "config.toml"), 'model = "x"\n\n[mcp_servers.agent_review_bridge]\ncommand = "old-node"\n\n[mcp_servers.other]\ncommand = "keep"\n');
install();
const migrated = fs.readFileSync(path.join(codexDir, "config.toml"), "utf8");
assert.equal((migrated.match(/^\[mcp_servers\.agent_review_bridge\]$/gm) ?? []).length, 1);
assert.match(migrated, /\[mcp_servers\.other\]\ncommand = "keep"/);
install("--uninstall");
assert.doesNotMatch(fs.readFileSync(path.join(codexDir, "config.toml"), "utf8"), /\[mcp_servers\.agent_review_bridge\]/);
console.log("old unmarked Codex registration replaced without a duplicate table");

// The user's own tables of the server: kept on install (Codex reads them with
// the block), commented out in place on uninstall, where Codex would refuse
// the file for them. Only theirs: a multi-line value whole, nothing after it.
{
  const file = path.join(codexDir, "config.toml");
  // [whether the lines are the user's tables of the server, the lines]
  const parts = [
    [false, ['model = "x"', ""]],
    [true, ["[mcp_servers.agent_review_bridge.env]", 'AGENT_REVIEW_BRIDGE_PORT = "7458"', 'NOTE = """', "[not_a_table]", "", '# not a comment"""']],
    // quoted keys with [ ] . # in them: other tables, not part of the one above
    [false, ["[projects.'C:\\work\\[demo]']", 'trust_level = "trusted"', '[ projects . "C:\\\\work\\\\[demo.2] #x" ] # mine', 'trust_level = "untrusted"']],
    [false, ["", "# the next server", "[mcp_servers.other]", 'command = "keep"', 'args = ["[x]",', '  "[y]"]', ""]],
    // another server, whose quoted name only starts like the bridge's
    [false, ['[mcp_servers."agent_review_bridge.other"]', 'command = "keep"', ""]],
    [true, ["[ mcp_servers . 'agent_review_bridge' . tools . bridge_send ]", 'approval_mode = "approve"']],
    [false, [""]],
  ];
  const mine = parts.flatMap(([, lines]) => lines);
  const theirs = (i) => parts.flatMap(([t, lines]) => lines.map(() => t))[i];
  const original = mine.join("\n");
  fs.writeFileSync(file, original);
  const now = () => fs.readFileSync(file, "utf8");
  // what the real Codex CLI makes of the file, when there is one
  const codex = locateCodexCli()?.path;
  const codexSees = (...args) => {
    if (!codex) return null;
    const [cmd, argv] = commandOf(codex, ["mcp", ...args, "--json"]);
    return JSON.parse(execFileSync(cmd, argv, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 }));
  };
  if (!codex) console.log("(no codex CLI found: whether Codex loads config.toml isn't checked)");

  install();
  install();
  assert.ok(now().startsWith(original.trimEnd() + "\n"), "the user's tables stay as they are on install");
  assert.equal(now().match(/^env_vars = /gm).length, 1);
  const entry = codexSees("get", "agent_review_bridge");
  if (entry) {
    assert.equal(entry.transport.command, stableNode());
    assert.deepEqual(entry.transport.env_vars, SERVER_ENV);
    assert.deepEqual(entry.transport.env, { AGENT_REVIEW_BRIDGE_PORT: "7458", NOTE: "[not_a_table]\n\n# not a comment" }, "Codex reads the user's env table with the block");
  }

  install("--uninstall");
  const uninstalled = now();
  // each of the user's tables under one note line; everything else as it was
  const got = uninstalled.split("\n");
  const notes = got.flatMap((l, i) => (/^# \[\s*mcp_servers/.test(got[i + 1]) ? [i] : []));
  assert.equal(notes.length, 2, "one note per table");
  assert.ok(notes.every((i) => got[i].startsWith("# Disabled during agent-review-bridge uninstall.")), got[notes[0]]);
  assert.deepEqual(
    got.filter((_, i) => !notes.includes(i)),
    mine.map((l, i) => (theirs(i) ? `#${l ? " " : ""}${l}` : l)),
    "only the user's tables of the server are commented out, a multi-line value whole",
  );
  const servers = () => codexSees("list")?.map((s) => s.name).sort();
  const others = ["agent_review_bridge.other", "other"];
  if (codex) assert.deepEqual(servers(), others, "Codex loads the file after an uninstall");

  install("--uninstall");
  assert.equal(now(), uninstalled, "a second uninstall changes nothing");
  install();
  assert.ok(now().startsWith(uninstalled.trimEnd() + "\n"), "a later install leaves them commented out (env_vars passes the variables now)");
  if (codex) assert.deepEqual(servers(), ["agent_review_bridge", ...others]);
  install("--uninstall");
  assert.equal(now(), uninstalled);
  if (codex) assert.deepEqual(servers(), others);
  console.log(`the user's own tables of the server: kept on install, commented out on uninstall${codex ? "; Codex loads every step" : ""}`);

  // A key spelled with a TOML escape (the file has agent\u005freview_bridge)
  // is the server's all the same. An env table is kept, with a warning: its
  // variables reach the server only, not the hooks.
  fs.writeFileSync(file, 'model = "x"\n\n[mcp_servers."agent\\u005freview_bridge".env]\nAGENT_REVIEW_BRIDGE_PORT = "7458"\n');
  assert.match(install(), /^Warning: .*env table of the bridge's server.*not its hooks/m);
  if (codex) assert.deepEqual(codexSees("get", "agent_review_bridge").transport.env, { AGENT_REVIEW_BRIDGE_PORT: "7458" });
  install("--uninstall");
  assert.match(now(), /^# \[mcp_servers\."agent\\u005freview_bridge"\.env\]$/m);
  if (codex) assert.deepEqual(servers(), [], "Codex loads the file after an uninstall");
  assert.doesNotMatch(install(), /Warning/, "not for a table left as comments");
  if (codex) assert.deepEqual(servers(), ["agent_review_bridge"]);
  console.log(`a key with a TOML escape: kept, warned about, commented out on uninstall${codex ? "; Codex loads every step" : ""}`);

  // An older install's table of the server with variables in it, which the
  // install would drop with the table: install, reinstall and uninstall each
  // stop, change nothing in any app, and name the line
  fs.writeFileSync(file, 'model = "x"\n');
  install();
  const block = now().slice(now().indexOf("# >>> agent-review-bridge"));
  const claudeSettings = path.join(claudeDir, "settings.json");
  // install (a reinstall where the file has the block) and uninstall stop on
  // the env setting at the line given, changing nothing
  const stops = (text, line) => {
    for (const args of [[], ["--uninstall"]]) {
      fs.writeFileSync(file, text);
      const claudeBefore = fs.readFileSync(claudeSettings, "utf8");
      const err = (() => {
        try {
          install(...args);
        } catch (e) {
          return e;
        }
      })();
      assert.ok(err?.status, `install ${args} must stop for:\n${text}`);
      assert.match(err.stderr, new RegExp(`^Stopped, nothing changed: .* on line ${line}, `, "m"));
      assert.equal(now(), text, "config.toml is left byte for byte");
      assert.equal(fs.readFileSync(claudeSettings, "utf8"), claudeBefore, "and no other app is changed");
    }
  };
  for (const setting of ['env = { AGENT_REVIEW_BRIDGE_PORT = "7458" }', 'env.AGENT_REVIEW_BRIDGE_PORT = "7458"']) {
    const legacy = `model = "x"\n\n[mcp_servers.agent_review_bridge]\ncommand = "old-node"\n${setting}\n`;
    // before the first install, then installed
    for (const text of [legacy, `${legacy}\n${block}`]) stops(text, 5);
    const managed = block.replace("# <<<", `${setting}\n# <<<`);
    stops(managed, managed.split("\n").indexOf(setting) + 1);
    if (codex) assert.equal(codexSees("get", "agent_review_bridge").transport.env.AGENT_REVIEW_BRIDGE_PORT, "7458");
  }

  // A subtable added before the closing marker survives replacement too.
  const inside = '[mcp_servers.agent_review_bridge.env]\nAGENT_REVIEW_BRIDGE_PORT = "7458"';
  fs.writeFileSync(file, block.replace("# <<<", `${inside}\n# <<<`));
  assert.match(install(), /Warning: .*env table/);
  assert.ok(now().includes(inside));
  if (codex) assert.equal(codexSees("get", "agent_review_bridge").transport.env.AGENT_REVIEW_BRIDGE_PORT, "7458");
  install("--uninstall");
  assert.match(now(), /^# AGENT_REVIEW_BRIDGE_PORT = "7458"$/m);
  if (codex) assert.deepEqual(servers(), []);

  // The block's begin marker as text in another server's multi-line string:
  // no block starts there, so an older table after it still stops the
  // install, and with a real block a reinstall keeps the string as it is
  const marked = `model = "x"\n\n[mcp_servers.other]\ncommand = "keep"\n\n[mcp_servers.other.env]\nNOTE = """\n${block.split("\n")[0]}\n"""\n`;
  const note = () => (codex ? codexSees("get", "other").transport.env.NOTE : null);
  const legacy = `${marked}\n[mcp_servers.agent_review_bridge]\ncommand = "old-node"\nenv.AGENT_REVIEW_BRIDGE_PORT = "7458"\n`;
  fs.writeFileSync(file, legacy);
  const noted = note();
  if (codex) assert.deepEqual(servers(), ["agent_review_bridge", "other"], "Codex loads the starting file");
  for (const text of [legacy, `${legacy}\n${block}`]) stops(text, 13);
  fs.writeFileSync(file, `${marked}\n${block}`);
  const blocks = () => now().match(/^\[mcp_servers\.agent_review_bridge\]$/gm)?.length ?? 0;
  install();
  install();
  assert.ok(now().startsWith(marked), "the string with the marker is kept");
  assert.equal(blocks(), 1, "one managed block");
  if (codex) assert.equal(note(), noted);
  install("--uninstall");
  assert.equal(now(), marked);
  if (codex) assert.deepEqual(servers(), ["other"]);
  fs.writeFileSync(file, 'model = "x"\n');
  console.log("an older install's table with env = {...} or env.NAME = ...: install, reinstall and uninstall stop, nothing changed, a marker in a string included");
}

// Windows volume without 8.3 names: the PowerShell call-operator form is
// written instead, and it runs the hook
if (process.platform === "win32") {
  // the form is only needed for a node whose path has a space (as under
  // Program Files); a runner's own node may have none, so a copy that does is used
  let node = process.execPath;
  if (!/\s/.test(node)) {
    const spaced = path.join(root, "node with space");
    fs.mkdirSync(spaced);
    node = path.join(spaced, path.basename(process.execPath));
    fs.copyFileSync(process.execPath, node);
  }
  execFileSync(node, [path.resolve(import.meta.dirname, "install.mjs")], { env: { ...env, AGENT_REVIEW_BRIDGE_NO_SHORT_NAMES: "1" }, encoding: "utf8" });
  const w = flat(read(path.join(codexDir, "hooks.json"))).Stop[0].commandWindows;
  assert.ok(w.startsWith('& "') && w.includes(node), `fallback form expected, got: ${w}`);
  const dataDir = path.join(root, "data");
  // the hook input comes from a file: JSON's double quotes don't survive
  // being passed to powershell.exe on its command line
  const probe = path.join(root, "probe.json");
  fs.writeFileSync(probe, '{"session_id":"fallback-probe"}');
  const readProbe = `Get-Content -Raw -LiteralPath ${shellArg(probe, "powershell")}`;
  const runProbe = () =>
    execFileSync("powershell.exe", ["-NoProfile", "-Command", `${readProbe} | ${w}; exit $LASTEXITCODE`], {
      env: { ...env, AGENT_REVIEW_BRIDGE_DIR: dataDir },
    });
  runProbe();
  fs.writeFileSync(path.join(dataDir, "debug-hooks"), "");
  runProbe();
  const log = fs.readFileSync(path.join(dataDir, "hooks.jsonl"), "utf8");
  if (!/"session_id":"fallback-probe"/.test(log)) {
    // what a node started the same way reads on its stdin, to say why
    const echo = path.join(root, "echo.mjs");
    fs.writeFileSync(echo, 'let d = ""; for await (const c of process.stdin) d += c; console.log(JSON.stringify({ text: d, codes: [...d.slice(0, 4)].map((ch) => ch.charCodeAt(0)) }));');
    const seen = execFileSync("powershell.exe", ["-NoProfile", "-Command", `${readProbe} | & ${shellArg(node, "powershell")} ${shellArg(echo, "powershell")}; exit $LASTEXITCODE`], { encoding: "utf8" });
    assert.fail(`fallback command must reach the hook. Hook log: ${log.trim()}. A node started the same way read: ${seen.trim()}`);
  }
  install("--uninstall");
  console.log("no 8.3 names: PowerShell call-operator fallback written and runs the hook");
}

fs.rmSync(root, { recursive: true, force: true });
