import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadScenarios } from "../src/evals/scenarios.js";
import { ledgerOf } from "../src/evolve/ledger.js";
import { Meter } from "../src/evolve/meter.js";
import {
  BETTER,
  BOTH,
  CRANE,
  contextLine,
  decisions,
  evolve,
  evolveRepo,
  git,
  keptBranch,
  ledger,
  PATTERNS,
  promptLine,
  proposal,
  REJECTED,
  rejected,
  SKILL_MD,
  scripted,
  treeState,
  WORSE,
} from "./fixtures/evolve/repo.js";

const inv = proposal({ "SKILL.md": BETTER }, "- pick-1:L2 INV says no date");
const dom = proposal({ "SKILL.md": CRANE }, "- pick-2:L2 DOM says whose crane");
const both = proposal({ "SKILL.md": BOTH });
const worse = proposal({ "SKILL.md": WORSE });
const renamed = proposal({ "SKILL.md": BETTER.replace("name: demo", "name: other") });
const pool = { propose: [inv], dom: [dom], compose: [both] };

afterEach(() => vi.restoreAllMocks());

describe("two proposers and a composer", () => {
  it("asks both proposers, each in its own lane, neither shown the other's proposal", async () => {
    const r = await evolve(evolveRepo(), pool);
    expect(r.code, r.text).toBe(0);
    const [first, ...moreInv] = r.inputs("INV");
    const [second, ...moreDom] = r.inputs("DOM");
    expect([...moreInv, ...moreDom]).toEqual([]);
    expect(first).toMatch(/Your lane is how the agent works/);
    expect(first).not.toMatch(/Your lane is what the agent must know/);
    expect(second).toMatch(/Your lane is what the agent must know/);
    expect(second).not.toMatch(/Your lane is how the agent works/);
    for (const input of [first, second]) {
      expect(input).toMatch(/Another proposer covers/);
      expect(input).toContain(promptLine("pick-1"));
      expect(input).toMatch(/dates: The reply says when it was written\./);
    }
    expect(second).not.toMatch(/INV says|add the date/);
  });

  it("gives the composer the base and every candidate with its evidence", async () => {
    const r = await evolve(evolveRepo(), pool);
    const [input, ...more] = r.inputs("composer");
    expect(more).toEqual([]);
    expect(input).toContain(SKILL_MD.trim());
    for (const text of [BETTER, CRANE]) expect(input).toContain(text.trim());
    expect(input).toContain("+- Always add the date.");
    expect(input).toContain("+- The harbour office owns the crane.");
    expect(input).toContain("INV says no date");
    expect(input).toContain("DOM says whose crane");
    // The base and DOM leave the date out (50); INV's version adds it (100).
    expect(input).toContain("Dated 2026, zone UTC.");
    expect(input?.match(/<scenario id="pick-1" score="50">/g)).toHaveLength(2);
    expect(input?.match(/<scenario id="pick-1" score="100">/g)).toHaveLength(1);
    expect(input?.match(/dates: The reply says when it was written\./g)).toHaveLength(6);
  });

  it("lets only the composed version reach the keep rule, and says it did worse on pick", async () => {
    const dir = evolveRepo();
    const before = treeState(dir);
    // INV's own version would win; the composed one is worse than the base.
    const r = await evolve(dir, { ...pool, compose: [worse] });
    expect(r.code).toBe(1);
    const measured = r.calls.filter((c) => /^(keep|holdout)/.test(c.scenarioId));
    expect(measured.filter((c) => c.system.includes("Close politely"))).toHaveLength(9);
    expect(measured.filter((c) => /add the date|owns the crane/.test(c.system))).toEqual([]);
    const reason = decisions(dir).at(-1)?.reason;
    expect(reason).toMatch(/no gain beyond noise/);
    expect(reason).toMatch(
      /on pick the current skill scored 50, INV 100, DOM 50, the composed version 25: below the current skill, INV and DOM/,
    );
    expect(keptBranch(dir)).toBe("");
    expect(treeState(dir)).toEqual(before);
  });

  it("still composes when one proposer drops out", async () => {
    const r = await evolve(evolveRepo(), { ...pool, propose: ["KEEP_BASE\nFine as it is."] });
    expect(r.inputs("composer")).toHaveLength(1);
    expect(r.inputs("composer")[0]).not.toMatch(/<candidate from="INV"/);
    expect(r.code, r.text).toBe(0);
  });

  it("pays for no composer when neither proposer has a candidate", async () => {
    const dir = evolveRepo();
    const r = await evolve(dir, { propose: [renamed], dom: ["KEEP_BASE\nNothing to add."] });
    expect(r.code).toBe(1);
    expect(r.inputs("INV")).toHaveLength(2);
    expect(r.inputs("composer")).toEqual([]);
    expect(decisions(dir).at(-1)?.reason).toMatch(
      /^KEEP_BASE: INV: .*frontmatter name changed.*; DOM: Nothing to add/,
    );
  });

  it("checks the composed version against the base, with one retry", async () => {
    const r = await evolve(evolveRepo(), { ...pool, compose: [renamed, both] });
    expect(r.code, r.text).toBe(0);
    expect(r.inputs("composer")).toHaveLength(2);
    expect(r.inputs("composer")[1]).toMatch(/turned down: the frontmatter name changed/);

    const dir = evolveRepo();
    const twice = await evolve(dir, { ...pool, compose: [renamed] });
    expect(twice.code).toBe(1);
    expect(twice.inputs("composer")).toHaveLength(2);
    expect(decisions(dir).at(-1)?.reason).toMatch(/^KEEP_BASE: composer: .*frontmatter name/);
  });
});

describe("the rejected-edit log", () => {
  it("records a composed loser and its candidates, and the next run reads them", async () => {
    const dir = evolveRepo();
    await evolve(dir, { ...pool, compose: [worse] });
    const entries = rejected(dir);
    expect(entries.map((e) => e.role)).toEqual(["INV", "DOM", "composer"]);
    expect(entries[0]).toMatchObject({
      skill: "demo",
      commit: treeState(dir).head,
      date: expect.stringMatching(/^\d{4}-\d\d-\d\d$/),
      diff: expect.stringContaining("+- Always add the date."),
      reason: expect.stringMatching(/composed .* turned down/),
      notes: "- pick-1:L2 INV says no date",
      scores: { pick: { base: 50, edit: 100 } },
    });
    expect(entries[2]).toMatchObject({
      diff: expect.stringContaining("+- Close politely."),
      reason: expect.stringMatching(/no gain beyond noise/),
      scores: { pick: { base: 50, edit: 25 }, keep: { base: 50, edit: 25 } },
    });

    const next = await evolve(dir, pool);
    for (const input of next.inputs("INV", "DOM", "composer")) {
      expect(input).toMatch(/tried before/i);
      expect(input).toContain("+- Close politely.");
      expect(input).toMatch(/no gain beyond noise/);
    }
    expect(next.inputs("INV", "DOM", "composer")).toHaveLength(3);
    // Appended, never rewritten; the kept composed version is not a rejected one.
    expect(rejected(dir).slice(0, 3)).toEqual(entries);
    expect(
      rejected(dir)
        .slice(3)
        .map((e) => e.role),
    ).toEqual(["INV", "DOM"]);
  });

  it("does not list a candidate the composer passed on unchanged and that was kept", async () => {
    const dir = evolveRepo();
    const r = await evolve(dir, { ...pool, compose: [inv] });
    expect(r.code, r.text).toBe(0);
    expect(rejected(dir).map((e) => e.role)).toEqual(["DOM"]);
  });

  it("says an edit was never judged when the run stopped before its verdict", async () => {
    const dir = evolveRepo();
    const r = await evolve(dir, {
      ...pool,
      onCall: (request) =>
        request.scenarioId === "keep-2" && request.system.includes("owns the crane")
          ? { kind: "error", message: "signed out" }
          : undefined,
    });
    expect(r.code).toBe(2);
    expect(rejected(dir).map((e) => e.reason)).toEqual(
      Array(3).fill("not judged: an agent call failed and the run ended"),
    );
  });

  it("says so when the composer preferred the current skill", async () => {
    const dir = evolveRepo();
    await evolve(dir, { ...pool, compose: ["KEEP_BASE\nNeither edit fixes a failure."] });
    expect(rejected(dir).map((e) => e.reason)).toEqual(
      Array(2).fill("the composer kept the current skill instead: Neither edit fixes a failure."),
    );
  });

  it("skips malformed lines and other skills, says so, and never joins two lines", async () => {
    const dir = evolveRepo();
    const other = {
      date: "2026-01-02",
      skill: "other",
      commit: "abc1234",
      role: "INV",
      diff: "+other skill",
      reason: "r",
      notes: "",
      tests: "t",
    };
    const log = join(dir, REJECTED);
    mkdirSync(dirname(log), { recursive: true });
    const old = `not json\n{"role":"INV"}\n${JSON.stringify(other)}\n{"cut off`;
    writeFileSync(log, old);
    const r = await evolve(dir, { ...pool, compose: [worse] });
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/rejected log: skipped 3 lines/);
    expect(r.proposerInputs().join()).not.toMatch(/other skill|cut off/);
    const text = readFileSync(log, "utf8");
    expect(text.startsWith(`${old}\n`)).toBe(true);
    expect(
      text
        .slice(old.length + 1)
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l).role),
    ).toEqual(["INV", "DOM", "composer"]);
  });

  it("shows the newest edits only, within a bound it prints", async () => {
    const dir = evolveRepo();
    const log = join(dir, REJECTED);
    mkdirSync(dirname(log), { recursive: true });
    const tests = loadScenarios(dir, "demo").hash;
    for (let n = 1; n <= 12; n += 1)
      appendFileSync(
        log,
        `${JSON.stringify({ date: "2026-01-02", skill: "demo", commit: "abc1234", tests, role: "INV", diff: `+edit ${n}.\n${"+long\n".repeat(2000)}`, reason: `reason ${n}.`, notes: "" })}\n`,
      );
    const r = await evolve(dir, { propose: ["KEEP_BASE"] });
    const input = r.inputs("INV")[0] as string;
    expect(input).toContain("reason 12.");
    expect(input).toContain("reason 5.");
    expect(input).not.toContain("reason 4.");
    expect(input.length).toBeLessThan(35_000);
    expect(r.text).toMatch(/8 of 12 earlier edits.*at most 8.*3000 characters/);
  });

  it("refuses a log path that would overwrite it", async () => {
    const dir = evolveRepo();
    const log = join(dir, REJECTED);
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, "precious\n");
    const r = await evolve(dir, pool, ["--log", REJECTED]);
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(0);
    expect(readFileSync(log, "utf8")).toBe("precious\n");
  });
});

describe("the spend ledger", () => {
  const sum = (l: ReturnType<typeof ledger>, key: "usd" | "calls") =>
    Object.values(l.stages as Record<string, Record<string, number>>).reduce(
      (total, stage) => total + (stage[key] as number),
      0,
    );

  it("counts 4 pick rollouts and 3 sessions, and its stages add up to the spend", async () => {
    const dir = evolveRepo();
    const r = await evolve(dir, pool);
    expect(r.code, r.text).toBe(0);
    const l = ledger(dir);
    expect(l).toMatchObject({
      rollouts: { actual: 4, expected: 4 },
      sessions: { actual: 3, expected: 3 },
      problem: null,
      calls: r.calls.length,
      stages: {
        pick: { calls: 12, retries: 0 },
        propose: { calls: 2, retries: 0 },
        compose: { calls: 1, retries: 0 },
        keep: { calls: 36, retries: 0 },
        holdout: { calls: 18, retries: 0 },
      },
    });
    // 66 scripted eval calls at $0.01 and 3 sessions at $0.05.
    expect(l.spentUsd).toBeCloseTo(0.81, 6);
    expect(sum(l, "usd")).toBeCloseTo(l.spentUsd, 6);
    expect(sum(l, "calls")).toBe(l.calls);
    expect(r.text).toMatch(/pick runs: 12 calls, \$0\.1200/);
    expect(r.text).toMatch(/composer: 1 call, \$0\.0500/);
    expect(r.text).toMatch(/R = 4 pick rollouts \(expected 4\), P = 3 sessions \(expected 3\)/);
  });

  it.each([
    ["one KEEP_BASE", { ...pool, dom: ["KEEP_BASE"] }, 3, 3, 0],
    ["two KEEP_BASE", { propose: ["KEEP_BASE"] }, 1, 2, 0],
    ["a proposer invalid twice", { ...pool, propose: [renamed] }, 3, 3, 1],
    ["a composer that keeps the base", { ...pool, compose: ["KEEP_BASE"] }, 3, 3, 0],
    ["a composer invalid twice", { ...pool, compose: [renamed] }, 3, 3, 1],
  ])("expects fewer calls after %s", async (_name, script, rollouts, sessions, retries) => {
    const dir = evolveRepo();
    const r = await evolve(dir, script);
    expect(r.code).toBeLessThan(2);
    const l = ledger(dir);
    expect(l.rollouts).toEqual({ actual: rollouts, expected: rollouts });
    expect(l.sessions).toEqual({ actual: sessions, expected: sessions });
    expect(l.stages.propose.retries + l.stages.compose.retries).toBe(retries);
    if (retries > 0) expect(r.text).toMatch(/1 of them a retry/);
  });

  it.each([
    ["a winning run", both],
    ["a losing run", worse],
  ])("fails %s that paid for one session too many, and keeps nothing", async (_name, compose) => {
    const dir = evolveRepo();
    const before = treeState(dir);
    const { session } = Meter.prototype;
    vi.spyOn(Meter.prototype, "session").mockImplementation(async function (
      this: Meter,
      ...args: Parameters<typeof session>
    ) {
      if (args[0] === "compose") await session.apply(this, args);
      return session.apply(this, args);
    });
    const r = await evolve(dir, { ...pool, compose: [compose] });
    expect(r.code).toBe(2);
    expect(r.last).toMatch(/nothing kept.*4 sessions.*expected 3/);
    expect(keptBranch(dir)).toBe("");
    expect(treeState(dir)).toEqual(before);
    expect(decisions(dir).map((d) => d.decision)).not.toContain("keep");
    expect(ledger(dir).problem).toMatch(/4 sessions/);
  });
});

it("counts calls, not rounded rollouts", () => {
  const meter = new Meter(scripted({}).runner, 5);
  meter.stages.pick.calls = 805;
  meter.calls = 805;
  const expected = { rollouts: 4, sessions: 0 };
  expect(ledgerOf(meter, expected, 201).problem).toMatch(/805 pick calls, expected 804/);
  meter.stages.pick.calls = meter.calls = 804;
  expect(ledgerOf(meter, expected, 201).problem).toBeNull();
});

describe("a failed agent call", () => {
  /** Fails the first `times` calls that match. */
  const failing = (match: (id: string) => boolean, times: number) => {
    let left = times;
    return (request: { scenarioId: string }) => {
      if (left === 0 || !match(request.scenarioId)) return undefined;
      left -= 1;
      return { kind: "error" as const, message: "overloaded", costUsd: 0.02 };
    };
  };
  const cases: [string, string, (id: string) => boolean][] = [
    ["an eval call", "keep", (id) => id === "keep-2"],
    ["a proposer call", "propose", (id) => id.startsWith("(propose")],
    ["the composer call", "compose", (id) => id === "(compose)"],
  ];

  it.each(cases)("is tried once more: %s", async (_name, stage, match) => {
    const dir = evolveRepo();
    const r = await evolve(dir, { ...pool, onCall: failing(match, 1) });
    expect(r.code, r.text).toBe(0);
    expect(r.text).toMatch(/overloaded.*trying once more/);
    const l = ledger(dir);
    expect(l.stages[stage].retries).toBe(1);
    expect(l.spentUsd).toBeCloseTo(0.83, 6);
    expect([l.rollouts.actual, l.sessions.actual]).toEqual([4, 3]);
  });

  it.each(cases)("ends the run when it fails twice: %s", async (_name, stage, match) => {
    const dir = evolveRepo();
    const before = treeState(dir);
    const r = await evolve(dir, { ...pool, onCall: failing(match, 2) });
    expect(r.code).toBe(2);
    expect(r.last).toMatch(/could not finish, nothing kept.*overloaded/);
    expect(ledger(dir).stages[stage]).toMatchObject({ retries: 1 });
    expect(treeState(dir)).toEqual(before);
  });

  it("has its retry stopped by the budget like any call", async () => {
    const dir = evolveRepo();
    const r = await evolve(dir, { ...pool, onCall: failing((id) => id === "keep-2", 1) }, [
      "--budget",
      "0.08",
    ]);
    expect(r.code).toBe(1);
    expect(r.calls).toHaveLength(2);
    expect(r.last).toMatch(/stopped at the budget/);
  });
});

it.each([
  // Budget, then how many proposer, composer and pick calls were made before the stop.
  ["the second proposer", 0.58, [1, 0, 3]],
  ["a candidate's pick run", 0.63, [2, 0, 4]],
  ["the composer", 0.72, [2, 0, 9]],
  ["the composed version's pick run", 1.39, [2, 1, 10]],
])("the budget stops cleanly before %s", async (_name, budget, counts) => {
  const dir = evolveRepo();
  const before = treeState(dir);
  const script = { ...pool, proposerCost: 0.2, composerCost: 0.7 };
  const r = await evolve(dir, script, ["--budget", String(budget)]);
  expect(r.code).toBe(1);
  expect(r.last).toMatch(/stopped at the budget, nothing kept/);
  const pick = r.calls.filter((c) => c.scenarioId.startsWith("pick")).length;
  expect([r.proposerInputs().length, r.inputs("composer").length, pick]).toEqual(counts);
  expect(decisions(dir).at(-1)?.reason).toMatch(/^budget: /);
  const l = ledger(dir);
  expect(l.spentUsd).toBeLessThanOrEqual(budget);
  expect(l.problem).toBeNull();
  expect(rejected(dir).every((e) => /^not judged/.test(e.reason))).toBe(true);
  expect(keptBranch(dir)).toBe("");
  expect(treeState(dir)).toEqual(before);
});

it("reserves more for a session with more to read", async () => {
  const runner = {
    ...{ id: "r", provider: "test", costUsdPerCall: 0.06 },
    run: async () => ({ kind: "text" as const, text: "KEEP_BASE", costUsd: 0.1 }),
  };
  const request = (chars: number) => ({
    ...{ skill: "demo", scenarioId: "(compose)", system: "" },
    user: "x".repeat(chars),
  });
  const meter = new Meter(runner, 1);
  await meter.session("propose", request(10_000), 0);
  // Ten times the input of a call that cost $0.10 does not fit in the $0.90 left.
  await expect(meter.session("compose", request(100_000), 0)).rejects.toThrow(/about \$1\.00/);
  expect(meter.calls).toBe(1);
});

it("keeps patterns, details and hidden tests out of every session over two runs", async () => {
  const dir = evolveRepo();
  const hiddenIds = ["keep", "holdout"].flatMap((s) => [1, 2, 3].map((n) => `${s}-${n}`));
  const secrets = [
    ...PATTERNS,
    ...hiddenIds.flatMap((id) => [id, promptLine(id), contextLine(id), `Purpose of ${id}`]),
  ];
  const clean = (text: string) => {
    for (const secret of secrets) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/none found|missing \//);
  };
  const copying = (id: string) =>
    proposal({ "SKILL.md": `${SKILL_MD}- ${promptLine(id)}\n` }, `- ${contextLine(id)}`);
  const first = await evolve(dir, {
    // Twice invalid, once each with a keep and a holdout line.
    propose: [copying("keep-2"), copying("holdout-1")],
    // Invalid with a pattern, then valid with notes on what no proposer may see.
    dom: [
      proposal({ "SKILL.md": `${CRANE}- Write ${PATTERNS[2]}.\n` }),
      proposal({ "SKILL.md": CRANE }, `- keep-3 says ${contextLine("holdout-3")}`),
    ],
    compose: [copying("keep-1"), proposal({ "SKILL.md": WORSE }, "- as in holdout-2")],
  });
  expect(first.code).toBe(1);
  // The invalid versions first, then those that were measured.
  expect(rejected(dir).map((e) => e.role)).toEqual([
    ...["INV", "INV", "DOM", "composer"],
    ...["DOM", "composer"],
  ]);
  clean(readFileSync(join(dir, REJECTED), "utf8"));
  const second = await evolve(dir, pool);
  expect(second.code, second.text).toBe(0);
  const inputs = second.inputs("INV", "DOM", "composer");
  expect(inputs).toHaveLength(3);
  for (const input of [...first.inputs("INV", "DOM", "composer"), ...inputs]) clean(input);
  for (const input of inputs) expect(input).toMatch(/no gain beyond noise/);
});

it("withholds edits logged under other tests: a pick test may be a hidden one now", async () => {
  const dir = evolveRepo();
  const quote = "Crane by noon?";
  const first = {
    ...pool,
    propose: [proposal({ "SKILL.md": BETTER }, `the owner asked "${quote}"`)],
    compose: ["KEEP_BASE"],
  };
  await evolve(dir, first);
  const same = await evolve(dir, { propose: ["KEEP_BASE"] });
  expect(same.inputs("INV")[0]).toContain(quote);
  for (const [from, to] of [
    ["pick", "keep"],
    ["keep", "pick"],
  ]) {
    const path = join(dir, `evals/demo/${from}-1.yaml`);
    writeFileSync(path, readFileSync(path, "utf8").replace(`split: ${from}`, `split: ${to}`));
  }
  git(dir, "commit", "-qam", "swap two tests");
  const before = readFileSync(join(dir, REJECTED), "utf8");
  const next = await evolve(dir, pool);
  expect(next.inputs("INV", "DOM", "composer")).toHaveLength(3);
  for (const input of next.inputs("INV", "DOM", "composer")) {
    expect(input).not.toContain(quote);
    expect(input).not.toMatch(/tried before/i);
  }
  expect(next.text).toMatch(/rejected log: 2 earlier edits not shown.*tests changed/);
  // The owner's log is only added to.
  expect(readFileSync(join(dir, REJECTED), "utf8").startsWith(before)).toBe(true);
});

it("exits 2 when something other than an agent breaks while proposing", async () => {
  const dir = evolveRepo();
  const raw = join(dir, ".artifacts/evolve/demo/decision.tsv.proposals.md");
  const r = await evolve(dir, {
    ...pool,
    onCall: (request) => {
      if (request.scenarioId === "(propose DOM)") {
        rmSync(raw);
        mkdirSync(raw);
      }
      return undefined;
    },
  });
  expect(r.code).toBe(2);
  expect(r.last).toMatch(/could not finish, nothing kept: .*EISDIR/);
  expect(rejected(dir).map((e) => e.reason)).toEqual(["not judged: the run could not finish"]);
});

it("leaves no ledger from an earlier run beside a new log", async () => {
  const dir = evolveRepo();
  await evolve(dir, pool);
  const path = join(dir, ".artifacts/evolve/demo/decision.tsv.ledger.json");
  expect(existsSync(path)).toBe(true);
  // Refused before any call, so there is nothing to count.
  writeFileSync(join(dir, "evals/demo/holdout-3.yaml"), "");
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["rm", "-qf", "evals/demo/holdout-3.yaml"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "fewer tests"], { cwd: dir });
  expect((await evolve(dir, pool)).code).toBe(1);
  expect(existsSync(path)).toBe(false);
});
