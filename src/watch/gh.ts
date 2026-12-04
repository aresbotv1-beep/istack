import { execFile } from "node:child_process";
import { ISTACK_CI_CHECKS } from "../ci-checks.js";
import type { CheckState, Conversation, PrSnapshot } from "./decide.js";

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

const AGENT_HEADER = /^\s*>\s*\*\*agent:\s*[^*\n]+\*\*/;

export function isAgentComment(body: string): boolean {
  return AGENT_HEADER.test(body);
}

/** One query for everything the watcher reads. First pages only; `truncated` says when more exist. */
export const SNAPSHOT_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    autoMergeAllowed
    pullRequest(number: $number) {
      number url state mergeable headRefOid baseRefName
      autoMergeRequest { enabledAt }
      mergeQueueEntry { state }
      baseRef {
        branchProtectionRule { requiresStatusChecks requiredStatusCheckContexts }
        refUpdateRule { requiredStatusCheckContexts }
        rules(first: 100) {
          pageInfo { hasNextPage }
          nodes { parameters { ... on RequiredStatusChecksParameters {
            requiredStatusChecks { context }
          } } }
        }
      }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100) {
        pageInfo { hasNextPage }
        nodes {
          __typename
          ... on CheckRun {
            name status conclusion
            checkSuite { workflowRun { databaseId event workflow { databaseId } } }
          }
          ... on StatusContext { context state }
        }
      } } } } }
      reviewThreads(first: 100) {
        pageInfo { hasNextPage }
        nodes { id isResolved comments(first: 50) { pageInfo { hasNextPage } nodes { author { login } body url } } }
      }
      comments(first: 100) {
        pageInfo { hasNextPage }
        nodes { id author { login } body url createdAt }
      }
      reviews(first: 100) {
        pageInfo { hasNextPage }
        nodes { id author { login } state body url submittedAt }
      }
    }
  }
}`;

export type SnapshotResult = { ok: true; snapshot: PrSnapshot } | { ok: false; error: string };

/** Read a PR and, when needed, the Actions runs associated with its head. */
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
  const pr = json.data?.repository?.pullRequest;
  if (!pr) {
    return { ok: false, error: `no PR #${input.number} in ${input.repo}` };
  }
  const commit = pr.commits.nodes[0]?.commit;
  const checks = commit?.oid === pr.headRefOid ? commit.statusCheckRollup?.contexts.nodes : [];
  const runs = new Set<number>();
  if (pr.state === "OPEN" && checks?.some((node) => isPrEvent(workflowRun(node)?.event))) {
    const result = await exec("gh", [
      "api",
      `repos/${input.repo}/actions/runs?head_sha=${encodeURIComponent(pr.headRefOid)}&per_page=100`,
    ]);
    if (result.code !== 0) {
      return {
        ok: false,
        error: `could not verify Actions run ownership: ${result.stderr.trim()}`,
      };
    }
    try {
      const { workflow_runs: workflowRuns } = JSON.parse(result.stdout) as ActionsRuns;
      if (!Array.isArray(workflowRuns)) throw new Error("missing workflow_runs");
      for (const run of workflowRuns) {
        const pull = run.pull_requests?.[0];
        // An ambiguous association cannot identify the PR event that supplied the receipt body.
        if (
          run.head_sha === pr.headRefOid &&
          isPrEvent(run.event) &&
          run.pull_requests?.length === 1 &&
          pull?.number === pr.number &&
          pull.base?.ref === pr.baseRefName
        ) {
          runs.add(run.id);
        }
      }
    } catch (error) {
      return {
        ok: false,
        error: `could not read Actions run ownership: ${(error as Error).message}`,
      };
    }
  }
  return { ok: true, snapshot: snapshotFromGraphql(json, runs) };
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
  author: { login: string } | null;
  body: string;
  url: string;
}
interface ActionsRuns {
  workflow_runs: Array<{
    id: number;
    head_sha: string;
    event: string;
    pull_requests?: Array<{ number: number; base?: { ref: string } }>;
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
        headRefOid: string;
        baseRefName: string;
        autoMergeRequest: object | null;
        mergeQueueEntry: object | null;
        baseRef: {
          branchProtectionRule: {
            requiresStatusChecks: boolean;
            requiredStatusCheckContexts: string[] | null;
          } | null;
          refUpdateRule: { requiredStatusCheckContexts: string[] | null } | null;
          rules: Page<{ parameters: { requiredStatusChecks?: Array<{ context: string }> } | null }>;
        } | null;
        commits: Page<{
          commit: { oid: string; statusCheckRollup: { contexts: Page<CheckNode> } | null };
        }>;
        reviewThreads: Page<{ id: string; isResolved: boolean; comments: Page<Author> }>;
        comments: Page<Author & { id: string; createdAt: string }>;
        reviews: Page<Author & { id: string; state: string; submittedAt: string | null }>;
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
      checkSuite: {
        workflowRun: WorkflowRun | null;
      } | null;
    }
  | { __typename: "StatusContext"; context: string; state: string };

const FAILED = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "STALE",
]);

function workflowRun(node: CheckNode): WorkflowRun | null | undefined {
  return node.__typename === "CheckRun" ? node.checkSuite?.workflowRun : null;
}

function isPrEvent(event: string | undefined): boolean {
  return event === "pull_request" || event === "pull_request_target";
}

/** Discard unrelated PR runs before replacing older runs for the watched PR. */
function latestChecks(nodes: CheckNode[], prRuns: ReadonlySet<number>): CheckNode[] {
  const latest = new Map<string, { jobs: CheckNode[]; run: number }>();
  const other: CheckNode[] = [];
  for (const node of nodes) {
    const name = node.__typename === "CheckRun" ? node.name : node.context;
    const run = workflowRun(node);
    const isPrRun = isPrEvent(run?.event);
    if (isPrRun || ISTACK_CI_CHECKS.some((check) => check === name)) {
      if (!isPrRun || run?.databaseId == null || !prRuns.has(run.databaseId)) continue;
    }
    if (run?.databaseId == null || run.workflow?.databaseId == null) {
      other.push(node);
      continue;
    }
    const key = `${run.workflow.databaseId}/${isPrRun ? "pr" : "commit"}/${name}`;
    const prior = latest.get(key);
    if (!prior || run.databaseId > prior.run) {
      latest.set(key, { jobs: [node], run: run.databaseId });
    } else if (run.databaseId === prior.run) {
      // Matrix legs can share a check name even though they are distinct jobs.
      prior.jobs.push(node);
    }
  }
  return [...other, ...[...latest.values()].flatMap(({ jobs }) => jobs)];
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

/**
 * Pure mapping from the GraphQL response to a snapshot. "Answered" is decided here:
 * a thread is answered when resolved or when its last comment is the agent's; a top-level
 * comment or review is answered when an agent comment comes after it.
 */
export function snapshotFromGraphql(
  json: unknown,
  prRuns: ReadonlySet<number> = new Set(),
): PrSnapshot {
  const repo = (json as Gql).data?.repository;
  const pr = repo?.pullRequest;
  if (!repo || !pr) throw new Error("the GraphQL response has no pull request");
  const commit = pr.commits.nodes[0]?.commit;
  const contexts = (commit?.oid === pr.headRefOid && commit.statusCheckRollup?.contexts) || {
    nodes: [],
  };
  const protection = pr.baseRef?.branchProtectionRule;
  const requiredChecks = [
    ...(protection?.requiresStatusChecks ? (protection.requiredStatusCheckContexts ?? []) : []),
    ...(pr.baseRef?.refUpdateRule?.requiredStatusCheckContexts ?? []),
    ...(pr.baseRef?.rules.nodes.flatMap(
      (rule) => rule.parameters?.requiredStatusChecks?.map(({ context }) => context) ?? [],
    ) ?? []),
  ];
  const login = (a: Author) => a.author?.login ?? "ghost";
  const agentTimes = pr.comments.nodes
    .filter((c) => isAgentComment(c.body))
    .map((c) => c.createdAt);
  const answeredAfter = (time: string | null) => time !== null && agentTimes.some((t) => t > time);

  const conversations: Conversation[] = [];
  for (const thread of pr.reviewThreads.nodes) {
    const first = thread.comments.nodes[0];
    const last = thread.comments.nodes.at(-1);
    if (!first || isAgentComment(first.body)) continue;
    conversations.push({
      id: thread.id,
      kind: "thread",
      author: login(first),
      url: last && !isAgentComment(last.body) ? last.url : first.url,
      excerpt: excerpt(first.body),
      answered: thread.isResolved || (last !== undefined && isAgentComment(last.body)),
    });
  }
  for (const comment of pr.comments.nodes) {
    if (isAgentComment(comment.body)) continue;
    conversations.push({
      id: comment.id,
      kind: "comment",
      author: login(comment),
      url: comment.url,
      excerpt: excerpt(comment.body),
      answered: answeredAfter(comment.createdAt),
    });
  }
  for (const review of pr.reviews.nodes) {
    const actionable = review.state === "CHANGES_REQUESTED" || review.body.trim() !== "";
    if (!actionable || isAgentComment(review.body)) continue;
    conversations.push({
      id: review.id,
      kind: "review",
      author: login(review),
      url: review.url,
      excerpt: excerpt(review.body),
      answered: answeredAfter(review.submittedAt),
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
  return {
    number: pr.number,
    url: pr.url,
    headSha: pr.headRefOid,
    state: pr.state.toLowerCase() as PrSnapshot["state"],
    mergeable: pr.mergeable.toLowerCase() as PrSnapshot["mergeable"],
    checks: latestChecks(contexts.nodes, prRuns).map((node) => ({
      name: node.__typename === "CheckRun" ? node.name : node.context,
      state: checkState(node),
    })),
    requiredChecks,
    conversations,
    autoMerge: pr.autoMergeRequest ? "on" : repo.autoMergeAllowed ? "off" : "disallowed",
    mergeQueue: pr.mergeQueueEntry ? "queued" : "none",
    truncated: pages.some((p) => p.pageInfo?.hasNextPage === true),
  };
}

function excerpt(body: string): string {
  const line = body.trim().split("\n")[0] ?? "";
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}
