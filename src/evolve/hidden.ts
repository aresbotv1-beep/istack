import type { Scenario } from "../evals/schema.js";
import type { SkillText } from "../evals/skill.js";

/** Shorter lines ("The owner's message:") turn up in any text by chance. */
export const COPY_CHARS = 40;

/** Spacing, line breaks and case don't hide a copy. */
const flat = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

/** The lines worth protecting, without a leading list mark. */
const linesOf = (texts: readonly string[]) =>
  texts
    .flatMap((text) => text.split("\n"))
    .map((line) => flat(line).replace(/^(?:[-*>#+]+|\d+[.)])\s+/, ""))
    .filter((line) => line.length >= COPY_CHARS);

/**
 * The scenario whose line (40+ characters, prompt or context) the candidate repeats and the base
 * does not.
 */
export function copiedLine(
  skill: SkillText,
  base: SkillText,
  scenarios: readonly Scenario[],
): Scenario | undefined {
  const now = skill.files.map((f) => flat(f.text));
  const before = base.files.map((f) => flat(f.text));
  return scenarios.find((s) =>
    linesOf([s.prompt, ...s.context.map((f) => f.text)]).some(
      (line) => now.some((t) => t.includes(line)) && !before.some((t) => t.includes(line)),
    ),
  );
}

/**
 * Whether `text` spells out a criterion's pattern, from any split, that `known` doesn't. Only a
 * pattern with regex marks counts: "recommend" is one too, and any rule may say that.
 */
export function showsPattern(text: string, scenarios: readonly Scenario[], known = ""): boolean {
  return scenarios
    .flatMap((s) => s.criteria)
    .flatMap(({ id: _id, why: _why, kind: _kind, ...rest }) => strings(rest))
    .some((p) => /[\\[\](){}|?*+^$]/.test(p) && text.includes(p) && !known.includes(p));
}

/**
 * Whether free text an agent wrote (notes, a diff, a reason) carries something of a test outside
 * the pick split: a line, its id, or any criterion's pattern. A line the pick split also has is no
 * secret.
 */
export function showsHidden(text: string, scenarios: readonly Scenario[]): boolean {
  if (showsPattern(text, scenarios)) return true;
  const lines = (s: Scenario) =>
    linesOf([s.title, s.purpose, s.prompt, ...s.context.map((f) => f.text)]);
  const given = new Set(scenarios.filter((s) => s.split === "pick").flatMap(lines));
  // The second reading takes a diff's marks off, so a copy over two lines still shows.
  const readings = [flat(text), flat(text.replace(/^[-+ ]/gm, ""))];
  return scenarios
    .filter((s) => s.split !== "pick")
    .some(
      (s) =>
        new RegExp(`(?<![\\w-])${s.id}(?![\\w-])`, "i").test(text) ||
        lines(s).some((line) => !given.has(line) && readings.some((t) => t.includes(line))),
    );
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
}
