// When the other side can't answer, continued from test-failure-4.mjs.
// Tests 41 to 41; shared set-up and helpers in failure-kit.mjs.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn, execFile, execFileSync } from "node:child_process";
import { failureKit } from "./failure-kit.mjs";

const { port, dir, brokerUrl, sleep, state, fake, until, runHook, reqOf, failedFor, work2, reviewsTo2, notesFor2, end2, everyOn, delivered2, ownerOver, ownerWith, done, CLAUDE, CLAUDE2, GPT, gptPrimary } = failureKit(import.meta.filename);
const { call, PROTOCOL } = await import("../src/broker.mjs");
// this process owns the broker from the start, with a state.json (as the tests before this part left one)
await call("link_create", { primary: { app: "claude", id: "probe" }, request: "probe" });
await call("link_close", { endpoint: { app: "claude", id: "probe" } });

// 41. a state.json that can't be replaced (Windows refuses while another
// process has it open): tried again for about a second; then the state is
// kept exactly as it is beside it (state.json.pending), which a new owner
// takes (the later saveSeq, whatever the clock), while nothing is sent and
// the hooks act on nothing until state.json is written; with neither
// writable, nothing an app asks for is taken on, and the outbox waits
{
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_RETRY_MS = "1";
  const pendingFile = path.join(dir, "state.json.pending");
  const pendingNow = () => (fs.existsSync(pendingFile) ? JSON.parse(fs.readFileSync(pendingFile, "utf8")) : null);
  const outbox = () => fs.readdirSync(path.join(dir, "outbox")).filter((f) => f.endsWith(".json"));
  const recover = async () => {
    delete process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL;
    delete process.env.AGENT_REVIEW_BRIDGE_TEST_PENDING_FAIL;
    await until(() => !fs.existsSync(pendingFile) && outbox().length === 0, 15000);
  };
  const X = { app: "claude", id: "claude-save" };
  const rev = state().autoRev?.[`claude:${X.id}`] ?? 0;
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "5";
  await call("auto_set", { endpoint: X, on: false });
  assert.equal(state().autoRev[`claude:${X.id}`], rev + 1, "a few refusals: saved within the retries");
  assert.equal(pendingNow(), null);

  // state.json refused, the image beside it kept: what an app was told stands
  const W = { app: "claude", id: "claude-save-worker" };
  const G = { app: "openai", id: "gpt-save-reviewer" };
  const P = { app: "openai", id: "gpt-save-asker" };
  await everyOn(W, G);
  const sends = () => delivered2().filter((e) => e.threadId === G.id).length;
  const sent0 = sends();
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always";
  const coded = await call("link_create", { primary: P, request: "Join me later." });
  assert.match(coded.joinCode, /^[0-9a-f]{6}$/, "answered");
  assert.ok(!state().links[coded.id] && pendingNow()?.links?.[coded.id], "kept beside state.json, not in it");
  await end2(W, "Saved later.");
  await until(() => outbox().length === 0, 8000);
  await sleep(1000);
  assert.equal(sends(), sent0, "nothing sent before state.json is written");
  assert.ok(fs.readFileSync(path.join(dir, "events.jsonl"), "utf8").includes('"kept":"pending"'), "logged");
  // the owner lost now: a new one takes the later image; the code it
  // answered joins there, and the turn's review goes once
  const R = { app: "claude", id: "claude-save-joiner" };
  const taken = await ownerWith({ state: state(), pending: pendingNow() }, 6000, `console.log(JSON.stringify(await b.call("link_join", { code: ${JSON.stringify(coded.joinCode)}, endpoint: ${JSON.stringify(R)} })));`);
  assert.match(taken.out, new RegExp(`"${coded.id}"`), "the code it was given joins on the new owner");
  assert.equal(taken.events.filter((e) => e.op === "fake-codex-deliver" && e.threadId === G.id).length, 1, "the turn's review sent once by the new owner");
  assert.equal(taken.pending, null, "its state.json written, the image beside it gone");
  // this owner, once state.json can be written: kept, then sent once
  await recover();
  assert.ok(state().links[coded.id], "in state.json now");
  await until(() => sends() === sent0 + 1, 10000);
  await sleep(800);
  assert.equal(sends(), sent0 + 1, "sent once");
  await call("link_close", { linkId: coded.id });

  // which image counts: the later saveSeq, in the same millisecond and with a
  // clock set back too; one state.json has caught up with goes
  const base = state();
  const img = (marker, saveSeq, savedAt) => ({ ...base, marker, saveSeq, savedAt });
  for (const [why, main, pend, wins] of [
    ["the same millisecond, the image beside it later", img("main", 10, 5000), img("pending", 11, 5000), "pending"],
    ["a recovered save, lost before its cleanup", img("main", 12, 5000), img("pending", 11, 5000), "main"],
    ["a clock set back", img("main", 10, 9000), img("pending", 11, 1000), "pending"],
  ]) {
    const o = await ownerWith({ state: main, pending: pend }, 300);
    assert.equal(o.state.marker, wins, why);
    assert.equal(o.pending, null, `${why}: the image beside state.json gone`);
  }
  // one that's there but can't be read when an owner takes over: never taken
  // for gone (moved aside, kept, said), and the hooks don't wait on it
  const unread = await ownerWith({ state: img("main", 10, 5000), prepare: (d) => fs.mkdirSync(path.join(d, "state.json.pending")) }, 300);
  assert.ok(!unread.files.includes("state.json.pending"), "not left where the hooks would wait on it");
  assert.ok(unread.files.some((f) => /^state\.json\.pending\.unread-\d+$/.test(f)), "kept aside");
  assert.ok(unread.events.some((e) => e.op === "pending-unreadable" && e.kept), "said");
  // ... one that can't be moved aside at first either, while state.json stays
  // refused: nothing is kept (a change is refused, or said may be lost), and
  // the move is tried again on later ticks; once it's moved aside, the state
  // is kept beside state.json again, and what's to send waits for state.json
  const U1 = { app: "openai", id: "gpt-unread-first" };
  const U2 = { app: "openai", id: "gpt-unread-second" };
  const later = await ownerWith(
    { state: img("main", 10, 5000), prepare: (d) => fs.mkdirSync(path.join(d, "state.json.pending")), env: { AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL: "always", AGENT_REVIEW_BRIDGE_TEST_RM_PENDING_FAIL: "1000" } },
    300,
    `const fs = await import("node:fs"); const d = process.env.AGENT_REVIEW_BRIDGE_DIR; const wait = (ms) => new Promise((r) => setTimeout(r, ms));
     const image = () => { try { return JSON.parse(fs.readFileSync(d + "/state.json.pending", "utf8")); } catch { return null; } };
     const sent = () => fs.readFileSync(d + "/events.jsonl", "utf8").split("\\n").filter((l) => l.includes('"fake-codex-deliver"') && l.includes("gpt-unread-")).length;
     let first = "answered"; try { await b.call("link_create", { primary: ${JSON.stringify(X)}, advisor: ${JSON.stringify(U1)}, request: "Asked while nothing could be kept." }); } catch (e) { first = e.message; }
     await wait(2500);
     const stillThere = fs.statSync(d + "/state.json.pending").isDirectory();
     delete process.env.AGENT_REVIEW_BRIDGE_TEST_RM_PENDING_FAIL;
     await wait(2500);
     const afterTick = { files: fs.readdirSync(d), kept: !!image() };
     const second = await b.call("link_create", { primary: ${JSON.stringify(X)}, advisor: ${JSON.stringify(U2)}, request: "Asked once it could be kept again." });
     await wait(1500);
     const keptSecond = !!image()?.links?.[second.id];
     const sentBefore = sent();
     delete process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL;
     await wait(3000);
     console.log(JSON.stringify({ first, stillThere, afterTick, keptSecond, sentBefore }));`,
  );
  const lr = JSON.parse(later.out.trim().split("\n").pop());
  assert.match(lr.first, /nothing was done|may be lost/, "nothing could be kept");
  assert.ok(lr.stillThere, "never written over while it can't be moved");
  assert.ok(lr.afterTick.files.some((f) => /^state\.json\.pending\.unread-\d+$/.test(f)), "moved aside on a later tick, with state.json still refused");
  assert.ok(lr.afterTick.kept, "then the state is kept beside state.json again");
  assert.ok(lr.keptSecond, "a later change is kept there too");
  assert.equal(lr.sentBefore, 0, "nothing sent before state.json is written");
  assert.ok(later.files.some((f) => /^state\.json\.pending\.unread-\d+$/.test(f)) && !later.files.includes("state.json.pending"), "kept aside; the image beside state.json gone once it's written");
  const savedAt = later.events.findIndex((e) => e.op === "saved-again");
  const ours = (e) => e.op === "fake-codex-deliver" && [U1.id, U2.id].includes(e.threadId);
  const sentAt = later.events.map((e, i) => (ours(e) ? i : -1)).filter((i) => i >= 0);
  const sentTo = (id) => later.events.filter((e) => ours(e) && e.threadId === id).length;
  assert.equal(sentTo(U2.id), 1, "sent once state.json is written");
  assert.equal(sentTo(U1.id), /may be lost/.test(lr.first) ? 1 : 0, "the first change too, once, only if it was taken on");
  assert.ok(savedAt >= 0 && sentAt.every((i) => i > savedAt), "sent after state.json was written, not before");
  // ... and one removed by hand before it could be moved: nothing is left to
  // keep, so the state is kept beside state.json again
  const gone = await ownerWith(
    { state: img("main", 10, 5000), prepare: (d) => fs.mkdirSync(path.join(d, "state.json.pending")), env: { AGENT_REVIEW_BRIDGE_TEST_RM_PENDING_FAIL: "1000" } },
    300,
    `const fs = await import("node:fs"); fs.rmSync(process.env.AGENT_REVIEW_BRIDGE_DIR + "/state.json.pending", { recursive: true });
     delete process.env.AGENT_REVIEW_BRIDGE_TEST_RM_PENDING_FAIL; process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always";
     console.log(JSON.stringify(await b.call("link_create", { primary: ${JSON.stringify(X)}, request: "Kept after all." })));`,
  );
  assert.ok(gone.pending?.links?.[JSON.parse(gone.out.trim().split("\n").pop()).id], "kept beside state.json");
  // a file that can't be read for now when an owner takes over (in use, or
  // no access) may hold the latest state: nothing is taken on, sent or
  // watched from an older one until it can be read; then the newer image
  // counts, and what waited (the outbox) goes
  const newerImg = { ...img("pending", 20, 5000), notes: [...(base.notes ?? []), { id: "n-busy", to: { app: "claude", id: "claude-busy" }, text: "Only in the newer image.", at: Date.now() }] };
  const busy = await ownerWith(
    { state: img("main", 10, 5000), pending: newerImg, outbox: { "1-busy.json": JSON.stringify({ op: "notes_ack", args: { ids: ["n-busy"] } }) }, env: { AGENT_REVIEW_BRIDGE_TEST_READ_FAIL: "state.json.pending" } },
    300,
    `const fs = await import("node:fs"); const d = process.env.AGENT_REVIEW_BRIDGE_DIR; const wait = (ms) => new Promise((r) => setTimeout(r, ms));
     const during = { status: (await b.call("status")).stateUnread ?? null, files: fs.readdirSync(d), marker: JSON.parse(fs.readFileSync(d + "/state.json", "utf8")).marker };
     try { await b.call("link_create", { primary: ${JSON.stringify(X)}, request: "While it can't be read." }); during.change = "taken"; } catch (e) { during.change = e.message; }
     try { during.read = (await b.call("read_chat_allowed", { endpoint: { app: "openai", id: "gpt-reviewer-only-in-newer" } })).allowed; } catch (e) { during.read = e.message; }
     await wait(1500);
     during.outbox = fs.readdirSync(d + "/outbox");
     delete process.env.AGENT_REVIEW_BRIDGE_TEST_READ_FAIL;
     await wait(2500);
     const after = { status: (await b.call("status")).stateUnread ?? null, change: (await b.call("link_create", { primary: ${JSON.stringify(X)}, request: "Once it's read." })).id };
     console.log(JSON.stringify({ during, after }));`,
  );
  const br = JSON.parse(busy.out.trim().split("\n").pop());
  assert.equal(br.during.status?.file, "state.json.pending", "bridge_status says which can't be read");
  assert.match(br.during.change, /can't read its saved state/, "nothing taken on from the older state");
  assert.match(String(br.during.read), /can't read its saved state/, "nor whether a chat may be read decided from it");
  assert.equal(br.during.marker, "main", "state.json not written from the older state");
  assert.ok(br.during.files.includes("state.json.pending") && !br.during.files.some((f) => /unread/.test(f)), "the image in use isn't moved aside");
  assert.deepEqual(br.during.outbox, ["1-busy.json"], "the outbox waits");
  assert.equal(br.after.status, null, "read once it can be");
  assert.equal(busy.state.marker, "pending", "the newer image counts, written to state.json");
  assert.ok(busy.state.notes.find((n) => n.id === "n-busy")?.deliveredAt, "then the outbox goes, on the newer state");
  assert.equal(busy.pending, null, "the image beside state.json gone");
  assert.ok(busy.state.links[br.after.change], "changes taken on again");
  assert.ok(busy.events.some((e) => e.op === "state-unread") && busy.events.some((e) => e.op === "state-read"), "said");
  // ... state.json itself: nothing from an empty state either
  const mainBusy = await ownerWith(
    { state: img("main", 10, 5000), env: { AGENT_REVIEW_BRIDGE_TEST_READ_FAIL: "state.json" } },
    300,
    `let change; try { await b.call("link_create", { primary: ${JSON.stringify(X)}, request: "While state.json can't be read." }); change = "taken"; } catch (e) { change = e.message; }
     delete process.env.AGENT_REVIEW_BRIDGE_TEST_READ_FAIL;
     await new Promise((r) => setTimeout(r, 2500));
     console.log(JSON.stringify({ change, after: (await b.call("link_create", { primary: ${JSON.stringify(X)}, request: "Once it's read." })).id }));`,
  );
  const mb = JSON.parse(mainBusy.out.trim().split("\n").pop());
  assert.match(mb.change, /can't read its saved state/);
  assert.equal(mainBusy.state.marker, "main", "state.json kept: nothing written from an empty state");
  assert.ok(mainBusy.state.links[mb.after] && Object.keys(base.links).filter((id) => base.links[id].active).every((id) => mainBusy.state.links[id]), "its links all there, and the change made once it's read");
  // ... and one a newer version wrote, found once it can be read: not taken
  // over and nothing of it touched (the files and the outbox as they were,
  // nothing sent), and said as when a process starts on it
  for (const files of [
    { state: img("main", 10, 5000), pending: { ...img("pending", 20, 5000), protocol: base.protocol + 1 } },
    { state: { ...img("main", 10, 5000), protocol: base.protocol + 1 } },
  ]) {
    const name = files.pending ? "state.json.pending" : "state.json";
    const o = await ownerWith(
      { ...files, outbox: { "1-newer.json": JSON.stringify({ op: "notes_ack", args: { ids: [] } }) }, env: { AGENT_REVIEW_BRIDGE_TEST_READ_FAIL: name } },
      300,
      `delete process.env.AGENT_REVIEW_BRIDGE_TEST_READ_FAIL;
       await new Promise((r) => setTimeout(r, 2500));
       let after; try { await b.call("status"); after = "answered"; } catch (e) { after = e.message; }
       console.log(JSON.stringify({ after }));`,
    );
    const after = JSON.parse(o.out.trim().split("\n").pop()).after;
    assert.match(after, new RegExp(`newer version of agent-review-bridge \\(protocol ${base.protocol + 1}\\)`), `${name}: said`);
    assert.deepEqual(o.state, files.state, `${name}: state.json as it was`);
    assert.deepEqual(o.pending, files.pending ?? null, `${name}: the image beside it as it was`);
    assert.deepEqual(o.outbox, ["1-newer.json"], `${name}: the outbox as it was`);
    assert.ok(o.events.some((e) => e.op === "state-newer") && o.events.some((e) => e.op === "broker-step-down"), `${name}: not taken over`);
    assert.ok(!o.events.some((e) => ["fake-codex-deliver", "saved-again", "save-failed", "pending-unreadable", "outbox-error"].includes(e.op)), `${name}: nothing sent or written`);
  }
  // a second process that starts while this owner holds the port reads,
  // loses the port and is served: it touches neither file
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always";
  await call("auto_set", { endpoint: X, on: false });
  const mainBefore = fs.readFileSync(path.join(dir, "state.json"), "utf8");
  const seqBefore = pendingNow().saveSeq;
  await new Promise((resolve, reject) =>
    execFile(process.execPath, ["--input-type=module", "-e", `const b = await import(${JSON.stringify(brokerUrl)}); await b.call("ping"); process.exit(0);`], { env: process.env, timeout: 20_000 }, (e) => (e ? reject(e) : resolve())),
  );
  assert.equal(fs.readFileSync(path.join(dir, "state.json"), "utf8"), mainBefore, "state.json untouched");
  assert.ok(pendingNow()?.saveSeq >= seqBefore, "the newer image beside it still there");
  await recover();

  // the change saved, its delivery's own save refused: nothing sent, the
  // delivery record as it was; sent once state.json is written
  const D = { app: "openai", id: "gpt-save-dispatch" };
  const sendsD = () => delivered2().filter((e) => e.threadId === D.id).length;
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "after:1:always";
  const dl = await call("link_create", { primary: X, advisor: D, request: "Deliver after the save." });
  await sleep(800);
  assert.equal(sendsD(), 0, "nothing sent while its delivery's save is refused");
  await recover();
  await until(() => sendsD() === 1, 8000);
  await sleep(500);
  assert.equal(sendsD(), 1, "sent once");
  assert.equal(state().messages.find((m) => m.linkId === dl.id).dispatch.attempt, 1, "its first delivery record was put back: this is still its first attempt");
  await call("link_close", { linkId: dl.id });

  // the hooks act on nothing they'd read from a state.json that may be
  // behind: a request taken back meanwhile doesn't wake its Claude reviewer,
  // and the key-moments Stop check stays quiet; once state.json is written,
  // what is still to deliver wakes it once, and the check is back
  const RV = { app: "claude", id: "claude-save-listener" };
  const A = await call("link_create", { primary: P, advisor: RV, request: "Taken back." });
  await call("link_create", { primary: P, advisor: RV, request: "Still wanted." });
  const K = { app: "claude", id: "claude-save-check" };
  const kdir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-savecheck-"));
  fs.writeFileSync(path.join(kdir, "a.txt"), "changed");
  await call("auto_set", { endpoint: K, on: true, reviewer: G, paths: [{ path: kdir, fp: "approved-before", head: null }] });
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always";
  await call("link_close", { linkId: A.id });
  assert.ok(fs.existsSync(pendingFile));
  process.env.AGENT_REVIEW_BRIDGE_TEST_BEAT_MS = "200";
  const poll = await runHook("claude", "listen", { session_id: RV.id }, { killAfter: 2500 });
  delete process.env.AGENT_REVIEW_BRIDGE_TEST_BEAT_MS;
  assert.notEqual(poll.code, 2, "no wake from a state.json that may be behind");
  const beat = JSON.parse(fs.readFileSync(path.join(dir, "listeners", `claude-${RV.id}.json`), "utf8"));
  assert.ok(beat.beat - beat.startedAt >= 1000, `still said it was alive while it waited (${beat.beat - beat.startedAt} ms)`);
  const quiet = await runHook("claude", "stop", { session_id: K.id, cwd: kdir });
  assert.doesNotMatch(quiet.out, /"decision":"block"/, "no Stop check either");
  // state.json written again, the image beside it not removable at first,
  // and nothing else changes: it goes on a later tick, and the listener,
  // which waited all along, then wakes once with what is still to deliver
  const listening = runHook("claude", "listen", { session_id: RV.id }, { killAfter: 15000 });
  await sleep(1200);
  process.env.AGENT_REVIEW_BRIDGE_TEST_RM_PENDING_FAIL = "1";
  await recover();
  const woke = await listening;
  delete process.env.AGENT_REVIEW_BRIDGE_TEST_RM_PENDING_FAIL;
  assert.equal(woke.code, 2);
  assert.match(woke.err, /Still wanted\./);
  assert.doesNotMatch(woke.err, /Taken back\./, "the request taken back isn't woken");
  assert.match((await runHook("claude", "stop", { session_id: K.id, cwd: kdir })).out, /"decision":"block"/, "the Stop check is back");
  await call("auto_set", { endpoint: K, on: false });
  fs.rmSync(kdir, { recursive: true, force: true });

  // a key-moments chat while state.json may be behind (another chat's change
  // put the image beside it): auto mode's words are held, never the
  // every-turn ones; the user's rules still go; back once it's written
  const KM = { app: "claude", id: "claude-save-key-moments" };
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-cfg-"));
  fs.writeFileSync(path.join(cfg, "rules.md"), "Never commit without asking me.\n");
  const cfgBefore = process.env.AGENT_REVIEW_BRIDGE_CONFIG_DIR;
  process.env.AGENT_REVIEW_BRIDGE_CONFIG_DIR = cfg;
  await call("auto_set", { endpoint: KM, on: true, reviewer: G, paths: [{ path: work2, fp: null, head: null }] });
  const promptOf = async () => (await runHook("claude", "prompt", { session_id: KM.id, cwd: work2, prompt: "Next step.", prompt_id: `km-${Date.now()}` })).out;
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always";
  await call("auto_set", { endpoint: X, on: false });
  assert.ok(fs.existsSync(pendingFile));
  const held = await promptOf();
  assert.doesNotMatch(held, /reviewing every turn/, "never the every-turn words");
  assert.doesNotMatch(held, /Auto mode is on: get the reviewer's approval/, "auto mode's words held");
  assert.match(held, /Never commit without asking me\./, "the user's rules still go");
  const startOf = async () => (await runHook("claude", "start", { session_id: KM.id, source: "resume" })).out;
  assert.doesNotMatch(await startOf(), /Auto mode is on/, "nor at a session's start");
  // a chat whose auto mode only the image beside state.json has: its
  // listener doesn't take the older state.json's "not linked" for good
  const NW = { app: "claude", id: "claude-save-new-chat" };
  const NR = { app: "openai", id: "gpt-save-new-reviewer" };
  await call("auto_set", { endpoint: NW, on: true, reviewer: NR, paths: [{ path: work2, fp: null, head: null }] });
  assert.ok(!state().auto?.[`claude:${NW.id}`]?.on, "only beside state.json");
  const newListener = runHook("claude", "listen", { session_id: NW.id }, { killAfter: 15000 });
  await sleep(1200);
  await recover();
  assert.match(await promptOf(), /Auto mode is on: get the reviewer's approval/, "back once state.json is written");
  assert.match(await startOf(), /Auto mode is on/, "at a session's start too");
  await call("send", { endpoint: NR, text: "Hello, new chat.", channel: true, to: NW });
  const wokeNew = await newListener;
  assert.equal(wokeNew.code, 2, "it listened all along: woken once state.json is written, without a new turn");
  assert.match(wokeNew.err, /Hello, new chat\./);
  await call("auto_set", { endpoint: NW, on: false });
  await call("auto_set", { endpoint: KM, on: false });
  if (cfgBefore === undefined) delete process.env.AGENT_REVIEW_BRIDGE_CONFIG_DIR;
  else process.env.AGENT_REVIEW_BRIDGE_CONFIG_DIR = cfgBefore;
  fs.rmSync(cfg, { recursive: true, force: true });

  // every turn turned on (from nothing, or from key moments) while only the
  // image beside state.json has it: the hooks write the turn down all the
  // same, and it's reviewed once state.json is written; turned off that way,
  // the broker leaves the turn alone
  const reviewsOf = (text) => delivered2().filter((e) => e.threadId === G.id && e.text.includes(text)).length;
  const turn = async (who, text) => {
    await runHook("claude", "prompt", { session_id: who.id, cwd: work2, prompt: `Ask ${text}`, prompt_id: text });
    await runHook("claude", "stop", { session_id: who.id, cwd: work2, prompt_id: text, last_assistant_message: text });
    await until(() => outbox().length === 0, 8000);
  };
  const E1 = { app: "claude", id: "claude-save-every-new" };
  const E2 = { app: "claude", id: "claude-save-every-switch" };
  const E3 = { app: "claude", id: "claude-save-every-off" };
  await call("auto_set", { endpoint: E2, on: true, reviewer: G, paths: [{ path: work2, fp: null, head: null }] });
  await everyOn(E3, G);
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always";
  await everyOn(E1, G);
  await call("auto_set", { endpoint: E2, on: true, everyTurn: true });
  await call("auto_set", { endpoint: E3, on: false });
  assert.ok(!state().auto?.[`claude:${E1.id}`]?.on && !state().auto[`claude:${E2.id}`].everyTurn && state().auto[`claude:${E3.id}`].on, "state.json behind on all three");
  await turn(E1, "Turned on behind.");
  await turn(E2, "Switched behind.");
  await turn(E3, "Turned off behind.");
  await recover();
  await until(() => reviewsOf("Turned on behind.") === 1 && reviewsOf("Switched behind.") === 1, 15000);
  await sleep(1500);
  assert.deepEqual([reviewsOf("Turned on behind."), reviewsOf("Switched behind."), reviewsOf("Turned off behind.")], [1, 1, 0], "each reviewed once; the one turned off not at all");
  for (const e of [E1, E2]) await call("auto_set", { endpoint: e, on: false });

  // neither writable, and the first thing asked is a receive: it's undone and
  // refused, so what it took stays unread, here and in state.json (neither
  // lost nor handed over twice): a listener started meanwhile hands it over
  // once, and a receive afterwards doesn't again
  const Q = { app: "claude", id: "claude-save-receive" };
  const lq = await call("link_create", { primary: P, advisor: Q, request: "Read me once." });
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always";
  process.env.AGENT_REVIEW_BRIDGE_TEST_PENDING_FAIL = "always";
  await assert.rejects(call("receive", { side: "claude", endpoint: Q }), /nothing was done/, "refused: nothing it took is handed over");
  assert.ok(!fs.existsSync(pendingFile) && !reqOf(lq.id).readAt, "unread in state.json, with nothing beside it");
  const heard = await runHook("claude", "listen", { session_id: Q.id }, { killAfter: 8000 });
  assert.equal(heard.code, 2, "a listener started meanwhile wakes it");
  assert.match(heard.err, /Read me once\./);
  await recover();
  await until(() => reqOf(lq.id)?.readAt, 8000);
  assert.ok(!(await call("receive", { side: "claude", endpoint: Q })).messages.some((x) => x.linkId === lq.id), "not handed over a second time");
  await call("link_close", { linkId: lq.id });
  // ... and without a listener: undone here too, so a receive once it can be
  // kept hands it over (never marked read without being handed over)
  const Q2 = { app: "claude", id: "claude-save-receive-later" };
  const lq2 = await call("link_create", { primary: P, advisor: Q2, request: "Read me later." });
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always";
  process.env.AGENT_REVIEW_BRIDGE_TEST_PENDING_FAIL = "always";
  const seq2 = state().saveSeq;
  await assert.rejects(call("receive", { side: "claude", endpoint: Q2 }), /nothing was done/);
  await recover();
  await until(() => state().saveSeq > seq2, 8000);
  assert.ok(!reqOf(lq2.id).readAt, "still unread once state.json is written");
  assert.ok((await call("receive", { side: "claude", endpoint: Q2 })).messages.some((x) => x.linkId === lq2.id && /Read me later\./.test(x.text)), "handed over now");
  await call("link_close", { linkId: lq2.id });

  // neither writable: the change an app asked for whose own save failed is
  // said may be lost; the next ones aren't taken on at all; the outbox waits
  // (501 files too: none applied twice); then each once
  const Z = { app: "claude", id: "claude-save-z" };
  const Y = { app: "claude", id: "claude-save-many" };
  const l = await call("link_create", { primary: P, advisor: Y, request: "Woken many times." });
  const m = reqOf(l.id);
  const revZ = (await call("status", { endpoint: Z })).autoRev;
  process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always";
  process.env.AGENT_REVIEW_BRIDGE_TEST_PENDING_FAIL = "always";
  await assert.rejects(call("auto_set", { endpoint: Z, on: false }), /couldn't save it .* may be lost if the bridge stops/);
  await assert.rejects(call("auto_set", { endpoint: Z, on: false }), /nothing was done/);
  await assert.rejects(call("receive", { side: "claude", endpoint: Y }), /nothing was done/);
  assert.equal((await call("status", { endpoint: Z })).autoRev, revZ + 1, "the first applied once, the refused ones not at all");
  for (let i = 0; i < 501; i++) fs.writeFileSync(path.join(dir, "outbox", `zz-${String(i).padStart(4, "0")}.json`), JSON.stringify({ op: "wake_ack", args: { ids: [m.id], at: Date.now() } }));
  await sleep(1000);
  assert.equal(outbox().length, 501, "none removed while nothing can be kept");
  await recover();
  assert.equal(state().messages.find((x) => x.id === m.id).wakes, 501, "each applied once");
  assert.equal(state().autoRev[`claude:${Z.id}`], revZ + 1, "kept once");
  delete process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_RETRY_MS;
  await call("link_close", { linkId: l.id });
  await call("auto_set", { endpoint: W, on: false });
  console.log("41 a state.json that can't be replaced: kept beside it (taken by a new owner, join codes and all; the later saveSeq wins; a losing process touches nothing), nothing sent and no hook acting on it until state.json is written; neither writable: nothing taken on (a receive undone), the outbox waits, then each once; a file that can't be read when an owner takes over is waited for (a newer version's, found then, not taken over), a damaged one moved aside");
}

done("41-41");
