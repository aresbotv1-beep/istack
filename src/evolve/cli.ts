import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { CliIo } from "../cli.js";
import {
  type ClimbChange,
  DECISION_TSV_HEADER,
  type DecisionRow,
  decisionTsvRow,
  noiseOf,
  runClimb,
} from "../climb/engine.js";
import { median } from "../council/stats.js";
import { type AgentRunner, claudeRunner, codexRunner } from "../evals/agents.js";
import { baselinePath } from "../evals/cli.js";
import { type EvalResult, runSkillEvals } from "../evals/run.js";
import { loadScenarios, type ScenarioSet, selectSplit } from "../evals/scenarios.js";
import { baselineSchema, SPLITS, type Split } from "../evals/schema.js";
import { applyDegrade, loadDegrade, loadSkill, type SkillText } from "../evals/skill.js";
import { EvolveStop, Meter } from "./meter.js";
import {
  evidenceOf,
  maxReplyChars,
  type Proposal,
  proposerRequest,
  readProposal,
} from "./propose.js";
import { git, SkillTree } from "./tree.js";

export interface EvolveDeps {
  /** Builds the agent under test, which also proposes. Defaults to the real CLI adapters. */
  runner?: (spec: { runner: string; model?: string }) => AgentRunner;
}

const USAGE =
  "usage: istack evolve <skill> [--runs 3] [--budget 5] [--runner claude|codex] [--log <path>]";

const MIN_SCENARIOS = 3;
/** The same noise rule as `istack evals`: max(5 points, 2 × the median absolute deviation). */
const NOISE_FLOOR = 5;
const NOISE_K = 2;

/** A decision row; the baseline is missing when nothing was measured yet. */
type Row = Omit<DecisionRow, "baselineMedian"> & { baselineMedian?: number };

/**
 * `args` are the words after `evolve`. Exit codes: 0 a better version was kept and committed,
 * 1 refused, nothing kept or stopped at the budget, 2 bad arguments, or it could not finish.
 */
export async function runEvolveCli(
  args: string[],
  io: CliIo,
  deps: EvolveDeps = {},
): Promise<number> {
  let flags: { runs: string; budget: string; runner: string; log?: string };
  let words: string[];
  try {
    ({ values: flags, positionals: words } = parseArgs({
      args,
      options: {
        runs: { type: "string", default: "3" },
        budget: { type: "string", default: "5" },
        runner: { type: "string", default: "claude" },
        log: { type: "string" },
      },
      strict: true,
      allowPositionals: true,
    }));
  } catch (error) {
    return usage(io, (error as Error).message);
  }
  const [name, ...extra] = words;
  if (!name || extra.length > 0) return usage(io);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) return usage(io, `not a skill name: ${name}`);
  const runs = Number(flags.runs);
  if (!Number.isInteger(runs) || runs < 3)
    return usage(io, "--runs is a whole number, at least 3 (a median of fewer is not a median)");
  const budget = Number(flags.budget);
  if (!(budget > 0) || !Number.isFinite(budget))
    return usage(io, "--budget is a positive number of dollars");
  if (flags.runner !== "claude" && flags.runner !== "codex")
    return usage(io, "--runner is claude or codex");

  const fail = (reason: string): number => {
    io.err(`evolve ${name}: could not run: ${oneLine(reason)}`);
    return 2;
  };
  const status = git(io.cwd, ["status", "--porcelain"]);
  if (status.code !== 0) return fail(`not a git working tree: ${status.stderr}`);
  if (status.stdout.trim() !== "")
    return fail("start from a clean tree, so a kept version is one commit of the skill alone");
  const log = resolve(io.cwd, flags.log ?? join(".artifacts", "evolve", name, "decision.tsv"));
  // The raw proposals are paid for, and a rejected one is nowhere else.
  const proposals = `${log}.proposals.md`;

  try {
    for (const given of [log, proposals]) {
      if (lstatSync(given, { throwIfNoEntry: false })?.isSymbolicLink())
        return fail(`${given} is a link; give the log a path of its own`);
      // Judge the folder the file would really land in, not a link to it.
      const path = realPath(given);
      const inside = relative(realpathSync(io.cwd), path);
      const ignored = git(io.cwd, ["check-ignore", "-q", path]).code;
      // Exit 1 is "in the repo, not ignored"; a path outside the repo is another error.
      if (ignored === 1 || (ignored !== 0 && !inside.startsWith("..") && !isAbsolute(inside)))
        return fail(`${path} is inside the repo and not git-ignored; put it under .artifacts/`);
    }
    const skill = loadSkill(io.cwd, name);
    const tree = SkillTree.open(io.cwd, skill);
    const runner = () => buildRunner(name, flags.runner, io, deps);
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, DECISION_TSV_HEADER);
    writeFileSync(proposals, "");
    return await evolve({ io, skill, tree, runner, runs, budget, log, proposals });
  } catch (error) {
    return fail((error as Error).message);
  }
}

async function evolve(run: {
  io: CliIo;
  skill: SkillText;
  tree: SkillTree;
  runner: () => AgentRunner;
  runs: number;
  budget: number;
  log: string;
  proposals: string;
}): Promise<number> {
  const { io, skill: base, tree, runs } = run;
  const name = base.name;
  const write = (row: Row) =>
    // The engine's type wants a baseline; its formatter prints "-" for a missing one.
    appendFileSync(run.log, decisionTsvRow(row as DecisionRow));
  let meter: Meter | undefined;
  /** Every ending goes through here: the spend, the log, then the outcome as the last line. */
  const end = (code: number, outcome: string): number => {
    if (meter) io.out(meter.summary());
    io.out(`log: ${run.log}`);
    (code === 2 ? io.err : io.out)(`evolve ${name}: ${oneLine(outcome)}`);
    return code;
  };
  const refuse = (row: Omit<Row, "iteration" | "decision">): number => {
    write({ iteration: 0, ...row, decision: "refuse" });
    return end(1, `refused: ${row.reason}`);
  };
  const stopped = (stop: EvolveStop): number => {
    if (stop.kind === "budget")
      return end(1, `stopped at the budget, nothing kept: ${stop.message}`);
    if (stop.kind === "agent") return end(2, `could not finish, nothing kept: ${stop.message}`);
    return end(1, `nothing kept: ${stop.message}`);
  };

  // 1. The free refusals: no agent has been called yet.
  let all: ScenarioSet;
  let degraded: { id: string; skill: SkillText };
  try {
    all = loadScenarios(io.cwd, name);
    const few = SPLITS.map((s) => ({ s, n: all.scenarios.filter((x) => x.split === s).length }));
    if (few.some(({ n }) => n < MIN_SCENARIOS))
      throw new Error(
        `${few.map(({ s, n }) => `${s} has ${n}`).join(", ")} scenarios; each split needs ${MIN_SCENARIOS}`,
      );
    degraded = degradedSkill(io.cwd, base);
  } catch (error) {
    return refuse({ change: name, reason: (error as Error).message });
  }
  const sets = Object.fromEntries(SPLITS.map((s) => [s, selectSplit(all, s)])) as Record<
    Split,
    ScenarioSet
  >;

  const spend = new Meter(run.runner(), run.budget);
  meter = spend;
  const agent = spend.evalRunner();
  /** Set by the first thing that ends the run early; the log then gets this plain reason. */
  let stop: EvolveStop | undefined;
  const halt = (kind: EvolveStop["kind"], reason: string): EvolveStop => {
    stop ??= new EvolveStop(kind, reason);
    return stop;
  };
  /** One measurement. Throws rather than return a score from a run that did not complete. */
  const measure = async (
    label: string,
    skill: SkillText,
    split: Split,
    times: number,
  ): Promise<EvalResult> => {
    const r = await runSkillEvals({ skill, scenarios: sets[split], runner: agent, runs: times });
    if (spend.stop) throw halt("budget", spend.stop.message);
    if (r.status !== "complete") throw halt("agent", `an agent call failed: ${r.reason}`);
    const drift = tree.drift();
    if (drift) throw halt("agent", drift);
    io.out(`${label} on ${split}: ${r.score} (${r.runScores.join(", ")})`);
    return r;
  };
  const noise = (a: number[], b: number[]) => noiseOf(a, b, NOISE_FLOOR, NOISE_K);

  // 2. The baseline, and whether there is room above it.
  let baseline: number[];
  try {
    baseline = (await measure("current skill", base, "keep", runs)).runScores;
  } catch (error) {
    if (!stop) throw error;
    write({ iteration: 0, change: name, decision: "refuse", reason: stop.message });
    return stopped(stop);
  }
  const start = median(baseline);
  const startNoise = noise(baseline, baseline);
  if (!(100 - start > startNoise))
    return refuse({
      change: name,
      baselineMedian: start,
      noise: startNoise,
      reason: `no room to improve: the keep score is ${start} of 100, and a gain must be more than ${startNoise}`,
    });

  // 3. The climb: the degraded skill must score worse, then one move, the proposal. Every skill is
  // measured from memory, so apply and revert touch no file. The proposer is only asked when the
  // move is applied, which is after the sensitivity check passed.
  let current = base;
  let candidate: Extract<Proposal, { kind: "candidate" }> | undefined;
  let commit: string | undefined;
  let heldBack = "";
  let won: DecisionRow | undefined;
  const swap = (id: string, apply: () => Promise<SkillText>): ClimbChange => ({
    id,
    expectedGain: 1,
    cost: 1,
    apply: async () => {
      current = await apply();
    },
    revert: async () => {
      current = base;
    },
  });
  const propose = async (): Promise<SkillText> => {
    const pick = await measure("current skill", base, "pick", 1);
    const evidence = evidenceOf(sets.pick.scenarios, pick.transcript);
    let problem: string | undefined;
    for (const attempt of [1, 2]) {
      const reply = await spend
        .propose(proposerRequest(base, evidence, problem), maxReplyChars(base))
        .catch((error: Error) => {
          // The meter only throws when the budget turns the call down.
          throw halt("budget", error.message);
        });
      if (reply.kind === "error") throw halt("agent", `the proposer call failed: ${reply.message}`);
      appendFileSync(run.proposals, `# Proposal ${attempt}\n\n${reply.text.trimEnd()}\n\n`);
      const read = readProposal(reply.text, base, all.scenarios);
      if (read.kind === "keep-base") throw halt("keep-base", `KEEP_BASE: ${read.reason}`);
      if (read.kind === "candidate") {
        io.out(`proposal: changes ${read.changed.join(", ")}`);
        if (read.notes) io.out(read.notes);
        candidate = read;
        return read.skill;
      }
      problem = read.error;
      io.out(`proposal ${attempt} is not valid: ${problem}`);
    }
    throw halt("keep-base", `KEEP_BASE: both proposals were invalid, the last because ${problem}`);
  };

  let first = true;
  const result = await runClimb({
    target: 100,
    minAttempts: 1,
    runs,
    noiseFloor: NOISE_FLOOR,
    k: NOISE_K,
    confirm: true,
    sensitivity: swap(degraded.id, async () => degraded.skill),
    moves: [swap(name, propose)],
    harness: {
      measure: async (times) => {
        // The engine's first measurement is the baseline, already paid for above.
        if (first) {
          first = false;
          return baseline;
        }
        const label = current === degraded.skill ? "degraded skill" : "proposed skill";
        return (await measure(label, current, "keep", times)).runScores;
      },
      regressions: async () => {
        const was = (await measure("current skill", base, "holdout", runs)).runScores;
        const now = (await measure("proposed skill", current, "holdout", runs)).runScores;
        const n = noise(was, now);
        const green = median(now) - median(was) >= -n;
        heldBack = `held-back score ${median(now)} against the base's ${median(was)} (noise ${n})`;
        return { green, detail: heldBack };
      },
      fingerprint: async () =>
        `${loadScenarios(io.cwd, name).hash} ${degradedSkill(io.cwd, base).skill.hash}`,
      // Nothing is written before the keep, so any difference is someone else's edit.
      restored: async () => {
        const drift = tree.drift();
        if (drift) halt("agent", drift);
        return !drift;
      },
      commit: async (_change, summary) => {
        const kept = candidate as NonNullable<typeof candidate>;
        const message = summary.replace(/^climb:/, "evolve:");
        const made = tree.keep(kept.skill, kept.changed, message);
        commit = made.commit;
        for (const note of made.notes) io.out(note);
      },
    },
    record: (row) => {
      // A keep is only true once its commit exists; until then the row waits.
      if (row.decision === "keep") won = { ...row, reason: `${row.reason}; ${heldBack}` };
      else write(stop ? { ...row, reason: stop.message } : row);
    },
  }).catch((error: Error) => {
    if (!won) throw error;
    write({ ...won, decision: "revert", reason: `won, but was not committed: ${error.message}` });
    return error;
  });

  if (result instanceof Error)
    return end(
      2,
      `could not finish, nothing kept: the proposal won, but was not committed: ${result.message}`,
    );
  if (won && commit) {
    const to = result.finalMedian;
    let unlogged = "";
    try {
      write(won);
    } catch (error) {
      // The commit stands, so the outcome is still a keep; only its row is missing.
      unlogged = `, but its row in the log could not be written: ${(error as Error).message}`;
    }
    io.out("the commit holds exactly what was measured, so this repo's commit hooks did not run");
    io.out(`the ${name} baseline is now stale: run \`istack evals baseline --skill ${name}\``);
    return end(
      0,
      `kept in ${commit.slice(0, 7)} (median ${won.baselineMedian} -> ${to})${unlogged}`,
    );
  }
  if (stop) return stopped(stop);
  if (result.status === "insensitive") return end(1, `refused: ${result.reason}`);
  if (result.status === "broken") return end(2, `could not finish, nothing kept: ${result.reason}`);
  return end(1, `nothing kept: ${result.rows.at(-1)?.reason}`);
}

/** The skill made worse by its spec in evals/degraded. Throws when it has none that works. */
function degradedSkill(cwd: string, skill: SkillText): { id: string; skill: SkillText } {
  const dir = join(cwd, "evals", "degraded");
  const files = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith(".json"))
        .sort()
    : [];
  const unreadable: string[] = [];
  for (const file of files) {
    let spec: ReturnType<typeof loadDegrade>;
    try {
      spec = loadDegrade(join(dir, file));
    } catch (error) {
      unreadable.push((error as Error).message);
      continue;
    }
    if (spec.skill !== skill.name) continue;
    let worse: SkillText;
    try {
      worse = applyDegrade(skill, spec);
    } catch (error) {
      throw new Error(`evals/degraded/${file} does not apply: ${(error as Error).message}`);
    }
    if (worse.hash === skill.hash)
      throw new Error(`evals/degraded/${file} changes nothing in ${skill.name}`);
    return { id: file.replace(/\.json$/, ""), skill: worse };
  }
  throw new Error(
    [`no degrade spec for ${skill.name} in evals/degraded`, ...unreadable].join("; "),
  );
}

/** On the model the skill's baseline was made with, as `istack evals` does. */
function buildRunner(name: string, runner: string, io: CliIo, deps: EvolveDeps): AgentRunner {
  const path = baselinePath(io.cwd, name);
  const parsed = existsSync(path)
    ? baselineSchema.safeParse(JSON.parse(readFileSync(path, "utf8")))
    : undefined;
  const made = parsed?.success ? parsed.data.producedBy : undefined;
  const spec: { runner: string; model?: string } = { runner };
  if (made?.runner.startsWith(runner) && made.model !== "unknown" && !made.model.includes(","))
    spec.model = made.model;
  if (spec.model) io.out(`model ${spec.model} (from the ${name} baseline)`);
  if (deps.runner) return deps.runner(spec);
  return runner === "codex" ? codexRunner(spec) : claudeRunner(spec);
}

/** `path` with the links in its existing folders followed. */
function realPath(path: string): string {
  const folder = dirname(path);
  if (folder === path) return path;
  return join(existsSync(folder) ? realpathSync(folder) : realPath(folder), basename(path));
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function usage(io: CliIo, reason?: string): number {
  io.err(reason ? `${reason}\n${USAGE}` : USAGE);
  return 2;
}
