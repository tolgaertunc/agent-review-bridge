// Validate named reviewers before provisioning chats for a review or auto mode.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withActivationLock, activateClaude, canCreateClaude, claudeAutomationEnabled, claudeSessionExists, desktopChat, hasMacOs15Lockf, seedDirectory, seedClaude, SESSION } from "./claude-desktop.mjs";
import { call } from "./broker.mjs";
import { HEADLESS, headlessBin, pickModel } from "./headless.mjs";
import { chatReviewers, namedEndpoint } from "./client-capabilities.mjs";
import { CHAT_ID } from "./antigravity.mjs";
import { askForChat } from "./appchats.mjs";
import { remember } from "./made.mjs";
import { codexPermissions } from "./config.mjs";
import { IS_MAC, antigravityPlugin, dataDir } from "./platform.mjs";
import { CLAUDE_RESERVATION_MS, sameEndpoint, sleep, testNumber } from "./common.mjs";
import { absent, listed, readJson } from "./files.mjs";

export const NO_PLUGIN =
  "the bridge isn't set up in the Antigravity App. The user can set it up with `node scripts/install.mjs --antigravity` in the bridge's folder (the App must be installed and signed in).";

// Every chat the bridge makes is named so the user can tell it apart in
// ChatGPT's sidebar, whatever name the agent gave it
export const THREAD_PREFIX = "Agent review bridge · ";
export const threadName = (name) => (name.startsWith(THREAD_PREFIX) ? name : THREAD_PREFIX + name);

// A new ChatGPT thread: it reviews, it doesn't touch the project. Its sandbox
// and approvals are the user's codexSandbox and codexApprovals (read-only and
// the user by default), set again before each message (see dispatch).
// It works in `cwd` (the calling chat's folder, else this server's), which
// the result gives back as the folder the Codex CLI resumes it in.
export async function newThread({ model, effort, name, seed, cwd = process.cwd(), project }) {
  const permissions = codexPermissions();
  // tests: the chats that would be made are listed in <data dir>/fake-threads.json
  // (=fail: ChatGPT can't be reached)
  if (process.env.AGENT_REVIEW_BRIDGE_FAKE_CODEX) {
    if (process.env.AGENT_REVIEW_BRIDGE_FAKE_CODEX === "fail") throw new Error("ChatGPT Desktop not reachable (test)");
    // (<data dir>/fake-thread-delay: the next chat takes that many ms to make)
    const slow = path.join(dataDir(), "fake-thread-delay");
    if (fs.existsSync(slow)) {
      const ms = Number(fs.readFileSync(slow, "utf8")) || 0;
      fs.rmSync(slow, { force: true });
      await sleep(ms);
    }
    const file = path.join(dataDir(), "fake-threads.json");
    const made = readJson(file, []);
    const threadId = `gpt-new-${made.length + 1}`;
    made.push({ threadId, model: model ?? null, effort: effort ?? null, name: threadName(name), permissions });
    fs.writeFileSync(file, JSON.stringify(made));
    await call("reviewer_chat", { endpoint: { app: "openai", id: threadId } });
    remember("codex", threadId, { name: threadName(name), project });
    return { threadId, model, cwd };
  }
  const { createThread, ModelChoiceError } = await import("./codex.mjs");
  try {
    const t = { ...(await createThread({ model, effort, name: threadName(name), seed, permissions, cwd, onCreated: (id) => remember("codex", id, { name: threadName(name), project }) })), cwd };
    await call("reviewer_chat", { endpoint: { app: "openai", id: t.threadId } });
    return t;
  } catch (e) {
    if (e instanceof ModelChoiceError) return { refused: e.message };
    throw e;
  }
}

// A new reviewer the bridge runs itself: nothing is started or kept until its
// first review. { endpoint } or { refused }, with the model checked.
async function headlessReviewer(app, asked) {
  const h = HEADLESS[app];
  const { bin, error } = headlessBin(h);
  if (error) return { refused: error };
  // (one that lists no models: the model as given, and an effort it knows)
  if (h.pick) {
    const { model, effort, refused } = h.pick(asked);
    return refused ? { refused } : { endpoint: { app, id: crypto.randomUUID(), model, ...(effort && { effort }) } };
  }
  const { slug, refused } = await modelOf(h, bin, asked);
  return refused ? { refused } : { endpoint: { app, id: crypto.randomUUID(), model: slug } };
}

// The model asked for, as the command lists it: { slug } (null: none asked for)
// or { refused }
async function modelOf(h, bin, { model, effort }) {
  if (!model && !effort) return { slug: null };
  let list;
  try {
    list = await h.models(bin);
  } catch (e) {
    return { refused: `${h.name}'s models couldn't be listed (${String(e.stderr || e.message || e).trim().slice(0, 300)}).` };
  }
  const picked = pickModel(list, model, effort);
  return picked.refused ? { refused: `${h.name}: ${picked.refused}` } : { slug: picked.slug };
}

// Keep an imported or partially started session available for a retry by
// the same requester and reviewer slot. Only hashes go into filenames.
const pendingTtl = () => testNumber("RESERVATION_MS", CLAUDE_RESERVATION_MS);
// A reservation file as read now: absent, unreadable for now (kept: a busy
// file mustn't cost a new seed), or what it holds (null when that isn't JSON)
function readReservation(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    return absent(e) ? { absent: true } : { unreadable: true };
  }
  try {
    return { saved: JSON.parse(text) };
  } catch {
    return { saved: null };
  }
}

function prunePendingClaude() {
  try {
    const dir = dataDir();
    const now = Date.now();
    for (const name of listed(dir)) {
      if (!name.startsWith("pending-claude-") || name.endsWith(".tmp")) continue;
      const file = path.join(dir, name);
      const { saved, unreadable } = readReservation(file);
      if (unreadable) continue;
      if (!Number.isFinite(saved?.at) || now - saved.at >= pendingTtl() || !SESSION.test(saved?.id)) fs.rmSync(file, { force: true });
    }
  } catch {
    // ignore cleanup failures
  }
}

export function claudeCreationRefusal() {
  if (canCreateClaude()) return null;
  if (!IS_MAC) return "Creating a visible Claude reviewer requires Claude Desktop, Claude Code and Swift on macOS. Use reviewer='join' elsewhere.";
  if (!claudeAutomationEnabled())
    return 'Creating a visible Claude Desktop reviewer is off by default. Set "claudeDesktopAutomation": "on" in config.json to enable macOS automation, or use reviewer=\'join\' to pair manually.';
  if (!hasMacOs15Lockf()) return "Creating a visible Claude reviewer requires macOS 15 or newer (lockf fd support). Use reviewer='join' on older macOS.";
  return "Creating a visible Claude reviewer requires Claude Desktop, Claude Code and Swift on macOS. Use reviewer='join' elsewhere.";
}

// The Claude Desktop chats a call names, checked against Desktop's record
// (and armed with arm=true)
export async function hostDesktopChats(named, { arm = false, onArm } = {}) {
  for (const x of named) {
    if (x.made?.app !== "claude" || !x.hostId) continue;
    const r = await call("host", { endpoint: x.made, hostId: x.hostId, arm });
    if (!r.ok) return { refused: "No matching local Claude Desktop chat." };
    if (r.newlyArmed) onArm?.(x.made);
  }
  return {};
}

// The chats a call armed for itself, disarmed again unless it goes through
export function newArms() {
  const armed = [];
  return {
    add: (endpoint) => {
      if (!armed.some((e) => sameEndpoint(e, endpoint))) armed.push(endpoint);
    },
    async release({ force = false } = {}) {
      for (const endpoint of armed.splice(0)) await call("host", { endpoint, disarm: true, ...(force && { force: true }) }).catch(() => {});
    },
  };
}

async function provisionClaude(options, owner, slot) {
  const hash = crypto.createHash("sha256").update(JSON.stringify([owner.app, owner.id, slot, { ...options, allowOpen: undefined }])).digest("hex");
  const pending = path.join(dataDir(), "pending-claude-" + hash);
  return withActivationLock(async () => {
    const whyNoCreate = claudeCreationRefusal();
    if (whyNoCreate) return { refused: whyNoCreate };
    prunePendingClaude();
    let endpoint;
    let interrupted = false;
    let reservedAt = null;
    const ttl = pendingTtl();
    const kept = readReservation(pending);
    if (kept.unreadable) return { refused: "The saved Claude Desktop session reservation can't be read right now. Repeat the same request shortly." };
    const { saved } = kept;
    if (saved && Number.isFinite(saved.at) && Date.now() - saved.at < ttl && SESSION.test(saved.id)) {
      endpoint = { app: "claude", id: saved.id, desktopCreated: true, model: options.model, effort: options.effort };
      interrupted = !!saved.interrupted;
      reservedAt = saved.at;
    } else if (!kept.absent) {
      fs.rmSync(pending, { force: true });
    }
    if (!endpoint) {
      endpoint = await seedClaude(options, (id, meta) => {
        if (!id) return fs.rmSync(pending, { force: true });
        reservedAt ??= Date.now();
        const tmp = pending + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify({ id, at: reservedAt, ...(meta?.interrupted && { interrupted: true }) }), { mode: 0o600 });
        fs.renameSync(tmp, pending);
      });
    }
    try {
      await call("reviewer_chat", { endpoint, reservedAt });
      const host = desktopChat(endpoint.id);
      const hostId = await activateClaude(endpoint.id, host, async () => (await call("reach", { endpoint })).listening, { importing: !host, allowOpen: options.allowOpen });
      if (!(await call("host", { endpoint, hostId, arm: true })).ok) throw new Error("Claude Desktop did not confirm its session.");
      return { endpoint, commit: () => fs.rmSync(pending, { force: true }) };
    } catch (e) {
      if (e.notOpened && interrupted && !claudeSessionExists(endpoint.id)) {
        fs.rmSync(pending, { force: true });
        return { refused: `${e.message} The interrupted seed left no saved session, so the reservation was cleared. Repeat the request to create a fresh session.` };
      }
      const leftMs = Math.max(0, (reservedAt ?? Date.now()) + ttl - Date.now());
      if (leftMs <= 0) {
        fs.rmSync(pending, { force: true });
        return { refused: `${e.message} The reservation for session ${endpoint.id} has expired. Repeat the request to create a fresh session.` };
      }
      const leftMin = Math.max(1, Math.ceil(leftMs / 60_000));
      return { refused: `${e.message} Session ${endpoint.id} is reserved for a retry. Repeat the same request within ${leftMin} ${leftMin === 1 ? "minute" : "minutes"}.` };
    }
  }, "claude-creation.lock");
}

// A visible chat. Claude imports a CLI seed and keeps Desktop permissions.
// Antigravity provisions its own read-only chat through the sidecar.
export async function newAppChat({ owner, slot, reviewer, slug, name, everyTurn, cwd, model, effort, firstPath, allowOpen }) {
  if (reviewer === "claude") {
    try {
      return await provisionClaude({ model, effort, name: threadName(name).replace(/\s+/g, " "), everyTurn, cwd: seedDirectory(cwd, firstPath), allowOpen }, owner, slot);
    } catch (e) {
      return { refused: e.message };
    }
  }
  const r = await askForChat({ model: slug, title: threadName(name).replace(/\s+/g, " "), everyTurn });
  return r.refused ? { refused: `No chat was made in the Antigravity App: ${r.refused}` } : { endpoint: { app: "antigravity", id: r.id, model: r.model ?? slug } };
}

// Where a reviewer can run (openai, claude, antigravity and join: a chat; the others:
// run by the bridge)
export const REVIEWERS = [...chatReviewers, ...Object.keys(HEADLESS)];

// The reviewers among those a call names (the main one first) that are known
// at once: the ones the bridge runs itself, with every model checked before
// anything is made or changed, and open Gemini chats in the Antigravity App.
// Each gets `made`; a new chat there gets `slug`, its model (null: the App's
// own), and is made once nothing else can refuse the call. Or the call is refused
const THREAD_AND_RUN = "thread_id names a chat in an app; leave it out for a reviewer the bridge runs itself (for a Gemini chat in the Antigravity App, use reviewer='antigravity')";
export async function makeNamed(named) {
  for (const x of named) {
    if (x.reviewer === "join" && x.thread_id) return { refused: "reviewer='join' takes the chat that joins with a code, thread_id names one; pass only one of them." };
    if (x.reviewer === "claude") {
      if (x.thread_id !== undefined) {
        const endpoint = namedEndpoint("claude", x.thread_id);
        if (!SESSION.test(endpoint?.id)) return { refused: "Use the Claude Code session UUID as thread_id." };
        if (x.model || x.effort) return { refused: "An existing Claude chat keeps its own model and effort." };
        const hostId = desktopChat(endpoint.id);
        if (!hostId) return { refused: "No matching local Claude Desktop chat." };
        x.made = endpoint;
        x.hostId = hostId;
      } else {
        if (x.model != null && !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(x.model)) return { refused: "Use a Claude model id or alias." };
        const choice = HEADLESS["claude-code"].pick(x);
        if (choice.refused) return choice;
        x.slug = choice.model;
      }
      continue;
    }
    if (x.reviewer === "antigravity") {
      if (!antigravityPlugin()) return { refused: NO_PLUGIN };
      if (!x.thread_id) {
        const bin = HEADLESS.gemini.find();
        if ((x.model || x.effort) && !bin) return { refused: `a model for a chat in the Antigravity App can't be checked without Google's Antigravity CLI (agy). Leave model and effort out for the App's own choice, or ask the user to install it. ${HEADLESS.gemini.missing}` };
        const m = await modelOf(HEADLESS.gemini, bin, x);
        if (m.refused) return m;
        x.slug = m.slug;
        continue;
      }
      if (!CHAT_ID.test(x.thread_id.trim())) return { refused: `"${x.thread_id}" isn't the id of a chat in the Antigravity App (the user can copy it there).` };
      if (x.model || x.effort) return { refused: "an open Gemini chat in the Antigravity App keeps its own model; leave model and effort out with thread_id." };
      x.made = namedEndpoint(x.reviewer, x.thread_id);
      continue;
    }
    if (!HEADLESS[x.reviewer]) continue;
    if (x.thread_id) return { refused: `${THREAD_AND_RUN}.` };
    const r = await headlessReviewer(x.reviewer, x);
    if (r.refused) return r;
    x.made = r.endpoint;
  }
  return {};
}
