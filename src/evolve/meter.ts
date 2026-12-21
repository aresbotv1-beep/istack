import type { AgentReply, AgentRequest, AgentRunner } from "../evals/agents.js";
import type { Split } from "../evals/schema.js";

/** Why a run ended without a verdict on the candidate. */
export class EvolveStop extends Error {
  constructor(
    readonly kind: "budget" | "agent" | "error" | "keep-base",
    message: string,
  ) {
    super(message);
  }
}

/** Where the money goes: the three splits' eval calls, and the two kinds of session. */
export const STAGES = ["pick", "propose", "compose", "keep", "holdout"] as const;
export type Stage = (typeof STAGES)[number];

export interface StageSpend {
  calls: number;
  /** Of those calls, the ones made again: a call that failed, or a version that was invalid. */
  retries: number;
  usd: number;
}

/** Calls before the measured average replaces the runner's flat price. */
const ENOUGH_CALLS = 3;
/** A written token costs about five times a read one with every provider istack runs. */
const OUTPUT_WEIGHT = 5;
/** Room for a call that costs more than the eval calls so far suggest. */
const MARGIN = 1.5;

/**
 * One dollar cap over every call of a run. A call only starts when what it is expected to cost
 * still fits. The runner's flat price is a guess, more than twice the real one, that cut a real
 * run off early; so once a few eval calls are in, the dearest of them and a margin gets reserved.
 * No price is known before a call, so one can still pass the cap. That ends the run as well: what
 * is kept was paid for within the budget.
 *
 * A call that fails is made once more, so one outage doesn't lose a paid run. Both are paid for.
 */
export class Meter {
  spentUsd = 0;
  calls = 0;
  readonly stages = Object.fromEntries(
    STAGES.map((stage) => [stage, { calls: 0, retries: 0, usd: 0 }]),
  ) as Record<Stage, StageSpend>;
  /** Set once a call was turned down for want of budget, or passed the cap. */
  stop: EvolveStop | undefined;
  private readonly sources = new Set<"measured" | "estimated">();
  private evals = { calls: 0, usd: 0, size: 0, dearest: 0 };
  /** The most a session cost so far, per unit of size. */
  private sessionRate = 0;

  constructor(
    private readonly runner: AgentRunner,
    readonly budgetUsd: number,
    /** Told why a call failed, before it is made again. */
    private readonly onRetry: (reason: string) => void = () => {},
  ) {}

  /** The runner under test for one split, every call metered. `runSkillEvals` gets this one. */
  evalRunner(stage: Split): AgentRunner {
    return {
      ...this.runner,
      run: async (request) => {
        const { calls, dearest } = this.evals;
        const known = calls >= ENOUGH_CALLS && dearest > 0;
        const reserve = known ? dearest * MARGIN : this.runner.costUsdPerCall;
        const { reply, usd: cost } = await this.call(stage, request, reserve);
        if (reply.kind === "text") {
          this.evals.calls += 1;
          this.evals.usd += cost;
          // Only a reported price: a reserve that is charged must not raise the next one.
          this.evals.dearest = Math.max(this.evals.dearest, reply.costUsd ?? 0);
          this.evals.size += size(request, reply.text.length);
        }
        return reply;
      },
    };
  }

  /**
   * A proposer or composer call. It reads all the evidence and writes a whole skill, so its reserve
   * scales a measured price by how much it reads and writes: the eval calls' at first, then also
   * the dearest session's. `again` marks the second try after an invalid version.
   */
  async session(
    stage: "propose" | "compose",
    request: AgentRequest,
    expectedReplyChars: number,
    again = false,
  ): Promise<AgentReply> {
    const { usd, size: seen } = this.evals;
    const mine = size(request, expectedReplyChars);
    const rate = Math.max(seen > 0 ? (usd / seen) * MARGIN : 0, this.sessionRate);
    const reserve = rate > 0 ? rate * mine : this.runner.costUsdPerCall;
    const { reply, usd: cost } = await this.call(stage, request, reserve, again);
    this.sessionRate = Math.max(this.sessionRate, cost / mine);
    return reply;
  }

  get costSource(): "measured" | "estimated" | "mixed" {
    return this.sources.size === 2 ? "mixed" : ([...this.sources][0] ?? "measured");
  }

  summary(): string {
    return `spend: $${this.spentUsd.toFixed(2)} of $${this.budgetUsd.toFixed(2)} over ${this.calls} agent calls (${this.costSource})`;
  }

  private async call(
    stage: Stage,
    request: AgentRequest,
    reserveUsd: number,
    again = false,
  ): Promise<{ reply: AgentReply; usd: number }> {
    const first = await this.once(stage, request, reserveUsd, again);
    if (first.reply.kind !== "error") return first;
    this.onRetry(first.reply.message);
    return this.once(stage, request, Math.max(reserveUsd, first.usd), true);
  }

  private async once(
    stage: Stage,
    request: AgentRequest,
    reserveUsd: number,
    again: boolean,
  ): Promise<{ reply: AgentReply; usd: number }> {
    if (this.spentUsd + reserveUsd > this.budgetUsd + 1e-9) {
      this.stop = new EvolveStop(
        "budget",
        `budget: $${this.spentUsd.toFixed(2)} of $${this.budgetUsd.toFixed(2)} spent, and the next call needs about $${reserveUsd.toFixed(2)}`,
      );
      throw this.stop;
    }
    const reply = await this.runner
      .run(request)
      .catch((error: Error): AgentReply => ({ kind: "error", message: error.message }));
    const measured = typeof reply.costUsd === "number" && reply.costUsd >= 0;
    const usd = measured ? (reply.costUsd as number) : reserveUsd;
    this.spentUsd += usd;
    this.calls += 1;
    this.stages[stage].calls += 1;
    this.stages[stage].usd += usd;
    if (again) this.stages[stage].retries += 1;
    this.sources.add(measured ? "measured" : "estimated");
    if (this.spentUsd > this.budgetUsd + 1e-9)
      this.stop = new EvolveStop(
        "budget",
        `budget: $${this.spentUsd.toFixed(2)} spent, over the $${this.budgetUsd.toFixed(2)}: the last call cost $${usd.toFixed(2)}, more than expected`,
      );
    return { reply, usd };
  }
}

function size(request: AgentRequest, replyChars: number): number {
  return request.system.length + request.user.length + OUTPUT_WEIGHT * replyChars;
}
