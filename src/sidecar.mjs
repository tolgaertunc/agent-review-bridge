// Hands the bridge's messages to Gemini chats in the Antigravity App. The App
// runs it as a sidecar of the bridge's plugin for as long as it is open, one
// for all chats, and gives it `agentapi`, which sends a message to a chat and
// wakes it. Like Claude's listener it reads state.json and writes to the
// outbox; its beat is how the broker knows the App is there.

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { DATA_DIR, PENDING_FILE, PROTOCOL, readState, writeOutbox, listenerFile, inlineText, advisorLeftover } from "./broker.mjs";
import { bridgeMessages, mark, messageKey, transcriptOf } from "./antigravity.mjs";
import { agentapiCommand, IS_WIN } from "./platform.mjs";
import { keepReadOnly, madeIn, isMade, makeChats, deleteChats } from "./appchats.mjs";
import { rulesBlock } from "./rules.mjs";
import { readConfig } from "./config.mjs";
import { sleep, errText, testNumber } from "./common.mjs";

// how long a message whose handing over was cut off is looked for in the chat
const LOOK_MS = testNumber("LOOK_MS", 60_000);
const beatFile = listenerFile({ app: "antigravity" });
// One file per message, made once and before it is sent: a second sidecar, or
// one started again, never sends it twice. It stays for as long as its message
// could be sent: taken away earlier, it could be made again.
const CLAIMS = path.join(DATA_DIR, "antigravity");
const claimOf = (m) => path.join(CLAIMS, messageKey(m));
fs.mkdirSync(CLAIMS, { recursive: true, mode: 0o700 });

const beat = () => fs.writeFileSync(beatFile, JSON.stringify({ pid: process.pid, beat: Date.now(), protocol: PROTOCOL }));
const newer = () => {
  try {
    return JSON.parse(fs.readFileSync(beatFile, "utf8")).pid !== process.pid;
  } catch {
    return false; // gone, or being written
  }
};
beat();
setInterval(() => {
  // the newest one goes on (the App can start a second for a moment)
  if (newer()) process.exit(0);
  beat();
}, testNumber("BEAT_MS", 5_000));

const told = new Set(); // reported here; state.json shows it a moment later
const delivered = (m) => {
  told.add(claimOf(m));
  writeOutbox("wake_ack", { keys: [messageKey(m)], at: Date.now() });
};
const failed = (m, why, maybe = false) => {
  told.add(claimOf(m));
  writeOutbox("wake_failed", { key: messageKey(m), why, maybe });
};

// Windows starts no program with a command line over 32,767 characters, its
// quoting included; agentapi takes a message no other way. A longer one stays
// with the bridge, and the chat is told to read it there.
const ROOM = testNumber("ARGV_ROOM", IS_WIN ? 30_000 : Infinity);
const tooLong = (text) => text.length + (text.match(/["\\]/g)?.length ?? 0) > ROOM;
const readItThere = (m) => ({ ...m, text: `(This message is too long to be handed over here. Before anything else, call bridge_receive with id "${m.id}": it returns all of it.)` });

// agentapi: { out }, { error } in the App's words, or { cut } when it was
// stopped in the middle
function api(args) {
  const [cmd, argv] = agentapiCommand(args);
  return new Promise((resolve) =>
    execFile(cmd, argv, { encoding: "utf8", timeout: 60_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, errOut) => {
      let out = null;
      try {
        out = JSON.parse(stdout);
      } catch {
        // nothing it could say
      }
      if (!err && !out?.error) resolve({ out });
      else if (err?.killed || err?.signal) resolve({ cut: true, error: "it was stopped" });
      else resolve({ error: String(out?.error || errOut || err.message).trim().replace(/\s+/g, " ").slice(0, 300) });
    }),
  );
}

async function send(m) {
  // as the user's side of the chat, as a ChatGPT thread gets it: a message of
  // the App's own kind would give another agent's text the App's authority
  const noSearch = readConfig().geminiWebSearch === "off" && madeIn(m.toEndpoint.id) && "(The user doesn't want web searches for this.)";
  const textOf = (x) => [inlineText(x), noSearch, rulesBlock(), mark(m)].filter(Boolean).join("\n\n");
  const whole = textOf(m);
  const r = await api(["send-message", "--as-user", m.toEndpoint.id, tooLong(whole) ? textOf(readItThere(m)) : whole]);
  if (r.cut) return; // looked for in the chat below
  if (!r.error) delivered(m);
  else if (/not.?found/i.test(r.error)) failed(m, "Antigravity has no chat with this id (it may have been deleted)");
  else failed(m, `Antigravity didn't take the message (${r.error})`);
}

// A claim without a result: the one who made it was stopped while sending
function look(m) {
  let claimed;
  try {
    claimed = fs.statSync(claimOf(m)).mtimeMs;
  } catch {
    return;
  }
  if (bridgeMessages(transcriptOf(m.toEndpoint.id)).some((x) => x.key === messageKey(m))) delivered(m);
  else if (Date.now() - claimed > LOOK_MS) failed(m, "it isn't known whether the message reached the chat (its delivery was cut off)", true);
}

// The messages still to be handed over, from state.json as it is now: one
// closed, read or answered while another was being sent isn't sent any more.
// Null while that isn't known, or another sidecar goes on.
function open() {
  // (state.json may be behind what the bridge keeps: see stateBehind in hook.mjs)
  const state = newer() || fs.existsSync(PENDING_FILE) ? null : readState();
  return state && state.messages.filter((m) => m.toEndpoint?.app === "antigravity" && !m.readAt && !m.answeredAt && !m.failure && !m.dropped && !advisorLeftover(state, m));
}

// Made here: it is ours to send
function claim(m) {
  try {
    fs.writeFileSync(claimOf(m), String(process.pid), { flag: "wx", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

// chats asked for: on its own, so one being made doesn't hold up the messages
setInterval(() => !newer() && makeChats(api, process.env.ANTIGRAVITY_PROJECT_ID), 300);

// The cleanup command's deletions, through the App's own server: not part of
// the sidecar's documented interface (agentapi can't delete), so the outcome
// is checked with agentapi afterwards. (tests: AGENT_REVIEW_BRIDGE_FAKE_LS_DELETE)
// the cleanup that asked still holds the chat, with time to spare for the call
const held = (id, token) => {
  const r = readState()?.reserved?.[`gemini-app:${id}`];
  return !!token && r?.token === token && r.until - Date.now() > 30_000;
};
async function removeChat(id, token) {
  if (!held(id, token)) return { error: "no cleanup holds this chat any more (its time ran out): nothing was done" };
  const fake = process.env.AGENT_REVIEW_BRIDGE_FAKE_LS_DELETE;
  if (fake) return fake === "ok" ? { ok: true } : fake === "gone" ? { gone: true } : { error: "the App refused (test)" };
  if (!process.env.ANTIGRAVITY_LS_ADDRESS) return { error: "the App didn't give the sidecar its server's address" };
  const before = await api(["get-conversation-metadata", id]);
  if (/not.?found/i.test(before.error ?? "")) return { gone: true };
  if (before.error) return { error: `the chat couldn't be looked up first (${before.error})` };
  if (!held(id, token)) return { error: "no cleanup holds this chat any more (its time ran out): nothing was done" };
  // once the request is out, no answer in time isn't a "no": the App may still delete it
  let r;
  try {
    r = await fetch(`http://${process.env.ANTIGRAVITY_LS_ADDRESS}/exa.language_server_pb.LanguageServerService/DeleteCascadeTrajectory`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1", "x-codeium-csrf-token": process.env.ANTIGRAVITY_CSRF_TOKEN ?? "" },
      body: JSON.stringify({ cascadeId: id }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    return { unknown: `the App's server didn't answer (${errText(e).slice(0, 120)}); the chat may still be deleted` };
  }
  if (!r.ok) return { error: `the App's server answered ${r.status}` };
  const after = await api(["get-conversation-metadata", id]);
  if (/not.?found/i.test(after.error ?? "")) return { ok: true };
  return after.error ? { unknown: `the App took the request, but the chat couldn't be looked up afterwards (${after.error})` } : { error: "the App said it deleted the chat, but the chat is still there" };
}
setInterval(() => !newer() && deleteChats(removeChat), 500);

for (let pruned = 0; ; ) {
  await sleep(500);
  const due = (x) => !told.has(claimOf(x)) && (!fs.existsSync(claimOf(x)) || look(x));
  for (let m; (m = open()?.find(due)); ) {
    // a chat the bridge made gets its rules (see keepReadOnly) first, and what was
    // closed or taken by another meanwhile isn't sent
    const chat = m.toEndpoint.id;
    const refused = isMade(chat) && (await keepReadOnly(madeIn(chat)).catch(errText));
    if (!open()?.some((x) => messageKey(x) === messageKey(m)) || !claim(m)) continue;
    if (refused) {
      failed(m, refused);
      continue;
    }
    // (tests: stopped right after the claim, or after the message went out)
    if (process.env.AGENT_REVIEW_BRIDGE_TEST_SIDECAR_DIES === "before") process.exit(9);
    await send(m);
    if (process.env.AGENT_REVIEW_BRIDGE_TEST_SIDECAR_DIES === "after") process.exit(9);
  }
  // claims of messages long gone (a review still open keeps its request, and so
  // its claim, however old)
  const still = Date.now() - pruned > 3600_000 && open()?.map(claimOf);
  if (!still) continue;
  pruned = Date.now();
  for (const f of fs.readdirSync(CLAIMS).map((n) => path.join(CLAIMS, n)))
    if (!still.includes(f) && Date.now() - fs.statSync(f).mtimeMs > 8 * 24 * 3600_000) fs.rmSync(f, { force: true });
}
