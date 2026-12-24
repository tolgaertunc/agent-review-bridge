// Claude Desktop imports a saved CLI session, then warms it as a spare.
// A spare queues hook feedback but won't run it until its first real turn.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { IS_MAC, IS_WIN, POWERSHELL, dataDir, claudeConfigDir, claudeDesktopSessionsDirs, claudeSessionUrl, commandOf, desktopHostOf, desktopHostState, findClaudeCli, openUrl, pathKey } from "./platform.mjs";
import { readConfig } from "./config.mjs";
import { runEnv, CLAUDE_USER_ENV, historyOff, jsonLines } from "./headless.mjs";
import { EVERY_TURN_BRIEF, REVIEWER_BRIEF, errText, sleep, testNumber } from "./common.mjs";
import { listed, readJson } from "./files.mjs";

const run = promisify(execFile);
export const SESSION = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

const manual = "Use reviewer='join' to pair manually.";
let swiftUntil = 0;
let swiftAvailable = false;
let swiftDev = null;
function swiftToolchain() {
  if (Date.now() < swiftUntil) return swiftAvailable ? swiftDev : null;
  if (!IS_MAC) return null;
  try {
    const dev = execFileSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    const found = ["usr/bin/swift", "Toolchains/XcodeDefault.xctoolchain/usr/bin/swift"].some((f) => fs.existsSync(path.join(dev, f)));
    swiftAvailable = found;
    swiftDev = found ? dev : null;
    swiftUntil = Date.now() + (found ? 60_000 : 15_000);
    return swiftDev;
  } catch {
    swiftAvailable = false;
    swiftDev = null;
    swiftUntil = Date.now() + 15_000;
    return null;
  }
}
export function hasSwift() {
  return !!swiftToolchain();
}
// `/usr/bin/lockf <fd>` (locking an inherited descriptor) arrived in macOS 15.0
// (Darwin 24, shell_cmds-319); macOS 14 and earlier reject it with EX_USAGE.
export function hasMacOs15Lockf() {
  if (!IS_MAC) return false;
  const major = Number(process.env.AGENT_REVIEW_BRIDGE_TEST_DARWIN_MAJOR || os.release().split(".")[0]);
  return Number.isFinite(major) && major >= 24;
}
export const claudeAutomationEnabled = () => readConfig().claudeDesktopAutomation === "on";
const AUTOMATION_OFF = 'Claude Desktop automation is off in config.json. Set "claudeDesktopAutomation": "on" to enable it, or use reviewer=\'join\'.';
// Why this computer can't drive Desktop's window (null: it can)
export function automationMissing() {
  if (IS_WIN) return null;
  if (!IS_MAC) return "Claude Desktop automation requires macOS or Windows. " + manual;
  if (!hasMacOs15Lockf()) return "Claude Desktop automation requires macOS 15 or newer (lockf fd support). " + manual;
  return hasSwift() ? null : "Claude Desktop automation requires Swift. Install the Xcode Command Line Tools. " + manual;
}
function stillOn() {
  if (!claudeAutomationEnabled()) throw new Error("Claude Desktop automation was turned off in config.json.");
}
export const canCreateClaude = () =>
  !process.env.AGENT_REVIEW_BRIDGE_FAKE_OPEN && claudeAutomationEnabled() && !automationMissing() && claudeDesktopSessionsDirs().some((d) => fs.existsSync(d)) && !!findClaudeCli();

export function seedDirectory(folder, firstPath) {
  const at = folder || firstPath;
  if (!at || !path.isAbsolute(at)) throw new Error("Name an absolute project path for the Claude Desktop reviewer.");
  let stat;
  try {
    stat = fs.statSync(at);
  } catch {
    throw new Error(`Project path not found for the Claude Desktop reviewer: ${at}`);
  }
  if (stat.isDirectory()) return at;
  if (stat.isFile()) return path.dirname(at);
  throw new Error("Claude Desktop needs a project directory or file.");
}

// Whether a seeded CLI session actually left a local Desktop record or a
// Claude Code JSONL transcript on disk.
export function claudeSessionExists(id) {
  if (!SESSION.test(id)) return false;
  if (desktopChat(id)) return true;
  const projects = path.join(claudeConfigDir(), "projects");
  const target = id + ".jsonl";
  for (const project of listed(projects)) {
    if (fs.existsSync(path.join(projects, project, target))) return true;
  }
  return false;
}

// Resolve only a local Desktop record. Never treat an arbitrary transcript
// or an inherited environment variable as permission to import a session.
export function desktopChat(id) {
  if (!SESSION.test(id)) return null;
  let match = null;
  for (const base of claudeDesktopSessionsDirs().flatMap((root) => listed(root).map((account) => path.join(root, account)))) {
    for (const org of listed(base)) {
      const dir = path.join(base, org);
      for (const name of listed(dir)) {
        if (!name.startsWith("local_") || !name.endsWith(".json")) continue;
        const rec = readJson(path.join(dir, name));
        if (rec?.cliSessionId !== id || rec.isArchived || name !== rec.sessionId + ".json") continue;
        if (match || !desktopHostOf(id, rec.sessionId)) return null;
        match = rec.sessionId;
      }
    }
  }
  return match;
}

// Claude Code's own records of the processes that run a session now
function liveProcesses(id) {
  const dir = path.join(claudeConfigDir(), "sessions");
  return listed(dir).flatMap((name) => {
    const rec = /^\d+\.json$/.test(name) ? readJson(path.join(dir, name)) : null;
    if (!Number.isSafeInteger(rec?.pid) || rec.pid <= 0 || rec.sessionId !== id || name !== rec.pid + ".json") return [];
    try {
      process.kill(rec.pid, 0);
      return [rec];
    } catch {
      return []; // stale pid file
    }
  });
}

// A CLI session started inside a Desktop chat inherits that chat's host id,
// but its own process record doesn't have it (measured on macOS), and
// Desktop's record of that id names another session
export function cliInDesktop(id, hostId) {
  const live = liveProcesses(id);
  return live.length > 0 && live.every((rec) => !rec.spare && rec.hostSessionId === undefined) && desktopHostState(id, hostId) === "other";
}

export function desktopProcess(id, hostId, preferredPid) {
  const live = liveProcesses(id).filter((rec) => rec.entrypoint === "claude-desktop" && (!hostId || rec.hostSessionId === hostId));
  const preferred = live.find((rec) => rec.pid === preferredPid);
  if (preferred) return preferred;
  if (live.length > 1) return { ambiguous: true };
  return live[0] ?? null;
}

export const activeTurn = (rec) => rec?.status === "busy" && !rec.spare;
// (a spare has no status until its first turn: seen in Claude Code 2.1.354)
export const idleChat = (rec) => rec?.status === "idle" || (!!rec?.spare && rec.status === undefined);

let compiledHelper = null;
function writableOnlyByUs(stat) {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  return (stat.mode & 0o022) === 0 && (uid === null || stat.uid === uid);
}
const safeDir = (dir) => {
  const stat = fs.lstatSync(dir);
  return stat.isDirectory() && writableOnlyByUs(stat);
};
export function safeExecutable(binDir, file) {
  try {
    if (!safeDir(binDir)) return false;
    const stat = fs.lstatSync(file);
    return stat.isFile() && writableOnlyByUs(stat);
  } catch {
    return false;
  }
}

export async function wakeBinary(helper, { compile = true } = {}) {
  const dev = swiftToolchain();
  const hasCompiler = !!dev && ["usr/bin/swiftc", "Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftc"].some((f) => fs.existsSync(path.join(dev, f)));
  if (!hasCompiler) return null;
  try {
    const src = fs.readFileSync(helper);
    const hash = crypto.createHash("sha256").update(src).digest("hex").slice(0, 16);
    const binDir = path.join(dataDir(), "bin");
    const out = path.join(binDir, `claude-wake-${hash}`);
    if (compiledHelper === out && safeExecutable(binDir, out)) return out;
    if (fs.existsSync(out)) {
      if (!safeExecutable(binDir, out)) return null;
      compiledHelper = out;
      return out;
    }
    if (!compile) return null;
    fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
    if (!safeDir(binDir)) return null;
    const tmp = `${out}.tmp.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
    try {
      await run("/usr/bin/swiftc", ["-O", helper, "-o", tmp], { timeout: 30_000 });
      fs.chmodSync(tmp, 0o700);
      fs.renameSync(tmp, out);
      if (!safeExecutable(binDir, out)) return null;
      compiledHelper = out;
      for (const name of listed(binDir)) {
        if (name.startsWith("claude-wake-") && !name.includes(".tmp.") && path.join(binDir, name) !== out) {
          fs.rmSync(path.join(binDir, name), { force: true });
        }
      }
      return out;
    } catch {
      fs.rmSync(tmp, { force: true });
      return null;
    }
  } catch {
    return null;
  }
}

async function composer(args, { compile = true } = {}) {
  const missing = automationMissing();
  if (missing) throw new Error(missing);
  const helper = path.join(import.meta.dirname, IS_WIN ? "claude-wake.ps1" : "claude-wake.swift");
  const bin = IS_WIN ? null : await wakeBinary(helper, { compile });
  // (each helper ends by itself before its limit)
  const [cmd, argv, timeout] = IS_WIN
    ? [POWERSHELL, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper, ...args], 25_000]
    : bin ? [bin, args, 15_000] : ["/usr/bin/swift", [helper, ...args], 15_000];
  try {
    return (await run(cmd, argv, { timeout, windowsHide: true })).stdout.trim();
  } catch (e) {
    if (e.code === 75) throw Object.assign(new Error(e.stderr?.trim() || "Keyboard in use."), { deferred: true });
    throw new Error((e.stderr || (e.killed ? "The Claude Desktop check timed out." : e.message)).slice(0, 250) + " " + manual);
  }
}

export const checkDesktop = (opts) => composer(["--check"], opts);
export async function checkCreation(allowOpen) {
  if (!claudeAutomationEnabled()) throw new Error(AUTOMATION_OFF);
  const missing = automationMissing();
  if (missing) throw new Error(missing);
  const off = historyOff("Claude Desktop");
  if (off) throw new Error(off);
  if (await checkDesktop() !== "running" && !allowOpen)
    throw new Error("Claude Desktop isn't open. Ask the user whether to open it. If they agree, repeat with open=true.");
}

export async function seedClaude({ model, effort, name, everyTurn, cwd, allowOpen }, reserve) {
  await checkCreation(allowOpen);
  if (!claudeAutomationEnabled()) throw new Error(AUTOMATION_OFF);
  const id = crypto.randomUUID();
  const args = ["-p", "--output-format", "json", "--session-id", id, "--name", name,
    "--safe-mode", "--strict-mcp-config", "--disable-slash-commands", "--tools", "",
    ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : []),
    "--", // --tools takes every value up to the next flag, the prompt too
    (everyTurn ? EVERY_TURN_BRIEF : REVIEWER_BRIEF) + "\nNo request yet. Reply only READY."];
  const env = runEnv({ drop: ["CLAUDECODE", "CLAUDE_CODE_", "CLAUDE_PROJECT_DIR"], keep: CLAUDE_USER_ENV });
  const [bin, argv] = commandOf(findClaudeCli(), args);
  reserve(id);
  const seeding = run(bin, argv, { cwd, env, timeout: 45_000, windowsHide: true });
  seeding.child?.stdin.end(); // the CLI waits 3 s for input on an open pipe
  const result = await seeding.catch((e) => e);
  const seed = jsonLines(result.stdout || "").findLast((e) => e?.type === "result");
  if (result.code || seed?.is_error || seed?.session_id !== id) {
    const why = result.killed ? "timed out" : (seed?.is_error && seed.result) || result.stderr || result.code || "unconfirmed session";
    if (result.killed || result.signal) {
      reserve(id, { interrupted: true });
      throw new Error(`Claude Code seed interrupted. Session ${id} is reserved for 30 minutes. Retry the same request to resume it.`);
    }
    reserve(null);
    throw new Error("Claude Code could not start the reviewer: " + String(why).trim().slice(0, 250));
  }
  return { app: "claude", id, model, effort, desktopCreated: true };
}

const lockTimedOut = () => Object.assign(new Error("Cannot acquire Claude Desktop activation lock (timed out)."), { deferred: true });
// Windows gives a pipe's name to one process at a time, and takes it back when
// that one ends, however it ends
async function withPipeLock(work, lockName) {
  const name = `\\\\.\\pipe\\agent-review-bridge-${crypto.createHash("sha256").update(pathKey(dataDir())).digest("hex").slice(0, 16)}-${lockName}`;
  const until = Date.now() + 100_000;
  let holder;
  while (!holder) {
    const server = net.createServer((socket) => socket.destroy());
    holder = await new Promise((resolve, reject) => {
      server.once("error", (e) => (e.code === "EADDRINUSE" ? resolve(null) : reject(e)));
      server.listen(name, () => resolve(server));
    });
    if (holder) break;
    if (Date.now() >= until) throw lockTimedOut();
    await sleep(100);
  }
  try {
    return await work();
  } finally {
    await new Promise((resolve) => holder.close(resolve));
  }
}

// Darwin lockf on an inherited descriptor holds the kernel lock until our
// descriptor closes, including on process death. Never unlink the lock inode.
export async function withActivationLock(work, lockName = "claude-activation.lock") {
  if (IS_WIN) return withPipeLock(work, lockName);
  if (!hasMacOs15Lockf()) throw new Error("Claude Desktop automation requires macOS 15 or newer (lockf fd support). " + manual);
  fs.mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(path.join(dataDir(), lockName), "a", 0o600);
  try {
    await new Promise((resolve, reject) => {
      const child = spawn("/usr/bin/lockf", ["-t", "100", "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
      child.once("error", reject);
      child.once("close", (code) => {
        if (code === 0) return resolve();
        if (code === 75) return reject(lockTimedOut());
        reject(new Error(`Cannot acquire Claude Desktop activation lock (lockf exited ${code}; macOS 15+ is required). ${manual}`));
      });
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
  const probe = readJson(file);
  if (!probe) return false;
  const fresh = Date.now() - probe.at < 120_000;
  // Desktop can prepend a large system-reminder when importing a CLI chat.
  // Match the full random, session-bound challenge inside the wrapped input.
  if (event === "prompt" && fresh && typeof prompt === "string" && probe.prompt && prompt.includes(probe.prompt) && !probe.started) {
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ ...probe, started: true, turnId }), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  }
  if (event !== "prompt" && fresh && (!probe.started || (probe.turnId && turnId && probe.turnId !== turnId))) return false;
  fs.rmSync(file, { force: true });
  return event !== "prompt" && fresh && probe.started;
}

export async function activateClaude(id, hostId, ready, options = {}) {
  if (!SESSION.test(id) || process.env.AGENT_REVIEW_BRIDGE_FAKE_OPEN) throw new Error("Claude Desktop can't be started for this session.");
  if (!claudeAutomationEnabled()) throw new Error(AUTOMATION_OFF);
  const missing = automationMissing();
  if (missing) throw new Error(missing);
  return withActivationLock(async () => {
    stillOn();
    if (!options.importing && await ready()) return hostId;
    const status = options.background ? await composer(["--check-idle"]) : await checkDesktop();
    stillOn();
    if (options.claim && !options.claim()) return hostId;
    if (status !== "running" && !options.allowOpen) throw new Error("Claude Desktop closed before activation. Ask before reopening it.");
    if (!options.importing && await ready()) return hostId;
    return activate(id, hostId, ready, { ...options, coldLaunch: status !== "running" });
  });
}

async function activate(id, hostId, ready, { importing, background, coldLaunch }) {
  stillOn();
  if (importing) {
    try {
      openUrl("claude://resume?session=" + id);
    } catch (e) {
      throw Object.assign(new Error("Claude Desktop did not open session " + id + ": " + errText(e)), { notOpened: true });
    }
  } else {
    if (!desktopHostOf(id, hostId)) throw new Error("Claude Desktop session changed.");
    openUrl(claudeSessionUrl(hostId));
  }
  const until = Date.now() + (coldLaunch ? 30_000 : 15_000);
  // With many chats open Desktop shows this one without starting its process;
  // the first prompt does. The helper checks the page and composer itself.
  // (an import's record is written once Desktop is up: no longer wait then)
  const unstartedAfter = coldLaunch && !importing ? 20_000 : testNumber("UNSTARTED_MS", 3_000);
  let shownAt;
  let live;
  while (Date.now() < until) {
    stillOn();
    if (importing) hostId = desktopChat(id);
    if (hostId && desktopHostOf(id, hostId)) {
      const rec = desktopProcess(id, hostId);
      if (rec?.ambiguous) throw new Error("Multiple live Claude Desktop processes match session " + id + ". Close duplicate Claude Desktop instances.");
      if (idleChat(rec) || activeTurn(rec)) {
        live = rec;
        break;
      }
      shownAt ??= Date.now();
      if (!rec && Date.now() - shownAt >= unstartedAfter) {
        live = { status: "idle" };
        break;
      }
    }
    await sleep(300);
  }
  if (!live) throw Object.assign(new Error("Claude Desktop did not open session " + id), { notOpened: true });
  if (await ready()) return hostId;
  if (idleChat(live)) {
    stillOn();
    if (!desktopHostOf(id, hostId)) throw new Error("Claude Desktop session changed.");
    const pendingProbe = readJson(marker(id));
    if (pendingProbe?.started && Date.now() - pendingProbe.at < 120_000)
      throw new Error("Claude is still starting the connection check. Retry shortly.");
    const prompt = beginProbe(id);
    try {
      await composer([hostId, prompt, background ? "background" : "foreground"]);
    } catch (e) {
      const pending = readJson(marker(id));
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
