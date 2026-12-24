// Shared message broker for the bridge.
//
// Each app (Claude Desktop, ChatGPT Desktop) launches its own stdio MCP server
// process. Whichever process starts first binds 127.0.0.1:PORT and owns the
// state; the others talk to it over HTTP. If the owner exits, the next request
// from a client promotes that client to owner (state is persisted to disk).
//
// Hooks never talk to the broker over the network (Codex sandboxes localhost):
// they read state.json and drop request files into outbox/, which the owner
// ingests. A link is one review: the chat that asks for it (the primary) and
// the chat that answers it (the field `advisor`, a name kept from the advisor
// mode the bridge once had); endpoints are
// { app: "claude"|"openai"|"antigravity", id: Claude session id | Codex thread
// id | Antigravity conversation id }.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { activateClaude, canCreateClaude, desktopProcess, idleChat, SESSION } from "./claude-desktop.mjs";
import { openUrl, openAntigravity, claudeSessionUrl, chatgptRunningAsync, HOST_ID, desktopHostOf, pidAlive, bridgePort, stableNode } from "./platform.mjs";
import { claudeTurnPaths, autoKey, reviewerOf, reviewersOf, standingReviewer, pairedIn } from "./auto.mjs";
import { chatHost, namedEndpoint, CLAUDE_WHERE } from "./client-capabilities.mjs";
import { readConfig, wakeUnknown, wakeHere, codexPermissions, NOT_SET, openElsewhere } from "./config.mjs";
import { sameEndpoint, onLink, hasRepeat, MAX_TEXT, REVIEWER_ROLE, sleep, errText, testNumber, CLAUDE_RESERVATION_MS } from "./common.mjs";
import { listed, readJson } from "./files.mjs";
import { minimalTurnRequest } from "./request.mjs";
import { HEADLESS, RUN_LIMIT, RUNS_DIR as runsDir, RUN_CWD, PATCHES_DIR, everyTurnRefusal, headlessBin, patchDir, patchNeed } from "./headless.mjs";
import { rulesBlock } from "./rules.mjs";
import { messageKey } from "./antigravity.mjs";
import { remember, isRecorded } from "./made.mjs";

import { DATA_DIR, STATE_FILE, PENDING_FILE, imageOf, newestImage, removePending, waitForReadableState, writeReplace } from "./state-files.mjs";
import { coversReviewerRoster, groupDecision, maxRounds, nextRound, rejectionsBefore, roundLimits, SOFT_STOP, validateDecision } from "./review-policy.mjs";
import {
  AGENT_LINE, FIX_DONE_NOTE, GROUP_SCOPE, LATE_NOTE, LATER_ROUND, LATER_ROUND_GROUP, NO_GROUP_EVERY_TURN,
  SHORT_NOTE, SWITCHED_NOTE, WAIT_LINE, inlineText, renderAnswer, withoutCitations,
} from "./review-messages.mjs";

export { claudeWakeText, inlineText, LATE_NOTE, nextStep, NO_GROUP_EVERY_TURN, PLAN_GATE, renderAnswer, SWITCHED_NOTE, withoutCitations } from "./review-messages.mjs";
export { MAX_TEXT, REVIEWER_ROLE };
export { DATA_DIR, STATE_FILE, PENDING_FILE } from "./state-files.mjs";

export const EVENTS_FILE = path.join(DATA_DIR, "events.jsonl");
export const OUTBOX_DIR = path.join(DATA_DIR, "outbox");
export const LISTENERS_DIR = path.join(DATA_DIR, "listeners");
export const TURNS_DIR = path.join(DATA_DIR, "turns"); // per-chat turn baseline (git) for diffs
const RUNS_DIR = runsDir(); // a folder per run of a reviewer the bridge runs itself
// how long a patch folder waits for its review's link (tests: shorter)
const PATCH_GRACE = testNumber("PATCH_GRACE", 10 * 60_000);
const TOKEN_FILE = path.join(DATA_DIR, "token");
const PORT = bridgePort();
// Bumped whenever ops change. An owner running older code (a long-lived helper
// left over from before an update) steps down when a newer client calls.
export const PROTOCOL = Number(process.env.AGENT_REVIEW_BRIDGE_TEST_PROTOCOL || 41);

export const SIDES = ["claude", "openai"];
export { CLAUDE_WHERE };
// where a chat can be seen calling from (see surfaceFrom)
export const SURFACES = ["app", "cli", "unknown"];
export { HOST_ID };
const MAX_PROMPT = 6_000;
// Claude Code's notice that a background task finished, delivered through
// UserPromptSubmit like a prompt (measured)
export const HOST_NOTICE = /^\s*<task-notification>/;
// Heads what the user typed while a turn was running, in its review request
const MID_TURN = "Added by the user while the turn was running:";
const MAX_ANSWER = 10_000;
const DAY = 24 * 3600_000;
// a cleanup list's token lives this long; its chats stay reserved this long at most
const CLEANUP_TTL = 10 * 60_000;
const CLEANUP_HOLD = 5 * 60_000;
// bridge_status shows closed links only from the last hour, at most this many
const STATUS_RECENT = { ms: 3600_000, count: 5 };
// free-form peer messages (bridge_send) can ping-pong; links can't
const PEER_BURST = { count: 60, windowMs: 10 * 60_000 };
// A Claude turn the bridge handed a message to (woken with it, or read with
// bridge_receive) counts as still going, until its Stop, for this long after
// the chat was last active in it (handed one, or answered): a turn the user
// stopped runs no Stop
export const BUSY_MS = 30 * 60_000;
// How long the bridge follows a prompt queued for a ChatGPT thread, to tell
// the waiting side if its turn fails: first checks, then a slower pace, then a
// deadline. Each read has its own time limit. (Tests scale it down.)
const WATCH_SCALE = testNumber("WATCH_SCALE", 1);
const WATCH = Object.fromEntries(
  // (limits: how long ChatGPT's usage limits, once read, are taken as they were)
  // (closed, closedMax: while ChatGPT is closed, how long a turn's review
  // waits before it looks again, at first and at most)
  // (held: how long a message whose chat's settings couldn't be set waits before it's tried again;
  // heldWake: how often ChatGPT Desktop is woken at most for such a chat)
  // (recheck: how long after a thread showed no trace of a prompt it's asked again, see lookup)
  Object.entries({ first: 15_000, second: 60_000, every: 60_000, deadline: 6 * 3600_000, read: 15_000, stuck: 60_000, approval: 60_000, unheard: 10 * 60_000, limits: 30_000, closed: 15_000, closedMax: 2 * 60_000, held: 2 * 60_000, heldWake: 10 * 60_000, recheck: 2_000 }).map(([k, v]) => [
    k,
    Math.max(20, v * WATCH_SCALE),
  ]),
);
// the deadline, read when it's used (a test sets its own for one case)
const deadlineMs = () => testNumber("DEADLINE_MS", WATCH.deadline);
// How long putting one turn's review together may take (the work tree is
// read in a child process, so the broker's own loop never waits on it)
const jobBudget = () => testNumber("JOB_BUDGET", 60_000);
const TURN_JOB = fileURLToPath(new URL("./turnjob.mjs", import.meta.url));
const HEADLESS_RUN = fileURLToPath(new URL("./headlessrun.mjs", import.meta.url));
// a run that never started is started again at most this often
const RUN_TRIES = 3;
// how often one turn's review is sent again after its reviewer couldn't
// answer it; a reviewer that was only unavailable for a while (a usage limit,
// an overload, a delivery that failed) doesn't use up a try, and is given
// more time before each new attempt
const TURN_TRIES = 3;
// ...and how long it keeps trying one that stays unavailable: about a day,
// then the turn is set aside (kept) until the reviewer answers again or auto
// mode gets another (the chat may be gone: new_reviewer)
const turnWaits = () => testNumber("TURN_WAITS", 24);
// (tests set a shorter unit)
const retryUnit = () => testNumber("RETRY_MS", WATCH.every);
const backoff = (n) => Math.min(60, 2 ** Math.max(0, n - 1)) * retryUnit();
// at most this many of a chat's turns wait for their review (set aside ones
// included); the oldest waiting go first, their changes in the next review
const MAX_WAITING = 10;
// a failure that only means "not now"
const UNAVAILABLE = /usage limit|usagelimit|rate.?limit|overload|capacity|too many requests|server.?error|unavailable|couldn't be handed|timed? ?out|network/i;

// (tests: AGENT_REVIEW_BRIDGE_TEST_RUN_DIES makes the owner die right
// "before" or "after" it starts a reviewer's run, or once it has "given up"
// on one that never started)
function runFault(when) {
  if (process.env.AGENT_REVIEW_BRIDGE_TEST_RUN_DIES === when) process.exit(9);
}
const GIVEN_UP = "given up"; // in a run's claim: an owner took it, nothing was started
// A reviewer with no shell gets a review's changes as patch files, which a
// turn's review doesn't come with: it can't review every turn (bridge_auto
// refuses it first; this holds for any caller)
const noTurnReviews = (e) => {
  const refusal = everyTurnRefusal(e);
  if (refusal) throw new Error(refusal);
};
const noSelfReview = (chat, reviewers) => {
  if (reviewers.some((r) => sameEndpoint(r, chat))) throw new Error("a chat can't review itself");
};
const onlyReviews = (e) => `the ${HEADLESS[e.app].name} reviewer only answers review requests, not messages: put it in the next round (bridge_review)`;
// what only reads the state: answered whether or not it can be saved
const READ_OPS = new Set(["status", "ping", "report", "read_chat_allowed", "reach", "round_info", "send_target"]);
// marks what an op that may change the state returns when it changed
// nothing: it isn't saved (the mark is taken off before it's returned). Not
// for OUTBOX_OPS: a hook's file is recorded as done with the save.
const UNCHANGED = Symbol("unchanged");
// what's answered while the state as kept can't be read: only what shows the
// bridge's own state, never a decision taken from an older one (whether a
// chat may be read, where a message goes)
const WAIT_OPS = new Set(["status", "ping", "report"]);
// what a receive changes on a message (its own marks, and a notice it takes
// back): put back as it was when its save keeps nothing
const RECEIVE_MARKS = ["readAt", "wokenAt", "fetchedAt", "dropped", "dispatch"];
const CANT_WRITE = "The bridge can't write its state right now (another program has its files open), so nothing was done. Try again in a moment.";
const CANT_READ =
  "The bridge can't read its saved state right now (another program has its files open, or it has no access to them), so nothing was done. Try again in a moment; bridge_status shows which file.";

for (const d of [DATA_DIR, OUTBOX_DIR, LISTENERS_DIR, TURNS_DIR]) fs.mkdirSync(d, { recursive: true });

// an auto mode entry as tools show it: without the turns' own texts
const autoView = ({ jobs, turn, facts, parked, told, closedLooks, startUnseen, ...e }) => ({ ...e, ...(e.everyTurn && { waiting: (jobs ?? []).length, ...(parked?.length && { setAside: parked.length }) }) });

// a chat as the bridge names it to agents
// (a reviewer the bridge runs itself has no chat in an app: its model names it)
export const chatName = (e) => {
  if (HEADLESS[e.app]) return `${HEADLESS[e.app].name} reviewer (${[e.model ?? "its default model", e.effort && `effort ${e.effort}`, e.conversation && `open it in a terminal: ${HEADLESS[e.app].open(e.conversation)}`].filter(Boolean).join("; ")})`;
  if (e.app === "antigravity") return `Gemini chat ${e.id}${e.model ? ` (${e.model})` : ""} in Antigravity`;
  return e.app === "openai" ? `ChatGPT chat ${e.id}` : `Claude Code session ${e.id}`;
};
const safeName = (endpoint) => `${endpoint.app}-${endpoint.id.replace(/[^\w.-]/g, "_")}`;

// Read-only view of the broker state for hooks (no broker process needed)
export function readState() {
  return readJson(STATE_FILE);
}

export const activeLinks = (state) => Object.values(state?.links ?? {}).filter((l) => l.active);

// Drop a request for the broker owner; atomic so the owner never reads half a file
export function writeOutbox(op, args) {
  const name = `${Date.now()}-${process.pid}-${crypto.randomBytes(3).toString("hex")}.json`;
  const tmp = path.join(OUTBOX_DIR, name + ".tmp");
  fs.writeFileSync(tmp, JSON.stringify({ op, args }));
  fs.renameSync(tmp, path.join(OUTBOX_DIR, name));
}

// Messages that should wake a Claude endpoint (read by its listener hook)
export function pendingFor(state, endpoint) {
  return (state?.messages ?? []).filter((m) => sameEndpoint(m.toEndpoint, endpoint) && !m.readAt && (m.wakes ?? 0) < 2 && !advisorLeftover(state, m));
}

// What advisor mode (since removed) left in state: a turn's review, an
// advisory or a stop of an advisor link, and its links' status notes. The
// owner retires them when it takes the state (retireAdvisor); hooks, which
// may read state.json before that, pass them over too.
export const advisorLeftover = (state, m) => m.kind === "advisory" || (state?.links?.[m.linkId]?.mode === "advisor" && ["review-request", "stop"].includes(m.kind));
export const advisorNote = (state, n) => n.kind === "bridge" && state?.links?.[n.linkId]?.mode === "advisor";

export const listenerFile = (endpoint) => path.join(LISTENERS_DIR, endpoint.app === "antigravity" ? "antigravity.json" : `${safeName(endpoint)}.json`);
export const turnFile = (endpoint) => path.join(TURNS_DIR, `${safeName(endpoint)}.json`);
export const claudeCwdFile = (endpoint) => path.join(TURNS_DIR, `${safeName(endpoint)}.cwd`);

// Claude's project folder as this process got it, written the way paths are
// compared here: on Windows Claude gives it as C:/..., while approvals and
// requests use C:\...
export const claudeProjectDir = () => (process.env.CLAUDE_PROJECT_DIR ? path.resolve(process.env.CLAUDE_PROJECT_DIR) : null);

export function claudeProjectChanged(saved, projectDir) {
  if (!saved?.origin || !projectDir) return false;
  if (saved.projectDir) return !!path.relative(saved.projectDir, projectDir);
  // Older directory records stored the starting folder but not the host's
  // project directory, which may be a parent of that starting folder.
  const real = (folder) => {
    try {
      return fs.realpathSync.native(folder);
    } catch {
      return folder;
    }
  };
  const relative = path.relative(real(projectDir), real(saved.origin));
  return path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`);
}

export function claudeDirectories(endpoint, projectDir) {
  try {
    const saved = JSON.parse(fs.readFileSync(claudeCwdFile(endpoint), "utf8"));
    // (a record written before its folders were spelled that way too)
    for (const key of ["origin", "projectDir", "cwd", "folder", "visited"]) if (typeof saved[key] === "string") saved[key] = path.resolve(saved[key]);
    return claudeProjectChanged(saved, projectDir) ? null : saved;
  } catch {
    return null;
  }
}

const OUTBOX_OPS = new Set(["turn_start", "turn_end", "turn_facts", "notes_ack", "wake_ack", "wake_failed", "auto_prompt", "turn_ok", "turn_failed", "permission_wait"]);

function token() {
  try {
    return fs.readFileSync(TOKEN_FILE, "utf8").trim();
  } catch {
    const t = crypto.randomBytes(24).toString("hex");
    fs.writeFileSync(TOKEN_FILE, t);
    return t;
  }
}

function freshState() {
  return { seq: 0, messages: [], links: {}, linkSeq: 0, notes: [], auto: {}, endpoints: {} };
}

// (never throws: a log that can't be written mustn't stop the owner)
function logEvent(event) {
  try {
    fs.appendFileSync(EVENTS_FILE, JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
  } catch {
    // the log is only a record
  }
}

export function listenerAlive(endpoint) {
  try {
    const l = JSON.parse(fs.readFileSync(listenerFile(endpoint), "utf8"));
    if (!Number.isFinite(l.beat) || Date.now() - l.beat >= 30_000) return null;
    if (endpoint.app === "claude" && (l.hostId || l.parent) && !pidAlive(l.pid)) return null;
    if (l.parent !== undefined && !pidAlive(l.parent)) return null;
    return l;
  } catch {
    return null;
  }
}

// the links of a review sent to several reviewers, in order (from the
// roster its first link keeps; one no longer kept stands for no answer)
function groupLinks(links, gid) {
  const ids = links[gid]?.members;
  if (!ids) return Object.values(links).filter((l) => l.group === gid);
  return ids.map((id) => links[id] ?? { id, group: gid, active: false, advisor: null, advisories: [], decision: "failed", failWhy: "the bridge no longer keeps its record" });
}

// Why a review can't go on to its next round (bridge_review round_of), or null
function noNextRound(links, prev) {
  // a review sent to several reviewers goes on as a whole, from its first link
  if (prev.group) {
    if (prev.group !== prev.id) return `${prev.id} is one reviewer's part of review ${prev.group}: continue ${prev.group}`;
    if (!prev.groupDone) return `${prev.id} is still waiting for its answers`;
    if (prev.groupDecision === "approved") return `${prev.id} was approved; there is nothing to re-review`;
    if (!["changes_requested", "failed"].includes(prev.groupDecision)) return `${prev.id} was closed, so it can't be continued`;
    if (prev.continuedBy) return `${prev.id} was already continued by ${prev.continuedBy}`;
    const lost = groupLinks(links, prev.id).find((l) => !l.advisor);
    if (lost) return `${lost.id} has no reviewer (no chat joined with its code, or the bridge no longer keeps it): ask for a new review instead`;
    return null;
  }
  if (prev.active) return `${prev.id} is still waiting for its answer`;
  if (prev.decision === "approved") return `${prev.id} was approved; there is nothing to re-review`;
  // a review that got no answer can be asked again, as a retry of its round
  if (!["changes_requested", "failed"].includes(prev.decision)) return `${prev.id} didn't end with changes requested or a failure, so it can't be continued`;
  if (prev.continuedBy) return `${prev.id} was already continued by ${prev.continuedBy}`;
  if (!prev.advisor) return `${prev.id} has no reviewer`;
  return null;
}

// A reviewer listens for the next round of a review it answered: while the
// other reviewers of its group still answer, then for a day once that
// review can go on (a closed link alone would let its listener go). One
// asked for in auto mode only while that auto mode is still on
export function awaitsRound(state, endpoint, now = Date.now()) {
  const links = state?.links ?? {};
  return Object.values(links).some((l) => {
    if (l.active || l.mode !== "review" || l.everyTurn || l.advisorLeft || !sameEndpoint(l.advisor, endpoint)) return false;
    const lead = links[l.group ?? l.id];
    if (!lead) return false;
    const auto = state.auto?.[autoKey(lead.primary)];
    if (lead.autoSince != null && !(auto?.on && auto.since === lead.autoSince)) return false;
    if (l.group && !lead.groupDone) return true;
    if (noNextRound(links, lead)) return false;
    const members = l.group ? groupLinks(links, l.group) : [l];
    const settled = l.group ? (lead.groupDoneAt ?? lead.closedAt) : l.closedAt;
    return Math.max(...members.map((m) => nextRound(m).round)) <= maxRounds() && now - (settled ?? 0) < DAY;
  });
}

// Is this prompt one of the bridge's own deliveries to this chat in the last
// day (a ChatGPT thread runs them as prompts), not something the user typed?
// Its whole text, or, should an app update change it a little (line endings,
// spacing, a cut), its first line and the fixed agent-message line. Read
// from the state alone, so hooks can tell too.
function promptMatches(m, text) {
  const norm = (s) => s.replace(/\s+/g, " ").trim();
  const expected = inlineText(m).trim();
  const head = expected.split("\n")[0];
  // Pre-upgrade waiting notices lacked the leading ❗❗❗ prefix.
  const heads = head.startsWith("❗❗❗ ") ? [head, head.replace(/^❗❗❗ /, "")] : [head];
  return expected === text || (heads.some((h) => norm(text).startsWith(norm(h))) && text.includes(AGENT_LINE));
}

export function bridgePrompt(state, endpoint, prompt) {
  const text = String(prompt ?? "").trim();
  return (state?.messages ?? []).some((m) => m.dispatch && sameEndpoint(m.toEndpoint, endpoint) && Date.now() - m.ts < DAY && promptMatches(m, text));
}

// Does a prompt queued for a Codex thread also wake ChatGPT Desktop? Only with
// codexWake "auto" where Desktop is installed (see wakeHere): with "never"
// whoever has the thread open (the Codex CLI, or Desktop itself) runs it, and
// a thread open nowhere keeps it until it's opened. (Unknown, null: nothing
// is sent; see dispatch.)
export const codexWakes = (wake = readConfig().codexWake) => wakeHere(wake) === "auto";

// A chat the bridge made: it gets the user's codexSandbox and codexApprovals
// before each message. made/ records it; the state knows older ones too (made
// before made/ existed, or whose record couldn't be written)
export const managedChat = (s, id) => isRecorded("codex", id) || !!s?.reviewerChats?.[`openai:${id}`];

// A message for such a chat that isn't in it, and can't be yet: held for its
// settings, or not as far as being queued. Not the chat's to read or answer
// (one whose queueing has begun may have arrived: its answer counts)
export const notQueuedYet = (s, m) => m.toEndpoint?.app === "openai" && !m.dispatch?.queueing && m.dispatch?.state !== "sent" && !m.promptMatched && managedChat(s, m.toEndpoint.id);

// what a chat is told about a message for it that isn't in it yet
const NOT_THERE = (id) => `${id} hasn't reached this chat yet: the bridge sends it once the chat's sandbox and approvals can be set (bridge_status shows why). Nothing to do with it before then.`;

// the first protocol whose sends record when their queueing began
const QUEUEING_RECORDED = 39;

// The send states whose outcome is still open: a chat the bridge made takes
// no other message meanwhile (see dispatch)
const OPEN_SEND = new Set(["sending", "checking", "unconfirmed"]);

// When this broker last woke ChatGPT Desktop for a chat whose messages are
// held (see setPermissions): at most once per WATCH.heldWake each (an owner
// that takes over may wake it once more)
const heldWakeAt = new Map();

// One attempt to queue a prompt in a Codex thread. `current()`: still this
// attempt's to make? Asked before the settings and right before queueing.
// `permissions`: the sandbox and approvals set first, for a chat the bridge
// made (none for a chat of the user's: its own stay); if they can't be set,
// nothing is sent. `queueing(set)`, right before it is queued, with how the
// settings went: false (its record couldn't be kept) queues nothing. `wake`
// is the attempt's own choice (see codexWakes). Resolves with `{ applied }`
// when `permissions` were asked for: false with `why` when another process
// has the chat open and they couldn't be set, the message sent all the same.
async function deliverOnce(threadId, text, { clientId, wake }, { current, permissions, queueing }) {
  let set;
  const ready = () => current() && queueing(set);
  const wakeHeld = wake && Date.now() - (heldWakeAt.get(threadId) ?? 0) >= WATCH.heldWake;
  if (process.env.AGENT_REVIEW_BRIDGE_FAKE_CODEX) {
    if (process.env.AGENT_REVIEW_BRIDGE_FAKE_CODEX === "fail") throw new Error("ChatGPT Desktop not reachable (test)");
    if (process.env.AGENT_REVIEW_BRIDGE_FAKE_CODEX === "slow") await sleep(1500);
    const f = readJson(path.join(DATA_DIR, "fake-codex.json"), {});
    // (deliverDelay: the app-server takes that long to come up)
    if (f.deliverDelay) await sleep(f.deliverDelay);
    // (settingsFail: ChatGPT refuses the chat's settings; settingsQueued: the
    // chat has something queued, so they aren't set and ChatGPT Desktop may be
    // woken to run it; settingsOpen: another process has the chat open, so they
    // can't be set; settingsDelay: setting them takes that long)
    if (permissions) {
      if (!current()) throw new Error("not sent: called off before it was queued");
      logEvent({ op: "fake-codex-settings-start", threadId });
      if (f.settingsDelay) await sleep(f.settingsDelay);
      set = f.settingsOpen ? { applied: false, why: openElsewhere(f.settingsOpen) } : { applied: !f.settingsFail && !f.settingsQueued };
      logEvent({ op: "fake-codex-settings", threadId, permissions, ok: set.applied });
      if (f.settingsQueued) {
        if (wakeHeld) {
          heldWakeAt.set(threadId, Date.now());
          logEvent({ op: "fake-codex-wake", threadId });
        }
        throw new Error(`${NOT_SET}: the chat still has 1 message(s) queued, which loading it here could run`);
      }
      if (f.settingsFail) throw new Error(`${NOT_SET}: ${f.settingsFail}`);
    }
    if (!ready()) throw new Error("not sent: called off before it was queued");
    logEvent({ op: "fake-codex-deliver", threadId, text, clientId, wake });
    if (f.deliverHang) await new Promise(() => {});
    if (f.deliverRejectAfter) {
      await sleep(f.deliverRejectAfter);
      throw new Error("no answer from ChatGPT Desktop within 60 s (test)");
    }
    return set;
  }
  const { sendToThread, setPermissions, NOT_WANTED } = await import("./codex.mjs");
  if (permissions) {
    // (called off already: not even its settings)
    if (!current()) throw new Error(NOT_WANTED);
    // However that fails, nothing was queued. Held and tried again (see hold),
    // unless it can't change by itself (no codex CLI): not sent, and said
    set = await setPermissions(threadId, permissions, { wake: wakeHeld, deadlineMs: 60_000 }).catch((e) => {
      if (e.woken) heldWakeAt.set(threadId, Date.now());
      if (e.definite || errText(e).startsWith(NOT_SET)) throw e;
      throw Object.assign(new Error(`${NOT_SET}: ${e.message || e}`), { cause: e });
    });
  }
  await sendToThread(threadId, text, { clientId, wake, deadlineMs: 60_000, wanted: ready });
  return set;
}

// The prompts whose fate the bridge follows: a review's request (its
// requester waits for the answer) and plain messages, never the bridge's own
// notices
const watched = (m) => m.kind === "review-request" || m.kind === "message";

// One turn's review, put together in a child process (src/turnjob.mjs) so the
// broker's loop doesn't wait on git and file reads: { text, reqPaths } or
// { error }, never later than its time budget
function buildTurn(input) {
  const budget = jobBudget();
  return new Promise((resolve) => {
    let p;
    try {
      p = spawn(stableNode(), [TURN_JOB], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    } catch (e) {
      return resolve({ error: errText(e) });
    }
    let out = "";
    const timer = setTimeout(() => {
      p.kill();
      resolve({ error: `putting it together took longer than ${Math.max(1, Math.round(budget / 1000))} s` });
    }, budget);
    p.stdout.on("data", (d) => (out += d));
    p.on("error", (e) => {
      clearTimeout(timer);
      resolve({ error: errText(e) });
    });
    p.on("close", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(out));
      } catch {
        resolve({ error: "putting it together gave no result" });
      }
    });
    p.stdin.on("error", () => {}); // a child that died early
    p.stdin.end(JSON.stringify(input));
  });
}

// ---------------------------------------------------------------- owner side

class BrokerState {
  constructor() {
    this.load(newestImage());
    // the send attempts this owner is making now (message id: attempt), from
    // when one is taken on until its outcome is known: never taken for left
    // behind, however long it takes. An owner that takes over starts with none.
    this.live = new Map();
  }

  // (the state as kept, from either file; reading only)
  load(img) {
    this.s = { ...freshState(), ...(img ?? {}) };
    // An older version didn't record when a queueing began (see queueing): a
    // send of its still open may have been queued, so it counts as begun
    // (never sent again unless the thread shows it isn't there)
    if ((img?.protocol ?? 0) < QUEUEING_RECORDED)
      for (const m of this.s.messages ?? [])
        if (m.toEndpoint?.app === "openai" && OPEN_SEND.has(m.dispatch?.state) && !m.dispatch.queueing) m.dispatch = { ...m.dispatch, queueing: m.dispatch.at ?? m.ts };
    delete this.s.widgets; // left over from the MCP Apps panel spike
    // auto mode's reviewer was a ChatGPT thread id before it could be a chat
    // in either app
    for (const e of Object.values(this.s.auto ?? {}))
      if (e && e.reviewer === undefined) {
        e.reviewer = reviewerOf(e);
        delete e.thread;
      }
    // Pre-upgrade bridge-created Claude reviewers have reviewerChats but no
    // desktopListeners entry: seed once so their idle listeners stay armed.
    if (this.s.desktopListeners === undefined) {
      const seeded = {};
      for (const k of Object.keys(this.s.reviewerChats ?? {})) {
        if (k.startsWith("claude:")) seeded[k.slice(7)] = true;
      }
      this.s.desktopListeners = seeded;
    }
  }

  // Advisor links left from before advisor mode was removed (auto mode
  // reviewing every turn replaces it): closed, each primary told once, and
  // what of theirs hasn't reached its chat (a turn's review, an advisory, a
  // stop) is never sent, nor its status notes shown. Something that did
  // reach its chat (handed to a ChatGPT thread, or read by a Claude session)
  // can't be taken back: an answer to it is refused, as on any closed link.
  // Plain messages and the advisor's own notes go as before. True if
  // anything changed.
  retireAdvisor() {
    const now = Date.now();
    let changed = false;
    for (const l of Object.values(this.s.links)) {
      if (l.mode !== "advisor") continue;
      if (l.lastPrompt) delete l.lastPrompt;
      if (!l.active) continue;
      Object.assign(l, { active: false, closedAt: now });
      this.note(
        l.primary,
        `${l.id}:advisor-gone`,
        `This chat's advisor link ${l.id} was closed: advisor mode has been removed from the bridge. To have every turn reviewed again, turn on auto mode reviewing every turn (bridge_auto with on and every_turn). An answer the advisor still sends to an earlier request is refused.`,
      );
      changed = true;
    }
    for (const m of this.s.messages) if (advisorLeftover(this.s, m) && this.dropUndelivered(m, "advisor mode removed")) changed = true;
    // their status notes not yet shown (a delivery that failed, an advisor
    // not listening) no longer hold; the advisor's own notes still come
    const notes = this.s.notes.filter((n) => n.deliveredAt || !advisorNote(this.s, n));
    if (notes.length !== this.s.notes.length) {
      this.s.notes = notes;
      changed = true;
    }
    if (changed) logEvent({ op: "advisor-retired" });
    return changed;
  }

  // A review with several reviewers that can't settle on its own: every
  // part of it closed without settling it (one whose request is gone, see
  // watchTick, or whose record is no longer kept: it stands for no answer),
  // or its first link, which keeps the roster, no longer kept: its open
  // parts are closed too and the requester is told (nothing is made up for
  // the missing ones), so nothing waits on it for good. At adopt (before
  // anything is taken in or sent) and each watchTick. True if it changed any.
  recoverGroups() {
    let changed = false;
    for (const l of Object.values(this.s.links)) {
      if (!l.group) continue;
      const lead = this.s.links[l.group];
      if (lead === l && !l.groupDone && !this.groupOf(l.id).some((x) => x.active)) {
        this.settleGroup(l.id);
        changed = true;
      } else if (!lead && l.active) {
        this.closeGroup(l.group, "the review's record is gone");
        this.note(l.primary, `lost:${l.group}`, `Review ${l.group} can no longer be finished (its record is gone); ask again if it's still needed.`);
        changed = true;
      }
    }
    return changed;
  }

  // A message not handed to its chat yet is never sent: one for a ChatGPT
  // thread is taken out of delivery, one for a Claude session counts as read,
  // so its listener never wakes it. One that reached its chat (handed to the
  // thread, or read) can't be taken back. True if it was dropped.
  dropUndelivered(m, why) {
    const reached = m.toEndpoint?.app === "openai" ? m.dispatch?.state === "sent" : !!m.readAt;
    if (reached || m.dropped) return false;
    if (m.toEndpoint?.app === "openai") m.dispatch = { ...m.dispatch, state: "dropped", at: Date.now() };
    m.readAt ??= Date.now();
    m.dropped = why;
    if (m.watch) m.watch.done = true;
    return true;
  }

  // A notice that a group's request hasn't reached its reviewer (see
  // watchTick) that no longer holds (the request was taken or answered, or
  // the review ended): taken back if not delivered yet (one that was can't be)
  dropUnheard(which, why) {
    for (const w of this.s.messages) if (w.kind === "unheard" && which(w)) this.dropUndelivered(w, why);
  }

  // Bounded state: read messages and delivered notes go after a day, anything
  // after a week; closed links after a week; a link keeps its last 50
  // advisories. Unread messages are only ever dropped by age, never by count;
  // a review request still waiting for its answer on an open link isn't
  // dropped at all (its link closes when it's answered, fails or is closed):
  // the reviews of a chat's turns wait for it
  prune() {
    const s = this.s;
    const now = Date.now();
    if (now - (this.directorySweepAt ?? 0) >= DAY) {
      this.directorySweepAt = now;
      const active = new Set();
      for (const [key, entry] of Object.entries(s.auto ?? {})) {
        if (!entry?.on || !key.startsWith("claude:")) continue;
        const endpoint = { app: "claude", id: key.slice("claude:".length) };
        active.add(path.basename(claudeCwdFile(endpoint)));
      }
      // (a folder that can't be listed now is swept on a later tick)
      for (const name of listed(TURNS_DIR)) {
        if (!name.startsWith("claude-") || !name.endsWith(".cwd") || active.has(name)) continue;
        const file = path.join(TURNS_DIR, name);
        try {
          const stat = fs.lstatSync(file);
          if (stat.isFile() && now - stat.mtimeMs > 7 * DAY) fs.unlinkSync(file);
        } catch {
          // A hook may have replaced it or the file may be in use.
        }
      }
    }
    const open = (m) => m.kind === "review-request" && !m.answeredAt && s.links[m.linkId]?.active;
    const done = (m) => m.readAt && !open(m);
    const fresh = s.messages.filter((m) => open(m) || (!(done(m) && now - m.readAt > DAY) && now - m.ts < 7 * DAY));
    const keepRead = new Set(fresh.filter(done).slice(-500));
    s.messages = fresh.filter((m) => !done(m) || keepRead.has(m));
    s.notes = s.notes.filter((n) => !(n.deliveredAt && now - n.deliveredAt > DAY) && now - n.at < 7 * DAY);
    for (const [k, e] of Object.entries(s.endpoints ?? {})) if (now - Math.max(e.lastOkAt ?? 0, e.lastFailure?.at ?? 0, e.seen?.at ?? 0) > 7 * DAY) delete s.endpoints[k];
    const dropLinks = [];
    for (const [id, l] of Object.entries(s.links)) {
      // Keep a group's whole roster while it settles and for a week after
      // settlement so awaitsRound and round_of never lose an early member.
      const lead = l.group ? s.links[l.group] : null;
      const open = !!lead && !lead.groupDone;
      const settledAt = Math.max(l.closedAt ?? l.createdAt, lead?.groupDoneAt ?? 0);
      if (!l.active && !open && now - settledAt > 7 * DAY) dropLinks.push(id);
      else l.advisories = (l.advisories ?? []).slice(-50);
    }
    for (const id of dropLinks) delete s.links[id];
    // the conversation of a reviewer the bridge runs itself, while a review
    // or an auto mode still names it
    const named = new Set([...Object.values(s.links).map((l) => l.advisor), ...Object.values(s.auto ?? {}).flatMap(reviewersOf)].map((e) => e?.id));
    for (const id of Object.keys(s.headless ?? {})) if (!named.has(id)) delete s.headless[id];
    // A chat's permissions record (see permissionsSet): gone with the chat (the
    // bridge no longer knows it made it: deleted). Otherwise kept while the
    // chat may still get messages (a review or auto mode names it, a message
    // for it isn't settled) or its warning isn't delivered yet; a week after
    // its last change with none of that, it goes too
    for (const [chat, r] of Object.entries(s.permsUnapplied ?? {})) {
      if (!managedChat(s, chat)) {
        delete s.permsUnapplied[chat];
        continue;
      }
      const inUse =
        named.has(chat) ||
        s.messages.some((m) => m.toEndpoint?.id === chat && !m.readAt) ||
        s.notes.some((n) => !n.deliveredAt && n.key.startsWith(`perms:${chat}:`));
      const last = typeof r === "number" ? r : Math.max(r?.since ?? 0, r?.seq ?? 0);
      if (!inUse && now - last > 7 * DAY) delete s.permsUnapplied[chat];
    }
  }

  // Never throws: the owner mustn't die of a refused rename. true once the
  // state is in state.json; "pending" when only the image beside it could be
  // written (kept exactly as it is, but the hooks don't act on it yet: they
  // read state.json); false when neither could (nothing kept). Until a
  // state.json save works, `unsaved` says which, and each save makes one
  // attempt (not a second of retries each tick).
  save() {
    // (never from an older state while the state as kept can't be read)
    if (this.stateWait) return false;
    this.prune();
    // which version wrote it: an older one that knows this doesn't take it over
    this.s.protocol = PROTOCOL;
    this.s.saveSeq = (this.s.saveSeq ?? 0) + 1;
    this.s.savedAt = Date.now();
    const text = JSON.stringify(this.s, null, 2);
    const tries = this.unsaved ? 0 : 20;
    const main = writeReplace(STATE_FILE, text, tries);
    if (main === true) {
      if (this.unsaved) {
        logEvent({ op: "saved-again", after: Date.now() - this.unsaved.at });
        // what waited for state.json goes now, whichever save wrote it
        setImmediate(() => !this.retired && this.dispatch());
      }
      this.unsaved = null;
      this.dropPending();
      return true;
    }
    // (the image written now is the newer: not one to remove. One that
    // couldn't be read at takeover is never written over: it's moved aside
    // first, here too, whatever state.json does; while it can't be, nothing
    // is kept)
    if (this.pendingUnread) this.dropPending();
    if (!this.pendingUnread) this.pendingLeft = false;
    const durable = !this.pendingUnread && writeReplace(PENDING_FILE, text, tries) === true;
    if (this.unsaved?.durable !== durable) logEvent({ op: "save-failed", error: String(main.code || main.message || main), kept: durable ? "pending" : "no" });
    this.unsaved = { at: this.unsaved?.at ?? Date.now(), durable };
    return durable ? "pending" : false;
  }

  // The image beside state.json goes once state.json has caught up with it.
  // One that can't be removed now (in use) is tried again each tick: while it
  // is there the hooks act on nothing (see hook.mjs)
  dropPending() {
    try {
      const aside = removePending(this.pendingUnread);
      if (aside) logEvent({ op: "pending-unreadable", kept: aside });
      this.pendingUnread = false;
      this.pendingLeft = false;
    } catch {
      this.pendingLeft = true;
    }
  }

  // Taking the state over (only the owner that holds the port changes the
  // state's files): the state as kept now (an owner may have saved since it
  // was read); an image beside state.json that state.json has caught up with
  // goes, a newer one is written to state.json at once, for the hooks. A
  // file that can't be read for now (in use, or no access) may hold the
  // latest state: nothing is taken on, sent or watched from an older one
  // until it can be read ("waiting" until then; each tick reads again). A
  // state a newer version wrote, found once it could be read, isn't taken
  // over and nothing of it is touched ("newer"; see listen). An image that
  // can be read but isn't a state (damaged) is moved aside, kept, and said:
  // never taken for gone, and the hooks don't wait on it for good.
  adopt() {
    const main = imageOf(STATE_FILE);
    const pend = imageOf(PENDING_FILE);
    const busy = main.busy ? { file: "state.json", error: main.busy } : pend.busy ? { file: "state.json.pending", error: pend.busy } : null;
    if (busy) {
      if (!this.stateWait) logEvent({ op: "state-unread", ...busy });
      this.stateWait = { since: this.stateWait?.since ?? Date.now(), ...busy };
      return "waiting";
    }
    const pending = pend.img ?? null;
    const newer = !!pending && (pending.saveSeq ?? 0) > (main.img?.saveSeq ?? 0);
    const img = newer ? pending : (main.img ?? null);
    if ((img?.protocol ?? 0) > PROTOCOL) {
      this.newerProtocol = img.protocol;
      return "newer";
    }
    if (this.stateWait) logEvent({ op: "state-read", after: Date.now() - this.stateWait.since });
    this.stateWait = null;
    if (pend.damaged) {
      // (if it can't be moved now either, each tick and each save try again;
      // nothing writes over it meanwhile)
      this.pendingUnread = true;
      this.dropPending();
      if (this.pendingLeft) logEvent({ op: "pending-unreadable", error: "can't be moved aside yet" });
    }
    if (newer) this.notQueued(pending, main.img);
    this.load(img);
    if (pending && !newer) this.dropPending();
    else if (pending) this.save();
    // the state is this process's now: what advisor mode left is retired,
    // and reviews with several reviewers are recovered (see recoverGroups),
    // before anything else can send or read it
    const retired = this.retireAdvisor();
    if (this.recoverGroups() || retired) this.save();
    return "adopted";
  }

  // A queueing begins only once its record is in state.json (see queueing):
  // one the image beside it records, still at that point (sending), for an
  // attempt state.json has as sending without it never got that far, so that
  // attempt goes again (an owner that died before it could keep that it was
  // called off left it so). Only against a state.json written by a version
  // that records queueing: an older one's says nothing about it
  notQueued(pending, main) {
    if ((main?.protocol ?? 0) < QUEUEING_RECORDED) return;
    const kept = new Map((main?.messages ?? []).map((m) => [m.id, m]));
    for (const m of pending.messages ?? []) {
      const d = m.dispatch;
      const there = kept.get(m.id);
      if (d?.state !== "sending" || !d.queueing || there?.dispatch?.state !== "sending" || there.dispatch.attempt !== d.attempt || there.dispatch.queueing) continue;
      const { queueing: _, perm: __, ...rest } = d;
      m.dispatch = { ...rest, state: "resend", at: Date.now() };
      // (the watch that checkpoint wrote, as state.json had it before)
      if (there.watch) m.watch = there.watch;
      else delete m.watch;
      logEvent({ op: "not-queued", id: m.id });
    }
  }

  handle(op, a, outboxFile) {
    const fn = this["op_" + op];
    if (!fn) throw new Error(`unknown op: ${op}`);
    // the state as kept can't be read for now (a file in use when this owner
    // took over): only the bridge's own state is shown (bridge_status says
    // why), and nothing is taken on, sent or decided from an older state
    // meanwhile
    if (this.stateWait && !WAIT_OPS.has(op)) throw new Error(CANT_READ);
    // noWake: the server didn't ask to open ChatGPT Desktop, as it isn't woken
    // there (see reach in server.mjs), so what this op posts for a Codex chat
    // doesn't wake it (see post). Only while the op runs, before anything is
    // dispatched: the ops it is passed to don't wait on anything
    const run = () => {
      const was = this.noWake;
      this.noWake = !!a?.noWake;
      try {
        return fn.call(this, a);
      } finally {
        this.noWake = was;
      }
    };
    // what only reads has nothing to keep (the apps' keep-alive pings don't
    // rewrite the state every few seconds); deliveries due still go, as with
    // any op
    if (READ_OPS.has(op)) {
      const result = run();
      this.dispatch();
      return result;
    }
    // nothing can be kept: a change an app asks for isn't made at all (so
    // asking again can't make it twice); a hook's waits in the outbox
    if (!outboxFile && this.unsaved && !this.unsaved.durable && this.save() === false) throw new Error(CANT_WRITE);
    // a receive whose save keeps nothing is undone and refused: what it took
    // stays unread, here and in state.json, so it's neither lost nor handed
    // over twice (a Claude listener reads state.json); what it took back
    // (dropUnheard) is put back too
    const before = op === "receive" && { messages: this.s.messages.slice(), marks: this.s.messages.map((m) => [m, RECEIVE_MARKS.map((k) => m[k]), m.watch?.done]) };
    const result = run();
    // an op that found nothing to change keeps nothing (only apps' ops mark
    // it, none of the hooks' OUTBOX_OPS, whose file must be recorded as done)
    if (result?.[UNCHANGED]) {
      const { [UNCHANGED]: _, ...answer } = result;
      this.dispatch();
      return answer;
    }
    // saved with the change it made, so an owner that dies before removing
    // the file doesn't apply it twice after a takeover
    if (outboxFile) this.s.outboxDone = [...(this.s.outboxDone ?? []), outboxFile].slice(-500);
    // nothing goes out before the change that sends it is in state.json: an
    // owner lost meanwhile leaves nothing sent that a new one sends again,
    // and the hooks know the bridge's prompts
    const saved = this.save();
    if (saved === true) this.dispatch();
    else if (saved === false && before) {
      this.s.messages = before.messages;
      for (const [m, values, watchDone] of before.marks) {
        RECEIVE_MARKS.forEach((k, i) => {
          if (values[i] === undefined) delete m[k];
          else m[k] = values[i];
        });
        if (m.watch && watchDone === undefined) delete m.watch.done;
        else if (m.watch) m.watch.done = watchDone;
      }
      logEvent({ op: "receive-undone" });
      throw new Error(CANT_WRITE);
    } else if (saved === false && !outboxFile)
      throw new Error("The bridge did this but couldn't save it (its state can't be written right now): it may be lost if the bridge stops. Check bridge_status before trying it again.");
    return result;
  }

  // Requests hooks left in outbox/ (only the ops hooks are allowed to make)
  ingestOutbox() {
    let files;
    try {
      files = fs.readdirSync(OUTBOX_DIR).filter((f) => f.endsWith(".json")).sort();
    } catch {
      return;
    }
    for (const f of files) {
      // nothing more is taken in while what was applied can't be kept: a file
      // goes only once a kept state (state.json, or the image beside it)
      // records it (a new owner then applies a file it still finds, once),
      // and outboxDone can't overflow
      if (this.unsaved && !this.unsaved.durable) {
        const saved = this.save();
        if (saved === false) return;
        if (saved === true) this.dispatch();
      }
      const file = path.join(OUTBOX_DIR, f);
      try {
        const { op, args } = JSON.parse(fs.readFileSync(file, "utf8"));
        if (this.s.outboxDone?.includes(f)) logEvent({ op: "outbox-replay-skipped", file: f });
        else if (OUTBOX_OPS.has(op)) this.handle(op, args ?? {}, f);
        else logEvent({ op: "outbox-rejected", file: f, requested: op });
      } catch (e) {
        logEvent({ op: "outbox-error", file: f, error: errText(e) });
      }
      if (this.unsaved && !this.unsaved.durable) return;
      fs.rmSync(file, { force: true });
    }
  }

  // Codex endpoints are woken through the app's thread queue; Claude endpoints
  // by their listener hook, which watches state.json itself
  dispatch() {
    // nothing is sent while state.json isn't current (the image beside it
    // keeps the state, but the hooks read state.json): a save is tried again
    // each tick, and dispatches once it works; nor while the state as kept
    // can't be read (see adopt)
    if (this.unsaved || this.stateWait) return;
    this.startRuns();
    const due = [];
    const before = [];
    // (config.json, read once, and only when something is to be sent)
    let cfg;
    // a chat told why its messages are held: kept on disk even when nothing
    // is sent, so it isn't told again after a restart
    let told = false;
    let changed = false;
    // A chat the bridge made takes one message at a time: its settings are set
    // in a session that loads it, which could run anything queued there (see
    // setPermissions). The chats with a send whose outcome is still open, an
    // earlier owner's included, as the state has them, and those this owner
    // is still sending to (one called off meanwhile may still have its
    // session open, setting the chat's settings)
    const busy = new Map();
    for (const m of this.s.messages)
      if (m.toEndpoint?.app === "openai" && (OPEN_SEND.has(m.dispatch?.state) || this.live.has(m.id))) busy.set(m.toEndpoint.id, [...(busy.get(m.toEndpoint.id) ?? []), m.id]);
    for (const m of this.s.messages) {
      if (m.kind === "waiting" && m.obsolete) {
        if (m.toEndpoint?.app === "openai" && OPEN_SEND.has(m.dispatch?.state) && !this.live.has(m.id)) {
          if (this.dropUndelivered(m, "obsolete")) {
            changed = true;
            const list = busy.get(m.toEndpoint.id);
            if (list) busy.set(m.toEndpoint.id, list.filter((id) => id !== m.id));
          }
        }
        this.withdrawNotice(m);
        continue;
      }
      if (m.toEndpoint?.app !== "openai" || m.dropped) continue;
      const d = m.dispatch;
      // a send left behind by an owner that died mid-send (one this owner is
      // making is never that, however long it takes) is looked into, unless
      // its turn already ran (the thread had it after all)
      const mine = this.live.has(m.id) && this.live.get(m.id) === d?.attempt;
      const stuck = ["sending", "checking"].includes(d?.state) && !mine && Date.now() - d.at > WATCH.stuck;
      // held because its chat's sandbox and approvals couldn't be set (see
      // hold): tried again in a while, until its time is up
      const held = d?.state === "held" && Date.now() >= d.retryAt && !this.settled(m);
      if (held && Date.now() >= d.holdUntil) {
        this.notSent(m, d.error);
        changed = true;
        continue;
      }
      // the chat had it (its prompt hook matched it): an open send is settled
      if (m.promptMatched && d?.queueing && ["checking", "unconfirmed"].includes(d.state)) {
        this.delivered(m);
        changed = true;
        continue;
      }
      if (d && !stuck && !held && d.state !== "resend") continue;
      if (stuck && m.promptMatched) {
        this.delivered(m);
        changed = true;
        continue;
      }
      // the queueing may have gone through: ask the thread before sending
      // again. One whose queueing never began wasn't queued: it goes again,
      // whether the thread can be read or not
      if (stuck && d.clientId && d.queueing) {
        this.reconcile(m);
        continue;
      }
      const managed = managedChat(this.s, m.toEndpoint.id);
      if (managed && (busy.get(m.toEndpoint.id) ?? []).some((id) => id !== m.id)) continue;
      // whether to wake ChatGPT Desktop isn't known (config.json unusable,
      // nothing valid read before): held, not sent on a guess; it goes with
      // the first dispatch (any op) once the setting is known. The chat it
      // is for is told once per message (one note while it's unread),
      // worded to read right after the file is fixed too
      cfg ??= readConfig();
      if (cfg.codexWake === null) {
        const to = m.toEndpoint;
        told =
          this.tellWaitOnce(m, to, "codex-wake", `A message from the bridge for this chat was held while ${wakeUnknown(cfg.error)}. It is sent once config.json can be read; if it hasn't come, ask the user to fix config.json (bridge_status says what's wrong).`, `held:${autoKey(to)}:codex-wake`) || told;
        continue;
      }
      // the id its turn will carry is recorded before anything is sent: the
      // turn can fail before queueing even returns. A resend keeps the id, so
      // the turn is still found.
      const clientId = d?.clientId ?? crypto.randomUUID();
      before.push([m, d]);
      // whether ChatGPT Desktop is woken for it (codexWake), chosen once per
      // attempt and kept with it, so a setting changed meanwhile doesn't split it
      // (never for one posted where waking wasn't asked about: see post)
      m.dispatch = { state: "sending", at: Date.now(), clientId, attempt: (d?.attempt ?? 0) + 1, wake: !m.noWake && codexWakes(cfg.codexWake), ...(d?.holdUntil && { holdUntil: d.holdUntil, error: d.error }) };
      // a chat the bridge made gets the user's codexSandbox and codexApprovals
      // again first, as they are now that it's this message's turn (ChatGPT
      // Desktop may have changed the chat's, or the user config.json); a chat
      // of the user's keeps its own
      due.push([m, managed ? codexPermissions(cfg) : null]);
      if (managed) busy.set(m.toEndpoint.id, [...(busy.get(m.toEndpoint.id) ?? []), m.id]);
    }
    if (!due.length) {
      if (told || changed) this.save();
      return;
    }
    // on disk before anything is sent, so an owner that takes over knows of
    // the attempt; if it can't be written, nothing is sent, and the records
    // are as they were
    if (this.save() !== true) {
      for (const [m, d] of before) {
        if (d === undefined) delete m.dispatch;
        else m.dispatch = d;
      }
      return;
    }
    for (const [m, permissions] of due) {
      // an answer counts only for the attempt it belongs to, on a live owner:
      // a late one from an earlier attempt can't undo what the thread confirmed
      const { attempt } = m.dispatch;
      this.live.set(m.id, attempt);
      const current = () => !this.retired && m.dispatch.attempt === attempt && m.dispatch.state === "sending";
      // (called off meanwhile, as when auto mode is turned off: not queued at all)
      deliverOnce(m.toEndpoint.id, inlineText(m), m.dispatch, { current, permissions, queueing: (set) => this.queueing(m, attempt, permissions, set) })
        .then(
          () => {
            if (this.live.get(m.id) === attempt) this.live.delete(m.id);
            // If the answer raced queue/add, the original attempt is already
            // dropped locally, but its notice may just have reached the queue.
            if (m.obsolete && !this.retired && m.dispatch.attempt === attempt) return this.withdrawNotice(m, true);
            if (!current()) return;
            this.delivered(m);
            this.save();
          },
          (e) => {
            if (this.live.get(m.id) === attempt) this.live.delete(m.id);
            if (m.obsolete && !this.retired && m.dispatch.attempt === attempt && m.dispatch.queueing && !e.definite) {
              return this.withdrawNotice(m, true);
            }
            if (!current()) return;
            const error = errText(e);
            logEvent({ op: "dispatch", id: m.id, to: m.toEndpoint, ok: false, error });
            // its chat's settings couldn't be set: nothing was queued
            if (error.startsWith(NOT_SET)) return this.hold(m, error);
            // past the start of its queueing, it may be in the thread all the
            // same (no answer in time, the connection lost): asked of the thread
            // before anything else; before it, or refused by ChatGPT, it isn't
            if (m.dispatch.queueing && !e.definite) return this.reconcile(m, error);
            this.notSent(m, error);
            this.save();
          },
        )
        .finally(() => {
          if (this.live.get(m.id) === attempt) this.live.delete(m.id);
          // the next message for that chat, if it waited for this one
          if (!this.retired && managedChat(this.s, m.toEndpoint.id)) setImmediate(() => !this.retired && this.dispatch());
        });
    }
  }

  // Right before a prompt is queued in its chat: on disk first that its
  // queueing begins (from here on it may be in the chat, so it's never sent
  // again unless the chat shows it isn't there), with how its chat's settings
  // went, and the watch on its turn from this moment. If that can't be kept,
  // nothing is queued: the attempt is back to waiting, and that's what is kept
  // (an image beside state.json that said it was being queued would have a
  // new owner take it for maybe sent).
  queueing(m, attempt, asked, set) {
    if (this.retired || m.dispatch.attempt !== attempt || m.dispatch.state !== "sending") return false;
    const at = Date.now();
    // one held before whose time ran out during this try: not queued now, it
    // ends as held (see dispatch)
    if (m.dispatch.holdUntil && at >= m.dispatch.holdUntil) {
      m.dispatch = { ...m.dispatch, state: "held", at, retryAt: at };
      this.save();
      return false;
    }
    const was = { dispatch: m.dispatch, watch: m.watch && { ...m.watch } };
    m.dispatch = { ...m.dispatch, queueing: at, ...(set && { perm: { asked, applied: set.applied, ...(set.why && { why: set.why }) } }) };
    // (its turn is watched from now: an earlier try's watch was of no turn)
    m.watch = { clientId: m.dispatch.clientId, since: at, next: at + WATCH.first, checks: 0, ...(m.watch?.rollout && { rollout: m.watch.rollout }) };
    if (this.save() === true) return true;
    m.dispatch = { ...was.dispatch, state: "resend", at };
    if (was.watch === undefined) delete m.watch;
    else m.watch = was.watch;
    this.save();
    return false;
  }

  // The prompt is in its chat (its queue, then its history). One path for
  // however that came out (the queueing answered, a look at the thread, the
  // chat's own prompt hook, its answer), so a warning about the chat's
  // permissions is never skipped; nothing more for one already sent. `r`:
  // what the thread showed, if that's how: a prompt still queued there whose
  // queueing had no answer had ChatGPT Desktop not woken for it, so it is now
  // (if this attempt may wake it).
  delivered(m, r = null) {
    const d = m.dispatch ?? {};
    if (d.state === "sent") return;
    m.dispatch = { ...d, state: "sent", at: Date.now(), ...(d.perm && { permissions: d.perm.applied ? "applied" : "not applied" }) };
    // the text is in the thread itself now, so bridge_receive has nothing left to hand over
    m.readAt ??= Date.now();
    this.health(m, true);
    if (d.perm) this.permissionsSet(m, d.perm);
    // seen still queued: its answer's wait counts from now, as when a watch
    // read sees it so (a deadline read already under way decides nothing)
    if (r?.state === "queued" && m.watch) Object.assign(m.watch, { queuedAt: Date.now(), final: false });
    if (r?.state === "queued" && d.wake && d.state !== "sending") {
      if (process.env.AGENT_REVIEW_BRIDGE_FAKE_CODEX) logEvent({ op: "fake-codex-wake", threadId: m.toEndpoint.id, late: true });
      else import("./codex.mjs").then(({ wakeThread }) => wakeThread(m.toEndpoint.id)).catch(() => {});
    }
    logEvent({ op: "dispatch", id: m.id, to: m.toEndpoint, ok: true, ...(d.perm && { permissionsApplied: d.perm.applied }), ...(r && { found: r.state }) });
  }

  // Not in its chat, for sure: whoever waits is told (a review, a message),
  // or, for the bridge's own notices, the one they were for
  notSent(m, error) {
    if (watched(m)) return this.notHanded(m, error);
    m.dispatch = { ...m.dispatch, state: "error", at: Date.now(), error };
    this.health(m, false, error);
  }

  // A thread asked whether it has a prompt (see turnOf): one that showed no
  // trace of it is asked once more after a moment, as a prompt can be on its
  // way from the queue to a turn. "unknown" is still only "not seen there".
  async lookup(m, clientId = m.dispatch.clientId) {
    const { turnOf } = await import("./codex.mjs");
    const ask = () => turnOf(m.toEndpoint.id, clientId, { timeoutMs: WATCH.read });
    const r = await ask();
    if (r?.state !== "unknown") return r;
    await sleep(WATCH.recheck);
    return ask();
  }

  // A send whose outcome isn't known: one that never reported back (its owner
  // died), or one that failed with `sendError` after its queueing began (it
  // may have been queued all the same). If the thread has the prompt (queued,
  // or a turn carries its id), it was sent. No trace of it is no proof it
  // never got there (only the latest turns are read): it stays "unconfirmed",
  // and its watch settles it (a trace of it later, or its deadline: then it's
  // told as not confirmed, never sent again); so does one whose thread can't
  // be read. (Only a send whose queueing began comes here: one that never got
  // that far goes again, see dispatch.)
  async reconcile(m, sendError = null) {
    const attempt = (m.dispatch.attempt ?? 0) + 1;
    m.dispatch = { ...m.dispatch, state: "checking", at: Date.now(), attempt };
    this.live.set(m.id, attempt);
    this.save();
    let r = null;
    try {
      r = await this.lookup(m);
    } catch (e) {
      logEvent({ op: "reconcile", id: m.id, error: errText(e) });
    }
    if (this.live.get(m.id) === attempt) this.live.delete(m.id);
    if (this.retired || m.dispatch.attempt !== attempt) return;
    if (m.obsolete && m.kind === "waiting") {
      if (!r || r.state === "queued" || r.state === "unknown") this.withdrawNotice(m, true);
      if (managedChat(this.s, m.toEndpoint.id)) setImmediate(() => !this.retired && this.dispatch());
      return;
    }
    if (m.dispatch.state !== "checking") return;
    if (r && r.state !== "unknown") this.delivered(m, r);
    else {
      m.dispatch = { ...m.dispatch, state: "unconfirmed", at: Date.now(), ...(sendError && { error: sendError }) };
      // (its watch settles it, again if it had ended; one an older version
      // left without one gets it)
      if (!m.watch || m.watch.done) m.watch = { clientId: m.dispatch.clientId, since: m.watch?.since ?? m.dispatch.queueing, next: Date.now() + WATCH.first, checks: m.watch?.checks ?? 0 };
    }
    logEvent({ op: "reconcile", id: m.id, found: r?.state ?? null });
    this.save();
    this.dispatch();
  }

  // the thread has no trace of a send that failed: whoever waits is told
  // Reviewers the bridge runs itself (see headless.mjs): each request is one
  // run, in a folder of its own (see headlessrun.mjs), one at a time per
  // reviewer (it is one conversation)
  startRuns() {
    const due = [];
    for (const m of this.s.messages) {
      if (!HEADLESS[m.toEndpoint?.app] || m.kind !== "review-request" || m.run || m.dropped || this.settled(m)) continue;
      if (this.s.messages.some((o) => o.run && !o.run.done && sameEndpoint(o.toEndpoint, m.toEndpoint))) continue;
      m.run = { attempt: crypto.randomUUID(), at: Date.now(), tries: (m.runTries ?? 0) + 1, setup: HEADLESS[m.toEndpoint.app].setup() };
      m.runTries = m.run.tries;
      m.readAt ??= Date.now(); // handed over: it can't be taken back unseen
      due.push(m);
    }
    if (!due.length) return;
    // kept before it starts, so an owner that takes over knows of it
    if (this.save() !== true) {
      for (const m of due) {
        m.runTries--;
        delete m.run;
        m.readAt = null;
      }
      return;
    }
    for (const m of due) {
      const { attempt, setup } = m.run;
      const kept = this.s.headless?.[m.toEndpoint.id];
      try {
        const h = HEADLESS[m.toEndpoint.app];
        const dir = path.join(RUNS_DIR, attempt);
        const cwd = RUN_CWD();
        for (const d of [dir, cwd]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
        const { bin, error } = headlessBin(h);
        if (error) throw new Error(error);
        const prompt = [rulesBlock(), inlineText(m)].filter(Boolean).join("\n\n");
        const { args, env } = h.prepare(dir, { bin, cwd, setup, prompt, answerId: `${m.id}/${attempt}`, model: m.toEndpoint.model, effort: m.toEndpoint.effort, conversation: kept?.setup === setup ? kept.conversation : null });
        fs.writeFileSync(path.join(dir, "run.json"), JSON.stringify({ bin, args, cwd, limit: RUN_LIMIT(), env }), { mode: 0o600 });
        runFault("before");
        const child = spawn(stableNode(), [HEADLESS_RUN, dir], { detached: true, stdio: "ignore", windowsHide: true });
        runFault("after");
        child.on("error", (e) => logEvent({ op: "run", id: m.id, attempt, error: errText(e) })); // found as never started
        child.on("exit", () => !this.retired && this.collectRuns());
        child.unref();
        logEvent({ op: "run", id: m.id, attempt, to: m.toEndpoint });
      } catch (e) {
        m.run.done = true;
        this.fail(m, `it couldn't be started (${e.message || e})`);
        this.save();
      }
    }
  }

  // What became of the runs, from their folders alone: any owner can tell,
  // not only the one that started them
  collectRuns() {
    if (this.unsaved || this.stateWait) return;
    let changed = false;
    for (const m of this.s.messages) {
      const run = m.run;
      if (!run || run.done) continue;
      const dir = path.join(RUNS_DIR, run.attempt);
      const read = (name) => {
        try {
          return fs.readFileSync(path.join(dir, name), "utf8");
        } catch {
          return null;
        }
      };
      const over = this.settled(m); // its review was closed meanwhile
      const claim = read("claim");
      if (claim === null || claim === GIVEN_UP) {
        // not started: for sure once the claim is taken here (a process that
        // is only late finds it and ends without starting anything), or was by
        // an owner that went away before it could keep that
        if (claim === null) {
          if (!over && Date.now() - run.at < WATCH.stuck) continue;
          try {
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(path.join(dir, "claim"), GIVEN_UP, { flag: "wx", mode: 0o600 });
          } catch {
            continue; // it started just now, or the folder can't be written: looked at again
          }
          runFault("given up");
        }
        changed = true;
        logEvent({ op: "run-not-started", id: m.id, attempt: run.attempt });
        if (over || run.tries >= RUN_TRIES) {
          run.done = true;
          this.fail(m, "it couldn't be started");
        } else delete m.run; // started again, as another run
        continue;
      }
      let result = read("result.json");
      if (!result) {
        if (over && read("stop") === null) fs.writeFileSync(path.join(dir, "stop"), "", { mode: 0o600 });
        // (no pid yet: the claim was made a moment ago)
        const tooLong = Date.now() - run.at > RUN_LIMIT() + 5 * WATCH.every;
        if ((!claim || pidAlive(Number(claim))) && !tooLong) continue;
        result = read("result.json") ?? JSON.stringify({ error: tooLong ? "it gave no answer in time" : "its process is gone" });
      }
      run.done = true;
      changed = true;
      const { error, code } = JSON.parse(result);
      const r = HEADLESS[m.toEndpoint.app].read(read("out") ?? "", read("err") ?? "", `${m.id}/${run.attempt}`);
      // an answer counts only from a command that also ended well
      if (r.answer && (error || code !== 0)) {
        delete r.answer;
        r.error = `its command failed after it answered (exit code ${code})`;
      }
      if (r.conversation) {
        (this.s.headless ??= {})[m.toEndpoint.id] = { app: m.toEndpoint.app, conversation: r.conversation, setup: run.setup };
        if (m.toEndpoint.app === "gemini") remember("gemini-cli", r.conversation, { reviewer: m.toEndpoint.id });
      }
      logEvent({ op: "run-ended", id: m.id, attempt: run.attempt, ...(r.answer ? { decision: r.answer.decision } : { error: error ?? r.error }) });
      if (over) continue;
      let why = error ?? r.error;
      if (r.answer)
        try {
          const { decision, note, blocking, should_fix: shouldFix, nits } = r.answer;
          this.op_advise({ endpoint: m.toEndpoint, requestId: m.id, decision, note, blocking, shouldFix, nits });
          continue;
        } catch (e) {
          why = `its answer couldn't be used (${e.message || e})`;
        }
      this.fail(m, why, { unavailable: UNAVAILABLE.test(why) || /quota|exhausted/i.test(why) });
    }
    if (changed && this.save() === true) this.dispatch();
    this.dropRuns();
  }

  // Run folders whose outcome is in state.json, and any left behind. Moved
  // away first, in one step: a process that is late to start must not find its
  // folder there with the claim already deleted. (Patch files too, with or
  // without runs: a review can write them and stop before any run.)
  dropRuns() {
    if (this.unsaved || this.stateWait) return;
    this.dropPatches();
    const open = new Set(this.s.messages.filter((m) => m.run && !m.run.done).map((m) => m.run.attempt));
    const work = path.basename(RUN_CWD());
    for (const name of listed(RUNS_DIR))
      if (name !== work && !open.has(name))
        try {
          const gone = path.join(RUNS_DIR, name.startsWith("gone-") ? name : `gone-${name}`);
          if (!name.startsWith("gone-")) fs.renameSync(path.join(RUNS_DIR, name), gone);
          fs.rmSync(gone, { recursive: true, force: true });
        } catch {
          // in use (Windows): next time
        }
  }

  // The patch files of reviews no longer open (see request.mjs). One just
  // written has a moment before its review's link exists.
  dropPatches() {
    const dir = PATCHES_DIR();
    const open = new Set(Object.values(this.s.links).filter((l) => l.active && l.patch).map((l) => l.patch));
    for (const name of listed(dir)) {
      const p = path.join(dir, name);
      try {
        if (!open.has(name) && Date.now() - fs.statSync(p).mtimeMs > PATCH_GRACE) fs.rmSync(p, { recursive: true, force: true });
      } catch {
        // in use (Windows), or gone meanwhile: next time
      }
    }
  }

  notHanded(m, error) {
    m.dispatch = { ...m.dispatch, state: "error", at: Date.now(), error };
    this.health(m, false, error, { note: false });
    this.fail(m, `it couldn't be handed to ChatGPT Desktop (${error})`, { unavailable: true });
  }

  // The sandbox and approvals of the chat a message is for (codexSandbox,
  // codexApprovals) couldn't be set, so nothing was queued: it isn't sent with
  // whatever the chat had. It waits and is tried again every so often (the
  // setting fixed, ChatGPT updated, the chat's queue run meanwhile), until it
  // goes or the deadline from its first hold passes (holdUntil, kept across
  // tries and owners: then it is told as not sent, see dispatch); whoever
  // waits on it is told once.
  hold(m, error) {
    m.dispatch = { ...m.dispatch, state: "held", at: Date.now(), error, retryAt: Date.now() + WATCH.held, holdUntil: m.dispatch.holdUntil ?? Date.now() + deadlineMs() };
    this.health(m, false, error, { note: false });
    const to = this.waitingOn(m);
    if (to)
      this.tellWaitOnce(
        m,
        to,
        "codex-permissions",
        `${m.kind === "review-request" ? "Review request" : "Message"} ${m.id} for the ChatGPT chat ${m.toEndpoint.id} waits: ${error}. The bridge tries again every few minutes; if it doesn't go, tell the user (bridge_status shows why).`,
        `held:${m.id}:codex-permissions`,
      );
    logEvent({ op: "held", id: m.id, error });
    this.save();
  }

  // A message is in a chat the bridge made, with its sandbox and approvals
  // set first or not (`perm`, kept when its queueing began). Not set, because
  // another process had the chat open (see setPermissions): sent all the
  // same, as the user chose, but the chat may run with other permissions than
  // codexSandbox and codexApprovals ask for, wider or narrower, and which ones
  // isn't known. Whoever waits is told once per stretch of not knowing, and
  // again only after they could be set in between. A chat's record says since
  // when they aren't known (none: they are), the order of the attempt it was
  // last set from (seq: when its queueing began, so a late answer about an
  // older attempt doesn't undo a newer one's) and whether anyone was told: an
  // attempt with nobody to tell doesn't use that up. A plain number is a
  // record an older version kept: not known to have been told.
  permissionsSet(m, perm) {
    const chat = m.toEndpoint.id;
    const all = (this.s.permsUnapplied ??= {});
    const was = typeof all[chat] === "number" ? { since: all[chat], seq: 0, told: false } : all[chat];
    const seq = m.dispatch.queueing ?? Date.now();
    const newer = seq >= (was?.seq ?? 0);
    if (perm.applied) {
      if (!newer) return;
      // (kept, with no stretch open, while an older attempt may still answer)
      const older = this.s.messages.some((o) => o !== m && o.toEndpoint?.id === chat && OPEN_SEND.has(o.dispatch?.state) && (o.dispatch.queueing ?? 0) < seq);
      if (older) all[chat] = { since: null, seq, told: false };
      else delete all[chat];
      return;
    }
    const rec = newer ? { since: was?.since ?? Date.now(), seq, told: !!(was?.since && was.told) } : was;
    if (newer) all[chat] = rec;
    // told already in this stretch; an older attempt's answer after a newer
    // one could set them is still owed its own word
    if (newer && rec.told) return;
    const to = this.waitingOn(m);
    if (!to) return;
    const asked = perm.asked ?? {};
    this.note(
      to,
      `perms:${chat}:${m.id}`,
      `${m.kind === "review-request" ? "Review request" : "Message"} ${m.id} went to the ChatGPT chat ${chat}, but its permissions couldn't be set first: ${perm.why}. ` +
        `config.json asks for sandbox "${asked.sandbox}" with ${asked.approvalsReviewer === "user" ? "the user" : "ChatGPT's own reviewer"} answering its requests; ` +
        "what that chat actually runs with isn't known (it may be wider or narrower). Tell the user. The bridge tries again before each message, and says nothing more about this chat until they could be set.",
    );
    if (newer) rec.told = true;
    logEvent({ op: "permissions_not_applied", id: m.id, chat, why: perm.why });
  }

  // ----------------------------------------------------- no answer coming
  claudeRecoveryEligible(m, ignoreAttempt = false) {
    const e = m.toEndpoint;
    if (e?.app !== "claude" || m.readAt || m.wokenAt || m.dropped || m.settledAt || m.answeredAt || (!ignoreAttempt && m.desktopAttempt) || !SESSION.test(e.id)) return false;
    if (!["review-request", "review-result", "message", "failed"].includes(m.kind) || advisorLeftover(this.s, m)) return false;
    if (m.kind === "review-request" && !this.s.links[m.linkId]?.active) return false;
    if (m.kind === "message" && m.linkId && !this.s.links[m.linkId]?.active) return false;
    if (m.channel && !this.paired(m.fromEndpoint, e)) return false;
    return true;
  }

  // Includes replies and every-turn reviews, which have no foreground
  // reach check. Never start a turn for a settled or withdrawn request.
  recoverClaude(now) {
    if (this.activatingClaude || now < this.nextClaudeAttempt || !canCreateClaude()) return;
    for (const m of this.s.messages) {
      if (now - m.ts < 5000 || !this.claudeRecoveryEligible(m)) continue;
      const e = m.toEndpoint;
      if (!this.s.reviewerChats?.[`claude:${e.id}`]) continue;
      if ((this.claudeCooldown?.get(autoKey(e)) ?? 0) > now) continue;
      if (listenerAlive(e) || this.busy(e)) continue;
      const hostId = this.hostOf(e);
      if (!hostId) continue;
      const live = desktopProcess(e.id, hostId);
      const batch = pendingFor(this.s, e).filter((item) => this.claudeRecoveryEligible(item));
      if (!batch.includes(m)) continue;
      if (live?.ambiguous) {
        for (const item of batch) item.desktopAttempt = now;
        if (this.save() === true) {
          logEvent({ op: "claude-wake-failed", id: m.id, error: "Multiple live Claude Desktop processes match session." });
          const sender = m.fromEndpoint ?? this.s.links[m.linkId]?.primary;
          if (sender && !sameEndpoint(sender, e)) {
            this.note(sender, `${m.id}:desktop`, `Claude Desktop could not start delivery of ${m.id}: multiple live Claude Desktop processes match session ${e.id}. Close duplicate instances and open the chat.`);
            this.save();
          }
        } else {
          for (const item of batch) delete item.desktopAttempt;
        }
        continue;
      }
      if (live ? !idleChat(live) : readConfig().openClosedApps !== "always") continue;
      // One probe per pending batch, even across broker takeovers.
      this.activatingClaude = true;
      const done = () => this.retired || !!listenerAlive(e) || !pendingFor(this.s, e).some((item) => batch.includes(item) && this.claudeRecoveryEligible(item, true));
      // Do not rewrite state while the keyboard or locked screen prevents a wake.
      const claim = () => {
        if (done()) return false;
        for (const item of batch) item.desktopAttempt = now;
        if (this.save() === true) return true;
        for (const item of batch) delete item.desktopAttempt;
        return false;
      };
      activateClaude(e.id, hostId, done, { background: true, claim, allowOpen: readConfig().openClosedApps === "always" })
        .then(() => { this.claudeDelay = 0; })
        .catch((err) => {
          if (this.retired) return;
          if (err.deferred) {
            this.claudeDelay = Math.min(60_000, (this.claudeDelay || 2000) * 2);
            this.nextClaudeAttempt = Date.now() + this.claudeDelay;
            if (batch.some((item) => item.desktopAttempt === now)) {
              for (const item of batch) if (item.desktopAttempt === now) delete item.desktopAttempt;
              this.save();
            }
          } else if (!done() && (m.desktopAttempt === now || claim())) {
            this.claudeDelay = 0;
            this.claudeCooldown ??= new Map();
            this.claudeCooldown.set(autoKey(e), Date.now() + 60_000);
            logEvent({ op: "claude-wake-failed", id: m.id, error: err.message });
            const sender = m.fromEndpoint ?? this.s.links[m.linkId]?.primary;
            if (sender && !sameEndpoint(sender, e)) {
              this.note(sender, `${m.id}:desktop`, `Claude Desktop could not start delivery of ${m.id}. Open the chat and check its draft and permissions. The message is still pending.`);
              this.save();
            }
          }
        })
        .finally(() => { this.activatingClaude = false; });
      return;
    }
  }

  // A watched prompt's turn in its ChatGPT thread: checked early, then less
  // often, until it is settled or the deadline passes. The record lives in
  // state.json, so a new owner picks it up; a read never blocks the deadline,
  // and a read started by an owner that has since stepped down is dropped.
  watchTick() {
    // a state that couldn't be written: saved again, then what waited goes;
    // an image beside state.json that couldn't be removed: tried again (one
    // that couldn't be read at takeover: each save moves it aside first)
    if (this.unsaved) this.save();
    else if (this.pendingLeft) this.dropPending();
    const now = Date.now();
    // a message held for its chat's settings (see hold), due to be tried again
    // (or its time up)
    if (this.s.messages.some((m) => m.dispatch?.state === "held" && !m.dropped && now >= m.dispatch.retryAt && !this.settled(m))) this.dispatch();
    let changed = false;
    this.collectRuns(); // (and clears what an earlier owner left)
    // turn reviews held back (no reviewer yet, a usage limit) go once they can
    this.runJobs();
    // a review whose request is gone (an older version dropped it by age)
    // can't be answered: closed and said, so it holds nothing for good (the
    // next review of a turn, the key-moments Stop check)
    for (const l of Object.values(this.s.links)) {
      if (!l.active || l.mode !== "review" || !l.advisor) continue;
      if (this.s.messages.some((m) => m.linkId === l.id && m.kind === "review-request")) continue;
      Object.assign(l, { active: false, closedAt: now, decision: "failed" });
      delete l.turn;
      logEvent({ op: "review_lost", link: l.id });
      changed = true;
      // one reviewer of several: told with the others' answers (below)
      if (l.group) {
        l.failWhy = "its request is gone";
        continue;
      }
      this.note(
        l.primary,
        `lost:${l.id}`,
        l.everyTurn
          ? `Review ${l.id} of one of your turns can no longer be answered (its request is gone); the next review covers its changes.`
          : `Review ${l.id} can no longer be answered (its request is gone); ask again if it's still needed.`,
      );
    }
    if (this.recoverGroups()) changed = true;
    if (!this.retired && !this.unsaved && !this.pendingLeft) this.recoverClaude(now);
    for (const m of this.s.messages) {
      const link = this.s.links[m.linkId];
      const app = chatHost(m.toEndpoint?.app)?.listener;
      if (!link?.active || m.kind !== "review-request" || !app) continue;
      // a reviewer woken with a review, of any kind, that neither
      // answered nor ended its turn (the user stopped that turn: no Stop runs)
      // for as long as a ChatGPT reviewer gets: no answer is coming. Whoever
      // waits is told as for any failed review (a turn's review is sent again;
      // the next one waits for it)
      if (m.wokenAt && !m.answeredAt && !m.settledAt && now - m.wokenAt > deadlineMs()) {
        this.fail(m, `it was woken with it and gave no answer within ${Math.round(deadlineMs() / 3600_000)} hours`, { lateOk: true });
        changed = true;
        continue;
      }
      // A review not picked up within BUSY_MS while that chat isn't listening
      // or busy (a turn that ended without a Stop: the session closed, or the
      // user stopped it; or it never opened) is taken back, so a session
      // opened later isn't woken with a closed review, and whoever waits is
      // told. A policy, not proof the session is gone: a listener may be
      // handing it over right now (its ack not taken in yet), so the answer
      // is still taken (lateOk). (A turn's review waits for its reviewer by
      // design, with a note of its own: below.) Antigravity's one listener
      // says nothing about a single chat: there the time alone decides.
      const claude = m.toEndpoint.app === "claude";
      if (!link.everyTurn && m.unheardAt && !m.wokenAt && !m.readAt && now - m.unheardAt > BUSY_MS && !(claude && (listenerAlive(m.toEndpoint) || this.busy(m.toEndpoint)))) {
        const maybe = claude ? "the session may have closed, or its turn was stopped" : "Antigravity may be closed";
        // One reviewer of several: not taken back (a group takes no late
        // answer, and a listener may be handing it over right now): the
        // request stays deliverable, the review open, and the requester is
        // woken once to tell the user
        if (link.group) {
          if (!m.unheardWarned) {
            m.unheardWarned = now;
            const text =
              `The ${chatName(m.toEndpoint)}, one of the reviewers of ${link.group}, hasn't picked up its request ${m.id} in ${Math.round(BUSY_MS / 60_000)} minutes` +
              `${claude ? `, and isn't listening (${maybe})` : ` (${maybe})`}. Review ${link.group} stays open: the request reaches that ${claude ? "session" : "chat"} once it's open in ${app}, and all the answers still arrive together.`;
            this.post({ from: "bridge", toEndpoint: link.primary, kind: "unheard", linkId: link.group, text, about: m.id });
            changed = true;
          }
          continue;
        }
        this.fail(m, `it hasn't picked up the request in ${Math.round(BUSY_MS / 60_000)} minutes (${maybe})`, { lateOk: true });
        this.dropUndelivered(m, "never picked up");
        changed = true;
        continue;
      }
      // a turn review that waits on a Claude reviewer that isn't listening:
      // told once, as a note (it may only be busy with a long review)
      if (!link.everyTurn || m.readAt || m.unheardTold) continue;
      if (now - m.ts > WATCH.unheard && !listenerAlive(m.toEndpoint)) {
        m.unheardTold = now;
        const before = this.s.notes.length;
        this.note(
          link.primary,
          `auto:${autoKey(link.primary)}:unheard`,
          `Your reviewer, the ${chatName(m.toEndpoint)}, isn't listening right now: the reviews of your turns wait for it, and go to it once it is open in ${app}.`,
        );
        changed ||= this.s.notes.length !== before;
      }
    }
    for (const m of this.s.messages) {
      // a send whose outcome isn't known is always followed: a watch that
      // ended (or none, from an older version) is opened again, from when its
      // queueing began, its deadline kept
      if (m.dispatch?.state === "unconfirmed" && (!m.watch || m.watch.done)) {
        m.watch = { checks: 0, ...m.watch, clientId: m.dispatch.clientId, since: m.watch?.since ?? m.dispatch.queueing ?? m.dispatch.at, next: now, done: false };
        changed = true;
      }
      const w = m.watch;
      // (a message held for its chat's settings isn't in its thread: nothing
      // there is its turn yet)
      if (!w || w.done || !w.clientId || m.dispatch?.state === "held") continue;
      // (a lookup is two thread reads and the pause between them; each read
      // may take as long again to start its app-server)
      const reading = w.inFlight && now - w.inFlight < 4 * WATCH.read + WATCH.recheck + 1000;
      // what's left to know once it's answered, or of the bridge's own
      // notices: whether it got there, while that isn't known (its queueing
      // not answered yet: nothing to read for now)
      const d = m.dispatch;
      if ((this.settled(m) || !watched(m)) && d?.state !== "unconfirmed") {
        if (!OPEN_SEND.has(d?.state)) {
          w.done = true;
          changed = true;
        }
        continue;
      }
      // (one held before has its deadline from then, kept: see hold)
      const late = d?.state === "unconfirmed" && d.holdUntil ? now > d.holdUntil : now - Math.max(w.since, w.queuedAt ?? 0) > deadlineMs();
      if (late) {
        // past the deadline, counted from when it was last seen still in the
        // thread's queue: one more read decides, never the clock alone (a
        // machine that slept, an owner that was down)
        if (!reading) {
          w.inFlight = now;
          w.final = true;
          this.readTurn(m);
        }
      } else if (now >= w.next && !reading) {
        w.inFlight = now;
        this.readTurn(m);
      }
    }
    if (this.expireProvisional(now)) changed = true;
    if (changed && this.save() === true) this.dispatch();
  }

  claudeTaken(chat) {
    return (
      Object.values(this.s.links).some((l) => sameEndpoint(l.advisor, chat)) ||
      Object.values(this.s.auto ?? {}).some((e) => e?.on && reviewersOf(e).some((r) => sameEndpoint(r, chat)))
    );
  }

  claimProvisional(endpoint) {
    if (endpoint?.app === "claude" && this.s.provisional?.[endpoint.id]) delete this.s.provisional[endpoint.id];
  }

  // A Claude chat made for a request (see op_reviewer_chat) that no review
  // or auto mode took by the end of its retry time listens no more
  expireProvisional(now) {
    const due = Object.entries(this.s.provisional ?? {}).filter(([, at]) => now - at >= testNumber("RESERVATION_MS", CLAUDE_RESERVATION_MS));
    for (const [id] of due) {
      delete this.s.provisional[id];
      const chat = { app: "claude", id };
      if (!this.claudeTaken(chat) && this.s.desktopListeners) delete this.s.desktopListeners[id];
    }
    return due.length > 0;
  }

  async readTurn(m) {
    const w = m.watch;
    // what this read is for: an answer that comes back after its watch was
    // replaced, a later read started, or another attempt began (held, sent
    // again) is of no use
    const token = w.inFlight;
    const attempt = m.dispatch?.attempt;
    let r = null;
    let error = null;
    try {
      r = await this.lookup(m, w.clientId);
    } catch (e) {
      error = errText(e);
    }
    if (this.retired || w.done || m.watch !== w || w.inFlight !== token) return;
    w.inFlight = null;
    if (m.dispatch?.attempt !== attempt || m.dispatch?.state === "held") {
      w.final = false;
      return;
    }
    w.checks++;
    w.next = Date.now() + (w.checks === 1 ? WATCH.second - WATCH.first : WATCH.every);
    // the deadline's read: a request still waiting in the thread's queue goes
    // on waiting (it is sent nowhere else); anything else not over by now
    // gets no answer, unreadable included
    let final = w.final;
    w.final = false;
    if (!error && r?.state === "queued") w.queuedAt = Date.now();
    // a send whose outcome wasn't known: a trace of it confirms it. None is no
    // proof it never got there (only the latest turns are read): it stays so
    // until a later read, or the deadline, when it's told as not confirmed and
    // never sent again (a turn's review isn't sent again either)
    if (m.dispatch?.state === "unconfirmed") {
      if (!error && r.state !== "unknown") {
        this.delivered(m, r);
        // (the next message for that chat, if it waited for this one)
        setImmediate(() => !this.retired && this.dispatch());
        // the deadline that read was for was the delivery's: the answer's is
        // its own (from when the queueing began, or it was last seen queued)
        final = Date.now() - Math.max(w.since, w.queuedAt ?? 0) > deadlineMs();
      } else {
        if (final) {
          const why = "its delivery to the chat couldn't be confirmed";
          m.dispatch = { ...m.dispatch, state: "error", at: Date.now(), error: why };
          this.health(m, false, why, { note: !watched(m) });
          this.fail(m, why, { again: false });
          w.done = true;
          this.dispatch();
        }
        return this.save();
      }
    }
    // the rest is about the answer: none to wait for (answered, or the
    // bridge's own notice)
    if (this.settled(m) || !watched(m)) {
      w.done = true;
      return this.save();
    }
    // while its send is still being made or looked into (sending, checking:
    // dispatch and reconcile decide that), the deadline decides nothing yet
    if (["sending", "checking"].includes(m.dispatch?.state)) final = false;
    const pastDeadline = () => this.fail(m, `no answer was confirmed within ${Math.round(deadlineMs() / 3600_000)} hours`);
    // a turn still running in the desktop app reads as "interrupted" from
    // another process; only a turn with an end time is over
    // not known to be over (running, unreadable): the reviewer may be waiting
    // on an approval nobody sees. Not while it waits in the thread's queue:
    // a request to approve something then is another turn's
    if (!r?.completedAt && r?.state !== "queued")
      try {
        await this.checkApproval(m);
      } catch (e) {
        logEvent({ op: "approval-check", id: m.id, error: errText(e) });
      }
    if (error) {
      logEvent({ op: "watch", id: m.id, error });
      if (final) pastDeadline();
    } else if (!r.completedAt) {
      // not over yet: past the deadline, only a queued one waits on
      if (final && r.state !== "queued") pastDeadline();
    } else if (r.state === "failed" || r.state === "interrupted") {
      const e = r.error;
      this.fail(m, `its turn ${r.state === "failed" ? "failed" : "was interrupted (someone may have stopped it in the app)"}${e?.message ? `: ${e.message}` : ""}${e?.codexErrorInfo && typeof e.codexErrorInfo === "string" ? ` (${e.codexErrorInfo})` : ""}`, {
        unavailable: r.state === "failed" && UNAVAILABLE.test(`${e?.message ?? ""} ${typeof e?.codexErrorInfo === "string" ? e.codexErrorInfo : ""}`),
      });
    } else if (r.state === "completed") {
      if (m.kind === "review-request" && !this.settled(m)) this.fail(m, "the reviewer's turn ended without an answer");
      else w.done = true;
    }
    this.save();
  }

  // Done with: a review answered or no longer open, a message replied to
  settled(m) {
    if (m.failure) return true;
    if (m.kind === "review-request") return !!m.answeredAt || !this.s.links[m.linkId]?.active;
    return this.s.messages.some((r) => r.replyTo === m.id);
  }

  waitingOn(m) {
    return m.kind === "review-request" ? this.s.links[m.linkId]?.primary : m.fromEndpoint;
  }

  // Tell whoever waits on m that no answer is coming. Once per message; never
  // for an answered review, a replied message or the bridge's own notices (two
  // unavailable sides can't bounce them); a review's link closes, a plain
  // message's link stays as it is.
  // (lateOk: the reviewer may still answer; see takeLate)
  // (again: false, a turn's review isn't sent again: one whose delivery
  // couldn't be confirmed may be in the chat already)
  fail(m, why, { unavailable = false, lateOk = false, again: sendAgain = true } = {}) {
    const link = this.s.links[m.linkId];
    if (!watched(m) || this.settled(m)) return;
    let to = m.fromEndpoint;
    if (m.kind === "review-request") {
      Object.assign(link, { active: false, closedAt: Date.now(), decision: "failed" });
      // one reviewer of several: told with the others' answers, and a late
      // answer isn't taken (the requester asks all of them again)
      if (lateOk && !link.group) link.lateOk = true;
      to = link.primary;
    }
    m.failure = { at: Date.now(), why };
    if (m.watch) m.watch.done = true;
    if (m.kind === "review-request") this.retireLinkWaits(m.linkId, "failed");
    else this.retireWaiting(m.id, "failed");
    if (!to) return;
    if (m.kind === "review-request" && link.group) {
      link.failWhy = why;
      this.settleGroup(link.group);
      logEvent({ op: "failed", id: m.id, why, group: link.group });
      return;
    }
    const who = `The ${this.fullName(m.toEndpoint)}`;
    const what = m.kind === "review-request" ? "review result" : "reply";
    const text = `${who} can't answer ${m.id}: ${why}. No ${what} was received.`;
    const review = m.kind === "review-request";
    // a turn auto mode reviewed on its own: a note, not a wake, so a failing
    // reviewer can't start a turn that is reviewed (and fails) again. The
    // next turn is reviewed as usual.
    // the request that only bound auto mode's reviewer: nothing to send again
    // or tell (the reviewer is bound already)
    if (link?.everyTurn && review && link.bind) {
      logEvent({ op: "failed", id: m.id, why, bind: true });
      return;
    }
    if (link?.everyTurn && review) {
      // the same turn's review is sent again once the reviewer can answer (at
      // ChatGPT's usage limit it waits for the reset), a few times at most;
      // the chat isn't woken and no fix round is used up
      const entry = this.s.auto?.[autoKey(link.primary)];
      // one note per turn while it is sent again (not one per try), one when it's left
      const turnKey = `auto:${autoKey(link.primary)}:retry:${link.turn?.endAt ?? link.id}`;
      const tries = (link.turn?.tries ?? 1) + (unavailable ? 0 : 1);
      const waits = (link.turn?.waits ?? 0) + (unavailable ? 1 : 0);
      const live = link.turn && entry?.on && entry.everyTurn && entry.since === link.autoSince;
      const tooLong = waits > turnWaits();
      const again = live && sendAgain && tries <= TURN_TRIES && !tooLong;
      const job = live && { ...link.turn, id: "j" + ++this.s.seq, tries, waits, retry: link.id };
      if (again) {
        (entry.jobs ??= []).unshift({ ...job, waitUntil: Date.now() + (unavailable ? backoff(waits) : retryUnit()) });
        setImmediate(() => this.runJobs());
      }
      // unavailable for too long: set aside, kept, out of the way of later turns
      const parked = live && unavailable && tooLong;
      if (parked) (entry.parked ??= []).push(job);
      if (again || parked) this.capWaiting(entry, to);
      delete link.turn; // the queued try has it now, or it isn't sent again
      this.dropWaitingNote(link.id);
      this.note(
        to,
        `${turnKey}:${again ? "again" : "left"}`,
        `${text} It was the review of one of your turns: ` +
          (again
            ? "it is sent again once the reviewer can answer."
            : parked
              ? "the reviewer has been unavailable for too long, so it is set aside and kept: it goes once the reviewer answers again, or once auto mode has another (bridge_auto with new_reviewer, if that chat is gone). Later turns are sent as usual."
              : "it isn't sent again; later turns are reviewed as usual."),
      );
      logEvent({ op: "failed", id: m.id, why, everyTurn: true, ...(again && { again: tries }), ...(unavailable && { unavailable: true }) });
      return;
    }
    // a plain message that got no reply, told to a chat in every-turn auto
    // mode: a note too, not a wake (a review it asked for itself still wakes
    // it, with how to ask again)
    if (m.kind === "message" && this.everyTurn(to)) {
      this.note(to, `${m.id}:failed`, text);
      logEvent({ op: "failed", id: m.id, why, note: true });
      return;
    }
    this.post({
      from: "bridge",
      toEndpoint: to,
      kind: "failed",
      linkId: m.linkId,
      text,
      about: m.id,
      retry: review ? link.id : undefined,
      // still the auto mode session the review was asked in
      auto: review && link.autoSince != null && link.autoSince === this.autoSession(link.primary) ? true : undefined,
      retried: review && link.retry ? true : undefined,
    });
    logEvent({ op: "failed", id: m.id, why });
  }

  // Delivery outcome per link; failures reach the chat that is waiting on it
  // with its next prompt (unless it is woken with a notice instead)
  health(m, ok, error, { note = true } = {}) {
    const link = this.s.links[m.linkId];
    // a message through auto mode's pairing (no link): its sender is told
    if (!link) {
      if (!ok && note && m.channel)
        this.note(m.fromEndpoint, `${m.id}:delivery`, `Couldn't hand message ${m.id} to the ChatGPT thread ${m.toEndpoint.id}: ${error}. Is ChatGPT Desktop installed and signed in?`);
      return;
    }
    link.health = { at: Date.now(), ok, ...(error && { error, message: m.id }) };
    if (ok || !note) return;
    const waiting = m.kind === "review-request" ? link.primary : link.advisor;
    this.bridgeNote(link, waiting, `delivery:${m.kind}`, `Couldn't hand ${m.kind} ${m.id} to the ChatGPT thread ${m.toEndpoint.id}: ${error}. Is ChatGPT Desktop installed and signed in?`);
  }

  // Status notes from the bridge itself, shown with the chat's next prompt;
  // one per key until delivered
  bridgeNote(link, to, key, text) {
    if (!to) return;
    const fullKey = `${link.id}:${key}`;
    if (this.s.notes.some((n) => n.key === fullKey && !n.deliveredAt)) return;
    this.s.notes.push({ id: "n" + ++this.s.seq, linkId: link.id, to, kind: "bridge", key: fullKey, text, at: Date.now(), deliveredAt: null });
  }

  op_status({ endpoint } = {}) {
    const s = this.s;
    const mine = (l) => !endpoint || onLink(l, endpoint);
    // open links, and the few that closed in the last hour (a review that
    // was just answered); older ones are only counted
    const all = Object.values(s.links).filter(mine);
    const open = all.filter((l) => l.active);
    // the ChatGPT chats this chat has to do with: itself, the other side of
    // its links, and its auto mode's pairing (asked for no chat: all of them)
    const concerns = (chat) => !endpoint || sameEndpoint(chat, endpoint) || pairedIn(s, endpoint, chat) || all.some((l) => onLink(l, chat));
    // (since when each chat's permissions aren't known, as a time)
    const unapplied = Object.entries(s.permsUnapplied ?? {})
      .map(([id, r]) => [id, typeof r === "number" ? r : r?.since])
      .filter(([id, since]) => since && concerns({ app: "openai", id }));
    const recent = all
      .filter((l) => !l.active && Date.now() - (l.closedAt ?? l.createdAt) < STATUS_RECENT.ms)
      .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
      .slice(0, STATUS_RECENT.count);
    return {
      messages: s.messages.length,
      unread: Object.fromEntries(SIDES.map((x) => [x, s.messages.filter((m) => m.to === x && !m.readAt).length])),
      olderLinks: all.length - open.length - recent.length,
      links: [...open, ...recent]
        .map(({ advisories, request, reqPaths, askedPaths, turn, ...l }) => ({
          ...l,
          advisories: advisories?.length ?? 0,
          lastAdvice: advisories?.at(-1) ?? null,
          // Claude endpoints need a live listener hook to be woken
          listening: Object.fromEntries(["primary", "advisor"].filter((r) => chatHost(l[r]?.app)?.listener).map((r) => [r, !!listenerAlive(l[r])])),
          // where each side was last seen calling from: an observation, not
          // who has it open now (that isn't known)
          lastSeen: Object.fromEntries(["primary", "advisor"].filter((r) => l[r]).map((r) => [r, s.endpoints?.[autoKey(l[r])]?.seen ?? null])),
        })),
      pendingNotes: s.notes.filter((n) => !n.deliveredAt && (!endpoint || sameEndpoint(n.to, endpoint))).length,
      // the last observed failure of each chat this one is linked with
      lastFailures: Object.fromEntries(
        Object.values(s.links)
          .filter((l) => l.active && mine(l))
          .flatMap((l) => [l.primary, l.advisor])
          .filter((e) => e && !sameEndpoint(e, endpoint) && s.endpoints?.[autoKey(e)]?.lastFailure)
          .map((e) => [autoKey(e), s.endpoints[autoKey(e)].lastFailure]),
      ),
      // ChatGPT chats the bridge made whose permissions couldn't be set before
      // the last message (another process had them open), with since when
      ...(unapplied.length && { permissionsNotApplied: Object.fromEntries(unapplied) }),
      // auto mode, without the turns' own texts
      ...(endpoint &&
        s.auto?.[autoKey(endpoint)] && {
          auto: autoView(s.auto[autoKey(endpoint)]),
        }),
      // how often its auto mode setting has changed (see bumpAuto)
      ...(endpoint && { autoRev: s.autoRev?.[autoKey(endpoint)] ?? 0 }),
      // state.json couldn't be replaced lately: since when, and whether the
      // state is kept beside it (nothing is sent, and the hooks act on
      // nothing, until it's written)
      ...(this.unsaved && { unsaved: { since: this.unsaved.at, kept: this.unsaved.durable ? "beside state.json" : "not at all" } }),
      // the state as kept couldn't be read when this owner took over (a file
      // in use): since when, which, and why. Nothing is taken on or sent, and
      // what this shows is older, until it can be read
      ...(this.stateWait && { stateUnread: this.stateWait }),
    };
  }

  // Each change to a chat's auto mode setting (on, off, its reviewer) counts,
  // even with no entry or one that is off: a setting made from what was read
  // before a slow step (making the reviewer chat) is refused if it moved
  bumpAuto(key) {
    this.s.autoRev = { ...(this.s.autoRev ?? {}), [key]: (this.s.autoRev?.[key] ?? 0) + 1 };
  }

  // ------------------------------------------------------------ auto mode
  // Per chat: on/off, the reviewer it keeps using (a chat in any app), and
  // per path the content last approved and the commit to compare from. A
  // path enters when auto mode is turned on (the chat's folder, as it is then)
  // or when a review names it.

  op_auto_set({ endpoint, on, reviewer, model, effort, paths, extraPaths, everyTurn, joinReviewer, extra, expect }) {
    if (!endpoint?.app || !endpoint?.id) throw new Error("this chat is unknown");
    if (on) this.notBeingDeleted(reviewer, ...(extra ?? []).map((x) => x.endpoint));
    const key = autoKey(endpoint);
    // made from a setting read before: refused if it changed since
    if (expect !== undefined && (this.s.autoRev?.[key] ?? 0) !== expect) return { stale: true };
    const prevOn = this.s.auto?.[key]?.on ? this.s.auto[key] : null;
    // shortcut: a turn's review has one reviewer; extra reviewers are for the
    // reviews the agent asks for, until runJobs sends a turn to several
    if (on && (everyTurn ?? prevOn?.everyTurn) && (extra ?? prevOn?.extra ?? []).length)
      throw new Error("extra reviewers work with the reviews the agent asks for, not with every turn reviewed on its own");
    if (on && (everyTurn ?? prevOn?.everyTurn)) {
      const refusal = chatHost(endpoint.app)?.everyTurnRefusal;
      if (refusal) throw new Error(refusal);
      noTurnReviews(reviewer !== undefined ? reviewer : reviewerOf(prevOn));
    }
    // one chat can't take two of its reviewer places
    if (on) {
      const all = [reviewer !== undefined ? reviewer : reviewerOf(prevOn), ...(extra ?? prevOn?.extra ?? []).map((x) => x.endpoint)].filter(Boolean);
      noSelfReview(endpoint, all);
      if (hasRepeat(all)) throw new Error("the same chat can't take two of auto mode's reviewer places");
    }
    this.bumpAuto(key);
    if (!on) {
      // turns still waiting for their review go with it, and the reviews of
      // its turns still open close: one not handed to the reviewer yet is
      // never sent, and an answer to one that was is refused
      if (this.s.auto?.[key]) Object.assign(this.s.auto[key], { on: false, jobs: [], parked: [], turn: null });
      for (const l of Object.values(this.s.links)) {
        if (!l.active || !l.everyTurn || !sameEndpoint(l.primary, endpoint)) continue;
        Object.assign(l, { active: false, closedAt: Date.now() });
        delete l.turn;
        delete l.request;
        for (const m of this.s.messages)
          if (m.linkId === l.id && m.kind === "review-request") this.dropUndelivered(m, "auto mode turned off");
        this.retireLinkWaits(l.id, "auto mode turned off");
      }
      this.retireChatWaits(endpoint, "auto mode turned off");
      return { on: false };
    }
    const prev = this.s.auto?.[key];
    // turned on again after it was off: a fresh start, with a new reviewer
    // chat (unless one is named) and the paths as they are now. While on, the
    // same entry is changed in place, so a turn's review being put together
    // sees what changed meanwhile.
    const entry = prev?.on ? prev : { paths: {}, turns: 0, on: true, since: Date.now(), reviewer: null, generation: 0 };
    // codes from an earlier session's first review can't bind this one: closed
    if (!prev?.on)
      for (const l of Object.values(this.s.links))
        if (l.active && l.autoReviewer && !l.advisor && sameEndpoint(l.primary, endpoint)) {
          if (l.group) this.closeGroup(l.group, "auto mode was turned on again");
          Object.assign(l, { active: false, closedAt: Date.now() });
          delete l.request;
          if (!l.bind)
            this.note(endpoint, `${l.id}:closed`, `Review ${l.id} was waiting for a chat to join with its code; it was closed when auto mode was turned on again, and no answer is coming. Ask again if it's still needed.`);
        }
    if (reviewer !== undefined) {
      const changed = !sameEndpoint(reviewerOf(entry), reviewer);
      entry.reviewer = reviewer;
      if (changed) this.unpark(entry); // another reviewer, or none yet: it waits for the next
    }
    // every turn reviewed on its own, or the agent asks at key moments; what
    // was approved stays when it switches
    if (everyTurn !== undefined && !!everyTurn !== !!entry.everyTurn) {
      entry.everyTurn = !!everyTurn;
      // the turn it is switched on in, with what each path holds (see queueTurn)
      if (everyTurn) entry.startUnseen = Object.fromEntries((paths ?? []).map((p) => [p.path, p.fp ?? null]));
      else delete entry.startUnseen;
      Object.assign(entry, { jobs: [], parked: [], turn: null, rounds: 0, stopped: false, chain: null });
    }
    if (model !== undefined) entry.model = model;
    if (effort !== undefined) entry.effort = effort;
    // its reviewer is the chat that joins with a code, in any app, instead
    // of a ChatGPT chat the bridge makes (from Claude; from ChatGPT it always is)
    if (joinReviewer !== undefined) entry.joinReviewer = !!joinReviewer;
    // the extra reviewers each review also goes to (a review is approved only
    // once all approve): a chat named, or one made or joined at the first review
    if (extra !== undefined)
      // each place gets its own id: a code or a chat made for a place that
      // was replaced since can't take the new one
      entry.extra = extra.map((x) => ({ slot: `x${++this.s.seq}`, endpoint: x.endpoint ?? null, joinReviewer: !!x.joinReviewer, model: x.model ?? null, effort: x.effort ?? null }));
    if (endpoint.app === "claude" && extraPaths !== undefined) {
      entry.extraPaths = entry.everyTurn ? extraPaths : [...new Set([...(entry.extraPaths ?? []), ...extraPaths])];
    }
    // paths named when turning it on start from their state at that moment
    for (const p of paths ?? []) entry.paths[p.path] ??= { approved: p.fp, base: p.head ?? null };
    this.s.auto = { ...(this.s.auto ?? {}), [key]: entry };
    this.claimProvisional(reviewerOf(entry));
    for (const x of entry.extra ?? []) this.claimProvisional(x.endpoint);
    this.retireChatWaits(endpoint, "reviewer changed");
    return autoView(entry);
  }

  // the reviewer chat auto mode keeps using, once the bridge has made it, and
  // the model and effort it was made with if auto mode wasn't given them
  // (`vacant`: only into a place still without a chat, as when the review
  // that made it started: one chosen meanwhile stays)
  op_auto_reviewer({ endpoint, reviewer, model, effort, vacant }) {
    this.notBeingDeleted(reviewer);
    const entry = this.s.auto?.[autoKey(endpoint)];
    if (!entry?.on) return { ok: true };
    if (vacant && reviewerOf(entry)) return { ok: true, stale: true };
    noSelfReview(endpoint, [reviewer]);
    if (entry.everyTurn) noTurnReviews(reviewer);
    entry.reviewer = reviewer;
    this.claimProvisional(reviewer);
    this.bumpAuto(autoKey(endpoint));
    this.unpark(entry);
    if (model && entry.model == null) entry.model = model;
    if (effort && entry.effort == null) entry.effort = effort;
    return { ok: true };
  }

  // the same for one of its extra reviewers (by its place's id): not for a
  // place replaced meanwhile, or one that has its chat already
  op_auto_extra({ endpoint, slot, reviewer, model }) {
    this.notBeingDeleted(reviewer);
    const x = this.s.auto?.[autoKey(endpoint)]?.on ? this.s.auto[autoKey(endpoint)].extra?.find((e) => e.slot === slot) : null;
    if (!x || x.endpoint) return { ok: true, stale: true };
    noSelfReview(endpoint, [reviewer]);
    x.endpoint = reviewer;
    this.claimProvisional(reviewer);
    if (model && x.model == null) x.model = model;
    this.bumpAuto(autoKey(endpoint));
    return { ok: true };
  }

  // A path first named in a review enters at the commit it is on: work
  // committed there before is the requester's to name
  registerPaths(endpoint, reqPaths, tracked) {
    const entry = this.s.auto?.[autoKey(endpoint)];
    if (!entry?.on) return;
    for (const p of reqPaths ?? []) entry.paths[p.path] ??= { approved: null, base: tracked?.[p.path]?.base ?? p.head ?? null };
  }

  approvePaths(link) {
    const entry = this.s.auto?.[autoKey(link.primary)];
    // a late answer to a review asked before auto mode was turned off and on
    // again doesn't touch the new session's paths
    if (!entry?.on || link.autoSince !== entry.since) return;
    for (const p of link.reqPaths ?? []) {
      // content changed while the review ran, or couldn't be read: nothing new is approved
      if (!p.fp) continue;
      // an approval that comes late (see takeLate) doesn't undo one of a
      // review asked for after it
      // (by the link's number, which only grows, whatever the clock does)
      const asked = Number(String(link.id).replace(/\D/g, "")) || 0;
      if ((entry.paths[p.path]?.approvedBy ?? 0) > asked) continue;
      entry.paths[p.path] = { approved: p.fp, base: p.head ?? entry.paths[p.path]?.base ?? null, approvedBy: asked };
    }
  }

  // Turns set aside while the reviewer was unavailable for too long go back
  // in front of the queue, with their waits counted afresh: the reviewer has
  // answered again, or auto mode has another
  unpark(entry) {
    if (!entry?.parked?.length) return;
    entry.jobs = [...entry.parked.map(({ waitUntil, ...j }) => ({ ...j, waits: 0 })), ...(entry.jobs ?? [])];
    entry.parked = [];
    this.capWaiting(entry);
    setImmediate(() => this.runJobs());
  }

  // this chat's auto mode, if it is on and reviews every turn
  everyTurn(endpoint) {
    const e = endpoint && this.s.auto?.[autoKey(endpoint)];
    return e?.on && e.everyTurn ? e : null;
  }

  // Why a chat's turn reviews wait (no reviewer, ChatGPT closed, its usage
  // limit), told once per wait: again only after a review has gone out since,
  // not with every prompt meanwhile. `entry` keeps the mark: an auto mode
  // entry, or a message held for its chat (see dispatch), with its own note
  // key. true when told now.
  tellWaitOnce(entry, to, kind, text, key = `auto:${autoKey(to)}:${kind}`) {
    if (entry.told?.[kind]) return false;
    (entry.told ??= {})[kind] = Date.now();
    this.note(to, key, text);
    return true;
  }

  // A note for a chat, with its next prompt and without waking it; one per
  // key until delivered. Every-turn mode tells its chat everything this way
  // except a review that requests changes (kind "review": from the reviewer).
  note(to, key, text, kind = "bridge") {
    if (!to || this.s.notes.some((n) => n.key === key && !n.deliveredAt)) return;
    this.s.notes.push({ id: "n" + ++this.s.seq, linkId: null, to, kind, key, text, at: Date.now(), deliveredAt: null });
  }

  // A prompt of an every-turn chat. The user's own starts a new generation:
  // the fix loop's count starts over, a stop is lifted, and answers about
  // older turns become notes. One typed while the turn runs joins its task.
  // The app's own notices, the bridge's deliveries and the Stop check's own
  // words aren't the user's (`own`).
  everyTurnPrompt(entry, { turnId, prompt, own, at }) {
    const t = entry.turn;
    if (turnId && t?.turnId === turnId) {
      if (!own) t.text = [t.text, `${MID_TURN}\n${prompt}`].filter(Boolean).join("\n\n").slice(0, MAX_PROMPT);
      return true;
    }
    delete entry.startUnseen;
    // when the turn started is the hook's time, not when this ran
    entry.turn = { turnId: turnId ?? null, text: own ? null : prompt.slice(0, MAX_PROMPT), at: at ?? Date.now() };
    if (!own) Object.assign(entry, { generation: (entry.generation ?? 0) + 1, rounds: 0, stopped: false, chain: null, lastRejected: null });
    return false;
  }

  // A turn of an every-turn chat ended: its review is put together and sent
  // in the background, in order, and the job stays in state until then (see
  // runJobs). Not while the fix loop is stopped at its cap.
  queueTurn(entry, endpoint, { turnId, lastMessage, cwd, scope, visited, scopeUncertain, base, snap, ends, at, more }) {
    const t = entry.turn && (!entry.turn.turnId || !turnId || entry.turn.turnId === turnId) ? entry.turn : null;
    entry.turn = null;
    // its prompt came before every turn was reviewed: who started it, and what
    // it changed until then, isn't known
    const startUnseen = t ? null : entry.startUnseen;
    delete entry.startUnseen;
    const since = t?.at ?? entry.lastEnd ?? entry.since ?? 0;
    entry.lastEnd = Date.now();
    if (entry.stopped) {
      logEvent({ op: "turn_not_reviewed", endpoint, why: "stopped" });
      return null;
    }
    // a turn in which this chat answered a review was its work as a reviewer:
    // not reviewed itself, so two chats reviewing each other can't go round.
    // Not the fix turn of its own loop, though (woken with its own "changes
    // requested" and the other chat's request together): that one is reviewed.
    const fix = this.fixes(entry, at ?? Date.now(), entry.generation ?? 0);
    if (!fix && this.s.messages.some((m) => m.kind === "review-request" && sameEndpoint(m.toEndpoint, endpoint) && m.answeredAt >= since)) {
      logEvent({ op: "turn_not_reviewed", endpoint, why: "answered a review" });
      return null;
    }
    const job = {
      id: "j" + ++this.s.seq,
      endpoint,
      turnId: turnId ?? null,
      generation: entry.generation ?? 0,
      startedAt: t?.at ?? null,
      ...(startUnseen && { startUnseen }),
      at: Date.now(),
      prompt: t?.text ?? null,
      lastMessage: String(lastMessage ?? "").slice(0, MAX_ANSWER),
      cwd: cwd ?? null,
      base: base ?? null,
      snap: snap ?? null,
      visited: visited ?? null,
      ...(scopeUncertain && { scopeUncertain: true }),
      ends: ends ?? null,
      // the paths tracked at the turn's end: coverage needs each one's end
      ...(endpoint.app === "claude"
        ? { scope: scope ?? claudeTurnPaths(cwd, entry) }
        : { tracked: Object.keys(entry.paths ?? {}) }),
      endAt: at ?? null,
      // the Stop hook sends the facts that take time (the end snapshot, what
      // each path holds) right after: a short wait for them, then the review
      // goes without them
      ...(more && { factsDue: Date.now() + WATCH.read }),
    };
    const early = at != null && entry.facts?.[at];
    if (early) {
      Object.assign(job, { snap: early.snap ?? null, snapshots: early.snapshots ?? null, ends: early.ends ?? null, factsDue: 0 });
      delete entry.facts[at];
    }
    (entry.jobs ??= []).push(job);
    logEvent({ op: "turn_queued", job: job.id, endpoint });
    // a new turn: ChatGPT may be open now, looked at again at once
    delete entry.closedLooks;
    if (entry.jobs[0].waitWhy === "closed") {
      delete entry.jobs[0].waitUntil;
      delete entry.jobs[0].waitWhy;
    }
    this.capWaiting(entry, endpoint);
    setImmediate(() => this.runJobs());
    return job;
  }

  // At most MAX_WAITING of a chat's turns wait (set aside ones included),
  // wherever one is put in line (a new turn, a retry, one set aside or taken
  // back): the oldest waiting go, set aside ones first, never the first in
  // line (it may be being sent); said once
  capWaiting(entry, endpoint = entry.jobs?.[0]?.endpoint ?? entry.parked?.[0]?.endpoint) {
    const over = (entry.jobs?.length ?? 0) + (entry.parked?.length ?? 0) - MAX_WAITING;
    if (over <= 0) return;
    const gone = [...(entry.parked ?? []).splice(0, over)];
    gone.push(...(entry.jobs ?? []).splice(1, over - gone.length));
    if (endpoint)
      this.note(
        endpoint,
        `auto:${autoKey(endpoint)}:dropped`,
        `More than ${MAX_WAITING} of your turns were waiting for their review, so the oldest waiting ones won't be reviewed on their own; the next review of the same folder covers their changes.`,
      );
    logEvent({ op: "turns_dropped", endpoint, jobs: gone.map((j) => j.id) });
  }

  // Puts together and sends the turn reviews that wait: each chat's in order,
  // chats side by side (one slow chat doesn't hold up the others). After a
  // turn ends, after an answer and on every watch tick, so one held back (no
  // reviewer yet, ChatGPT's usage limit, ChatGPT closed, a review still out)
  // goes as soon as it can, without waiting for another turn. A job leaves
  // the queue once its review is sent, once it turns out to need none, or
  // once it can't be sent at all (said so).
  runJobs() {
    if (this.retired) return;
    this.jobsBusy ??= new Set();
    for (const [key, entry] of Object.entries(this.s.auto ?? {})) {
      if (!entry?.on || !entry.everyTurn || !entry.jobs?.length || this.jobsBusy.has(key)) continue;
      this.jobsBusy.add(key);
      this.runChat(key, entry).finally(() => this.jobsBusy.delete(key));
    }
  }

  async runChat(key, entry) {
    const notes = this.s.notes.length;
    try {
      while (!this.retired && entry.on && entry.everyTurn && entry.jobs?.length) {
        const job = entry.jobs[0];
        const done = await this.runJob(key, entry, job);
        if (this.retired || entry.jobs?.[0] !== job || !done) break;
        entry.jobs.shift();
        this.save();
        this.dispatch(); // a review for a ChatGPT reviewer goes now, not with the next op
      }
      // what a held-back job told its chat is on disk for the hooks
      if (!this.retired && this.s.notes.length !== notes) this.save();
    } catch (e) {
      logEvent({ op: "turn_jobs", key, error: errText(e) });
    }
  }

  // ChatGPT's usage limits, read once for all chats a while (each read
  // starts an app-server); null when they can't be read
  chatgptLimits() {
    if (!this.limitsRead || Date.now() - this.limitsRead.at > WATCH.limits)
      this.limitsRead = {
        at: Date.now(),
        p: import("./codex.mjs").then(({ readLimits }) => readLimits()).catch(() => null),
      };
    return this.limitsRead.p;
  }

  // Is ChatGPT Desktop running? Checked at most every few seconds (a check
  // spawns a process; on Windows a slow one); null when it can't be told
  chatgptOpen() {
    if (!this.openRead || Date.now() - this.openRead.at > Math.min(15_000, WATCH.limits)) this.openRead = { at: Date.now(), p: chatgptRunningAsync().catch(() => null) };
    return this.openRead.p;
  }

  // From the Stop hook, after its turn_end: the snapshot of the turn's end and
  // what each tracked path held then, for the job of the turn that ended at
  // `at` (kept a while if they come in first)
  op_turn_facts({ endpoint, at, snap, snapshots, ends }) {
    const entry = this.everyTurn(endpoint);
    if (!entry || at == null) return { skipped: true };
    const job = (entry.jobs ?? []).find((j) => j.endAt === at);
    if (job) {
      Object.assign(job, { snap: snap ?? null, snapshots: snapshots ?? null, ends: ends ?? null, factsDue: 0 });
      setImmediate(() => this.runJobs());
      return { ok: true };
    }
    const now = Date.now();
    entry.facts = Object.fromEntries(Object.entries(entry.facts ?? {}).filter(([, f]) => now - f.ts < 10 * 60_000));
    entry.facts[at] = { snap: snap ?? null, snapshots: snapshots ?? null, ends: ends ?? null, ts: now };
    return { ok: true, early: true };
  }

  // One job: true once it is finished with, false to try again later. After
  // each wait it checks the entry as it is now: the same auto session, still
  // every turn, the job still first, the same reviewer.
  async runJob(key, entry, job) {
    const to = job.endpoint;
    const since = entry.since;
    const stoppedHere = () => entry.stopped && job.generation === (entry.generation ?? 0);
    // the loop stopped at its cap: that generation's turns aren't reviewed
    if (stoppedHere()) {
      logEvent({ op: "turn_not_reviewed", job: job.id, why: "stopped" });
      return true;
    }
    // (as the Stop hook found each path, whatever happened since: one it had
    // no time for isn't known to be unchanged)
    const could = [...(job.scope ?? job.tracked ?? []), ...Object.keys(job.visited ?? {})];
    if (job.startUnseen && !job.scopeUncertain && could.length && could.every((p) => job.ends?.[p] && job.ends[p] === job.startUnseen[p])) {
      logEvent({ op: "turn_not_reviewed", job: job.id, why: "nothing changed since it was turned on" });
      return true;
    }
    const reviewer = reviewerOf(entry);
    if (!reviewer) {
      // how to get one: the code still waiting for it, else a new one
      const code = Object.values(this.s.links).find((l) => l.active && l.autoReviewer && !l.advisor && l.joinCode && sameEndpoint(l.primary, to) && l.autoSince === since)?.joinCode;
      this.tellWaitOnce(
        entry,
        to,
        code ? `no-reviewer:${code}` : "no-reviewer",
        "Auto mode reviews every turn, but it has no reviewer yet, so the reviews of your turns wait for one: " +
          (code
            ? `the chat that joins with code ${code} becomes it (the user pastes "join the agent-review-bridge link with code ${code}" there).`
            : "call bridge_auto with on and every_turn again; it makes a new reviewer chat, or gives a join code for one."),
      );
      return false;
    }
    if (job.waitUntil && Date.now() < job.waitUntil) return false;
    if (job.factsDue && Date.now() < job.factsDue) return false;
    // whether to wake ChatGPT Desktop isn't known (config.json unusable,
    // nothing valid read before): dispatch would hold the request, so no
    // review is started, and the chat is told why (not, later, that its
    // reviewer hasn't answered). Looked at again each tick.
    const cfg = reviewer.app === "openai" ? readConfig() : null;
    if (cfg) {
      if (cfg.codexWake === null) {
        this.tellWaitOnce(entry, to, "codex-wake", `The reviews of your turns wait: ${wakeUnknown(cfg.error)}. Ask the user to fix config.json; they are sent once it can be read.`);
        return false;
      }
    }
    // one review of this chat's turns out to its reviewer at a time: the next
    // waits for its answer, so that reviewer's queue never holds more than one
    // of them (one still out to a reviewer it no longer has doesn't count).
    // Held a while: said once per review (a Claude reviewer that hasn't read
    // it yet isn't listening: that has a note of its own; one that read it
    // and stopped is told here)
    const out = Object.values(this.s.links).find((l) => l.active && l.everyTurn && !l.bind && sameEndpoint(l.primary, to) && sameEndpoint(l.advisor, reviewer));
    const asked = out && this.s.messages.find((m) => m.linkId === out.id && m.kind === "review-request");
    if (out && !asked) {
      // its request is gone (an older version dropped it by age): no answer
      // can come, so it doesn't hold the next ones; they cover its changes
      Object.assign(out, { active: false, closedAt: Date.now(), decision: "failed" });
      delete out.turn;
      logEvent({ op: "turn_review_lost", link: out.id });
      this.note(to, `auto:${key}:lost:${out.id}`, `Review ${out.id} of one of your turns can no longer be answered (its request is gone); the next review covers its changes.`);
    } else if (out) {
      if (!out.heldTold && Date.now() - out.createdAt > WATCH.unheard && (!chatHost(reviewer.app)?.listener || asked?.readAt)) {
        out.heldTold = Date.now();
        this.note(
          to,
          `auto:${key}:held:${out.id}`,
          `The reviews of your turns wait: your reviewer hasn't answered review ${out.id} yet (sent ${new Date(out.createdAt).toLocaleString()}), and they go to it one at a time.`,
        );
      }
      return false;
    }
    // ChatGPT closed: delivering would open it, so the review waits unless
    // the user said to open closed apps (a Claude reviewer that isn't
    // listening isn't opened either: it gets the request once it's open).
    // Looked at again later each time, until a new turn or it's open. With
    // codexWake "never" delivering opens nothing: ChatGPT Desktop being
    // closed is how the Codex CLI is used, and the review goes to the queue.
    // That choice, from the one read above, is kept with the request
    // (noWake): a setting changed while this waits below doesn't wake it
    // unasked (see post)
    const noWake = !!cfg && !codexWakes(cfg.codexWake);
    if (cfg && !noWake && cfg.openClosedApps !== "always") {
      const open = await this.chatgptOpen();
      if (!this.liveJob(key, entry, job, since, reviewer)) return false;
      if (open === false) {
        entry.closedLooks = (entry.closedLooks ?? 0) + 1;
        const wait = Math.min(WATCH.closedMax, WATCH.closed * 2 ** (entry.closedLooks - 1));
        job.waitUntil = Date.now() + wait;
        job.waitWhy = "closed";
        logEvent({ op: "turn_wait_closed", job: job.id, ms: wait });
        this.tellWaitOnce(entry, to, "closed", "The reviews of your turns wait: ChatGPT Desktop is closed. They are sent within a couple of minutes once it's open, or with your next turn (or tell the bridge to always open closed apps).");
        return false;
      }
      if (open) delete entry.closedLooks;
    }
    // (past the closed check, or none applies: its wait, if any, was another's)
    delete job.waitWhy;
    if (reviewer.app === "openai") {
      // unknown limits don't hold it back
      const limits = await this.chatgptLimits();
      if (!this.liveJob(key, entry, job, since, reviewer)) return false;
      if (limits?.blocked) {
        job.waitUntil = limits.resetsAt ?? Date.now() + 5 * WATCH.every;
        delete job.waitWhy;
        const until = limits.resetsAt ? ` until ${new Date(limits.resetsAt).toLocaleString()}` : "";
        this.tellWaitOnce(entry, to, "limit", `The reviews of your turns wait: ChatGPT's usage limit is reached${until}. They are sent once it opens again.`);
        this.save();
        return false;
      }
    } else if (reviewer.app === "claude" && !listenerAlive(reviewer) && readConfig().openClosedApps === "always") {
      // the user said to open closed apps: Claude Desktop opens the session,
      // if the bridge knows its Desktop id
      const hostId = this.hostOf(reviewer);
      try {
        if (hostId && !(SESSION.test(reviewer.id) && canCreateClaude() && this.s.reviewerChats?.[`claude:${reviewer.id}`])) openUrl(claudeSessionUrl(hostId));
      } catch {
        // it gets the request when it is opened
      }
    } else if (reviewer.app === "antigravity" && !listenerAlive(reviewer) && readConfig().openClosedApps === "always") {
      try {
        openAntigravity();
      } catch {
        // it gets the request when the app is opened
      }
    }
    // a fix turn's review is the next round of the review it answers (unless
    // that one was already continued, by hand: then this one starts afresh);
    // a review sent again after its reviewer couldn't answer keeps its round
    const failed = job.retry ? this.s.links[job.retry] : null;
    // (only a turn that ended after the "changes requested" reached the chat)
    const answered = !failed && this.fixes(entry, job.endAt ?? job.at, job.generation) ? this.s.links[entry.chain.linkId] : null;
    const prev = answered && !answered.continuedBy ? answered : null;
    const round = failed ? (failed.round ?? 1) : prev ? (prev.round ?? 1) + 1 : 1;
    // Keep the scope from Stop, even on a retry after the session moved.
    // Older queued Claude jobs only recorded the turn's own folder.
    const scope = to.app === "claude" ? job.scope ?? claudeTurnPaths(job.cwd) : null;
    let tracked = entry.paths ?? {};
    if (scope) {
      const paths = new Set([...scope, ...Object.keys(job.visited ?? {})]);
      tracked = Object.fromEntries([...paths].map((p) => {
        const head = (p === job.cwd ? job.base : job.visited?.[p])?.head;
        return [p, tracked[p] ?? (head ? { approved: null, base: head } : null)];
      }));
    }
    const patch = patchNeed([reviewer.app]) && crypto.randomUUID();
    const turn = {
      chat: chatName(to),
      turnId: job.turnId,
      prompt: job.prompt,
      fixTurn: !!(prev || failed?.roundOf),
      startUnseen: !!job.startUnseen,
      heading: failed
        ? this.retryHeading(failed, round)
        : prev
          ? `Round ${round} of review ${this.firstRound(prev).id}: this turn answers your changes requested in ${prev.id}. ${LATER_ROUND}`
          : null,
      previous: failed ? (failed.roundOf ? this.lastAnswer(failed) : null) : prev ? this.lastAnswer(prev) : null,
      lastMessage: job.lastMessage,
      cwd: job.cwd,
      base: job.base,
      snap: job.snap,
      scope,
      visited: job.visited,
      scopeUncertain: job.scopeUncertain,
      snapshots: job.snapshots,
      tracked,
      omitApproved: scope !== null,
      ...(patch && { patchDir: patchDir(patch) }),
    };
    let built = await buildTurn(turn);
    if (stoppedHere()) return true;
    if (!this.liveJob(key, entry, job, since, reviewer)) return false;
    // the fix turn's job is done with here, whatever comes of it: its loop is
    // continued once, and a later turn isn't headed as this fix
    if (prev && entry.chain?.linkId === prev.id) entry.chain = null;
    if (built.error) {
      // it couldn't be put together (an error, a timeout, too big): the turn
      // still goes, without its changes, unless even that doesn't fit
      const fallback = scope
        ? Object.fromEntries(Object.entries(tracked).filter(([p]) => scope.includes(p) || !job.visited?.[p]?.outside))
        : tracked;
      const minimal = minimalTurnRequest({ ...turn, tracked: fallback, folder: job.cwd, why: built.error });
      if (minimal.error) {
        const which = job.turnId ? `turn ${job.turnId}` : `the turn that ended at ${new Date(job.endAt ?? job.at).toLocaleString()}`;
        this.note(
          to,
          `auto:${key}:unsent:${job.id}`,
          `The review of ${which} couldn't be sent: ${built.error}, and even without its changes it doesn't fit one message. Ask for that review yourself, in parts (bridge_review with fewer paths).`,
        );
        logEvent({ op: "turn_unsent", job: job.id, error: built.error });
        return true;
      }
      logEvent({ op: "turn_build_failed", job: job.id, error: built.error, minimal: true });
      built = minimal;
    }
    if (!failed && !job.scopeUncertain && this.coveredByOwn(job, scope ? tracked : null, built.coveragePaths, built.changedPaths)) {
      logEvent({ op: "turn_covered", job: job.id });
      return true;
    }
    const id = "L" + ++this.s.linkSeq;
    const link = {
      id,
      mode: "review",
      everyTurn: true,
      name: null,
      active: true,
      createdAt: Date.now(),
      primary: to,
      advisor: reviewer,
      advisories: [],
      round,
      generation: job.generation,
      autoSince: entry.since,
      ...((prev || failed?.roundOf) && { roundOf: prev?.id ?? failed.roundOf }),
      ...(failed && { retry: true }),
      ...(noWake && { noWake: true }),
      ...(patch && { patch }),
      ...(built.reqPaths?.length && { reqPaths: built.reqPaths }),
      request: built.text,
      // what it was put together from, to send it again if it gets no answer
      turn: (({ id, retry, waitUntil, waitWhy, factsDue, ...t }) => t)(job),
    };
    if (prev) prev.continuedBy = id;
    if (failed) failed.continuedBy = id;
    this.s.links[id] = link;
    this.registerPaths(to, built.reqPaths, scope ? tracked : undefined);
    logEvent({ op: "turn_review", id, job: job.id, round });
    delete entry.told; // a review went out: a later wait is told afresh
    this.sendReviewRequest(link);
    return true;
  }

  // Is this job still the one to send, as things are now?
  liveJob(key, entry, job, since, reviewer) {
    const cur = this.s.auto?.[key];
    return !this.retired && cur === entry && cur.on && cur.everyTurn && cur.since === since && cur.jobs?.[0] === job && sameEndpoint(reviewerOf(cur), reviewer);
  }

  // A code review the agent asked for in this turn, of exactly the content
  // the turn ended with (as the Stop hook found it, whatever happened since),
  // needs no second review: one still waiting for its answer, or answered.
  // Not one that failed or was closed unanswered, and never a plan review.
  coveredByOwn(job, active, coveragePaths, changedPaths) {
    // An unknown fingerprint still needs review. An unchanged, approved
    // extra path does not stop an exact manual review from covering the turn.
    const paths = active
      ? (coveragePaths ?? Object.keys(active)).filter((p) => !job.ends?.[p] || job.ends[p] !== active[p]?.approved)
      : job.tracked ?? Object.keys(job.ends ?? {});
    if (active && !paths.length) {
      if (changedPaths?.length) paths.push(...changedPaths);
      else if (Object.hasOwn(active, job.cwd)) paths.push(job.cwd);
    }
    if (!job.startedAt || !paths.length || !paths.every((p) => job.ends?.[p])) return false;
    const ends = paths.map((p) => [p, job.ends[p]]);
    const own = Object.values(this.s.links).filter(
      (l) =>
        l.mode === "review" &&
        !l.plan &&
        !l.everyTurn &&
        sameEndpoint(l.primary, job.endpoint) &&
        l.createdAt >= job.startedAt &&
        l.createdAt <= job.at &&
        l.reqPaths?.length &&
        // a review with several reviewers counts as a whole, by its first link
        (l.group
          ? l.group === l.id && (!l.groupDone || ["approved", "changes_requested"].includes(l.groupDecision))
          : (l.active && l.advisor) || ["approved", "changes_requested"].includes(l.decision)),
    );
    return ends.every(([p, fp]) => fp && own.some((l) => l.reqPaths.some((q) => q.path === p && q.fp === fp)));
  }

  // The answer to a turn auto mode reviewed on its own: only changes
  // requested wakes the chat (the fix loop, its next turn reviewed again).
  // An approval comes with the next prompt, in one line, or in full with its
  // nits or when it ends a fix loop; an answer about a turn before the user's
  // latest prompt is a note too. Past the round cap the chat is told to stop,
  // and turns aren't reviewed until the user writes.
  everyTurnAnswer(link, endpoint, { decision, text, shouldFix, nits }) {
    Object.assign(link, { active: false, closedAt: Date.now(), decision });
    delete link.turn; // answered: it won't be sent again
    // a note that the answer waited for an approval: not after the answer,
    // and any side-message wait whose link/pairing is now closed
    this.retireLinkWaits(link.id, "answered");
    // the next turn's review can go now (one is out at a time)
    setImmediate(() => this.runJobs());
    // the request that only bound the reviewer: its answer is only that
    if (link.bind) return { delivered: "none", text };
    if (decision === "approved") this.approvePaths(link);
    const entry = this.s.auto?.[autoKey(link.primary)];
    const key = autoKey(link.primary);
    // an approval with nothing left to fix or weigh is one line, so every
    // turn's outcome is seen
    const plain = decision === "approved" && !nits.length && !shouldFix.length;
    const said = (full, when = "") => (plain ? `Your reviewer approved the turn in review ${link.id}${when}.` : full);
    // auto mode no longer reviews every turn (switched to key moments; turned
    // off, its reviews were closed): the answer still comes, with the next
    // prompt, nothing dropped
    if (!entry?.on || !entry.everyTurn || link.autoSince !== entry.since) {
      this.note(link.primary, `auto:${key}:answer:${link.id}`, said(`${SWITCHED_NOTE}\n\n${text}`, ", from before auto mode stopped reviewing every turn"), "review");
      return { delivered: "next prompt", text };
    }
    // auto mode's reviewer answers again: turns set aside while it was away
    // go now (not for an answer from a reviewer it no longer has)
    if (sameEndpoint(link.advisor, reviewerOf(entry))) this.unpark(entry);
    // the loop stopped at its cap: answers still coming in about this
    // generation's turns neither wake the chat nor start the loop again
    const generation = entry.generation ?? 0;
    if (entry.stopped && (link.generation ?? 0) === generation) {
      this.note(link.primary, `auto:${key}:answer:${link.id}`, said(text), "review");
      return { delivered: "next prompt", stopped: true, text };
    }
    // the approval of a fix: the review it answers had requested changes. It
    // ends the loop only if that was the loop's last "changes requested", not
    // with an approval of another turn's review
    const fixApproved = decision === "approved" && !!link.roundOf && this.s.links[link.roundOf]?.decision === "changes_requested";
    const endsLoop = fixApproved && !!entry.lastRejected && link.roundOf === entry.lastRejected;
    if ((link.generation ?? 0) !== generation) {
      const late = fixApproved ? `${LATE_NOTE}\n\n${FIX_DONE_NOTE}\n\n${text}` : said(`${LATE_NOTE}\n\n${text}`, ", from before your latest prompt");
      this.note(link.primary, `auto:${key}:answer:${link.id}`, late, "review");
      return { delivered: "next prompt", stale: true, text };
    }
    if (decision === "approved") {
      if (endsLoop) Object.assign(entry, { rounds: 0, chain: null, lastRejected: null });
      this.note(link.primary, `auto:${key}:answer:${link.id}`, endsLoop ? `${FIX_DONE_NOTE}\n\n${text}` : said(text), "review");
      return { delivered: "next prompt", text };
    }
    entry.rounds = (entry.rounds ?? 0) + 1;
    if (entry.rounds >= Math.min(SOFT_STOP, maxRounds())) {
      Object.assign(entry, { stopped: true, chain: null });
      const stop = `${entry.rounds} rounds in a row without approval.\n\n${text}`;
      return { delivered: "now", text, stopped: true, ...this.post({ from: endpoint.app, toEndpoint: link.primary, kind: "stop", linkId: link.id, text: stop }) };
    }
    const result = this.post({ from: endpoint.app, toEndpoint: link.primary, kind: "review-result", linkId: link.id, text, decision, everyTurn: true });
    // the loop waits for the turn that answers it: one that ends after this
    // result reached the chat (see fixes)
    Object.assign(entry, { chain: { linkId: link.id, generation: link.generation, msg: result.id, at: Date.now() }, lastRejected: link.id });
    return { delivered: "now", text, ...result };
  }

  // Is a turn of this generation that ended at `endAt` the fix of its loop:
  // it ended after the "changes requested" reached the chat (a Claude session
  // woken with it, a ChatGPT chat running it as its prompt). A turn that
  // ended before isn't (it waited in the queue while that review was out, or
  // the chat was busy reviewing for another), nor is any while it hasn't
  // reached the chat. (A result no longer kept: from when it was sent.)
  fixes(entry, endAt, generation) {
    const c = entry.chain;
    if (!c || c.generation !== generation) return false;
    const result = c.msg && this.s.messages.find((x) => x.id === c.msg);
    const reached = result ? (result.wokenAt ?? result.promptMatched ?? null) : (c.at ?? 0);
    return reached != null && endAt > reached;
  }

  // which auto mode session a review belongs to, if any
  autoSession(endpoint) {
    const entry = this.s.auto?.[autoKey(endpoint)];
    return entry?.on ? entry.since : null;
  }

  // a review was asked for: the reminder count starts over
  consulted(endpoint) {
    const entry = this.s.auto?.[autoKey(endpoint)];
    if (entry?.on) entry.turns = 0;
  }

  // From the prompt hook: a new user turn in auto mode. The bridge's own
  // queued prompts and prompts within the running turn don't count.
  op_auto_prompt({ endpoint, turnId, prompt }) {
    const entry = this.s.auto?.[autoKey(endpoint)];
    if (!entry?.on || typeof prompt !== "string") return { skipped: "off" };
    if (turnId && entry.lastTurn === turnId) return { skipped: "same turn" };
    if (HOST_NOTICE.test(prompt) || this.looksFromBridge(endpoint, prompt)) return { skipped: "not the user" };
    entry.lastTurn = turnId ?? null;
    entry.turns = (entry.turns ?? 0) + 1;
    return { turns: entry.turns };
  }

  op_ping() {
    return { pid: process.pid, protocol: PROTOCOL };
  }

  op_reset() {
    this.s = freshState();
    logEvent({ op: "reset" });
    return { ok: true };
  }

  // Telemetry only (server start, caller identity)
  op_report({ side, event, data }) {
    logEvent({ op: "report", side, event, data });
    return { ok: true };
  }

  // ------------------------------------------------------------- links

  // One review: one request, one answer, then the link closes (a later round
  // is a link of its own). The reviewer (`advisor`) is bound now (a chat the
  // bridge knows or created) or later via code.
  op_link_create({ primary, advisor, name, request, plan, noGate, reqPaths, askedPaths, patch, autoReviewer, everyTurn, mode, also = [], autoMain }) {
    this.notBeingDeleted(primary, advisor, ...also.map((x) => x.advisor));
    if (!primary?.app || !primary?.id) throw new Error("primary endpoint unknown (caller identity missing)");
    // the shapes of advisor mode (bridge_link: a mode, no request), refused
    // rather than taken for a review with nothing to send
    if (mode !== undefined && mode !== "review") throw new Error(`there is no "${mode}" link any more (advisor mode was removed): restart this app to load the update`);
    if (typeof request !== "string" || !request.trim()) throw new Error("a review needs its request");
    if (also.length && (everyTurn || this.everyTurn(primary))) throw new Error(NO_GROUP_EVERY_TURN);
    const named = [advisor, ...also.map((x) => x.advisor)].filter(Boolean);
    noSelfReview(primary, named);
    if (hasRepeat(named)) throw new Error("the same chat is named twice as a reviewer");
    // auto mode's extra reviewers as the review was set up: still its places,
    // with the same chats, or nothing is sent (they changed meanwhile)
    const places = also.filter((x) => typeof x.autoExtra === "string");
    // and its main reviewer, as the review was set up (null: none yet)
    if (autoMain !== undefined) {
      const entry = this.s.auto?.[autoKey(primary)];
      const main = entry?.on ? reviewerOf(entry) : undefined;
      if (main === undefined || (autoMain ? !sameEndpoint(main, autoMain) : !!main)) return { stale: true };
    }
    if (places.length) {
      const entry = this.s.auto?.[autoKey(primary)];
      const now = entry?.on ? entry.extra ?? [] : [];
      const same = places.length === now.length && places.every((x) => {
        const slot = now.find((e) => e.slot === x.autoExtra);
        return slot && (x.advisor ? sameEndpoint(slot.endpoint, x.advisor) : !slot.endpoint);
      });
      if (!same) return { stale: true };
    }
    const id = "L" + ++this.s.linkSeq;
    const link = { id, mode: "review", name: name ?? null, active: true, createdAt: Date.now(), primary, advisor: advisor ?? null, advisories: [], round: 1 };
    if (!advisor) link.joinCode = crypto.randomBytes(3).toString("hex");
    if (request) link.request = request;
    if (plan) link.plan = true; // a plan to review, not code
    if (plan && noGate) link.noGate = true; // an auto-mode consult the agent started
    if (reqPaths?.length) link.reqPaths = reqPaths; // what an approval covers
    if (askedPaths?.length) link.askedPaths = askedPaths; // what the requester named, for its next round
    if (patch) link.patch = patch; // the complete changes, for a reviewer that can't run git (see dropPatches)
    link.autoSince = this.autoSession(primary);
    // auto mode's first review where the bridge can't make the reviewer
    // chat: the chat that joins becomes auto mode's reviewer
    if (autoReviewer && !advisor && link.autoSince != null) link.autoReviewer = true;
    // a review in every-turn mode's own terms (its answer as a note, unless
    // it requests changes): only the bridge's own, never one the agent asks for
    const entry = this.everyTurn(primary);
    if (everyTurn && entry) Object.assign(link, { everyTurn: true, generation: entry.generation ?? 0 }, !reqPaths?.length && { bind: true });
    this.s.links[id] = link;
    // more reviewers of the same request: a link each, all in this one's
    // group, answered together (see settleGroup). One with no chat yet gets a
    // code; auto mode keeps the chat that joins with it as that extra reviewer.
    const members = [link];
    if (also.length) link.group = id;
    for (const x of also) {
      const m = { ...link, id: "L" + ++this.s.linkSeq, advisor: x.advisor ?? null, advisories: [], request };
      delete m.joinCode;
      delete m.autoReviewer;
      if (!x.advisor) m.joinCode = crypto.randomBytes(3).toString("hex");
      if (!x.advisor && typeof x.autoExtra === "string" && link.autoSince != null) m.autoExtra = x.autoExtra;
      this.s.links[m.id] = m;
      members.push(m);
    }
    // the group's roster is kept on its first link: a member whose record is
    // gone still counts, as no answer
    if (also.length) link.members = members.map((m) => m.id);
    // a plan's paths are context: a plan approval approves no content
    if (!plan) this.registerPaths(primary, reqPaths);
    logEvent({ op: "link_create", id, primary, advisor: advisor ?? null, ...(also.length && { group: link.members }) });
    for (const m of members) if (m.advisor) this.sendReviewRequest(m);
    return {
      id,
      joinCode: link.joinCode ?? null,
      ...(also.length && { group: members.map((m) => ({ id: m.id, advisor: m.advisor, joinCode: m.joinCode ?? null })) }),
    };
  }

  groupOf(gid) {
    return groupLinks(this.s.links, gid);
  }

  // Auto mode with extra reviewers: an approval counts (approves its paths,
  // or lets a plan go on) only if it comes from every one of them, each
  // place bound to its own chat. A review asked of fewer is still answered,
  // but approves nothing.
  rosterShort(link) {
    const entry = this.s.auto?.[autoKey(link.primary)];
    if (!entry?.on || link.autoSince !== entry.since || !entry.extra?.length) return false;
    const advisors = (link.group ? this.groupOf(link.group) : [link]).map((l) => l.advisor);
    return !coversReviewerRoster(entry, advisors);
  }

  // A review sent to several reviewers that is no longer needed (a later one
  // took its place): every part of it ends, nothing not yet handed over is
  // sent, and no answer to it is taken
  closeGroup(gid, why) {
    if (!gid) return;
    for (const l of this.groupOf(gid))
      if (l.active) {
        Object.assign(l, { active: false, closedAt: Date.now(), decision: "closed" });
        delete l.request;
        for (const m of this.s.messages)
          if (m.linkId === l.id && m.kind === "review-request") this.dropUndelivered(m, why);
        this.retireLinkWaits(l.id, why);
      }
    this.dropUnheard((w) => w.linkId === gid, why);
    if (this.s.links[gid]) Object.assign(this.s.links[gid], { groupDone: true, groupDecision: "closed" });
  }

  // What one reviewer of a group said, for the requester and the others
  groupAnswer(l) {
    if (l.decision === "approved" || l.decision === "changes_requested") return l.advisories.at(-1)?.text ?? `[${l.decision.toUpperCase()}]`;
    if (l.decision === "failed") return `No answer: ${l.failWhy ?? "it couldn't answer"}.`;
    return l.advisor ? "No answer: it stopped reviewing before it answered." : "No answer: no chat joined with its code.";
  }

  // A chat's name, with how to see the conversation of a reviewer the bridge
  // runs itself (no app shows it)
  fullName(e) {
    return chatName({ ...e, conversation: this.s.headless?.[e.id]?.conversation });
  }

  // Once every reviewer of a group has answered (or couldn't, or stopped):
  // one result for the requester with all their answers. It is approved,
  // and its paths with it, only if every one of them approved.
  settleGroup(gid) {
    const lead = this.s.links[gid];
    const members = this.groupOf(gid);
    if (!lead || lead.groupDone) return;
    const decision = groupDecision(members);
    if (!decision) return;
    // rejections in a row count the group's verdicts, not its members' rounds
    Object.assign(lead, { groupDone: true, groupDoneAt: Date.now(), groupDecision: decision, rejections: rejectionsBefore(this.s.links, lead) + (decision === "changes_requested" ? 1 : 0) });
    this.dropUnheard((w) => w.linkId === gid, "the review ended");
    const short = decision === "approved" && this.rosterShort(lead);
    if (decision === "approved" && !lead.plan && !short) this.approvePaths(lead);
    const n = members.length;
    const head =
      decision === "approved"
        ? `All ${n} reviewers approved.`
        : decision === "changes_requested"
          ? `Not approved: changes were requested (it's approved only once all ${n} reviewers approve).`
          : `Not approved: not every reviewer answered (it's approved only once all ${n} reviewers approve).`;
    // in auto mode, paths that changed while the request was put together
    // (or couldn't be read): what the reviewers saw isn't known to be them
    const unverified = lead.autoSince != null ? (lead.reqPaths ?? []).filter((p) => !p.fp).map((p) => p.path) : [];
    // what must survive comes first, in the text itself too (a listener of
    // an older version renders its own instructions); each answer gets an
    // equal share of the room left, cut with where to read the rest
    const top = [
      head,
      short && SHORT_NOTE,
      unverified.length && `Not verified (they changed while the review was being asked, or couldn't be read): ${unverified.join(", ")}.`,
      decision === "approved" && !lead.plan && GROUP_SCOPE,
    ]
      .filter(Boolean)
      .join("\n\n");
    const share = Math.floor((MAX_TEXT - top.length - 400 * n) / n);
    const answers = members.map((l, i) => {
      const who = l.advisor ? `the ${this.fullName(l.advisor)}` : "a chat by code";
      const a = this.groupAnswer(l);
      return `Reviewer ${i + 1} of ${n}, ${who} (${l.id}):\n${a.length > share ? `${a.slice(0, share)}\n… (cut to fit: the rest of this answer is in ${who} itself)` : a}`;
    });
    const text = [top, ...answers].join("\n\n");
    const { lastRound, softStop } = roundLimits(decision, Math.max(...members.map((l) => l.round ?? 1)), lead.rejections);
    this.post({ from: "bridge", toEndpoint: lead.primary, kind: "review-result", linkId: gid, text, decision, lastRound, softStop, group: true, short });
    logEvent({ op: "group_settled", id: gid, decision });
  }

  op_link_join({ code, endpoint }) {
    this.notBeingDeleted(endpoint);
    const link = Object.values(this.s.links).find((l) => l.active && l.joinCode && l.joinCode === code);
    if (!link) throw new Error("no open link with that join code");
    // any chat but the requester itself, in any app (auto mode's reviewer
    // too: a second Claude Code chat can review a Claude Code chat)
    noSelfReview(link.primary, [endpoint]);
    if (link.group && this.groupOf(link.group).some((l) => sameEndpoint(l.advisor, endpoint))) throw new Error("this chat already reviews this, as another of its reviewers");
    link.advisor = endpoint;
    delete link.joinCode;
    // the requester's auto mode keeps this chat as its reviewer: only for the
    // review auto mode itself sent out for one, in the same auto session, and
    // only while it has none
    const auto = this.s.auto?.[autoKey(link.primary)];
    const adopted = link.mode === "review" && !!link.autoReviewer && link.autoSince === this.autoSession(link.primary) && !reviewerOf(auto) && !reviewersOf(auto).some((r) => sameEndpoint(r, endpoint));
    if (adopted) {
      auto.reviewer = endpoint;
      this.bumpAuto(autoKey(link.primary));
      this.unpark(auto);
      // codes from earlier tries at that first review aren't needed any more
      for (const l of Object.values(this.s.links))
        if (l !== link && l.active && l.autoReviewer && !l.advisor && sameEndpoint(l.primary, link.primary)) {
          // (one with several reviewers ends as a whole)
          if (l.group) this.closeGroup(l.group, "a later review took its place");
          Object.assign(l, { active: false, closedAt: Date.now() });
          delete l.request; // never sent
        }
      // turns that waited for a reviewer go now
      setImmediate(() => this.runJobs());
    }
    // the code of one of auto mode's extra reviewers, at the first review:
    // the chat that joins stays that extra reviewer
    const extra = link.autoExtra != null && link.autoSince === this.autoSession(link.primary) ? auto?.extra?.find((x) => x.slot === link.autoExtra) : null;
    const adoptedExtra = !!extra && !extra.endpoint && !reviewersOf(auto).some((r) => sameEndpoint(r, endpoint));
    if (adoptedExtra) {
      extra.endpoint = endpoint;
      this.bumpAuto(autoKey(link.primary));
      // codes for the same extra reviewer from earlier reviews aren't needed
      // any more: those reviews end as a whole, untold (later ones went out since)
      for (const l of Object.values(this.s.links))
        if (l !== link && l.active && l.autoExtra === link.autoExtra && !l.advisor && sameEndpoint(l.primary, link.primary) && l.group !== link.group) this.closeGroup(l.group, "a later review took its place");
    }
    logEvent({ op: "link_join", id: link.id, advisor: endpoint, ...(adopted && { autoReviewer: true }), ...(adoptedExtra && { autoExtra: link.autoExtra }) });
    this.sendReviewRequest(link);
    return { id: link.id, mode: link.mode, primary: link.primary, ...(link.plan && { plan: true }), ...((adopted || adoptedExtra) && { autoReviewer: true }), ...(link.group && { group: link.group }) };
  }

  // a link's one request, once its reviewer is known
  sendReviewRequest(link) {
    if (!link.request || !link.advisor) return;
    this.claimProvisional(link.advisor);
    const many = link.group ? this.groupOf(link.group).length : 0;
    const text = many ? `${link.request}\n\nThis review has ${many} reviewers, each asked on its own: the requester goes on only once all of you approve.` : link.request;
    this.post({ from: link.primary.app, toEndpoint: link.advisor, kind: "review-request", linkId: link.id, text });
    // to a chat with a listener: its delivery has a deadline (watchTick), whatever let
    // it through (listening, busy, or being opened) and whatever happens next
    if (chatHost(link.advisor.app)?.listener) this.s.messages.at(-1).unheardAt = Date.now();
    this.consulted(link.primary);
    delete link.request;
  }

  // The previous round of a review, as its requester may continue it
  roundToContinue(primary, linkId) {
    const prev = this.s.links[linkId];
    if (!prev || prev.mode !== "review" || !sameEndpoint(prev.primary, primary)) throw new Error(`${linkId} is not a review this chat asked for`);
    const why = noNextRound(this.s.links, prev);
    if (why) throw new Error(why);
    return prev;
  }

  // The reviewer's last real answer in a chain of rounds (a failed attempt
  // has none): the reviewer may have compacted its context since. "missing"
  // when an earlier round is no longer kept.
  lastAnswer(link) {
    for (let l = link; ; ) {
      if (l.advisories?.length) return { linkId: l.id, text: l.advisories.at(-1).text };
      if (!l.roundOf) return { none: true };
      l = this.s.links[l.roundOf];
      if (!l) return { missing: true };
    }
  }
  // the round that holds it, if still kept
  lastAnswered(link) {
    return this.s.links[this.lastAnswer(link).linkId] ?? null;
  }
  // What another reviewer of a group said, for the next round: when its
  // latest attempt got no answer, its last real answer first, then why
  otherAnswer(l) {
    const real = l.decision === "failed" && this.lastAnswered(l);
    return real ? `Its last answer (${real.id}):\n${this.groupAnswer(real)}\n\nIts latest attempt: ${this.groupAnswer(l)}` : this.groupAnswer(l);
  }

  // What the requester needs to build the next round's request, with the
  // paths the earlier round named (the default when it names none)
  op_round_info({ primary, roundOf }) {
    const prev = this.roundToContinue(primary, roundOf);
    const paths = prev.askedPaths ?? [];
    if (prev.group) {
      const members = this.groupOf(prev.id);
      // each reviewer gets its own last answer, and what the others said
      const group = members.map((l) => ({
        roundOf: l.id,
        advisor: l.advisor,
        ...nextRound(l),
        previous: { ...this.lastAnswer(l), others: members.filter((o) => o !== l).map((o) => ({ who: `the ${chatName(o.advisor)}`, text: this.otherAnswer(o) })) },
      }));
      return { plan: !!prev.plan, retry: group.every((g) => g.retry), round: Math.max(...group.map((g) => g.round)), advisor: prev.advisor, previous: group[0].previous, group, paths };
    }
    return { plan: !!prev.plan, ...nextRound(prev), advisor: prev.advisor, previous: this.lastAnswer(prev), paths };
  }

  // The next round of a review: same reviewer, same kind, round + 1 (a retry
  // keeps the round). One continuation per round (checked and set in this one
  // op), and none past the emergency cap.
  op_link_continue({ primary, roundOf, request, plan, threadId, reqPaths, askedPaths, patch, requests }) {
    const prev = this.roundToContinue(primary, roundOf);
    this.notBeingDeleted(primary, ...(prev.group ? this.groupOf(prev.id).map((l) => l.advisor) : [prev.advisor]));
    if (plan !== undefined && !!plan !== !!prev.plan) throw new Error(`${roundOf} was a ${prev.plan ? "plan" : "code"} review; continue it as one`);
    if (prev.group) return this.continueGroup(prev, { primary, requests, threadId, reqPaths, askedPaths, patch });
    if (threadId && !sameEndpoint(prev.advisor, namedEndpoint(prev.advisor.app, threadId))) throw new Error(`${roundOf} was reviewed in another chat; continue it there`);
    const { retry, round } = nextRound(prev);
    if (round > maxRounds()) throw new Error(`${round - 1} rounds without approval: stop and ask the user how to proceed`);
    const id = "L" + ++this.s.linkSeq;
    prev.continuedBy = id;
    const heading = retry
      ? this.retryHeading(prev, round)
      : `Round ${round} of review ${roundOf} (earlier rounds ended with [CHANGES REQUESTED]). ${LATER_ROUND}`;
    const link = this.nextRoundLink(prev, { lead: prev, id, primary, retry, round, request: `${heading}\n\n${request}`, reqPaths, askedPaths, patch });
    this.s.links[id] = link;
    if (!link.plan) this.registerPaths(primary, reqPaths);
    logEvent({ op: "link_continue", id, roundOf, round, ...(retry && { retry }) });
    this.sendReviewRequest(link);
    return { id, round, advisor: prev.advisor, plan: !!prev.plan, ...(retry && { retry: true }) };
  }

  // The next round of a review sent to several reviewers: every one of them
  // again (the work changed since, or one didn't answer), each with its own
  // request (its own last answer and the others' in it), as a new group
  continueGroup(prev, { primary, requests = {}, threadId, reqPaths, askedPaths, patch }) {
    const members = this.groupOf(prev.id);
    if (threadId) throw new Error(`${prev.id} has several reviewers; continue it without thread_id`);
    if (this.everyTurn(primary)) throw new Error(`${NO_GROUP_EVERY_TURN}: to continue ${prev.id}, switch auto mode back to key moments first`);
    if (members.some((l) => typeof requests[l.id] !== "string" || !requests[l.id].trim())) throw new Error(`each reviewer of ${prev.id} needs its request`);
    const next = members.map((l) => ({ l, ...nextRound(l) }));
    const round = Math.max(...next.map((x) => x.round));
    if (round > maxRounds()) throw new Error(`${round - 1} rounds without approval: stop and ask the user how to proceed`);
    const n = members.length;
    const links = next.map(({ l, retry, round }) => {
      const id = "L" + ++this.s.linkSeq;
      l.continuedBy = id;
      // a first review retried after another reviewer asked for changes
      // checks those too, and the whole work
      const first = round === 1 && members.some((o) => o !== l && this.lastAnswered(o)?.decision === "changes_requested");
      const heading = retry
        ? `Retry of round ${round} of review ${this.firstRound(l).id}: your previous attempt (${l.id}) got no answer.${round > 1 || first ? ` ${first ? "This is your first review of this work: review all of it. " : ""}${LATER_ROUND_GROUP}` : ""}`
        : `Round ${round} of review ${l.id} (it has ${n} reviewers, and is approved only once all approve; the requester changed the work since the last round). ${LATER_ROUND_GROUP}`;
      return this.nextRoundLink(l, { lead: prev, id, primary, retry, round, request: `${heading}\n\n${requests[l.id]}`, reqPaths, askedPaths, patch });
    });
    const gid = links[0].id;
    for (const link of links) this.s.links[link.id] = Object.assign(link, { group: gid });
    links[0].members = links.map((l) => l.id);
    if (!prev.plan) this.registerPaths(primary, reqPaths);
    logEvent({ op: "link_continue", id: gid, roundOf: prev.id, round, group: links.map((l) => l.id) });
    for (const link of links) this.sendReviewRequest(link);
    return { id: gid, round, advisor: links[0].advisor, plan: !!prev.plan, group: links.map((l) => ({ id: l.id, advisor: l.advisor, round: l.round, ...(l.retry && { retry: true }) })) };
  }

  // The link of the round after `last`, with the same reviewer. `lead` says
  // what kind of review it is: `last` itself, or a group's first link. Only
  // built here: the caller adds it to the state, with its group if it has one.
  nextRoundLink(last, { lead, id, primary, retry, round, request, reqPaths, askedPaths, patch }) {
    const link = { id, mode: "review", name: last.name ?? null, active: true, createdAt: Date.now(), primary, advisor: last.advisor, advisories: [], round, roundOf: last.id };
    if (lead.plan) link.plan = true;
    if (lead.noGate) link.noGate = true;
    if (retry) link.retry = true; // a failure of this one gives no new retry
    if (reqPaths?.length) link.reqPaths = reqPaths;
    if (askedPaths?.length) link.askedPaths = askedPaths;
    if (patch) link.patch = patch;
    link.autoSince = this.autoSession(primary);
    link.request = request;
    return link;
  }

  // the first link of a chain of rounds (as far as it is still kept)
  firstRound(link) {
    let l = link;
    while (l.roundOf && this.s.links[l.roundOf]) l = this.s.links[l.roundOf];
    return l;
  }

  retryHeading(failed, round) {
    return `Retry of round ${round} of review ${this.firstRound(failed).id}: the previous attempt (${failed.id}) got no answer.${round > 1 ? ` ${LATER_ROUND}` : ""}`;
  }

  op_link_close({ endpoint, linkId }) {
    const closed = [];
    const requeued = [];
    // reviews sent to several reviewers: one a reviewer left is told with the
    // others' answers; one the requester itself stopped isn't told at all
    const groups = new Set();
    const stopped = new Set();
    for (const l of Object.values(this.s.links)) {
      if (!l.active) continue;
      if (linkId ? l.id === linkId : onLink(l, endpoint)) {
        Object.assign(l, { active: false, closedAt: Date.now() });
        closed.push(l.id);
        if (l.group) {
          l.decision ??= "closed";
          (!linkId && sameEndpoint(l.primary, endpoint) ? stopped : groups).add(l.group);
        }
        // what it closed is taken back: a request not handed to the reviewer
        // yet is never sent (one that was can't be; its answer is refused)
        for (const m of this.s.messages)
          if (m.linkId === l.id && m.kind === "review-request") {
            this.dropUndelivered(m, "the review was closed");
            this.dropUnheard((w) => w.about === m.id, "the review was closed");
          }
        this.retireLinkWaits(l.id, "the review was closed");
        // the reviewer left a turn's review: that turn goes back in line, as
        // it was (no try used up), for the reviewer auto mode gets next. The
        // working chat stopping its own review cancels it.
        const entry = l.everyTurn && !linkId && sameEndpoint(l.advisor, endpoint) ? this.s.auto?.[autoKey(l.primary)] : null;
        if (l.turn && !l.bind && entry?.on && entry.everyTurn && entry.since === l.autoSince) {
          (entry.jobs ??= []).unshift({ ...l.turn, id: "j" + ++this.s.seq, retry: l.id });
          this.capWaiting(entry, l.primary);
          requeued.push(l.id);
        }
        delete l.turn;
      }
    }
    // a late answer to a review it already heard had none isn't taken either
    for (const l of Object.values(this.s.links))
      if (l.lateOk && (linkId ? l.id === linkId : onLink(l, endpoint))) delete l.lateOk;
    // a chat that stops its reviews is no longer an auto mode's reviewer
    // either: that auto mode's next review asks for a new one
    if (!linkId && endpoint?.app === "claude" && this.s.desktopListeners?.[endpoint.id]) delete this.s.desktopListeners[endpoint.id];
    // nor does it wait for the next rounds of the reviews it answered (see awaitsRound)
    if (!linkId && endpoint) for (const l of Object.values(this.s.links)) if (!l.active && sameEndpoint(l.advisor, endpoint)) l.advisorLeft = true;
    const released = [];
    if (!linkId && endpoint)
      for (const [key, e] of Object.entries(this.s.auto ?? {})) {
        const r = e?.on && reviewerOf(e);
        if (r && sameEndpoint(r, endpoint)) {
          // A released Claude slot must never silently become a Codex thread.
          if (r.app === "claude") e.joinReviewer = true;
          e.reviewer = null;
          this.bumpAuto(key);
          this.unpark(e); // set-aside turns wait for the next reviewer
          released.push(key);
        }
        // one of its extra reviewers: the next review gets a new one in its place
        for (const x of (e?.on && e.extra) || [])
          if (sameEndpoint(x.endpoint, endpoint)) {
            if (x.endpoint.app === "claude") {
              x.joinReviewer = true;
              delete x.slug;
              delete x.reviewer;
            }
            x.endpoint = null;
            this.bumpAuto(key);
            if (!released.includes(key)) released.push(key);
          }
      }
    if (!linkId && endpoint)
      this.retireChatWaits(endpoint, "the review was closed");
    for (const g of stopped) if (this.s.links[g]) Object.assign(this.s.links[g], { groupDone: true, groupDecision: "closed" });
    for (const g of groups) if (!stopped.has(g)) this.settleGroup(g);
    // the chats left without a reviewer are told how to get one at once
    if (requeued.length) setImmediate(() => this.runJobs());
    logEvent({ op: "link_close", closed, ...(released.length && { released }), ...(requeued.length && { requeued }) });
    return { closed, ...(released.length && { released }) };
  }

  // A prompt the bridge itself delivered (a ChatGPT thread runs its queue as
  // prompts): exactly the text of a message being handed to this chat, and
  // each delivery matches once, so the same text again is the user's. Limit:
  // a user pasting a delivery verbatim before its own turn runs takes its place.
  // Fallback, so the fix-loop cap holds even if an app update changes the
  // text a little (line endings, spacing, a cut): the delivery's own first
  // line and the fixed agent-message line.
  // (`at`: when the prompt hook ran, kept as when the chat had it: the
  // owner may take in that hook's record later, with the turn's Stop)
  fromBridge(endpoint, prompt, at) {
    const text = prompt.trim();
    const pending = this.s.messages.filter((m) => m.dispatch && !m.promptMatched && sameEndpoint(m.toEndpoint, endpoint));
    const m =
      pending.find((m) => inlineText(m).trim() === text) ??
      pending.find((m) => promptMatches(m, text));
    if (m) m.promptMatched = at ?? Date.now();
    return !!m;
  }

  // The same test without using a delivery up (turn_start may already have
  // matched it): any delivery to this chat in the last day
  looksFromBridge(endpoint, prompt) {
    return bridgePrompt(this.s, endpoint, prompt);
  }

  // From the UserPromptSubmit hook of a chat in auto mode reviewing every
  // turn: what was asked this turn (see everyTurnPrompt). The hook also runs,
  // with the running turn's id, for a message the user types while the turn
  // runs and for the app's own notices (a background task finished): those
  // belong to the turn. Only ids that are both present and equal count as
  // the same turn. Each delivery of the bridge's own matches once, so the
  // same text again is the user's.
  op_turn_start({ endpoint, turnId, prompt, user, at }) {
    const entry = this.everyTurn(endpoint);
    if (!entry || typeof prompt !== "string") return { skipped: "off" };
    const notice = HOST_NOTICE.test(prompt);
    const bridged = !notice && this.fromBridge(endpoint, prompt, at);
    // the hook knows the Stop check's own words (user: false); the bridge's
    // deliveries and the app's notices are told here
    const sameTurn = this.everyTurnPrompt(entry, { turnId, prompt, own: notice || bridged || user === false, at });
    return { ok: true, ...(sameTurn && { sameTurn: true }), ...(notice && { notice: true }), ...(bridged && { fromBridge: true }) };
  }

  // From the Stop hook of a chat in auto mode reviewing every turn: the turn
  // waits for its review (see queueTurn)
  op_turn_end({ endpoint, turnId, lastMessage, cwd, scope, visited, scopeUncertain, base, snap, ends, at, more }) {
    const entry = this.everyTurn(endpoint);
    if (!entry) return { skipped: "off" };
    const job = this.queueTurn(entry, endpoint, { turnId, lastMessage, cwd, scope, visited, scopeUncertain, base, snap, ends, at, more });
    return job ? { job: job.id } : { skipped: "not reviewed" };
  }

  // From a reviewer (bridge_advise), for one named request. A review the
  // agent asked for: the answer always goes back and the link closes; changes
  // requested can be continued with the next round (bridge_review round_of).
  // A turn auto mode sent on its own: see everyTurnAnswer.
  op_advise({ endpoint, requestId, decision, note, blocking = [], shouldFix, nits = [] }) {
    shouldFix ??= []; // (null too: nothing may throw once the request is marked answered)
    validateDecision(decision, blocking);
    if (!requestId) throw new Error("request_id is required: the id of the review request you answer (e.g. m9)");
    const req = this.s.messages.find((m) => m.id === requestId && sameEndpoint(m.toEndpoint, endpoint));
    if (!req) throw new Error(`no review request ${requestId} for this chat`);
    if (req.kind !== "review-request") throw new Error(`${requestId} is a ${req.kind}, not a review request; reply to it with bridge_send and reply_to "${requestId}"`);
    if (req.answeredAt) throw new Error(`review request ${requestId} is already answered`);
    if (notQueuedYet(this.s, req)) throw new Error(NOT_THERE(requestId));
    const link = this.s.links[req.linkId];
    const late = !link?.active && this.takeLate(link, req);
    if (!link?.active) throw new Error(`review request ${requestId} belongs to a closed link`);
    req.answeredAt = Date.now();
    // an answer is proof the request got there, whatever its send said
    if (req.dispatch?.queueing && req.dispatch.state !== "sent") this.delivered(req);
    this.answered(req.id);
    const text =
      (late ? `(This answer came after the bridge told you none was coming for ${link.id}; it replaces that notice.)\n\n` : "") +
      renderAnswer({ decision, note: withoutCitations(note), blocking, shouldFix, nits });
    link.advisories.push({ at: Date.now(), decision, text });
    const from = HEADLESS[endpoint.app] ? `\n\n(From the ${this.fullName(endpoint)}.)` : "";
    if (link.everyTurn) return this.everyTurnAnswer(link, endpoint, { decision, text: text + from, shouldFix, nits });
    if (link.group) {
      Object.assign(link, { active: false, closedAt: Date.now(), decision });
      this.retireLinkWaits(link.id, "answered");
      this.settleGroup(link.group);
      return { delivered: "group", text };
    }
    Object.assign(link, { active: false, closedAt: Date.now(), decision, rejections: rejectionsBefore(this.s.links, link) + (decision === "changes_requested" ? 1 : 0) });
    this.retireLinkWaits(link.id, "answered");
    const { lastRound, softStop } = roundLimits(decision, link.round ?? 1, link.rejections);
    const short = decision === "approved" && this.rosterShort(link);
    if (decision === "approved" && !link.plan && !short) this.approvePaths(link);
    const shown = (short ? `${SHORT_NOTE}\n\n${text}` : text) + from;
    const r = this.post({ from: endpoint.app, toEndpoint: link.primary, kind: "review-result", linkId: link.id, text: shown, decision, lastRound, softStop, short });
    return { delivered: "now", text, ...r };
  }

  // An answer after the bridge told the requester none was coming (the
  // reviewer's turn ended without one, or it stayed silent past the
  // deadline): taken while nothing replaced it, and the link is open again
  // for it. Not after a next round or a retry went out, an unlink, or (for a
  // turn's review) auto mode off: then its retry is gone. A turn's queued
  // retry is dropped; one being put together stops at its liveJob check.
  takeLate(link, req) {
    if (!link?.lateOk || link.decision !== "failed" || link.continuedBy || req.answeredAt) return false;
    if (link.everyTurn) {
      const entry = this.s.auto?.[autoKey(link.primary)];
      const i = entry?.on && entry.since === link.autoSince ? (entry.jobs ?? []).findIndex((j) => j.retry === link.id) : -1;
      if (i < 0) return false;
      const [job] = entry.jobs.splice(i, 1);
      link.turn = (({ id, retry, waitUntil, waitWhy, factsDue, ...t }) => t)(job);
    }
    Object.assign(link, { active: true, closedAt: null, decision: null, late: true });
    delete link.lateOk;
    logEvent({ op: "late-answer", link: link.id, id: req.id });
    return true;
  }

  op_notes_ack({ ids }) {
    for (const n of this.s.notes) if (ids?.includes(n.id)) n.deliveredAt = Date.now();
    return { ok: true };
  }

  // From a Claude listener that woke its session with these messages in full,
  // at the time it did (not when this runs: the woken turn may already be over)
  // (`keys`, from Antigravity's listener: see messageKey)
  op_wake_ack({ ids, keys, at }) {
    const when = at ?? Date.now();
    for (const m of this.s.messages)
      if (keys ? keys.includes(messageKey(m)) : ids?.includes(m.id)) {
        m.wakes = (m.wakes ?? 0) + 1;
        m.readAt ??= when;
        this.dropUnheard((w) => w.about === m.id, "picked up");
        m.wokenAt = Math.max(m.wokenAt ?? 0, when);
        // the end of the turn it woke was taken in first: settled now (in
        // Antigravity the end of a turn names what it handled: see op_turn_ok)
        const ended = m.toEndpoint?.app === "claude" ? this.s.endpoints?.[autoKey(m.toEndpoint)]?.lastOkAt : null;
        if (!m.settledAt && ended >= m.wokenAt) this.settleWoken(m, ended);
      }
    return { ok: true };
  }

  // From Antigravity's listener: a message it couldn't hand over, with the
  // app's reason, or doesn't know whether it did (`maybe`: it was stopped in
  // the middle; never sent twice, and an answer to it is still taken)
  op_wake_failed({ key, why, maybe }) {
    const m = this.s.messages.find((x) => messageKey(x) === key && x.toEndpoint?.app === "antigravity");
    if (!m || m.readAt || m.wokenAt) return { skipped: true };
    this.fail(m, why, { unavailable: UNAVAILABLE.test(why), lateOk: !!maybe });
    this.dropUndelivered(m, why);
    return { ok: true };
  }

  // A turn in Antigravity ended, and its hook names the messages it handled
  // ([{ key, answered }], see bridgeMessages): messages are put into running
  // turns there, so a time doesn't tell. One may be named before the
  // listener's own wake_ack is taken in.
  handledIn(endpoint, handled, at) {
    const out = this.s.messages.filter((m) => handled.some((x) => x.key === messageKey(m)) && sameEndpoint(m.toEndpoint, endpoint) && !m.settledAt && !m.failure);
    for (const m of out) {
      m.readAt ??= at;
      this.dropUnheard((w) => w.about === m.id, "picked up");
    }
    return out;
  }

  // A woken message whose turn ended: settled. A review it woke, of any kind,
  // that the turn didn't answer gets no answer from it, as when a ChatGPT
  // reviewer's turn completes without one: whoever waits is told (a turn's
  // review is sent again; it mustn't hold the next ones for good)
  settleWoken(m, at) {
    m.settledAt = at;
    if (m.kind === "review-request" && !m.answeredAt && this.s.links[m.linkId]?.active) this.fail(m, "the reviewer's turn ended without an answer", { lateOk: true });
  }

  // A Claude turn ended (Stop, turn_ok) or an API error ended it (StopFailure,
  // turn_failed), at the hook's own time `at`. Messages woken before a
  // successful end are settled; those woken before a failed end and not
  // settled get a notice to whoever waits. Times decide, not the order these
  // arrive in, so a late or repeated event can't settle or fail the wrong ones.
  endpointState(endpoint) {
    this.s.endpoints ??= {};
    return (this.s.endpoints[autoKey(endpoint)] ??= {});
  }

  // Where a chat was last seen calling from ("app", "cli" or "unknown"; see
  // surfaceFrom), reported by the server that served the call. An
  // observation, never who has the chat open now: shown, not used to deliver.
  op_seen({ endpoint, surface }) {
    if (!endpoint?.app || !endpoint.id || !SURFACES.includes(surface)) throw new Error("not a chat and surface");
    this.endpointState(endpoint).seen = { surface, at: Date.now() };
    return { ok: true };
  }

  // (`handled`, from Antigravity: which messages the turn handled)
  op_turn_ok({ endpoint, at, handled }) {
    if (!endpoint?.id || !at) return { skipped: true };
    const over = handled ? this.handledIn(endpoint, handled, at) : this.s.messages.filter((m) => sameEndpoint(m.toEndpoint, endpoint) && m.wokenAt && m.wokenAt <= at && !m.settledAt);
    for (const m of over) this.settleWoken(m, at);
    const ep = this.endpointState(endpoint);
    ep.lastOkAt = Math.max(ep.lastOkAt ?? 0, at);
    if (ep.lastFailure && ep.lastFailure.at < at) delete ep.lastFailure;
    return { ok: true };
  }

  // (from Antigravity, one the chat hadn't begun to answer may still be run by
  // the app as a turn of its own: that answer is taken)
  op_turn_failed({ endpoint, at, error, details, handled }) {
    if (!endpoint?.id || !at) return { skipped: true };
    const ep = this.endpointState(endpoint);
    // a success after it means the session has recovered
    if (!(ep.lastOkAt >= at) && !(ep.lastFailure?.at >= at)) ep.lastFailure = { at, error: error ?? "unknown", details: details ?? null };
    const why = `an error ended its turn (${error ?? "unknown"}${details ? `: ${String(details).slice(0, 300)}` : ""})`;
    const over = handled ? this.handledIn(endpoint, handled, at) : this.s.messages.filter((m) => sameEndpoint(m.toEndpoint, endpoint) && m.wokenAt && m.wokenAt <= at && !m.settledAt);
    for (const m of over) this.fail(m, why, { unavailable: UNAVAILABLE.test(`${error ?? ""} ${details ?? ""}`) || (!!handled && /quota|exhausted/i.test(why)), lateOk: !!handled?.some((x) => x.answered === false && x.key === messageKey(m)) });
    return { ok: true };
  }

  // A Claude chat working for another waits on the user to approve a tool:
  // whoever waits on what woke it is told, once per wait: a review's
  // requester, or a plain message's sender. In auto mode reviewing every turn
  // it is a note, so it can't start a turn that is reviewed again.
  op_permission_wait({ endpoint, at, what }) {
    if (!endpoint?.id || !at) return { skipped: true };
    const asked = what && String(what).replace(/^Claude needs your permission to use /, "").slice(0, 200);
    const tool = asked ? ` (${asked})` : "";
    for (const m of this.s.messages) {
      if (!watched(m) || !sameEndpoint(m.toEndpoint, endpoint)) continue;
      if (!m.wokenAt || m.wokenAt > at || m.settledAt || m.approvalToldAt >= at || this.settled(m)) continue;
      if (!this.openFor(m)) continue; // closed: no answer can come back on it
      const to = this.waitingOn(m);
      if (!to) continue;
      m.approvalToldAt = at;
      this.tellWaiting(m, to, `The Claude Code session ${endpoint.id} is waiting for the user to approve a tool in ${CLAUDE_WHERE}${tool}. Its answer to ${m.id} comes after that.`);
      logEvent({ op: "waiting", id: m.id });
    }
    return { ok: true };
  }

  // Whoever waits on m is told it waits for an approval: with the next
  // prompt for auto mode's review of a turn (a wake would start a turn that
  // is reviewed again), else by a notice that wakes it
  // (a plain message to a chat in every-turn mode: a note too, as fail() does)
  tellWaiting(m, to, text, extra = {}) {
    const note = `${text} Tell the user: ${WAIT_LINE}`;
    if (m.kind === "review-request" && this.s.links[m.linkId]?.everyTurn) this.note(to, `${m.linkId}:waiting`, note);
    else if (m.kind === "message" && this.everyTurn(to)) this.note(to, `${m.id}:waiting`, note);
    else this.post({ from: "bridge", toEndpoint: to, kind: "waiting", linkId: m.linkId, text, about: m.id, ...extra });
  }

  // that notice no longer holds: the answer is here, or the review failed
  dropWaitingNote(linkId) {
    this.s.notes = this.s.notes.filter((n) => n.deliveredAt || n.key !== `${linkId}:waiting`);
  }

  withdrawNotice(m, settled = false) {
    if (m.kind !== "waiting" || m.toEndpoint?.app !== "openai" || m.withdrawnAt) return;
    const mayBeQueued = m.dispatch?.state === "sent" || !!m.dispatch?.queueing;
    if (!mayBeQueued || !m.dispatch?.clientId) return;
    if (!settled && this.live.has(m.id)) return;
    this.withdrawn ??= new WeakSet();
    this.withdrawing ??= new WeakSet();
    this.withdrawTries ??= new WeakMap();
    if (this.withdrawn.has(m) || this.withdrawing.has(m)) return;
    const tries = this.withdrawTries.get(m) ?? 0;
    if (tries >= 3) return;
    this.withdrawing.add(m);
    this.withdrawTries.set(m, tries + 1);
    import("./codex.mjs")
      .then(({ removeQueuedNotice }) => removeQueuedNotice(m.toEndpoint.id, m.dispatch.clientId, inlineText(m)))
      .then((status) => {
        if (status === "not_found" && m.dispatch?.state !== "sent" && tries + 1 < 2) {
          logEvent({ op: "withdraw-notice", id: m.id, status, retry: true });
          if (!this.retired) {
            const delay = Math.round((tries + 1) * 2000 * WATCH_SCALE);
            setTimeout(() => !this.retired && this.dispatch(), Math.max(50, delay)).unref();
          }
          return;
        }
        logEvent({ op: "withdraw-notice", id: m.id, status: status ?? "unknown" });
        if (status === "deleted" || status === "edited" || status === "ambiguous" || status === "not_found") {
          this.withdrawn.add(m);
          if (!this.retired) {
            m.withdrawnAt = Date.now();
            m.withdrawStatus = status;
            this.save();
          }
        }
      })
      .catch((e) => {
        logEvent({ op: "withdraw-notice", id: m.id, error: e.message });
        if (!this.retired && tries + 1 < 3) {
          const delay = Math.round((tries + 1) * 2000 * WATCH_SCALE);
          setTimeout(() => !this.retired && this.dispatch(), Math.max(50, delay)).unref();
        }
      })
      .finally(() => { this.withdrawing.delete(m); });
  }

  // the waits of a chat's messages, sent or received, that can no longer be answered
  retireChatWaits(endpoint, why) {
    for (const m of this.s.messages)
      if (m.kind === "message" && (sameEndpoint(m.fromEndpoint, endpoint) || sameEndpoint(m.toEndpoint, endpoint)) && !this.openFor(m)) this.retireWaiting(m.id, why);
  }

  retireLinkWaits(linkId, why) {
    this.dropWaitingNote(linkId);
    for (const m of this.s.messages) {
      if (m.linkId !== linkId) continue;
      if (m.kind === "review-request") this.retireWaiting(m.id, why, linkId);
      else if (m.kind === "message" && !this.openFor(m)) this.retireWaiting(m.id, why);
    }
  }

  retireWaiting(id, why, linkId = null) {
    for (const w of this.s.messages) {
      if (w.kind !== "waiting" || w.about !== id) continue;
      if (w.toEndpoint?.app === "openai") w.obsolete = true;
      this.dropUndelivered(w, why);
    }
    this.dropWaitingNote(id); // the note form, for a plain message (keyed by its id)
    if (linkId) this.dropWaitingNote(linkId);
  }

  // The answer to `id` is here: a notice that it waits for an approval, not
  // delivered yet, would only contradict it
  answered(id) {
    // (taken out of delivery too: one held for its chat's settings isn't tried again)
    const about = this.s.messages.find((m) => m.id === id);
    this.retireWaiting(id, "answered", about?.kind === "review-request" ? about.linkId : null);
    this.dropUnheard((w) => w.about === id, "answered");
  }

  // A ChatGPT reviewer asked to run a command outside its sandbox and has no
  // result after a minute: it may be waiting on an approval nobody sees. Told
  // once per such request, as a possibility: its rollout records the request,
  // never the decision.
  async checkApproval(m) {
    if (m.to !== "openai" || this.settled(m)) return;
    const to = this.waitingOn(m);
    if (!to || !this.openFor(m)) return;
    const w = m.watch;
    const { rolloutOf, pendingEscalation } = await import("./codex.mjs");
    // looked for on every check until found (it may not exist yet)
    if (!w.rollout) w.rollout = rolloutOf(m.toEndpoint.id);
    if (!w.rollout) return;
    const p = pendingEscalation(w.rollout, w.since);
    // every request told is remembered: an older one still open comes back
    // as the newest once a later one has its result
    if (!p || p.partial || Date.now() - p.at < WATCH.approval || m.approvalCalls?.includes(p.callId)) return;
    Object.assign(m, { approvalToldAt: Date.now(), approvalCalls: [...(m.approvalCalls ?? []), p.callId] });
    const why = p.justification ? ` (${p.justification})` : "";
    const text = `The ChatGPT chat ${m.toEndpoint.id} asked to run a command outside its sandbox more than a minute ago and has no result yet${why}: it may be waiting for the user's approval in ChatGPT Desktop, or the command may still be running. Its answer to ${m.id} comes after that.`;
    this.tellWaiting(m, to, text, { maybe: true });
    logEvent({ op: "waiting", id: m.id, maybe: true });
  }

  post({ from, toEndpoint, kind, linkId, text, decision, lastRound, softStop, about, retry, auto, retried, maybe, everyTurn, group, short }) {
    const msg = { id: "m" + ++this.s.seq, from, to: toEndpoint.app, toEndpoint, kind, linkId, text: text.slice(0, MAX_TEXT), ts: Date.now(), readAt: null };
    // a review's request and result say whether it is a plan, and whether
    // its plan waits for the user, as its link decided (each message is
    // rendered on its own later, by the hooks too)
    const link = ["review-request", "review-result"].includes(kind) ? this.s.links[linkId] : null;
    Object.assign(msg, link?.plan && { plan: true }, link?.plan && link.noGate && !short && { noGate: true }, decision && { decision }, lastRound && { lastRound: true }, softStop && { softStop }, about && { about }, retry && { retry }, auto && { auto: true }, retried && { retried: true }, maybe && { maybe: true }, everyTurn && { everyTurn: true }, group && { group: true }, short && { short: true });
    // one for a Codex chat posted where waking ChatGPT Desktop wasn't asked
    // about (the server's op, see handle; auto mode's review, see runJob)
    // never wakes it, whatever config.json says when it's sent or sent again
    if (toEndpoint.app === "openai" && (this.noWake || link?.noWake)) msg.noWake = true;
    this.s.messages.push(msg);
    logEvent({ op: "send", id: msg.id, from, to: toEndpoint, kind, linkId, len: msg.text.length });
    return { id: msg.id };
  }

  // The reviewer this chat's auto mode keeps, while it is on, as someone to
  // message (one the bridge runs itself only answers reviews)
  autoReviewerOf(endpoint) {
    const e = endpoint && this.s.auto?.[autoKey(endpoint)];
    const main = e?.on ? reviewerOf(e) : null;
    return HEADLESS[main?.app] ? (reviewersOf(e).find((r) => !HEADLESS[r.app]) ?? null) : main;
  }

  // The chats whose auto mode, on, keeps this chat as its reviewer
  reviewedBy(endpoint) {
    return Object.entries(this.s.auto ?? {})
      .filter(([, e]) => e?.on && reviewersOf(e).some((r) => sameEndpoint(r, endpoint)))
      .map(([key]) => ({ app: key.slice(0, key.indexOf(":")), id: key.slice(key.indexOf(":") + 1) }));
  }

  // Two chats auto mode pairs (see pairedIn)
  paired(a, b) {
    return pairedIn(this.s, a, b);
  }

  // Can m still be answered: its link is open, or, a message between two
  // chats auto mode pairs (through the pairing, or on a review since
  // closed), the two are still paired
  openFor(m) {
    if (this.s.links[m.linkId]?.active) return true;
    return m.kind === "message" && this.paired(m.fromEndpoint, m.toEndpoint);
  }

  // Who bridge_send reaches: the chat on the other end of this chat's most
  // recent active link, or of the link named (the one checked before sending).
  // With no open review, auto mode's pairing: the chat's own reviewer, else
  // the one chat whose auto mode it reviews. A reply (replyTo) goes to the
  // sender of that message, on its own link, or through the pairing once that
  // link closed.
  // (`channel`: the pairing was the target checked before sending, so a link
  // opened meanwhile doesn't take its place)
  sendTarget(endpoint, linkId, replyTo, channel = false) {
    const mine = (l) => l.active && l.advisor && !HEADLESS[l.advisor.app] && onLink(l, endpoint);
    if (replyTo) {
      const orig = this.s.messages.find((m) => m.id === replyTo && sameEndpoint(m.toEndpoint, endpoint));
      if (!orig) throw new Error(`no message ${replyTo} for this chat to reply to`);
      if (notQueuedYet(this.s, orig)) throw new Error(NOT_THERE(replyTo));
      const link = this.s.links[orig.linkId];
      const to = orig.fromEndpoint ?? (link && (sameEndpoint(link.primary, endpoint) ? link.advisor : link.primary));
      if (HEADLESS[to?.app]) throw new Error(onlyReviews(to));
      if (link && mine(link)) {
        if (linkId && linkId !== link.id) throw new Error(`${replyTo} belongs to ${link.id}, not ${linkId}; try again`);
        return { link, to };
      }
      if (!linkId && this.paired(endpoint, to)) return { link: null, to };
      throw new Error(`${replyTo} belongs to a link that is no longer open`);
    }
    const link = channel ? null : linkId ? this.s.links[linkId] : Object.values(this.s.links).filter(mine).at(-1);
    if (linkId && !(link && mine(link))) throw new Error(`link ${linkId} is no longer open for this chat; try again`);
    if (link) return { link, to: sameEndpoint(link.primary, endpoint) ? link.advisor : link.primary };
    const own = this.autoReviewerOf(endpoint);
    if (own) return { link: null, to: own };
    const reviewed = this.reviewedBy(endpoint);
    if (reviewed.length === 1) return { link: null, to: reviewed[0] };
    if (reviewed.length > 1) throw new Error("this chat reviews for several chats in auto mode: answer one of their messages with reply_to");
    const e = endpoint && this.s.auto?.[autoKey(endpoint)];
    const run = [...Object.values(this.s.links).filter((l) => l.active && sameEndpoint(l.primary, endpoint)).map((l) => l.advisor), ...(e?.on ? reviewersOf(e) : [])].find((r) => HEADLESS[r?.app]);
    if (run) throw new Error(onlyReviews(run));
    throw new Error("this chat has no active link: a message goes to the other chat of an open review (bridge_review), until it's answered, or to auto mode's reviewer and back");
  }

  op_send_target({ endpoint, replyTo }) {
    const { link, to } = this.sendTarget(endpoint, undefined, replyTo);
    return { to, linkId: link?.id ?? null };
  }

  // A chat the bridge itself created to review: it stays one after
  // its link closes, so bridge_read_chat can refuse it for good
  op_reviewer_chat({ endpoint, reservedAt }) {
    if (!endpoint?.app || !endpoint?.id) throw new Error("this chat is unknown");
    this.s.reviewerChats = { ...(this.s.reviewerChats ?? {}), [`${endpoint.app}:${endpoint.id}`]: Date.now() };
    if (endpoint.app === "claude") {
      const at = Number.isFinite(reservedAt) ? reservedAt : Date.now();
      if (!this.claudeTaken(endpoint))
        this.s.provisional = { ...(this.s.provisional ?? {}), [endpoint.id]: Math.min(this.s.provisional?.[endpoint.id] ?? at, at) };
      this.s.desktopListeners = { ...(this.s.desktopListeners ?? {}), [endpoint.id]: this.s.desktopListeners?.[endpoint.id] || true };
      const lkeys = Object.keys(this.s.desktopListeners);
      if (lkeys.length > 500) delete this.s.desktopListeners[lkeys[0]];
    }
    return { ok: true };
  }

  // May this chat read the user's other chats? Not one the bridge created to
  // review, nor one reviewing through an open link, nor
  // an auto mode's reviewer between its reviews
  op_read_chat_allowed({ endpoint }) {
    if (this.s.reviewerChats?.[`${endpoint.app}:${endpoint.id}`] || standingReviewer(this.s, endpoint)) return { allowed: false };
    return { allowed: !Object.values(this.s.links).some((l) => l.active && sameEndpoint(l.advisor, endpoint)) };
  }

  // ------------------------------------------------------------ cleanup
  // The cleanup command deletes chats the bridge made, on the user's word:
  // a list first (a token for exactly it), the deletion only after a newer
  // prompt of the user's. The app calls happen in the MCP server; here, what
  // must stay, the tokens, and the chats being deleted (reserved: no review
  // may take them meanwhile).

  // a chat's record key for the cleanup: "codex:<thread>", "gemini-app:<id>",
  // "gemini-cli:<conversation>" (a headless reviewer through its conversation)
  madeKey(e) {
    if (!e?.id) return null;
    if (e.app === "openai") return `codex:${e.id}`;
    if (e.app === "antigravity") return `gemini-app:${e.id}`;
    const conversation = e.app === "gemini" && this.s.headless?.[e.id]?.conversation;
    return conversation ? `gemini-cli:${conversation}` : null;
  }

  // refused while the cleanup command is deleting the chat
  notBeingDeleted(...endpoints) {
    const now = Date.now();
    for (const e of endpoints) {
      const r = this.s.reserved?.[this.madeKey(e)];
      if (r && r.until > now) throw new Error(`that chat is being deleted by the cleanup command`);
    }
  }

  // what the cleanup must leave alone: any chat in an open review (either
  // end, or a group not settled yet), an auto mode's reviewers, a reviewer
  // the bridge is running now, the chat asking, and any being deleted
  cleanupProtected(caller) {
    const keys = new Set([this.madeKey(caller)]);
    const add = (e) => keys.add(this.madeKey(e));
    for (const l of Object.values(this.s.links)) {
      const unsettled = l.group && this.s.links[l.group] && !this.s.links[l.group].groupDone;
      if (l.active || unsettled) [l.primary, l.advisor].forEach(add);
    }
    for (const e of Object.values(this.s.auto ?? {})) if (e.on) reviewersOf(e).forEach(add);
    for (const m of this.s.messages) if (m.run && !m.run.done) add(m.toEndpoint);
    for (const [k, r] of Object.entries(this.s.reserved ?? {})) if (r.until > Date.now()) keys.add(k);
    keys.delete(null);
    return keys;
  }

  // what must stay, and what the bridge's state remembers it made (ChatGPT
  // threads from before the records in made/, the headless reviewer's conversations)
  op_cleanup_protected({ endpoint }) {
    return {
      keys: [...this.cleanupProtected(endpoint)],
      codex: Object.keys(this.s.reviewerChats ?? {}).filter((k) => k.startsWith("openai:")).map((k) => k.slice(7)),
      geminiCli: [...new Set(Object.values(this.s.headless ?? {}).filter((h) => !h.app || h.app === "gemini").map((h) => h.conversation).filter(Boolean))],
    };
  }

  // the list shown to the user: a token for exactly it (which app, which
  // chats, a ChatGPT thread's name and spawned threads), for this chat, for 10 minutes
  op_cleanup_begin({ endpoint, app, items, userAt }) {
    if (!endpoint?.id) throw new Error("this chat is unknown");
    const now = Date.now();
    this.s.cleanups = Object.fromEntries(Object.entries(this.s.cleanups ?? {}).filter(([, c]) => now - c.at < CLEANUP_TTL));
    const token = crypto.randomBytes(4).toString("hex");
    const codex = items.filter((i) => i.kind === "codex");
    this.s.cleanups[token] = {
      endpoint,
      app,
      keys: items.map((i) => `${i.kind}:${i.id}`),
      names: Object.fromEntries(codex.map((i) => [i.id, i.name])),
      kids: Object.fromEntries(codex.map((i) => [i.id, i.kids ?? []])),
      at: now,
      userAt,
    };
    return { token };
  }

  // the user said yes in a newer prompt: the listed chats that may still go,
  // reserved until done (a token is used once)
  op_cleanup_take({ endpoint, token, app, userAt }) {
    const c = this.s.cleanups?.[token];
    if (!c || Date.now() - c.at > CLEANUP_TTL) throw new Error("that list is unknown or over 10 minutes old: list again");
    if (!sameEndpoint(c.endpoint, endpoint)) throw new Error("that list was made in another chat");
    if (app && app !== c.app) throw new Error(`that list was for ${c.app}, not ${app}: list again`);
    if (!(userAt > c.userAt)) throw new Error("the user hasn't answered since the list was shown: show it and ask first");
    delete this.s.cleanups[token];
    const kept = this.cleanupProtected(endpoint);
    // a ChatGPT thread takes its spawned threads with it: kept if any of them is in use
    const withKids = (k) => [k, ...(k.startsWith("codex:") ? (c.kids?.[k.slice(6)] ?? []).map((x) => `codex:${x}`) : [])];
    const take = c.keys.filter((k) => !withKids(k).some((x) => kept.has(x)));
    // long enough for each of them (an App chat can take a minute and a half)
    const until = Date.now() + Math.max(CLEANUP_HOLD, take.length * 100_000);
    this.s.reserved = Object.fromEntries(Object.entries(this.s.reserved ?? {}).filter(([, r]) => r.until > Date.now()));
    for (const k of take.flatMap(withKids)) this.s.reserved[k] = { token, until };
    return { take, skipped: c.keys.filter((k) => !take.includes(k)), names: c.names ?? {}, kids: c.kids ?? {} };
  }

  op_cleanup_drop({ token }) {
    delete this.s.cleanups?.[token];
    return { ok: true };
  }

  // the deletions are over: what's gone leaves the bridge's records; a chat
  // whose outcome isn't known stays reserved until its time runs out
  op_cleanup_done({ token, gone = [], unknown = [] }) {
    for (const [k, r] of Object.entries(this.s.reserved ?? {})) if (r.token === token && !unknown.includes(k)) delete this.s.reserved[k];
    for (const k of gone) {
      const [kind, id] = [k.slice(0, k.indexOf(":")), k.slice(k.indexOf(":") + 1)];
      if (kind === "codex") delete this.s.reviewerChats?.[`openai:${id}`];
      if (kind === "gemini-cli") for (const [e, h] of Object.entries(this.s.headless ?? {})) if ((!h.app || h.app === "gemini") && h.conversation === id) delete this.s.headless[e];
    }
    return { ok: true };
  }

  // Claude Desktop's own id for a Claude Code session (claude://code/continue
  // opens it), reported by that session's own server. Kept only when
  // Desktop's own record says it is that session's (see desktopHostOf): the
  // id a server sees is inherited by anything a Desktop session starts. One
  // that doesn't hold is refused; what was kept for the session stays only
  // while it still holds itself. A refusal is never for good (a record
  // Desktop hasn't finished writing can match later), so the server may
  // report it again. Nothing changed: nothing saved.
  op_host({ endpoint, hostId, arm = false, disarm = false, force = false }) {
    if (endpoint?.app !== "claude") throw new Error("not a Claude Desktop session id");
    if (disarm) {
      const inUse =
        !force &&
        (Object.values(this.s.links ?? {}).some((l) => l.active && onLink(l, endpoint)) ||
          Object.values(this.s.auto ?? {}).some((e) => e?.on && reviewersOf(e).some((r) => sameEndpoint(r, endpoint))));
      if (inUse || !this.s.desktopListeners?.[endpoint.id]) return { ok: true, [UNCHANGED]: true };
      delete this.s.desktopListeners[endpoint.id];
      return { ok: true };
    }
    if (!HOST_ID.test(hostId ?? "")) throw new Error("not a Claude Desktop session id");
    const verified = desktopHostOf(endpoint.id, hostId);
    const hosts = { ...(this.s.hosts ?? {}) };
    const listeners = { ...(this.s.desktopListeners ?? {}) };
    const wasArmed = !!listeners[endpoint.id];
    let changed = false;
    if (verified) {
      if (hosts[endpoint.id] !== hostId) {
        hosts[endpoint.id] = hostId;
        changed = true;
      }
      if ((arm || listeners[endpoint.id] === true) && listeners[endpoint.id] !== hostId) {
        listeners[endpoint.id] = hostId;
        changed = true;
      }
    } else {
      if (hosts[endpoint.id] && !this.hostOf(endpoint)) {
        delete hosts[endpoint.id];
        changed = true;
      }
      if (typeof listeners[endpoint.id] === "string" && !desktopHostOf(endpoint.id, listeners[endpoint.id])) {
        delete listeners[endpoint.id];
        changed = true;
      }
    }
    const newlyArmed = verified && arm && !wasArmed;
    const out = { ok: verified, ...(newlyArmed && { newlyArmed: true }) };
    if (!changed) return { ...out, [UNCHANGED]: true };
    this.s.hosts = hosts;
    this.s.desktopListeners = listeners;
    const keys = Object.keys(this.s.hosts);
    if (keys.length > 500) delete this.s.hosts[keys[0]];
    const lkeys = Object.keys(this.s.desktopListeners);
    if (lkeys.length > 500) delete this.s.desktopListeners[lkeys[0]];
    return out;
  }

  // The kept Desktop id of a Claude chat, checked again with Desktop's record
  // each time: ids kept before that check, or by a session since removed in
  // Desktop, are never used to open anything
  hostOf(endpoint) {
    const hostId = endpoint?.app === "claude" ? this.s.hosts?.[endpoint.id] : null;
    return hostId && desktopHostOf(endpoint.id, hostId) ? hostId : null;
  }

  // Can a chat with a listener be reached now (its listener is up), and can it be
  // opened (its host id is known)? Without a listener it may be busy rather
  // than closed: still in a turn the bridge handed a message to (see
  // BUSY_MS). Its Stop arms the listener, so what's sent meanwhile reaches it
  // when that turn ends.
  op_reach({ endpoint }) {
    const l = listenerAlive(endpoint);
    const listening = !!l;
    // one from before an update: the App still runs the old version
    if (l && endpoint?.app === "antigravity" && (l.protocol ?? 0) < PROTOCOL) return { listening, old: true };
    // (in Antigravity the listener is there whenever the App is, busy or not)
    return { listening, ...(endpoint?.app === "claude" && this.s.reviewerChats?.[`claude:${endpoint.id}`] && { created: true }), busy: !listening && endpoint?.app === "claude" && this.busy(endpoint), hostId: this.hostOf(endpoint), seen: endpoint ? (this.s.endpoints?.[autoKey(endpoint)]?.seen ?? null) : null };
  }

  // Still in a turn the bridge handed a message to (see BUSY_MS)
  busy(endpoint) {
    const ep = this.s.endpoints?.[autoKey(endpoint)];
    const ended = Math.max(ep?.lastOkAt ?? 0, ep?.lastFailure?.at ?? 0);
    const now = Date.now();
    return this.s.messages.some((m) => sameEndpoint(m.toEndpoint, endpoint) && m.wokenAt > ended && now - Math.max(m.wokenAt, m.answeredAt ?? 0) < BUSY_MS);
  }

  // Free-form message (bridge_send) to the chat on the other end of this
  // chat's most recent active link, or of its auto mode pairing (see
  // sendTarget), so it is delivered and wakes it like any other message. A
  // reply (replyTo) goes to whoever sent that message, so a chat in several
  // links can't answer the wrong one. Guarded against two agents chatting in
  // a loop.
  op_send({ endpoint, text, linkId, replyTo, channel, to: checked }) {
    if (typeof text !== "string" || !text.trim()) throw new Error("empty message");
    if (text.length > MAX_TEXT) throw new Error(`message too long (${text.length} > ${MAX_TEXT})`);
    const { link, to } = this.sendTarget(endpoint, linkId, replyTo, !!channel);
    // through the pairing: to the chat checked before sending, or to none
    if (!link && checked && !sameEndpoint(to, checked)) throw new Error("auto mode's pairing changed while this message was being sent, so nothing was sent; try again");
    const recent = this.s.messages.filter((m) => m.kind === "message" && sameEndpoint(m.fromEndpoint, endpoint) && Date.now() - m.ts < PEER_BURST.windowMs).length;
    if (recent >= PEER_BURST.count) throw new Error(`more than ${PEER_BURST.count} messages in 10 minutes; looks like a loop, wait a bit`);
    const r = this.post({ from: endpoint.app, toEndpoint: to, kind: "message", linkId: link?.id ?? null, text });
    // no link: it goes through auto mode's pairing (channel)
    Object.assign(this.s.messages.at(-1), { fromEndpoint: endpoint }, replyTo && { replyTo }, !link && { channel: true });
    if (replyTo) this.answered(replyTo);
    // the chat it goes to was last seen failing: say so
    const failure = this.s.endpoints?.[autoKey(to)]?.lastFailure;
    return { ...r, to, linkId: link?.id ?? null, ...(failure && { lastFailure: failure }) };
  }

  // Unread messages, or one by id, read or not (e.g. a wake that looked cut
  // off). Messages for a specific chat only reach that chat; untargeted ones
  // any chat of the side.
  op_receive({ side, endpoint, id }) {
    const now = Date.now();
    const mine = (m) => m.to === side && (!m.toEndpoint || sameEndpoint(m.toEndpoint, endpoint));
    // (one not in a chat the bridge made yet isn't handed over here either:
    // it goes once its settings are set, see notQueuedYet)
    const out = id ? this.s.messages.filter((m) => m.id === id && mine(m)) : this.s.messages.filter((m) => mine(m) && !m.readAt && !notQueuedYet(this.s, m));
    if (id && !out.length) throw new Error(`no message ${id} for this chat`);
    if (id && notQueuedYet(this.s, out[0])) throw new Error(NOT_THERE(id));
    for (const m of out) {
      m.readAt ??= now;
      this.dropUnheard((w) => w.about === m.id, "picked up");
      // handed to a turn by this call: settled or failed with that turn
      if (chatHost(side)?.listener) m.wokenAt = Math.max(m.wokenAt ?? 0, now);
      // (in Antigravity its text isn't in the chat then: see the Stop hook)
      if (side === "antigravity") m.fetchedAt = now;
    }
    logEvent({ op: "receive", side, endpoint, ids: out.map((m) => m.id) });
    // everything nextStep reads goes along, so the instruction is the same as in a wake
    return {
      messages: out.map(({ id, from, kind, linkId, text, ts, plan, noGate, decision, lastRound, softStop, about, retry, auto, retried, maybe, everyTurn, group, short }) => ({
        id,
        from,
        kind,
        linkId,
        text,
        ts,
        plan,
        noGate,
        decision,
        lastRound,
        softStop,
        about,
        retry,
        auto,
        retried,
        maybe,
        everyTurn,
        group,
        short,
      })),
    };
  }
}

// ------------------------------------------------------------- client side

let owner = null; // BrokerState when this process owns the port
const TOKEN = token();

// the protocol of a newer version that last wrote the state, when this
// process found it so (then it takes no ownership, and says so)
let newerState = null;

function listen() {
  return new Promise((resolve) => {
    const state = new BrokerState();
    // state a newer version wrote: this older code doesn't take it over
    // (nothing ingested, dispatched or saved), whatever its records and
    // outbox files mean there now
    newerState = (state.s.protocol ?? 0) > PROTOCOL ? state.s.protocol : null;
    if (newerState) return resolve(null);
    const srv = http.createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/rpc" || req.headers["x-bridge-token"] !== TOKEN) {
        res.writeHead(403).end();
        return;
      }
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        let out;
        let stepDown = false;
        try {
          const { op, args, protocol } = JSON.parse(body);
          if ((protocol ?? 0) > PROTOCOL) {
            stepDown = true;
            out = { ok: false, stale: true, error: `broker owner runs protocol ${PROTOCOL}, client ${protocol}; stepping down` };
          } else if ((protocol ?? 0) < PROTOCOL && op !== "ping")
            // a server from before an update (its app wasn't restarted): its
            // operations may mean something else now, so none is run. A ping
            // is answered (it changes nothing): the doctor probes with
            // protocol 0, and an old server's keep-alive then sees an owner
            // and doesn't try to take over.
            out = {
              ok: false,
              error: `This app runs an older version of agent-review-bridge (protocol ${protocol ?? 0}) than the one running now (${PROTOCOL}), so nothing was done. Quit the app fully and open it again to load the update.`,
            };
          else out = { ok: true, result: state.handle(op, args || {}) };
        } catch (e) {
          out = { ok: false, error: errText(e) };
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
        if (stepDown) stepDownNow();
      });
    });
    const stepDownNow = () => {
      logEvent({ op: "broker-step-down", pid: process.pid, protocol: PROTOCOL });
      clearInterval(state.ingestTimer);
      state.retired = true; // reads still running are dropped
      srv.close();
      srv.closeAllConnections?.();
      if (owner === state) owner = null;
    };
    // the state as kept turned out to be a newer version's once it could be
    // read (it couldn't be when this process started): not taken over, as
    // above, and nothing of it touched
    const newerFound = () => {
      newerState = state.newerProtocol;
      logEvent({ op: "state-newer", protocol: newerState });
      stepDownNow();
    };
    srv.once("error", () => resolve(null));
    srv.listen(PORT, "127.0.0.1", () => {
      srv.unref();
      logEvent({ op: "broker-start", pid: process.pid });
      // only the owner that holds the port changes the state's files (see
      // adopt); a file that can't be read is read again for a moment first
      waitForReadableState();
      const took = state.adopt();
      if (took === "newer") {
        newerFound();
        return resolve(null);
      }
      if (took === "adopted") {
        state.ingestOutbox();
        state.dispatch(); // messages left undelivered by a previous owner
      }
      let lastWatch = 0;
      state.ingestTimer = setInterval(() => {
        // (the state as kept couldn't be read: read again; nothing else runs
        // until it is)
        if (state.stateWait) {
          const now = state.adopt();
          if (now === "newer") return newerFound();
          if (now !== "adopted") return;
          state.dispatch();
        }
        state.ingestOutbox();
        if (Date.now() - lastWatch >= Math.min(2000, WATCH.first)) {
          lastWatch = Date.now();
          state.watchTick();
        }
      }, Math.min(500, WATCH.first));
      state.ingestTimer.unref();
      resolve(state);
    });
  });
}

function post(op, args) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: PORT, path: "/rpc", method: "POST", headers: { "x-bridge-token": TOKEN, "content-type": "application/json" } },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          let r;
          try {
            r = JSON.parse(body);
          } catch {
            return reject(new Error(`broker HTTP ${res.statusCode}`));
          }
          if (r.ok) return resolve(r.result);
          const e = new Error(r.error);
          if (r.stale) e.code = "STALE_OWNER";
          reject(e);
        });
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ op, args, protocol: PROTOCOL }));
  });
}

let triedListen = false;

// Long-lived processes (the MCP servers) keep a broker owner alive: if the
// owner dies, the next ping takes over within intervalMs, so hook requests in
// outbox/ never wait for some unrelated call to come along.
export function keepOwner(intervalMs = 2000) {
  const t = setInterval(() => call("ping").catch(() => {}), intervalMs);
  t.unref();
  return t;
}

export async function call(op, args = {}) {
  if (!owner && !triedListen) {
    triedListen = true;
    owner = await listen();
  }
  if (owner) return owner.handle(op, args);
  try {
    return await post(op, args);
  } catch (e) {
    if (e.code !== "ECONNREFUSED" && e.code !== "ECONNRESET" && e.code !== "STALE_OWNER") throw e;
    // previous owner is gone or just stepped down; take over
    for (let i = 0; i < 10 && !owner; i++) {
      owner = await listen();
      if (!owner) await sleep(100);
    }
    if (owner) return owner.handle(op, args);
    if (newerState)
      throw new Error(
        `The bridge's state was last written by a newer version of agent-review-bridge (protocol ${newerState}) than this app runs (${PROTOCOL}), so nothing was done. ` +
          `Quit the app fully and open it again to load the update. (If you went back to an older version on purpose, remove ${STATE_FILE} to start over; open reviews are lost.)`,
      );
    return post(op, args);
  }
}
