// Stands in for Antigravity's CLI in tests, as agy 1.5.20 behaved when it was
// measured: stream-json in and out, conversations resumed by id, and, when a
// turn ends without an answer, the previous turn's structured output again
// under SUCCESS. What it does next is in <data dir>/fake-agy.json ({ mode,
// ms }, or one per model); each start is a line in fake-agy.log.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const dir = process.env.AGENT_REVIEW_BRIDGE_DIR;
const args = process.argv.slice(2);
const read = (name, otherwise) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
  } catch {
    return otherwise;
  }
};

if (args[0] === "models") {
  await new Promise((r) => setTimeout(r, read("fake-agy.json", {}).modelsMs ?? 0)); // slow to list
  console.error("Fetching available models...");
  for (const m of ["Neon", "Hydrogen"]) for (const e of ["High", "Medium"]) console.log(`gemini-4-${m.toLowerCase()}-${e.toLowerCase()}\tGemini 4 ${m} (${e})`);
  console.log("gemini-helium-high\tGemini Helium (High)\ngemini-pro-orchestrator-neon\tOrchestrator (Neon)");
  console.log("claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)");
  process.exit(0);
}

// the cleanup: `conversations clean [flags] <id>...`, flags only before the
// ids (after one, a flag is taken for an id, as agy does); ids in
// fake-agy-gone.json are "not found"
if (args[0] === "conversations" && args[1] === "clean") {
  const rest = args.slice(2);
  const flags = [];
  while (rest[0]?.startsWith("-")) flags.push(rest.shift());
  const missing = rest.find((id) => id.startsWith("-") || read("fake-agy-gone.json", []).includes(id));
  if (missing) {
    console.error(`Error: conversation "${missing}" not found`);
    process.exit(1);
  }
  if (!flags.includes("--yes")) {
    console.error("aborted: no confirmation");
    process.exit(1);
  }
  fs.writeFileSync(path.join(dir, "fake-agy-cleaned.json"), JSON.stringify([...read("fake-agy-cleaned.json", []), ...rest]));
  process.exit(0);
}

const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const prompt = JSON.parse(fs.readFileSync(0, "utf8")).message.content;
const model = opt("--model");
const asked = read("fake-agy.json", {});
const { mode = "approved", ms = 0 } = asked[model] ?? asked;
const id = JSON.parse(fs.readFileSync(opt("--json-schema"), "utf8")).properties.request_id.enum[0];
const settings = JSON.parse(fs.readFileSync(opt("--settings"), "utf8"));
const conversation = opt("--conversation") ?? crypto.randomUUID();
fs.appendFileSync(path.join(dir, "fake-agy.log"), JSON.stringify({ pid: process.pid, at: Date.now(), model, resumed: opt("--conversation"), conversation, id, args, settings, agent: fs.readFileSync(path.join(".agents", "agents", `${opt("--agent")}.md`), "utf8"), prompt, cwd: process.cwd() }) + "\n");
const say = (e) => fs.writeSync(1, JSON.stringify(e) + "\n");
say({ event: "init", conversation_id: conversation });
if (ms) await new Promise((r) => setTimeout(r, ms));

const last = `fake-agy-${conversation}.json`;
const previous = read(last, undefined);
const answer = {
  approved: { request_id: id, decision: "approved", note: "Fine by Gemini.", blocking: [], nits: [] },
  changes: { request_id: id, decision: "changes_requested", note: "Not yet.", blocking: [{ title: "GEMINI-BLOCKER", file: "a.js", line: 3, detail: "Fix it." }], nits: [] },
  late: { request_id: id, decision: "approved", note: "Then it hangs.", blocking: [], nits: [] },
  crash: { request_id: id, decision: "approved", note: "Then it fails.", blocking: [], nits: [] },
  malformed: { request_id: id, decision: "approved", note: 42, blocking: [], nits: [] },
  finding: { request_id: id, decision: "changes_requested", note: "", blocking: [{ title: "x", detail: {} }], nits: [] },
  inconsistent: { request_id: id, decision: "approved", note: "", blocking: [{ title: "But this" }], nits: [] },
  nullshould: { request_id: id, decision: "approved", note: "", blocking: [], should_fix: null, nits: [] },
  shouldfix: { request_id: id, decision: "approved", note: "Fine, one thing.", blocking: [], should_fix: [{ title: "GEMINI-SHOULD", file: "a.js", line: 5, detail: "Handle the empty case." }], nits: [] },
}[mode];
const end = (result, code = 0) => {
  say({ event: "result", result: { conversation_id: conversation, ...result } });
  process.exit(code);
};
if (answer) {
  fs.writeFileSync(path.join(dir, last), JSON.stringify(answer));
  if (mode === "late") {
    say({ event: "result", result: { conversation_id: conversation, status: "SUCCESS", structured_output: answer } });
    await new Promise((r) => setTimeout(r, 60_000));
  }
  if (mode === "crash") end({ status: "SUCCESS", structured_output: answer }, 1);
  end({ status: "SUCCESS", response: JSON.stringify(answer), structured_output: answer });
}
if (mode === "silent") {
  console.error('jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.');
  end({ status: "SUCCESS", response: "", structured_output: previous });
}
if (mode === "quota") end({ status: "ERROR", response: "", error: "RESOURCE_EXHAUSTED: quota exceeded" }, 1);
if (mode === "garbage") {
  fs.writeSync(1, "not json at all\nnull\n42\n");
  process.exit(3);
}
end({ status: "ERROR", response: "", error: "something broke" }, 1);
