import { Document, isAlias, isMap, isNode, isSeq, parseDocument, visit } from "yaml";
import {
  ACCEPTED_DAYS,
  addDays,
  dayNumber,
  idNumber,
  isDay,
  type Lesson,
  type LessonStatus,
  lessonsFileSchema,
  MAX_ACCEPTED,
  PENDING_DAYS,
  type SortStatus,
} from "./schema.js";

/**
 * The lessons service. Every function takes the file's text (null when there is no file) and an
 * explicit `today` (YYYY-MM-DD), and returns a structured result: the new text to write, or what
 * is wrong. Nothing here reads the clock, touches the disk or prints.
 */

/** A malformed file. `lesson` is the id as written, when the problem sits inside one lesson. */
export interface LessonProblem {
  lesson?: string;
  path: string;
  message: string;
}

export type ReadResult = { ok: true; lessons: Lesson[] } | { ok: false; problems: LessonProblem[] };

/** A refused change: `input` when a required value is missing, `refused` when a rule says no. */
export type ChangeResult =
  | { ok: true; text: string; lesson: Lesson }
  | { ok: false; kind: "invalid"; problems: LessonProblem[] }
  | { ok: false; kind: "input" | "refused"; message: string };

export interface CheckResult {
  /** Schema problems; when any exist, `failures` is empty because the rules cannot be read. */
  problems: LessonProblem[];
  /** Rule failures, each naming the lesson: expired, no evidence, over the cap. */
  failures: string[];
  counts: Record<LessonStatus, number>;
}

const HEADER = [
  " Lessons from past runs. Change them with `istack lessons add|sort|confirm`.",
  " `istack lessons check` fails on an expired pending or accepted lesson, a missing evidence",
  ` line, more than ${MAX_ACCEPTED} accepted lessons, or a malformed file.`,
].join("\n");

export function formatProblem(problem: LessonProblem): string {
  const [head, index, ...rest] = problem.path.split(".");
  if (head === "lessons" && index !== undefined && /^\d+$/.test(index)) {
    const field = rest.length > 0 ? ` ${rest.join(".")}` : "";
    return `${problem.lesson ?? "?"} (lessons.${index})${field}: ${problem.message}`;
  }
  return `${problem.path || "(file)"}: ${problem.message}`;
}

/** Parse and validate the file text. Never throws. An empty file has no lessons. */
export function readLessons(text: string): ReadResult {
  const parsed = parseYaml(text);
  if (!parsed.ok) return parsed;
  return validate(parsed.doc);
}

/** `istack lessons check`: the schema, then the rules. No file is a pass. */
export function checkLessons(text: string | null, today: string): CheckResult {
  const counts = { pending: 0, accepted: 0, rejected: 0, backlog: 0 };
  if (text === null) return { problems: [], failures: [], counts };
  const read = readLessons(text);
  if (!read.ok) return { problems: read.problems, failures: [], counts };
  const failures: string[] = [];
  for (const lesson of read.lessons) {
    counts[lesson.status] += 1;
    if ((lesson.status === "pending" || lesson.status === "accepted") && lesson.expires < today)
      failures.push(
        `${lesson.id}: ${lesson.status} lesson expired on ${lesson.expires}; the owner rejects it; if it still holds, it is then added again with fresh evidence`,
      );
    if (!lesson.evidence?.trim()) failures.push(`${lesson.id}: no evidence line`);
    lesson.confirmed.forEach((confirmation, index) => {
      if (!confirmation.evidence?.trim())
        failures.push(
          `${lesson.id}: confirmation ${index + 1} (${confirmation.on}) has no evidence line`,
        );
    });
    failures.push(...dateFailures(lesson, today));
  }
  if (counts.accepted > MAX_ACCEPTED)
    failures.push(
      `${counts.accepted} accepted lessons; the cap is ${MAX_ACCEPTED} (reject or backlog some)`,
    );
  return { problems: [], failures, counts };
}

/**
 * Dates no command could have written: an addition, acceptance or confirmation after today, out of
 * order, or an expiry further out than the last event allows. Without these a hand edit could
 * keep a lesson alive with no evidence. All dates are UTC days, as every command writes them.
 */
function dateFailures(lesson: Lesson, today: string): string[] {
  const { id, added, accepted, expires } = lesson;
  const failures: string[] = [];
  if (added > today) failures.push(`${id}: added on ${added}, after today (${today})`);
  if (accepted !== undefined) {
    if (accepted < added)
      failures.push(`${id}: accepted on ${accepted}, before it was added on ${added}`);
    if (accepted > today) failures.push(`${id}: accepted on ${accepted}, after today (${today})`);
  }
  const start = accepted ?? added;
  lesson.confirmed.forEach(({ on }, index) => {
    const n = index + 1;
    if (on < start)
      failures.push(
        `${id}: confirmation ${n} (${on}) is before it was ${accepted ? "accepted" : "added"} on ${start}`,
      );
    if (on > today) failures.push(`${id}: confirmation ${n} (${on}) is after today (${today})`);
  });
  if (lesson.status === "accepted" && accepted !== undefined) {
    const latest = [accepted, ...lesson.confirmed.map((c) => c.on)].sort().at(-1) ?? accepted;
    if (dayNumber(expires) > dayNumber(latest) + ACCEPTED_DAYS)
      failures.push(
        `${id}: expires ${expires}, more than ${ACCEPTED_DAYS} days after ${latest} (its acceptance or last confirmation)`,
      );
  }
  if (lesson.status === "pending" && dayNumber(expires) > dayNumber(added) + PENDING_DAYS)
    failures.push(
      `${id}: expires ${expires}, more than ${PENDING_DAYS} days after it was added on ${added}`,
    );
  return failures;
}

/** The lessons, optionally of one status, in file order. No file is an empty list. */
export function listLessons(text: string | null, status?: LessonStatus): ReadResult {
  if (text === null) return { ok: true, lessons: [] };
  const read = readLessons(text);
  if (!read.ok) return read;
  return { ok: true, lessons: read.lessons.filter((l) => !status || l.status === status) };
}

export interface AddInput {
  cue: string;
  lesson: string;
  evidence: string;
}

/** A new pending lesson with the next free id, expiring PENDING_DAYS after today. */
export function addLesson(text: string | null, input: AddInput, today: string): ChangeResult {
  const cue = input.cue.trim();
  const lessonText = input.lesson.trim();
  const evidence = input.evidence.trim();
  if (!cue || !lessonText || !evidence)
    return { ok: false, kind: "input", message: "add needs --cue, --lesson and --evidence" };
  const opened = open(text);
  if (!opened.ok) return opened;
  const { doc, lessons } = opened;
  const next = Math.max(0, ...lessons.map((l) => idNumber(l.id))) + 1;
  if (!Number.isSafeInteger(next))
    return { ok: false, kind: "refused", message: "no ids left: the highest id is already used" };
  const expires = expiryAfter(today, PENDING_DAYS);
  if (!expires.ok) return expires;
  const lesson: Lesson = {
    id: `L${next}`,
    status: "pending",
    cue,
    lesson: lessonText,
    evidence,
    added: today,
    expires: expires.day,
    confirmed: [],
  };
  doc.addIn(["lessons"], doc.createNode(lesson));
  return { ok: true, text: render(doc), lesson };
}

/**
 * Sort a lesson. The first acceptance records the day and sets expiry ACCEPTED_DAYS out; accepting
 * a once-accepted lesson again keeps its expiry, because only `confirm`, with evidence, renews.
 * An expired lesson cannot be accepted. Rejected needs a reason; backlog keeps its expiry. A reason
 * given with any status is stored; without one, an old reason is dropped.
 */
export function sortLesson(
  text: string | null,
  id: string,
  status: SortStatus,
  reason: string | undefined,
  today: string,
): ChangeResult {
  const why = reason?.trim();
  if (status === "rejected" && !why)
    return { ok: false, kind: "input", message: "rejecting a lesson needs --reason" };
  const opened = open(text);
  if (!opened.ok) return opened;
  const { doc, lessons } = opened;
  const index = lessons.findIndex((l) => l.id === id);
  const found = lessons[index];
  if (!found) return { ok: false, kind: "refused", message: `no lesson ${id}` };
  const backwards = beforeHistory(found, today);
  if (backwards) return backwards;
  if (found.status === status)
    return { ok: false, kind: "refused", message: `${id} is already ${status}` };
  if (status === "accepted") {
    const accepted = lessons.filter((l) => l.status === "accepted").length;
    if (accepted >= MAX_ACCEPTED)
      return {
        ok: false,
        kind: "refused",
        message: `already ${accepted} accepted lessons (the cap is ${MAX_ACCEPTED}); reject or backlog one first`,
      };
    if (found.expires < today)
      return {
        ok: false,
        kind: "refused",
        message: `${id} expired on ${found.expires}; reject it, and if it still holds add it again with fresh evidence`,
      };
  }
  const lesson: Lesson = { ...found, status };
  doc.setIn(["lessons", index, "status"], status);
  if (status === "accepted" && found.accepted === undefined) {
    const expires = expiryAfter(today, ACCEPTED_DAYS);
    if (!expires.ok) return expires;
    lesson.accepted = today;
    lesson.expires = expires.day;
    doc.setIn(["lessons", index, "accepted"], today);
    doc.setIn(["lessons", index, "expires"], lesson.expires);
  }
  if (why) {
    lesson.reason = why;
    doc.setIn(["lessons", index, "reason"], why);
  } else if (found.reason !== undefined) {
    delete lesson.reason;
    doc.deleteIn(["lessons", index, "reason"]);
  }
  return { ok: true, text: render(doc), lesson };
}

/** Record that an accepted, unexpired lesson applied again: add the confirmation, renew its expiry. */
export function confirmLesson(
  text: string | null,
  id: string,
  evidence: string,
  today: string,
): ChangeResult {
  const line = evidence.trim();
  if (!id || !line)
    return { ok: false, kind: "input", message: "confirm needs <id> and --evidence" };
  const opened = open(text);
  if (!opened.ok) return opened;
  const { doc, lessons } = opened;
  const index = lessons.findIndex((l) => l.id === id);
  const found = lessons[index];
  if (!found) return { ok: false, kind: "refused", message: `no lesson ${id}` };
  const backwards = beforeHistory(found, today);
  if (backwards) return backwards;
  if (found.status !== "accepted")
    return {
      ok: false,
      kind: "refused",
      message: `${id} is ${found.status}; only accepted lessons are confirmed`,
    };
  // Renewing one that ran out would accept it again, and accepting is the owner's.
  if (found.expires < today)
    return {
      ok: false,
      kind: "refused",
      message: `${id} expired on ${found.expires}; the owner rejects it; if it still holds, it is then added again with fresh evidence`,
    };
  const expires = expiryAfter(today, ACCEPTED_DAYS);
  if (!expires.ok) return expires;
  const confirmation = { on: today, evidence: line };
  const lesson: Lesson = {
    ...found,
    confirmed: [...found.confirmed, confirmation],
    expires: expires.day,
  };
  // Append to the list node itself so its comments survive; an empty `[]` becomes a block list.
  const existing = doc.getIn(["lessons", index, "confirmed"]);
  if (isSeq(existing)) {
    if (existing.items.length === 0) existing.flow = false;
    existing.items.push(doc.createNode(confirmation));
  } else doc.setIn(["lessons", index, "confirmed"], doc.createNode(lesson.confirmed));
  doc.setIn(["lessons", index, "expires"], lesson.expires);
  return { ok: true, text: render(doc), lesson };
}

/**
 * A change dated before the lesson's own latest date (added, accepted or last confirmed) would
 * write a record `check` rejects, so it is refused.
 */
function beforeHistory(
  lesson: Lesson,
  today: string,
): { ok: false; kind: "refused"; message: string } | undefined {
  const dates = [
    lesson.added,
    lesson.accepted ?? lesson.added,
    ...lesson.confirmed.map((c) => c.on),
  ];
  const last = dates.sort().at(-1) ?? lesson.added;
  if (today >= last) return undefined;
  return {
    ok: false,
    kind: "refused",
    message: `--today ${today} is before ${lesson.id}'s last date (${last}); a change cannot be dated earlier than the lesson's history`,
  };
}

/** `today` plus `days`, refused when it would leave four-digit years. */
function expiryAfter(
  today: string,
  days: number,
): { ok: true; day: string } | { ok: false; kind: "input"; message: string } {
  const day = addDays(today, days);
  if (isDay(day)) return { ok: true, day };
  return {
    ok: false,
    kind: "input",
    message: "--today is too late: the expiry would fall after 9999-12-31",
  };
}

// Edits go through the parsed document, so comments and key order in the owner's file survive.
function open(
  text: string | null,
):
  | { ok: true; doc: Document; lessons: Lesson[] }
  | { ok: false; kind: "invalid"; problems: LessonProblem[] } {
  if (text === null) {
    const doc = new Document({ lessons: [] });
    doc.commentBefore = HEADER;
    return { ok: true, doc, lessons: [] };
  }
  const parsed = parseYaml(text);
  if (!parsed.ok) return { ok: false, kind: "invalid", problems: parsed.problems };
  const read = validate(parsed.doc);
  if (!read.ok) return { ok: false, kind: "invalid", problems: read.problems };
  const { doc } = parsed;
  if (!isMap(doc.contents)) doc.contents = doc.createNode({ lessons: [] });
  else if (!isSeq(doc.get("lessons"))) {
    // A bare `lessons:` key; its comment moves to the list that replaces the empty value.
    const empty = doc.get("lessons", true);
    const list = doc.createNode([]);
    if (isNode(empty)) list.commentBefore = empty.comment ?? empty.commentBefore;
    doc.set("lessons", list);
  }
  return { ok: true, doc, lessons: read.lessons };
}

function render(doc: Document): string {
  return doc.toString({ lineWidth: 0 });
}

function parseYaml(
  text: string,
): { ok: true; doc: Document } | { ok: false; problems: LessonProblem[] } {
  const doc = parseDocument(text, { prettyErrors: true });
  if (doc.errors.length === 0) {
    // One node reachable from two lessons would let one edit change both, so refuse them outright.
    let shared = false;
    visit(doc, (_key, node) => {
      if (isAlias(node) || (isNode(node) && node.anchor)) {
        shared = true;
        return visit.BREAK;
      }
    });
    if (!shared) return { ok: true, doc };
    return {
      ok: false,
      problems: [
        {
          path: "",
          message: "anchors and aliases (&name, *name) are not allowed in a lessons file",
        },
      ],
    };
  }
  return {
    ok: false,
    problems: doc.errors.map((e) => ({
      path: "",
      message: `YAML syntax error at line ${e.linePos?.[0]?.line ?? "?"}: ${e.message.split("\n")[0]}`,
    })),
  };
}

function validate(doc: Document): ReadResult {
  let raw: { lessons?: unknown } & Record<string, unknown>;
  try {
    raw = doc.toJS() ?? {};
  } catch (error) {
    return { ok: false, problems: [{ path: "", message: (error as Error).message }] };
  }
  // A bare `lessons:` key, as a person writes it before the first lesson, is an empty list.
  if (typeof raw === "object" && raw.lessons === null) raw.lessons = [];
  const problems: LessonProblem[] = [];
  const items: unknown[] = Array.isArray(raw?.lessons) ? raw.lessons : [];
  const idAt = (index: number): string | undefined => {
    const id = (items[index] as { id?: unknown } | null)?.id;
    return typeof id === "string" ? id : undefined;
  };
  const parsed = lessonsFileSchema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = issue.path.map(String);
      const index = path[0] === "lessons" && path[1] !== undefined ? Number(path[1]) : Number.NaN;
      problems.push({
        lesson: Number.isInteger(index) ? idAt(index) : undefined,
        path: path.join("."),
        message: issue.message,
      });
    }
  }
  // Rules across fields and lessons, run on the raw items so they report beside shape errors.
  const seen = new Set<string>();
  items.forEach((item, index) => {
    const id = idAt(index);
    const { status, reason, accepted } = (item ?? {}) as Record<string, unknown>;
    if (status === "accepted" && accepted === undefined)
      problems.push({
        lesson: id,
        path: `lessons.${index}.accepted`,
        message: "an accepted lesson needs the day it was first accepted",
      });
    if (status === "rejected" && !(typeof reason === "string" && reason.trim()))
      problems.push({
        lesson: id,
        path: `lessons.${index}.reason`,
        message: "a rejected lesson needs a reason",
      });
    if (id === undefined) return;
    if (seen.has(id))
      problems.push({
        lesson: id,
        path: `lessons.${index}.id`,
        message: `${id} is used more than once`,
      });
    seen.add(id);
  });
  if (problems.length > 0 || !parsed.success) return { ok: false, problems };
  return { ok: true, lessons: parsed.data.lessons };
}
