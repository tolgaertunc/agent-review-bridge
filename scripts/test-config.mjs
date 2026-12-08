// The user's config.json against a throwaway config dir: no file means the
// defaults; a file that can't be used is never taken for "no settings".

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-config-"));
process.env.AGENT_REVIEW_BRIDGE_CONFIG_DIR = dir;
const { readConfig, writeConfig, configFile, wakeHere } = await import("../src/config.mjs");
const put = (text) => fs.writeFileSync(configFile(), text);

try {
  // 1 no file: the defaults, and nothing to report
  let c = readConfig();
  assert.equal(c.openClosedApps, "ask");
  assert.equal(c.error, undefined);
  console.log("1 no config.json: the defaults, no error");

  // 1b codexWake as it acts here: "auto" without ChatGPT Desktop installed
  // acts as "never"; the others stay what they are
  for (const [installed, want] of [["1", ["auto", "never", null]], ["0", ["never", "never", null]]]) {
    process.env.AGENT_REVIEW_BRIDGE_FAKE_DESKTOP = installed;
    assert.deepEqual(["auto", "never", null].map((w) => wakeHere(w)), want, `Desktop installed: ${installed}`);
  }
  delete process.env.AGENT_REVIEW_BRIDGE_FAKE_DESKTOP;
  console.log("1b without ChatGPT Desktop, auto acts as never");

  // 2 broken with no settings read before: the defaults, and the problem is
  // said; codexWake stays the default only in a process that read "no file"
  put("{ not json");
  c = readConfig();
  assert.equal(c.openClosedApps, "ask");
  assert.match(c.error, /isn't valid JSON.*; the defaults are used until it's fixed$/);
  assert.equal(c.codexWake, "auto", "no file was read before: its default stays");
  c = (await import("../src/config.mjs?start")).readConfig();
  assert.match(c.error, /the defaults are used, and messages for ChatGPT chats wait until it's fixed$/);
  assert.equal(c.codexWake, null, "a process that never read the file doesn't guess whether to wake ChatGPT Desktop");
  put("[1, 2]");
  assert.match(readConfig().error, /isn't a JSON object/);
  console.log("2 broken from the start: the defaults, with the error");

  // 2b codexWake: "auto" when unset; an invalid value is reported and keeps
  // the value last read (never the defaults'), and so does a broken file
  for (const [v, want] of [[undefined, "auto"], ["auto", "auto"], ["never", "never"], ["sometimes", "never"], [false, "never"]]) {
    put(JSON.stringify(v === undefined ? {} : { codexWake: v }));
    c = readConfig();
    assert.equal(c.codexWake, want, String(v));
    assert.equal(!!c.error, !["auto", "never", undefined].includes(v), `${v}: reported only when invalid`);
  }
  assert.match(c.error, /codexWake stays "never", as last read until it's fixed/);
  put("{ broken");
  assert.equal(readConfig().codexWake, "never", "never → invalid → broken: still never");
  // with no valid value read in this process: unknown (null), and said
  const fresh = await import("../src/config.mjs?fresh");
  put(JSON.stringify({ codexWake: "sometimes" }));
  c = fresh.readConfig();
  assert.equal(c.codexWake, null);
  assert.match(c.error, /messages for ChatGPT chats wait until it's fixed/);
  console.log("2b codexWake: auto when unset, the last valid value kept through invalid values and a broken file, else unknown");
  // 2c a file as PowerShell saves it (with a byte order mark) is read; an
  // "error" key in a good file is no error reading it
  put('\uFEFF{ "openClosedApps": "always", "error": "mine" }');
  c = readConfig();
  assert.equal(c.openClosedApps, "always");
  assert.equal(c.error, undefined);
  console.log("2c a byte order mark is fine; a user's own \"error\" key isn't taken for a read error");

  // 3 broken after a good read: the settings last read stay, not the defaults
  put(JSON.stringify({ openClosedApps: "always" }));
  assert.equal(readConfig().openClosedApps, "always");
  put('{ "openClosedApps": "always", ');
  c = readConfig();
  assert.equal(c.openClosedApps, "always", "a typo doesn't switch the user's choice back to the default");
  assert.match(c.error, /the settings last read from it are kept/);
  console.log("3 broken after a good read: the last settings stay, with the error");

  // 4 nothing is written over a file that can't be read; a good one keeps the
  // user's other keys
  assert.throws(() => writeConfig({ openClosedApps: "ask" }), /nothing was changed/);
  assert.equal(fs.readFileSync(configFile(), "utf8"), '{ "openClosedApps": "always", ', "the user's file is left as it was");
  put(JSON.stringify({ mine: 1 }));
  writeConfig({ openClosedApps: "always" });
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile(), "utf8")), { mine: 1, openClosedApps: "always" });
  console.log("4 writing: refused over a broken file, keeps other keys otherwise");

  // 5 a broker started with codexWake unknown sends nothing to a ChatGPT chat
  // (not even without the wake); fixed, what waited goes with the setting read
  const data = path.join(dir, "broker");
  // (a Gemini reviewer is fake-agy, and one "changes requested" is the
  // every-turn loop's limit)
  const env = { ...process.env, AGENT_REVIEW_BRIDGE_DIR: data, AGENT_REVIEW_BRIDGE_CONFIG_DIR: path.join(data, "config"), AGENT_REVIEW_BRIDGE_PORT: "7487", AGENT_REVIEW_BRIDGE_FAKE_CODEX: "1", AGENT_REVIEW_BRIDGE_FAKE_DESKTOP: "1", AGENT_REVIEW_BRIDGE_AGY_BIN: path.resolve(import.meta.dirname, "fake-agy.mjs"), AGENT_REVIEW_BRIDGE_MAX_ROUNDS: "1" };
  fs.mkdirSync(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(path.join(data, "fake-agy.json"), JSON.stringify({ mode: "changes" }));
  const cfg = path.join(env.AGENT_REVIEW_BRIDGE_CONFIG_DIR, "config.json");
  fs.writeFileSync(cfg, "{ broken");
  const brokerUrl = new URL("../src/broker.mjs", import.meta.url).href;
  const stateFile = JSON.stringify(path.join(data, "state.json"));
  const owner = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const fs = await import("node:fs"); const b = await import(${JSON.stringify(brokerUrl)}); ` +
        `const st = () => JSON.parse(fs.readFileSync(${stateFile}, "utf8")); ` +
        `const req = async (id) => { for (;;) { const m = st().messages.find((m) => m.kind === "review-request" && m.toEndpoint.id === id); if (m) return m.id; await new Promise((r) => setTimeout(r, 50)); } }; ` +
        `const blocking = [{ title: "Fix it." }]; ` +
        `await b.call("link_create", { primary: { app: "claude", id: "c" }, advisor: { app: "openai", id: "g" }, request: "Held." }); ` +
        // (and a turn of a chat whose every turn a Codex chat reviews)
        `await b.call("auto_set", { endpoint: { app: "claude", id: "t" }, on: true, everyTurn: true, reviewer: { app: "openai", id: "g2" } }); ` +
        `await b.call("turn_end", { endpoint: { app: "claude", id: "t" }, turnId: "t1", lastMessage: "Done." }); ` +
        // changes requested of a Codex chat by a Claude reviewer, by a Gemini
        // one, and the stop at the every-turn loop's limit
        `await b.call("link_create", { primary: { app: "openai", id: "x1" }, advisor: { app: "claude", id: "rc1" }, request: "Review." }); ` +
        `await b.call("advise", { endpoint: { app: "claude", id: "rc1" }, requestId: await req("rc1"), decision: "changes_requested", blocking }); ` +
        `await b.call("link_create", { primary: { app: "openai", id: "x2" }, advisor: { app: "gemini", id: "gm", model: "gemini-4-hydrogen-medium" }, request: "Review." }); ` +
        `await b.call("auto_set", { endpoint: { app: "openai", id: "x3" }, on: true, everyTurn: true, reviewer: { app: "claude", id: "rc3" } }); ` +
        `await b.call("turn_end", { endpoint: { app: "openai", id: "x3" }, turnId: "u1", lastMessage: "Done." }); ` +
        `await b.call("advise", { endpoint: { app: "claude", id: "rc3" }, requestId: await req("rc3"), decision: "changes_requested", blocking }); ` +
        // the Codex chats' hooks hand their notes over (each dispatch after
        // that must not say it again)
        `console.log("sent"); setInterval(() => b.call("status").then(() => b.call("notes_ack", { ids: st().notes.filter((n) => !n.deliveredAt && n.key.startsWith("held:")).map((n) => n.id) })).catch(() => {}), 100);`,
    ],
    { env },
  );
  try {
    await new Promise((r, j) => (owner.stdout.once("data", r), owner.once("exit", () => j(new Error("the broker exited")))));
    const delivered = () => {
      try {
        return fs.readFileSync(path.join(data, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.op === "fake-codex-deliver");
      } catch {
        return [];
      }
    };
    const st = () => JSON.parse(fs.readFileSync(path.join(data, "state.json"), "utf8"));
    const turnReview = () => Object.values(st().links).find((l) => l.everyTurn && l.primary?.id === "t");
    await sleep(1500);
    assert.equal(delivered().length, 0, "nothing handed to the Codex queue while codexWake is unknown");
    // the turn's review isn't started (it would only wait unseen); the chat is told why
    assert.equal(turnReview(), undefined, "no review of the turn started");
    const said = st().notes.filter((n) => n.to?.id === "t" && /wake ChatGPT Desktop isn't known/.test(n.text));
    assert.equal(said.length, 1, "the chat is told once that config.json holds its reviews");
    // each Codex chat a held message is for is told once, and not again once
    // its note was handed over
    const heldNotes = (id) => st().notes.filter((n) => n.to?.id === id && /^A message from the bridge for this chat was held while whether to wake ChatGPT Desktop isn't known \(/.test(n.text));
    const chats = ["g", "x1", "x2", "x3"];
    for (let i = 0; i < 100 && !chats.every((id) => heldNotes(id).some((n) => n.deliveredAt)); i++) await sleep(100);
    await sleep(1000);
    for (const id of chats) {
      assert.equal(heldNotes(id).length, 1, `${id}: told once`);
      assert.ok(heldNotes(id)[0].deliveredAt, `${id}: and handed over`);
    }
    assert.ok(st().messages.some((m) => m.toEndpoint?.id === "x3" && m.kind === "stop"), "the loop's stop is what's held for x3");
    fs.writeFileSync(cfg, JSON.stringify({ codexWake: "never" }));
    for (let i = 0; i < 50 && delivered().length < 5; i++) await sleep(100);
    assert.equal(delivered().length, 5, "sent once the setting is known: the held messages, then the turn's review");
    assert.ok(delivered().every((d) => d.wake === false), "with the setting then read");
    assert.ok(turnReview(), "the turn's review started");
  } finally {
    owner.kill();
  }
  console.log("5 a broker with codexWake unknown holds Codex deliveries (telling each chat once) and starts no turn review (saying why), and sends them once it's known");

  // 6 what was posted where waking ChatGPT Desktop wasn't asked about (noWake)
  // isn't woken later, whatever config.json says by then: auto mode's review
  // of a turn, decided with "never" and sent after a change to "auto" while
  // it waited; a server's op (noWake), not the next op; and a send sent again
  // by the owner that took over. (Desktop installed and closed, closed apps asked about.)
  {
    const data6 = path.join(dir, "broker6");
    const cfgDir = path.join(data6, "config");
    fs.mkdirSync(cfgDir, { recursive: true });
    const cfg6 = path.join(cfgDir, "config.json");
    const fakeCodex = (f) => fs.writeFileSync(path.join(data6, "fake-codex.json"), JSON.stringify(f));
    const env6 = { ...process.env, AGENT_REVIEW_BRIDGE_DIR: data6, AGENT_REVIEW_BRIDGE_CONFIG_DIR: cfgDir, AGENT_REVIEW_BRIDGE_PORT: "7488", AGENT_REVIEW_BRIDGE_FAKE_CODEX: "1", AGENT_REVIEW_BRIDGE_FAKE_DESKTOP: "1", AGENT_REVIEW_BRIDGE_FAKE_CHATGPT_RUNNING: "0" };
    const brokerUrl6 = JSON.stringify(new URL("../src/broker.mjs", import.meta.url).href);
    // a process that calls the broker (the owner, if none is running) and stays
    const proc = (body, more = {}) => {
      const p = spawn(process.execPath, ["--input-type=module", "-e", `const b = await import(${brokerUrl6}); ${body}; console.log("ready"); setInterval(() => b.call("status").catch(() => {}), 100);`], { env: { ...env6, ...more } });
      return { p, ready: new Promise((r, j) => (p.stdout.once("data", r), p.once("exit", () => j(new Error("a broker process exited"))))) };
    };
    const delivered6 = (id) => {
      try {
        return fs.readFileSync(path.join(data6, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.op === "fake-codex-deliver" && e.threadId === id);
      } catch {
        return [];
      }
    };
    const st6 = () => JSON.parse(fs.readFileSync(path.join(data6, "state.json"), "utf8"));
    const toThread = (id) => st6().messages.find((m) => m.toEndpoint?.id === id);
    const until6 = async (fn, what) => {
      for (let i = 0; i < 300; i++) {
        const v = fn();
        if (v) return v;
        await sleep(100);
      }
      throw new Error(`timed out waiting for ${what}`);
    };
    const C = (id) => JSON.stringify({ app: "claude", id });
    const G = (id) => JSON.stringify({ app: "openai", id });
    fs.writeFileSync(cfg6, JSON.stringify({ codexWake: "never" }));
    // ChatGPT's limits take a while to read (up to their 8 s deadline): the
    // turn's review waits there, its choice made with "never"
    fakeCodex({ hang: true });
    const first = proc(`await b.call("auto_set", { endpoint: ${C("w")}, on: true, everyTurn: true, reviewer: ${G("gw")} }); await b.call("turn_end", { endpoint: ${C("w")}, turnId: "w1", lastMessage: "Done." })`);
    let second;
    try {
      await first.ready;
      await sleep(2000);
      // changed meanwhile; "always" so that nothing waits for Desktop from now on
      fs.writeFileSync(cfg6, JSON.stringify({ codexWake: "auto", openClosedApps: "always" }));
      fakeCodex({});
      const gw = await until6(() => delivered6("gw")[0], "the turn's review");
      assert.equal(gw.wake, false, "the turn's review decided with \"never\" doesn't wake Desktop after a change to \"auto\"");
      assert.equal(toThread("gw").noWake, true);
      // with "auto" read when it's decided, a turn's review wakes it
      await proc(`await b.call("auto_set", { endpoint: ${C("w2")}, on: true, everyTurn: true, reviewer: ${G("gw2")} }); await b.call("turn_end", { endpoint: ${C("w2")}, turnId: "v1", lastMessage: "Done." }); process.exit(0)`).ready.catch(() => {});
      assert.equal((await until6(() => delivered6("gw2")[0], "the second turn's review")).wake, true, "auto mode's review with \"auto\" wakes Desktop");
      // a server's op with noWake: its message isn't woken; the next op's is
      await proc(`await b.call("link_create", { primary: ${C("n")}, advisor: ${G("gn")}, request: "Not woken.", noWake: true }); await b.call("link_create", { primary: ${C("n2")}, advisor: ${G("gn2")}, request: "Woken." }); process.exit(0)`).ready.catch(() => {});
      assert.equal((await until6(() => delivered6("gn")[0], "the noWake review")).wake, false, "noWake: not woken");
      assert.equal((await until6(() => delivered6("gn2")[0], "the next review")).wake, true, "the next op's message is woken: noWake doesn't stay");
      // a noWake send its owner died in the middle of: the owner that takes
      // over sends it again, with the same id, still not woken
      fakeCodex({ deliverDelay: 5000 });
      await proc(`await b.call("link_create", { primary: ${C("r")}, advisor: ${G("gr")}, request: "Sent again.", noWake: true }); process.exit(0)`).ready.catch(() => {});
      const sending = await until6(() => toThread("gr")?.dispatch?.state === "sending" && toThread("gr").dispatch, "the send to begin");
      first.p.kill();
      await sleep(300);
      fakeCodex({});
      second = proc(`await b.call("status")`, { AGENT_REVIEW_BRIDGE_TEST_WATCH_SCALE: "0.02" });
      await second.ready;
      const again = await until6(() => delivered6("gr")[0], "the send again");
      assert.equal(again.clientId, sending.clientId, "sent again with the same id");
      assert.equal(again.wake, false, "and still not woken");
    } finally {
      first.p.kill();
      second?.p.kill();
    }
    console.log("6 noWake: auto mode's review decided with \"never\" isn't woken after a change to \"auto\"; a server's noWake op isn't (the next op is); a send taken over keeps it");
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
