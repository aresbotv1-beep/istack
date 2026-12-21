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

  it("is named by istack evals compare, which exits 1", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "istack-guard-"));
    for (const d of ["evals/demo", "skills/demo"]) mkdirSync(join(cwd, d), { recursive: true });
    writeFileSync(join(cwd, "evals/demo/a.yaml"), scenario(SCORED + GUARD));
    writeFileSync(join(cwd, "skills/demo/SKILL.md"), "---\nname: demo\ndescription: d\n---\nx\n");
    const lines: string[] = [];
    const io = { cwd, out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
    const evals = (command: string, replies: string[]) =>
      runEvalsCli([command, "--skill", "demo"], io, { runner: () => runner(replies) });
    expect(await evals("baseline", [RIGHT, RIGHT, RIGHT])).toBe(0);
    expect(await evals("compare", [RIGHT, FLAGGED, RIGHT])).toBe(1);
    expect(lines.join("\n")).toContain("not-decided failed in 1 of 3 replies, against 0 of 3");
  });

  it("needs a scored criterion beside it", () => {
    expect(() => parseScenario(scenario(GUARD), "a.yaml")).toThrow(/at least one/);
  });
});
