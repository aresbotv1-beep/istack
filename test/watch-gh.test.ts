import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decide } from "../src/watch/decide.js";
import {
  agentHeader,
  type Exec,
  ghSnapshot,
  isAgentComment,
  snapshotFromGraphql,
} from "../src/watch/gh.js";

const fixtureText = readFileSync(
  new URL("./fixtures/watch/pr-graphql.json", import.meta.url),
  "utf8",
);
const fixture = () => JSON.parse(fixtureText);
const bodyStep = (body: string) => ({
  name: `iStack receipts body ${createHash("sha256").update(body).digest("hex")}`,
});

describe("agent author header", () => {
  it("round-trips: a header the kit writes is recognised as an agent comment", () => {
    const header = agentHeader("claude-code");
    expect(header).toBe("> **agent: claude-code** — posted on the owner's behalf");
    expect(isAgentComment(`${header}\n\nFixed in abc1234.`)).toBe(true);
    expect(isAgentComment("Fixed, thanks")).toBe(false);
  });
});

describe("snapshotFromGraphql", () => {
  it("maps checks, conversations, auto-merge and the merge queue", () => {
    const snap = snapshotFromGraphql(fixture());
    expect(snap).toMatchObject({
      number: 7,
      url: "https://github.com/acme/app/pull/7",
      headSha: "abc1234def5678abc1234def5678abc1234def56",
      state: "open",
      mergeable: "mergeable",
      isDraft: false,
      reviewDecision: null,
      mergeStateStatus: "CLEAN",
      autoMerge: "off",
      mergeQueue: "none",
      truncated: false,
    });
    expect(snap.checks).toEqual([
      { name: "test", state: "success" },
      { name: "lint", state: "pending" },
      { name: "ci/legacy", state: "success" },
    ]);
    const answered = Object.fromEntries(snap.conversations.map((c) => [c.id, c.answered]));
    expect(answered).toEqual({
      T1: true,
      T2: true,
      T3: false,
      IC1: true,
      IC3: false,
      R1: true,
      R3: false,
    });
    expect(snap.conversations.find((c) => c.id === "T3")).toMatchObject({
      kind: "thread",
      author: "review-bot",
      url: "https://github.com/acme/app/pull/7#discussion_r4",
    });
  });

  it.each([
    ["Starting checks", false, false],
    ["Answers: IC1\nFixed the first issue.", true, false],
    ["Answers: https://github.com/acme/app/pull/7#pullrequestreview-1\nSplit it.", false, true],
    ["Answers: https://github.com/acme/app/pull/7#issuecomment-10\nFixed.", false, false],
    ["Answers: IC1", false, false],
    ["Answers: IC1\nAnswers:R1", false, false],
    ["Answers: IC1\n<!-- hidden\ncomment -->", false, false],
    ["Example\n```\nAnswers: IC1\n```", false, false],
  ] as const)("credits only a written answer to the named item (%s)", (body, comment, review) => {
    const json = fixture();
    const pr = json.data.repository.pullRequest;
    pr.reviews.nodes[0].state = "COMMENTED";
    pr.comments.nodes[1].body = `${agentHeader("test")}\n${body}`;
    const { conversations } = snapshotFromGraphql(json);
    expect(conversations.find((c) => c.id === "IC1")?.answered).toBe(comment);
    expect(conversations.find((c) => c.id === "R1")?.answered).toBe(review);
  });

  it("reads the body for visual claims whose pictures were never uploaded", () => {
    const json = fixture();
    const pr = json.data.repository.pullRequest;
    const picture = (c: string) => ({ sha256: c.repeat(64) });
    const receipts = {
      version: 1,
      head: "abc1234",
      door: { kind: "two-way", blastRadius: "x" },
      claims: [
        {
          id: "C1",
          kind: "visual",
          statement: "s",
          surface: "/",
          before: picture("b"),
          after: picture("a"),
        },
      ],
    };
    const block = `\`\`\`receipts\n${JSON.stringify(receipts)}\n\`\`\``;
    pr.body = `![C1 before](./before.png) ![C1 after](./after.png)\n\n${block}`;
    expect(snapshotFromGraphql(json).unshownPictures).toHaveLength(1);
    pr.body = pr.body.replaceAll("./", "https://github.com/user-attachments/assets/");
    expect(snapshotFromGraphql(json).unshownPictures).toBeUndefined();
  });

  it("keeps another account's agent header as feedback, including inline", () => {
    const json = fixture();
    const pr = json.data.repository.pullRequest;
    pr.comments.nodes[1].author.login = "teammate";
    pr.reviewThreads.nodes[1].comments.nodes[1].author.login = "teammate";
    const { conversations } = snapshotFromGraphql(json);
    expect(conversations.filter((c) => !c.answered).map((c) => c.id)).toEqual(
      expect.arrayContaining(["IC1", "IC2", "T2"]),
    );
  });

  it("rejects a reply edited by another account and reopens edited inline feedback", () => {
    const json = fixture();
    const pr = json.data.repository.pullRequest;
    const reply = pr.comments.nodes[1];
    reply.editor = { login: "other" };
    reply.lastEditedAt = "2026-11-04T12:00:00Z";
    const [original, inline] = pr.reviewThreads.nodes[1].comments.nodes;
    inline.createdAt = "2026-11-04T11:00:00Z";
    original.lastEditedAt = reply.lastEditedAt;
    const { conversations } = snapshotFromGraphql(json);
    expect(conversations.filter((c) => !c.answered).map((c) => c.id)).toEqual(
      expect.arrayContaining(["IC1", "IC2", "T2"]),
    );
  });

  it("requires fresh answers after the original comment or review is edited", () => {
    const json = fixture();
    const pr = json.data.repository.pullRequest;
    pr.comments.nodes[0].lastEditedAt = pr.reviews.nodes[0].lastEditedAt = "2026-11-04T12:00:00Z";
    const { conversations } = snapshotFromGraphql(json);
    expect(conversations.filter((c) => !c.answered).map((c) => c.id)).toEqual(
      expect.arrayContaining(["IC1", "R1"]),
    );
  });

  it("requires dismissal or a later approval by the same reviewer on this head", () => {
    const json = fixture();
    const pr = json.data.repository.pullRequest;
    const [request, approval] = pr.reviews.nodes;
    const blocked = () =>
      decide(snapshotFromGraphql(json)).actions.some((a) => /approval.*teammate/i.test(a));
    approval.commit = { oid: pr.headRefOid };
    expect(blocked()).toBe(true);
    approval.author = request.author;
    approval.commit.oid = "old";
    expect(blocked()).toBe(true);
    approval.commit.oid = pr.headRefOid;
    expect(blocked()).toBe(false);
    approval.state = "COMMENTED";
    expect(blocked()).toBe(true);
    request.state = "DISMISSED";
    expect(blocked()).toBe(false);
  });

  it("reads auto-merge on, a repo that disallows it, and a queued PR", () => {
    const on = fixture();
    on.data.repository.pullRequest.autoMergeRequest = { enabledAt: "2026-11-04T10:00:00Z" };
    expect(snapshotFromGraphql(on).autoMerge).toBe("on");
    const disallowed = fixture();
    disallowed.data.repository.autoMergeAllowed = false;
    expect(snapshotFromGraphql(disallowed).autoMerge).toBe("disallowed");
    const queued = fixture();
    queued.data.repository.pullRequest.mergeQueueEntry = { state: "QUEUED" };
    expect(snapshotFromGraphql(queued).mergeQueue).toBe("queued");
  });

  it("flags a page it did not read in full", () => {
    const more = fixture();
    more.data.repository.pullRequest.comments.pageInfo.hasNextPage = true;
    expect(snapshotFromGraphql(more).truncated).toBe(true);
  });

  // A thread with more comments than the first page: the newest reply may be unread.
  it("flags a review thread whose comments it did not read in full", () => {
    const long = fixture();
    const thread = long.data.repository.pullRequest.reviewThreads.nodes[0] as {
      comments: { pageInfo?: { hasNextPage: boolean } };
    };
    thread.comments.pageInfo = { hasNextPage: true };
    expect(snapshotFromGraphql(long).truncated).toBe(true);
  });

  it("maps failing check conclusions to failure", () => {
    const failing = fixture();
    const nodes =
      failing.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts.nodes;
    nodes[0].conclusion = "TIMED_OUT";
    nodes[2].state = "ERROR";
    const states = snapshotFromGraphql(failing).checks.map((c) => c.state);
    expect(states).toEqual(["failure", "pending", "failure"]);
  });

  it("blocks when an active base-branch rule expects a check that never reports", () => {
    const json = fixture();
    const pr = json.data.repository.pullRequest;
    pr.baseRef = {
      branchProtectionRule: {
        requiresStatusChecks: true,
        requiredStatusCheckContexts: ["security scan"],
      },
      rules: {
        nodes: [{ parameters: { requiredStatusChecks: [{ context: "integration" }] } }],
        pageInfo: { hasNextPage: false },
      },
    };
    const snap = snapshotFromGraphql(json);
    expect(snap.requiredChecks).toEqual([
      { name: "security scan", source: "github-reported" },
      { name: "integration" },
    ]);
    expect(decide(snap).reasons.join("\n")).toMatch(/integration.*missing/i);
  });

  it.each([null, { requiresStatusChecks: true, requiredStatusCheckContexts: null }])(
    "reads classic required checks visible to non-admins (%j)",
    (branchProtectionRule) => {
      const json = fixture();
      json.data.repository.pullRequest.baseRef = {
        branchProtectionRule,
        refUpdateRule: { requiredStatusCheckContexts: ["security scan"] },
        rules: { nodes: [] },
      };
      const snap = snapshotFromGraphql(json);
      expect(snap.requiredChecks).toEqual([{ name: "security scan", source: "github-reported" }]);
      expect(decide(snap).reasons.join("\n")).toMatch(/security scan.*missing/i);
    },
  );

  it.each(["classic protection", "ruleset"])("requires the configured app for %s", (policy) => {
    const json = fixture();
    const pr = json.data.repository.pullRequest;
    pr.baseRef =
      policy === "classic protection"
        ? {
            branchProtectionRule: {
              requiresStatusChecks: true,
              requiredStatusCheckContexts: ["integration"],
              requiredStatusChecks: [{ context: "integration", app: { databaseId: 42 } }],
            },
            refUpdateRule: { requiredStatusCheckContexts: ["integration"] },
            rules: { nodes: [] },
          }
        : {
            rules: {
              nodes: [
                {
                  parameters: {
                    requiredStatusChecks: [{ context: "integration", integrationId: 42 }],
                  },
                },
              ],
            },
          };
    const run = {
      __typename: "CheckRun",
      name: "integration",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      checkSuite: { app: { databaseId: 24 } },
    };
    pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [run];

    expect(decide(snapshotFromGraphql(json)).reasons.join("\n")).toMatch(
      /integration from GitHub App #42 is missing/,
    );
    run.checkSuite.app.databaseId = 42;
    expect(decide(snapshotFromGraphql(json)).reasons.join("\n")).not.toMatch(
      /integration.*missing/,
    );
  });

  it("requires GitHub's confirmation when classic source settings aren't visible", () => {
    const json = fixture();
    const pr = json.data.repository.pullRequest;
    pr.baseRef = {
      branchProtectionRule: null,
      refUpdateRule: { requiredStatusCheckContexts: ["integration"] },
      rules: { nodes: [] },
    };
    const status = {
      __typename: "StatusContext",
      context: "integration",
      state: "SUCCESS",
      isRequired: false,
    };
    pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [status];

    expect(decide(snapshotFromGraphql(json)).reasons.join("\n")).toMatch(/integration.*missing/);
    status.isRequired = true;
    expect(decide(snapshotFromGraphql(json)).reasons.join("\n")).not.toMatch(
      /integration.*missing/,
    );
  });

  it("keeps the newest check for each workflow and job across PR body edits", () => {
    const json = fixture();
    const contexts =
      json.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts;
    const run = (workflow: number, runId: number, conclusion: string) => ({
      __typename: "CheckRun",
      name: "istack/receipts",
      status: "COMPLETED",
      conclusion,
      databaseId: runId + 1,
      steps: { nodes: [{ name: "iStack PR #7 base main" }, bodyStep("")] },
      checkSuite: {
        app: { slug: "github-actions" },
        workflowRun: {
          databaseId: runId,
          event: "pull_request",
          workflow: { databaseId: workflow },
        },
      },
    });
    contexts.nodes = [run(20, 52, "SUCCESS"), run(20, 40, "CANCELLED"), run(21, 45, "FAILURE")];
    expect(snapshotFromGraphql(json).checks).toEqual([
      { name: "istack/receipts", state: "success" },
      { name: "istack/receipts", state: "failure" },
    ]);
  });

  it.each([
    ["FAILURE", "blocked"],
    [null, "waiting"],
  ])("retains a same-named job in the latest workflow run (%s)", (conclusion, verdict) => {
    const json = fixture();
    const pr = json.data.repository.pullRequest;
    pr.reviewThreads.nodes = [];
    pr.comments.nodes = [];
    pr.reviews.nodes = [];
    const job = (name: string, runId: number, jobId: number, result: string | null) => ({
      __typename: "CheckRun",
      name,
      status: result === null ? "IN_PROGRESS" : "COMPLETED",
      conclusion: result,
      databaseId: jobId,
      steps: { nodes: [{ name: "iStack PR #7 base main" }, bodyStep("")] },
      checkSuite: {
        app: { slug: "github-actions" },
        workflowRun: { databaseId: runId, event: "pull_request", workflow: { databaseId: 20 } },
      },
    });
    pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [
      job("istack/quality", 100, 101, conclusion),
      job("istack/quality", 100, 102, "SUCCESS"),
      job("istack/quality", 99, 99, "CANCELLED"),
      job("istack/receipts", 100, 103, "SUCCESS"),
    ];

    expect(decide(snapshotFromGraphql(json)).verdict).toBe(verdict);
  });

  it("does not credit a rollup attached to a different commit", () => {
    const json = fixture();
    json.data.repository.pullRequest.headRefOid = "2222222222222222222222222222222222222222";
    expect(snapshotFromGraphql(json).checks).toEqual([]);
  });

  it("replaces an old optional verifier failure with the watched PR's recorded opt-out", () => {
    const json = fixture();
    const pr = json.data.repository.pullRequest;
    const job = (id: number, conclusion: string, nodes: Array<{ name: string }>) => ({
      __typename: "CheckRun",
      name: "istack/receipts-verified",
      status: "COMPLETED",
      conclusion,
      steps: { nodes },
      checkSuite: {
        app: { slug: "github-actions" },
        workflowRun: { databaseId: id, event: "pull_request", workflow: { databaseId: 20 } },
      },
    });
    const identity = { name: "iStack PR #7 base main" };
    const optedOut = { name: "iStack receipts verification disabled" };
    pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [
      job(99, "FAILURE", [identity]),
      job(100, "SUCCESS", [identity, optedOut]),
    ];
    expect(snapshotFromGraphql(json).checks).toEqual([
      { name: "istack/receipts-verified", state: "skipped" },
    ]);
  });

  it.each([
    { status: "QUEUED", conclusion: null, edit: null, fresh: null, verdict: "waiting" },
    { status: "COMPLETED", conclusion: "SUCCESS", edit: null, fresh: null, verdict: "blocked" },
    {
      status: null,
      conclusion: null,
      edit: null,
      fresh: null,
      optionalConclusion: "STARTUP_FAILURE",
      verdict: "blocked",
    },
    {
      status: null,
      conclusion: null,
      edit: "2026-12-04T21:19:01Z",
      fresh: null,
      verdict: "waiting",
    },
    {
      status: null,
      conclusion: null,
      edit: "2026-12-04T21:19:01Z",
      fresh: "2026-12-04T21:19:01Z",
      verdict: "ready",
    },
    {
      status: null,
      conclusion: null,
      edit: "2026-12-04T21:19:01Z",
      fresh: "2026-12-04T21:19:03Z",
      verdict: "ready",
    },
  ])(
    "requires valid checks ($verdict, optional result: $optionalConclusion)",
    ({ status, conclusion, edit, fresh, optionalConclusion = "SKIPPED", verdict }) => {
      const json = fixture();
      const pr = json.data.repository.pullRequest;
      pr.lastEditedAt = edit;
      pr.body = edit ? "Current receipts\n" : "Original receipts\n";
      pr.reviewThreads.nodes = [];
      pr.comments.nodes = [];
      pr.reviews.nodes = [];
      const job = (
        name: string,
        id: number,
        nodes: Array<{ name: string }>,
        createdAt = "2026-12-04T21:19:00Z",
      ) => ({
        __typename: "CheckRun",
        name,
        status: "COMPLETED",
        conclusion: "SUCCESS",
        steps: { nodes },
        checkSuite: {
          app: { slug: "github-actions" },
          workflowRun: {
            databaseId: id,
            event: "pull_request",
            createdAt,
            workflow: { databaseId: 20 },
          },
        },
      });
      const identity = [{ name: "iStack PR #7 base main" }];
      const recordedBody = (body: string) => [...identity, bodyStep(body)];
      pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [
        job("istack/quality", 100, identity),
        job("istack/receipts", 100, recordedBody("Original receipts\n")),
        ...(status ? [{ ...job("istack/receipts", 101, []), status, conclusion }] : []),
        ...(fresh ? [job("istack/receipts", 101, recordedBody(pr.body), fresh)] : []),
        { ...job("istack/receipts-verified", 102, []), conclusion: optionalConclusion },
      ];
      expect(decide(snapshotFromGraphql(json)).verdict).toBe(verdict);
    },
  );

  it("feeds decide: the fixture PR is blocked on the open thread and comments", () => {
    const decision = decide(snapshotFromGraphql(fixture()));
    expect(decision.verdict).toBe("blocked");
    expect(decision.actions).toContain(
      "answer thread by review-bot: https://github.com/acme/app/pull/7#discussion_r4",
    );
  });

  describe("chatgpt-codex-connector summary banner", () => {
    const codexSummary = (stateJson: string) =>
      [
        "<!-- codex-pull-request-review-summary -->",
        `<!-- codex-review-state:v1 ${stateJson} -->`,
        "<details><summary><strong>Codex Review Summary</strong>: ✅ Completed</summary></details>",
      ].join("\n");

    const greenPrWithComment = (author: { __typename?: string; login: string }, body: string) => {
      const json = fixture();
      const pr = json.data.repository.pullRequest;
      pr.body = "Current receipts\n";
      pr.reviewThreads.nodes = [];
      pr.reviews.nodes = [];
      pr.comments.nodes = [
        {
          id: "IC_codex",
          author,
          body,
          url: "https://github.com/acme/app/pull/7#issuecomment-99",
          createdAt: "2026-12-08T19:38:44Z",
        },
      ];
      const job = (name: string, steps: Array<{ name: string }>) => ({
        __typename: "CheckRun",
        name,
        status: "COMPLETED",
        conclusion: "SUCCESS",
        steps: { nodes: steps },
        checkSuite: {
          app: { slug: "github-actions" },
          workflowRun: { databaseId: 100, event: "pull_request", workflow: { databaseId: 20 } },
        },
      });
      const identity = { name: "iStack PR #7 base main" };
      pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [
        job("istack/quality", [identity]),
        job("istack/receipts", [identity, bodyStep(pr.body)]),
      ];
      return json;
    };

    it("blocks a formal request even after an explicit reply on a green PR", () => {
      const json = greenPrWithComment(
        { login: "owner" },
        `${agentHeader("test")}\nAnswers: R1\nFixed.`,
      );
      const pr = json.data.repository.pullRequest;
      const request = fixture().data.repository.pullRequest.reviews.nodes[0];
      request.body = "";
      pr.reviews.nodes = [request];
      expect(decide(snapshotFromGraphql(json)).verdict).toBe("blocked");
      request.state = "DISMISSED";
      expect(decide(snapshotFromGraphql(json)).verdict).toBe("ready");
    });

    it("waits on missing GitHub readiness fields, but accepts a null review decision", () => {
      const json = greenPrWithComment({ login: "owner" }, agentHeader("test"));
      const pr = json.data.repository.pullRequest;
      expect(decide(snapshotFromGraphql(json)).verdict).toBe("ready");
      for (const field of ["isDraft", "reviewDecision", "mergeStateStatus"]) {
        const value = pr[field];
        delete pr[field];
        expect(decide(snapshotFromGraphql(json)).verdict).toBe("waiting");
        pr[field] = value;
      }
    });

    it("ignores a completed zero-finding summary banner from chatgpt-codex-connector", () => {
      const body = codexSummary(
        JSON.stringify({
          code_review: {
            commit_sha: "abc1234",
            has_any_findings: false,
            has_unresolved_findings: false,
            status: "completed",
          },
          security_review: {
            commit_sha: "abc1234",
            has_any_findings: null,
            has_unresolved_findings: null,
            status: "completed",
          },
        }),
      );
      const snap = snapshotFromGraphql(
        greenPrWithComment({ __typename: "Bot", login: "chatgpt-codex-connector" }, body),
      );
      expect(snap.conversations).toEqual([]);
      expect(decide(snap).verdict).toBe("ready");
    });

    it.each([
      [
        "has_any_findings is true",
        { __typename: "Bot", login: "chatgpt-codex-connector" },
        codexSummary(
          JSON.stringify({
            code_review: {
              has_any_findings: true,
              has_unresolved_findings: true,
              status: "completed",
            },
          }),
        ),
      ],
      [
        "author is a human user spoofing the banner",
        { __typename: "User", login: "chatgpt-codex-connector" },
        codexSummary(
          JSON.stringify({
            code_review: {
              has_any_findings: false,
              has_unresolved_findings: false,
              status: "completed",
            },
          }),
        ),
      ],
      [
        "the author's type is missing (review S4)",
        { login: "chatgpt-codex-connector" },
        codexSummary(
          JSON.stringify({
            code_review: {
              has_any_findings: false,
              has_unresolved_findings: false,
              status: "completed",
            },
          }),
        ),
      ],
      [
        "comment is a plain Codex bot message without the summary marker",
        { __typename: "Bot", login: "chatgpt-codex-connector" },
        "Could not run review because the repository config is invalid.",
      ],
    ])("still blocks when %s", (_label, author, body) => {
      const snap = snapshotFromGraphql(greenPrWithComment(author, body));
      expect(snap.conversations).toHaveLength(1);
      expect(decide(snap).verdict).toBe("blocked");
    });

    it.each([
      [
        "review is still in progress",
        { __typename: "Bot", login: "chatgpt-codex-connector" },
        codexSummary(
          JSON.stringify({
            code_review: {
              has_any_findings: false,
              has_unresolved_findings: false,
              status: "completed",
            },
            security_review: {
              has_any_findings: null,
              has_unresolved_findings: null,
              status: "in_progress",
            },
          }),
        ),
      ],
      [
        "no review reports a status (review S2)",
        { __typename: "Bot", login: "chatgpt-codex-connector" },
        codexSummary(JSON.stringify({ code_review: { has_any_findings: false } })),
      ],
    ])("waits, never ready, when %s (review S10)", (_label, author, body) => {
      const snap = snapshotFromGraphql(greenPrWithComment(author, body));
      const decision = decide(snap);
      expect(decision.verdict).toBe("waiting");
      expect(decision.reasons.join("\n")).toMatch(/Codex review by chatgpt-codex-connector/);
    });

    it("keeps a reported finding while another Codex review still runs (review S12)", () => {
      const snap = snapshotFromGraphql(
        greenPrWithComment(
          { __typename: "Bot", login: "chatgpt-codex-connector" },
          codexSummary(
            JSON.stringify({
              code_review: {
                status: "completed",
                has_any_findings: true,
                has_unresolved_findings: true,
              },
              security_review: { status: "in_progress" },
            }),
          ),
        ),
      );
      expect(snap.conversations).toHaveLength(1);
      expect(snap.waitingOn).toEqual(["Codex review by chatgpt-codex-connector"]);
      expect(decide(snap).verdict).toBe("blocked");
    });

    it("treats a failed Codex review as something to answer, not to wait for (review S13)", () => {
      const snap = snapshotFromGraphql(
        greenPrWithComment(
          { __typename: "Bot", login: "chatgpt-codex-connector" },
          codexSummary(JSON.stringify({ code_review: { status: "failed" } })),
        ),
      );
      expect(snap.waitingOn).toBeUndefined();
      expect(snap.conversations).toHaveLength(1);
      expect(decide(snap).verdict).toBe("blocked");
    });

    // Shapes below are copied from real banners: the security review leaves its flags null and lists
    // its findings in the text (istack PR 16); a review that never ran is all null (istack PR 15).
    const bot = { __typename: "Bot", login: "chatgpt-codex-connector" };
    const neverRan = {
      commit_sha: null,
      has_any_findings: null,
      has_unresolved_findings: null,
      status: null,
    };
    const codeReview = (findings: boolean) => ({
      commit_sha: "abc1234",
      has_any_findings: findings,
      has_unresolved_findings: findings,
      status: "completed",
    });

    it("keeps a banner whose text lists security findings the flags leave out", () => {
      const state = {
        code_review: codeReview(false),
        security_review: { ...neverRan, commit_sha: "abc1234", status: "completed" },
      };
      const body = `${codexSummary(JSON.stringify(state))}\n\n### Security findings\n\n#### Advisory findings (1)\n\n- Bind replacement checks`;
      const snap = snapshotFromGraphql(greenPrWithComment(bot, body));
      expect(snap.conversations).toHaveLength(1);
      expect(decide(snap).verdict).toBe("blocked");
    });

    it.each([
      [false, 0, "ready"],
      [true, 1, "blocked"],
    ])("never waits on a review that did not run (findings: %s)", (findings, open, verdict) => {
      const state = { code_review: codeReview(findings), security_review: neverRan };
      const snap = snapshotFromGraphql(
        greenPrWithComment(bot, codexSummary(JSON.stringify(state))),
      );
      expect(snap.waitingOn).toBeUndefined();
      expect(snap.conversations).toHaveLength(open);
      expect(decide(snap).verdict).toBe(verdict);
    });

    it("needs a fresh answer when the banner is edited after the agent replied (review S5)", () => {
      const json = greenPrWithComment(
        { __typename: "Bot", login: "chatgpt-codex-connector" },
        codexSummary(
          JSON.stringify({ code_review: { has_any_findings: null, status: "in_progress" } }),
        ),
      );
      const pr = json.data.repository.pullRequest;
      Object.assign(pr.comments.nodes[0] as object, { lastEditedAt: "2026-12-08T19:50:00Z" });
      pr.comments.nodes.push({
        id: "IC_agent",
        author: { __typename: "User", login: "owner" },
        body: "> **agent: test** — posted on the owner's behalf\n\nAnswers: IC_codex\nFixed.",
        url: "https://github.com/acme/app/pull/7#issuecomment-100",
        createdAt: "2026-12-08T19:40:00Z",
      });
      const snap = snapshotFromGraphql(json);
      expect(snap.conversations.find((c) => c.id === "IC_codex")?.answered).toBe(false);
    });

    const agentReplyAfter = (json: ReturnType<typeof greenPrWithComment>) =>
      json.data.repository.pullRequest.comments.nodes.push({
        id: "IC_agent",
        author: { __typename: "User", login: "owner" },
        body: "> **agent: test** — posted on the owner's behalf\n\nunrelated answer",
        url: "https://github.com/acme/app/pull/7#issuecomment-100",
        createdAt: "2026-12-08T20:00:00Z",
      });

    it("never counts a running Codex review as answered (review S7)", () => {
      const json = greenPrWithComment(
        { __typename: "Bot", login: "chatgpt-codex-connector" },
        codexSummary(
          JSON.stringify({ code_review: { has_any_findings: null, status: "in_progress" } }),
        ),
      );
      agentReplyAfter(json);
      const snap = snapshotFromGraphql(json);
      expect(snap.conversations.find((c) => c.id === "IC_codex")).toBeUndefined();
      // S10: a running review is something to wait for, not a comment to answer.
      const decision = decide(snap);
      expect(decision.verdict).toBe("waiting");
      expect(decision.reasons.join("\n")).toMatch(/Codex review by chatgpt-codex-connector/);
    });

    it("does not trust a zero-finding banner edited by an unknown editor (review S8, round 4)", () => {
      const json = greenPrWithComment(
        { __typename: "Bot", login: "chatgpt-codex-connector" },
        codexSummary(
          JSON.stringify({
            code_review: {
              has_any_findings: false,
              has_unresolved_findings: false,
              status: "completed",
            },
          }),
        ),
      );
      Object.assign(json.data.repository.pullRequest.comments.nodes[0] as object, {
        lastEditedAt: "2026-12-08T19:50:00Z",
        editor: null,
      });
      const snap = snapshotFromGraphql(json);
      expect(snap.conversations).toHaveLength(1);
      expect(decide(snap).verdict).toBe("blocked");
    });

    it("does not trust a zero-finding banner that a person edited (review S8)", () => {
      const json = greenPrWithComment(
        { __typename: "Bot", login: "chatgpt-codex-connector" },
        codexSummary(
          JSON.stringify({
            code_review: {
              has_any_findings: false,
              has_unresolved_findings: false,
              status: "completed",
            },
          }),
        ),
      );
      Object.assign(json.data.repository.pullRequest.comments.nodes[0] as object, {
        editor: { __typename: "User", login: "someone" },
      });
      const snap = snapshotFromGraphql(json);
      expect(snap.conversations).toHaveLength(1);
      expect(decide(snap).verdict).toBe("blocked");
    });
  });
});

describe("ghSnapshot", () => {
  it("keeps the watched PR's failed receipt when the same head passed elsewhere", async () => {
    const json = fixture();
    const pr = json.data.repository.pullRequest;
    pr.reviewThreads.nodes = [];
    pr.comments.nodes = [];
    pr.reviews.nodes = [];
    const job = (
      name: string,
      id: number,
      workflow: number,
      conclusion: string,
      markers = ["iStack PR #7 base main"],
      app = "github-actions",
    ) => ({
      __typename: "CheckRun",
      name,
      status: "COMPLETED",
      conclusion,
      steps: { nodes: markers.map((name) => ({ name })) },
      checkSuite: {
        app: { slug: app },
        workflowRun: { databaseId: id, event: "pull_request", workflow: { databaseId: workflow } },
      },
    });
    pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [
      job("istack/quality", 101, 30, "SUCCESS"),
      job("istack/receipts", 100, 20, "FAILURE"),
      job("istack/receipts", 200, 20, "SUCCESS", ["iStack PR #8 base release"]),
      job("istack/receipts", 201, 20, "SUCCESS", [
        "iStack PR #7 base main",
        "iStack PR #8 base release",
      ]),
      job("istack/receipts", 202, 20, "SUCCESS", []),
      job("istack/receipts", 203, 20, "SUCCESS", ["iStack PR #7 base release"]),
      job("istack/receipts", 204, 20, "SUCCESS", ["iStack PR #7 base main"], "another-app"),
      { __typename: "StatusContext", context: "istack/receipts", state: "SUCCESS" },
    ];
    const association = (number: number, ref = "main") => ({ number, base: { ref } });
    const run = (id: number, pull_requests: ReturnType<typeof association>[]) => ({
      id,
      head_sha: pr.headRefOid,
      event: "pull_request",
      pull_requests,
    });
    const runs = [
      run(100, [association(7)]),
      run(101, [association(7)]),
      run(200, [association(7)]),
      run(201, [association(7)]),
      run(202, [association(7)]),
      run(203, [association(7)]),
      run(204, [association(7)]),
    ];
    const snapshots: string[][] = [];
    const exec: Exec = async (_file, args) => {
      snapshots.push(args);
      const data = args[1] === "graphql" ? json : { workflow_runs: runs };
      return { code: 0, stdout: JSON.stringify(data), stderr: "" };
    };
    const result = await ghSnapshot({ repo: "acme/app", number: 7, exec });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.checks).toEqual([
      { name: "istack/quality", state: "success" },
      { name: "istack/receipts", state: "failure" },
      { name: "istack/receipts", state: "unverified" },
    ]);
    expect(decide(result.snapshot).verdict).toBe("blocked");
    expect(snapshots).toHaveLength(1);
  });

  it("asks gh for one GraphQL query with the repo and PR number", async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const exec: Exec = async (file, args) => {
      calls.push({ file, args });
      return { code: 0, stdout: fixtureText, stderr: "" };
    };
    const result = await ghSnapshot({ repo: "acme/app", number: 7, exec });
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe("gh");
    expect(calls[0]?.args.slice(0, 2)).toEqual(["api", "graphql"]);
    expect(calls[0]?.args).toEqual(
      expect.arrayContaining(["-F", "owner=acme", "-F", "name=app", "-F", "number=7"]),
    );
  });

  it("reports gh failures and GraphQL errors instead of guessing", async () => {
    const failed = await ghSnapshot({
      repo: "acme/app",
      number: 7,
      exec: async () => ({ code: 1, stdout: "", stderr: "HTTP 401: Bad credentials" }),
    });
    expect(failed).toEqual({ ok: false, error: "gh exited 1: HTTP 401: Bad credentials" });
    const errors = await ghSnapshot({
      repo: "acme/app",
      number: 7,
      exec: async () => ({
        code: 0,
        stdout: JSON.stringify({ errors: [{ message: "Could not resolve to a PullRequest" }] }),
        stderr: "",
      }),
    });
    expect(errors.ok).toBe(false);
    if (errors.ok) return;
    expect(errors.error).toMatch(/Could not resolve/);
  });

  it("rejects a repo that is not owner/name without calling gh", async () => {
    let called = false;
    const result = await ghSnapshot({
      repo: "acme",
      number: 7,
      exec: async () => {
        called = true;
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    expect(result.ok).toBe(false);
    expect(called).toBe(false);
  });
});
