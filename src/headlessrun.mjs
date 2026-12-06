// Runs one reviewer command (see headless.mjs) apart from the bridge's own
// processes: the broker's owner changes whenever an app closes a session, and
// a review goes on meanwhile. Everything goes through the run's folder, so
// any owner can follow it:
//   run.json     what to run { bin, args, cwd, limit, env } (env: see runEnv)
//   stdin        its input
//   claim        made once, by this process (with its pid) or by an owner that
//                found the run never started: whoever makes it decides
//   out, err     what it printed
//   stop         an owner asks for it to end
//   result.json  it ended { code } or { error }

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { commandOf, runEnv } from "./headless.mjs";

const dir = process.argv[2];
const at = (name) => path.join(dir, name);
// (tests: a process that is slow to get going)
await new Promise((r) => setTimeout(r, Number(process.env.AGENT_REVIEW_BRIDGE_TEST_RUN_LATE) || 0));
try {
  fs.writeFileSync(at("claim"), String(process.pid), { flag: "wx", mode: 0o600 });
} catch {
  process.exit(0); // given up as never started, or started already
}

const finish = (result) => {
  fs.writeFileSync(at("result.tmp"), JSON.stringify(result), { mode: 0o600 });
  fs.renameSync(at("result.tmp"), at("result.json"));
  process.exit(0);
};

let ended = null; // why it was ended here
try {
  const { bin, args, cwd, limit, env } = JSON.parse(fs.readFileSync(at("run.json"), "utf8"));
  const started = Date.now();
  const [cmd, argv] = commandOf(bin, args);
  const child = spawn(cmd, argv, {
    cwd,
    env: runEnv(env),
    windowsHide: true,
    stdio: [fs.openSync(at("stdin"), "r"), fs.openSync(at("out"), "w", 0o600), fs.openSync(at("err"), "w", 0o600)],
  });
  child.on("error", (e) => finish({ error: String(e.message || e) }));
  child.on("exit", (code) => finish(ended ? { error: ended } : { code }));
  const end = (why) => {
    ended ??= why;
    child.kill();
    setTimeout(() => child.kill("SIGKILL"), 5_000);
  };
  const timer = setInterval(() => {
    if (fs.existsSync(at("stop"))) end("stopped");
    else if (Date.now() - started > limit) end(`no answer within ${Math.round(limit / 60_000)} minutes`);
    else return;
    clearInterval(timer);
  }, 500);
} catch (e) {
  finish({ error: String(e.message || e) });
}
