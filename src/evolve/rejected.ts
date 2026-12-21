import { appendFileSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { Scenario } from "../evals/schema.js";
import { showsHidden } from "./hidden.js";

/**
 * The rejected-edit log: one JSON line per proposed or composed version that was not kept, added to
 * by every run. The next run's sessions read it, so it is a way into them. Each text is checked for
 * hidden test material when it is written. An edit may still quote a pick test in any wording, and
 * that test can move to a hidden split, so edits logged under other tests are not shown at all.
 */

const scores = z.object({ base: z.number().optional(), edit: z.number().optional() });
const entrySchema = z.object({
  date: z.iso.date(),
  skill: z.string(),
  /** The commit the run started from. */
  commit: z.string(),
  /** The hash of the skill's tests, every split, at that run. */
  tests: z.string(),
  role: z.enum(["INV", "DOM", "composer"]),
  /** Against the skill at `commit`; null for an invalid proposal, which may hold anything. */
  diff: z.string().nullable(),
  reason: z.string(),
  notes: z.string(),
  /** Medians per split, where that was measured. */
  scores: z.object({ pick: scores, keep: scores, holdout: scores }).partial().default({}),
});
export type RejectedEdit = z.output<typeof entrySchema>;

/** The bound on what a session is shown. */
export const SHOWN_EDITS = 8;
export const SHOWN_CHARS = 3000;

const WITHHELD = "(withheld: it had text from a test that no proposer may see)";

function clean(entry: RejectedEdit, scenarios: readonly Scenario[]): RejectedEdit {
  const safe = (text: string) => (showsHidden(text, scenarios) ? WITHHELD : text);
  return {
    ...entry,
    diff: entry.diff === null ? null : safe(entry.diff),
    reason: safe(entry.reason),
    notes: safe(entry.notes),
  };
}

export function appendRejected(
  path: string,
  entries: readonly RejectedEdit[],
  scenarios: readonly Scenario[],
): void {
  if (entries.length === 0) return;
  const text = readFileSync(path, "utf8");
  // A line that was cut off must not swallow the next one.
  const gap = text === "" || text.endsWith("\n") ? "" : "\n";
  const lines = entries.map((e) => `${JSON.stringify(clean(e, scenarios))}\n`);
  appendFileSync(path, gap + lines.join(""));
}

/**
 * This skill's earlier edits under the same tests, oldest first. `withheld` counts those under
 * other tests, `skipped` the lines that are not an entry.
 */
export function readRejected(
  path: string,
  skill: string,
  tests: string,
): { entries: RejectedEdit[]; withheld: number; skipped: number } {
  const entries: RejectedEdit[] = [];
  let withheld = 0;
  let skipped = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    const entry = parseLine(line);
    if (!entry) skipped += 1;
    else if (entry.skill !== skill) continue;
    else if (entry.tests === tests) entries.push(entry);
    else withheld += 1;
  }
  return { entries, withheld, skipped };
}

function parseLine(line: string): RejectedEdit | undefined {
  try {
    return entrySchema.safeParse(JSON.parse(line)).data;
  } catch {
    return undefined;
  }
}

/** The part of a session's input that shows the newest edits, or nothing when there are none. */
export function triedBefore(entries: readonly RejectedEdit[]): string | undefined {
  if (entries.length === 0) return undefined;
  const shown = entries.slice(-SHOWN_EDITS).reverse();
  return [
    "<tried-before>",
    "Edits tried before, newest first, and why each was turned down. Don't propose one of them",
    "again unless you fix what was wrong with it. One marked not judged was never measured to the",
    "end, so it may be worth another try.",
    ...shown.map(render),
    "</tried-before>",
  ].join("\n");
}

function render(e: RejectedEdit): string {
  const scored = Object.entries(e.scores).map(
    ([split, s]) => `${split} ${s.base ?? "-"} -> ${s.edit ?? "-"}`,
  );
  const text = [
    `why: ${e.reason}`,
    ...(scored.length > 0 ? [`scores, current skill -> edit: ${scored.join(", ")}`] : []),
    ...(e.notes ? [`notes: ${e.notes}`] : []),
    ...(e.diff === null ? [] : [e.diff.trimEnd()]),
  ].join("\n");
  const cut = text.length > SHOWN_CHARS ? `${text.slice(0, SHOWN_CHARS)}\n[cut off here]` : text;
  return `<edit from="${e.role}" date="${e.date}">\n${cut}\n</edit>`;
}
