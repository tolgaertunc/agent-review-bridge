// Claude Desktop imports a saved CLI session, then warms it as a spare.
// A spare queues hook feedback but won't run it until its first real turn.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { IS_MAC, dataDir, claudeConfigDir, claudeDesktopSessionsDir, claudeSessionUrl, commandOf, desktopHostOf, findClaudeCli, openUrl } from "./platform.mjs";
import { runEnv, CLAUDE_USER_ENV, historyOff, jsonLines } from "./headless.mjs";
import { EVERY_TURN_BRIEF, REVIEWER_BRIEF } from "./common.mjs";

const run = promisify(execFile);
export const SESSION = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const list = (dir) => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};
const read = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

const manual = "Use reviewer='join' to pair manually.";
let swiftUntil = 0;
let swiftAvailable = false;
export function hasSwift() {
  if (Date.now() < swiftUntil) return swiftAvailable;
  if (!IS_MAC) return false;
  try {
    const dev = execFileSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    const found = ["usr/bin/swift", "Toolchains/XcodeDefault.xctoolchain/usr/bin/swift"].some((f) => fs.existsSync(path.join(dev, f)));
    swiftAvailable = found;
    swiftUntil = Date.now() + (found ? 60_000 : 15_000);
    return found;
  } catch {
    swiftAvailable = false;
    swiftUntil = Date.now() + 15_000;
    return false;
  }
}
export const canCreateClaude = () => IS_MAC && !process.env.AGENT_REVIEW_BRIDGE_FAKE_OPEN && fs.existsSync(claudeDesktopSessionsDir()) && !!findClaudeCli() && hasSwift();

export function seedDirectory(folder, firstPath) {
  const at = folder || firstPath;
  if (!at || !path.isAbsolute(at)) throw new Error("Name an absolute project path for the Claude Desktop reviewer.");
  const stat = fs.statSync(at);
  if (stat.isDirectory()) return at;
  if (stat.isFile()) return path.dirname(at);
  throw new Error("Claude Desktop needs a project directory or file.");
}

// Resolve only a local Desktop record. Never treat an arbitrary transcript
// or an inherited environment variable as permission to import a session.
export function desktopChat(id) {
  const root = claudeDesktopSessionsDir();
  if (!root || !SESSION.test(id)) return null;
  let match = null;
  for (const account of list(root)) {
    const base = path.join(root, account);
    for (const org of list(base)) {
      const dir = path.join(base, org);
      for (const name of list(dir)) {
        if (!name.startsWith("local_") || !name.endsWith(".json")) continue;
        const rec = read(path.join(dir, name));
        if (rec?.cliSessionId !== id || rec.isArchived || name !== rec.sessionId + ".json") continue;
        if (match || !desktopHostOf(id, rec.sessionId)) return null;
        match = rec.sessionId;
      }
    }
  }
  return match;
}

export function desktopProcess(id, hostId, preferredPid) {
  const live = [];
  const dir = path.join(claudeConfigDir(), "sessions");
  for (const name of list(dir)) {
    if (!/^\d+\.json$/.test(name)) continue;
    const rec = read(path.join(dir, name));
    if (!Number.isSafeInteger(rec?.pid) || rec.pid <= 0 || rec.entrypoint !== "claude-desktop" || rec.sessionId !== id || rec.hostSessionId !== hostId || name !== rec.pid + ".json") continue;
    try {
      process.kill(rec.pid, 0);
      if (rec.pid === preferredPid) return rec;
      live.push(rec);
    } catch {
      // stale pid file
    }
  }
  if (live.length > 1) return { ambiguous: true };
  return live[0] ?? null;
}

export const activeTurn = (rec) => rec?.status === "busy" && !rec.spare;

async function composer(...args) {
  if (!hasSwift()) throw new Error("Install Swift via Xcode Command Line Tools. " + manual);
  const helper = path.join(import.meta.dirname, "claude-wake.swift");
  try {
    return (await run("/usr/bin/swift", [helper, ...args], { timeout: 15_000 })).stdout.trim();
  } catch (e) {
    if (e.code === 75) throw Object.assign(new Error(e.stderr?.trim() || "Keyboard in use."), { deferred: true });
    throw new Error((e.stderr || e.message).slice(0, 250) + " " + manual);
  }
}

export const checkDesktop = () => composer("--check");
export async function checkCreation(allowOpen) {
  const off = historyOff("Claude Desktop");
  if (off) throw new Error(off);
  if (await checkDesktop() !== "running" && !allowOpen)
    throw new Error("Claude Desktop isn't open. Ask the user whether to open it. If they agree, repeat with open=true.");
}

export async function seedClaude({ model, effort, name, everyTurn, cwd, allowOpen }, reserve) {
  await checkCreation(allowOpen);
  const id = crypto.randomUUID();
  const args = ["-p", "--output-format", "json", "--session-id", id, "--name", name,
    "--safe-mode", "--strict-mcp-config", "--disable-slash-commands", "--tools", "",
    ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : []),
    (everyTurn ? EVERY_TURN_BRIEF : REVIEWER_BRIEF) + "\nNo request yet. Reply only READY."];
  const env = runEnv({ drop: ["CLAUDECODE", "CLAUDE_CODE_", "CLAUDE_PROJECT_DIR"], keep: CLAUDE_USER_ENV });
  const [bin, argv] = commandOf(findClaudeCli(), args);
  reserve(id);
  const result = await run(bin, argv, { cwd, env, timeout: 45_000 }).catch((e) => e);
  const seed = jsonLines(result.stdout || "").findLast((e) => e?.type === "result");
  if (result.code || seed?.is_error || seed?.session_id !== id) {
    const why = result.killed ? "timed out" : (seed?.is_error && seed.result) || result.stderr || result.code || "unconfirmed session";
    if (result.killed || result.signal) throw new Error(`Claude Code seed interrupted. Session ${id} is reserved for 30 minutes. Retry the same request to resume it.`);
    reserve(null);
    throw new Error("Claude Code could not start the reviewer: " + String(why).trim().slice(0, 250));
  }
  return { app: "claude", id, model, effort, desktopCreated: true };
}

// Darwin lockf on an inherited descriptor holds the kernel lock until our
// descriptor closes, including on process death. Never unlink the lock inode.
export async function withActivationLock(work, lockName = "claude-activation.lock") {
  fs.mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(path.join(dataDir(), lockName), "a", 0o600);
  try {
    await new Promise((resolve, reject) => {
      const child = spawn("/usr/bin/lockf", ["-t", "100", "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
      child.once("error", reject);
      child.once("close", (code) => code === 0 ? resolve() : reject(Object.assign(new Error("Cannot acquire Claude Desktop activation lock."), { deferred: true })));
    });
    return await work();
  } finally {
    fs.closeSync(fd);
  }
}

export const probeText = (nonce) => `Agent review bridge connection check [${nonce}]. Reply only READY. Do not use tools or change files.`;
const marker = (id) => path.join(dataDir(), "turns", "claude-" + id + ".probe");
export function beginProbe(id) {
  const prompt = probeText(crypto.randomUUID());
  fs.mkdirSync(path.dirname(marker(id)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(marker(id), JSON.stringify({ prompt, at: Date.now() }), { mode: 0o600 });
  return prompt;
}

// Only a pending local probe can suppress a turn. A different user prompt
// disarms it immediately, including on clients with no turn IDs.
export function probeHook(id, event, prompt, turnId) {
  if (!SESSION.test(id) || !["prompt", "stop", "stopfail"].includes(event)) return false;
  const file = marker(id);
  const probe = read(file);
  if (!probe) return false;
  const fresh = Date.now() - probe.at < 120_000;
  // Desktop can prepend a large system-reminder when importing a CLI chat.
  // Match the full random, session-bound challenge inside the wrapped input.
  if (event === "prompt" && fresh && typeof prompt === "string" && probe.prompt && prompt.includes(probe.prompt) && !probe.started) {
    fs.writeFileSync(file, JSON.stringify({ ...probe, started: true, turnId }));
    return true;
  }
  if (event !== "prompt" && fresh && (!probe.started || (probe.turnId && turnId && probe.turnId !== turnId))) return false;
  fs.rmSync(file, { force: true });
  return event !== "prompt" && fresh && probe.started;
}

export async function activateClaude(id, hostId, ready, options = {}) {
  if (!SESSION.test(id) || !IS_MAC || process.env.AGENT_REVIEW_BRIDGE_FAKE_OPEN) throw new Error("Claude Desktop automation requires macOS.");
  return withActivationLock(async () => {
    if (!options.importing && await ready()) return hostId;
    const status = options.background ? await composer("--check-idle") : await checkDesktop();
    if (options.claim && !options.claim()) return hostId;
    if (status !== "running" && !options.allowOpen) throw new Error("Claude Desktop closed before activation. Ask before reopening it.");
    if (!options.importing && await ready()) return hostId;
    return activate(id, hostId, ready, options);
  });
}

async function activate(id, hostId, ready, { importing, background }) {
  if (importing) openUrl("claude://resume?session=" + id);
  else {
    if (!desktopHostOf(id, hostId)) throw new Error("Claude Desktop session changed.");
    openUrl(claudeSessionUrl(hostId));
  }
  const until = Date.now() + 15_000;
  let live;
  while (Date.now() < until) {
    if (importing) hostId = desktopChat(id);
    if (hostId && desktopHostOf(id, hostId)) {
      const rec = desktopProcess(id, hostId);
      if (rec?.status === "idle" || activeTurn(rec)) {
        live = rec;
        break;
      }
    }
    await sleep(300);
  }
  if (!live) throw new Error("Claude Desktop did not open session " + id);
  if (await ready()) return hostId;
  if (live.status === "idle") {
    if (!desktopHostOf(id, hostId)) throw new Error("Claude Desktop session changed.");
    const pendingProbe = read(marker(id));
    if (pendingProbe?.started && Date.now() - pendingProbe.at < 120_000)
      throw new Error("Claude is still starting the connection check. Retry shortly.");
    const prompt = beginProbe(id);
    try {
      await composer(hostId, prompt, background ? "background" : "foreground");
    } catch (e) {
      const pending = read(marker(id));
      if (pending?.prompt === prompt && !pending.started && e.deferred) fs.rmSync(marker(id), { force: true });
      if (e.deferred) throw e;
      throw new Error("Claude Desktop could not start " + id + ". " + e.message);
    }
  }
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (await ready()) return hostId;
    await sleep(350);
  }
  throw new Error("No active Claude listener in " + id + ". Check Desktop permissions and the bridge hooks.");
}
