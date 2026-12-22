import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  ISTACK_CI_CHECKS,
  PR_STEP_PREFIX,
  RECEIPT_BODY_STEP_PREFIX,
  VERIFIER_OPT_OUT_STEP,
} from "../ci-checks.js";
import { extractReceipts } from "../receipts/extract.js";
import { unshownPictures } from "../receipts/pictures.js";
import type { CheckState, Conversation, NamedCheck, PrSnapshot, RequiredCheck } from "./decide.js";

export type Exec = (
  file: string,
  args: string[],
) => Promise<{ code: number; stdout: string; stderr: string }>;

/**
 * The first line of every comment an agent posts. It names the agent, because agents often post
 * from the owner's account; the watcher uses it to tell the agent's answers from the owner's words.
 */
export function agentHeader(agent: string): string {
  return `> **agent: ${agent}** — posted on the owner's behalf`;
}

const AGENT_HEADER = /^> \*\*agent: [^*\r\n]+\*\* — posted on the owner's behalf[ \t]*(?:\r?\n|$)/;

export function isAgentComment(body: string): boolean {
  return AGENT_HEADER.test(body);
}

const CODEX_BOT_LOGINS = new Set(["chatgpt-codex-connector", "chatgpt-codex-connector[bot]"]);
const CODEX_SUMMARY_MARKER = /^\s*<!--\s*codex-pull-request-review-summary\s*-->/;
const CODEX_REVIEW_STATE = /<!--\s*codex-review-state:v1\s+(\{[\s\S]*?\})\s*-->/;
const CODEX_TERMINAL_NO_FINDINGS_STATUSES = new Set(["completed", "skipped"]);

type CommentAuthor = { __typename?: string; login: string } | null | undefined;

const isCodexBot = (who: CommentAuthor): boolean =>
  !!who && who.__typename === "Bot" && CODEX_BOT_LOGINS.has(who.login.toLowerCase());

/**
 * The review entries of a genuine Codex summary banner: written by the Codex bot, never edited by
 * anyone else, carrying the summary marker and a parseable `codex-review-state:v1` object. Null
 * for anything else, which the watcher then treats as an ordinary comment.
 */
function codexSummaryEntries(
  author: CommentAuthor,
  body: string,
  editor?: CommentAuthor,
  edited = false,
): Record<string, unknown>[] | null {
  if (!isCodexBot(author)) return null;
  // An edit by anyone but the bot, or by an editor GitHub no longer names, voids the banner.
  if ((edited || editor) && !isCodexBot(editor)) return null;
  if (!CODEX_SUMMARY_MARKER.test(body)) return null;
  const match = CODEX_REVIEW_STATE.exec(body);
  if (!match?.[1]) return null;
  let state: unknown;
  try {
    state = JSON.parse(match[1]);
  } catch {
    return null;
  }
  if (!state || typeof state !== "object" || Array.isArray(state)) return null;
  const entries = Object.values(state as Record<string, unknown>);
  if (entries.length === 0) return null;
  if (entries.some((e) => !e || typeof e !== "object" || Array.isArray(e))) return null;
  const ran = (entries as Record<string, unknown>[]).filter((entry) => !neverRan(entry));
  return ran.length > 0 ? ran : null;
}

/** Codex keeps a slot for each kind of review; one that was never started has every field null. */
const neverRan = (entry: Record<string, unknown>): boolean => {
  const values = Object.values(entry);
  return values.length > 0 && values.every((value) => value === null);
};

/** Security findings are listed under a heading in the banner's text; its flags stay null. */
const CODEX_FINDINGS_HEADING = /^#{2,6}[^\n]*\bfindings\b/im;

const isFinished = (entry: Record<string, unknown>): boolean =>
  typeof entry.status === "string" && CODEX_TERMINAL_NO_FINDINGS_STATUSES.has(entry.status);

/**
 * `chatgpt-codex-connector[bot]` posts a status summary banner on PRs even when it found nothing.
 * Treat it as non-actionable only when it is a genuine Codex summary (see codexSummaryEntries),
 * every review in it is finished, none has findings, and at least one completed clean.
 */
export function isZeroFindingCodexSummary(
  author: CommentAuthor,
  body: string,
  editor?: CommentAuthor,
  edited = false,
): boolean {
  const entries = codexSummaryEntries(author, body, editor, edited);
  if (!entries || CODEX_FINDINGS_HEADING.test(body)) return false;
  let sawCompletedClean = false;
  for (const entry of entries) {
    // Every review must say it is finished; a missing status could still be running.
    if (!isFinished(entry)) return false;
    const hasAny = entry.has_any_findings;
    const hasUnresolved = entry.has_unresolved_findings;
    if (hasAny !== false && hasAny !== null) return false;
    if (hasUnresolved !== false && hasUnresolved !== null && hasUnresolved !== undefined) {
      return false;
    }
    if (hasAny === false && entry.status === "completed") sawCompletedClean = true;
  }
  return sawCompletedClean;
}

/** Statuses Codex reports while a review is still going. A missing status counts as running. */
const CODEX_ACTIVE_STATUSES = new Set(["queued", "pending", "in_progress", "running"]);

const isActive = (entry: Record<string, unknown>): boolean =>
  entry.status === undefined ||
  entry.status === null ||
  (typeof entry.status === "string" && CODEX_ACTIVE_STATUSES.has(entry.status));

/**
 * What a genuine Codex summary asks of the watcher: `running` when a review is still going (wait),
 * `needsAnswer` when a review reported findings or ended in any other way, such as failed
 * (answer it). Null when the comment is not a genuine Codex summary.
 */
export function codexSummaryStatus(
  author: CommentAuthor,
  body: string,
  editor?: CommentAuthor,
  edited = false,
): { running: boolean; needsAnswer: boolean } | null {
  const entries = codexSummaryEntries(author, body, editor, edited);
  if (!entries) return null;
  return {
    running: entries.some(isActive),
    needsAnswer:
      CODEX_FINDINGS_HEADING.test(body) ||
      entries.some(
        (entry) =>
          entry.has_any_findings === true ||
          entry.has_unresolved_findings === true ||
          (!isActive(entry) && !isFinished(entry)),
      ),
  };
}

/** One query for everything the watcher reads. First pages only; `truncated` says when more exist. */
export const SNAPSHOT_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    autoMergeAllowed
    pullRequest(number: $number) {
      number url state mergeable headRefOid baseRefName body
      author { login } isDraft reviewDecision mergeStateStatus
      autoMergeRequest { enabledAt }
      mergeQueueEntry { state }
      baseRef {
        branchProtectionRule {
          requiresStatusChecks requiredStatusCheckContexts
          requiredStatusChecks { context app { databaseId } }
        }
        refUpdateRule { requiredStatusCheckContexts }
        rules(first: 100) {
          pageInfo { hasNextPage }
          nodes { parameters { ... on RequiredStatusChecksParameters {
            requiredStatusChecks { context integrationId }
          } } }
        }
      }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100) {
        pageInfo { hasNextPage }
        nodes {
          __typename
          ... on CheckRun {
            name status conclusion
            isRequired(pullRequestNumber: $number)
            steps(first: 5) { nodes { name } }
            checkSuite {
              app { slug databaseId }
              workflowRun { databaseId event workflow { databaseId } }
            }
          }
          ... on StatusContext { context state isRequired(pullRequestNumber: $number) }
        }
      } } } } }
      reviewThreads(first: 100) {
        pageInfo { hasNextPage }
        nodes { id isResolved comments(first: 50) { pageInfo { hasNextPage } nodes { author { login } editor { login } createdAt lastEditedAt body url } } }
      }
      comments(first: 100) {
        pageInfo { hasNextPage }
        nodes { id author { __typename login } editor { __typename login } body url createdAt lastEditedAt }
      }
      reviews(first: 100) {
        pageInfo { hasNextPage }
        nodes { id author { login } editor { login } state body url submittedAt lastEditedAt commit { oid } }
      }
    }
  }
}`;

export type SnapshotResult = { ok: true; snapshot: PrSnapshot } | { ok: false; error: string };

/** Read a PR through GitHub, including the recorded steps for Actions jobs. */
export async function ghSnapshot(input: {
  repo: string;
  number: number;
  exec?: Exec;
}): Promise<SnapshotResult> {
  const match = /^([\w.-]+)\/([\w.-]+)$/.exec(input.repo);
  if (!match) return { ok: false, error: `repo must look like owner/name, got "${input.repo}"` };
  const exec = input.exec ?? execGh;
  const args = [
    "api",
    "graphql",
    "-f",
    `query=${SNAPSHOT_QUERY}`,
    "-F",
    `owner=${match[1]}`,
    "-F",
    `name=${match[2]}`,
    "-F",
    `number=${input.number}`,
  ];
  const result = await exec("gh", args);
  if (result.code !== 0) {
    return { ok: false, error: `gh exited ${result.code}: ${result.stderr.trim()}` };
  }
  let json: Gql;
  try {
    json = JSON.parse(result.stdout) as Gql;
  } catch (error) {
    return { ok: false, error: `gh returned non-JSON: ${(error as Error).message}` };
  }
  if (json.errors?.length) {
    return { ok: false, error: json.errors.map((e) => e.message).join("; ") };
  }
  if (!json.data?.repository?.pullRequest) {
    return { ok: false, error: `no PR #${input.number} in ${input.repo}` };
  }
  return { ok: true, snapshot: snapshotFromGraphql(json) };
}

const execGh: Exec = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || error?.message || "") });
    });
  });

interface Page<T> {
  pageInfo?: { hasNextPage: boolean };
  nodes: T[];
}
interface Author {
  editor?: CommentAuthor;
  lastEditedAt?: string | null;
  author: { __typename?: string; login: string } | null;
  body: string;
  url: string;
}

interface BaseRef {
  branchProtectionRule: {
    requiresStatusChecks: boolean;
    requiredStatusCheckContexts: string[] | null;
    requiredStatusChecks: Array<{
      context: string;
      app: { databaseId: number | null } | null;
    }> | null;
  } | null;
  refUpdateRule: { requiredStatusCheckContexts: string[] | null } | null;
  rules: Page<{
    parameters: {
      requiredStatusChecks?: Array<{ context: string; integrationId: number | null }>;
    } | null;
  }>;
}
interface Gql {
  errors?: Array<{ message: string }>;
  data?: {
    repository?: {
      autoMergeAllowed: boolean;
      pullRequest?: {
        number: number;
        url: string;
        state: "OPEN" | "CLOSED" | "MERGED";
        mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
        author: CommentAuthor;
        isDraft: boolean;
        reviewDecision: PrSnapshot["reviewDecision"];
        mergeStateStatus: PrSnapshot["mergeStateStatus"];
        headRefOid: string;
        baseRefName: string;
        body: string | null;
        autoMergeRequest: object | null;
        mergeQueueEntry: object | null;
        baseRef: BaseRef | null;
        commits: Page<{
          commit: { oid: string; statusCheckRollup: { contexts: Page<CheckNode> } | null };
        }>;
        reviewThreads: Page<{
          id: string;
          isResolved: boolean;
          comments: Page<Author & { createdAt: string }>;
        }>;
        comments: Page<Author & { id: string; createdAt: string }>;
        reviews: Page<
          Author & {
            id: string;
            state: string;
            submittedAt: string | null;
            commit: { oid: string } | null;
          }
        >;
      };
    };
  };
}
interface WorkflowRun {
  databaseId: number | null;
  event: string;
  workflow: { databaseId: number | null } | null;
}

type CheckNode =
  | {
      __typename: "CheckRun";
      name: string;
      status: string;
      conclusion: string | null;
      isRequired: boolean;
      steps: { nodes?: Array<{ name: string } | null> | null } | null;
      checkSuite: {
        app: { slug: string; databaseId: number | null } | null;
        workflowRun: WorkflowRun | null;
      } | null;
    }
  | { __typename: "StatusContext"; context: string; state: string; isRequired: boolean };

const FAILED = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "STALE",
]);

const ISTACK_PR_JOBS = new Set<string>([...ISTACK_CI_CHECKS, "istack/receipts-verified"]);

type JobGroup = { jobs: NamedCheck[]; run: number };

function requiredChecks(base: BaseRef | null): RequiredCheck[] {
  const protection = base?.branchProtectionRule;
  const classic = protection?.requiresStatusChecks ? protection : undefined;
  const hiddenContexts = new Set([
    ...(classic?.requiredStatusCheckContexts ?? []),
    ...(base?.refUpdateRule?.requiredStatusCheckContexts ?? []),
  ]);
  const requirements: RequiredCheck[] = [];
  for (const { context, app } of classic?.requiredStatusChecks ?? []) {
    hiddenContexts.delete(context);
    requirements.push({
      name: context,
      source: app ? (app.databaseId ?? "github-reported") : undefined,
    });
  }
  for (const name of hiddenContexts) {
    // Non-admin tokens may see the context name without the configured GitHub App.
    requirements.push({ name, source: "github-reported" });
  }
  for (const rule of base?.rules.nodes ?? []) {
    for (const { context, integrationId } of rule.parameters?.requiredStatusChecks ?? []) {
      const source = integrationId != null && integrationId > 0 ? integrationId : undefined;
      if (!requirements.some((check) => check.name === context && check.source === source)) {
        requirements.push({ name: context, source });
      }
    }
  }
  return requirements;
}

function latestChecks(
  nodes: CheckNode[],
  prStepName: string,
  receiptBodyStep: string,
): NamedCheck[] {
  const recorded = new Map<string, JobGroup>();
  const unrecorded = new Map<string, JobGroup>();
  const other: NamedCheck[] = [];
  for (const node of nodes) {
    const appId = node.__typename === "CheckRun" ? node.checkSuite?.app?.databaseId : undefined;
    const check: NamedCheck = {
      name: node.__typename === "CheckRun" ? node.name : node.context,
      state: checkState(node),
      ...(appId == null ? {} : { appId }),
      ...(node.isRequired ? { requiredByGithub: true } : {}),
    };
    const { name } = check;
    if (!ISTACK_PR_JOBS.has(name)) {
      other.push(check);
      continue;
    }
    if (node.__typename !== "CheckRun" || node.checkSuite?.app?.slug !== "github-actions") continue;
    const run = node.checkSuite.workflowRun;
    if (
      run?.event !== "pull_request" ||
      run.databaseId == null ||
      run.workflow?.databaseId == null
    ) {
      continue;
    }
    const markers =
      node.steps?.nodes?.filter((step) => step?.name.startsWith(PR_STEP_PREFIX)) ?? [];
    const matchesPr = markers.some((step) => step?.name === prStepName);
    if (markers.length > 0 && !matchesPr) continue;
    const identified = matchesPr && markers.length === 1;
    if (!identified && (check.state === "success" || check.state === "neutral")) {
      check.state = "unverified";
    }
    if (
      name === "istack/receipts-verified" &&
      check.state === "success" &&
      node.steps?.nodes?.some((step) => step?.name === VERIFIER_OPT_OUT_STEP)
    ) {
      check.state = "skipped";
    }
    if (name === "istack/receipts" && check.state === "success") {
      const bodies = node.steps?.nodes?.filter((step) =>
        step?.name.startsWith(RECEIPT_BODY_STEP_PREFIX),
      );
      const digest = bodies?.[0]?.name.slice(RECEIPT_BODY_STEP_PREFIX.length);
      if (bodies?.length !== 1 || !/^[0-9a-f]{64}$/.test(digest ?? "")) {
        check.state = "unverified";
      } else if (bodies[0]?.name !== receiptBodyStep) {
        // GitHub can report an old body result before it publishes the edit-triggered run.
        check.state = "pending";
      }
    }
    const key = `${run.workflow.databaseId}/${name}`;
    const groups = identified ? recorded : unrecorded;
    const prior = groups.get(key);
    if (!prior || run.databaseId > prior.run) {
      groups.set(key, { jobs: [check], run: run.databaseId });
    } else if (run.databaseId === prior.run) {
      // Matrix legs can share a check name even though they are distinct jobs.
      prior.jobs.push(check);
    }
  }
  // A queued job may have no steps yet. It can delay handoff but cannot replace a known result.
  const unresolved = [...unrecorded].flatMap(([key, group]) =>
    group.run >= (recorded.get(key)?.run ?? 0) ? group.jobs : [],
  );
  return [...other, ...[...recorded.values()].flatMap(({ jobs }) => jobs), ...unresolved];
}

function checkState(node: CheckNode): CheckState {
  if (node.__typename === "StatusContext") {
    if (node.state === "SUCCESS") return "success";
    if (node.state === "FAILURE" || node.state === "ERROR") return "failure";
    return "pending";
  }
  if (node.status !== "COMPLETED") return "pending";
  if (node.conclusion === "SUCCESS") return "success";
  if (node.conclusion === "SKIPPED") return "skipped";
  if (node.conclusion === "NEUTRAL") return "neutral";
  if (node.conclusion && FAILED.has(node.conclusion)) return "failure";
  return "pending";
}

function hasExplanation(text: string): boolean {
  return text
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .split(/\r?\n/)
    .some((line) => line.trim() !== "" && !/^\s*answers\s*:/i.test(line));
}

/** Only leading, standalone references count. Examples quoted in the explanation do not. */
function answerTargets(body: string): string[] {
  const lines = body.replace(AGENT_HEADER, "").trim().split(/\r?\n/);
  const targets: string[] = [];
  for (const [index, line] of lines.entries()) {
    const match = /^Answers:[ \t]+(\S+)[ \t]*$/.exec(line);
    if (match?.[1]) targets.push(match[1]);
    else if (line.trim()) return hasExplanation(lines.slice(index).join("\n")) ? targets : [];
  }
  // A list of references without a written explanation is not an answer.
  return [];
}

/** Map one GitHub response without inferring replies from the order of unrelated comments. */
export function snapshotFromGraphql(json: unknown): PrSnapshot {
  const repo = (json as Gql).data?.repository;
  const pr = repo?.pullRequest;
  if (!repo || !pr) throw new Error("the GraphQL response has no pull request");
  const commit = pr.commits.nodes[0]?.commit;
  const contexts = (commit?.oid === pr.headRefOid && commit.statusCheckRollup?.contexts) || {
    nodes: [],
  };
  const login = (a: Author) => a.author?.login ?? "ghost";
  const author = pr.author?.login;
  const fromAgent = (c: Author) =>
    !!author &&
    c.author?.login === author &&
    (!(c.lastEditedAt || c.editor) || c.editor?.login === author) &&
    isAgentComment(c.body);

  // Top-level comments have no reply relation. Index explicit answers by exact URL or node ID.
  const answers = new Map<string, number>();
  for (const comment of pr.comments.nodes) {
    if (!fromAgent(comment)) continue;
    for (const target of answerTargets(comment.body)) {
      const time = Date.parse(comment.createdAt);
      if (time > (answers.get(target) ?? 0)) answers.set(target, time);
    }
  }
  const answered = (item: Author & { id: string }, created: string | null) => {
    if (!created) return false;
    const time = Date.parse(item.lastEditedAt ?? created);
    return [item.id, item.url].some((key) => (answers.get(key) ?? 0) > time);
  };

  const conversations: Conversation[] = [];
  for (const thread of pr.reviewThreads.nodes) {
    const feedback = thread.comments.nodes.findLast((c) => !fromAgent(c));
    const last = thread.comments.nodes.at(-1);
    if (!feedback || !last) continue;
    conversations.push({
      id: thread.id,
      kind: "thread",
      author: login(feedback),
      url: feedback.url,
      excerpt: excerpt(feedback.body),
      answered:
        thread.isResolved ||
        (fromAgent(last) &&
          hasExplanation(last.body.replace(AGENT_HEADER, "")) &&
          thread.comments.nodes.every(
            (c) =>
              fromAgent(c) ||
              !c.lastEditedAt ||
              Date.parse(last.createdAt) > Date.parse(c.lastEditedAt),
          )),
    });
  }
  const waitingOn: string[] = [];
  for (const comment of pr.comments.nodes) {
    if (fromAgent(comment)) continue;
    const edited = !!comment.lastEditedAt;
    if (isZeroFindingCodexSummary(comment.author, comment.body, comment.editor, edited)) continue;
    // A review still running is something to wait for; no written answer can clear it. A finding
    // already reported, or a review that failed, still needs its answer meanwhile.
    const codex = codexSummaryStatus(comment.author, comment.body, comment.editor, edited);
    if (codex?.running) waitingOn.push(`Codex review by ${login(comment)}`);
    if (codex?.running && !codex.needsAnswer) continue;
    conversations.push({
      id: comment.id,
      kind: "comment",
      author: login(comment),
      url: comment.url,
      excerpt: excerpt(comment.body),
      // An edited comment (Codex rewrites its banner in place) needs an answer after the edit.
      answered: answered(comment, comment.createdAt),
    });
  }
  for (const review of pr.reviews.nodes) {
    if (review.state === "DISMISSED") continue;
    const requested = review.state === "CHANGES_REQUESTED";
    if (requested) {
      // Unprotected branches can have a null aggregate decision even with an open request.
      const approved = pr.reviews.nodes.some(
        (later) =>
          later.state === "APPROVED" &&
          later.commit?.oid === pr.headRefOid &&
          !!review.author &&
          later.author?.login === review.author.login &&
          !!later.submittedAt &&
          !!review.submittedAt &&
          Date.parse(later.submittedAt) > Date.parse(review.lastEditedAt ?? review.submittedAt),
      );
      if (approved) continue;
    } else if (!review.body.trim() || fromAgent(review)) continue;
    conversations.push({
      id: review.id,
      kind: "review",
      author: login(review),
      url: review.url,
      excerpt: excerpt(review.body),
      answered: answered(review, review.submittedAt),
      ...(requested ? { needsApproval: true } : {}),
    });
  }

  // A thread's own comments are a page too: an unread newest reply must not read as answered.
  const pages = [
    contexts,
    ...(pr.baseRef ? [pr.baseRef.rules] : []),
    pr.reviewThreads,
    pr.comments,
    pr.reviews,
    ...pr.reviewThreads.nodes.map((t) => t.comments),
  ];
  const receipts = extractReceipts(pr.body ?? "");
  const unshown = receipts.ok ? unshownPictures(receipts.receipts, pr.body ?? "") : [];
  return {
    number: pr.number,
    url: pr.url,
    headSha: pr.headRefOid,
    state: pr.state.toLowerCase() as PrSnapshot["state"],
    mergeable: pr.mergeable.toLowerCase() as PrSnapshot["mergeable"],
    isDraft: pr.isDraft,
    reviewDecision: pr.reviewDecision,
    mergeStateStatus: pr.mergeStateStatus,
    checks: latestChecks(
      contexts.nodes,
      `${PR_STEP_PREFIX}${pr.number} base ${pr.baseRefName}`,
      RECEIPT_BODY_STEP_PREFIX +
        createHash("sha256")
          .update(pr.body ?? "")
          .digest("hex"),
    ),
    requiredChecks: requiredChecks(pr.baseRef),
    conversations,
    autoMerge: pr.autoMergeRequest ? "on" : repo.autoMergeAllowed ? "off" : "disallowed",
    mergeQueue: pr.mergeQueueEntry ? "queued" : "none",
    truncated: pages.some((p) => p.pageInfo?.hasNextPage === true),
    ...(waitingOn.length > 0 ? { waitingOn } : {}),
    ...(unshown.length > 0 ? { unshownPictures: unshown } : {}),
  };
}

function excerpt(body: string): string {
  const line = body.trim().split("\n")[0] ?? "";
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}
