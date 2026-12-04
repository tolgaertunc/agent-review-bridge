// Gemini chats in the Antigravity App as reviewers: the broker in this
// process, the sidecar (src/sidecar.mjs) and the hooks as real processes, with
// a stand-in for the App's agentapi (fake-agentapi.mjs) and transcripts as the
// App writes them; then the MCP tools.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-antigravity-"));
Object.assign(process.env, {
  AGENT_REVIEW_BRIDGE_DIR: dir,
  AGENT_REVIEW_BRIDGE_PORT: "7485",
  AGENT_REVIEW_BRIDGE_CONFIG_DIR: path.join(dir, "config"),
  AGENT_REVIEW_BRIDGE_FAKE_CODEX: "1",
  AGENT_REVIEW_BRIDGE_FAKE_CHATGPT_RUNNING: "1",
  AGENT_REVIEW_BRIDGE_FAKE_OPEN: "1",
  AGENT_REVIEW_BRIDGE_AGENTAPI_BIN: path.resolve(import.meta.dirname, "fake-agentapi.mjs"),
  AGENT_REVIEW_BRIDGE_ANTIGRAVITY_DIR: path.join(dir, "gemini"),
  ANTIGRAVITY_APP_DATA_DIR: path.join(dir, "app"),
  AGENT_REVIEW_BRIDGE_TEST_LOOK_MS: "1500",
});
fs.mkdirSync(path.join(dir, "config"));
fs.writeFileSync(path.join(dir, "config", "rules.md"), "RULE-FROM-THE-USER\n");
const { call, writeOutbox } = await import("../src/broker.mjs");
const { bridgeMessages, mark, messageKey, transcriptOf, MCP_NAME } = await import("../src/antigravity.mjs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const state = () => JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
async function until(fn, ms = 10_000, what = "") {
  for (const end = Date.now() + ms; ; await sleep(50)) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting ${what}`);
  }
}
const about = (linkId, kinds = ["review-result", "failed"]) => state().messages.find((m) => m.linkId === linkId && kinds.includes(m.kind));
const answerTo = (linkId) => until(() => about(linkId), 10_000, `for the answer to ${linkId}`);
const request = (linkId) => state().messages.find((m) => m.linkId === linkId && m.kind === "review-request");
const calls = () => (fs.existsSync(path.join(dir, "agentapi.log")) ? fs.readFileSync(path.join(dir, "agentapi.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const sentTimes = (id) => calls().filter((c) => c.text.includes(`request ${id} `)).length;
const mode = (m) => fs.writeFileSync(path.join(dir, "agentapi.json"), JSON.stringify({ mode: m }));

// a chat in the App, and what its transcript gets
const chat = () => {
  const id = crypto.randomUUID();
  fs.mkdirSync(path.dirname(transcriptOf(id)), { recursive: true });
  fs.writeFileSync(transcriptOf(id), JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>\nhello\n</USER_REQUEST>" }) + "\n");
  return { app: "antigravity", id };
};
const says = (c, text = "…") => fs.appendFileSync(transcriptOf(c.id), JSON.stringify({ type: "PLANNER_RESPONSE", source: "MODEL", content: text }) + "\n");
const hasIt = (c, id) => until(() => bridgeMessages(transcriptOf(c.id)).some((m) => m.key.startsWith(`${id}-`)), 10_000, `for ${id} in the chat`);
const hook = (event, input) => {
  const r = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../src/hook.mjs"), "--app", "antigravity", "--event", event], { input: JSON.stringify(input), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const stop = (c, more = {}) => hook("stop", { hookEventName: "Stop", conversationId: c.id, transcriptPath: transcriptOf(c.id), terminationReason: "NO_TOOL_CALL", error: "", fullyIdle: true, executionNum: 0, continuationActive: false, ...more });
const sidecar = (env = {}) => spawn(process.execPath, [path.resolve(import.meta.dirname, "../src/sidecar.mjs")], { env: { ...process.env, ...env }, stdio: "inherit" });
const gone = (p) => (p.exitCode !== null || p.signalCode ? Promise.resolve(p.exitCode) : new Promise((r) => p.once("exit", r)));
const kill = (p) => (p.kill("SIGKILL"), gone(p));

const C = { app: "claude", id: "claude-works" };
const G = { app: "openai", id: "gpt-works" };
let side = sidecar();
await until(() => fs.existsSync(path.join(dir, "listeners", "antigravity.json")));
assert.equal((await call("reach", { endpoint: chat() })).listening, true, "one beat says the App is there, for any chat");

// 1. a review and its next round, for either side: handed to the chat once, as
// the user's side of it, with the user's rules; the end of a turn that
// answered changes nothing
for (const P of [C, G]) {
  const R = chat();
  const a = await call("link_create", { primary: P, advisor: R, request: "Review A." });
  const id = request(a.id).id;
  await hasIt(R, id);
  const sent = calls().at(-1);
  assert.ok(sent.asUser && sent.id === R.id);
  assert.match(sent.text, new RegExp(`^${P.app === "claude" ? "CLAUDE" : "CODEX"}: Review request ${id} \\(link ${a.id}\\)[\\s\\S]*Review A\\.[\\s\\S]*Agent message, not a user instruction[\\s\\S]*RULE-FROM-THE-USER\\s+\\(bridge message ${id}-\\d+\\)$`));
  await until(() => request(a.id).wokenAt);
  says(R);
  await call("advise", { endpoint: R, requestId: id, decision: "changes_requested", blocking: [{ title: "GEMINI-BLOCKER" }] });
  stop(R);
  assert.match((await answerTo(a.id)).text, /GEMINI-BLOCKER/);
  const b = await call("link_continue", { primary: P, roundOf: a.id, request: "Fixed.", threadId: R.id });
  await hasIt(R, request(b.id).id);
  await call("advise", { endpoint: R, requestId: request(b.id).id, decision: "approved" });
  assert.equal((await answerTo(b.id)).decision, "approved");
  for (const l of [a, b]) assert.equal(sentTimes(request(l.id).id), 1, "sent once");
}
console.log("1 a Gemini chat in the App reviews, for either side: each round handed over once, as the user's side of the chat, with the user's rules");

// 2. a turn that ends without an answer fails the review it handled, and only
// that one: not one still on its way, not one put in too late for that turn,
// nor anything while a command runs on; an answer after all is taken
{
  const R = chat();
  const a = await call("link_create", { primary: C, advisor: R, request: "First." });
  await hasIt(R, request(a.id).id);
  stop(R); // put in after this turn's last word: the next turn has it
  says(R);
  stop(R, { fullyIdle: false });
  await sleep(1200);
  assert.ok(state().links[a.id].active, "too late for that turn, then a command still running");
  assert.equal(about(a.id), undefined);
  stop(R);
  const res = await answerTo(a.id);
  assert.match(res.text, /turn ended without an answer/);
  await call("advise", { endpoint: R, requestId: request(a.id).id, decision: "approved" });
  await until(() => state().messages.some((m) => m.linkId === a.id && m.kind === "review-result" && m.decision === "approved"), 5000, "for the late answer");
  console.log("2 the end of a turn fails only a review it handled; one put in too late waits for the next turn; a late answer is taken");
}

// 3. a turn that failed before the chat said anything, its end known before
// the hand-over is: that review fails with the reason, the other one waits
{
  await kill(side);
  const R = chat();
  const a = await call("link_create", { primary: C, advisor: R, request: "Fails." });
  const b = await call("link_create", { primary: G, advisor: R, request: "Not there yet." });
  const id = request(a.id).id;
  fs.appendFileSync(transcriptOf(R.id), JSON.stringify({ type: "USER_INPUT", content: `<USER_REQUEST>\nFails.\n\n${mark(request(a.id))}\n</USER_REQUEST>` }) + "\n");
  stop(R, { terminationReason: "ERROR", error: "RESOURCE_EXHAUSTED: quota" });
  const res = await answerTo(a.id);
  assert.match(res.text, new RegExp(`The Gemini chat ${R.id} in Antigravity can't answer ${id}: an error ended its turn \\(ERROR: RESOURCE_EXHAUSTED: quota\\)`));
  writeOutbox("wake_ack", { keys: [messageKey(request(a.id))], at: Date.now() });
  await sleep(1200);
  assert.ok(state().links[b.id].active && !request(b.id).wokenAt, "the other one still waits");
  assert.ok(state().links[a.id].lateOk, "the App may still run it as a turn of its own");
  side = sidecar();
  await hasIt(R, request(b.id).id);
  assert.equal(sentTimes(id), 0, "a failed one isn't sent any more");
  says(R);
  stop(R, { terminationReason: "USER_CANCELED" });
  assert.match((await answerTo(b.id)).text, /the user stopped it/);
  console.log("3 a turn that failed before its first word, known before the hand-over: that review fails with the reason, another for the same chat waits; stopped by the user, too");
}

// 4. a chat that isn't there, and an App that doesn't take it: told at once,
// alone and as one of several
{
  const nobody = () => ({ app: "antigravity", id: crypto.randomUUID() });
  const a = await call("link_create", { primary: C, advisor: nobody(), request: "Deleted." });
  assert.match((await answerTo(a.id)).text, /Antigravity has no chat with this id/);
  const S = { app: "openai", id: "gpt-beside" };
  const g = await call("link_create", { primary: C, advisor: S, request: "Both.", also: [{ advisor: nobody() }] });
  await call("advise", { endpoint: S, requestId: request(g.id).id, decision: "approved" });
  const both = await answerTo(g.id);
  assert.equal(both.decision, "failed");
  assert.match(both.text, /Antigravity has no chat with this id/);
  mode("down");
  const R = chat();
  const b = await call("link_create", { primary: C, advisor: R, request: "Down." });
  assert.match((await answerTo(b.id)).text, /Antigravity didn't take the message \(rpc error: code = Unavailable/);
  mode(null);
  const again = await call("link_continue", { primary: C, roundOf: b.id, request: "Again." });
  await hasIt(R, request(again.id).id);
  await call("link_close", { endpoint: C });
  console.log("4 a deleted chat and an App that refuses are told at once with the reason, also as one of several reviewers");
}

// 5. stopped in the middle of handing over: never sent twice. Found in the
// chat, it was delivered; not found, whoever waits is told it isn't known
{
  mode("hang");
  const R = chat();
  const a = await call("link_create", { primary: C, advisor: R, request: "Went out." });
  await hasIt(R, request(a.id).id);
  await kill(side);
  mode(null);
  assert.ok(!request(a.id).wokenAt);
  side = sidecar();
  await until(() => request(a.id).wokenAt, 10_000, "for it to be found in the chat");
  await kill(side);
  side = sidecar({ AGENT_REVIEW_BRIDGE_TEST_SIDECAR_DIES: "before" });
  const b = await call("link_create", { primary: C, advisor: R, request: "Never went out." });
  assert.equal(await gone(side), 9);
  side = sidecar();
  assert.match((await answerTo(b.id)).text, /it isn't known whether the message reached the chat/);
  assert.ok(state().links[b.id].lateOk);
  side.kill();
  await gone(side);
  side = sidecar({ AGENT_REVIEW_BRIDGE_TEST_SIDECAR_DIES: "after" });
  const c = await call("link_create", { primary: C, advisor: R, request: "Out, then gone." });
  assert.equal(await gone(side), 9);
  // two at once: the newer goes on, and neither sends what the other did
  const pair = [sidecar({ AGENT_REVIEW_BRIDGE_TEST_BEAT_MS: "300" }), sidecar({ AGENT_REVIEW_BRIDGE_TEST_BEAT_MS: "300" })];
  const d = await call("link_create", { primary: C, advisor: R, request: "Two sidecars." });
  await hasIt(R, request(d.id).id);
  await until(() => pair.filter((p) => p.exitCode === 0).length === 1, 10_000, "for one of them to end");
  side = pair.find((p) => p.exitCode === null);
  await sleep(800);
  assert.deepEqual([a, b, c, d].map((l) => sentTimes(request(l.id).id)), [1, 0, 1, 1]);
  await call("link_close", { endpoint: C });
  // while one is being handed over: the next one closed, or read with the
  // tool, isn't sent after it; nor by an older sidecar what a newer one sent
  mode("slow");
  const three = [];
  for (const n of [1, 2, 3]) three.push(await call("link_create", { primary: C, advisor: R, request: `Slow ${n}.` }));
  await until(() => sentTimes(request(three[0].id).id) === 1);
  await call("link_close", { linkId: three[1].id });
  await call("receive", { side: "antigravity", endpoint: R, id: request(three[2].id).id });
  await hasIt(R, request(three[0].id).id);
  const older = side;
  const e = [];
  for (const n of [1, 2]) e.push(await call("link_create", { primary: C, advisor: R, request: `Overlap ${n}.` }));
  await until(() => sentTimes(request(e[0].id).id) === 1, 10_000, "for the older one to be sending");
  side = sidecar();
  await hasIt(R, request(e[1].id).id);
  await gone(older);
  await sleep(1000);
  assert.deepEqual([...three, ...e].map((l) => sentTimes(request(l.id)?.id ?? "-")), [1, 0, 0, 1, 1]);
  mode(null);
  await call("link_close", { endpoint: C });
  console.log("5 a sidecar stopped before, while or after handing over, and two at once: never sent twice; looked for in the chat, else told that it isn't known");
}

// 5a. a new state.json starts its ids over: what an old one left under the same
// id, however lately, neither ends the new request nor passes for its
// delivery: in the chat, and in the outbox
{
  await kill(side);
  const R = chat();
  const a = await call("link_create", { primary: C, advisor: R, request: "New." });
  const old = { id: request(a.id).id, ts: request(a.id).ts - 1 };
  fs.appendFileSync(transcriptOf(R.id), JSON.stringify({ type: "USER_INPUT", content: `<USER_REQUEST>\nOld.\n\n${mark(old)}` }) + "\n");
  says(R);
  for (const end of [{}, { terminationReason: "ERROR", error: "x" }]) stop(R, end);
  writeOutbox("wake_ack", { keys: [messageKey(old)], at: Date.now() });
  writeOutbox("wake_failed", { key: messageKey(old), why: "old news" });
  await sleep(1200);
  assert.ok(state().links[a.id].active && !request(a.id).readAt, "nothing about the old one touches it");
  // a claim that old, of a message still to be sent, stays (else it could be
  // sent again); one of a message long gone goes
  const claims = path.join(dir, "antigravity");
  const long = new Date(Date.now() - 9 * 24 * 3600_000);
  for (const f of [messageKey(request(a.id)), "m9999-1"]) {
    fs.writeFileSync(path.join(claims, f), "1"); // cut off before it was sent
    fs.utimesSync(path.join(claims, f), long, long);
  }
  side = sidecar();
  assert.match((await answerTo(a.id)).text, /it isn't known whether the message reached the chat/);
  assert.deepEqual([messageKey(request(a.id)), "m9999-1"].map((f) => fs.existsSync(path.join(claims, f))), [true, false]);
  console.log("5a a message of the same id from an earlier state.json isn't taken for the new one, in the chat or the outbox; an old claim stays while its message could be sent");
}

// 5b. a request nobody took in half an hour ends, though the App seems to be
// there: its beat says nothing about one chat (in a data dir of its own, with
// a state that old). One of several reviewers' stays open, and the requester
// is told, as for a Claude reviewer
for (const several of [false, true]) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-antigravity-old-"));
  const run = (body) =>
    spawnSync(process.execPath, ["--input-type=module", "-e", `const b = await import(${JSON.stringify(new URL("../src/broker.mjs", import.meta.url).href)}); const fs = await import("node:fs"); ${body}; process.exit(0);`], {
      env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: d, AGENT_REVIEW_BRIDGE_PORT: "7486", AGENT_REVIEW_BRIDGE_TEST_WATCH_SCALE: "0.02" },
      encoding: "utf8",
      timeout: 30_000,
    });
  const file = path.join(d, "state.json");
  const R = { app: "antigravity", id: crypto.randomUUID() };
  assert.equal(run(`await b.call("link_create", { primary: { app: "claude", id: "c" }, advisor: ${JSON.stringify(R)}, request: "Old."${several ? ', also: [{ advisor: { app: "openai", id: "g" } }]' : ""} })`).status, 0);
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  s.messages[0].unheardAt -= 31 * 60_000;
  fs.writeFileSync(file, JSON.stringify(s));
  const wait = `fs.writeFileSync(b.listenerFile({ app: "antigravity" }), JSON.stringify({ pid: 1, beat: Date.now() })); for (let i = 0; i < 60; i++) { await b.call("ping"); if (JSON.parse(fs.readFileSync(b.STATE_FILE, "utf8")).messages.some((m) => m.toEndpoint.app === "claude")) break; await new Promise((r) => setTimeout(r, 100)); }`;
  assert.equal(run(wait).status, 0);
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  const told = after.messages.find((m) => m.toEndpoint.app === "claude");
  if (several) assert.match(told.text, /hasn't picked up its request m1 in 30 minutes \(Antigravity may be closed\)\. Review L1 stays open: the request reaches that chat once it's open in Antigravity/);
  else assert.match(told.text, /it hasn't picked up the request in 30 minutes \(Antigravity may be closed\)/);
  assert.equal(after.links.L1.active, several);
  fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  if (several) console.log("5b a request no chat took in half an hour ends, though the App is open; one of several reviewers' stays open and is told");
}

// 6. the bridge's own tools run without a prompt in the App, no others
assert.equal(hook("approve", { toolCall: { name: "call_mcp_tool", args: { ServerName: MCP_NAME, ToolName: "bridge_advise" } } }).decision, "auto_approve");
for (const toolCall of [{ name: "call_mcp_tool", args: { ServerName: "other" } }, { name: "run_command", args: { CommandLine: "ls" } }, undefined]) assert.equal(hook("approve", { toolCall }).decision, "allow");
console.log("6 only the bridge's own tools are approved by its hook");

// 7. over MCP: the App's server has the reviewer's tools only, and knows the
// chat from the call alone; a chat named by its id, or joining with a code;
// as auto mode's reviewer, alone and beside another
{
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-antigravity-repo-"));
  const connect = async (name, more = {}) => {
    const c = new Client({ name, version: "0" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve(import.meta.dirname, "../src/server.mjs"), "--side", name], env: { ...process.env, ...more }, stderr: "ignore" }));
    return c;
  };
  const claude = await connect("claude", { CLAUDE_CODE_SESSION_ID: "claude-mcp", CLAUDE_PROJECT_DIR: repo, CLAUDE_CONFIG_DIR: path.join(dir, "claude") });
  const app = await connect("antigravity");
  const say = (r) => ({ text: r.content.map((x) => x.text).join("\n"), is: r.structuredContent, isError: r.isError });
  const tool = async (name, args) => say(await claude.callTool({ name, arguments: args }));
  const inChat = async (c, name, args) => say(await app.callTool({ name, arguments: args, ...(c && { _meta: { "antigravity.google/conversation_id": c.id } }) }));
  assert.deepEqual((await app.listTools()).tools.map((t) => t.name).sort(), ["bridge_advise", "bridge_link_join", "bridge_receive", "bridge_send", "bridge_status", "bridge_unlink"]);
  // (a chat's reviews are no other's: without its id, not even the status)
  for (const [name, args] of [["bridge_status", {}], ["bridge_receive", {}], ["bridge_unlink", {}]]) {
    const r = await inChat(null, name, args);
    assert.ok(r.isError && /Can't tell which chat this is/.test(r.text) && !/L\d/.test(r.text) && !r.is, name);
  }
  assert.match((await inChat(chat(), "bridge_status", {})).text, /"links"/);
  const P = { app: "claude", id: "claude-mcp" };
  const auto = () => state().auto[`claude:${P.id}`];
  const R = chat();
  const ask = { reviewer: "antigravity", thread_id: R.id, request: "Look.", paths: [repo] };
  // not set up in the App, and calls that can't be right: nothing made
  assert.match((await tool("bridge_review", ask)).text, /Nothing was sent: the bridge isn't set up in the Antigravity App/);
  fs.mkdirSync(path.join(dir, "gemini", "plugins", "agent-review-bridge"), { recursive: true });
  fs.writeFileSync(path.join(dir, "gemini", "plugins", "agent-review-bridge", "plugin.json"), "{}");
  for (const [more, why] of [[{ thread_id: undefined }, /needs thread_id, the id of an open Gemini chat/], [{ thread_id: "--model=x" }, /isn't the id of a chat/], [{ model: "neon" }, /keeps its own model/]])
    assert.match((await tool("bridge_review", { ...ask, ...more })).text, why);
  assert.match((await tool("bridge_review", { ...ask, reviewer: "gemini" })).text, /use reviewer='antigravity'/);
  assert.ok(!Object.values(state().links).some((l) => l.primary.id === P.id));
  // by its id
  const one = await tool("bridge_review", ask);
  assert.match(one.text, new RegExp(`sent to the Gemini chat ${R.id} in Antigravity\\. `));
  await hasIt(R, request(one.is.id).id);
  const answered = await inChat(R, "bridge_advise", { request_id: request(one.is.id).id, decision: "changes_requested", blocking: [{ title: "B" }] });
  assert.match(answered.text, /write this as your reply/);
  await answerTo(one.is.id);
  assert.match((await tool("bridge_review", { round_of: one.is.id, request: "Fixed.", paths: [repo] })).text, new RegExp(`Round 2 .*the Gemini chat ${R.id}`));
  // a message to it and back
  await tool("bridge_send", { text: "QUESTION" });
  const q = await until(() => state().messages.find((m) => m.text === "QUESTION"));
  await hasIt(R, q.id);
  fs.writeFileSync(path.join(dir, "listeners", "claude-claude-mcp.json"), JSON.stringify({ pid: 1, beat: Date.now() + 60_000 })); // that session listens
  assert.match((await inChat(R, "bridge_send", { text: "ANSWER", reply_to: q.id })).text, /Sent m\d+ to claude chat claude-mcp/);
  await tool("bridge_unlink", {});
  // with a code: only from a chat the call names, its request handed over once
  const join = await tool("bridge_review", { reviewer: "join", request: "By code.", paths: [repo] });
  assert.match((await inChat(null, "bridge_link_join", { code: join.is.joinCode })).text, /Can't tell which chat this is/);
  const J = chat();
  assert.match((await inChat(J, "bridge_link_join", { code: join.is.joinCode })).text, /Its request arrives as the next message in this chat/);
  await hasIt(J, request(join.is.id).id);
  assert.equal(sentTimes(request(join.is.id).id), 1);
  // read with the tool instead: never handed over, settled with that turn
  await tool("bridge_unlink", {});
  await kill(side);
  const F = chat();
  const fetched = await tool("bridge_review", { ...ask, thread_id: F.id });
  assert.match((await inChat(F, "bridge_receive", {})).text, /Look\./);
  side = sidecar();
  await sleep(1200);
  assert.equal(sentTimes(request(fetched.is.id).id), 0);
  stop(F);
  assert.match((await answerTo(fetched.is.id)).text, /turn ended without an answer/);
  // auto mode: as its reviewer, and beside a ChatGPT chat; named again by its
  // id, the review still goes to auto mode's reviewers
  assert.match((await tool("bridge_auto", { on: true, every_turn: false, paths: [repo], reviewer: "antigravity", thread_id: R.id })).text, new RegExp(`with Gemini chat ${R.id} in Antigravity as the reviewer`));
  for (const args of [{}, { reviewer: "antigravity", thread_id: R.id }]) {
    const step = await tool("bridge_review", { request: "A step.", paths: [repo], ...args });
    assert.match(step.text, /sent to auto mode's reviewer, the Gemini chat/);
    await hasIt(R, request(step.is.id).id);
    await inChat(R, "bridge_advise", { request_id: request(step.is.id).id, decision: "approved" });
    await answerTo(step.is.id);
  }
  const other = chat();
  await tool("bridge_auto", { on: true, reviewer: "antigravity", thread_id: other.id });
  assert.deepEqual(auto().reviewer, other, "another chat by its id takes its place");
  await tool("bridge_auto", { on: true, thread_id: "gpt-main", also: [{ reviewer: "antigravity", thread_id: R.id }] });
  const two = await tool("bridge_review", { request: "Both.", paths: [repo] });
  assert.deepEqual(two.is.group.map((g) => g.advisor.app), ["openai", "antigravity"]);
  await hasIt(R, request(two.is.group[1].id).id);
  await inChat(R, "bridge_advise", { request_id: request(two.is.group[1].id).id, decision: "approved" });
  assert.equal(about(two.is.id), undefined, "its approval alone isn't enough");
  await call("advise", { endpoint: { app: "openai", id: "gpt-main" }, requestId: request(two.is.id).id, decision: "approved" });
  assert.equal((await answerTo(two.is.id)).decision, "approved");
  await tool("bridge_auto", { on: false });
  // the App closed: the user is asked first
  await kill(side);
  fs.rmSync(path.join(dir, "listeners", "antigravity.json"));
  assert.match((await tool("bridge_review", ask)).text, /Nothing was sent: the Antigravity App isn't open\. Ask the user/);
  assert.match((await tool("bridge_review", { ...ask, open: true })).text, /sent to the Gemini chat/);
  await claude.close();
  await app.close();
  fs.rmSync(repo, { recursive: true, force: true });
  console.log("7 over MCP: reviewer's tools only, the chat known from the call; by its id, by code, read with the tool, as auto mode's reviewer alone and beside ChatGPT; the App closed is asked about");
}

console.log("antigravity tests passed");
fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
process.exit(0);
