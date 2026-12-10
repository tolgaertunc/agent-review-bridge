import assert from "node:assert/strict";
import { coversReviewerRoster, groupDecision, nextRound, rejectionsBefore, roundLimits, validateDecision } from "../src/review-policy.mjs";

const approved = { decision: "approved" };
const blocked = { decision: "changes_requested" };
const failed = { decision: "failed" };
const pending = { active: true };
for (const [left, right, expected] of [
  [approved, approved, "approved"],
  [approved, failed, "failed"],
  [blocked, failed, "changes_requested"],
  [approved, blocked, "changes_requested"],
  [blocked, pending, null],
  [failed, pending, null],
]) {
  assert.equal(groupDecision([left, right]), expected);
  assert.equal(groupDecision([right, left]), expected);
}

const first = { app: "openai", id: "shared" };
const second = { app: "claude", id: "shared" };
const roster = (endpoint) => ({ thread: first.id, extra: [{ endpoint }] });
assert.equal(coversReviewerRoster(roster(second), [second, first]), true);
assert.equal(coversReviewerRoster(roster(second), [first]), false);
assert.equal(coversReviewerRoster(roster({ ...first }), [first, first]), false);
assert.equal(coversReviewerRoster(roster(null), [first, second]), false);

assert.throws(() => validateDecision("approved", [{}]), /must-fix/);
assert.throws(() => validateDecision("changes_requested", []), /must-fix/);
assert.throws(() => validateDecision("failed", []), /decision must be/);
validateDecision("approved", []);
validateDecision("changes_requested", [{}]);

// Older saved rounds do not have a cached rejection count. A group's lead
// can itself approve even when the combined verdict was changes requested.
const links = {
  L1: { ...approved, group: "L1", groupDecision: "changes_requested" },
  L2: { ...failed, roundOf: "L1" },
};
assert.equal(rejectionsBefore(links, { roundOf: "L2" }), 1);
assert.deepEqual(nextRound(links.L2), { retry: true, round: 1 });
assert.deepEqual(nextRound({ ...blocked, round: 2 }), { retry: false, round: 3 });
process.env.AGENT_REVIEW_BRIDGE_MAX_ROUNDS = "4";
assert.deepEqual(roundLimits("changes_requested", 3, 3), { softStop: 3, lastRound: false });
assert.deepEqual(roundLimits("changes_requested", 4, 3), { softStop: 3, lastRound: true });
assert.deepEqual(roundLimits("approved", 4, 3), { softStop: false, lastRound: false });
console.log("Review policy: group verdicts, complete rosters, blocking findings, retries and round limits");
