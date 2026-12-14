// Register the bridge server with both apps (Windows, macOS, Linux). Config
// files are backed up next to themselves before they are changed.
//   node scripts/install.mjs            install
//   node scripts/install.mjs --antigravity   also the Antigravity App
//   node scripts/install.mjs --uninstall     from every app
//
// - Claude: Claude Code user scope (`claude mcp add-json -s user`), so each
//   Code session spawns its own server with its own environment.
//   Its tools are allowed in ~/.claude/settings.json (no permission prompt).
// - ChatGPT Desktop: ~/.codex/config.toml → [mcp_servers.agent_review_bridge] with
//   default_tools_approval_mode = "approve".
// - Hooks in both apps (src/hook.mjs): a Stop hook that queues each turn for
//   review without blocking (auto mode reviewing every turn) or checks it (at
//   key moments), a UserPromptSubmit hook that hands over the reviewer's
//   nits and the bridge's notes, and on Claude a background listener that
//   wakes the session when something arrives for it, and a StopFailure hook
//   that tells whoever waits when an API error (a usage limit) ends a turn.
//   In both, a SessionStart hook gives auto mode's rules again after a
//   compaction or a resumed session.
// - Antigravity App, for Gemini chats there as reviewers: a plugin of the
//   bridge's own in its settings folder, with the MCP server, the hooks and the
//   sidecar that hands messages over (src/sidecar.mjs), turned on in its
//   config.json. Only when asked for; once there, every install updates it.
// - The bridge's own settings, config.json: written with the defaults when
//   there is none; one that is there is left as it is, uninstall included.
// - Cleans up the blocking Codex Stop hook that older versions registered.

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { IS_WIN, claudeConfigDir, codexHome, findClaudeCli, commandOf, antigravityConfigDir, antigravityPlugin } from "../src/platform.mjs";
import { PLUGIN, MCP_SERVER, SIDECAR } from "../src/antigravity.mjs";
import { createConfig, configFile } from "../src/config.mjs";

const uninstall = process.argv.includes("--uninstall");
const server = path.resolve(import.meta.dirname, "../src/server.mjs");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const NAME = "agent-review-bridge";

function backup(file) {
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak-${stamp}`);
}

// Hooks (same JSON shape in Claude Code settings.json and Codex hooks.json).
// Ours are recognised by the hook script path; other hooks are left alone.
const hookScript = path.resolve(import.meta.dirname, "../src/hook.mjs");
const hookCmd = (app, event) => `"${process.execPath}" "${hookScript}" --app ${app} --event ${event}`;
// any of this bridge's hooks, wherever its checkout was when they were
// installed: a moved folder or a second checkout replaces them, never adds to
// them (each hook would run twice)
const isOurs = (h) => /[\\/]src[\\/]hook\.mjs"?\s+--app\s+(claude|openai)\s+--event\s/.test(h.command ?? "") || h.command?.includes("codex-stop-hook.mjs");

function setHooks(cfg, wanted) {
  cfg.hooks ??= {};
  for (const event of Object.keys(cfg.hooks)) {
    cfg.hooks[event] = cfg.hooks[event]
      .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !isOurs(h)) }))
      .filter((g) => g.hooks.length);
    if (!cfg.hooks[event].length) delete cfg.hooks[event];
  }
  // a list of hooks, or a group with its matcher
  if (!uninstall) for (const [event, want] of Object.entries(wanted)) (cfg.hooks[event] ??= []).push(Array.isArray(want) ? { hooks: want } : want);
  if (!Object.keys(cfg.hooks).length) delete cfg.hooks;
  return cfg;
}

// Codex on Windows doesn't run hook commands through a POSIX shell, and a
// command line that starts with a quoted path is a parse error in PowerShell.
// Use node's space-free 8.3 path there (valid in PowerShell and cmd), or the
// PowerShell call operator when short names are disabled on the volume.
function codexWindowsCmd(event) {
  let node = process.execPath;
  // AGENT_REVIEW_BRIDGE_NO_SHORT_NAMES: act as on a volume without 8.3 names (tests)
  if (!process.env.AGENT_REVIEW_BRIDGE_NO_SHORT_NAMES)
    try {
      // verbatim: Node's own quoting would mangle the quotes cmd needs here
      const short = execFileSync("cmd.exe", [`/d /c for %I in ("${process.execPath}") do @echo %~sI`], { encoding: "utf8", windowsVerbatimArguments: true }).trim();
      if (short && fs.existsSync(short)) node = short;
    } catch {
      // keep the long path
    }
  const rest = `"${hookScript}" --app openai --event ${event}`;
  return /\s/.test(node) ? `& "${node}" ${rest}` : `${node} ${rest}`;
}

const quick = (app, event) => ({
  type: "command",
  command: hookCmd(app, event),
  ...(app === "openai" && IS_WIN && { commandWindows: codexWindowsCmd(event) }),
  timeout: 10,
});
// Claude's listener: background, wakes the session (exit 2) when a message
// for it arrives; re-armed on every Stop and SessionStart
// Largest whole seconds below the signed 32-bit millisecond timer limit.
// A lost Desktop listener can also be restarted on demand.
const claudeListener = { type: "command", command: hookCmd("claude", "listen"), asyncRewake: true, timeout: 2_147_483 };
const CLAUDE_HOOKS = {
  Stop: [quick("claude", "stop"), claudeListener],
  // an API error (a usage limit) ended the turn: whoever waits is told
  StopFailure: [quick("claude", "stopfail")],
  // the auto mode rules again after a compaction or a resumed session
  SessionStart: [claudeListener, quick("claude", "start")],
  UserPromptSubmit: [quick("claude", "prompt")],
  CwdChanged: [quick("claude", "cwd")],
  PostToolUse: { matcher: "EnterWorktree|ExitWorktree", hooks: [quick("claude", "cwd")] },
  // a chat working for another waits on the user to approve a tool: whoever
  // waits on it is told (only when the prompt is really shown and unanswered)
  Notification: { matcher: "permission_prompt", hooks: [quick("claude", "permission")] },
};
const CODEX_HOOKS = {
  Stop: [quick("openai", "stop")],
  UserPromptSubmit: [quick("openai", "prompt")],
  // the auto mode rules again after a compaction or a resumed chat
  SessionStart: [quick("openai", "start")],
};

// Claude Code: user scope via its own CLI (it owns ~/.claude.json)
{
  const claude = findClaudeCli();
  const spec = {
    type: "stdio",
    command: process.execPath,
    // the session's own environment (CLAUDE_CODE_SESSION_ID) is inherited;
    // `${VAR}` in user-scope env is not expanded, so nothing to pass here
    args: [server, "--side", "claude"],
  };
  if (!claude) {
    console.log("Claude Code CLI not found (set AGENT_REVIEW_BRIDGE_CLAUDE_BIN). Run this yourself:");
    console.log(uninstall ? `  claude mcp remove ${NAME} -s user` : `  claude mcp add-json ${NAME} '${JSON.stringify(spec)}' -s user`);
  } else {
    const run = (...args) => execFileSync(...commandOf(claude, args), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    try {
      run("mcp", "remove", NAME, "-s", "user");
    } catch {
      // not registered yet
    }
    if (!uninstall) run("mcp", "add-json", NAME, JSON.stringify(spec), "-s", "user");
    console.log(`${uninstall ? "removed from" : "added to"} Claude Code user scope (${claude})`);
  }
}

// The cleanup command, in each app a command only the user runs (never the
// model on its own): it asks the agent to call bridge_cleanup
const CLEANUP = "agent-review-bridge-cleanup";
const CLEANUP_ABOUT = "Delete the chats agent-review-bridge itself made (lists them first, asks before deleting)";
const cleanupBody = (arg) =>
  `Call agent-review-bridge's bridge_cleanup tool with app "${arg}" (codex, gemini or all; all if none is given). ` +
  "Show the user the list it returns, in their language, and ask whether to delete those chats for good. " +
  "Call it again with the confirm token only if the user's next message clearly says yes to that list.\n";
function putCleanup(file, text) {
  if (uninstall) {
    fs.rmSync(path.dirname(file).endsWith(CLEANUP) ? path.dirname(file) : file, { recursive: true, force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
// Claude Code: ~/.claude/commands/<name>.md, run as /agent-review-bridge-cleanup [app]
putCleanup(path.join(claudeConfigDir(), "commands", `${CLEANUP}.md`), `---\ndescription: ${CLEANUP_ABOUT}\nargument-hint: "[codex|gemini|all]"\ndisable-model-invocation: true\n---\n${cleanupBody("$ARGUMENTS")}`);
// Codex (ChatGPT Desktop): a skill the model doesn't pick by itself
putCleanup(path.join(codexHome(), "skills", CLEANUP, "SKILL.md"), `---\nname: ${CLEANUP}\ndescription: ${CLEANUP_ABOUT}. Only when the user invokes it.\n---\n${cleanupBody("named by the user, if any")}`);
if (!uninstall) putCleanup(path.join(codexHome(), "skills", CLEANUP, "agents", "openai.yaml"), "policy:\n  allow_implicit_invocation: false\n");
console.log(`${uninstall ? "removed" : "set"} the /${CLEANUP} command (Claude Code) and skill (ChatGPT)`);

// Claude Code permissions: allow the bridge's tools without a prompt, the
// Claude-side counterpart of default_tools_approval_mode below (Claude can be
// the agent that gets called, and a woken session can't wait for a click)
{
  const file = path.join(claudeConfigDir(), "settings.json");
  const rule = `mcp__${NAME}`;
  const cfg = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const allow = cfg.permissions?.allow ?? [];
  backup(file);
  cfg.permissions ??= {};
  cfg.permissions.allow = uninstall ? allow.filter((r) => r !== rule) : allow.includes(rule) ? allow : [...allow, rule];
  if (!cfg.permissions.allow.length) delete cfg.permissions.allow;
  if (!Object.keys(cfg.permissions).length) delete cfg.permissions;
  setHooks(cfg, CLAUDE_HOOKS);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
  console.log(`${uninstall ? "removed" : "set"} ${rule} permission and hooks in ${file}`);
}

// ChatGPT Desktop (Codex-based): config.toml → [mcp_servers.agent_review_bridge]
{
  const file = path.join(codexHome(), "config.toml");
  const begin = "# >>> agent-review-bridge (managed by agent-review-bridge/scripts/install.mjs)";
  const end = "# <<< agent-review-bridge";
  const toml = (s) => `'${s}'`; // literal strings: no escaping of backslashes
  let text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  backup(file);
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  text = text.replace(new RegExp(`\\n*${esc(begin)}[\\s\\S]*?${esc(end)}\\n?`, "g"), "\n");
  // Older installs could leave the server outside the managed block. Remove
  // that table before writing ours, or Codex rejects the duplicate TOML key.
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!/^\s*\[mcp_servers\.agent_review_bridge\]\s*(?:#.*)?$/.test(lines[i])) continue;
    let end = i + 1;
    while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
    lines.splice(i, end - i);
  }
  text = lines.join("\n");
  if (!uninstall) {
    text =
      text.trimEnd() +
      `\n\n${begin}\n[mcp_servers.agent_review_bridge]\ncommand = ${toml(process.execPath)}\nargs = [${toml(server)}, "--side", "openai"]\n` +
      // a reviewer answering every turn can't stop for an approval click on every call
      `default_tools_approval_mode = "approve"\n${end}\n`;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  console.log(`${uninstall ? "removed from" : "added to"} ${file}`);
}

// Codex hooks: the non-blocking review trigger and the nits injector (the
// blocking Stop hook of experiment H1 is removed by setHooks as well)
{
  const file = path.join(codexHome(), "hooks.json");
  const cfg = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  backup(file);
  setHooks(cfg, CODEX_HOOKS);
  if (Object.keys(cfg).length) fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
  else fs.rmSync(file, { force: true });
  console.log(`${uninstall ? "removed hooks from" : "set hooks in"} ${file}`);
}

// Antigravity App
{
  const dir = antigravityConfigDir();
  const file = path.join(dir, "config.json");
  const plugin = path.join(dir, "plugins", PLUGIN);
  const asked = process.argv.includes("--antigravity");
  const had = !!antigravityPlugin();
  // its config.json, changed in one step: the App may be reading it, and
  // writes it too
  const change = (edit) => {
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    edit(cfg);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  };
  if (uninstall && had) {
    // the folder first: while it is there, the App writes its sidecar's entry back
    fs.rmSync(plugin, { recursive: true, force: true });
    backup(file);
    let made = null; // the project the App made for the sidecar
    if (fs.existsSync(file))
      change((c) => {
        made = c.sidecars?.[SIDECAR]?.projectId;
        delete c.plugins?.[PLUGIN];
        delete c.sidecars?.[SIDECAR];
      });
    const project = typeof made === "string" && path.join(dir, "projects", `${path.basename(made)}.json`);
    if (project && fs.existsSync(project) && JSON.parse(fs.readFileSync(project, "utf8")).sidecar?.sidecarId === SIDECAR) fs.rmSync(project);
    console.log(`removed the plugin from the Antigravity App (${plugin})`);
  } else if (!uninstall && (asked || had) && !fs.existsSync(file)) console.log(`Antigravity App: no settings found (${file}). Open the App once, then run this again.`);
  else if (!uninstall && (asked || had)) {
    const put = (name, value) => {
      const p = path.join(plugin, name);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify(value, null, 2) + "\n");
    };
    const hook = (event) => ({ type: "command", command: hookCmd("antigravity", event), timeout: 20 });
    put("plugin.json", { name: PLUGIN, displayName: "Agent Review Bridge", version: "0.1.0", description: "Lets Gemini chats here review the work of Claude Code and ChatGPT chats." });
    put("mcp_config.json", { mcpServers: { [MCP_SERVER]: { command: process.execPath, args: [server, "--side", "antigravity"] } } });
    put("hooks.json", { [PLUGIN]: { PreToolUse: [{ matcher: "call_mcp_tool|mcp_.*", hooks: [hook("approve")] }], Stop: [hook("stop")] } });
    // the cleanup command: a skill run as /agent-review-bridge-cleanup, never by the model
    const skill = path.join(plugin, "skills", CLEANUP, "SKILL.md");
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.writeFileSync(skill, `---\nname: ${CLEANUP}\ndescription: ${CLEANUP_ABOUT}\ndisable-model-invocation: true\n---\n${cleanupBody("named by the user, if any")}`);
    put(path.join("sidecars", path.basename(SIDECAR), "sidecar.json"), {
      display_name: "Agent Review Bridge",
      description: "Hands review requests to the chats here that review.",
      command: process.execPath,
      args: [path.resolve(import.meta.dirname, "../src/sidecar.mjs")],
      restart_policy: "on-failure",
    });
    backup(file);
    change((c) => {
      (c.plugins ??= {})[PLUGIN] = { ...c.plugins[PLUGIN], enabled: true };
      (c.sidecars ??= {})[SIDECAR] = { ...c.sidecars[SIDECAR], enabled: true };
    });
    console.log(had ? `updated in the Antigravity App (${plugin}): quit the App and open it again to load the change` : `set up in the Antigravity App (${plugin}); it loads by itself, no restart needed`);
  }
}

// The bridge's own settings: the user's, so never removed or written over
if (uninstall) {
  if (fs.existsSync(configFile())) console.log(`kept your settings in ${configFile()}`);
} else
  try {
    console.log(createConfig() ? `wrote the default settings to ${configFile()}` : `kept your settings in ${configFile()}`);
  } catch (e) {
    // the rest is installed; without the file the bridge uses the defaults
    console.log(`couldn't write ${configFile()} (${e.code ?? e.message}): the bridge uses the default settings until there is one`);
  }

console.log("Restart both apps for the change to take effect.");
// ChatGPT skips a new or changed hook until the user trusts it
if (!uninstall) console.log("ChatGPT Desktop: after an install or update, open it with its window and run `npm run doctor`. If bridge hooks are new or modified, review and trust them in hook settings, then restart ChatGPT Desktop; `doctor` shows any it still skips.");
