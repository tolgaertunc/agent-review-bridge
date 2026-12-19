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
const { readConfig, writeConfig, configFile, wakeHere, codexPermissions } = await import("../src/config.mjs");
const put = (text) => fs.writeFileSync(configFile(), text);

try {
  // 1 no file: the defaults, and nothing to report
  let c = readConfig();
  assert.equal(c.openClosedApps, "ask");
  assert.equal(c.claudeDesktopAutomation, "off");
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

  // 2d the ChatGPT chats the bridge makes: read-only and the user approving by
  // default and for anything else; each value as ChatGPT's app-server takes it,
  // with the approval policy always given
  for (const [file, sandbox, approvals] of [
    [{}, "read-only", "user"],
    [{ codexSandbox: "workspace-write", codexApprovals: "auto" }, "workspace-write", "auto"],
    [{ codexSandbox: "danger-full-access", codexApprovals: "user" }, "danger-full-access", "user"],
    [{ codexSandbox: "write", codexApprovals: true }, "read-only", "user"],
  ]) {
    put(JSON.stringify(file));
    c = readConfig();
    assert.deepEqual([c.codexSandbox, c.codexApprovals], [sandbox, approvals], JSON.stringify(file));
  }
  const reviewer = { user: "user", auto: "auto_review" };
  for (const sandbox of ["read-only", "workspace-write", "danger-full-access"])
    for (const approvals of ["user", "auto"])
      assert.deepEqual(codexPermissions({ codexSandbox: sandbox, codexApprovals: approvals }), { sandbox, approvalPolicy: "on-request", approvalsReviewer: reviewer[approvals] });
  console.log("2d codexSandbox and codexApprovals: read-only and the user unless set to a known value; each as the app-server takes it");

  // 2e values the settings don't take are named, next to the default used
  // instead (codexWake's is in the error); valid ones, and a file's own
  // "invalid" or "errorKind" key, aren't
  put(JSON.stringify({ openClosedApps: "sometimes", geminiWebSearch: false, codexWake: "auto", codexSandbox: null, readChatsInReviewers: true, autoReviews: "every-turn", claudeDesktopAutomation: "yes", another: 1 }));
  c = readConfig();
  assert.deepEqual(c.invalid, { openClosedApps: "sometimes", codexSandbox: null, readChatsInReviewers: true, claudeDesktopAutomation: "yes" });
  assert.deepEqual([c.openClosedApps, c.geminiWebSearch, c.codexSandbox, c.readChatsInReviewers, c.autoReviews, c.claudeDesktopAutomation, c.another], ["ask", "off", "read-only", undefined, "every-turn", "off", 1]);
  put(JSON.stringify({ claudeDesktopAutomation: "on" }));
  assert.equal(readConfig().claudeDesktopAutomation, "on");
  assert.equal(readConfig().invalid, undefined);
  put(JSON.stringify({ openClosedApps: "always", invalid: { codexSandbox: 1 }, errorKind: "json" }));
  assert.deepEqual([readConfig().invalid, readConfig().errorKind], [undefined, undefined]);
  console.log("2e values the settings don't take are named");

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

  // 7 before each message to a ChatGPT chat the bridge made, its sandbox and
  // approvals are set again from config.json (read then); a chat of the
  // user's gets none; and if they can't be set, the message isn't sent with
  // whatever the chat had: it is held, whoever waits is told why, and it goes
  // once they can be set
  {
    const data7 = path.join(dir, "broker7");
    const cfgDir = path.join(data7, "config");
    fs.mkdirSync(cfgDir, { recursive: true });
    const cfg7 = path.join(cfgDir, "config.json");
    // "gm" is on record as made by the bridge; "gu" is the user's own
    fs.mkdirSync(path.join(data7, "made", "codex"), { recursive: true });
    fs.writeFileSync(path.join(data7, "made", "codex", "gm.json"), JSON.stringify({ id: "gm" }));
    const env7 = { ...process.env, AGENT_REVIEW_BRIDGE_DIR: data7, AGENT_REVIEW_BRIDGE_CONFIG_DIR: cfgDir, AGENT_REVIEW_BRIDGE_PORT: "7491", AGENT_REVIEW_BRIDGE_FAKE_CODEX: "1", AGENT_REVIEW_BRIDGE_FAKE_DESKTOP: "1", AGENT_REVIEW_BRIDGE_TEST_WATCH_SCALE: "0.02" };
    const events7 = () => {
      try {
        return fs.readFileSync(path.join(data7, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    };
    const st7 = () => JSON.parse(fs.readFileSync(path.join(data7, "state.json"), "utf8"));
    const until7 = async (fn, what) => {
      for (let i = 0; i < 300; i++) {
        const v = fn();
        if (v) return v;
        await sleep(100);
      }
      throw new Error(`timed out waiting for ${what}`);
    };
    const brokerUrl7 = JSON.stringify(new URL("../src/broker.mjs", import.meta.url).href);
    const review = (to, request) => `await b.call("link_create", { primary: { app: "claude", id: "c-${to}-${request.length}" }, advisor: { app: "openai", id: "${to}" }, request: "${request}" });`;
    fs.writeFileSync(cfg7, JSON.stringify({ codexWake: "never", codexSandbox: "workspace-write", codexApprovals: "auto" }));
    const owner7 = spawn(process.execPath, ["--input-type=module", "-e", `const b = await import(${brokerUrl7}); ${review("gm", "Made.")} ${review("gu", "Mine.")} console.log("ready"); process.stdin.on("data", (d) => eval("(async () => {" + String(d) + "})()"));`], { env: env7 });
    try {
      await new Promise((r, j) => (owner7.stdout.once("data", r), owner7.once("exit", () => j(new Error("the broker exited")))));
      const deliveredTo = (id, text) => events7().find((e) => e.op === "fake-codex-deliver" && e.threadId === id && e.text.includes(text));
      await until7(() => deliveredTo("gm", "Made.") && deliveredTo("gu", "Mine."), "both reviews");
      const set = events7().filter((e) => e.op === "fake-codex-settings");
      assert.deepEqual(set.map((e) => [e.threadId, e.ok, e.permissions]), [["gm", true, { sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "auto_review" }]], "only the chat the bridge made, with config.json's settings");
      const all = events7();
      const at = (fn) => all.findIndex(fn);
      assert.ok(at((e) => e.op === "fake-codex-settings") < at((e) => e.op === "fake-codex-deliver" && e.threadId === "gm"), "set before the message is queued");
      // two messages for that chat at once: one after the other, each with its
      // settings first, never one's queueing while the other's are being set
      fs.writeFileSync(path.join(data7, "fake-codex.json"), JSON.stringify({ settingsDelay: 400 }));
      owner7.stdin.write(review("gm", "One.") + review("gm", "Two!!"));
      await until7(() => deliveredTo("gm", "One.") && deliveredTo("gm", "Two!!"), "both");
      const order = events7()
        .filter((e) => e.threadId === "gm" && ["fake-codex-settings-start", "fake-codex-settings", "fake-codex-deliver"].includes(e.op))
        .slice(-6)
        .map((e) => e.op.replace("fake-codex-", ""));
      assert.deepEqual(order, ["settings-start", "settings", "deliver", "settings-start", "settings", "deliver"], "one delivery at a time to the chat");
      // back to read-only, and ChatGPT refuses it: nothing is sent, it waits
      fs.writeFileSync(cfg7, JSON.stringify({ codexWake: "never" }));
      fs.writeFileSync(path.join(data7, "fake-codex.json"), JSON.stringify({ settingsFail: "refused (test)" }));
      owner7.stdin.write(review("gm", "Narrowed."));
      const narrowed = () => st7().messages.find((m) => m.toEndpoint?.id === "gm" && m.text?.includes("Narrowed."));
      const held = await until7(() => narrowed()?.dispatch?.state === "held" && narrowed(), "the refused one to be held");
      assert.match(held.dispatch.error, /^not sent: the chat's sandbox and approvals \(codexSandbox, codexApprovals in config\.json\) couldn't be set: refused \(test\)/);
      assert.ok(!deliveredTo("gm", "Narrowed."), "not queued with the permissions the chat had");
      assert.equal(events7().filter((e) => e.op === "fake-codex-settings").at(-1).permissions.sandbox, "read-only", "read-only, read when it was sent");
      const link = st7().links[held.linkId];
      assert.ok(link.active && link.health?.ok === false && /couldn't be set/.test(link.health.error), "the review stays open, its health says why");
      const told = st7().notes.filter((n) => n.to?.id === link.primary.id && /waits: not sent: the chat's sandbox and approvals/.test(n.text));
      assert.equal(told.length, 1, "whoever waits is told once");
      // tried again after a while (still refused: not told again), then it goes
      await until7(() => events7().filter((e) => e.op === "fake-codex-settings" && !e.ok).length >= 2, "a second try");
      assert.equal(st7().notes.filter((n) => n.to?.id === link.primary.id && /waits:/.test(n.text)).length, 1, "not told again");
      fs.writeFileSync(path.join(data7, "fake-codex.json"), JSON.stringify({}));
      await until7(() => deliveredTo("gm", "Narrowed."), "the held one to go once its settings can be set");
      assert.deepEqual(events7().filter((e) => e.op === "fake-codex-settings").at(-1), { ...events7().filter((e) => e.op === "fake-codex-settings").at(-1), ok: true, permissions: { sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user" } });
      await until7(() => narrowed()?.dispatch?.state === "sent", "it to count as sent");
      assert.ok(st7().links[held.linkId].active, "and its review is still open for the answer");

      // another process has the chat open, so its settings can't be set: two
      // messages in a row both go all the same; whoever waits is told once
      // that what the chat runs with isn't known, and it's in bridge_status
      fs.writeFileSync(path.join(data7, "fake-codex.json"), JSON.stringify({ settingsOpen: "thread gm already has an active writer" }));
      const notApplied = () => st7().notes.filter((n) => /couldn't be set first: another process, usually ChatGPT Desktop, has this chat open \(thread gm already has an active writer\)/.test(n.text));
      owner7.stdin.write(review("gm", "Open one."));
      await until7(() => deliveredTo("gm", "Open one."), "the first while Desktop has the chat open");
      owner7.stdin.write(review("gm", "Open two!"));
      await until7(() => deliveredTo("gm", "Open two!"), "the second");
      const sentOpen = st7().messages.filter((m) => m.toEndpoint?.id === "gm" && /Open (one\.|two!)/.test(m.text ?? ""));
      assert.deepEqual(sentOpen.map((m) => [m.dispatch.state, m.dispatch.permissions]), [["sent", "not applied"], ["sent", "not applied"]], "both sent, neither with its settings applied");
      assert.equal(notApplied().length, 1, "told once");
      assert.match(notApplied()[0].text, /config\.json asks for sandbox "read-only" with the user answering its requests; what that chat actually runs with isn't known/);
      assert.ok(st7().permsUnapplied?.gm, "kept, for bridge_status");
      // bridge_status says it to the chats it concerns (the reviewer itself,
      // one it reviewed for), not to another chat; asked for no chat, to all
      fs.rmSync(path.join(data7, "seen.json"), { force: true });
      owner7.stdin.write(
        `const seen = {}; for (const [k, endpoint] of Object.entries({ requester: { app: "claude", id: "c-gm-5" }, itself: { app: "openai", id: "gm" }, other: { app: "claude", id: "c-gu-5" }, stranger: { app: "claude", id: "nobody" }, all: null })) seen[k] = !!(await b.call("status", endpoint ? { endpoint } : {})).permissionsNotApplied?.gm; ` +
          `(await import("node:fs")).writeFileSync(${JSON.stringify(path.join(data7, "seen.json"))}, JSON.stringify(seen));`,
      );
      const seen = await until7(() => {
        try {
          return JSON.parse(fs.readFileSync(path.join(data7, "seen.json"), "utf8"));
        } catch {
          return null;
        }
      }, "the statuses");
      assert.deepEqual(seen, { requester: true, itself: true, other: false, stranger: false, all: true }, "only where it concerns the chat");
      // set again later: the mark goes, and a later refusal is told again
      fs.writeFileSync(path.join(data7, "fake-codex.json"), JSON.stringify({}));
      owner7.stdin.write(review("gm", "Closed again."));
      await until7(() => deliveredTo("gm", "Closed again."), "one with its settings set");
      await until7(() => !st7().permsUnapplied?.gm, "the mark to go");
      fs.writeFileSync(path.join(data7, "fake-codex.json"), JSON.stringify({ settingsOpen: "thread gm already has an active writer" }));
      owner7.stdin.write(review("gm", "Open three"));
      await until7(() => deliveredTo("gm", "Open three"), "the third while open");
      await until7(() => notApplied().length === 2, "told again after they could be set in between");
    } finally {
      owner7.kill();
    }
    console.log("7 codexSandbox and codexApprovals: set before each message to a chat the bridge made, none for the user's; refused, the message is held (told once), tried again, and goes once they can be set; with the chat open in Desktop, sent all the same and told once that its permissions aren't known");
  }

  // 8 the delivery of a message to a chat the bridge made, around its settings
  {
    const data8 = path.join(dir, "broker8");
    const cfgDir = path.join(data8, "config");
    fs.mkdirSync(path.join(data8, "made", "codex"), { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });
    const cfg8 = path.join(cfgDir, "config.json");
    // "gm" and the others are on record in made/; "go" only in the state (made
    // before made/ existed); "gu" is the user's own. An older version left "gx"
    // marked as not knowing its permissions (a plain time), never said to anyone.
    // An earlier owner left a send to "ga" and one to "gb" unconfirmed, their
    // watches ended, each with a message waiting behind it; "gb"'s is at its
    // deadline
    for (const id of ["gm", "gx", "gl", "gc", "gw", "ga", "gb"]) fs.writeFileSync(path.join(data8, "made", "codex", `${id}.json`), JSON.stringify({ id }));
    const open8 = (id, chat, clientId, queueing) => ({ id, from: "claude", to: "openai", toEndpoint: { app: "openai", id: chat }, kind: "review-result", linkId: "L1", text: `Left ${id}.`, ts: queueing, readAt: null, dispatch: { state: "unconfirmed", at: queueing, attempt: 2, clientId, queueing }, watch: { clientId, since: queueing, next: 0, checks: 3, done: true } });
    const waits8 = (id, chat) => ({ id, from: "claude", to: "openai", toEndpoint: { app: "openai", id: chat }, kind: "review-result", linkId: "L1", text: `Behind ${id}.`, ts: Date.now(), readAt: null });
    const closed8 = { L1: { id: "L1", mode: "review", active: false, createdAt: Date.now(), closedAt: Date.now(), primary: { app: "openai", id: "ga" }, advisor: { app: "claude", id: "c" }, advisories: [], round: 1, decision: "approved" } };
    fs.writeFileSync(
      path.join(data8, "state.json"),
      JSON.stringify({ protocol: 39, saveSeq: 1, seq: 10, linkSeq: 1, messages: [open8("m1", "ga", "cid-a", Date.now()), waits8("m2", "ga"), open8("m3", "gb", "cid-b", Date.now() - 3500), waits8("m4", "gb")], links: closed8, notes: [], reviewerChats: { "openai:go": 1 }, permsUnapplied: { gx: Date.now() } }),
    );
    fs.writeFileSync(cfg8, JSON.stringify({ codexWake: "never" }));
    const env8 = { ...process.env, AGENT_REVIEW_BRIDGE_DIR: data8, AGENT_REVIEW_BRIDGE_CONFIG_DIR: cfgDir, AGENT_REVIEW_BRIDGE_PORT: "7490", AGENT_REVIEW_BRIDGE_FAKE_CODEX: "1", AGENT_REVIEW_BRIDGE_FAKE_DESKTOP: "1", AGENT_REVIEW_BRIDGE_TEST_WATCH_SCALE: "0.02", AGENT_REVIEW_BRIDGE_TEST_DEADLINE_MS: "4000" };
    const events8 = () => {
      try {
        return fs.readFileSync(path.join(data8, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    };
    const st8 = () => JSON.parse(fs.readFileSync(path.join(data8, "state.json"), "utf8"));
    const until8 = async (fn, what, ms = 30_000) => {
      for (let i = 0; i < ms / 100; i++) {
        const v = fn();
        if (v) return v;
        await sleep(100);
      }
      throw new Error(`timed out waiting for ${what}`);
    };
    const fake = (f) => fs.writeFileSync(path.join(data8, "fake-codex.json"), JSON.stringify(f));
    const brokerUrl8 = JSON.stringify(new URL("../src/broker.mjs", import.meta.url).href);
    const review = (to, request) => `await b.call("link_create", { primary: { app: "claude", id: "c-${to}-${request.length}" }, advisor: { app: "openai", id: "${to}" }, request: "${request}" });`;
    const msg = (text) => st8().messages.find((m) => m.text?.includes(text));
    const deliveries = (text) => events8().filter((e) => e.op === "fake-codex-deliver" && e.text.includes(text));
    const settingsFor = (id) => events8().filter((e) => e.op === "fake-codex-settings" && e.threadId === id);
    // what the owner answers to a call, or the error it throws
    const answers = path.join(data8, "answers");
    fs.mkdirSync(answers);
    let asked = 0;
    const owner8 = spawn(process.execPath, ["--input-type=module", "-e", `const b = await import(${brokerUrl8}); console.log("ready"); process.stdin.on("data", (d) => eval("(async () => {" + String(d) + "})()"));`], { env: env8 });
    const ask = async (op, args) => {
      const file = path.join(answers, `${++asked}.json`);
      owner8.stdin.write(`const fs = await import("node:fs"); try { fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify({ ok: await b.call(${JSON.stringify(op)}, ${JSON.stringify(args)}) })); } catch (e) { fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify({ error: String(e.message || e) })); }`);
      return until8(() => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8")), `the answer to ${op}`);
    };
    try {
      await new Promise((r, j) => (owner8.stdout.once("data", r), owner8.once("exit", () => j(new Error("the broker exited")))));
      // sends an earlier owner left unconfirmed, their watches ended: followed
      // again; the message behind one goes once it's confirmed, the other's
      // once its deadline passes (told as not confirmed, never sent again)
      const byId = (id) => st8().messages.find((m) => m.id === id);
      owner8.stdin.write(`await b.call("status");`); // takes over
      await until8(() => byId("m4")?.dispatch?.state === "sent" && byId("m3").dispatch.state === "error", "gb's left send to end at its deadline, and the next to go");
      assert.equal(byId("m2").dispatch, undefined, "ga's next waits while ga's left send isn't known");
      fake({ turns: { "cid-a": { state: "completed", completedAt: 1 } } });
      await until8(() => byId("m1").dispatch.state === "sent" && byId("m2")?.dispatch?.state === "sent", "ga's left send to be confirmed, then the next");
      assert.equal(deliveries("Left m1.").length + deliveries("Left m3.").length, 0, "neither left send sent again");
      fake({});

      // a chat only the state knows the bridge made gets its settings too
      owner8.stdin.write(review("go", "Old chat."));
      await until8(() => deliveries("Old chat.").length, "the old chat's review");
      assert.equal(settingsFor("go").length, 1, "set first, as for a chat on record in made/");

      // the settings are read when it's the message's turn: the second waits
      // for the first, and goes with what config.json says by then
      fake({ settingsDelay: 1500 });
      owner8.stdin.write(review("gm", "First.") + review("gm", "Second!"));
      await until8(() => events8().some((e) => e.op === "fake-codex-settings-start" && e.threadId === "gm"), "the first's settings");
      fs.writeFileSync(cfg8, JSON.stringify({ codexWake: "never", codexSandbox: "workspace-write" }));
      await until8(() => deliveries("Second!").length, "the second");
      assert.deepEqual(
        settingsFor("gm").map((e) => e.permissions.sandbox),
        ["read-only", "workspace-write"],
        "the second with the setting as it was when its turn came",
      );
      // the older version's mark on gx wasn't known to be told: the first
      // message that goes with the chat open says it, once
      fake({ settingsOpen: "thread gx already has an active writer" });
      owner8.stdin.write(review("gx", "Open now."));
      await until8(() => deliveries("Open now.").length, "the one with the chat open");
      const openNotes = (chat) => st8().notes.filter((n) => n.text.includes(`the ChatGPT chat ${chat}, but its permissions couldn't be set first`));
      await until8(() => openNotes("gx").length === 1, "told, though an older version had marked the chat");
      assert.ok(st8().permsUnapplied.gx.since && st8().permsUnapplied.gx.told, "the chat's record says since when, and that it was told");
      owner8.stdin.write(review("gx", "Open again."));
      await until8(() => deliveries("Open again.").length, "another with the chat open");
      await sleep(300);
      assert.equal(openNotes("gx").length, 1, "not told twice in the same stretch");

      // a message called off while its chat's settings are being set: the
      // next one for that chat waits until that session is over
      fake({ settingsDelay: 2000 });
      const cancelled = await ask("link_create", { primary: { app: "claude", id: "c-gc" }, advisor: { app: "openai", id: "gc" }, request: "Called off." });
      await until8(() => events8().some((e) => e.op === "fake-codex-settings-start" && e.threadId === "gc"), "its settings to start");
      await ask("link_close", { linkId: cancelled.ok.id });
      fake({});
      owner8.stdin.write(review("gc", "After the call-off."));
      await until8(() => deliveries("After the call-off.").length, "the next one");
      const gcOrder = events8().filter((e) => e.threadId === "gc" && ["fake-codex-settings-start", "fake-codex-settings"].includes(e.op)).map((e) => e.op.replace("fake-codex-", ""));
      assert.deepEqual(gcOrder, ["settings-start", "settings", "settings-start", "settings"], "one settings session at a time");
      assert.equal(deliveries("Called off.").length, 0, "the called-off one isn't queued");

      // held for its settings: not in the chat, so neither readable there nor answerable
      fake({ settingsFail: "refused (test)" });
      owner8.stdin.write(review("gm", "Held one."));
      const held = await until8(() => msg("Held one.")?.dispatch?.state === "held" && msg("Held one."), "it to be held");
      const gm = { app: "openai", id: "gm" };
      const unread = await ask("receive", { side: "openai", endpoint: gm });
      assert.ok(!unread.ok.messages.some((m) => m.id === held.id), "not among the chat's unread messages");
      assert.match((await ask("receive", { side: "openai", endpoint: gm, id: held.id })).error, /hasn't reached this chat yet/);
      assert.match((await ask("advise", { endpoint: gm, requestId: held.id, decision: "approved", note: "Fine." })).error, /hasn't reached this chat yet/);
      assert.equal(st8().links[held.linkId].active, true, "its review stays open");
      assert.ok(!st8().messages.find((m) => m.id === held.id).readAt, "nor marked read");
      // its time is up (the deadline from when it was first held): told, not tried again
      await until8(() => st8().links[held.linkId].decision === "failed", "the held review to fail at its deadline");
      assert.equal(msg("Held one.").dispatch.state, "error");
      const tries = settingsFor("gm").length;
      await sleep(3000);
      assert.equal(settingsFor("gm").length, tries, "not tried again");

      // its queueing had no answer, but the chat has it: sent, with the chat's
      // permissions warning and the wake its queueing never got
      fs.writeFileSync(cfg8, JSON.stringify({ codexWake: "auto" }));
      fake({ settingsOpen: "thread gl already has an active writer", deliverRejectAfter: 1500 });
      owner8.stdin.write(review("gl", "Lost answer."));
      await until8(() => deliveries("Lost answer.").length, "it to be queued");
      fake({ settingsOpen: "thread gl already has an active writer", turns: { [msg("Lost answer.").dispatch.clientId]: { state: "queued" } } });
      await until8(() => msg("Lost answer.").dispatch.state === "sent", "it to be confirmed from the chat");
      assert.equal(msg("Lost answer.").dispatch.permissions, "not applied");
      await until8(() => openNotes("gl").length === 1, "its chat's warning, from the lookup");
      assert.ok(events8().some((e) => e.op === "fake-codex-wake" && e.late), "ChatGPT Desktop woken for it");
      assert.equal(deliveries("Lost answer.").length, 1, "queued once");

      // no trace of it in the chat after its queueing began: not sent again,
      // "unconfirmed" until the chat shows it
      fake({ deliverRejectAfter: 300 });
      owner8.stdin.write(review("gm", "No trace."));
      await until8(() => msg("No trace.")?.dispatch?.state === "unconfirmed", "it to be unconfirmed");
      // the chat takes nothing else meanwhile
      fake({});
      owner8.stdin.write(review("gm", "Behind it."));
      await sleep(1500);
      assert.equal(deliveries("Behind it.").length, 0, "the next waits while that one isn't known");
      fake({ turns: { [msg("No trace.").dispatch.clientId]: { state: "inProgress" } } });
      await until8(() => msg("No trace.").dispatch.state === "sent", "it to be confirmed");
      await until8(() => deliveries("Behind it.").length, "then the next");
      assert.equal(deliveries("No trace.").length, 1, "queued once");

      // the same for the bridge's own messages (a review's result, which has no
      // answer to wait for): its delivery is followed until it's known, and the
      // chat is free again after
      const asks = await ask("link_create", { primary: gm, advisor: { app: "claude", id: "c-result" }, request: "Result please." });
      const request = st8().messages.find((m) => m.linkId === asks.ok.id && m.kind === "review-request");
      fake({ deliverRejectAfter: 1500 });
      await ask("advise", { endpoint: { app: "claude", id: "c-result" }, requestId: request.id, decision: "approved", note: "Result text." });
      const result = () => st8().messages.find((m) => m.linkId === asks.ok.id && m.kind === "review-result");
      await until8(() => result()?.dispatch?.state === "unconfirmed", "the result's delivery to be unconfirmed");
      fake({});
      owner8.stdin.write(review("gm", "After result."));
      await sleep(1500);
      assert.equal(deliveries("After result.").length, 0, "the next waits for the result");
      fake({ turns: { [result().dispatch.clientId]: { state: "completed", completedAt: 1 } } });
      await until8(() => result().dispatch.state === "sent", "the result to be confirmed");
      await until8(() => deliveries("After result.").length, "then the next");

      // held, and its time runs out while its settings are being set: not
      // queued after its deadline, told as not sent
      fake({ settingsFail: "refused (test)" });
      owner8.stdin.write(review("gm", "Late try."));
      await until8(() => msg("Late try.")?.dispatch?.state === "held", "it to be held");
      fake({ settingsDelay: 5000 });
      await until8(() => st8().links[msg("Late try.").linkId].decision === "failed", "it to fail at its deadline", 20_000);
      assert.equal(deliveries("Late try.").length, 0, "not queued past its deadline");

      // a send that takes longer than a left-behind one would is never taken
      // for left behind by the owner making it
      fake({ deliverDelay: 3000 });
      owner8.stdin.write(review("gm", "Slow one."));
      await until8(() => msg("Slow one.")?.dispatch?.state === "sending", "it to start");
      await sleep(1600);
      owner8.stdin.write(review("gu", "Meanwhile."));
      await until8(() => deliveries("Slow one.").length, "the slow one");
      assert.ok(!events8().some((e) => e.op === "reconcile" && e.id === msg("Slow one.").id), "not looked into as left behind");

      // held with something queued in the chat: ChatGPT Desktop woken once for
      // it, not on every try, however many messages wait
      fake({ settingsQueued: true });
      const wakes = () => events8().filter((e) => e.op === "fake-codex-wake" && !e.late && e.threadId === "gw").length;
      const failedBefore = settingsFor("gw").filter((e) => !e.ok).length;
      owner8.stdin.write(review("gw", "Queued A.") + review("gw", "Queued B."));
      await until8(() => msg("Queued A.")?.dispatch?.state === "held" && msg("Queued B.")?.dispatch?.state === "held", "both to be held");
      await until8(() => settingsFor("gw").filter((e) => !e.ok).length - failedBefore >= 4, "tries again");
      assert.equal(wakes(), 1, "one wake");
    } finally {
      owner8.kill();
    }
    // the record that a queueing begins reaches only the image beside
    // state.json, and putting it back can't be kept either; the owner then
    // stops. Nothing was queued, and the owner that takes over sends it once.
    {
      const data9 = path.join(dir, "broker9");
      fs.mkdirSync(path.join(data9, "made", "codex"), { recursive: true });
      fs.writeFileSync(path.join(data9, "made", "codex", "gp.json"), JSON.stringify({ id: "gp" }));
      fs.writeFileSync(path.join(data9, "fake-codex.json"), JSON.stringify({ settingsDelay: 1500 }));
      const env9 = { ...env8, AGENT_REVIEW_BRIDGE_DIR: data9, AGENT_REVIEW_BRIDGE_PORT: "7479" };
      const events9 = () => {
        try {
          return fs.readFileSync(path.join(data9, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
        } catch {
          return [];
        }
      };
      const start9 = () => spawn(process.execPath, ["--input-type=module", "-e", `const b = await import(${brokerUrl8}); console.log("ready"); process.stdin.on("data", (d) => eval("(async () => {" + String(d) + "})()"));`], { env: env9 });
      const first = start9();
      await new Promise((r) => first.stdout.once("data", r));
      first.stdin.write(review("gp", "Kept beside."));
      await until8(() => events9().some((e) => e.op === "fake-codex-settings-start"), "its settings to start");
      // from now on state.json can't be replaced; the image beside it takes one more write
      first.stdin.write(`process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always"; process.env.AGENT_REVIEW_BRIDGE_TEST_PENDING_FAIL = "after:1:always";`);
      // the record that its queueing begins kept only beside state.json, then
      // putting it back not kept at all
      await until8(() => events9().some((e) => e.op === "save-failed" && e.kept === "pending"), "the queueing's record to be kept beside state.json only");
      await until8(() => events9().some((e) => e.op === "save-failed" && e.kept === "no"), "putting it back not to be kept");
      first.kill();
      await new Promise((r) => first.once("close", r));
      const pendingImage = JSON.parse(fs.readFileSync(path.join(data9, "state.json.pending"), "utf8"));
      assert.ok(pendingImage.messages.find((m) => m.text?.includes("Kept beside.")).dispatch.queueing, "only the image beside state.json says its queueing began");
      assert.ok(!events9().some((e) => e.op === "fake-codex-deliver"), "nothing was queued");
      fs.writeFileSync(path.join(data9, "fake-codex.json"), JSON.stringify({}));
      const second = start9();
      try {
        await new Promise((r) => second.stdout.once("data", r));
        second.stdin.write(`await b.call("status");`); // takes over
        await until8(() => events9().filter((e) => e.op === "fake-codex-deliver").length === 1, "the owner that took over to send it");
        assert.ok(events9().some((e) => e.op === "not-queued"), "taken for never queued");
        await sleep(1000);
        assert.equal(events9().filter((e) => e.op === "fake-codex-deliver").length, 1, "once");
      } finally {
        second.kill();
      }
    }
    console.log("8 a chat the bridge made: sends left unconfirmed are followed again and free the chat; one the state alone knows gets its settings; read when it's the message's turn; an older version's mark told once; a called-off send holds the chat until its session ends; one held isn't readable or answerable there and ends at its deadline; a lost queueing answer is settled from the chat, with its warning and wake; no trace isn't sent again; the bridge's own result is followed until it's known; a slow send isn't taken for left behind; a held chat is woken once");
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
