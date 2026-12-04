// Install / reinstall / uninstall against throwaway config dirs. The env is
// built here and passed explicitly, so a failed setup step can never fall
// through to the real ~/.claude and ~/.codex.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { shellArg } from "../src/git.mjs";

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

const env = { ...process.env, CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir };
const install = (...a) => execFileSync(process.execPath, [path.resolve(import.meta.dirname, "install.mjs"), ...a], { env, encoding: "utf8" });
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const ours = (h) => h.command.includes("hook.mjs");
const flat = (cfg) => Object.fromEntries(Object.entries(cfg.hooks ?? {}).map(([e, gs]) => [e, gs.flatMap((g) => g.hooks)]));

install();
install(); // idempotent
let claude = flat(read(path.join(claudeDir, "settings.json")));
let codex = flat(read(path.join(codexDir, "hooks.json")));
assert.deepEqual(read(path.join(claudeDir, "settings.json")).permissions.allow, ["Bash(ls:*)", "mcp__agent-review-bridge"]);
assert.equal(claude.Stop.filter(ours).length, 2);
assert.ok(claude.Stop.some((h) => h.command === "echo other"));
assert.ok(claude.Stop.find((h) => h.command.includes("--event listen")).asyncRewake);
assert.equal(claude.SessionStart.filter(ours).length, 2, "the listener and the auto mode rules");
assert.ok(claude.SessionStart.some((h) => h.command.includes("--event start") && !h.asyncRewake));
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
console.log("install ×2: one copy of each hook, other hooks kept, legacy Codex hook replaced, approvals set");

install("--uninstall");
claude = read(path.join(claudeDir, "settings.json"));
codex = read(path.join(codexDir, "hooks.json"));
assert.deepEqual(claude, { permissions: { allow: ["Bash(ls:*)"] }, hooks: { Stop: [{ hooks: [otherClaudeHook] }], Notification: [otherNotification] } });
assert.deepEqual(codex, { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [otherCodexHook] }] } });
assert.equal(fs.readFileSync(path.join(codexDir, "config.toml"), "utf8").trim(), 'model = "x"');
console.log("uninstall: only our entries removed");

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
