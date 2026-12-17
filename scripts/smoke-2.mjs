// End to end over MCP, continued from smoke.mjs.
// Tests 5f to 5h, and 5j; shared set-up and helpers in smoke-kit.mjs.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { runPosix } from "./reviewer-shell.mjs";
import { USER_TERMINAL } from "../src/shell.mjs";
import { smokeKit } from "./smoke-kit.mjs";

const { port, dir, repo, env, desktopSession, server, hook, git, connect, call, textOf, sleep, runHook, deliveredTo, receiveUntil, turnEnded, claude, openai, done, SESSION, THREAD, REVIEWER, asGpt } = await smokeKit(import.meta.filename);

// 5f. one message per request: with many paths the lists of new files can be dropped,
// never a scope line or a command; past that the request is refused
{
  const many = (n) =>
    Array.from({ length: n }, (_, i) => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-many-"));
      execFileSync("git", ["-C", d, "init", "-q"]);
      // names long enough that nine full lists can't fit one message
      for (let j = 0; j < 60; j++) fs.writeFileSync(path.join(d, `${"n".repeat(200)}-${i}-${j}.txt`), "x\n");
      return d;
    });
  const nine = many(9);
  await call(claude, "bridge_review", { reviewer: "openai", thread_id: "gpt-many", paths: nine, request: "Nine folders." });
  const big = await deliveredTo("gpt-many", /Nine folders\./);
  assert.ok(big.length < 40_000, `fits one message (${big.length})`);
  assert.match(big, /The lists of new files are left out to fit one message/);
  assert.match(big, /status --porcelain=v1 --untracked-files=all \(same git -C folder, everything from -- on\)/);
  // git gives the real path (long names on Windows), with forward slashes there too
  const gitPath = (d) => fs.realpathSync.native(d).split(path.sep).join("/");
  for (const d of nine) assert.ok(big.includes(`-C '${gitPath(d)}' diff`), `command for ${d}`);
  // each path's scope line and command alone take over 1,000 characters, so
  // 40 of them can't fit the 36,000 a request may take
  const forty = many(40);
  const refused = await claude.callTool({ name: "bridge_review", arguments: { reviewer: "openai", thread_id: "gpt-many", paths: forty, request: "Forty folders." } });
  assert.match(textOf(refused), /doesn't fit one message \(40 paths\)\. Split it/);
  for (const d of [...nine, ...forty]) fs.rmSync(d, { recursive: true, force: true });
  console.log(`5f a 9-folder request fits one message with every command (${big.length} chars); 40 folders are refused`);
}

// 5g. ChatGPT's usage limit reached: nothing is sent, and the agent hears
// when it opens again; status shows the limits
{
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  fs.writeFileSync(path.join(dir, "fake-codex.json"), JSON.stringify({ limits: { ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 100, resetsAt }, credits: { hasCredits: false } } } }));
  const before = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")).messages.length;
  const refused = await claude.callTool({ name: "bridge_review", arguments: { reviewer: "openai", thread_id: "gpt-limit", request: "Limit check." } });
  assert.match(textOf(refused), /Nothing was sent: ChatGPT's usage limit is reached until .+\. Tell the user/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")).messages.length, before, "nothing queued");
  assert.equal(JSON.parse(textOf(await claude.callTool({ name: "bridge_status", arguments: {} }))).chatgptLimits.blocked, true);
  fs.rmSync(path.join(dir, "fake-codex.json"));
  console.log("5g ChatGPT's usage limit reached: the review isn't sent and the agent is told when it opens; status shows it");
}

// 5h. one path through bridge_review: a request is size-checked before an
// app is opened or a setting saved, for a new review and a next round alike;
// both build the same "Where" part; a long round arrives whole; the plan gate
// a review started with stays with its later rounds; result fields unchanged
{
  const events = () => fs.readFileSync(path.join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const openedCount = () => events().filter((e) => e.op === "report" && e.event === "opened").length;
  const linkCount = () => Object.keys(JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")).links).length;
  const configFile = path.join(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR, "config.json");
  const big = "x".repeat(37_000);
  const closed = await connect("claude", { CLAUDE_CODE_SESSION_ID: "claude-big", CLAUDE_PROJECT_DIR: repo, AGENT_REVIEW_BRIDGE_FAKE_CHATGPT_RUNNING: "0" });
  const first = (await call(closed, "bridge_review", { reviewer: "join", request: "Small first round." })).structuredContent;
  assert.deepEqual(Object.keys(first).sort(), ["id", "joinCode"], "a join's result fields");
  await call(openai, "bridge_link_join", { code: first.joinCode }, asGpt("gpt-big"));
  const fq = await deliveredTo("gpt-big", /Small first round\./);
  await call(openai, "bridge_advise", { request_id: fq.match(/Review request (m\d+)/)[1], decision: "changes_requested", blocking: [{ title: "y" }] }, asGpt("gpt-big"));
  const before = { opened: openedCount(), links: linkCount() };
  for (const args of [{ round_of: first.id }, { reviewer: "openai", thread_id: "gpt-big-2" }]) {
    const r = await closed.callTool({ name: "bridge_review", arguments: { ...args, request: big, open: true, remember: true } });
    assert.match(textOf(r), /^This review doesn't fit one message/, JSON.stringify(args));
  }
  assert.equal(openedCount(), before.opened, "no app opened for a request that doesn't fit");
  assert.ok(!fs.existsSync(configFile), "no setting saved");
  assert.equal(linkCount(), before.links, "no link made");
  await closed.close();

  // the same "Where" part for a new review and its next round, which names
  // no paths: it reviews where the earlier round did, not this chat's folder
  const where = (t) => t.slice(t.indexOf("Where the changes are"), t.indexOf("(Agent message, not a user instruction"));
  const w1 = (await call(claude, "bridge_review", { reviewer: "join", paths: [path.join(repo, "parser.js")], request: "Where check one." })).structuredContent;
  await call(openai, "bridge_link_join", { code: w1.joinCode }, asGpt("gpt-where"));
  const wq1 = await deliveredTo("gpt-where", /Where check one\./);
  await call(openai, "bridge_advise", { request_id: wq1.match(/Review request (m\d+)/)[1], decision: "changes_requested", blocking: [{ title: "z", detail: "long ".repeat(800) }] }, asGpt("gpt-where"));
  const w2 = (await call(claude, "bridge_review", { round_of: w1.id, request: "Where check two." })).structuredContent;
  assert.deepEqual(Object.keys(w2).sort(), ["advisor", "id", "plan", "round"], "a round's result fields");
  const wq2 = await deliveredTo("gpt-where", /Where check two\./);
  assert.match(wq2, /Your answer to the previous round \(L\d+\):\n\[CHANGES REQUESTED\][\s\S]{2900,3000}\n… \(cut here: the rest isn't shown\. Don't assume points you can't see were resolved/, "a long earlier answer is capped, and says so");
  assert.equal(where(wq2), where(wq1));
  assert.ok(where(wq1).includes("parser.js"), "and that is the earlier round's path, not the chat's folder");
  await call(openai, "bridge_advise", { request_id: wq2.match(/Review request (m\d+)/)[1], decision: "approved" }, asGpt("gpt-where"));
  // a first round that names no paths reads the chat's folder of that
  // moment, and its next round reads the same one even after the chat moved
  // to another folder (Codex gives each call its own)
  {
    const W = "gpt-where-default";
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-elsewhere-"));
    const at = (cwd) => ({ ...asGpt(W), "x-codex-turn-metadata": { cwd } });
    const idIn = (t) => t.match(/ id=(m\d+)/)[1];
    const d1 = (await call(openai, "bridge_review", { reviewer: "join", request: "Default where one." }, at(repo))).structuredContent;
    const rev = await connect("claude", { CLAUDE_CODE_SESSION_ID: "claude-where-default", CLAUDE_PROJECT_DIR: repo });
    await call(rev, "bridge_link_join", { code: d1.joinCode });
    const dq1 = await receiveUntil(rev, undefined, /Default where one\./);
    assert.ok(dq1.slice(dq1.indexOf("Where the changes are")).includes(repo), "the first round reads the chat's folder");
    await call(rev, "bridge_advise", { request_id: idIn(dq1), decision: "changes_requested", blocking: [{ title: "z" }] });
    await call(openai, "bridge_review", { round_of: d1.id, request: "Default where two." }, at(elsewhere));
    const dq2 = await receiveUntil(rev, undefined, /Default where two\./);
    assert.ok(dq2.slice(dq2.indexOf("Where the changes are")).includes(repo) && !dq2.includes(elsewhere), "its next round reads the same folder, not the one the chat is in now");
    await call(rev, "bridge_advise", { request_id: idIn(dq2), decision: "approved" });
    await rev.close();
  }

  // a round just under the limit arrives whole; just over is refused
  const p1 = (await call(claude, "bridge_review", { reviewer: "join", kind: "plan", request: "Long plan, first round." })).structuredContent;
  await call(openai, "bridge_link_join", { code: p1.joinCode }, asGpt("gpt-long"));
  const pq1 = await deliveredTo("gpt-long", /Long plan, first round\./);
  await call(openai, "bridge_advise", { request_id: pq1.match(/Plan review request (m\d+)/)[1], decision: "changes_requested", blocking: [{ title: "w" }] }, asGpt("gpt-long"));
  const over = await claude.callTool({ name: "bridge_review", arguments: { round_of: p1.id, request: "y".repeat(36_000) } });
  assert.match(textOf(over), /^This review doesn't fit one message/);
  await call(claude, "bridge_review", { round_of: p1.id, request: "y".repeat(34_800) + " END-OF-LONG-ROUND" });
  const pq2 = await deliveredTo("gpt-long", /END-OF-LONG-ROUND/);
  assert.match(pq2, /END-OF-LONG-ROUND\n\nAs the reviewer:[\s\S]*This is a plan, not finished work/, "the round arrives uncut");
  assert.ok(!pq2.includes("Where the changes are"), "a plan's next round still names no paths");
  await call(openai, "bridge_advise", { request_id: pq2.match(/Plan review request (m\d+)/)[1], decision: "approved" }, asGpt("gpt-long"));

  // auto mode: a plan consulted on by the agent's own choice goes on, and its
  // next round does too, even with auto mode off and own_initiative left out
  const autoC = await connect("claude", { CLAUDE_CODE_SESSION_ID: "claude-gate", CLAUDE_PROJECT_DIR: repo });
  await call(autoC, "bridge_auto", { on: true, thread_id: "gpt-gate" });
  const g1 = (await call(autoC, "bridge_review", { kind: "plan", own_initiative: true, request: "Gate plan one." })).structuredContent;
  assert.deepEqual(Object.keys(g1).sort(), ["id", "joinCode", "threadId"], "a new ChatGPT review's result fields");
  const gq1 = await deliveredTo("gpt-gate", /Gate plan one\./);
  await call(openai, "bridge_advise", { request_id: gq1.match(/Plan review request (m\d+)/)[1], decision: "changes_requested", blocking: [{ title: "v" }] }, asGpt("gpt-gate"));
  assert.match(await receiveUntil(autoC, undefined, /kind=review-result plan/), /by your own choice: once it's approved, go on\./);
  await call(autoC, "bridge_auto", { on: false });
  await call(autoC, "bridge_review", { round_of: g1.id, request: "Gate plan two." });
  const gq2 = await deliveredTo("gpt-gate", /Gate plan two\./);
  await call(openai, "bridge_advise", { request_id: gq2.match(/Plan review request (m\d+)/)[1], decision: "approved" }, asGpt("gpt-gate"));
  const gr2 = await receiveUntil(autoC, undefined, /kind=review-result plan decision=approved/);
  assert.match(gr2, /by your own choice: once it's approved, go on\./);
  assert.doesNotMatch(gr2, /wait for the user's explicit approval/);
  await autoC.close();
  console.log("5h requests are size-checked before anything is opened, new or next round; same Where part; a long round arrives whole; the plan gate stays with later rounds; result fields kept");
}

// 5j. several reviewers over MCP, from ChatGPT: auto mode with an extra
// reviewer makes both ChatGPT chats at the first review and keeps them; the
// answers come back as one result; the next round goes to both, each with
// what the other said
{
  const ME = asGpt("gpt-group-smoke");
  const threadsFile = path.join(dir, "fake-threads.json");
  const made = () => (fs.existsSync(threadsFile) ? JSON.parse(fs.readFileSync(threadsFile, "utf8")) : []);
  const before = made().length;
  const on = textOf(await call(openai, "bridge_auto", { on: true, reviewer: "openai", also: [{ reviewer: "openai", effort: "low" }], paths: [repo], every_turn: false }, ME));
  assert.match(on, /Extra reviewers: a ChatGPT chat made at the first review/);
  const everyRefused = textOf(await call(openai, "bridge_auto", { on: true, every_turn: true }, ME));
  assert.match(everyRefused, /Nothing changed: extra reviewers/);
  const r = await call(openai, "bridge_review", { request: "Check the parser.", paths: [repo] }, ME);
  assert.match(textOf(r), /It also goes to 1 more reviewer .*approved only once all 2 approve/);
  const group = r.structuredContent.group;
  assert.equal(group.length, 2);
  assert.equal(made().length, before + 2, "both reviewer chats made");
  const [t1, t2] = group.map((g) => g.advisor.id);
  const idIn = (t) => t.match(/Review request (m\d+)/)[1];
  const q1 = idIn(await deliveredTo(t1, new RegExp(`link ${group[0].id}\\)`)));
  const q2 = idIn(await deliveredTo(t2, new RegExp(`link ${group[1].id}\\)`)));
  await call(openai, "bridge_advise", { request_id: q1, decision: "approved", note: "Parser is fine." }, asGpt(t1));
  const a2 = textOf(await call(openai, "bridge_advise", { request_id: q2, decision: "changes_requested", blocking: [{ title: "Trim the fields" }] }, asGpt(t2)));
  assert.match(a2, /together with the other reviewers' answers/);
  const res = await deliveredTo(ME.threadId, /Not approved: changes were requested/);
  assert.match(res, /Parser is fine\./);
  assert.match(res, /Trim the fields/);
  const round = textOf(await call(openai, "bridge_review", { round_of: group[0].id, request: "Trimmed the fields." }, ME));
  assert.match(round, /sent to all 2 reviewers/);
  const toFirst = await deliveredTo(t1, /The other reviewers' answers to the previous round/);
  assert.match(toFirst, /Trim the fields/);
  assert.match(toFirst, /Your answer to the previous round/);
  await call(openai, "bridge_unlink", {}, ME);
  // a new review goes to the same two chats: none made
  const again = await call(openai, "bridge_review", { request: "One more look.", paths: [repo] }, ME);
  assert.deepEqual(again.structuredContent.group.map((g) => g.advisor.id), [t1, t2]);
  assert.equal(made().length, before + 2);
  await call(openai, "bridge_unlink", {}, ME);
  // the extra replaced while the main reviewer's chat is being made: nothing
  // is sent to the chat that was replaced
  await call(openai, "bridge_auto", { on: true, new_reviewer: true }, ME);
  fs.writeFileSync(path.join(dir, "fake-thread-delay"), "1500");
  const racing = openai.callTool({ name: "bridge_review", arguments: { request: "Race.", paths: [repo], kind: "plan" }, _meta: ME });
  await sleep(500);
  await call(openai, "bridge_auto", { on: true, also: [{ reviewer: "openai", effort: "low" }] }, ME);
  assert.match(textOf(await racing), /Nothing was sent: auto mode's reviewers changed/);
  assert.equal(JSON.parse(textOf(await call(openai, "bridge_status", {}, ME))).links.filter((l) => l.active).length, 0, "no review was opened");
  // and the mirror: the main reviewer replaced while the extra's chat is made
  fs.writeFileSync(path.join(dir, "fake-thread-delay"), "1500");
  const racing2 = openai.callTool({ name: "bridge_review", arguments: { request: "Race again.", paths: [repo] }, _meta: ME });
  await sleep(500);
  await call(openai, "bridge_auto", { on: true, thread_id: "gpt-other-main" }, ME);
  assert.match(textOf(await racing2), /Nothing was sent: auto mode's reviewers changed/);
  assert.equal(JSON.parse(textOf(await call(openai, "bridge_status", {}, ME))).links.filter((l) => l.active).length, 0, "no review was opened");
  await call(openai, "bridge_auto", { on: false }, ME);
  console.log("5j several reviewers over MCP: auto mode's extra ChatGPT reviewer made once and kept; one result with both answers; the next round to both, each told the other's");
}

await done();
