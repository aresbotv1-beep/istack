import type { AgentReply, AgentRequest, AgentRunner } from "../evals/agents.js";

/** Why a run ended without a verdict on the candidate. */
export class EvolveStop extends Error {
  constructor(
    readonly kind: "budget" | "agent" | "keep-base",
    message: string,
  ) {
    super(message);
  }
}

/** Calls before the measured average replaces the runner's flat price. */
const ENOUGH_CALLS = 3;
/** A written token costs about five times a read one with every provider istack runs. */
const OUTPUT_WEIGHT = 5;
/** Room for the proposer thinking longer than its share of characters suggests. */
const PROPOSER_MARGIN = 1.5;

/**
 * One dollar cap over every call of a run. A call only starts when what it is expected to cost
 * still fits. The runner's flat price is a guess, more than twice the real one, that cut a real
 * run off early; so once a few eval calls are in, their measured average is what gets reserved. A
 * cap can still be passed by the part of one call that costs more than its reserve, never by more.
 */
export class Meter {
  spentUsd = 0;
  calls = 0;
  /** Set once a call was turned down for want of budget. */
  stop: EvolveStop | undefined;
  private readonly sources = new Set<"measured" | "estimated">();
  private evals = { calls: 0, usd: 0, size: 0 };
  private lastProposerUsd = 0;

  constructor(
    private readonly runner: AgentRunner,
    private readonly budgetUsd: number,
  ) {}

  /** The runner under test, every call metered. `runSkillEvals` gets this one. */
  evalRunner(): AgentRunner {
    return {
      ...this.runner,
      run: async (request) => {
        const { calls, usd } = this.evals;
        const reserve = calls >= ENOUGH_CALLS ? usd / calls : this.runner.costUsdPerCall;
        const { reply, usd: cost } = await this.call(request, reserve);
        if (reply.kind === "text") {
          this.evals.calls += 1;
          this.evals.usd += cost;
          this.evals.size += size(request, reply.text.length);
        }
        return reply;
      },
    };
  }

  /**
   * The proposer reads all the evidence and writes a whole skill, so its reserve scales the eval
   * calls' measured price by how much more it reads and writes. A retry costs what the first did.
   */
  async propose(request: AgentRequest, expectedReplyChars: number): Promise<AgentReply> {
    const { usd, size: seen } = this.evals;
    const scaled = seen > 0 ? (usd / seen) * size(request, expectedReplyChars) : 0;
    const reserve = Math.max(
      this.runner.costUsdPerCall,
      scaled * PROPOSER_MARGIN,
      this.lastProposerUsd,
    );
    const { reply, usd: cost } = await this.call(request, reserve);
    this.lastProposerUsd = cost;
    return reply;
  }

  summary(): string {
    const source = this.sources.size === 2 ? "mixed" : ([...this.sources][0] ?? "measured");
    return `spend: $${this.spentUsd.toFixed(2)} of $${this.budgetUsd.toFixed(2)} over ${this.calls} agent calls (${source})`;
  }

  private async call(
    request: AgentRequest,
    reserveUsd: number,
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
    this.sources.add(measured ? "measured" : "estimated");
    return { reply, usd };
  }
}

function size(request: AgentRequest, replyChars: number): number {
  return request.system.length + request.user.length + OUTPUT_WEIGHT * replyChars;
}
