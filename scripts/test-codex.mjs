// Model choice for new ChatGPT threads, against a model list shaped like the
// app-server's model/list (the real app is never used).

import assert from "node:assert/strict";
import { pickModel, createThreadOn, setPermissionsOn, ModelChoiceError } from "../src/codex.mjs";

const efforts = (...e) => e.map((reasoningEffort) => ({ reasoningEffort }));
const MODELS = [
  { id: "gpt-6.1-sol", model: "gpt-6.1-sol", displayName: "GPT-6.1-Sol", hidden: false, supportedReasoningEfforts: efforts("low", "medium", "high", "ultra") },
  { id: "gpt-6-astra", model: "gpt-6-astra", displayName: "GPT-6-Astra", hidden: false, supportedReasoningEfforts: efforts("low", "medium", "high", "ultra") },
  { id: "gpt-6.1-terra", model: "gpt-6.1-terra", displayName: "GPT-6.1 Terra", hidden: false, supportedReasoningEfforts: efforts("low", "medium", "high") },
  { id: "gpt-6-luna", model: "gpt-6-luna", displayName: "GPT-6-Luna", hidden: false, supportedReasoningEfforts: efforts("low", "medium", "high") },
  { id: "gpt-reserve", model: "gpt-reserve", displayName: "GPT-Reserve", hidden: true, supportedReasoningEfforts: efforts("medium") },
];
const refused = (fn, re) => assert.throws(fn, (e) => e instanceof ModelChoiceError && re.test(e.message));

// 1 a listed id is used as is
assert.equal(pickModel(MODELS, "gpt-6-astra"), "gpt-6-astra");
assert.equal(pickModel(MODELS, "gpt-6-luna", "high"), "gpt-6-luna");
console.log("codex 1 listed id: used as is");

// 2 the name the picker shows resolves to the id, in any case or spacing
assert.equal(pickModel(MODELS, "GPT-6-Astra"), "gpt-6-astra");
assert.equal(pickModel(MODELS, "gpt-6.1 terra"), "gpt-6.1-terra");
assert.equal(pickModel(MODELS, " GPT-6.1 Terra "), "gpt-6.1-terra");
console.log("codex 2 display name: resolves to the id");

// 3 a model the app doesn't have is refused with the visible list, so the
// agent can pick a real one (the reported case: 6.1 Astra doesn't exist)
refused(() => pickModel(MODELS, "gpt-6.1-astra"), /no model "gpt-6\.1-astra"/);
refused(() => pickModel(MODELS, "gpt-6.1-astra"), /gpt-6-astra \(GPT-6-Astra\)/);
refused(() => pickModel(MODELS, "gpt-6.1-astra"), /^(?![\s\S]*gpt-reserve)/);
console.log("codex 3 unknown model: refused with the visible list");

// 4 a hidden model still works when named exactly
assert.equal(pickModel(MODELS, "gpt-reserve", "medium"), "gpt-reserve");
console.log("codex 4 hidden model: works when named");

// 5 an effort the model doesn't offer is refused with its efforts
refused(() => pickModel(MODELS, "gpt-6-luna", "ultra"), /gpt-6-luna has no effort "ultra"\. Its efforts: low, medium, high/);
assert.equal(pickModel(MODELS, "gpt-6.1-sol", "ultra"), "gpt-6.1-sol");
console.log("codex 5 unsupported effort: refused with the model's efforts");

// 6 no list (an app version without model/list) or no model: unchecked
assert.equal(pickModel(null, "anything", "ultra"), "anything");
assert.equal(pickModel(MODELS, undefined, "ultra"), undefined);
console.log("codex 6 no list or no model: passed through unchecked");

// A stand-in app-server session: model/list answers from `pages` (an Error
// is thrown as the server's error), and every call is recorded
function server(...pages) {
  const calls = [];
  return {
    calls,
    started: () => calls.filter((c) => c.method === "thread/start"),
    async rpc(method, params) {
      calls.push({ method, params });
      if (method === "model/list") {
        const page = pages.shift();
        if (page instanceof Error) throw page;
        return page;
      }
      if (method === "thread/start") return { thread: { id: "T1" }, model: params.model ?? "gpt-6.1-sol" };
      return {};
    },
  };
}
const rpcError = (code, message) => Object.assign(new Error(message), { code });
const create = (s, args) => createThreadOn(s, { name: "x", seed: "y", permissions: { sandbox: "read-only" }, ...args });

// 7 through the session: a picker name starts the thread with the id; an
// unknown one starts nothing
{
  const s = server({ data: MODELS, nextCursor: null });
  assert.equal((await create(s, { model: "GPT-6-Astra" })).model, "gpt-6-astra");
  assert.equal(s.started()[0].params.model, "gpt-6-astra");
  const bad = server({ data: MODELS, nextCursor: null });
  await assert.rejects(create(bad, { model: "gpt-6.1-astra" }), ModelChoiceError);
  assert.equal(bad.started().length, 0);
  console.log("codex 7 session: resolved id started, unknown model starts nothing");
}

// 8 a failing model list stops the thread instead of skipping the check
{
  for (const [what, s] of [
    ["catalog error", server(rpcError(-32603, "catalog temporarily unavailable"))],
    ["malformed answer", server({ models: MODELS })],
    ["failed later page", server({ data: MODELS.slice(0, 2), nextCursor: "c2" }, rpcError(-32600, "invalid cursor: c2"))],
    ["unsupported error on a later page", server({ data: MODELS.slice(0, 2), nextCursor: "c2" }, rpcError(-32601, "method not found"))],
  ]) {
    await assert.rejects(create(s, { model: "gpt-6.1-astra" }), (e) => e instanceof ModelChoiceError && /model list couldn't be read/.test(e.message), what);
    assert.equal(s.started().length, 0, `${what}: no thread`);
  }
  console.log("codex 8 failing model list: nothing created (error, malformed, later page)");
}

// 9 an app version without model/list (as measured, and JSON-RPC's own code):
// the thread is made unchecked, as before
{
  for (const err of [rpcError(-32600, "Invalid request: unknown variant `model/list`, expected one of `initialize`"), rpcError(-32601, "Method not found")]) {
    const s = server(err);
    assert.equal((await create(s, { model: "gpt-6.1-astra" })).threadId, "T1");
    assert.equal(s.started()[0].params.model, "gpt-6.1-astra");
  }
  console.log("codex 9 no model/list in this app: thread made unchecked");
}

// 10 no model asked for: the list isn't read at all
{
  const s = server(rpcError(-32603, "should not be called"));
  await create(s, { effort: "high" });
  assert.ok(!s.calls.some((c) => c.method === "model/list"));
  console.log("codex 10 no model: list not read");
}

// 11 a new thread starts with the sandbox and approvals given, as given
{
  const s = server();
  const permissions = { sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "auto_review" };
  await create(s, { permissions });
  assert.deepEqual(s.started()[0].params, { model: null, cwd: process.cwd(), ...permissions });
  console.log("codex 11 new thread: started with its sandbox and approvals");
}

// 12 a chat's settings before a message, in a session of their own: its queue
// looked at, the chat loaded with them and let go; with something queued it
// isn't loaded at all (it could run it here); refused, the error says so
{
  const permissions = { sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user" };
  const methods = (s) => s.calls.map((c) => c.method);
  const session = ({ queued = [], resumeFails = false } = {}) => {
    const s = server();
    const rpc = s.rpc;
    s.rpc = async (method, params) => {
      if (method === "thread/queue/list") {
        s.calls.push({ method, params });
        return { data: queued };
      }
      if (method === "thread/resume" && resumeFails) {
        s.calls.push({ method, params });
        throw rpcError(-32600, "unknown field `approvalsReviewer`");
      }
      return rpc(method, params);
    };
    return s;
  };
  const ok = session();
  await setPermissionsOn(ok, "T1", permissions);
  assert.deepEqual(methods(ok), ["thread/queue/list", "thread/resume", "thread/unsubscribe"]);
  assert.deepEqual(ok.calls[1].params, { threadId: "T1", excludeTurns: true, ...permissions });
  const busy = session({ queued: [{ id: "q0" }] });
  await assert.rejects(setPermissionsOn(busy, "T1", permissions), (e) => /^not sent: the chat's sandbox and approvals .*: the chat still has 1 message\(s\) queued/.test(e.message) && e.queued === 1);
  assert.deepEqual(methods(busy), ["thread/queue/list"], "not loaded with something queued");
  assert.deepEqual(await setPermissionsOn(session(), "T1", permissions), { applied: true });
  // a chat another process has open: not loadable here, so not set, and said (the message goes all the same)
  const open = session();
  const rpc = open.rpc;
  open.rpc = async (method, params) => (method === "thread/resume" ? Promise.reject(rpcError(-32600, "thread T1 already has an active writer")) : rpc(method, params));
  assert.deepEqual(await setPermissionsOn(open, "T1", permissions), { applied: false, why: "another process, usually ChatGPT Desktop, has this chat open (thread T1 already has an active writer)" });
  const refusedSettings = session({ resumeFails: true });
  await assert.rejects(setPermissionsOn(refusedSettings, "T1", permissions), /^Error: not sent: the chat's sandbox and approvals .*: unknown field `approvalsReviewer`$/);
  console.log("codex 12 settings before a message: own session, queue looked at, loaded with them and let go; not with something queued; refused, said");

  // 13 a queue that can't be read as one isn't taken for empty: nothing loaded,
  // not sent; "another process has it open" counts only from loading it
  const answering = (queueList) => {
    const s = server();
    const rpc = s.rpc;
    s.rpc = async (method, params) => {
      if (method !== "thread/queue/list") return rpc(method, params);
      s.calls.push({ method, params });
      return queueList();
    };
    return s;
  };
  for (const odd of [{}, { data: null }, { data: { length: 0 } }, null]) {
    const s = answering(async () => odd);
    await assert.rejects(setPermissionsOn(s, "T1", permissions), /^Error: not sent: the chat's sandbox and approvals .*: the chat's queue couldn't be read$/);
    assert.deepEqual(methods(s), ["thread/queue/list"], `not loaded after ${JSON.stringify(odd)}`);
  }
  const writerOnList = answering(async () => Promise.reject(rpcError(-32600, "thread T1 already has an active writer")));
  await assert.rejects(setPermissionsOn(writerOnList, "T1", permissions), /^Error: not sent: .*already has an active writer$/);
  assert.deepEqual(methods(writerOnList).filter((x) => x !== "thread/read"), ["thread/queue/list"], "not loaded");
  // a refusal for a chat thread/read says isn't there: definite, not held
  const gone = answering(async () => Promise.reject(rpcError(-32600, "no rollout found for thread id T1")));
  const read = gone.rpc;
  gone.rpc = async (method, params) => (method === "thread/read" ? Promise.reject(rpcError(-32600, "invalid thread id: T1")) : read(method, params));
  await assert.rejects(setPermissionsOn(gone, "T1", permissions), (e) => e.definite === true && /^ChatGPT has no chat T1 \(no rollout found for thread id T1\)$/.test(e.message));
  // thread/read reads it, or fails some other way: held, never taken for gone
  for (const readAnswer of [async () => ({ thread: { id: "T1" } }), async () => Promise.reject(new Error("codex app-server didn't answer thread/read within 15 s"))]) {
    const s = answering(async () => Promise.reject(rpcError(-32600, "no rollout found for thread id T1")));
    const inner = s.rpc;
    s.rpc = async (method, params) => (method === "thread/read" ? readAnswer() : inner(method, params));
    await assert.rejects(setPermissionsOn(s, "T1", permissions), (e) => !e.definite && /^not sent: the chat's sandbox and approvals/.test(e.message));
  }
  console.log("codex 13 a queue not read as a list: nothing loaded, not sent; another process having the chat open counts only from loading it; a chat thread/read says isn't there ends its delivery, anything else is held");
}

// 14 the probe script refuses a sandbox or approvals it doesn't know before
// asking ChatGPT anything
{
  const { spawnSync } = await import("node:child_process");
  const probe = (...a) => spawnSync(process.execPath, [new URL("./codex-thread.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"), "--thread", "T1", "--set-permissions", ...a], { encoding: "utf8", env: { ...process.env, AGENT_REVIEW_BRIDGE_CODEX_BIN: "no-such-codex" } });
  for (const [args, said] of [
    [["--approvals", "aut"], /--approvals takes "user" or "auto", not "aut"/],
    [["--sandbox", "read-write"], /--sandbox takes "read-only", "workspace-write" or "danger-full-access", not "read-write"/],
    [["--sandbox"], /--sandbox takes .*, not nothing/],
  ]) {
    const r = probe(...args);
    assert.equal(r.status, 2, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, said);
  }
  console.log("codex 14 probe script: an unknown or missing --sandbox or --approvals stops it before anything is asked");
}

// 15 An answer can arrive before Desktop consumes its permission notice.
{
  const { removeNoticeOn } = await import("../src/codex.mjs");
  const { inlineText } = await import("../src/review-messages.mjs");
  const prompt = inlineText({ from: "bridge", toEndpoint: { app: "openai" }, kind: "waiting", about: "m1", id: "m2", text: "Permission" });
  assert.match(prompt, /^❗❗❗ /);
  const notice = { id: "q1", clientUserMessageId: "c1", input: [{ type: "text", text: prompt }] };
  const other = { ...notice, id: "q2", clientUserMessageId: "other" };
  let pages = [];
  const deleted = [];
  const s = { async rpc(method, params) {
    assert.equal(params.threadId, "t");
    if (method === "thread/queue/list") return pages.shift();
    assert.equal(method, "thread/queue/delete");
    deleted.push(params.queuedSubmissionId);
  } };
  for (const bad of [{ data: undefined }, { data: null }, null]) {
    pages = [bad];
    await assert.rejects(removeNoticeOn(s, "t", "c1", prompt), /unexpected thread\/queue\/list response/);
  }
  pages = [{ data: [] }];
  assert.equal(await removeNoticeOn(s, "t", "c1", prompt), "not_found");
  pages = [{ data: [other] }];
  assert.equal(await removeNoticeOn(s, "t", "c1", prompt), "not_found");
  pages = [{ data: [notice, notice] }];
  assert.equal(await removeNoticeOn(s, "t", "c1", prompt), "ambiguous");
  pages = [{ data: [{ ...notice, input: [{ type: "text", text: "edited" }] }] }];
  assert.equal(await removeNoticeOn(s, "t", "c1", prompt), "edited");
  pages = [{ data: [notice, other] }];
  assert.equal(await removeNoticeOn(s, "t", "c1", prompt), "deleted");
  // Multi-page pagination via nextCursor finds and removes the notice on page 2.
  pages = [{ data: [other], nextCursor: "p2" }, { data: [notice] }];
  assert.equal(await removeNoticeOn(s, "t", "c1", prompt), "deleted");
  assert.deepEqual(deleted, ["q1", "q1"]);
  console.log("codex 15 queued permission notice removal: distinct statuses, malformed queue rejected, pagination handled");
}

console.log("codex: all passed");
