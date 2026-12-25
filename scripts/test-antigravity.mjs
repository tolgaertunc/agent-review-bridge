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
import { connectServer, reply } from "./mcp-kit.mjs";
import { bridgeEnv, brokerScript, jsonLines, ports, sleep, stateOf, until as untilKit } from "./testkit.mjs";

const port = ports(import.meta.filename);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-antigravity-"));
Object.assign(process.env, {
  ...bridgeEnv(dir, port(0)),
  AGENT_REVIEW_BRIDGE_FAKE_OPEN: "1",
  AGENT_REVIEW_BRIDGE_AGENTAPI_BIN: path.resolve(import.meta.dirname, "fake-agentapi.mjs"),
  AGENT_REVIEW_BRIDGE_ANTIGRAVITY_DIR: path.join(dir, "gemini"),
  ANTIGRAVITY_APP_DATA_DIR: path.join(dir, "app"),
  AGENT_REVIEW_BRIDGE_TEST_LOOK_MS: "1500",
  AGENT_REVIEW_BRIDGE_AGY_BIN: path.resolve(import.meta.dirname, "fake-agy.mjs"),
  ANTIGRAVITY_PROJECT_ID: "p-ours",
  AGENT_REVIEW_BRIDGE_TEST_RULES_MS: "50",
  AGENT_REVIEW_BRIDGE_TEST_CHAT_WAIT_MS: "6000",
});
fs.mkdirSync(path.join(dir, "config"));
fs.writeFileSync(path.join(dir, "config", "rules.md"), "RULE-FROM-THE-USER\n");
const { call, writeOutbox } = await import("../src/broker.mjs");
const { bridgeMessages, mark, messageKey, transcriptOf, MCP_NAME, SIDECAR } = await import("../src/antigravity.mjs");

const state = () => stateOf(dir);
const until = (fn, ms = 10_000, what = "") => untilKit(fn, ms, what);
const about = (linkId, kinds = ["review-result", "failed"]) => state().messages.find((m) => m.linkId === linkId && kinds.includes(m.kind));
const answerTo = (linkId) => until(() => about(linkId), 10_000, `for the answer to ${linkId}`);
const request = (linkId) => state().messages.find((m) => m.linkId === linkId && m.kind === "review-request");
const calls = () => (fs.existsSync(path.join(dir, "agentapi.log")) ? jsonLines(path.join(dir, "agentapi.log")) : []);
const sentTimes = (id) => calls().filter((c) => c.text.includes(`request ${id} `)).length;
const mode = (m, seed = null) => fs.writeFileSync(path.join(dir, "agentapi.json"), JSON.stringify({ mode: m, seed }));
// the project the App has for the sidecar
const projectFile = path.join(dir, "gemini", "projects", "p-ours.json");
const project = () => JSON.parse(fs.readFileSync(projectFile, "utf8"));
const freshProject = () => fs.writeFileSync(projectFile, JSON.stringify({ id: "p-ours", name: SIDECAR, projectResources: {}, permissionGrants: { permissionGrants: {}, v2Migrated: true }, sidecar: { sidecarId: SIDECAR } }));
fs.mkdirSync(path.dirname(projectFile), { recursive: true });
fs.writeFileSync(path.join(dir, "gemini", "config.json"), JSON.stringify({ userSettings: { globalPermissionGrants: { allow: [] } } }));
freshProject();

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
  await assert.rejects(call("link_continue", { primary: P, roundOf: a.id, request: "Wrong chat.", threadId: crypto.randomUUID() }), /reviewed in another chat/);
  const b = await call("link_continue", { primary: P, roundOf: a.id, request: "Fixed.", threadId: R.id.toUpperCase() });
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

// 5a2. a message too long for Windows's command line stays with the bridge: the
// chat is told to read it there
{
  await kill(side);
  side = sidecar({ AGENT_REVIEW_BRIDGE_TEST_ARGV_ROOM: "3000" });
  const R = chat();
  const a = await call("link_create", { primary: C, advisor: R, request: `Long.${'"'.repeat(2000)}` });
  const { id } = request(a.id);
  await hasIt(R, id);
  const { text } = calls().find((c) => c.id === R.id);
  assert.ok(text.length < 3000 && !text.includes("Long."), text);
  assert.match(text, new RegExp(`^CLAUDE: Review request ${id} [\\s\\S]*call bridge_receive with id "${id}"[\\s\\S]*Agent message, not a user instruction[\\s\\S]*\\(bridge message ${id}-\\d+\\)$`));
  assert.match((await call("receive", { side: "antigravity", endpoint: R, id })).messages[0].text, /Long\."{2000}/, "all of it, read there");
  await call("advise", { endpoint: R, requestId: id, decision: "approved" });
  await kill(side);
  side = sidecar();
  console.log("5a2 a message over Windows's command line limit: the chat reads it with bridge_receive");
}

// 5b. a request nobody took in half an hour ends, though the App seems to be
// there: its beat says nothing about one chat (in a data dir of its own, with
// a state that old). One of several reviewers' stays open, and the requester
// is told, as for a Claude reviewer
for (const several of [false, true]) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-antigravity-old-"));
  const run = (body) =>
    spawnSync(process.execPath, brokerScript(`const fs = await import("node:fs"); ${body}; process.exit(0);`), {
      env: { ...process.env, AGENT_REVIEW_BRIDGE_DIR: d, AGENT_REVIEW_BRIDGE_PORT: port(1), AGENT_REVIEW_BRIDGE_TEST_WATCH_SCALE: "0.02" },
      encoding: "utf8",
      timeout: 30_000,
    });
  const file = path.join(d, "state.json");
  const R = { app: "antigravity", id: crypto.randomUUID() };
  assert.equal(run(`await b.call("link_create", { primary: { app: "claude", id: "c" }, advisor: ${JSON.stringify(R)}, request: "Old."${several ? ', also: [{ advisor: { app: "openai", id: "g" } }]' : ""} })`).status, 0);
  const s = stateOf(d);
  s.messages[0].unheardAt -= 31 * 60_000;
  fs.writeFileSync(file, JSON.stringify(s));
  const wait = `fs.writeFileSync(b.listenerFile({ app: "antigravity" }), JSON.stringify({ pid: 1, beat: Date.now() })); for (let i = 0; i < 60; i++) { await b.call("ping"); if (JSON.parse(fs.readFileSync(b.STATE_FILE, "utf8")).messages.some((m) => m.toEndpoint.app === "claude")) break; await new Promise((r) => setTimeout(r, 100)); }`;
  assert.equal(run(wait).status, 0);
  const after = stateOf(d);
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
  const claude = await connectServer("claude", "claude", { ...process.env, CLAUDE_CODE_SESSION_ID: "claude-mcp", CLAUDE_PROJECT_DIR: repo, CLAUDE_CONFIG_DIR: path.join(dir, "claude") });
  const app = await connectServer("antigravity", "antigravity");
  const tool = async (name, args) => reply(await claude.callTool({ name, arguments: args }));
  const inChat = async (c, name, args) => reply(await app.callTool({ name, arguments: args, ...(c && { _meta: { "antigravity.google/conversation_id": c.id } }) }));
  assert.deepEqual((await app.listTools()).tools.map((t) => t.name).sort(), ["bridge_advise", "bridge_auto", "bridge_cleanup", "bridge_link_join", "bridge_receive", "bridge_review", "bridge_send", "bridge_status", "bridge_unlink"]);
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
  for (const [more, why] of [[{ thread_id: "--model=x" }, /isn't the id of a chat/], [{ model: "neon" }, /keeps its own model/]])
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
  // A thread id identifies a reviewer within its app.
  await tool("bridge_auto", { on: true, thread_id: R.id, also: [{ reviewer: "antigravity", thread_id: R.id }] });
  const two = await tool("bridge_review", { request: "Both.", paths: [repo] });
  assert.deepEqual(two.is.group.map((g) => g.advisor.app), ["openai", "antigravity"]);
  await hasIt(R, request(two.is.group[1].id).id);
  await inChat(R, "bridge_advise", { request_id: request(two.is.group[1].id).id, decision: "approved" });
  assert.equal(about(two.is.id), undefined, "its approval alone isn't enough");
  await call("advise", { endpoint: { app: "openai", id: R.id }, requestId: request(two.is.id).id, decision: "approved" });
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
  console.log("7 over MCP: the reviewer's and the requester's tools, not reading other chats, the chat known from the call; by its id, by code, read with the tool, as auto mode's reviewer alone and beside ChatGPT; the App closed is asked about");
}

// 8. the bridge makes the chat itself: read-only before anything is told to it,
// with the model asked for, and kept so before every message
{
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-antigravity-repo-"));
  const c = await connectServer("claude", "claude", { ...process.env, CLAUDE_CODE_SESSION_ID: "claude-makes", CLAUDE_PROJECT_DIR: repo, CLAUDE_CONFIG_DIR: path.join(dir, "claude") });
  const tool = async (name, args) => reply(await c.callTool({ name, arguments: args }));
  const P = { app: "claude", id: "claude-makes" };
  const auto = () => state().auto[`claude:${P.id}`];
  const made = () => calls().filter((x) => x.cmd === "new-conversation");
  const links = () => Object.values(state().links).filter((l) => l.primary.id === P.id).length;
  const ask = { reviewer: "antigravity", model: "neon", effort: "high", request: "Look at\nthis.", paths: [repo] };
  const told = async (args, why) => {
    const before = [links(), made().length];
    assert.match((await tool("bridge_review", { ...ask, ...args })).text, why);
    assert.equal(links(), before[0], "no review was made");
    return made().length - before[1];
  };
  const answer = async (id, by, decision = "approved") => {
    await hasIt(by, request(id).id);
    await call("advise", { endpoint: by, requestId: request(id).id, decision, ...(decision === "approved" ? {} : { blocking: [{ title: "B" }] }) });
    return answerTo(id);
  };
  // the App closed, or an older version of the bridge in it
  assert.equal(await told({}, /the Antigravity App isn't open\. Ask the user/), 0);
  fs.writeFileSync(path.join(dir, "listeners", "antigravity.json"), JSON.stringify({ pid: 1, beat: Date.now() }));
  assert.equal(await told({}, /still runs an older version of the bridge/), 0);
  side = sidecar();
  await until(() => JSON.parse(fs.readFileSync(path.join(dir, "listeners", "antigravity.json"), "utf8")).pid === side.pid);
  assert.equal(await told({ model: "gemini-9" }, /isn't one it offers/), 0);
  // a first turn that fails, never ends, or ran another model: not used
  for (const [seed, why] of [["fails", /first turn in the Antigravity App failed \(ERROR: RESOURCE_EXHAUSTED\)/], ["other", /used gemini-4-hydrogen-tiered-high instead of gemini-4-neon-high/], ["never", /didn't (end|finish) in time/]]) {
    mode(null, seed);
    assert.equal(await told({}, why), 1, seed);
  }
  mode(null);
  // made, with the rules there first
  const one = await tool("bridge_review", ask);
  const chatMade = made().at(-1);
  assert.deepEqual([chatMade.model, chatMade.title], ["gemini-4-neon-high", "Agent review bridge · Review: Look at this."]);
  assert.match(chatMade.text, /^\(bridge chat [0-9a-f-]{36}\) You are a one-off reviewer[\s\S]*There is nothing to review yet/);
  assert.ok(!chatMade.text.includes("Look at"), "nothing of the request in the first turn");
  const R = { app: "antigravity", id: chatMade.id };
  assert.match(one.text, new RegExp(`sent to the Gemini chat ${R.id} \\(gemini-4-neon-high\\) in Antigravity\\.[\\s\\S]*thread_id ${R.id}`));
  assert.match(chatMade.text, /use no tools now/);
  const PRESET = { user: "AGENT_PERMISSION_PRESET_DEFAULT", auto: "AGENT_PERMISSION_PRESET_AUTO", turbo: "AGENT_PERMISSION_PRESET_TURBO" };
  const isReadOnly = (approvals = "turbo") => {
    const { permissionGrants: g, settings: t } = project();
    return ["write_file(*)", `write_file(${fs.realpathSync.native(os.tmpdir())})`].every((r) => g.permissionGrants.deny?.includes(r)) && t?.permissionPreset === PRESET[approvals];
  };
  assert.ok(isReadOnly());
  assert.equal(project().name, SIDECAR);
  await answer(one.is.id, R, "changes_requested");
  // the next round in the same chat: the rules are put back if they are gone,
  // and what the user allowed in it stays; nothing is written otherwise
  fs.writeFileSync(projectFile, JSON.stringify({ ...project(), settings: {}, permissionGrants: { permissionGrants: { allow: ["command(npm test)"] } } }));
  const two = await tool("bridge_review", { round_of: one.is.id, request: "Fixed.", paths: [repo] });
  assert.equal((await answer(two.is.id, R)).decision, "approved");
  assert.ok(isReadOnly());
  assert.deepEqual(project().permissionGrants.permissionGrants.allow, ["command(npm test)"]);
  const written = fs.statSync(projectFile).mtimeMs;
  const again = { reviewer: "antigravity", thread_id: R.id, request: "More.", paths: [repo] };
  await answer((await tool("bridge_review", again)).is.id, R);
  assert.equal(fs.statSync(projectFile).mtimeMs, written);
  // antigravityApprovals: the App's preset, looser and back again
  const config = path.join(dir, "config", "config.json");
  const approve = (value) => fs.writeFileSync(config, JSON.stringify({ antigravityApprovals: value }));
  for (const value of ["auto", "turbo", "user"]) {
    approve(value);
    await answer((await tool("bridge_review", again)).is.id, R);
    assert.ok(isReadOnly(value), value);
  }
  // it can't be set, so a looser one may still hold: nothing is sent, and the
  // requester hears why. Turbo has none above it: sent all the same
  const refused = async (value) => {
    approve(value);
    const id = (await tool("bridge_review", again)).is.id;
    const told = await answerTo(id);
    assert.equal(told.kind, "failed");
    assert.match(told.text, new RegExp(`couldn't be set to antigravityApprovals "${value}"`));
    assert.equal(sentTimes(request(id).id), 0);
  };
  // (a folder that takes no files; Windows has no such mode, and root writes anyway)
  if (process.platform !== "win32" && process.getuid() !== 0) {
    fs.writeFileSync(projectFile, JSON.stringify({ ...project(), settings: { permissionPreset: PRESET.turbo } }));
    fs.chmodSync(path.dirname(projectFile), 0o500);
    try {
      await refused("user");
      await refused("auto");
    } finally {
      fs.chmodSync(path.dirname(projectFile), 0o700);
    }
    assert.deepEqual(fs.readdirSync(path.dirname(projectFile)), [path.basename(projectFile)], "nothing left beside it");
  }
  // the project another's (never touched), or gone
  const foreign = JSON.stringify({ id: "p-ours", name: "mine", sidecar: { sidecarId: "other/x" } });
  for (const change of [() => fs.writeFileSync(projectFile, foreign), () => fs.rmSync(projectFile)]) {
    change();
    await refused("user");
    approve("turbo");
    await answer((await tool("bridge_review", again)).is.id, R);
    if (fs.existsSync(projectFile)) assert.equal(fs.readFileSync(projectFile, "utf8"), foreign);
  }
  fs.rmSync(config);
  freshProject();
  // closed while the rules are being put back: not sent
  await kill(side);
  side = sidecar({ AGENT_REVIEW_BRIDGE_TEST_RULES_MS: "2500" });
  const closed = await tool("bridge_review", again);
  await until(isReadOnly, 5000, "for the rules to be put back");
  await call("link_close", { linkId: closed.is.id });
  await sleep(3500);
  assert.equal(sentTimes(request(closed.is.id).id), 0);
  await kill(side);
  side = sidecar();
  // no web searches: told with the message, as the setting is then
  fs.writeFileSync(path.join(dir, "config", "config.json"), '{ "geminiWebSearch": "off" }');
  const off = await tool("bridge_review", again);
  await answer(off.is.id, R);
  assert.match(calls().findLast((x) => x.text.includes(`request ${request(off.is.id).id} `)).text, /doesn't want web searches/);
  fs.rmSync(path.join(dir, "config", "config.json"));
  // auto mode: its chat is made at once, kept while the same is asked for,
  // beside a ChatGPT chat as well, and not used if auto mode changed meanwhile
  const on = { on: true, every_turn: false, paths: [repo], reviewer: "antigravity", model: "neon", effort: "high" };
  const n = made().length;
  // a code and a chat's id together name two reviewers for one place, in any
  // place: refused before anything is made
  const clash = { reviewer: "join", thread_id: "gpt-main" };
  const before = links();
  for (const [name, args] of [["bridge_auto", { ...on, ...clash }], ["bridge_auto", { ...on, also: [clash] }], ["bridge_review", { ...ask, ...clash }], ["bridge_review", { ...ask, also: [clash] }]])
    assert.match((await tool(name, args)).text, /^Nothing (changed|was sent): reviewer='join' takes the chat that joins with a code/);
  assert.deepEqual([made().length, links(), auto()], [n, before, undefined]);
  assert.match((await tool("bridge_auto", on)).text, /with Gemini chat [0-9a-f-]{36} \(gemini-4-neon-high\) in Antigravity as the reviewer/);
  const first = auto().reviewer;
  assert.equal(auto().model ?? null, null, "its model isn't taken for a ChatGPT chat's");
  await tool("bridge_auto", on);
  await tool("bridge_auto", { on: true, reviewer: "antigravity" });
  assert.deepEqual([made().length, auto().reviewer], [n + 1, first]);
  const step = await tool("bridge_review", { request: "A step.", paths: [repo] });
  assert.match(step.text, /sent to auto mode's reviewer, the Gemini chat/);
  await answer(step.is.id, first);
  await tool("bridge_auto", { ...on, new_reviewer: true });
  const second = auto().reviewer;
  assert.notEqual(second.id, first.id);
  await tool("bridge_auto", { on: true, new_reviewer: true });
  assert.ok(auto().reviewer.app === "antigravity" && auto().reviewer.id !== second.id && auto().reviewer.model === second.model, "a new one, of the same kind and model");
  const both = { on: true, thread_id: "gpt-main", also: [{ reviewer: "antigravity", model: "hydrogen", effort: "medium" }] };
  await tool("bridge_auto", both);
  const extra = auto().extra[0].endpoint;
  await tool("bridge_auto", both);
  assert.deepEqual([auto().reviewer.id, auto().extra[0].endpoint, extra.model], ["gpt-main", extra, "gemini-4-hydrogen-medium"]);
  await tool("bridge_auto", { on: true, also: [{ reviewer: "antigravity", thread_id: extra.id }, { reviewer: "antigravity", model: "hydrogen", effort: "medium" }] });
  const pair = auto().extra.map((x) => x.endpoint.id);
  assert.ok(pair[0] === extra.id && pair[1] !== extra.id, "one named by its id isn't taken for the other place too");
  await tool("bridge_auto", both);
  const l = await tool("bridge_review", { request: "Both.", paths: [repo] });
  assert.deepEqual(l.is.group.map((g) => g.advisor.app), ["openai", "antigravity"]);
  await tool("bridge_unlink", {});
  const oneOff = await tool("bridge_review", { ...ask, also: [{ reviewer: "antigravity" }] });
  assert.equal(new Set(oneOff.is.group.map((g) => g.advisor.id)).size, 2, "each gets a chat of its own");
  await tool("bridge_unlink", {});
  mode(null, "never");
  const slow = tool("bridge_auto", { ...on, new_reviewer: true });
  await sleep(1500);
  await call("auto_set", { endpoint: P, on: false });
  mode(null);
  assert.match((await slow).text, /Nothing changed/);
  assert.ok(!auto().on);
  // ... also when the chat does get made, after auto mode was turned off
  // ... nor one kept from before, while only the models are being listed
  await tool("bridge_auto", on);
  fs.writeFileSync(path.join(dir, "fake-agy.json"), '{ "modelsMs": 2000 }');
  const listing = tool("bridge_auto", on);
  await sleep(1200);
  await call("auto_set", { endpoint: P, on: false });
  assert.match((await listing).text, /Nothing changed|auto mode's setting changed/);
  assert.ok(!auto().on);
  fs.rmSync(path.join(dir, "fake-agy.json"));
  const held = made().length;
  await kill(side);
  fs.writeFileSync(path.join(dir, "listeners", "antigravity.json"), JSON.stringify({ pid: 1, beat: Date.now() + 60_000, protocol: 999 }));
  const late = tool("bridge_auto", on);
  await sleep(1000);
  await call("auto_set", { endpoint: P, on: true, paths: [] });
  await call("auto_set", { endpoint: P, on: false });
  fs.rmSync(path.join(dir, "listeners", "antigravity.json"));
  side = sidecar();
  assert.match((await late).text, /auto mode's setting changed while its reviewer chat was being made/);
  assert.deepEqual([made().length, !!auto().on], [held + 1, false]);
  // asked for while no sidecar is there, then given up: not made later
  await kill(side);
  fs.writeFileSync(path.join(dir, "listeners", "antigravity.json"), JSON.stringify({ pid: 1, beat: Date.now() + 60_000, protocol: 999 }));
  assert.equal(await told({}, /didn't make the chat in time/), 0);
  fs.rmSync(path.join(dir, "listeners", "antigravity.json"));
  side = sidecar();
  await sleep(1000);
  assert.equal(made().length, held + 1);
  await kill(side);
  await c.close();
  fs.rmSync(repo, { recursive: true, force: true });
  console.log("8 the bridge makes the chat in the App, with the model asked for, its rules first and then the review; nothing sent when they can't be set; as auto mode's reviewer, kept, replaced, one of several, and not used once auto mode changed");
}

// 9. the other way round: a Gemini chat in the App works and asks ChatGPT for
// reviews, at the moments that matter; the answer wakes it there
{
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-antigravity-repo-"));
  spawnSync("git", ["-C", repo, "init", "-q"]);
  fs.writeFileSync(path.join(repo, "a.js"), "one\n");
  side = sidecar();
  const W = chat();
  const app = await connectServer("antigravity", "antigravity");
  const tool = async (name, args) => reply(await app.callTool({ name, arguments: args, _meta: { "antigravity.google/conversation_id": W.id } }));
  const { REVIEWERS } = await import("../src/reviewers.mjs");
  const { tools } = await app.listTools();
  for (const name of ["bridge_review", "bridge_auto"]) {
    const fields = tools.find((tool) => tool.name === name).inputSchema.properties;
    assert.deepEqual([...fields.reviewer.enum].sort(), [...REVIEWERS].sort());
    assert.deepEqual([...fields.also.items.properties.reviewer.enum].sort(), [...REVIEWERS].sort());
  }
  const auto = () => state().auto[`antigravity:${W.id}`];
  const own = { reviewer: "antigravity", thread_id: W.id.toUpperCase() };
  const madeFile = path.join(dir, "fake-threads.json");
  const madeChats = () => fs.existsSync(madeFile) ? fs.readFileSync(madeFile, "utf8") : null;
  const madeBefore = madeChats();
  for (const selection of [{ ...own, also: [{ reviewer: "openai" }] }, { reviewer: "openai", also: [own] }]) {
    assert.match((await tool("bridge_review", { request: "Look.", paths: [repo], ...selection })).text, /can't review its own work/);
    assert.match((await tool("bridge_auto", { on: true, paths: [repo], ...selection })).text, /can't review its own work/);
  }
  await assert.rejects(call("auto_set", { endpoint: W, on: true, reviewer: W }), /can't review itself/);
  await assert.rejects(call("auto_set", { endpoint: W, on: true, extra: [{ endpoint: W }] }), /can't review itself/);
  assert.ok(!auto()?.on);
  await call("auto_set", { endpoint: W, on: true, extra: [{}] });
  const pending = auto();
  await assert.rejects(call("auto_reviewer", { endpoint: W, reviewer: W }), /can't review itself/);
  await assert.rejects(call("auto_extra", { endpoint: W, slot: pending.extra[0].slot, reviewer: W }), /can't review itself/);
  assert.deepEqual(auto(), pending, "both reviewer places are still vacant");
  await call("auto_set", { endpoint: W, on: false });
  assert.equal(madeChats(), madeBefore, "no other reviewer chat was opened");
  assert.ok(!Object.values(state().links).some((link) => link.primary.id === W.id));
  // its folder isn't known: named; every turn isn't there yet
  assert.match((await tool("bridge_review", { reviewer: "openai", request: "Look." })).text, /name the folders or files in `paths`/);
  assert.match((await tool("bridge_auto", { on: true })).text, /name the folders or files in `paths`/);
  assert.match((await tool("bridge_auto", { on: true, every_turn: true, paths: [repo] })).text, /doesn't review every turn on its own/);
  await assert.rejects(call("auto_set", { endpoint: W, on: true, everyTurn: true }), /doesn't review every turn on its own/);
  assert.ok(!auto()?.on, "a rejected mode must not start a session");
  // once, from a new ChatGPT chat: the answer is handed to the chat in the App
  const once = await tool("bridge_review", { reviewer: "openai", request: "Look at a.js.", paths: [repo] });
  assert.match(once.text, /sent to a new ChatGPT thread \(gpt-new-\d+/);
  const G = state().links[once.is.id].advisor;
  await call("advise", { endpoint: G, requestId: request(once.is.id).id, decision: "changes_requested", blocking: [{ title: "FIX-IT" }] });
  const res = await answerTo(once.is.id);
  await hasIt(W, res.id);
  // its next round, without paths, reviews the folders the first one named
  const next = await tool("bridge_review", { round_of: once.is.id, request: "Fixed." });
  assert.ok(request(next.is.id).text.includes(fs.realpathSync(repo)) || request(next.is.id).text.includes(repo), "with the folder to look at");
  await call("advise", { endpoint: G, requestId: request(next.is.id).id, decision: "approved" });
  await answerTo(next.is.id);
  assert.match(calls().findLast((x) => x.id === W.id).text, /^CODEX: The review you asked for: [\s\S]*FIX-IT[\s\S]*bridge_review\(round_of="L\d+"\)/);
  // auto mode: a turn doesn't end with what its reviewer hasn't approved, once
  assert.match((await tool("bridge_auto", { on: true, paths: [repo], thread_id: G.id })).text, /Auto mode is on, with ChatGPT chat gpt-new-\d+ as the reviewer/);
  assert.ok(!auto().everyTurn);
  fs.writeFileSync(path.join(repo, "a.js"), "two\n");
  const end = () => stop(W);
  assert.deepEqual(end().decision, "continue");
  assert.match(end().decision ?? "", /^$/, "said once for the same changes");
  const step = await tool("bridge_review", { request: "A step.", paths: [repo] });
  assert.match(step.text, /sent to (auto mode's reviewer|ChatGPT thread gpt-new-)/);
  assert.equal(end().decision, undefined, "not while its review waits");
  await call("advise", { endpoint: G, requestId: request(step.is.id).id, decision: "approved" });
  await hasIt(W, (await answerTo(step.is.id)).id);
  assert.equal(end().decision, undefined, "approved: it ends");
  await tool("bridge_auto", { on: false });
  await app.close();
  await kill(side);
  fs.rmSync(repo, { recursive: true, force: true });
  console.log("9 the other way round: a Gemini chat in the App asks ChatGPT for reviews, the answer wakes it there, and auto mode's end-of-turn check holds its turns");
}

// 10. the cleanup: an App chat the bridge made is deleted by the sidecar
// (the App's own server stood in for); one it didn't make never is
{
  const { askToDelete } = await import("../src/appchats.mjs");
  const made = path.join(dir, "antigravity-made");
  const id = "0a0a0a0a-1111-4222-8333-444455556666";
  fs.mkdirSync(made, { recursive: true });
  fs.writeFileSync(path.join(made, id), JSON.stringify({ project: null }));
  // a request whoever asked has given up on (it died) is dropped, not carried out later
  const del = path.join(dir, "antigravity-delete");
  fs.mkdirSync(del, { recursive: true });
  fs.writeFileSync(path.join(del, `${id}.json`), "{}");
  const old = new Date(Date.now() - 5000);
  fs.utimesSync(path.join(del, `${id}.json`), old, old);
  side = sidecar({ AGENT_REVIEW_BRIDGE_FAKE_LS_DELETE: "ok", AGENT_REVIEW_BRIDGE_TEST_DELETE_WAIT_MS: "2000" });
  await until(() => !fs.existsSync(path.join(del, `${id}.json`)));
  await sleep(600);
  assert.ok(!fs.existsSync(path.join(del, `${id}.done.json`)), "dropped, not deleted");
  // only while the cleanup that asked still holds the chat
  const U = { app: "claude", id: "claude-cleans-app" };
  assert.match((await askToDelete(id, "nope")).error, /no cleanup holds this chat/);
  const { token } = await call("cleanup_begin", { endpoint: U, app: "gemini", items: [{ kind: "gemini-app", id }], userAt: 1 });
  await call("cleanup_take", { endpoint: U, token, userAt: 2 });
  assert.deepEqual(await askToDelete(id, token), { ok: true });
  // the user's own prompt in an App chat comes wrapped; the bridge's deliveries never count
  const { lastPrompt } = await import("../src/made.mjs");
  const tr = path.join(dir, "transcript-cleanup.jsonl");
  const entry = (content) => JSON.stringify({ type: "USER_INPUT", content });
  fs.writeFileSync(tr, [entry("<USER_REQUEST>\n/agent-review-bridge-cleanup gemini\n</USER_REQUEST>"), entry("CODEX: hi (bridge message m1-1)")].join("\n") + "\n");
  assert.deepEqual(lastPrompt({ app: "antigravity", id }, tr), { at: 1, cleanup: true });
  assert.match((await askToDelete("0b0b0b0b-1111-4222-8333-444455556666")).error, /isn't a chat the bridge made/);
  await kill(side);
  console.log("10 the cleanup in the App: the sidecar deletes a chat the bridge made, never another, and drops a request nobody waits for");
}

console.log("antigravity tests passed");
fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
process.exit(0);
