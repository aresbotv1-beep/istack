import { ISTACK_CI_CHECKS } from "../ci-checks.js";

export type CheckState = "pending" | "success" | "failure" | "skipped" | "neutral" | "unverified";

export interface NamedCheck {
  name: string;
  state: CheckState;
  appId?: number;
  requiredByGithub?: boolean;
}

export interface RequiredCheck {
  name: string;
  source?: number | "github-reported";
}

export interface Conversation {
  id: string;
  kind: "thread" | "comment" | "review";
  author: string;
  url?: string;
  excerpt: string;
  /** A written reply can address the feedback without clearing a formal change request. */
  needsApproval?: boolean;
  answered: boolean;
}

/** Everything the watcher needs about one PR at one moment. Built by an adapter (see gh.ts). */
export interface PrSnapshot {
  number: number;
  url: string;
  headSha: string;
  state: "open" | "closed" | "merged";
  mergeable: "mergeable" | "conflicting" | "unknown";
  isDraft: boolean;
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  mergeStateStatus:
    | "CLEAN"
    | "HAS_HOOKS"
    | "BLOCKED"
    | "BEHIND"
    | "DIRTY"
    | "DRAFT"
    | "UNKNOWN"
    | "UNSTABLE";
  checks: NamedCheck[];
  requiredChecks: RequiredCheck[];
  /** Other people's and bots' threads, comments and reviews. The agent's own are left out. */
  conversations: Conversation[];
  /** "disallowed" = the repo does not allow auto-merge, which counts as off. */
  autoMerge: "on" | "off" | "disallowed";
  mergeQueue: "queued" | "none";
  /** True when a list was longer than one page and was not read in full. */
  truncated: boolean;
  /** Bot reviews still running (e.g. "Codex review by chatgpt-codex-connector"): wait, don't answer. */
  waitingOn?: string[];
  /** Visual claims in the receipts whose before/after pictures a reader of the body cannot see. */
  unshownPictures?: string[];
}

export interface WatchDecision {
  /** ready: hand the URL to the owner. waiting: nothing to do but wait. blocked: act first. */
  verdict: "ready" | "waiting" | "blocked";
  actions: string[];
  reasons: string[];
  fullStop: { ok: boolean; violations: string[] };
}

/**
 * The full-stop rule: nothing merges without the owner pressing the button. Auto-merge must be
 * off (already off, or not allowed by the repo, is fine) and the PR must not sit in a merge queue.
 * Check it before every push, not only at the end.
 */
export function fullStop(snapshot: PrSnapshot): { ok: boolean; violations: string[] } {
  const violations: string[] = [];
  if (snapshot.autoMerge === "on") violations.push("auto-merge is on");
  if (snapshot.mergeQueue === "queued") violations.push("the PR is in a merge queue");
  return { ok: violations.length === 0, violations };
}

/** Decide what the watcher does next. Pure: the snapshot is the only input. */
export function decide(snapshot: PrSnapshot): WatchDecision {
  const stop = fullStop(snapshot);
  const actions: string[] = [];
  const reasons: string[] = [];

  if (snapshot.state !== "open") {
    return {
      verdict: "blocked",
      actions: [`stop watching: the PR is ${snapshot.state}`],
      reasons: [`PR #${snapshot.number} is ${snapshot.state}`],
      fullStop: stop,
    };
  }
  if (snapshot.autoMerge === "on") {
    actions.push(`disable auto-merge: gh pr merge ${snapshot.number} --disable-auto`);
  }
  if (snapshot.mergeQueue === "queued") {
    actions.push("take the PR out of the merge queue (GraphQL dequeuePullRequest)");
  }
  reasons.push(...stop.violations);

  for (const check of snapshot.checks.filter((c) => c.state === "failure")) {
    actions.push(`fix the failing check: ${check.name}`);
    reasons.push(`${check.name} failed`);
  }
  const required = snapshot.requiredChecks.slice();
  for (const name of ISTACK_CI_CHECKS) {
    if (!required.some((check) => check.name === name && check.source === undefined)) {
      required.push({ name });
    }
  }
  for (const { name, source } of required) {
    const label = typeof source === "number" ? `${name} from GitHub App #${source}` : name;
    const checks = snapshot.checks.filter(
      (check) =>
        check.name === name &&
        (source === "github-reported"
          ? check.requiredByGithub
          : source === undefined || check.appId === source),
    );
    if (checks.length === 0) {
      actions.push(`configure or trigger the required check: ${label}`);
      reasons.push(`${label} is missing on this PR head`);
    }
    for (const check of checks) {
      if (check.state === "unverified") {
        actions.push(`verify the triggering PR and rerun the required check: ${label}`);
        reasons.push(`${label} is missing verified PR metadata`);
      } else if (check.state === "skipped" || check.state === "neutral") {
        actions.push(`rerun the required check: ${label}`);
        reasons.push(`${label} did not pass (${check.state})`);
      }
    }
  }
  for (const c of snapshot.conversations) {
    if (c.needsApproval) {
      actions.push(`request approval on this head from ${c.author}: ${c.url ?? c.id}`);
      reasons.push(`${c.author} requested changes`);
    }
    if (c.answered) continue;
    actions.push(`answer ${c.kind} by ${c.author}: ${c.url ?? c.id}`);
    reasons.push(`${c.kind} by ${c.author} has no written answer`);
    if (c.kind !== "thread") {
      actions.push(
        `as the PR author, put "Answers: ${c.url ?? c.id}" below the agent header, then explain the outcome`,
      );
    }
  }

  for (const unshown of snapshot.unshownPictures ?? []) {
    actions.push(
      `put the before/after pictures in the PR body: gh pr edit ${snapshot.url} --attach './before.png#<claim id> before' --attach './after.png#<claim id> after'`,
    );
    reasons.push(unshown);
  }

  const status = snapshot.mergeStateStatus;
  if (snapshot.isDraft || status === "DRAFT") {
    actions.push("finish the draft and mark it ready for review");
    reasons.push("the PR is a draft");
  }
  if (snapshot.reviewDecision === "CHANGES_REQUESTED") {
    actions.push("resolve the requested changes and seek re-review");
    reasons.push("GitHub reports changes requested");
  } else if (snapshot.reviewDecision === "REVIEW_REQUIRED") {
    actions.push("obtain the required review");
    reasons.push("GitHub requires a review");
  }
  if (snapshot.mergeable === "conflicting" || status === "DIRTY") {
    actions.push("rebase onto the base branch and resolve the conflict");
    reasons.push("the PR has a merge conflict");
  }
  if (status === "BEHIND") {
    actions.push("update the PR branch from its base");
    reasons.push("the PR branch is behind its base");
  }
  // GitHub can report a blocked or unstable merge while checks are still running.
  const pending = snapshot.checks.filter((c) => c.state === "pending").map((c) => c.name);
  if ((status === "BLOCKED" || status === "UNSTABLE") && pending.length === 0) {
    actions.push("check the remaining merge requirements on GitHub");
    reasons.push(`GitHub reports the merge as ${status.toLowerCase()}`);
  }
  if (snapshot.truncated) {
    actions.push(
      "the snapshot was cut at one page; read the rest on GitHub before calling it ready",
    );
    reasons.push("not every comment or check was read");
  }
  if (actions.length > 0) return { verdict: "blocked", actions, reasons, fullStop: stop };

  pending.push(...(snapshot.waitingOn ?? []));
  if (pending.length > 0) reasons.push(`waiting on ${pending.join(", ")}`);
  if (snapshot.mergeable !== "mergeable" || (status !== "CLEAN" && status !== "HAS_HOOKS")) {
    reasons.push("waiting for GitHub to confirm mergeability");
  }
  if (
    snapshot.isDraft !== false ||
    (snapshot.reviewDecision !== null && snapshot.reviewDecision !== "APPROVED")
  ) {
    reasons.push("waiting for GitHub to confirm draft and review status");
  }
  if (reasons.length > 0) return { verdict: "waiting", actions: [], reasons, fullStop: stop };

  return {
    verdict: "ready",
    actions: [`present ${snapshot.url} to the owner; only the owner merges`],
    reasons: ["checks green, every conversation answered, auto-merge off, not queued"],
    fullStop: stop,
  };
}
