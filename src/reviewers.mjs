// Validate named reviewers before provisioning chats for a review or auto mode.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { call } from "./broker.mjs";
import { HEADLESS, headlessBin, pickModel } from "./headless.mjs";
import { chatReviewers, namedEndpoint } from "./client-capabilities.mjs";
import { CHAT_ID } from "./antigravity.mjs";
import { askForChat } from "./appchats.mjs";
import { remember } from "./made.mjs";
import { codexPermissions } from "./config.mjs";
import { antigravityPlugin, dataDir } from "./platform.mjs";

export const NO_PLUGIN =
  "the bridge isn't set up in the Antigravity App. The user can set it up with `node scripts/install.mjs --antigravity` in the bridge's folder (the App must be installed and signed in).";

// Every chat the bridge makes is named so the user can tell it apart in
// ChatGPT's sidebar, whatever name the agent gave it
export const THREAD_PREFIX = "Agent review bridge · ";
export const threadName = (name) => (name.startsWith(THREAD_PREFIX) ? name : THREAD_PREFIX + name);

// A new ChatGPT thread: it reviews, it doesn't touch the project. Its sandbox
// and approvals are the user's codexSandbox and codexApprovals (read-only and
// the user by default), set again before each message (see dispatch).
// It works in `cwd` (the calling chat's folder, else this server's), which
// the result gives back as the folder the Codex CLI resumes it in.
export async function newThread({ model, effort, name, seed, cwd = process.cwd(), project }) {
  const permissions = codexPermissions();
  // tests: the chats that would be made are listed in <data dir>/fake-threads.json
  // (=fail: ChatGPT can't be reached)
  if (process.env.AGENT_REVIEW_BRIDGE_FAKE_CODEX) {
    if (process.env.AGENT_REVIEW_BRIDGE_FAKE_CODEX === "fail") throw new Error("ChatGPT Desktop not reachable (test)");
    // (<data dir>/fake-thread-delay: the next chat takes that many ms to make)
    const slow = path.join(dataDir(), "fake-thread-delay");
    if (fs.existsSync(slow)) {
      const ms = Number(fs.readFileSync(slow, "utf8")) || 0;
      fs.rmSync(slow, { force: true });
      await new Promise((r) => setTimeout(r, ms));
    }
    const file = path.join(dataDir(), "fake-threads.json");
    let made = [];
    try {
      made = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      // none yet
    }
    const threadId = `gpt-new-${made.length + 1}`;
    made.push({ threadId, model: model ?? null, effort: effort ?? null, name: threadName(name), permissions });
    fs.writeFileSync(file, JSON.stringify(made));
    await call("reviewer_chat", { endpoint: { app: "openai", id: threadId } });
    remember("codex", threadId, { name: threadName(name), project });
    return { threadId, model, cwd };
  }
  const { createThread, ModelChoiceError } = await import("./codex.mjs");
  try {
    const t = { ...(await createThread({ model, effort, name: threadName(name), seed, permissions, cwd, onCreated: (id) => remember("codex", id, { name: threadName(name), project }) })), cwd };
    await call("reviewer_chat", { endpoint: { app: "openai", id: t.threadId } });
    return t;
  } catch (e) {
    if (e instanceof ModelChoiceError) return { refused: e.message };
    throw e;
  }
}

// A new reviewer the bridge runs itself: nothing is started or kept until its
// first review. { endpoint } or { refused }, with the model checked.
async function headlessReviewer(app, asked) {
  const h = HEADLESS[app];
  const { bin, error } = headlessBin(h);
  if (error) return { refused: error };
  // (one that lists no models: the model as given, and an effort it knows)
  if (h.pick) {
    const { model, effort, refused } = h.pick(asked);
    return refused ? { refused } : { endpoint: { app, id: crypto.randomUUID(), model, ...(effort && { effort }) } };
  }
  const { slug, refused } = await modelOf(h, bin, asked);
  return refused ? { refused } : { endpoint: { app, id: crypto.randomUUID(), model: slug } };
}

// The model asked for, as the command lists it: { slug } (null: none asked for)
// or { refused }
async function modelOf(h, bin, { model, effort }) {
  if (!model && !effort) return { slug: null };
  let list;
  try {
    list = await h.models(bin);
  } catch (e) {
    return { refused: `${h.name}'s models couldn't be listed (${String(e.stderr || e.message || e).trim().slice(0, 300)}).` };
  }
  const picked = pickModel(list, model, effort);
  return picked.refused ? { refused: `${h.name}: ${picked.refused}` } : { slug: picked.slug };
}

// A new Gemini chat in the Antigravity App, read-only (see appchats.mjs), by
// the App's sidecar: { endpoint } or { refused }. `slug` as makeNamed found it.
export async function newAppChat({ slug, name, everyTurn }) {
  const r = await askForChat({ model: slug, title: threadName(name).replace(/\s+/g, " "), everyTurn });
  return r.refused ? { refused: `No chat was made in the Antigravity App: ${r.refused}` } : { endpoint: { app: "antigravity", id: r.id, model: r.model ?? slug } };
}

// Where a reviewer can run (openai, antigravity and join: a chat; the others:
// run by the bridge)
export const REVIEWERS = [...chatReviewers, ...Object.keys(HEADLESS)];

// The reviewers among those a call names (the main one first) that are known
// at once: the ones the bridge runs itself, with every model checked before
// anything is made or changed, and open Gemini chats in the Antigravity App.
// Each gets `made`; a new chat there gets `slug`, its model (null: the App's
// own), and is made once nothing else can refuse the call. Or the call is refused
const THREAD_AND_RUN = "thread_id names a chat in an app; leave it out for a reviewer the bridge runs itself (for a Gemini chat in the Antigravity App, use reviewer='antigravity')";
export async function makeNamed(named) {
  for (const x of named) {
    if (x.reviewer === "join" && x.thread_id) return { refused: "reviewer='join' takes the chat that joins with a code, thread_id names one; pass only one of them." };
    if (x.reviewer === "antigravity") {
      if (!antigravityPlugin()) return { refused: NO_PLUGIN };
      if (!x.thread_id) {
        const bin = HEADLESS.gemini.find();
        if ((x.model || x.effort) && !bin) return { refused: `a model for a chat in the Antigravity App can't be checked without Google's Antigravity CLI (agy). Leave model and effort out for the App's own choice, or ask the user to install it. ${HEADLESS.gemini.missing}` };
        const m = await modelOf(HEADLESS.gemini, bin, x);
        if (m.refused) return m;
        x.slug = m.slug;
        continue;
      }
      if (!CHAT_ID.test(x.thread_id.trim())) return { refused: `"${x.thread_id}" isn't the id of a chat in the Antigravity App (the user can copy it there).` };
      if (x.model || x.effort) return { refused: "an open Gemini chat in the Antigravity App keeps its own model; leave model and effort out with thread_id." };
      x.made = namedEndpoint(x.reviewer, x.thread_id);
      continue;
    }
    if (!HEADLESS[x.reviewer]) continue;
    if (x.thread_id) return { refused: `${THREAD_AND_RUN}.` };
    const r = await headlessReviewer(x.reviewer, x);
    if (r.refused) return r;
    x.made = r.endpoint;
  }
  return {};
}
