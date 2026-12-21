import { noiseOf } from "../climb/engine.js";
import type { Judge } from "../council/run.js";
import type { CouncilLog } from "../council/schema.js";
import { median } from "../council/stats.js";
import { type AgentReply, type AgentRunner, buildRequest } from "./agents.js";
import { type ScenarioSet, splitHash } from "./scenarios.js";
import { type Baseline, isGuard, type Split } from "./schema.js";
import { type CriterionResult, scoreCriterion } from "./score.js";
import type { SkillText } from "./skill.js";
import { scoreTaste } from "./taste.js";

/**
 * The scoring rule, in one place:
 *
 *   criterion  deterministic: 1 pass, 0 fail · taste: council score / 10 (only with --taste)
 *   guard      no part of any score; failing one in a larger share of replies is a regression too
 *   scenario   100 × Σ(weight × criterion) / Σ weight            (one run)
 *   run        mean of the scenario scores in that run
 *   skill      median of the run scores
 *   regressed  skill − baseline < −noise, noise = max(floor, k × MAD(baseline runs), k × MAD(runs))
 *
 * The noise rule is the climb's (`noiseOf`), so "a skill edit must not lower the eval score" means
 * the same thing here as a climb's keep rule. A run with a failed agent call, an unscored taste
 * criterion or a budget stop gives no score: the result says so instead of guessing.
 */

export interface TasteOptions {
  judges: Judge[];
  stageDir: string;
}

export interface EvalInput {
  skill: SkillText;
  scenarios: ScenarioSet;
  runner: AgentRunner;
  /** Runs per scenario. The skill score is the median of the run scores. */
  runs: number;
  /** Dollars all agent and judge calls may spend together. Default: unlimited. */
  budgetUsd?: number;
  /** Score taste criteria through the council. Off by default: deterministic only. */
  taste?: TasteOptions;
  /** Called with every reply as it arrives, so a crash still leaves the transcript. */
  record?: (entry: TranscriptEntry) => void;
  now?: () => string;
}

export interface TranscriptEntry {
  run: number;
  scenario: string;
  reply?: string;
  error?: string;
  model?: string;
  costUsd: number;
  costSource: "measured" | "estimated";
  criteria: (CriterionResult & { weight: number; points?: number })[];
  score?: number;
}

export interface ScenarioOutcome {
  /** One score per completed run, 0–100. */
  runs: number[];
  median?: number;
  passes: Record<string, number>;
  /** The ids that are guards, when there are any. */
  guards?: string[];
}

export interface EvalResult {
  status: "complete" | "budget" | "incomplete";
  reason: string;
  skill: string;
  skillHash: string;
  scenariosHash: string;
  runner: { id: string; provider: string; model: string };
  runs: number;
  mode: "deterministic" | "council";
  costUsd: number;
  costSource: "measured" | "estimated" | "mixed";
  runScores: number[];
  /** Median of runScores; absent unless status is complete. */
  score?: number;
  scenarios: Record<string, ScenarioOutcome>;
  transcript: TranscriptEntry[];
}

export async function runSkillEvals(input: EvalInput): Promise<EvalResult> {
  if (!Number.isInteger(input.runs) || input.runs < 1)
    throw new Error("runs must be a whole number of at least 1");
  const budget = input.budgetUsd ?? Number.POSITIVE_INFINITY;
  const { skill, scenarios, runner } = input;
  const transcript: TranscriptEntry[] = [];
  const outcomes: Record<string, ScenarioOutcome> = Object.fromEntries(
    scenarios.scenarios.map((s) => {
      const checks = s.criteria.filter((c) => c.kind !== "taste");
      const guards = checks.filter(isGuard).map((c) => c.id);
      // Every id starts at 0, so none can be read off the object's own prototype ("constructor").
      const passes = Object.fromEntries(checks.map((c) => [c.id, 0]));
      return [s.id, { runs: [], passes, ...(guards.length > 0 ? { guards } : {}) }];
    }),
  );
  const runScores: number[] = [];
  const models = new Set<string>();
  const sources = new Set<"measured" | "estimated">();
  const logs = new Map<string, CouncilLog | undefined>();
  let spent = 0;
  let stop: { status: EvalResult["status"]; reason: string } | undefined;

  for (let run = 1; run <= input.runs && !stop; run += 1) {
    const perScenario: number[] = [];
    for (const scenario of scenarios.scenarios) {
      if (spent + runner.costUsdPerCall > budget + 1e-9) {
        stop = {
          status: "budget",
          reason: `budget: stopped before run ${run} of ${scenario.id}; $${spent.toFixed(2)} of $${budget.toFixed(2)} spent`,
        };
        break;
      }
      const reply: AgentReply = await runner
        .run(buildRequest(skill, scenario))
        .catch((error: Error) => ({ kind: "error", message: error.message }));
      const measured = typeof reply.costUsd === "number";
      const cost = measured ? (reply.costUsd as number) : runner.costUsdPerCall;
      spent += cost;
      sources.add(measured ? "measured" : "estimated");
      const entry: TranscriptEntry = {
        run,
        scenario: scenario.id,
        costUsd: cost,
        costSource: measured ? "measured" : "estimated",
        criteria: [],
      };
      if (reply.kind === "error") {
        entry.error = reply.message;
        transcript.push(entry);
        input.record?.(entry);
        stop = { status: "incomplete", reason: `run ${run} of ${scenario.id}: ${reply.message}` };
        break;
      }
      entry.reply = reply.text;
      if (reply.model) {
        entry.model = reply.model;
        models.add(reply.model);
      }

      let total = 0;
      let weights = 0;
      for (const criterion of scenario.criteria) {
        if (criterion.kind === "taste") {
          if (!input.taste) continue;
          const key = `${scenario.id}/${criterion.id}`;
          const taste = await scoreTaste({
            scenario,
            criterion,
            reply: reply.text,
            judges: input.taste.judges,
            log: logs.get(key),
            seed: run,
            budgetUsd: budget - spent,
            stageDir: input.taste.stageDir,
            now: input.now,
          });
          logs.set(key, taste.log);
          spent += taste.costUsd;
          if (taste.score === undefined) {
            entry.criteria.push({
              id: criterion.id,
              pass: false,
              detail: `no score: ${taste.reason}`,
              weight: criterion.weight,
            });
            stop = {
              status: "incomplete",
              reason: `run ${run} of ${scenario.id}, ${criterion.id}: no score (${taste.reason})`,
            };
            break;
          }
          const points = taste.score / 10;
          entry.criteria.push({
            id: criterion.id,
            pass: points >= 0.5,
            detail: `council ${taste.score}/10`,
            weight: criterion.weight,
            points,
          });
          total += criterion.weight * points;
          weights += criterion.weight;
          continue;
        }
        const result = scoreCriterion(criterion, reply.text);
        const weight = isGuard(criterion) ? 0 : criterion.weight;
        entry.criteria.push({ ...result, weight });
        if (result.pass) {
          const { passes } = outcomes[scenario.id] as ScenarioOutcome;
          passes[criterion.id] = (passes[criterion.id] as number) + 1;
          total += weight;
        }
        weights += weight;
      }
      if (stop) {
        transcript.push(entry);
        input.record?.(entry);
        break;
      }
      entry.score = round((100 * total) / weights);
      (outcomes[scenario.id] as ScenarioOutcome).runs.push(entry.score);
      perScenario.push(entry.score);
      transcript.push(entry);
      input.record?.(entry);
    }
    if (!stop) runScores.push(round(perScenario.reduce((a, b) => a + b, 0) / perScenario.length));
  }

  for (const outcome of Object.values(outcomes)) {
    if (outcome.runs.length > 0) outcome.median = median(outcome.runs);
  }
  const costSource =
    sources.size === 2 ? "mixed" : sources.has("measured") ? "measured" : "estimated";
  const result: EvalResult = {
    status: stop?.status ?? "complete",
    reason: stop?.reason ?? `${input.runs} runs of ${scenarios.scenarios.length} scenarios`,
    skill: skill.name,
    skillHash: skill.hash,
    scenariosHash: scenarios.hash,
    runner: {
      id: runner.id,
      provider: runner.provider,
      model: [...models].sort().join(", ") || runner.model || "unknown",
    },
    runs: input.runs,
    mode: input.taste ? "council" : "deterministic",
    costUsd: round(spent, 6),
    costSource,
    runScores,
    scenarios: outcomes,
    transcript,
  };
  if (!stop) result.score = median(runScores);
  return result;
}

/**
 * `previous` is the baseline being replaced. Its best carries over while the scenarios, runner,
 * model and mode stay the same; any of those changing starts a new best from this run.
 */
export function toBaseline(
  result: EvalResult,
  options: { date: string; noiseFloor: number; k: number },
  previous?: Baseline,
): Baseline {
  if (result.status !== "complete" || result.score === undefined) {
    throw new Error(`no baseline from an ${result.status} run: ${result.reason}`);
  }
  const mine = {
    score: result.score,
    runScores: result.runScores,
    skillHash: result.skillHash,
    date: options.date,
  };
  const sameSet =
    previous !== undefined &&
    previous.scenariosHash === result.scenariosHash &&
    previous.producedBy.runner === result.runner.id &&
    previous.producedBy.model === result.runner.model &&
    previous.producedBy.mode === result.mode;
  const before = sameSet
    ? (previous.best ?? {
        score: previous.score,
        runScores: previous.runScores,
        skillHash: previous.skillHash,
        date: previous.producedBy.date,
      })
    : undefined;
  const best = before && before.score > mine.score ? before : mine;
  return {
    version: 1,
    skill: result.skill,
    skillHash: result.skillHash,
    scenariosHash: result.scenariosHash,
    producedBy: {
      runner: result.runner.id,
      provider: result.runner.provider,
      model: result.runner.model,
      runs: result.runs,
      date: options.date,
      mode: result.mode,
      costUsd: result.costUsd,
      costSource: result.costSource,
    },
    score: result.score,
    runScores: result.runScores,
    noise: { floor: options.noiseFloor, k: options.k },
    best,
    scenarios: Object.fromEntries(
      Object.entries(result.scenarios).map(([id, s]) => [
        id,
        { median: s.median ?? 0, runs: s.runs, passes: s.passes },
      ]),
    ),
  };
}

/**
 * Per-run scores of the scenarios `ids` alone: run i scores the mean of those scenarios' scores in
 * run i, exactly what `run --split` computes from the same replies. Throws when a scenario is
 * missing or has a different number of runs.
 */
function splitRunScores(
  skill: string,
  scenarios: Record<string, { runs: number[] }>,
  runs: number,
  ids: string[],
): number[] {
  const picked = ids.map((id) => {
    const s = scenarios[id];
    if (!s) throw new Error(`the ${skill} results have no scenario ${id}`);
    if (s.runs.length !== runs)
      throw new Error(`the ${skill} results have ${s.runs.length} runs of ${id}`);
    return s;
  });
  return Array.from({ length: runs }, (_, run) =>
    round(picked.reduce((sum, s) => sum + (s.runs[run] as number), 0) / picked.length),
  );
}

/**
 * One split of a whole-skill baseline, as if only `ids` (that split's scenarios) had been run. A
 * split needs no baseline file of its own. The best is dropped: it was recorded for the whole set.
 */
export function splitBaseline(baseline: Baseline, split: Split, ids: string[]): Baseline {
  const runScores = splitRunScores(
    baseline.skill,
    baseline.scenarios,
    baseline.runScores.length,
    ids,
  );
  const { best: _best, ...rest } = baseline;
  return {
    ...rest,
    scenariosHash: splitHash(baseline.scenariosHash, split),
    score: median(runScores),
    runScores,
    scenarios: Object.fromEntries(
      ids.map((id) => [id, baseline.scenarios[id] as Baseline["scenarios"][string]]),
    ),
  };
}

/** One split of a complete whole-skill result, as if only `ids` had been run (`compare --from`). */
export function splitResult(result: EvalResult, split: Split, ids: string[]): EvalResult {
  if (result.status !== "complete")
    throw new Error(`the saved ${result.skill} run is ${result.status}: ${result.reason}`);
  const runScores = splitRunScores(result.skill, result.scenarios, result.runScores.length, ids);
  const keep = new Set(ids);
  return {
    ...result,
    reason: `${result.reason}, ${split} split (${ids.length} scenarios)`,
    scenariosHash: splitHash(result.scenariosHash, split),
    runScores,
    score: median(runScores),
    scenarios: Object.fromEntries(ids.map((id) => [id, result.scenarios[id] as ScenarioOutcome])),
    transcript: result.transcript.filter((t) => keep.has(t.scenario)),
  };
}

/**
 * The guards `now` fails in a larger share of replies than `was`, over the same scenarios: one plain
 * line each, none when it holds. Guards are counted one by one, so failing one less buys nothing.
 */
export function worseGuards(
  was: { scenarios: Record<string, ScenarioOutcome> },
  now: { scenarios: Record<string, ScenarioOutcome> },
): string[] {
  /** Guard id to the scenarios that have it. */
  const guards = new Map<string, Set<string>>();
  for (const [scenario, s] of Object.entries(now.scenarios))
    for (const id of s.guards ?? []) guards.set(id, (guards.get(id) ?? new Set()).add(scenario));
  return [...guards].flatMap(([id, where]) => {
    const count = (scenarios: Record<string, ScenarioOutcome>) => {
      const of = [...where].map((s) => scenarios[s]).filter((s) => s !== undefined);
      const replies = of.reduce((n, s) => n + s.runs.length, 0);
      return { replies, failed: replies - of.reduce((n, s) => n + (s.passes[id] ?? 0), 0) };
    };
    const a = count(was.scenarios);
    const b = count(now.scenarios);
    return b.failed * a.replies > a.failed * b.replies
      ? [`${id} failed in ${b.failed} of ${b.replies} replies, against ${a.failed} of ${a.replies}`]
      : [];
  });
}

export interface Comparison {
  comparable: boolean;
  /** Why the two cannot be compared, when they cannot. */
  reasons: string[];
  baselineScore: number;
  score?: number;
  delta?: number;
  noise: number;
  /** The best score recorded for these scenarios, when the baseline keeps one. */
  best?: number;
  /** Below that best by more than its noise: a drop that came in small steps. */
  belowBest?: boolean;
  /** The guards the run fails more often than the baseline did (see `worseGuards`). */
  guards: string[];
  /** Below the baseline by more than the noise. */
  dropped?: boolean;
  regressed: boolean;
}

/**
 * Does `result` score lower than `baseline` beyond noise, or fail a guard more often? Refuses to
 * compare unlike runs.
 */
export function compareToBaseline(baseline: Baseline, result: EvalResult): Comparison {
  const reasons: string[] = [];
  if (result.status !== "complete" || result.score === undefined)
    reasons.push(`the run is ${result.status}: ${result.reason}`);
  if (result.scenariosHash !== baseline.scenariosHash) {
    reasons.push(
      "the scenarios changed since the baseline; write a new baseline before the skill edit",
    );
  }
  if (result.mode !== baseline.producedBy.mode)
    reasons.push(`mode ${result.mode} vs baseline ${baseline.producedBy.mode}`);
  if (result.runner.id !== baseline.producedBy.runner) {
    reasons.push(`runner ${result.runner.id} vs baseline ${baseline.producedBy.runner}`);
  }
  const model = result.runner.model;
  const baselineModel = baseline.producedBy.model;
  if (model !== "unknown" && baselineModel !== "unknown" && model !== baselineModel) {
    reasons.push(`model ${model} vs baseline ${baselineModel}`);
  }
  const noise = noiseOf(
    baseline.runScores,
    result.runScores.length > 0 ? result.runScores : [0],
    baseline.noise.floor,
    baseline.noise.k,
  );
  if (reasons.length > 0 || result.score === undefined) {
    return {
      comparable: false,
      reasons,
      baselineScore: baseline.score,
      noise,
      guards: [],
      regressed: false,
    };
  }
  const delta = round(result.score - baseline.score);
  const best = baseline.best;
  const bestNoise = best
    ? noiseOf(best.runScores, result.runScores, baseline.noise.floor, baseline.noise.k)
    : 0;
  const belowBest = best ? result.score - best.score < -bestNoise : false;
  const guards = worseGuards(baseline, result);
  const dropped = delta < -noise;
  return {
    comparable: true,
    reasons,
    baselineScore: baseline.score,
    score: result.score,
    delta,
    noise: round(noise),
    ...(best ? { best: best.score, belowBest } : {}),
    guards,
    dropped,
    regressed: dropped || belowBest || guards.length > 0,
  };
}

function round(value: number, places = 2): number {
  const f = 10 ** places;
  return Math.round(value * f) / f;
}
