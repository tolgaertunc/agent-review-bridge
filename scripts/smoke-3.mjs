// End to end over MCP, continued from smoke.mjs.
// Claude worktrees (5l); shared set-up and helpers in smoke-kit.mjs.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { runPosix } from "./reviewer-shell.mjs";
import { USER_TERMINAL } from "../src/shell.mjs";
import { smokeKit } from "./smoke-kit.mjs";

const { port, dir, repo, env, desktopSession, server, hook, git, connect, call, textOf, sleep, runHook, deliveredTo, receiveUntil, turnEnded, claude, openai, done, SESSION, THREAD, REVIEWER, asGpt } = await smokeKit(import.meta.filename);

// A Claude session moves between linked worktrees while reviews are queued.
{
  const session = "claude-worktree-smoke";
  const thread = "gpt-worktree-smoke";
  const worktree = path.join(repo, ".claude", "worktrees", "issue41-smoke");
  const extra = path.join(dir, "extra.txt");
  const external = path.join(dir, "other-repo");
  const sub = path.join(repo, "src");
  fs.mkdirSync(external);
  fs.mkdirSync(sub);
  const oneOff = path.join(dir, "one-off.txt");
  const gitIn = (folder, ...args) =>
    execFileSync("git", ["-C", folder, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
  gitIn(external, "init", "-q");
  gitIn(external, "commit", "--allow-empty", "-qm", "Unrelated repository");
  fs.writeFileSync(extra, "initial\n");
  fs.writeFileSync(oneOff, "separate review\n");

  const ce = await connect("claude", { CLAUDE_CODE_SESSION_ID: session, CLAUDE_PROJECT_DIR: repo });
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  const hookAt = async (event, cwd, turn, message, extraEnv = {}) => {
    const result = await runHook("claude", event, { session_id: session, cwd, prompt_id: turn, prompt: message, last_assistant_message: message }, { CLAUDE_PROJECT_DIR: repo, ...extraEnv });
    assert.equal(result.code, 0);
  };
  const approve = async (link) => {
    const request = read().messages.find((m) => m.linkId === link && m.kind === "review-request");
    await call(openai, "bridge_advise", { request_id: request.id, decision: "approved" }, asGpt(thread));
  };
  const turnReview = async (turn) => {
    const body = await deliveredTo(thread, new RegExp(`Automatic review .*\\(turn ${turn}\\)`), 100);
    const link = read().links[body.match(/Review request m\d+ \(link (L\d+)\)/)[1]];
    return { body, link, paths: link.reqPaths?.map((p) => p.path) ?? [] };
  };

  const file = path.join(repo, "parser.js");
  const original = fs.readFileSync(file);
  try {
    await call(ce, "bridge_auto", { on: true, every_turn: true, thread_id: thread, paths: [extra] });
    const other = await call(ce, "bridge_review", { request: "Review a separate file once.", paths: [oneOff] });
    await approve(other.structuredContent.id);

    await hookAt("prompt", repo, "issue41-a", "Change the main checkout.");
    fs.appendFileSync(file, "// approved dirty edit in A\n");
    await hookAt("stop", repo, "issue41-a", "Main checkout changed.");
    const a = await turnReview("issue41-a");
    assert.deepEqual(a.paths, [repo]);

    await hookAt("prompt", repo, "issue41-b", "Edit A, move to B and commit there.");
    fs.appendFileSync(file, "// change before leaving A\n");
    git("worktree", "add", "-qb", "issue-41-smoke", worktree);
    await hookAt("cwd", worktree, "issue41-b");
    fs.appendFileSync(path.join(worktree, "parser.js"), "// committed edit in B\n");
    gitIn(worktree, "add", "parser.js");
    gitIn(worktree, "commit", "-qm", "Commit in B");
    fs.writeFileSync(extra, "changed in B's turn\n");
    await hookAt("stop", worktree, "issue41-b", "Worktree changed.");

    // B is still queued behind A. Reconfiguring the extra paths must neither
    // change the waiting job's scope nor approve B by using it as a baseline.
    const reconfigured = textOf(await call(ce, "bridge_auto", { on: true, paths: [] }));
    assert.ok(reconfigured.includes(`Tracked: ${worktree}.`));
    await approve(a.link.id);
    const b = await turnReview("issue41-b");
    assert.deepEqual(b.paths, [worktree, extra, repo]);
    assert.match(b.body, /parser\.js/);
    assert.match(b.body, /This turn's own changes, from its start to its end/);
    assert.match(b.body, /the starting commit for this work/);
    assert.notEqual(read().auto[`claude:${session}`].paths[worktree].base, b.link.reqPaths[0].head, "sending a review does not advance the baseline");
    await approve(b.link.id);

    // Without a new cwd hook, Stop itself still switches scope. A's approved
    // dirty diff and the old one-off path do not appear again.
    await hookAt("prompt", worktree, "issue41-leave-b", "Edit B and return to A.");
    fs.appendFileSync(path.join(worktree, "parser.js"), "// change before leaving B\n");
    await hookAt("stop", repo, "issue41-leave-b", "Left B after editing.");
    const leftB = await turnReview("issue41-leave-b");
    assert.deepEqual(leftB.paths, [worktree]);
    assert.match(leftB.body, /This turn's own changes, from its start to its end/);
    await approve(leftB.link.id);

    await hookAt("prompt", worktree, "issue41-back", "Return to A.");
    await hookAt("stop", repo, "issue41-back", "Back in the main checkout.");
    const back = await turnReview("issue41-back");
    assert.deepEqual(back.paths, [], "keeping the nested worktree does not change the parent fingerprint");
    assert.match(back.body, /This turn's own changes: not available/);
    assert.doesNotMatch(back.body, /^Where the changes are:/m);
    await approve(back.link.id);

    await hookAt("prompt", repo, "issue41-again", "Change A and the former extra path.");
    fs.appendFileSync(file, "// later edit in A\n");
    fs.writeFileSync(extra, "outside the updated scope\n");
    const move = (cwd, new_cwd) => runHook("claude", "cwd", {
      session_id: session, cwd, new_cwd, prompt_id: "issue41-again",
    });
    assert.equal((await move(repo, worktree)).code, 0);
    assert.equal((await move(worktree, repo)).code, 0);
    await hookAt("stop", repo, "issue41-again", "Updated A again.");
    const again = await turnReview("issue41-again");
    assert.deepEqual(again.paths, [repo]);
    assert.match(again.body, /This turn's own changes, from its start to its end/);
    const overview = again.body.split("Where the changes are:")[1];
    assert.doesNotMatch(overview.split("Show the changes:")[0], /\.claude[\\/]worktrees/m, "the nested worktree is not a new file in the parent diff");
    const command = overview.match(/```sh\n(.+)\n```/)[1];
    const full = runPosix(command);
    assert.match(full, /approved dirty edit in A/);
    assert.match(full, /later edit in A/);
    await approve(again.link.id);

    await hookAt("prompt", repo, "issue41-external", "Edit A, then cd to another repository.");
    fs.appendFileSync(file, "// change before outside cd\n");
    await hookAt("cwd", external, "issue41-external");
    await hookAt("stop", external, "issue41-external", "Stopped outside the project.");
    const outside = await turnReview("issue41-external");
    assert.deepEqual(outside.paths, [repo]);
    assert.match(outside.body, /This turn's own changes, from its start to its end/);
    await approve(outside.link.id);

    // New prompts and automatic follow-ups still capture the outside Git checkout.
    const externalFile = path.join(external, "external.txt");
    await hookAt("prompt", external, "issue41-stay", "Edit the external repository in a new turn.");
    fs.writeFileSync(externalFile, "first outside edit\n");
    await hookAt("stop", external, "issue41-stay", "External edit.");
    const stayed = await turnReview("issue41-stay");
    assert.deepEqual(stayed.paths, [external]);
    assert.match(stayed.body, /New untracked files:/);
    await approve(stayed.link.id);
    fs.appendFileSync(externalFile, "continued outside edit\n");
    await hookAt("stop", external, "issue41-stay-follow-up", "Outside edit without a prompt hook.");
    const followUp = await turnReview("issue41-stay-follow-up");
    assert.deepEqual(followUp.paths, [external]);
    assert.match(followUp.body, /Edited untracked files/);
    await approve(followUp.link.id);

    // An unchanged external checkout does not invalidate an exact manual review.
    await hookAt("prompt", repo, "issue41-covered", "Ask for a manual review before leaving.");
    fs.appendFileSync(file, "// already reviewed in this turn\n");
    const already = await call(ce, "bridge_review", { request: "Review A before the cd." });
    await approve(already.structuredContent.id);
    const coveredCount = () => fs.readFileSync(path.join(dir, "events.jsonl"), "utf8").split('"op":"turn_covered"').length;
    const previousCount = coveredCount();
    await hookAt("cwd", external, "issue41-covered");
    await hookAt("stop", external, "issue41-covered", "No second review needed.");
    for (let i = 0; i < 100 && coveredCount() === previousCount; i++) await sleep(100);
    assert.equal(coveredCount(), previousCount + 1);

    // A timeout during the directory change is retried, even if cwd stays put.
    await hookAt("prompt", repo, "issue41-timeout", "Enter B under a tight hook budget.");
    await hookAt("cwd", worktree, "issue41-timeout", undefined, { AGENT_REVIEW_BRIDGE_TEST_STOP_BUDGET: "0" });
    fs.appendFileSync(path.join(worktree, "parser.js"), "// edit after timeout\n");
    await hookAt("stop", worktree, "issue41-timeout", "B must be covered.");
    const recovered = await turnReview("issue41-timeout");
    assert.deepEqual(recovered.paths, [worktree]);
    await approve(recovered.link.id);

    // The same MCP server still has A in its environment. It must use the
    // directory reported by the worktree hook when paths are omitted.
    await runHook("claude", "cwd", {
      session_id: session, cwd: repo, hook_event_name: "PostToolUse", tool_name: "EnterWorktree",
      tool_response: { worktreePath: worktree },
    });
    const manual = await call(ce, "bridge_review", { request: "Review the current worktree." });
    assert.deepEqual(read().links[manual.structuredContent.id].reqPaths.map((p) => p.path), [worktree]);
    await approve(manual.structuredContent.id);
    await call(ce, "bridge_auto", { on: false });
    const exit = (tool_response) => runHook("claude", "cwd", {
      session_id: session, cwd: worktree, hook_event_name: "PostToolUse", tool_name: "ExitWorktree", tool_response,
    });
    const directory = () => JSON.parse(fs.readFileSync(path.join(dir, "turns", `claude-${session}.cwd`), "utf8")).cwd;
    assert.equal((await exit({ restoredCwd: sub, originalCwd: worktree, originalCwdMissing: true })).code, 0);
    assert.equal(directory(), sub, "ExitWorktree prefers the actual restored directory");
    assert.equal((await exit({ originalCwd: repo })).code, 0);
    assert.equal(directory(), repo, "an old ExitWorktree response also overrides stale cwd");
    await hookAt("cwd", sub, "issue41-key");
    const key = textOf(await call(ce, "bridge_auto", { on: true, every_turn: false, thread_id: thread }));
    assert.ok(key.includes(`Tracked: ${repo}.`));
    const keyReview = await call(ce, "bridge_review", { request: "Review after cd src." });
    assert.deepEqual(read().links[keyReview.structuredContent.id].reqPaths.map((p) => p.path), [repo]);
    await approve(keyReview.structuredContent.id);
    await call(ce, "bridge_auto", { on: false });

    const moved = await connect("claude", { CLAUDE_CODE_SESSION_ID: session, CLAUDE_PROJECT_DIR: external });
    try {
      const changed = await call(moved, "bridge_review", { reviewer: "openai", thread_id: thread, request: "Review after changing projects." });
      const movedRequest = await deliveredTo(thread, /Review after changing projects/);
      assert.ok(movedRequest.includes(`${external} (git:`));
      await approve(changed.structuredContent.id);
      await hookAt("start", external, "issue41-moved", undefined, { CLAUDE_PROJECT_DIR: external });
      const tracked = textOf(await call(moved, "bridge_auto", { on: true, every_turn: true, thread_id: thread }));
      assert.ok(tracked.includes(`Tracked: ${external}.`));
      await call(moved, "bridge_auto", { on: false });
    } finally {
      await moved.close();
    }

    // A session rooted outside Git can still review edits in a Git checkout it enters.
    const plain = path.join(dir, "plain-project");
    fs.mkdirSync(plain);
    const plainSession = "claude-worktree-plain";
    const plainChat = await connect("claude", { CLAUDE_CODE_SESSION_ID: plainSession, CLAUDE_PROJECT_DIR: plain });
    const plainHook = (event, cwd, turn) => runHook("claude", event, {
      session_id: plainSession, cwd, prompt_id: turn, prompt: "Edit the checkout.", last_assistant_message: "Edited.",
    }, { CLAUDE_PROJECT_DIR: plain });
    try {
      await plainHook("start", plain, "issue41-plain");
      await call(plainChat, "bridge_auto", { on: true, every_turn: true, thread_id: thread });
      await plainHook("prompt", plain, "issue41-plain");
      await plainHook("cwd", external, "issue41-plain");
      fs.appendFileSync(externalFile, "edit from non-Git origin\n");
      await plainHook("stop", external, "issue41-plain");
      const entered = await turnReview("issue41-plain");
      assert.deepEqual(entered.paths, [external]);
      assert.doesNotMatch(entered.body, /relationship to the project could not be checked/);
      await approve(entered.link.id);

      await plainHook("prompt", external, "issue41-plain-stay");
      fs.appendFileSync(externalFile, "one more edit\n");
      await plainHook("stop", external, "issue41-plain-stay");
      const stayedInGit = await turnReview("issue41-plain-stay");
      assert.deepEqual(stayedInGit.paths, [external]);
      assert.match(stayedInGit.body, /Edited untracked files/);
      await approve(stayedInGit.link.id);
      await call(plainChat, "bridge_auto", { on: false });
    } finally {
      await plainChat.close();
    }

    // The project folder changes while a turn runs: that turn's records stay,
    // so its work before the change is reviewed. A record of another turn, or
    // one with no turn id, isn't carried into the new project.
    const moveSession = "claude-worktree-project-move";
    const moveChat = await connect("claude", { CLAUDE_CODE_SESSION_ID: moveSession, CLAUDE_PROJECT_DIR: repo });
    const moveHook = (event, cwd, project, turn) => runHook("claude", event, {
      session_id: moveSession, cwd, ...(turn && { prompt_id: turn }), prompt: "Edit.", last_assistant_message: "Edited.",
    }, { CLAUDE_PROJECT_DIR: project });
    try {
      await moveHook("start", repo, repo);
      await call(moveChat, "bridge_auto", { on: true, every_turn: true, thread_id: thread });
      await moveHook("prompt", repo, repo, "issue41-move");
      fs.appendFileSync(file, "// edit before the project moved\n");
      await moveHook("cwd", worktree, worktree, "issue41-move");
      await moveHook("stop", worktree, worktree, "issue41-move");
      const within = await turnReview("issue41-move");
      assert.ok(within.paths.includes(repo), "the turn's work before the project moved is reviewed");
      assert.match(within.body, /parser\.js/);
      await approve(within.link.id);

      // the record the last Stop left has no turn id, nor has this turn
      fs.appendFileSync(path.join(worktree, "parser.js"), "// edited between turns\n");
      await moveHook("stop", repo, repo);
      const noIds = await deliveredTo(thread, /Automatic review of a turn of Claude Code session claude-worktree-project-move, sent/, 100);
      const noIdsLink = read().links[noIds.match(/Review request m\d+ \(link (L\d+)\)/)[1]];
      assert.ok(!(noIdsLink.reqPaths ?? []).some((p) => p.path === worktree), "a record without a turn id isn't carried over");
      await approve(noIdsLink.id);

      // a turn that never reached its end left its record; the next turn moves
      await moveHook("prompt", repo, repo, "issue41-left");
      fs.appendFileSync(file, "// edit in a turn that never ended\n");
      await moveHook("stop", worktree, worktree, "issue41-next");
      const next = await turnReview("issue41-next");
      assert.ok(!next.paths.includes(repo), "another turn's record isn't carried over");
      await approve(next.link.id);
      await call(moveChat, "bridge_auto", { on: false });
    } finally {
      await moveChat.close();
    }

    // Claude on Windows gives hooks the project folder as C:/..., and the
    // bridge keeps its approvals under C:\...: the same folder, so an
    // approved project that didn't change isn't listed again (a resumed
    // session takes its project from that variable)
    const slashSession = "claude-worktree-slashes";
    const slashed = repo.split(path.sep).join("/");
    const slashChat = await connect("claude", { CLAUDE_CODE_SESSION_ID: slashSession, CLAUDE_PROJECT_DIR: slashed });
    const slashHook = (event, turn) => runHook("claude", event, {
      session_id: slashSession, cwd: repo, source: "resume", ...(turn && { prompt_id: turn }), prompt: "Edit.", last_assistant_message: "Edited.",
    }, { CLAUDE_PROJECT_DIR: slashed });
    try {
      await slashHook("start");
      await call(slashChat, "bridge_auto", { on: true, every_turn: true, thread_id: thread });
      await slashHook("prompt", "issue41-slash-a");
      fs.appendFileSync(file, "// edit under a project folder written with slashes\n");
      await slashHook("stop", "issue41-slash-a");
      const first = await turnReview("issue41-slash-a");
      assert.deepEqual(first.paths, [repo]);
      await approve(first.link.id);
      await slashHook("prompt", "issue41-slash-b");
      await slashHook("stop", "issue41-slash-b");
      const second = await turnReview("issue41-slash-b");
      assert.deepEqual(second.paths, [], "the approved project that didn't change isn't listed again");
      await approve(second.link.id);
      await call(slashChat, "bridge_auto", { on: false });
    } finally {
      await slashChat.close();
    }

    const scopedSession = "claude-worktree-subfolder";
    const subChat = await connect("claude", { CLAUDE_CODE_SESSION_ID: scopedSession, CLAUDE_PROJECT_DIR: sub });
    try {
      const nested = path.join(sub, "nested");
      fs.mkdirSync(nested);
      await runHook("claude", "start", { session_id: scopedSession, cwd: sub });
      const start = textOf(await call(subChat, "bridge_auto", { on: true, every_turn: true, thread_id: thread }));
      assert.ok(start.includes(`Tracked: ${sub}.`));
      await runHook("claude", "prompt", { session_id: scopedSession, cwd: sub, prompt_id: "issue41-subfolder", prompt: "Edit the subproject only." });
      fs.writeFileSync(path.join(sub, "local.txt"), "subproject edit\n");
      fs.appendFileSync(file, "// outside the subproject\n");
      await runHook("claude", "stop", { session_id: scopedSession, cwd: nested, prompt_id: "issue41-subfolder", last_assistant_message: "Subproject changed." });
      const subReview = await turnReview("issue41-subfolder");
      assert.deepEqual(subReview.paths, [sub]);
      assert.doesNotMatch(subReview.body, /parser\.js/);
      await approve(subReview.link.id);
      await call(subChat, "bridge_auto", { on: false });
    } finally {
      await subChat.close();
    }
    console.log("5l Claude worktrees: captured scope survives a queue, old paths and unchanged approvals stay out, return reviews the full diff after a new edit, MCP follows the worktree");
  } finally {
    fs.writeFileSync(file, original);
    await ce.close();
    if (fs.existsSync(worktree)) git("worktree", "remove", "--force", worktree);
  }
}

await done();
