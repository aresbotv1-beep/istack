import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentReply, AgentRequest, AgentRunner } from "../src/evals/agents.js";
import { runEvalsCli } from "../src/evals/cli.js";
import { splitBaseline } from "../src/evals/run.js";
import { loadScenarios, selectSplit } from "../src/evals/scenarios.js";
import { type Baseline, SPLITS, scenarioSchema } from "../src/evals/schema.js";
import { applyDegrade, loadDegrade, loadSkill } from "../src/evals/skill.js";

const ROOT = new URL("..", import.meta.url).pathname;

/**
 * A skill's scenarios split three ways (HL-1): `pick` is what an improver learns from, `keep`
 * decides whether an edit is kept, `holdout` is held back. Each split is scored on its own.
 */

const scenario = (id: string, split?: string) =>
  [
    `id: ${id}`,
    "skill: demo",
    `title: ${id}`,
    "purpose: a fixture",
    "prompt: go",
    ...(split ? [`split: ${split}`] : []),
    "criteria:",
    "  - id: good",
    "    kind: includes",
    "    why: says good",
    "    any: ['good']",
    "",
  ].join("\n");

/** A repo with one skill, `demo`, and one scenario per split (two for keep), plus one untagged. */
function repo(): string {
  const cwd = mkdtempSync(join(tmpdir(), "ms-evals-split-"));
  mkdirSync(join(cwd, "skills/demo"), { recursive: true });
  writeFileSync(join(cwd, "skills/demo/SKILL.md"), "---\nname: demo\n---\n# demo\n");
  mkdirSync(join(cwd, "evals/demo"), { recursive: true });
  const files: [string, string | undefined][] = [
    ["a-pick", "pick"],
    ["b-keep", "keep"],
    ["c-keep", "keep"],
    ["d-holdout", "holdout"],
    ["e-untagged", undefined],
  ];
  files.forEach(([id, split], i) => {
    writeFileSync(join(cwd, `evals/demo/0${i + 1}-${id}.yaml`), scenario(id, split));
  });
  return cwd;
}

/** Replies by scenario: `good` passes. `reply` decides per call; every call is recorded. */
function runner(reply: (req: AgentRequest, n: number) => string): AgentRunner & {
  calls: AgentRequest[];
} {
  const calls: AgentRequest[] = [];
  return {
    id: "fake",
    provider: "test",
    model: "fake-1",
    costUsdPerCall: 0,
    calls,
    async run(req: AgentRequest): Promise<AgentReply> {
      calls.push(req);
      return { kind: "text", text: reply(req, calls.length), costUsd: 0 };
    },
  };
}

const io = (cwd: string, lines: string[]) => ({
  cwd,
  out: (l: string) => lines.push(l),
  err: (l: string) => lines.push(`ERR ${l}`),
});
const deps = (r: AgentRunner) => ({ runner: () => r, now: () => "2026-12-20T00:00:00.000Z" });

describe("scenario splits", () => {
  it("a scenario may name one split: pick, keep or holdout", () => {
    expect(SPLITS).toEqual(["pick", "keep", "holdout"]);
    const base = {
      id: "x",
      skill: "demo",
      title: "t",
      purpose: "p",
      prompt: "go",
      criteria: [{ id: "c", kind: "includes", why: "w", any: ["a"] }],
    };
    expect(scenarioSchema.parse(base).split).toBeUndefined();
    for (const split of SPLITS) expect(scenarioSchema.parse({ ...base, split }).split).toBe(split);
    expect(scenarioSchema.safeParse({ ...base, split: "train" }).success).toBe(false);
  });

  it("selecting a split keeps only its scenarios, under its own hash", () => {
    const cwd = repo();
    const all = loadScenarios(cwd, "demo");
    const keep = selectSplit(all, "keep");
    expect(keep.scenarios.map((s) => s.id)).toEqual(["b-keep", "c-keep"]);
    expect(keep.hash).not.toBe(all.hash);
    expect(selectSplit(all, "pick").hash).not.toBe(keep.hash);
    expect(() => selectSplit(loadScenarios(ROOT, "retro"), "keep")).toThrow(/no retro scenarios/);
  });
});

describe("evals run --split", () => {
  it("scores only that split's scenarios; the last line is its score", async () => {
    const cwd = repo();
    const lines: string[] = [];
    // keep scenarios: b passes, c fails → keep score 50. Every other scenario would pass.
    const r = runner((req) => (req.scenarioId === "c-keep" ? "bad" : "good"));
    const code = await runEvalsCli(
      ["run", "--skill", "demo", "--split", "keep", "--runs", "1"],
      io(cwd, lines),
      deps(r),
    );
    expect(code).toBe(0);
    expect(r.calls.map((c) => c.scenarioId)).toEqual(["b-keep", "c-keep"]);
    expect(lines.at(-1)).toBe("50");
    expect(lines.join("\n")).toMatch(/## demo \(keep\) — 50/);
    expect(lines.join("\n")).not.toMatch(/a-pick|d-holdout|e-untagged/);
  });

  it("refuses an unknown split, a split with no scenarios, and --skill all, before any call", async () => {
    const cwd = repo();
    const lines: string[] = [];
    const r = runner(() => "good");
    expect(
      await runEvalsCli(["run", "--skill", "demo", "--split", "train"], io(cwd, lines), deps(r)),
    ).toBe(2);
    expect(lines.join("\n")).toMatch(/--split is pick, keep or holdout/);
    cpSync(join(ROOT, "skills/retro"), join(cwd, "skills/retro"), { recursive: true });
    cpSync(join(ROOT, "evals/retro"), join(cwd, "evals/retro"), { recursive: true });
    expect(
      await runEvalsCli(["run", "--skill", "retro", "--split", "keep"], io(cwd, lines), deps(r)),
    ).toBe(2);
    expect(lines.join("\n")).toMatch(/no retro scenarios are tagged split: keep/);
    expect(
      await runEvalsCli(["run", "--skill", "all", "--split", "keep"], io(cwd, lines), deps(r)),
    ).toBe(2);
    expect(r.calls).toEqual([]);
  });
});

describe("a split's score comes from the whole-skill baseline", () => {
  const baseline: Baseline = {
    version: 1,
    skill: "demo",
    skillHash: "s",
    scenariosHash: "h",
    producedBy: {
      runner: "fake",
      provider: "test",
      model: "fake-1",
      runs: 3,
      date: "2026-12-20",
      mode: "deterministic",
      costUsd: 0,
      costSource: "measured",
    },
    score: 60,
    runScores: [50, 60, 70],
    noise: { floor: 5, k: 2 },
    best: { score: 90, runScores: [90, 90, 90], skillHash: "old", date: "2026-12-01" },
    scenarios: {
      "a-pick": { median: 100, runs: [100, 100, 100], passes: { good: 3 } },
      "b-keep": { median: 100, runs: [100, 0, 100], passes: { good: 2 } },
      "c-keep": { median: 0, runs: [0, 0, 100], passes: { good: 1 } },
    },
  };

  it("each run's split score is the mean of that run's split scenarios; the score is their median", () => {
    const keep = splitBaseline(baseline, "keep", ["b-keep", "c-keep"]);
    expect(keep.runScores).toEqual([50, 0, 100]);
    expect(keep.score).toBe(50);
    expect(Object.keys(keep.scenarios)).toEqual(["b-keep", "c-keep"]);
    expect(keep.scenariosHash).not.toBe(baseline.scenariosHash);
    // The best is the whole skill's; it says nothing about one split.
    expect(keep.best).toBeUndefined();
    expect(() => splitBaseline(baseline, "holdout", ["d-holdout"])).toThrow(/d-holdout/);
  });

  it("compare --split holds for the same replies and fails a drop beyond noise", async () => {
    const cwd = repo();
    const lines: string[] = [];
    const good = runner(() => "good");
    expect(await runEvalsCli(["baseline", "--skill", "demo"], io(cwd, lines), deps(good))).toBe(0);
    expect(
      await runEvalsCli(
        ["compare", "--skill", "demo", "--split", "keep"],
        io(cwd, lines),
        deps(good),
      ),
    ).toBe(0);
    expect(lines.join("\n")).toMatch(/demo \(keep\): holds — 100 vs baseline 100/);
    // Only a keep scenario gets worse; pick and holdout stay perfect.
    const worse = runner((req) => (req.scenarioId === "c-keep" ? "bad" : "good"));
    expect(
      await runEvalsCli(
        ["compare", "--skill", "demo", "--split", "keep"],
        io(cwd, lines),
        deps(worse),
      ),
    ).toBe(1);
    expect(worse.calls.every((c) => c.scenarioId.endsWith("-keep"))).toBe(true);
    expect(lines.join("\n")).toMatch(/demo \(keep\): dropped beyond noise — 50 vs baseline 100/);
  });

  it("compare --split --from reads the split out of a saved whole-skill run, without an agent", async () => {
    const cwd = repo();
    const lines: string[] = [];
    // Run scores differ by scenario: c-keep fails in run 2 only.
    const mixed = runner((req, n) =>
      req.scenarioId === "c-keep" && n > 5 && n <= 10 ? "bad" : "good",
    );
    expect(
      await runEvalsCli(
        ["baseline", "--skill", "demo", "--out", "r.json"],
        io(cwd, lines),
        deps(mixed),
      ),
    ).toBe(0);
    lines.length = 0;
    const never = runner(() => {
      throw new Error("must not run");
    });
    expect(
      await runEvalsCli(
        ["compare", "--skill", "demo", "--split", "keep", "--from", "r.json"],
        io(cwd, lines),
        deps(never),
      ),
    ).toBe(0);
    expect(never.calls).toEqual([]);
    // keep runs: 100, 50, 100 → median 100, the same numbers the baseline's keep split gives.
    expect(lines.join("\n")).toMatch(/## demo \(keep\) — 100 \(median of 3 runs: 100, 50, 100\)/);
    expect(lines.join("\n")).toMatch(/demo \(keep\): holds — 100 vs baseline 100/);
    expect(lines.join("\n")).not.toMatch(/\| a-pick \|/);
  });

  it("compare --split --from refuses a saved run whose splits differ from the checkout, before printing (review F1)", async () => {
    const cwd = repo();
    const lines: string[] = [];
    const good = runner(() => "good");
    expect(await runEvalsCli(["baseline", "--skill", "demo"], io(cwd, lines), deps(good))).toBe(0);
    expect(
      await runEvalsCli(
        ["run", "--skill", "demo", "--split", "pick", "--runs", "1", "--out", "pick.json"],
        io(cwd, lines),
        deps(good),
      ),
    ).toBe(0);
    expect(
      await runEvalsCli(
        ["run", "--skill", "demo", "--runs", "1", "--out", "all.json"],
        io(cwd, lines),
        deps(good),
      ),
    ).toBe(0);
    // Swap a-pick into keep and b-keep into pick: the saved runs and the baseline are now stale.
    const file = (id: string) =>
      join(
        cwd,
        "evals/demo",
        readdirSync(join(cwd, "evals/demo")).find((n) => n.includes(id)) as string,
      );
    writeFileSync(
      file("a-pick"),
      readFileSync(file("a-pick"), "utf8").replace("split: pick", "split: keep"),
    );
    writeFileSync(
      file("b-keep"),
      readFileSync(file("b-keep"), "utf8").replace("split: keep", "split: pick"),
    );
    for (const saved of ["pick.json", "all.json"]) {
      lines.length = 0;
      expect(
        await runEvalsCli(
          ["compare", "--skill", "demo", "--split", "pick", "--from", saved],
          io(cwd, lines),
          deps(good),
        ),
        saved,
      ).toBe(2);
      const text = lines.join("\n");
      expect(text, saved).toMatch(/other scenarios or splits than the checkout/);
      expect(text, saved).not.toMatch(/^## /m);
      expect(text, saved).not.toMatch(/holds/);
    }
  });

  it("compare --split on a fresh run ends with its verdict; whole-skill compare still ends with the cost (re-check G4)", async () => {
    const cwd = repo();
    const lines: string[] = [];
    const good = runner(() => "good");
    expect(await runEvalsCli(["baseline", "--skill", "demo"], io(cwd, lines), deps(good))).toBe(0);
    lines.length = 0;
    expect(
      await runEvalsCli(
        ["compare", "--skill", "demo", "--split", "keep"],
        io(cwd, lines),
        deps(good),
      ),
    ).toBe(0);
    expect(lines.at(-1)).toMatch(/^demo \(keep\): holds — 100 vs baseline 100/);
    expect(lines.filter((l) => l.startsWith("cost: "))).toHaveLength(1);
    lines.length = 0;
    expect(await runEvalsCli(["compare", "--skill", "demo"], io(cwd, lines), deps(good))).toBe(0);
    expect(lines.at(-2)).toMatch(/^demo: holds — 100 vs baseline 100/);
    expect(lines.at(-1)).toMatch(/^cost: /);
  });

  it("compare --from refuses a whole run scored on older scenarios, even when the baseline is as old (re-check G5)", async () => {
    const cwd = repo();
    const lines: string[] = [];
    const good = runner(() => "good");
    expect(
      await runEvalsCli(
        ["baseline", "--skill", "demo", "--out", "all.json"],
        io(cwd, lines),
        deps(good),
      ),
    ).toBe(0);
    // The scenarios change after both were made: the saved run and the baseline share the old hash.
    writeFileSync(
      join(cwd, "evals/demo/01-a-pick.yaml"),
      scenario("a-pick", "pick").replace("['good']", "['great']"),
    );
    for (const skill of ["demo", "all"]) {
      lines.length = 0;
      expect(
        await runEvalsCli(
          ["compare", "--skill", skill, "--from", "all.json"],
          io(cwd, lines),
          deps(good),
        ),
        skill,
      ).toBe(2);
      const text = lines.join("\n");
      expect(text, skill).toMatch(/other scenarios or splits than the checkout/);
      expect(text, skill).not.toMatch(/^## /m);
      expect(text, skill).not.toMatch(/holds/);
    }
  });

  it("baseline --split is refused: a baseline covers every split", async () => {
    const cwd = repo();
    const lines: string[] = [];
    const r = runner(() => "good");
    expect(
      await runEvalsCli(
        ["baseline", "--skill", "demo", "--split", "keep"],
        io(cwd, lines),
        deps(r),
      ),
    ).toBe(2);
    expect(lines.join("\n")).toMatch(/a baseline covers every split/);
    expect(existsSync(join(cwd, "evals/baselines"))).toBe(false);
    expect(r.calls).toEqual([]);
  });
});

describe("evals list shows each scenario's split", () => {
  it("lists every scenario of a skill with splits, untagged ones as -", async () => {
    const cwd = repo();
    const lines: string[] = [];
    expect(await runEvalsCli(["list"], io(cwd, lines), {})).toBe(0);
    const text = lines.join("\n");
    expect(text).toMatch(/^\| demo \| 5 \(pick 1, keep 2, holdout 1\) \| missing \|/m);
    expect(text).toMatch(/^\| skill \| scenario \| split \|$/m);
    expect(text).toMatch(/^\| demo \| b-keep \| keep \|$/m);
    expect(text).toMatch(/^\| demo \| e-untagged \| - \|$/m);
  });
});

describe("plan has three honest test sets", () => {
  it("at least 3 scenarios in each split, every plan scenario tagged", () => {
    const set = loadScenarios(ROOT, "plan");
    for (const split of SPLITS) {
      expect(selectSplit(set, split).scenarios.length, split).toBeGreaterThanOrEqual(3);
    }
    expect(set.scenarios.filter((s) => !s.split).map((s) => s.id)).toEqual([]);
  });

  it("a degrade spec for plan applies to the skill as it is now", () => {
    const specs = readdirSync(join(ROOT, "evals/degraded")).filter((n) =>
      /^plan-.*\.json$/.test(n),
    );
    expect(specs.length).toBeGreaterThanOrEqual(1);
    const skill = loadSkill(ROOT, "plan");
    for (const name of specs) {
      const degraded = applyDegrade(skill, loadDegrade(join(ROOT, "evals/degraded", name)));
      expect(degraded.hash, name).not.toBe(skill.hash);
    }
  });
});
