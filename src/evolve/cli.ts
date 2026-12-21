import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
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
import { type EvalResult, runSkillEvals, worseGuards } from "../evals/run.js";
import { loadScenarios, type ScenarioSet, selectSplit } from "../evals/scenarios.js";
import { baselineSchema, SPLITS, type Split } from "../evals/schema.js";
import { applyDegrade, loadDegrade, type SkillText } from "../evals/skill.js";
import { type Claim, claim } from "./claim.js";
import { improve, type Pool, pickNote, rejectedEdits, type Verdict } from "./improve.js";
import { ledgerLines, ledgerOf } from "./ledger.js";
import { EvolveStop, Meter } from "./meter.js";
import { appendRejected, readRejected, SHOWN_CHARS, SHOWN_EDITS, triedBefore } from "./rejected.js";
import { git, StartingCommit } from "./tree.js";

export interface EvolveDeps {
  /** Builds the agent under test, which also proposes and composes. Defaults to the real CLI adapters. */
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
    return fail("start from a clean tree, so what is measured is what is committed");
  const log = resolve(io.cwd, flags.log ?? join(".artifacts", "evolve", name, "decision.tsv"));
  // The raw proposals are paid for, and a rejected one is nowhere else.
  const files: RunFiles = {
    log,
    proposals: `${log}.proposals.md`,
    ledger: `${log}.ledger.json`,
    // Shared by every run, and by every log in this folder.
    rejected: join(dirname(log), "rejected.jsonl"),
    lock: `${log}.lock`,
  };
  if (basename(log).toLowerCase() === basename(files.rejected))
    return usage(io, "--log can't be rejected.jsonl: that file keeps the edits of every run");
  if (/\.(lock|ledger\.json|proposals\.md)$/i.test(log))
    return usage(io, "--log can't end in .lock, .ledger.json or .proposals.md: a run writes those");

  try {
    for (const given of Object.values(files)) {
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
    const from = StartingCommit.open(io.cwd, name);
    const runner = () => buildRunner(from, flags.runner, io, deps);
    mkdirSync(dirname(log), { recursive: true });
    const held = claim(files.lock);
    try {
      writeFileSync(log, DECISION_TSV_HEADER);
      writeFileSync(files.proposals, "");
      rmSync(files.ledger, { force: true });
      // Fails here, before anything is paid for, when the log can't be added to.
      appendFileSync(files.rejected, "");
      return await evolve({ io, from, held, runner, runs, budget, files });
    } finally {
      held.release();
    }
  } catch (error) {
    return fail((error as Error).message);
  }
}

interface RunFiles {
  log: string;
  proposals: string;
  ledger: string;
  rejected: string;
  lock: string;
}

async function evolve(run: {
  io: CliIo;
  from: StartingCommit;
  held: Claim;
  runner: () => AgentRunner;
  runs: number;
  budget: number;
  files: RunFiles;
}): Promise<number> {
  const { io, from, runs, files } = run;
  const base = from.skill;
  const name = base.name;
  const write = (row: Row) =>
    // The engine's type wants a baseline; its formatter prints "-" for a missing one.
    appendFileSync(files.log, decisionTsvRow(row as DecisionRow));
  let meter: Meter | undefined;
  /** Nothing is proposed until the refusals are past, so until then no pick run is expected. */
  const pool: Pool = { invalid: [], candidates: [], expected: { rollouts: 0, sessions: 0 } };
  const ledger = (spend: Meter) => ledgerOf(spend, pool.expected, sets.pick.scenarios.length);
  /** For a file that only records what happened: failing to write it changes no outcome. */
  const save = (what: string, write: () => void) => {
    try {
      write();
    } catch (error) {
      io.out(`${what} could not be written: ${(error as Error).message}`);
    }
  };
  /**
   * Every ending goes through here: the ledger, the log, then the outcome as the last line. A win
   * had its ledger checked before its commit was made.
   */
  const end = (code: number, outcome: string): number => {
    if (meter) {
      const l = ledger(meter);
      for (const line of ledgerLines(l)) io.out(line);
      io.out(meter.summary());
      save("the ledger", () =>
        writeFileSync(
          files.ledger,
          `${JSON.stringify({ skill: name, commit: from.head, date: today(), ...l }, null, 2)}\n`,
        ),
      );
      if (l.problem && code !== 2) {
        code = 2;
        outcome = `could not finish, nothing kept: ${l.problem}`;
      }
    }
    io.out(`log: ${files.log}`);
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
    if (stop.kind !== "keep-base") return end(2, `could not finish, nothing kept: ${stop.message}`);
    return end(1, `nothing kept: ${stop.message}`);
  };

  // 1. The free refusals: no agent has been called yet.
  let all: ScenarioSet;
  let degraded: Degraded;
  const tests = mkdtempSync(join(tmpdir(), "istack-evolve-tests-"));
  try {
    from.copy([join("evals", name), join("evals", "degraded")], tests);
    all = loadScenarios(tests, name);
    const few = SPLITS.map((s) => ({ s, n: all.scenarios.filter((x) => x.split === s).length }));
    if (few.some(({ n }) => n < MIN_SCENARIOS))
      throw new Error(
        `${few.map(({ s, n }) => `${s} has ${n}`).join(", ")} scenarios; each split needs ${MIN_SCENARIOS}`,
      );
    degraded = degradedSkill(tests, base);
  } catch (error) {
    const reason = (error as Error).message.replaceAll(`${tests}/`, "");
    return refuse({ change: name, reason });
  } finally {
    rmSync(tests, { recursive: true, force: true });
  }
  const sets = Object.fromEntries(SPLITS.map((s) => [s, selectSplit(all, s)])) as Record<
    Split,
    ScenarioSet
  >;

  const earlier = readRejected(files.rejected, name, all.hash);
  if (earlier.skipped > 0)
    io.out(
      `rejected log: skipped ${earlier.skipped} line${earlier.skipped === 1 ? "" : "s"} that could not be read as an edit`,
    );
  if (earlier.withheld > 0)
    io.out(
      `rejected log: ${earlier.withheld} earlier edit${earlier.withheld === 1 ? "" : "s"} not shown to the proposers: the tests changed since, and an edit can quote one that is hidden now`,
    );
  if (earlier.entries.length > 0)
    io.out(
      `rejected log: showing ${Math.min(SHOWN_EDITS, earlier.entries.length)} of ${earlier.entries.length} earlier edits (the newest, at most ${SHOWN_EDITS}, each cut at ${SHOWN_CHARS} characters)`,
    );

  const agent = run.runner();
  if (agent.reportsCost === false) {
    // Keep: the base, the degraded skill and the composed version twice. Held back: base, version.
    const n = (s: Split) => sets[s].scenarios.length;
    // Pick: the base, one candidate at least, and the composed version.
    const evals = runs * (4 * n("keep") + 2 * n("holdout")) + 3 * n("pick");
    const usd = evals * agent.costUsdPerCall;
    const price = `${agent.id} reports no prices, so a win is charged at least ${evals} eval calls at $${agent.costUsdPerCall.toFixed(2)} ($${usd.toFixed(2)}), plus three larger sessions`;
    if (usd > run.budget)
      return refuse({ change: name, reason: `${price}; give it a higher --budget` });
    io.out(`${price}; the budget is $${run.budget.toFixed(2)}`);
  }
  const spend = new Meter(agent, run.budget, (reason) =>
    io.out(`an agent call failed (${oneLine(reason)}), trying once more`),
  );
  meter = spend;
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
    const r = await runSkillEvals({
      skill,
      scenarios: sets[split],
      runner: spend.evalRunner(split),
      runs: times,
    });
    if (spend.stop) throw halt("budget", spend.stop.message);
    if (r.status !== "complete") throw halt("agent", `an agent call failed: ${r.reason}`);
    io.out(`${label} on ${split}: ${r.score} (${r.runScores.join(", ")})`);
    return r;
  };
  const noise = (a: number[], b: number[]) => noiseOf(a, b, NOISE_FLOOR, NOISE_K);

  // 2. The baseline, and whether there is room above it.
  let atStart: EvalResult;
  try {
    atStart = await measure("current skill", base, "keep", runs);
  } catch (error) {
    if (!stop) throw error;
    write({ iteration: 0, change: name, decision: "refuse", reason: stop.message });
    return stopped(stop);
  }
  const baseline = atStart.runScores;
  const start = median(baseline);
  const startNoise = noise(baseline, baseline);
  if (!(100 - start > startNoise))
    return refuse({
      change: name,
      baselineMedian: start,
      noise: startNoise,
      reason: `no room to improve: the keep score is ${start} of 100, and a gain must be more than ${startNoise}`,
    });

  // 3. The climb: the degraded skill must score worse, then one move, the composed version. Every
  // skill is measured from memory, so apply and revert touch no file. The proposers are only asked
  // when the move is applied, which is after the sensitivity check passed.
  let current = base;
  let branch: string | undefined;
  let heldBack = "";
  /** The composed version's first keep measurement; the second is the confirm run. */
  let onKeep: EvalResult | undefined;
  let guardFailed = false;
  /** The guards the composed version fails more often, for the log and the owner. */
  const slips = (was: EvalResult, now: EvalResult): string[] => {
    const worse = worseGuards(was, now);
    guardFailed ||= worse.length > 0;
    return worse;
  };
  const verdict: Verdict = { kept: false, judged: false, reason: "", scores: {} };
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
  const propose = async (): Promise<SkillText> =>
    (
      await improve({
        base,
        scenarios: all.scenarios,
        pool,
        tried: triedBefore(earlier.entries),
        meter: spend,
        probe: (label, skill) => measure(label, skill, "pick", 1),
        halt,
        say: io.out,
        saveRaw: (title, reply) =>
          appendFileSync(files.proposals, `# ${title}\n\n${reply.trimEnd()}\n\n`),
      }).catch((error: Error) => {
        throw halt("error", error.message);
      })
    ).skill;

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
        const label = current === degraded.skill ? "degraded skill" : "composed version";
        const r = await measure(label, current, "keep", times);
        if (current !== degraded.skill) {
          // The engine asks for the held-back checks only once, before the confirm run.
          const worse = onKeep ? slips(atStart, r) : [];
          if (worse.length > 0) throw new Error(`guard: ${worse.join("; ")}`);
          onKeep = r;
        }
        return r.runScores;
      },
      regressions: async () => {
        // Free, so before the held-back tests are paid for.
        const worse = slips(atStart, onKeep as EvalResult);
        if (worse.length > 0) return { green: false, detail: worse.join("; ") };
        const held = await measure("current skill", base, "holdout", runs);
        const edit = await measure("composed version", current, "holdout", runs);
        const [was, now] = [held.runScores, edit.runScores];
        const n = noise(was, now);
        verdict.scores.holdout = { base: median(was), edit: median(now) };
        const green = median(now) - median(was) >= -n;
        heldBack = `held-back score ${median(now)} against the base's ${median(was)} (noise ${n})`;
        const worseHeld = slips(held, edit);
        return worseHeld.length > 0
          ? { green: false, detail: `held-back tests: ${worseHeld.join("; ")}` }
          : { green, detail: heldBack };
      },
      // The skill, its tests and the degrade spec were read once, from a clean tree, and nothing
      // is read or written again: edits in the checkout can't reach the run, or the other way.
      fingerprint: async () => all.hash,
      restored: async () => true,
      commit: async (_change, summary) => {
        const kept = pool.composed as NonNullable<typeof pool.composed>;
        const { problem } = ledger(spend);
        if (problem) throw new Error(problem);
        run.held.finish();
        const message = summary.replace(/^climb:/, "evolve:");
        branch = from.keep(kept.skill, kept.changed, message);
      },
    },
    record: (row) => {
      // A keep is only true once its commit exists; until then the row waits.
      const note = pickNote(pool);
      const told = (reason: string) => ({ ...row, reason: note ? `${reason}; ${note}` : reason });
      if (row.decision === "keep") won = told(`${row.reason}; ${heldBack}`);
      else write(told(stop?.message ?? row.reason));
      if (row.iteration === 0) return;
      if (row.candidateMedian !== undefined)
        verdict.scores.keep = { base: row.baselineMedian, edit: row.candidateMedian };
      // Never the message of a failed call: it can name a hidden test.
      if (stop?.kind === "budget") verdict.reason = "not judged: the run stopped at its budget";
      else if (stop?.kind === "agent")
        verdict.reason = "not judged: an agent call failed and the run ended";
      else if (row.candidateMedian === undefined)
        verdict.reason = "not judged: the run could not finish";
      else {
        verdict.judged = true;
        // Which guard, and how often, is about hidden tests: the next run's proposers read this.
        verdict.reason = guardFailed
          ? "fails a check that can only refuse an edit more often than the current skill does"
          : row.reason;
      }
    },
  }).catch((error: Error) => {
    if (!won) throw error;
    write({ ...won, decision: "revert", reason: `won, but was not committed: ${error.message}` });
    verdict.judged = false;
    verdict.reason =
      "not judged to the end: the composed version beat the current skill, but could not be committed";
    return error;
  });
  verdict.kept = branch !== undefined;
  save("the rejected-edit log", () =>
    appendRejected(
      files.rejected,
      rejectedEdits(pool, verdict, {
        skill: name,
        commit: from.head,
        tests: all.hash,
        date: today(),
      }),
      all.scenarios,
    ),
  );

  if (result instanceof Error)
    return end(
      2,
      `could not finish, nothing kept: the composed version won, but was not committed: ${result.message}`,
    );
  if (won && branch) {
    const to = result.finalMedian;
    let unlogged = "";
    try {
      write(won);
    } catch (error) {
      // The commit stands, so the outcome is still a keep; only its row is missing.
      unlogged = `, but its row in the log could not be written: ${(error as Error).message}`;
    }
    io.out("the commit holds exactly what was measured, so this repo's commit hooks did not run");
    io.out(`review it: git diff ${branch}~ ${branch}`);
    io.out(`after merging it, run \`istack evals baseline --skill ${name}\``);
    try {
      degraded.worsen((pool.composed as NonNullable<typeof pool.composed>).skill);
    } catch (error) {
      io.out(`${(error as Error).message} as kept: fix that file too, or the next run is refused`);
    }
    return end(0, `kept on branch ${branch} (median ${won.baselineMedian} -> ${to})${unlogged}`);
  }
  if (stop) return stopped(stop);
  if (result.status === "insensitive") return end(1, `refused: ${result.reason}`);
  if (result.status === "broken") return end(2, `could not finish, nothing kept: ${result.reason}`);
  return end(1, `nothing kept: ${result.rows.at(-1)?.reason}`);
}

interface Degraded {
  id: string;
  skill: SkillText;
  /** The same spec on another version of the skill. Throws, naming the file, when it doesn't work. */
  worsen: (skill: SkillText) => SkillText;
}

/** The skill made worse by its spec in evals/degraded. Throws when it has none that works. */
function degradedSkill(cwd: string, skill: SkillText): Degraded {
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
    const worsen = (from: SkillText): SkillText => {
      let worse: SkillText;
      try {
        worse = applyDegrade(from, spec);
      } catch (error) {
        throw new Error(`evals/degraded/${file} does not apply: ${(error as Error).message}`);
      }
      if (worse.hash === from.hash)
        throw new Error(`evals/degraded/${file} changes nothing in ${from.name}`);
      return worse;
    };
    return { id: file.replace(/\.json$/, ""), skill: worsen(skill), worsen };
  }
  throw new Error(
    [`no degrade spec for ${skill.name} in evals/degraded`, ...unreadable].join("; "),
  );
}

/** On the model the skill's baseline was made with, as `istack evals` does. */
function buildRunner(
  from: StartingCommit,
  runner: string,
  io: CliIo,
  deps: EvolveDeps,
): AgentRunner {
  const { name } = from.skill;
  const text = from.read(baselinePath("", name));
  const parsed = text === undefined ? undefined : baselineSchema.safeParse(JSON.parse(text));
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

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function usage(io: CliIo, reason?: string): number {
  io.err(reason ? `${reason}\n${USAGE}` : USAGE);
  return 2;
}
