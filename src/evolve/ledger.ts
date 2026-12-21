import { type Meter, STAGES, type Stage, type StageSpend } from "./meter.js";

/** Pick rollouts (R) and sessions (P). A full run has 4 and 3. */
export interface Counts {
  rollouts: number;
  sessions: number;
}

/** What a run paid for, saved beside the decision log. */
export interface Ledger {
  budgetUsd: number;
  spentUsd: number;
  costSource: "measured" | "estimated" | "mixed";
  calls: number;
  stages: Record<Stage, StageSpend>;
  /** Without retries. `expected` is null when the run was stopped before it had proposed. */
  rollouts: { actual: number; expected: number | null };
  sessions: { actual: number; expected: number | null };
  /** Why the ledger doesn't add up; null when it does. */
  problem: string | null;
}

/**
 * The counts come from the calls the meter paid for; `expected` from what the run says it did. One
 * pick rollout is one call per scenario.
 */
export function ledgerOf(
  meter: Meter,
  expected: Counts | undefined,
  pickScenarios: number,
): Ledger {
  const { pick, propose, compose } = meter.stages;
  const once = (s: StageSpend) => s.calls - s.retries;
  const picks = once(pick);
  const sessions = once(propose) + once(compose);
  const picksExpected = expected && expected.rollouts * pickScenarios;
  const all = Object.values(meter.stages);
  const usd = all.reduce((sum, s) => sum + s.usd, 0);
  const problems = [
    ...(expected && picks !== picksExpected
      ? [`it paid for ${picks} pick calls, expected ${picksExpected}`]
      : []),
    ...(expected && sessions !== expected.sessions
      ? [`it paid for ${sessions} sessions, expected ${expected.sessions}`]
      : []),
    ...(Math.abs(usd - meter.spentUsd) > 1e-6 ||
    all.reduce((sum, s) => sum + s.calls, 0) !== meter.calls
      ? [`its stages add up to $${usd.toFixed(4)}, not the $${meter.spentUsd.toFixed(4)} spent`]
      : []),
  ];
  return {
    budgetUsd: meter.budgetUsd,
    spentUsd: round(meter.spentUsd, 6),
    costSource: meter.costSource,
    calls: meter.calls,
    stages: Object.fromEntries(
      STAGES.map((stage) => [
        stage,
        { ...meter.stages[stage], usd: round(meter.stages[stage].usd, 6) },
      ]),
    ) as Ledger["stages"],
    rollouts: { actual: round(picks / pickScenarios, 2), expected: expected?.rollouts ?? null },
    sessions: { actual: sessions, expected: expected?.sessions ?? null },
    problem: problems.length > 0 ? `the ledger does not add up: ${problems.join("; ")}` : null,
  };
}

const NAMES: Record<Stage, string> = {
  pick: "pick runs",
  propose: "proposers",
  compose: "composer",
  keep: "keep measurements",
  holdout: "holdout measurements",
};

export function ledgerLines(ledger: Ledger): string[] {
  const count = ({ actual, expected }: Ledger["rollouts"], what: string) =>
    `${actual} ${what} (${expected === null ? "stopped early, so not checked" : `expected ${expected}`})`;
  return [
    ...STAGES.map((stage) => {
      const { calls, retries, usd } = ledger.stages[stage];
      const again = retries > 0 ? `, ${retries} of them a retry` : "";
      return `${NAMES[stage]}: ${calls} call${calls === 1 ? "" : "s"}, $${usd.toFixed(4)}${again}`;
    }),
    `R = ${count(ledger.rollouts, "pick rollouts")}, P = ${count(ledger.sessions, "sessions")}`,
  ];
}

function round(value: number, places: number): number {
  const f = 10 ** places;
  return Math.round(value * f) / f;
}
