import type { AgentRequest } from "../evals/agents.js";
import type { EvalResult } from "../evals/run.js";
import type { Scenario } from "../evals/schema.js";
import type { SkillText } from "../evals/skill.js";
import { composerRequest } from "./compose.js";
import type { Counts } from "./ledger.js";
import type { EvolveStop, Meter } from "./meter.js";
import {
  type Evidence,
  evidenceOf,
  maxReplyChars,
  PROPOSERS,
  proposerRequest,
  readProposal,
} from "./propose.js";
import type { RejectedEdit } from "./rejected.js";
import { diffOf } from "./tree.js";

type Role = RejectedEdit["role"];

/** A valid version, and how it did on the pick split once that ran. */
export interface Edit {
  role: Role;
  skill: SkillText;
  changed: string[];
  notes: string;
  diff: string;
  evidence: Evidence[];
  pick?: number;
}

/** Everything one run proposed. Filled in as it happens, so a stopped run can still log it. */
export interface Pool {
  basePick?: number;
  invalid: { role: Role; error: string }[];
  candidates: Edit[];
  /** Why the composer kept the current skill, when it did. */
  kept?: string;
  composed?: Edit;
  /** The calls this run's path takes; missing while that is still open. */
  expected?: Counts;
}

export interface ImproveInput {
  base: SkillText;
  /** The skill's scenarios of every split: a version may copy from none. */
  scenarios: readonly Scenario[];
  pool: Pool;
  /** The rejected-edit log as the sessions are shown it. */
  tried?: string;
  meter: Meter;
  /** One run of the pick split. */
  probe: (label: string, skill: SkillText) => Promise<EvalResult>;
  halt: (kind: EvolveStop["kind"], reason: string) => EvolveStop;
  say: (line: string) => void;
  /** Saves a session's raw reply for the owner. */
  saveRaw: (title: string, reply: string) => void;
}

/**
 * Two proposers, one run of each valid candidate on the pick split, then one composer, whose
 * version is run on pick too. Returns that version; the keep rule judges it, never a candidate.
 * Throws `halt`'s stop when there is none.
 */
export async function improve(input: ImproveInput): Promise<Edit> {
  const { base, pool, tried, halt, say } = input;
  pool.expected = undefined;
  const picks = input.scenarios.filter((s) => s.split === "pick");
  const probe = async (label: string, skill: SkillText) => {
    const r = await input.probe(label, skill);
    return { score: r.score as number, evidence: evidenceOf(picks, r.transcript) };
  };
  const probeEdit = async (edit: Edit, label: string) => {
    const { score, evidence } = await probe(label, edit.skill);
    edit.pick = score;
    edit.evidence = evidence;
  };
  /** One session: a valid version, or why the current skill stays. Invalid gets one more try. */
  const ask = async (
    role: Role,
    requestFor: (error?: string) => AgentRequest,
  ): Promise<Edit | string> => {
    let error: string | undefined;
    for (const attempt of [1, 2]) {
      const stage = role === "composer" ? "compose" : "propose";
      const reply = await input.meter
        .session(stage, requestFor(error), maxReplyChars(base), attempt === 2)
        .catch((failure: Error) => {
          // The meter only throws when the budget turns the call down.
          throw halt("budget", failure.message);
        });
      if (reply.kind === "error") throw halt("agent", `the ${role} call failed: ${reply.message}`);
      input.saveRaw(`${role}, try ${attempt}`, reply.text);
      const read = readProposal(reply.text, base, input.scenarios);
      if (read.kind === "keep-base") {
        say(`${role}: KEEP_BASE: ${read.reason}`);
        return read.reason;
      }
      if (read.kind === "candidate") {
        say(`${role}: changes ${read.changed.join(", ")}`);
        if (read.notes) say(read.notes);
        const { skill, changed, notes } = read;
        return { role, skill, changed, notes, diff: diffOf(base, skill), evidence: [] };
      }
      error = read.error;
      pool.invalid.push({ role, error });
      say(`${role}, try ${attempt} is not valid: ${error}`);
    }
    return `both tries were invalid, the last because ${error}`;
  };

  const now = await probe("current skill", base);
  pool.basePick = now.score;
  const dropped: string[] = [];
  for (const role of PROPOSERS) {
    const answer = await ask(role, (error) =>
      proposerRequest(role, base, now.evidence, { tried, error }),
    );
    if (typeof answer === "string") dropped.push(`${role}: ${answer}`);
    else pool.candidates.push(answer);
  }
  for (const candidate of pool.candidates) await probeEdit(candidate, `${candidate.role} proposal`);

  if (pool.candidates.length > 0) {
    const answer = await ask("composer", (error) =>
      composerRequest(base, now.evidence, pool.candidates, input.scenarios, { tried, error }),
    );
    if (typeof answer === "string") pool.kept = answer;
    else {
      pool.composed = answer;
      await probeEdit(answer, "composed version");
    }
  }
  // Four rollouts and three sessions when nothing dropped out.
  pool.expected = {
    rollouts: 1 + pool.candidates.length + (pool.composed ? 1 : 0),
    sessions: PROPOSERS.length + (pool.candidates.length > 0 ? 1 : 0),
  };
  if (pool.composed) return pool.composed;
  throw halt(
    "keep-base",
    `KEEP_BASE: ${pool.kept === undefined ? dropped.join("; ") : `composer: ${pool.kept}`}`,
  );
}

/** The pick scores in one line, naming whatever the composed version did worse than. */
export function pickNote(pool: Pool): string | undefined {
  const { composed, basePick } = pool;
  if (composed?.pick === undefined || basePick === undefined) return undefined;
  const others = [
    { name: "the current skill", pick: basePick },
    ...pool.candidates.map((c) => ({ name: c.role as string, pick: c.pick as number })),
  ];
  const score = composed.pick;
  const above = others.filter((o) => score < o.pick).map((o) => o.name);
  const list = [...above.slice(0, -2), above.slice(-2).join(" and ")].join(", ");
  const scored = others.map((o, i) => `${o.name}${i === 0 ? " scored" : ""} ${o.pick}`).join(", ");
  return `on pick ${scored}, the composed version ${score}${above.length > 0 ? `: below ${list}` : ""}`;
}

/** What became of the composed version, in words fit for the next run's sessions. */
export interface Verdict {
  kept: boolean;
  /** Whether the keep rule came to a decision on it. */
  judged: boolean;
  /** Why it was not kept, or why it was not judged. */
  reason: string;
  scores: RejectedEdit["scores"];
}

/** The run's entries for the rejected-edit log: every version that was not kept. */
export function rejectedEdits(
  pool: Pool,
  verdict: Verdict,
  run: Pick<RejectedEdit, "skill" | "commit" | "tests" | "date">,
): RejectedEdit[] {
  const pickOf = (edit: Edit): RejectedEdit["scores"] =>
    edit.pick === undefined ? {} : { pick: { base: pool.basePick, edit: edit.pick } };
  const { composed } = pool;
  const why =
    pool.kept !== undefined
      ? `the composer kept the current skill instead: ${pool.kept}`
      : !verdict.judged
        ? verdict.reason
        : verdict.kept
          ? "not kept as it was: the version composed from the proposals was kept instead"
          : `not kept: the version composed from the proposals was turned down (${verdict.reason})`;
  return [
    ...pool.invalid.map(({ role, error }) => ({
      ...run,
      role,
      diff: null,
      reason: `not valid: ${error}`,
      notes: "",
      scores: {},
    })),
    ...pool.candidates
      .filter((c) => !(verdict.kept && c.skill.hash === composed?.skill.hash))
      .map((c) => ({
        ...run,
        role: c.role,
        diff: c.diff,
        reason: why,
        notes: c.notes,
        scores: pickOf(c),
      })),
    ...(composed && !verdict.kept
      ? [
          {
            ...run,
            role: composed.role,
            diff: composed.diff,
            reason: verdict.reason,
            notes: composed.notes,
            scores: { ...pickOf(composed), ...verdict.scores },
          },
        ]
      : []),
  ];
}
