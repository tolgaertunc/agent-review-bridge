// Hands the bridge's messages to Gemini chats in the Antigravity App. The App
// runs it as a sidecar of the bridge's plugin for as long as it is open, one
// for all chats, and gives it `agentapi`, which sends a message to a chat and
// wakes it. Like Claude's listener it reads state.json and writes to the
// outbox; its beat is how the broker knows the App is there.

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { DATA_DIR, PENDING_FILE, readState, writeOutbox, listenerFile, inlineText, advisorLeftover } from "./broker.mjs";
import { bridgeMessages, mark, messageKey, transcriptOf } from "./antigravity.mjs";
import { commandOf } from "./headless.mjs";
import { rulesBlock } from "./rules.mjs";

const BIN = process.env.AGENT_REVIEW_BRIDGE_AGENTAPI_BIN || "agentapi";
// how long a message whose handing over was cut off is looked for in the chat
const LOOK_MS = Number(process.env.AGENT_REVIEW_BRIDGE_TEST_LOOK_MS) || 60_000;
const beatFile = listenerFile({ app: "antigravity" });
// One file per message, made once and before it is sent: a second sidecar, or
// one started again, never sends it twice. It stays for as long as its message
// could be sent: taken away earlier, it could be made again.
const CLAIMS = path.join(DATA_DIR, "antigravity");
const claimOf = (m) => path.join(CLAIMS, messageKey(m));
fs.mkdirSync(CLAIMS, { recursive: true, mode: 0o700 });

const beat = () => fs.writeFileSync(beatFile, JSON.stringify({ pid: process.pid, beat: Date.now() }));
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
}, Number(process.env.AGENT_REVIEW_BRIDGE_TEST_BEAT_MS) || 5_000);

const told = new Set(); // reported here; state.json shows it a moment later
const delivered = (m) => {
  told.add(claimOf(m));
  writeOutbox("wake_ack", { keys: [messageKey(m)], at: Date.now() });
};
const failed = (m, why, maybe = false) => {
  told.add(claimOf(m));
  writeOutbox("wake_failed", { key: messageKey(m), why, maybe });
};

function send(m) {
  // as the user's side of the chat, as a ChatGPT thread gets it: a message of
  // the App's own kind would give another agent's text the App's authority
  const text = [inlineText(m), rulesBlock(), mark(m)].filter(Boolean).join("\n\n");
  const [cmd, args] = commandOf(BIN, ["send-message", "--as-user", m.toEndpoint.id, text]);
  return new Promise((resolve) =>
    execFile(cmd, args, { encoding: "utf8", timeout: 60_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, out, errOut) => {
      let said = null;
      try {
        said = JSON.parse(out).error;
      } catch {
        // nothing it could say
      }
      if (!err && !said) delivered(m);
      // stopped in the middle: looked for in the chat below
      else if (err?.killed || err?.signal) return resolve();
      else if (/not.?found/i.test(said ?? "")) failed(m, "Antigravity has no chat with this id (it may have been deleted)");
      else failed(m, `Antigravity didn't take the message (${String(said || errOut || err.message).trim().replace(/\s+/g, " ").slice(0, 300)})`);
      resolve();
    }),
  );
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

// Made here: it is ours to send. Made before: its outcome is looked for.
function claim(m) {
  try {
    fs.writeFileSync(claimOf(m), String(process.pid), { flag: "wx", mode: 0o600 });
    return true;
  } catch {
    look(m);
    return false;
  }
}

for (let pruned = 0; ; ) {
  await new Promise((r) => setTimeout(r, 500));
  for (let m; (m = open()?.find((x) => !told.has(claimOf(x)) && claim(x))); ) {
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
