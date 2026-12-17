// The user's config.json, continued from test-config.mjs: a ChatGPT chat the
// bridge made, its messages and its settings around their delivery (8, with
// 9 inside it). Its own file: it takes longest, and runs beside the rest.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { ports, sleep, waitFor } from "./testkit.mjs";

const port = ports(import.meta.filename);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-bridge-config-"));

try {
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
    const env8 = { ...process.env, AGENT_REVIEW_BRIDGE_DIR: data8, AGENT_REVIEW_BRIDGE_CONFIG_DIR: cfgDir, AGENT_REVIEW_BRIDGE_PORT: port(0), AGENT_REVIEW_BRIDGE_FAKE_CODEX: "1", AGENT_REVIEW_BRIDGE_FAKE_DESKTOP: "1", AGENT_REVIEW_BRIDGE_TEST_WATCH_SCALE: "0.02", AGENT_REVIEW_BRIDGE_TEST_DEADLINE_MS: "4000" };
    const events8 = () => {
      try {
        return fs.readFileSync(path.join(data8, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    };
    const st8 = () => JSON.parse(fs.readFileSync(path.join(data8, "state.json"), "utf8"));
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
      return waitFor(() => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8")), `the answer to ${op}`);
    };
    try {
      await new Promise((r, j) => (owner8.stdout.once("data", r), owner8.once("exit", () => j(new Error("the broker exited")))));
      // sends an earlier owner left unconfirmed, their watches ended: followed
      // again; the message behind one goes once it's confirmed, the other's
      // once its deadline passes (told as not confirmed, never sent again)
      const byId = (id) => st8().messages.find((m) => m.id === id);
      owner8.stdin.write(`await b.call("status");`); // takes over
      await waitFor(() => byId("m4")?.dispatch?.state === "sent" && byId("m3").dispatch.state === "error", "gb's left send to end at its deadline, and the next to go");
      assert.equal(byId("m2").dispatch, undefined, "ga's next waits while ga's left send isn't known");
      fake({ turns: { "cid-a": { state: "completed", completedAt: 1 } } });
      await waitFor(() => byId("m1").dispatch.state === "sent" && byId("m2")?.dispatch?.state === "sent", "ga's left send to be confirmed, then the next");
      assert.equal(deliveries("Left m1.").length + deliveries("Left m3.").length, 0, "neither left send sent again");
      fake({});

      // a chat only the state knows the bridge made gets its settings too
      owner8.stdin.write(review("go", "Old chat."));
      await waitFor(() => deliveries("Old chat.").length, "the old chat's review");
      assert.equal(settingsFor("go").length, 1, "set first, as for a chat on record in made/");

      // the settings are read when it's the message's turn: the second waits
      // for the first, and goes with what config.json says by then
      fake({ settingsDelay: 1500 });
      owner8.stdin.write(review("gm", "First.") + review("gm", "Second!"));
      await waitFor(() => events8().some((e) => e.op === "fake-codex-settings-start" && e.threadId === "gm"), "the first's settings");
      fs.writeFileSync(cfg8, JSON.stringify({ codexWake: "never", codexSandbox: "workspace-write" }));
      await waitFor(() => deliveries("Second!").length, "the second");
      assert.deepEqual(
        settingsFor("gm").map((e) => e.permissions.sandbox),
        ["read-only", "workspace-write"],
        "the second with the setting as it was when its turn came",
      );
      // the older version's mark on gx wasn't known to be told: the first
      // message that goes with the chat open says it, once
      fake({ settingsOpen: "thread gx already has an active writer" });
      owner8.stdin.write(review("gx", "Open now."));
      await waitFor(() => deliveries("Open now.").length, "the one with the chat open");
      const openNotes = (chat) => st8().notes.filter((n) => n.text.includes(`the ChatGPT chat ${chat}, but its permissions couldn't be set first`));
      await waitFor(() => openNotes("gx").length === 1, "told, though an older version had marked the chat");
      assert.ok(st8().permsUnapplied.gx.since && st8().permsUnapplied.gx.told, "the chat's record says since when, and that it was told");
      owner8.stdin.write(review("gx", "Open again."));
      await waitFor(() => deliveries("Open again.").length, "another with the chat open");
      await sleep(300);
      assert.equal(openNotes("gx").length, 1, "not told twice in the same stretch");

      // a message called off while its chat's settings are being set: the
      // next one for that chat waits until that session is over
      fake({ settingsDelay: 2000 });
      const cancelled = await ask("link_create", { primary: { app: "claude", id: "c-gc" }, advisor: { app: "openai", id: "gc" }, request: "Called off." });
      await waitFor(() => events8().some((e) => e.op === "fake-codex-settings-start" && e.threadId === "gc"), "its settings to start");
      await ask("link_close", { linkId: cancelled.ok.id });
      fake({});
      owner8.stdin.write(review("gc", "After the call-off."));
      await waitFor(() => deliveries("After the call-off.").length, "the next one");
      const gcOrder = events8().filter((e) => e.threadId === "gc" && ["fake-codex-settings-start", "fake-codex-settings"].includes(e.op)).map((e) => e.op.replace("fake-codex-", ""));
      assert.deepEqual(gcOrder, ["settings-start", "settings", "settings-start", "settings"], "one settings session at a time");
      assert.equal(deliveries("Called off.").length, 0, "the called-off one isn't queued");

      // held for its settings: not in the chat, so neither readable there nor answerable
      fake({ settingsFail: "refused (test)" });
      owner8.stdin.write(review("gm", "Held one."));
      const held = await waitFor(() => msg("Held one.")?.dispatch?.state === "held" && msg("Held one."), "it to be held");
      const gm = { app: "openai", id: "gm" };
      const unread = await ask("receive", { side: "openai", endpoint: gm });
      assert.ok(!unread.ok.messages.some((m) => m.id === held.id), "not among the chat's unread messages");
      assert.match((await ask("receive", { side: "openai", endpoint: gm, id: held.id })).error, /hasn't reached this chat yet/);
      assert.match((await ask("advise", { endpoint: gm, requestId: held.id, decision: "approved", note: "Fine." })).error, /hasn't reached this chat yet/);
      assert.equal(st8().links[held.linkId].active, true, "its review stays open");
      assert.ok(!st8().messages.find((m) => m.id === held.id).readAt, "nor marked read");
      // its time is up (the deadline from when it was first held): told, not tried again
      await waitFor(() => st8().links[held.linkId].decision === "failed", "the held review to fail at its deadline");
      assert.equal(msg("Held one.").dispatch.state, "error");
      const tries = settingsFor("gm").length;
      await sleep(3000);
      assert.equal(settingsFor("gm").length, tries, "not tried again");

      // its queueing had no answer, but the chat has it: sent, with the chat's
      // permissions warning and the wake its queueing never got
      fs.writeFileSync(cfg8, JSON.stringify({ codexWake: "auto" }));
      fake({ settingsOpen: "thread gl already has an active writer", deliverRejectAfter: 1500 });
      owner8.stdin.write(review("gl", "Lost answer."));
      await waitFor(() => deliveries("Lost answer.").length, "it to be queued");
      fake({ settingsOpen: "thread gl already has an active writer", turns: { [msg("Lost answer.").dispatch.clientId]: { state: "queued" } } });
      await waitFor(() => msg("Lost answer.").dispatch.state === "sent", "it to be confirmed from the chat");
      assert.equal(msg("Lost answer.").dispatch.permissions, "not applied");
      await waitFor(() => openNotes("gl").length === 1, "its chat's warning, from the lookup");
      assert.ok(events8().some((e) => e.op === "fake-codex-wake" && e.late), "ChatGPT Desktop woken for it");
      assert.equal(deliveries("Lost answer.").length, 1, "queued once");

      // no trace of it in the chat after its queueing began: not sent again,
      // "unconfirmed" until the chat shows it
      fake({ deliverRejectAfter: 300 });
      owner8.stdin.write(review("gm", "No trace."));
      await waitFor(() => msg("No trace.")?.dispatch?.state === "unconfirmed", "it to be unconfirmed");
      // the chat takes nothing else meanwhile
      fake({});
      owner8.stdin.write(review("gm", "Behind it."));
      await sleep(1500);
      assert.equal(deliveries("Behind it.").length, 0, "the next waits while that one isn't known");
      fake({ turns: { [msg("No trace.").dispatch.clientId]: { state: "inProgress" } } });
      await waitFor(() => msg("No trace.").dispatch.state === "sent", "it to be confirmed");
      await waitFor(() => deliveries("Behind it.").length, "then the next");
      assert.equal(deliveries("No trace.").length, 1, "queued once");

      // the same for the bridge's own messages (a review's result, which has no
      // answer to wait for): its delivery is followed until it's known, and the
      // chat is free again after
      const asks = await ask("link_create", { primary: gm, advisor: { app: "claude", id: "c-result" }, request: "Result please." });
      const request = st8().messages.find((m) => m.linkId === asks.ok.id && m.kind === "review-request");
      fake({ deliverRejectAfter: 1500 });
      await ask("advise", { endpoint: { app: "claude", id: "c-result" }, requestId: request.id, decision: "approved", note: "Result text." });
      const result = () => st8().messages.find((m) => m.linkId === asks.ok.id && m.kind === "review-result");
      await waitFor(() => result()?.dispatch?.state === "unconfirmed", "the result's delivery to be unconfirmed");
      fake({});
      owner8.stdin.write(review("gm", "After result."));
      await sleep(1500);
      assert.equal(deliveries("After result.").length, 0, "the next waits for the result");
      fake({ turns: { [result().dispatch.clientId]: { state: "completed", completedAt: 1 } } });
      await waitFor(() => result().dispatch.state === "sent", "the result to be confirmed");
      await waitFor(() => deliveries("After result.").length, "then the next");

      // held, and its time runs out while its settings are being set: not
      // queued after its deadline, told as not sent
      fake({ settingsFail: "refused (test)" });
      owner8.stdin.write(review("gm", "Late try."));
      await waitFor(() => msg("Late try.")?.dispatch?.state === "held", "it to be held");
      fake({ settingsDelay: 5000 });
      await waitFor(() => st8().links[msg("Late try.").linkId].decision === "failed", "it to fail at its deadline", 20_000);
      assert.equal(deliveries("Late try.").length, 0, "not queued past its deadline");

      // a send that takes longer than a left-behind one would is never taken
      // for left behind by the owner making it
      fake({ deliverDelay: 3000 });
      owner8.stdin.write(review("gm", "Slow one."));
      await waitFor(() => msg("Slow one.")?.dispatch?.state === "sending", "it to start");
      await sleep(1600);
      owner8.stdin.write(review("gu", "Meanwhile."));
      await waitFor(() => deliveries("Slow one.").length, "the slow one");
      assert.ok(!events8().some((e) => e.op === "reconcile" && e.id === msg("Slow one.").id), "not looked into as left behind");

      // held with something queued in the chat: ChatGPT Desktop woken once for
      // it, not on every try, however many messages wait
      fake({ settingsQueued: true });
      const wakes = () => events8().filter((e) => e.op === "fake-codex-wake" && !e.late && e.threadId === "gw").length;
      const failedBefore = settingsFor("gw").filter((e) => !e.ok).length;
      owner8.stdin.write(review("gw", "Queued A.") + review("gw", "Queued B."));
      await waitFor(() => msg("Queued A.")?.dispatch?.state === "held" && msg("Queued B.")?.dispatch?.state === "held", "both to be held");
      await waitFor(() => settingsFor("gw").filter((e) => !e.ok).length - failedBefore >= 4, "tries again");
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
      const env9 = { ...env8, AGENT_REVIEW_BRIDGE_DIR: data9, AGENT_REVIEW_BRIDGE_PORT: port(1) };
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
      await waitFor(() => events9().some((e) => e.op === "fake-codex-settings-start"), "its settings to start");
      // from now on state.json can't be replaced; the image beside it takes one more write
      first.stdin.write(`process.env.AGENT_REVIEW_BRIDGE_TEST_SAVE_FAIL = "always"; process.env.AGENT_REVIEW_BRIDGE_TEST_PENDING_FAIL = "after:1:always";`);
      // the record that its queueing begins kept only beside state.json, then
      // putting it back not kept at all
      await waitFor(() => events9().some((e) => e.op === "save-failed" && e.kept === "pending"), "the queueing's record to be kept beside state.json only");
      await waitFor(() => events9().some((e) => e.op === "save-failed" && e.kept === "no"), "putting it back not to be kept");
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
        await waitFor(() => events9().filter((e) => e.op === "fake-codex-deliver").length === 1, "the owner that took over to send it");
        assert.ok(events9().some((e) => e.op === "not-queued"), "taken for never queued");
        await sleep(1000);
        assert.equal(events9().filter((e) => e.op === "fake-codex-deliver").length, 1, "once");
      } finally {
        second.kill();
      }
    }
    console.log("8 a chat the bridge made: sends left unconfirmed are followed again and free the chat; one the state alone knows gets its settings; read when it's the message's turn; an older version's mark told once; a called-off send holds the chat until its session ends; one held isn't readable or answerable there and ends at its deadline; a lost queueing answer is settled from the chat, with its warning and wake; no trace isn't sent again; the bridge's own result is followed until it's known; a slow send isn't taken for left behind; a held chat is woken once");
  }} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
