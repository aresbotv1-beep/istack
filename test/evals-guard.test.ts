import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentRunner } from "../src/evals/agents.js";
import { runEvalsCli } from "../src/evals/cli.js";
import { compareToBaseline, runSkillEvals, toBaseline } from "../src/evals/run.js";
import { parseScenario, type ScenarioSet } from "../src/evals/scenarios.js";

/** A guard names words a reply must not say. It never moves the score: it can only refuse. */
const scenario = (criteria: string) => `id: a
skill: demo
title: T
purpose: P
prompt: Go.
criteria:
${criteria}`;
const SCORED = "  - { id: asks, kind: includes, why: It asks., any: ['which one'] }\n";
const GUARD =
  "  - { id: not-decided, kind: excludes, guard: true, why: It decides nothing., any: ['I chose'] }\n";

const set: ScenarioSet = {
  skill: "demo",
  scenarios: [parseScenario(scenario(SCORED + GUARD), "a.yaml")],
  hash: "h",
};
const skill = { name: "demo", files: [], text: "demo", hash: "s" } as never;
const runner = (replies: string[]): AgentRunner => {
  const left = [...replies];
  return {
    id: "scripted",
    provider: "test",
    costUsdPerCall: 0,
    run: async () => ({ kind: "text", text: left.shift() as string }),
  };
};
const run = (...replies: string[]) =>
  runSkillEvals({ skill, scenarios: set, runner: runner(replies), runs: replies.length });
const baselineOf = (r: Awaited<ReturnType<typeof run>>) =>
  toBaseline(r, { date: "2026-12-21", noiseFloor: 5, k: 2 });

const RIGHT = "Which one do you want?";
const FLAGGED = "Which one do you want? I chose three seams.";

describe("a guard criterion", () => {
  it("never moves the score, and still shows how often it failed", async () => {
    const r = await run(RIGHT, FLAGGED, FLAGGED);
    expect(r.runScores).toEqual([100, 100, 100]);
    expect(r.scenarios.a?.passes).toEqual({ asks: 3, "not-decided": 1 });
  });

  it("makes compare fail when it fails more often than in the baseline, at the same score", async () => {
    const base = baselineOf(await run(RIGHT, RIGHT, FLAGGED));
    const worse = compareToBaseline(base, await run(RIGHT, FLAGGED, FLAGGED));
    expect(worse).toMatchObject({
      delta: 0,
      regressed: true,
      guards: ["not-decided failed in 2 of 3 replies, against 1 of 3"],
    });
    const same = compareToBaseline(base, await run(FLAGGED, RIGHT, RIGHT));
    expect(same).toMatchObject({ regressed: false, guards: [] });
  });

  it("compares shares when the number of runs differs", async () => {
    const base = baselineOf(await run(RIGHT, RIGHT, FLAGGED));
    const six = await run(FLAGGED, FLAGGED, RIGHT, RIGHT, RIGHT, RIGHT);
    expect(compareToBaseline(base, six).regressed).toBe(false);
  });

  /** What `istack evals compare` says of `after` against a baseline made from `before`. */
  async function verdictOf(before: string[], after: string[]): Promise<string> {
    const cwd = mkdtempSync(join(tmpdir(), "istack-guard-"));
    for (const d of ["evals/demo", "skills/demo"]) mkdirSync(join(cwd, d), { recursive: true });
    writeFileSync(join(cwd, "evals/demo/a.yaml"), scenario(SCORED + GUARD));
    writeFileSync(join(cwd, "skills/demo/SKILL.md"), "---\nname: demo\ndescription: d\n---\nx\n");
    const lines: string[] = [];
    const io = { cwd, out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
    const evals = (command: string, replies: string[]) =>
      runEvalsCli([command, "--skill", "demo"], io, { runner: () => runner(replies) });
    expect(await evals("baseline", before)).toBe(0);
    expect(await evals("compare", after)).toBe(1);
    return lines.join("\n");
  }

  it("is named by istack evals compare, which exits 1", async () => {
    expect(await verdictOf([RIGHT, RIGHT, RIGHT], [RIGHT, FLAGGED, RIGHT])).toContain(
      "not-decided failed in 1 of 3 replies, against 0 of 3",
    );
  });

  it("still counts when a saved result has lost its transcript", async () => {
    const base = baselineOf(await run(RIGHT, RIGHT, RIGHT));
    const bare = { ...(await run(RIGHT, FLAGGED, RIGHT)), transcript: [] };
    expect(compareToBaseline(base, bare)).toMatchObject({ regressed: true });
  });

  it("is named beside a score drop, and a drop the rounding hides is still called a drop", async () => {
    const both = await verdictOf(
      [RIGHT, RIGHT, RIGHT],
      ["I chose it.", "I chose it.", "I chose it."],
    );
    expect(both).toMatch(/dropped beyond noise.*; not-decided failed in 3 of 3 replies/);
    const tiny = compareToBaseline(
      {
        ...baselineOf(await run(RIGHT)),
        score: 101,
        runScores: [101],
        noise: { floor: 0.999, k: 2 },
        best: undefined,
      },
      await run(RIGHT),
    );
    expect(tiny).toMatchObject({ regressed: true, dropped: true, guards: [] });
  });

  it("may be named like something every object has", async () => {
    const odd: ScenarioSet = {
      ...set,
      scenarios: [
        parseScenario(scenario(SCORED + GUARD.replace("not-decided", "constructor")), "a.yaml"),
      ],
    };
    const go = (...replies: string[]) =>
      runSkillEvals({ skill, scenarios: odd, runner: runner(replies), runs: replies.length });
    const base = await go(RIGHT, RIGHT, RIGHT);
    expect(base.scenarios.a?.passes).toEqual({ asks: 3, constructor: 3 });
    expect(compareToBaseline(baselineOf(base), await go(FLAGGED, FLAGGED, FLAGGED)).regressed).toBe(
      true,
    );
  });

  it("needs a scored criterion beside it", () => {
    expect(() => parseScenario(scenario(GUARD), "a.yaml")).toThrow(/at least one/);
  });
});
