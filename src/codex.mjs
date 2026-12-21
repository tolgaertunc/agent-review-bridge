// Drive ChatGPT Desktop threads through the app's own queue (experimental,
// undocumented, measured on the app itself). A private
// `codex app-server` started from the app's bundled CLI shares the app's
// state (threads, queue). Prompts are
// queued from that process and the desktop app runs them:
// - a thread the app has loaded picks its queue up by itself (~2 s);
// - an unloaded one needs codex://threads/wake/<id> (harmless when empty).
// Never queue onto a thread the private server has loaded and idle: it would
// run the turn itself, headless. So: create in one session, queue in another.

import { spawn } from "node:child_process";
import readline from "node:readline";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findCodexCli, openUrl, dataDir, codexHome, commandOf } from "./platform.mjs";
import { assemble, normalizeName, inFolder, short, untitled } from "./readchat.mjs";
import { NOT_SET, openElsewhere } from "./config.mjs";
import { errText } from "./common.mjs";
import { readJson } from "./files.mjs";

// No call waits for ever: an app-server that doesn't answer is given up on
const RPC_MS = 60_000;

export class AppServer {
  static async open({ debug = false, timeoutMs = RPC_MS } = {}) {
    const bin = findCodexCli();
    // (definite: nothing can reach ChatGPT until that changes, unlike a slow start)
    if (!bin) throw Object.assign(new Error("ChatGPT Desktop's codex CLI not found (set AGENT_REVIEW_BRIDGE_CODEX_BIN)"), { definite: true });
    const s = new AppServer(bin, debug);
    try {
      await s.rpc("initialize", { clientInfo: { name: "agent-review-bridge", version: "0.1.0" }, capabilities: { experimentalApi: true } }, { timeoutMs });
      s.notify("initialized");
      return s;
    } catch (e) {
      s.close();
      throw e;
    }
  }

  constructor(bin, debug) {
    this.bin = bin;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Set();
    // without our own MCP server: one spawned here would grab the broker and
    // die with this short-lived process
    const [cmd, argv] = commandOf(bin, ["-c", "mcp_servers.agent_review_bridge.enabled=false", "app-server"]);
    this.proc = spawn(cmd, argv, { stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stderr.on("data", (d) => debug && process.stderr.write(d));
    // a process that dies or can't start fails every call still waiting
    const gone = (why) => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error(`codex app-server ${why}`));
      this.pending.clear();
    };
    this.proc.on("exit", (code, signal) => gone(`exited (${signal ?? code})`));
    this.proc.on("error", (e) => gone(`failed (${e.message})`));
    this.proc.stdin.on("error", () => {}); // writing to a dead process
    readline.createInterface({ input: this.proc.stdout }).on("line", (line) => {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.id != null && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? reject(Object.assign(new Error(`${m.error.message ?? JSON.stringify(m.error)}`), { code: m.error.code })) : resolve(m.result);
      } else if (m.method) for (const l of this.listeners) l(m);
    });
  }

  rpc(method, params, { timeoutMs = RPC_MS } = {}) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error("codex app-server is closed"));
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex app-server didn't answer ${method} within ${timeoutMs / 1000} s`));
      }, timeoutMs);
      const done = (fn) => (v) => {
        clearTimeout(timer);
        fn(v);
      };
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) });
      this.proc.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }

  notify(method, params) {
    this.proc.stdin.write(JSON.stringify({ method, ...(params && { params }) }) + "\n");
  }

  onNotification(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  close() {
    try {
      this.proc.stdin.end();
    } catch {
      // already gone
    }
    this.proc.kill();
  }
}

// Fresh session per call, so the private server never holds the thread loaded.
// With deadlineMs, starting the server and the work each get that long; past
// it the call fails and the server is killed.
async function withServer(fn, { deadlineMs, ...opts } = {}) {
  const s = await AppServer.open({ ...opts, ...(deadlineMs && { timeoutMs: deadlineMs }) });
  let timer;
  try {
    const work = fn(s);
    if (!deadlineMs) return await work;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer from ChatGPT Desktop within ${deadlineMs / 1000} s`)), deadlineMs);
    });
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
    s.close();
  }
}

export class ModelChoiceError extends Error {}

// What an app-server without the method answers (measured: -32600 "unknown
// variant `model/list`"; -32601 is JSON-RPC's own "method not found")
const unsupported = (e) => e.code === -32601 || /unknown variant `model\/list`|method not found|unknown method/i.test(e.message);

// The models this account can use, in the app's own order (hidden ones too, so
// a name typed exactly still works); null only when this app version has no
// model list. Any other failure stops the thread from being made: unchecked,
// a wrong name would make a thread that can't run.
async function listModels(s) {
  const models = [];
  let cursor = null;
  try {
    do {
      const r = await s.rpc("model/list", { includeHidden: true, ...(cursor && { cursor }) });
      if (!Array.isArray(r?.data)) throw new Error("unexpected answer");
      models.push(...r.data);
      cursor = r.nextCursor;
    } while (cursor);
  } catch (e) {
    if (!models.length && !cursor && unsupported(e)) return null;
    throw new ModelChoiceError(`Nothing was created: ChatGPT's model list couldn't be read (${e.message}). Try again, or leave out the model to use ChatGPT's default.`);
  }
  return models;
}

const sameName = (a, b) => typeof a === "string" && a.trim().toLowerCase().replace(/\s+/g, "-") === b.trim().toLowerCase().replace(/\s+/g, "-");

// The app's id for a chosen model (its id, or its display name as shown in the
// picker), checked before a thread is made: thread/start takes any name, and
// the thread then only says "This model isn't available". An effort the model
// doesn't offer is refused the same way.
export function pickModel(models, model, effort) {
  if (!models || !model) return model;
  const m = models.find((x) => [x.id, x.model, x.displayName].some((n) => sameName(n, model)));
  if (!m) {
    const names = models.filter((x) => !x.hidden).map((x) => `${x.model} (${x.displayName})`);
    throw new ModelChoiceError(
      `Nothing was created: ChatGPT has no model "${model}". Its models: ${names.join(", ")}. ` +
        "Call again with one of these; if the user's choice isn't clearly one of them, ask the user.",
    );
  }
  const efforts = (m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort);
  if (effort && efforts.length && !efforts.includes(effort))
    throw new ModelChoiceError(`Nothing was created: ${m.model} has no effort "${effort}". Its efforts: ${efforts.join(", ")}.`);
  return m.model;
}

// New named thread with a chosen model, without running a model turn
// (`inject_items` is what makes a turn-less thread persist)
// (`effort` is set both as a config override and as a thread setting, so it
// holds whichever the desktop app picks up when it resumes the thread)
export function createThread(args, opts) {
  return withServer((s) => createThreadOn(s, args), opts);
}

// (on a given app-server session, so tests can stand one in)
// (`permissions`: its sandbox and approvals, codexPermissions())
export async function createThreadOn(s, { model, effort, cwd, name, seed, permissions, onCreated }) {
  if (model) model = pickModel(await listModels(s), model, effort);
  const r = await s.rpc("thread/start", {
    model: model ?? null,
    cwd: cwd ?? process.cwd(),
    ...permissions,
    ...(effort && { config: { model_reasoning_effort: effort } }),
  });
  const threadId = r.thread.id;
  onCreated?.(threadId); // on record before anything else can fail
  if (effort) await s.rpc("thread/settings/update", { threadId, effort });
  const text = seed ?? "This thread is driven by agent-review-bridge.";
  await s.rpc("thread/inject_items", { threadId, items: [{ type: "message", role: "developer", content: [{ type: "input_text", text }] }] });
  if (name) await s.rpc("thread/name/set", { threadId, name });
  return { threadId, model: r.model };
}

// Queue a prompt for the desktop app and make sure it picks it up. clientId
// comes back on the turn's user message, so the turn can be found later.
// `wanted()`, asked once the app-server is up and right before queueing:
// false sends nothing (the prompt was called off meanwhile, or the record
// that it is being queued couldn't be kept). Once queued, it is sent: it
// can't be called back. An error ChatGPT answers the queueing with (one with
// a code) means it wasn't queued (`definite`); a timeout or a lost
// connection leaves it unknown.
export async function sendToThread(threadId, prompt, { wake = true, clientId = crypto.randomUUID(), wanted, ...opts } = {}) {
  const queued = await withServer(async (s) => {
    if (wanted && !wanted()) throw new Error(NOT_WANTED);
    const r = await s.rpc("thread/queue/add", { threadId, input: [{ type: "text", text: prompt }], clientUserMessageId: clientId }).catch((e) => {
      throw e.code != null ? Object.assign(e, { definite: true }) : e;
    });
    return r.queuedSubmission.id;
  }, opts);
  if (wake) wakeThread(threadId);
  return { queued, clientId };
}

// A chat's sandbox and approvals (codexPermissions()), set before a message
// to a chat the bridge made, in a session of its own: the chat is loaded with
// them (thread/resume) and let go again, and the session that queues the
// message (sendToThread) never has it loaded (see the top of this file). Not
// while the chat's queue holds anything: loaded here, the chat could run it
// itself. Then ChatGPT Desktop is woken to run what's queued, if this
// delivery may wake it (`wake`, see codexWakes). Throws NOT_SET's error when
// they can't be set. A chat another process has open (measured with ChatGPT
// Desktop: "already has an active writer") can't be loaded here, so there
// they can't be set at all: { applied: false, why }, and the message goes all
// the same (the user's choice), with the chat's permissions unknown.
// Otherwise { applied: true }: ChatGPT took them (not proof of what it runs
// the turn with: in a folder Codex isn't told to trust, it ran read-only).
export async function setPermissions(threadId, permissions, { wake = false, ...opts } = {}) {
  try {
    return await withServer((s) => setPermissionsOn(s, threadId, permissions), opts);
  } catch (e) {
    if (!e.queued) throw e;
    if (wake) wakeThread(threadId);
    throw Object.assign(new Error(`${e.message}; ${wake ? "ChatGPT Desktop was woken to run them" : "they run once this chat is open in ChatGPT Desktop or the Codex CLI"}`), { woken: wake });
  }
}

// (on a given app-server session, so tests can stand one in)
export async function setPermissionsOn(s, threadId, permissions) {
  const notSet = (e, queued = 0) => Object.assign(new Error(`${NOT_SET}: ${errText(e)}`), { queued, cause: e });
  // a refusal from ChatGPT is held and tried again, unless thread/read says
  // the chat isn't there (as measured, see NO_SUCH_THREAD): that won't change
  // (definite). Anything else, thread/read failing too, is never taken for that.
  const refused = async (e) => {
    const gone = await s.rpc("thread/read", { threadId }).then(
      () => false,
      (r) => NO_SUCH_THREAD.test(String(r?.message ?? "")),
    );
    return gone ? Object.assign(new Error(`ChatGPT has no chat ${threadId} (${errText(e)})`), { definite: true, cause: e }) : notSet(e);
  };
  // (only a list read as one says the queue is empty: loading the chat with
  // anything queued could run it here)
  let list;
  try {
    list = (await s.rpc("thread/queue/list", { threadId }))?.data;
  } catch (e) {
    throw e.code != null ? await refused(e) : notSet(e);
  }
  if (!Array.isArray(list)) throw notSet(new Error("the chat's queue couldn't be read"));
  if (list.length) throw notSet(new Error(`the chat still has ${list.length} message(s) queued, which loading it here could run`), list.length);
  try {
    await s.rpc("thread/resume", { threadId, excludeTurns: true, ...permissions });
  } catch (e) {
    // (the one failure the message goes on after: measured on thread/resume only)
    const why = errText(e);
    if (HELD_OPEN.test(why)) return { applied: false, why: openElsewhere(why) };
    throw e.code != null ? await refused(e) : notSet(e);
  }
  // (the session ends right after, which lets it go too)
  await s.rpc("thread/unsubscribe", { threadId }).catch(() => {});
  return { applied: true };
}

// Wake ChatGPT Desktop to run what a chat has queued
export const wakeThread = (threadId) => openUrl(`codex://threads/wake/${threadId}`);

// what thread/resume answers for a chat another process has loaded
const HELD_OPEN = /already has an active writer/i;

// what a send called off before it was queued fails with
export const NOT_WANTED = "not sent: called off before it was queued";

// Tests stand in for ChatGPT with <data dir>/fake-codex.json:
// { limits: <account/rateLimits/read answer>, turns: { <clientId>: {state, error} }, hang: true }
function fake() {
  if (!process.env.AGENT_REVIEW_BRIDGE_FAKE_CODEX) return null;
  return readJson(path.join(dataDir(), "fake-codex.json"), {});
}
const hang = () => new Promise(() => {});

// ChatGPT's usage limits, read with a short deadline. blocked: ordinary use
// isn't allowed and there are no credits; resetsAt (ms) is when the window
// that is full opens again.
export async function readLimits({ timeoutMs = 8000, ...opts } = {}) {
  const f = fake();
  let r;
  if (f) {
    if (f.hang) await Promise.race([hang(), new Promise((_, rej) => setTimeout(() => rej(new Error("fake hang")), timeoutMs))]);
    r = f.limits ?? {};
  } else r = await withServer((s) => s.rpc("account/rateLimits/read", null, { timeoutMs }), { deadlineMs: timeoutMs, ...opts });
  return summarizeLimits(r);
}

export function summarizeLimits(r) {
  const snap = r?.rateLimitsByLimitId?.codex ?? r?.rateLimits ?? null;
  const credits = !!(snap?.credits?.hasCredits || snap?.credits?.unlimited);
  const win = (w) => w && { usedPercent: w.usedPercent, resetsAt: w.resetsAt ? w.resetsAt * 1000 : null };
  const windows = [snap?.primary, snap?.secondary].filter(Boolean);
  const full = windows.filter((w) => w.usedPercent >= 100 && w.resetsAt);
  return {
    blocked: r?.ordinaryUsageAllowed === false && !credits,
    resetsAt: full.length ? Math.max(...full.map((w) => w.resetsAt)) * 1000 : null,
    primary: win(snap?.primary),
    secondary: win(snap?.secondary),
    credits,
  };
}

// Where a thread's rollout is. Current threads have UUIDv7 ids, whose first 48
// bits are when they were made, and the rollout sits in that day's folder (local
// time); the days around it cover a clock change. Older threads (v4 ids) aren't
// found: null, as when it isn't there.
export function rolloutOf(threadId) {
  const hex = String(threadId).replace(/-/g, "");
  if (hex[12] !== "7") return null; // not a UUIDv7
  const ms = parseInt(hex.slice(0, 12), 16);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const pad = (n) => String(n).padStart(2, "0");
  for (const shift of [0, -86_400_000, 86_400_000]) {
    const d = new Date(ms + shift);
    const dir = path.join(codexHome(), "sessions", String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    const hit = names.find((n) => n.startsWith("rollout-") && n.endsWith(`-${threadId}.jsonl`));
    if (hit) return path.join(dir, hit);
  }
  return null;
}

// The newest request in a rollout to run a command outside the sandbox that has
// no result yet and was made at or after `since` (ms): { callId, at,
// justification }, null, or { partial: true } when the last line isn't fully
// written (decide nothing on it). Only the end of the file is read. The rollout
// records the request, never the approval decision.
//
// A command that runs long hands back an interim output ("Script running with
// cell ID …" from exec, "Process running with session ID …" from exec_command)
// and goes on in the background; a later wait (cell_id) or write_stdin
// (session_id) call reports on it. Such a request stays open until one of those
// reports says it's done. An exec call's notify() outputs don't end it either.
const ROLLOUT_TAIL = 512 * 1024;
export function pendingEscalation(file, since) {
  let text;
  let cut;
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      // one byte before the tail too, so a tail that begins right after a newline
      // keeps its first line
      const start = Math.max(0, size - ROLLOUT_TAIL - 1);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      text = buf.toString("utf8");
      cut = start > 0;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  // a read that began mid-file drops everything up to its first newline
  const lines = (cut ? text.slice(text.indexOf("\n") + 1) : text).split("\n");
  const last = lines.at(-1) === "" ? null : lines.pop(); // not followed by a newline yet
  if (last !== null) {
    try {
      JSON.parse(last);
      lines.push(last);
    } catch {
      return { partial: true };
    }
  }
  const open = new Map(); // call_id -> request
  const running = new Map(); // "cell:<id>" or "session:<id>" -> request
  const reports = new Map(); // call_id of a wait / write_stdin -> request
  // what an output says about its command, read from its header (the lines
  // before "Output:", never the command's own output): "done", "running" with
  // the cell or session it goes on in, or null when it has no such header
  const statusOf = (out) => {
    const t = Array.isArray(out) ? out.map((x) => (typeof x?.text === "string" ? x.text : "")).join("\n") : String(out ?? "");
    const head = t.split(/^Output:/m)[0];
    if (/^(Script completed|Script failed|Process exited with code)\b/m.test(head)) return { done: true };
    const cell = head.match(/^Script running with cell ID (\S+)/m)?.[1];
    if (cell) return { running: `cell:${cell}` };
    const session = head.match(/^Process running with session ID (\d+)/m)?.[1];
    return session ? { running: `session:${session}` } : null;
  };
  for (const line of lines) {
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    const p = r?.type === "response_item" ? r.payload : null;
    if (!p?.call_id) continue;
    if (p.type === "custom_tool_call_output" || p.type === "function_call_output") {
      const req = open.get(p.call_id) ?? reports.get(p.call_id);
      if (!req) continue;
      const st = statusOf(p.output);
      // an exec output without a header is one of its notify() calls, which add
      // outputs while it runs (the request's own exec, or an exec that reports
      // on it); any other output without one (an error, a refusal, an older
      // tool's result) is the result
      if (!st && p.type === "custom_tool_call_output") continue;
      reports.delete(p.call_id);
      if (st?.running) running.set(st.running, req); // still running: not its result yet
      else {
        open.delete(req.callId);
        for (const [k, v] of running) if (v === req) running.delete(k);
      }
    } else if (p.type === "custom_tool_call" || p.type === "function_call") {
      const call = String(p.input ?? p.arguments ?? "");
      // a report on a command that is still running
      const cell = call.match(/cell_id"?\s*:\s*"([^"]+)"/)?.[1];
      const session = call.match(/session_id"?\s*:\s*"?(\d+)/)?.[1];
      const req = (cell && running.get(`cell:${cell}`)) || (session && running.get(`session:${session}`));
      if (req) {
        reports.set(p.call_id, req);
        continue;
      }
      // the parameter itself, not the word in a command or text
      if (!/sandbox_permissions["']?\s*:\s*["']require_escalated["']/.test(call)) continue;
      const at = Date.parse(r.timestamp);
      if (!(at >= since)) continue;
      const raw = call.match(/justification"?\s*:\s*"((?:[^"\\]|\\.)*)"/)?.[1] ?? null;
      let why = raw;
      try {
        why = raw && JSON.parse(`"${raw}"`); // a JSON or JS string literal's escapes
      } catch {
        // keep it as written
      }
      open.set(p.call_id, { callId: p.call_id, at, justification: why && why.slice(0, 200) });
    }
  }
  return [...open.values()].at(-1) ?? null;
}

// What became of a queued prompt: the turn whose user message carries its
// clientId (completed, failed, interrupted, inProgress, with completedAt once
// it is over), still "queued", or "unknown" (not among the latest turns, nor
// in the queue). Only the latest 100 turns are searched, so "unknown" means
// "not seen there", not proof that it never arrived.
export async function turnOf(threadId, clientId, { timeoutMs = 15_000, ...opts } = {}) {
  const f = fake();
  if (f) {
    if (f.hang) return Promise.race([hang(), new Promise((_, rej) => setTimeout(() => rej(new Error("fake hang")), timeoutMs))]);
    return f.turns?.[clientId] ?? { state: "unknown" };
  }
  return withServer(
    async (s) => {
      // the queue first: a prompt that leaves it between the two reads is then
      // among the turns, never missed by both
      // (seen queued: that's the answer, whatever the turns would say)
      const q = await s.rpc("thread/queue/list", { threadId }, { timeoutMs });
      if ((q?.data ?? []).some((x) => x.clientUserMessageId === clientId)) return { state: "queued" };
      const t = await s.rpc("thread/turns/list", { threadId, limit: 100, itemsView: "summary" }, { timeoutMs });
      const turn = (t?.data ?? []).find((x) => (x.items ?? []).some((i) => i.type === "userMessage" && i.clientId === clientId));
      if (turn) return { state: turn.status, error: turn.error ?? null, completedAt: turn.completedAt ?? null };
      return { state: "unknown" };
    },
    { deadlineMs: timeoutMs, ...opts },
  );
}

// ------------------------------------------------- chats, for bridge_read_chat
// Read-only calls (measured on 0.166, also with the app closed): thread/list
// (names, paged, archived too), thread/items/list (sortDirection "desc" pages
// newest first; a cursor gives the same page again) and thread/read.

// One app-server session for a whole bridge_read_chat call
export const withChatgpt = (fn, opts) => withServer(fn, { deadlineMs: 60_000, ...opts });

export class ChatMovedError extends Error {}

// A search of ChatGPT's chats, in the time it has left: startup and the work get
// that time each, so about twice that at worst. With none left, nothing starts.
export async function searchChatgpt(args, { open = withChatgpt } = {}) {
  const left = args.deadline - Date.now();
  if (!(left > 0)) return { complete: false, scope: "none searched (time limit reached)" };
  return open((s) => findChatgpt(s, args), { deadlineMs: left });
}

// What thread/read answers, as measured, for a well-formed id it doesn't have and
// for a malformed one (it does read existing and archived threads that weren't
// loaded). Anything else is the app not answering, never "no such chat".
const NO_SUCH_THREAD = /^(?:thread not loaded: |invalid thread id: )/;
class NoSuchThread extends Error {}

const RAW_PAGE = 50;
export const RAW_BUDGET = 20; // raw pages per read call

// a missing method, in any version
const cantList = (e) =>
  e.code === -32601 || /unknown variant `thread\//.test(e.message) ? new Error("this ChatGPT version can't list its chats") : e;

const LIST_PAGE = 100; // threads per page of thread/list
const listThreads = (s, archived, cursor, filter) => s.rpc("thread/list", { limit: LIST_PAGE, ...filter, ...(archived && { archived: true }), ...(cursor && { cursor }) });

const threadName = (t) => t.name || untitled(t.preview);
const asChat = (t, archived) => ({
  app: "chatgpt",
  id: t.id,
  name: threadName(t),
  folder: t.cwd ?? null,
  updated: t.updatedAt ? t.updatedAt * 1000 : null,
  ...(archived && { archived: true }),
});

export async function chatgptMeta(s, id) {
  try {
    return asChat((await s.rpc("thread/read", { threadId: id })).thread);
  } catch (e) {
    if (e.code === -32600 && NO_SUCH_THREAD.test(e.message ?? "")) throw new NoSuchThread();
    throw cantList(e);
  }
}

// For the cleanup command. Listing every thread can hang on a machine with
// many (measured: the app server stops answering a few pages in), so the
// bridge's threads are found by a search for their name, and any other one
// is read on its own. A thread a fork still references can't be deleted
// (measured: the app refuses); one already gone answers "no rollout found".
const shape = (t) => ({ id: t.id, name: t.name ?? "", forkedFromId: t.forkedFromId ?? null, parentThreadId: t.parentThreadId ?? null });

// Every thread the filter matches, active ones first, then archived. An error
// on any page fails it all: a partial list must never look complete.
async function eachThread(s, filter, each) {
  try {
    for (const archived of [false, true]) {
      let cursor = null;
      do {
        const r = await listThreads(s, archived, cursor, filter);
        for (const t of r.data ?? []) each(t);
        cursor = r.nextCursor ?? null;
      } while (cursor);
    }
  } catch (e) {
    throw cantList(e);
  }
}

export async function threadsNamed(s, term) {
  const out = [];
  await eachThread(s, { searchTerm: term }, (t) => {
    if (!out.some((o) => o.id === t.id)) out.push(shape(t));
  });
  return out;
}

// the threads spawned under one, at any depth, active and archived (the
// list's ancestor filter answers at once where a full listing hangs)
export async function threadsUnder(s, id) {
  const out = new Set();
  await eachThread(s, { ancestorThreadId: id }, (t) => {
    if (t.id !== id) out.add(t.id);
  });
  return [...out].sort();
}

// one thread as it is now, or null when it's gone
export async function threadInfo(s, id) {
  try {
    return shape((await s.rpc("thread/read", { threadId: id })).thread);
  } catch (e) {
    if (e.code === -32600 && NO_SUCH_THREAD.test(e.message ?? "")) return null;
    throw cantList(e);
  }
}

export async function deleteThread(s, id) {
  try {
    await s.rpc("thread/delete", { threadId: id });
    return { ok: true };
  } catch (e) {
    const why = errText(e);
    return /no rollout found/i.test(why) ? { gone: true } : { error: why.slice(0, 300) };
  }
}

// By name and/or folder, over every thread (archived ones in a second pass),
// newest first. Only the deadline stops it, and then it says so.
export async function findChatgpt(s, { name, folder, archived, add, deadline = Infinity }) {
  const want = name ? normalizeName(name) : null;
  let seen = 0;
  try {
    for (const arch of archived ? [false, true] : [false]) {
      let cursor = null;
      do {
        if (Date.now() > deadline) return { complete: false, scope: `${seen} chats, the newest (time limit reached)` };
        const r = await listThreads(s, arch, cursor);
        for (const t of r.data ?? []) {
          seen++;
          const c = asChat(t, arch);
          if ((!folder || inFolder(c.folder, folder)) && (!want || normalizeName(c.name).includes(want))) add(c);
        }
        cursor = r.nextCursor ?? null;
      } while (cursor);
    }
    return { complete: true, scope: `${seen} chats${archived ? " (archived too)" : ""}` };
  } catch (e) {
    throw cantList(e);
  }
}

// The app's own context around what the user typed (measured: an
// <in-app-browser-context source="ambient-ui-state"> block, then "## My
// request:"), left out like the app's notices on the Claude side
const AMBIENT = /<([a-z][\w-]*-context)\b[^>]*source="ambient[^"]*"[^>]*>[\s\S]*?<\/\1>/g;
const userText = (t) => {
  const s = t.replace(AMBIENT, "").trim();
  return s === t.trim() ? t : s.replace(/^##\s*My request:\s*/i, "");
};

// One thread item as a unit (see src/readchat.mjs)
export function itemUnit({ item }) {
  const key = item.id;
  const at = item.startedAtMs ?? null;
  switch (item.type) {
    case "userMessage": {
      const text = (item.content ?? []).map((c) => (c.type === "text" ? userText(c.text) : `[${c.type}]`)).join("\n");
      return { key, kind: "user", at, text };
    }
    case "agentMessage":
      if (!item.text?.trim()) return { key, kind: "drop:" };
      return { key, kind: item.phase === "commentary" ? "interim" : "final", at, text: item.text };
    case "reasoning":
      return { key, kind: "drop:thinking" };
    case "commandExecution": {
      const cmd = item.commandActions?.map((a) => a.command).join("; ") || item.command;
      const outcome = item.exitCode != null ? `exit ${item.exitCode}` : item.status === "completed" ? "done" : `${item.status ?? "no result recorded"} (an attempt)`;
      return { key, kind: "tool", at, tools: [`ran: ${short(cmd)} (${outcome})`] };
    }
    case "fileChange": {
      const files = (item.changes ?? []).map((c) => `${c.kind?.type ?? "change"} ${c.path}`).join(", ");
      const outcome = item.status === "completed" ? "applied" : `${item.status ?? "no result recorded"} (an attempt)`;
      return { key, kind: "tool", at, tools: [`edited: ${short(files)} (${outcome})`] };
    }
    case "webSearch":
      return { key, kind: "tool", at, tools: [`searched the web: ${short(item.action?.queries?.join(" | ") || item.query)}`] };
    case "mcpToolCall":
      return { key, kind: "tool", at, tools: [`called ${item.server}.${item.tool} (${item.error ? "failed" : (item.status ?? "no result recorded")})`] };
    default:
      return { key, kind: "tool", at, tools: [`${item.type}`] };
  }
}

// Units newest first, as { unit, pos } where pos = { pc, b }: the provider
// cursor that fetched the raw page holding the unit, and the unit's id. A
// resume fetches that page again and goes on after b. New items arrive at the
// newest end, so a cursor-fetched page stays put; the very first page (pc
// null) can shift, and then b is looked for from the newest on. Not found
// within the budget: ChatMovedError, never a skip.
export async function* chatgptStream(s, threadId, resume, { budget = RAW_BUDGET } = {}) {
  let pc = resume ? resume.pc : null;
  let seeking = resume ? resume.b : null;
  let fromNewest = !resume || resume.pc === null;
  let pages = 0;
  for (;;) {
    if (pages >= budget) {
      if (seeking) throw new ChatMovedError();
      yield { budget: true };
      return;
    }
    let r;
    try {
      r = await s.rpc("thread/items/list", { threadId, limit: RAW_PAGE, sortDirection: "desc", ...(pc && { cursor: pc }) });
    } catch (e) {
      throw cantList(e);
    }
    pages++;
    let data = r.data ?? [];
    if (seeking) {
      const i = data.findIndex((d) => d.item?.id === seeking);
      if (i === -1) {
        if (!fromNewest) {
          // the page it was on is gone: look from the newest on
          fromNewest = true;
          pc = null;
          continue;
        }
        if (!r.nextCursor) throw new ChatMovedError();
        pc = r.nextCursor;
        continue;
      }
      data = data.slice(i + 1);
      seeking = null;
    }
    for (const d of data) yield { unit: itemUnit(d), pos: { pc, b: d.item.id } };
    if (!r.nextCursor) return;
    pc = r.nextCursor;
  }
}

// One page of a thread on a given session: { meta, page }, { moved: true }, or
// { missing: true } if there's no such thread
export async function readChatgptPage(s, id, { resume, limit, includeTools, budget }) {
  try {
    const meta = await chatgptMeta(s, id);
    return { meta, page: await assemble(chatgptStream(s, id, resume, { budget }), { limit, includeTools }) };
  } catch (e) {
    if (e instanceof ChatMovedError) return { moved: true };
    if (e instanceof NoSuchThread) return { missing: true };
    throw e;
  }
}

export function listQueue(threadId, opts) {
  return withServer(async (s) => (await s.rpc("thread/queue/list", { threadId })).data, opts);
}

// A queued approval notice can outlive the approval itself. Never touch a
// different submission or a notice the user has edited in the queue.
// Returns "deleted" | "not_found" | "ambiguous" | "edited".
export async function removeNoticeOn(s, threadId, clientId, prompt) {
  if (!clientId || !prompt) return "not_found";
  const matches = [];
  let cursor = null;
  for (let page = 0; page < 10; page++) {
    const res = (await s.rpc("thread/queue/list", { threadId, ...(cursor && { cursor }) })) ?? {};
    if (!Array.isArray(res.data)) throw new Error("unexpected thread/queue/list response");
    for (const q of res.data) if (q.clientUserMessageId === clientId) matches.push(q);
    if (!res.nextCursor || res.nextCursor === cursor) break;
    cursor = res.nextCursor;
  }
  if (matches.length === 0) return "not_found";
  if (matches.length > 1) return "ambiguous";
  const [{ id, input }] = matches;
  if (!id || input?.length !== 1 || input[0].type !== "text" || input[0].text !== prompt || input[0].text_elements?.length) return "edited";
  await s.rpc("thread/queue/delete", { threadId, queuedSubmissionId: id });
  return "deleted";
}

export async function removeQueuedNotice(threadId, clientId, prompt) {
  const f = fake();
  if (f) {
    if (!f.withdraw) return "deleted";
    const logFile = path.join(dataDir(), "fake-withdraw.jsonl");
    const countFile = path.join(dataDir(), "fake-withdraw-fails-" + clientId);
    const failCount = Number(f.withdrawFailFirst ?? 0);
    let failed = 0;
    try {
      failed = Number(fs.readFileSync(countFile, "utf8")) || 0;
    } catch {
      // first attempt
    }
    if (failed < failCount) {
      fs.writeFileSync(countFile, String(failed + 1));
      fs.appendFileSync(logFile, JSON.stringify({ threadId, clientId, ok: false, try: failed + 1 }) + "\n");
      throw new Error("fake withdraw failure");
    }
    const status = f.withdrawStatus ?? "deleted";
    fs.appendFileSync(logFile, JSON.stringify({ threadId, clientId, ok: true, status, prompt }) + "\n");
    return status;
  }
  return withServer((s) => removeNoticeOn(s, threadId, clientId, prompt), { deadlineMs: 5000 });
}

export function clearQueue(threadId, opts) {
  return withServer(async (s) => {
    const items = (await s.rpc("thread/queue/list", { threadId })).data;
    for (const item of items) await s.rpc("thread/queue/delete", { threadId, queuedSubmissionId: item.id });
    return items.length;
  }, opts);
}
