// Verdict and round rules shared by all reviewer transports.
import { sameEndpoint } from "./common.mjs";
import { reviewerOf } from "./auto.mjs";

export const DECISIONS = ["approved", "changes_requested"];
// Emergency stop for two agents stuck in a fix loop: rounds in a row without
// approval. The requester is told to ask the user well before this.
export const maxRounds = () => {
  const n = Number(process.env.AGENT_REVIEW_BRIDGE_MAX_ROUNDS);
  return Number.isInteger(n) && n > 0 ? n : 6; // a typo mustn't turn the stop off
};
// After this many [CHANGES REQUESTED] in a row the requester asks the user
// instead of another round (an instruction, not a refusal: the user may want
// more); auto mode reviewing every turn stops its loop there
export const SOFT_STOP = 3;

export function validateDecision(decision, blocking) {
  if (!DECISIONS.includes(decision)) throw new Error(`decision must be one of ${DECISIONS.join("|")}`);
  if (decision === "approved" && blocking.length) throw new Error("an approval can't have must-fix items; put real problems not worth another round in should_fix and minor points in nits, or request changes");
  if (decision === "changes_requested" && !blocking.length) throw new Error("changes requested needs at least one must-fix item; if only should_fix items or nits are left, approve");
}

// [CHANGES REQUESTED] in a row before this round of a review: kept on each
// round that ended with a verdict (a group's on its first link); a round
// with no answer adds none, so its retry carries the count on; a round saved
// by an older version without it counts by its verdict
export function rejectionsBefore(links, link) {
  const prev = link.roundOf && links[link.roundOf];
  if (!prev) return 0;
  if (prev.rejections != null) return prev.rejections;
  // a failed round, or one from before the count was kept: its verdict
  const verdict = prev.group ? prev.groupDecision : prev.decision;
  return rejectionsBefore(links, prev) + (verdict === "changes_requested" ? 1 : 0);
}

// The next round, or a retry of a round that got no answer (it keeps its
// number: a failure isn't a verdict and doesn't count toward the cap)
export function nextRound(prev) {
  const retry = prev.decision === "failed";
  return { retry, round: retry ? (prev.round ?? 1) : (prev.round ?? 1) + 1 };
}

export function groupDecision(members) {
  if (members.some((member) => member.active)) return null;
  if (members.every((member) => member.decision === "approved")) return "approved";
  if (members.some((member) => member.decision === "changes_requested")) return "changes_requested";
  return "failed";
}

export function roundLimits(decision, round, rejections) {
  return {
    lastRound: decision === "changes_requested" && round >= maxRounds(),
    softStop: decision === "changes_requested" && rejections >= SOFT_STOP && rejections,
  };
}

// Pending slots and duplicate chats cannot count toward a roster's approval.
export function coversReviewerRoster(entry, advisors) {
  const required = [reviewerOf(entry), ...entry.extra.map((slot) => slot.endpoint)];
  const distinct = required.every((reviewer, index) =>
    reviewer && required.findIndex((other) => sameEndpoint(other, reviewer)) === index,
  );
  return distinct && required.every((reviewer) => advisors.some((advisor) => sameEndpoint(advisor, reviewer)));
}
