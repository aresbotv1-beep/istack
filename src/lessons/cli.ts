import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { CliIo } from "../cli.js";
import {
  readLessonsFile,
  refuseSymlink,
  type WriteBytes,
  withLock,
  writeLessonsFile,
} from "./file.js";
import {
  addLesson,
  type ChangeResult,
  checkLessons,
  confirmLesson,
  formatProblem,
  type LessonProblem,
  listLessons,
  sortLesson,
} from "./lessons.js";
import {
  isDay,
  LESSONS_PATH,
  type Lesson,
  type LessonStatus,
  SORT_STATUSES,
  type SortStatus,
  STATUSES,
} from "./schema.js";

export interface LessonsDeps {
  /** The clock. Today is its UTC calendar day; `--today` overrides it. */
  now?: () => Date;
  /** How long a write waits for another writer's lock (default 10 s). */
  lockWaitMs?: number;
  /** Replaces the final rename of a write; tests use it to make the write fail. */
  rename?: (from: string, to: string) => void;
  /** Replaces the fchown that keeps the file's owner; tests use it to make that fail. */
  chown?: (fd: number, uid: number, gid: number) => void;
  /** Replaces each low-level write; tests use it to make writes fall short. */
  write?: WriteBytes;
}

const USAGE = [
  "usage: istack lessons add --cue <text> --lesson <text> --evidence <log line>",
  "       istack lessons sort <id> accepted|rejected|backlog [--reason <text>]",
  "       istack lessons confirm <id> --evidence <log line>",
  "       istack lessons list [--status pending|accepted|rejected|backlog] [--json] [--count]",
  "       istack lessons check",
  `options: --file <path> (${LESSONS_PATH})  --today <YYYY-MM-DD> (today's UTC date)`,
].join("\n");

const OPTIONS: Readonly<Record<string, readonly string[]>> = {
  add: ["cue", "lesson", "evidence"],
  sort: ["reason"],
  confirm: ["evidence"],
  list: ["status", "json", "count"],
  check: [],
};
const BOOLEAN = new Set(["json", "count"]);

/**
 * `args` are the words after `lessons`. Exit codes: 0 done (check: pass, or no file), 1 the file is
 * malformed or unreadable, a rule refused the change, another writer holds the lock, or check
 * failed; 2 bad arguments.
 */
export function runLessonsCli(args: string[], io: CliIo, deps: LessonsDeps = {}): number {
  const [command = "", ...rest] = args;
  // Own keys only, so "toString" or "__proto__" is an unknown verb, not an object method.
  const own = Object.hasOwn(OPTIONS, command) ? OPTIONS[command] : undefined;
  if (!own) return usage(io);
  const allowed = [...own, "file", "today"];
  let values: Record<string, string | boolean | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: rest,
      options: Object.fromEntries(
        allowed.map((name) => [name, { type: BOOLEAN.has(name) ? "boolean" : "string" }]),
      ) as Record<string, { type: "string" | "boolean" }>,
      strict: true,
      allowPositionals: true,
    }));
  } catch (error) {
    return usage(io, (error as Error).message);
  }
  const str = (name: string) => (typeof values[name] === "string" ? values[name] : undefined);
  const today = str("today") ?? (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
  if (!isDay(today)) return usage(io, "--today is a date like 2026-12-20");
  const shown = str("file") ?? LESSONS_PATH;
  const path = resolve(io.cwd, shown);
  // Writes use <file>.lock and <file>.<pid>.<hex>.tmp; a lessons file must never be one of
  // those. Checked on the resolved path, so "notes.tmp/" is caught too.
  if (/\.(tmp|lock)$/i.test(path))
    return usage(
      io,
      "--file cannot end in .tmp or .lock (istack lessons uses those names for its own files)",
    );

  if (command === "check" || command === "list") {
    if (positionals.length > 0) return usage(io);
    const status = str("status");
    if (status !== undefined && !(STATUSES as readonly string[]).includes(status))
      return usage(io, `--status is one of ${STATUSES.join(", ")}`);
    const read = readLessonsFile(path, shown);
    if (!read.ok) {
      io.err(command === "check" ? `istack lessons check: fail — ${read.message}` : read.message);
      return 1;
    }
    return command === "check"
      ? check(io, shown, read.value, today)
      : list(io, shown, read.value, status as LessonStatus | undefined, values);
  }

  // A change: settle the arguments before touching the disk, then read, change and write the file
  // while holding its lock, so two writers never both start from the same text.
  let change: (text: string | null) => ChangeResult;
  if (command === "add") {
    const input = {
      cue: str("cue") ?? "",
      lesson: str("lesson") ?? "",
      evidence: str("evidence") ?? "",
    };
    if (positionals.length > 0) return usage(io);
    if (!input.cue.trim() || !input.lesson.trim() || !input.evidence.trim())
      return usage(io, "add needs --cue, --lesson and --evidence");
    change = (text) => addLesson(text, input, today);
  } else if (command === "sort") {
    const [id, status, ...extra] = positionals;
    if (
      !id ||
      !status ||
      extra.length > 0 ||
      !(SORT_STATUSES as readonly string[]).includes(status)
    )
      return usage(io);
    const reason = str("reason");
    if (status === "rejected" && !reason?.trim())
      return usage(io, "rejecting a lesson needs --reason");
    change = (text) => sortLesson(text, id, status as SortStatus, reason, today);
  } else {
    const [id = "", ...extra] = positionals;
    const evidence = str("evidence") ?? "";
    if (extra.length > 0 || !id || !evidence.trim())
      return usage(io, "confirm needs <id> and --evidence");
    change = (text) => confirmLesson(text, id, evidence, today);
  }

  const linked = refuseSymlink(path, shown);
  if (!linked.ok) {
    io.err(linked.message);
    return 1;
  }
  type Step = { ok: true; lesson: Lesson } | { ok: false; code: number; lines: string[] };
  const locked = withLock<Step>(
    path,
    shown,
    () => {
      const read = readLessonsFile(path, shown);
      if (!read.ok) return { ok: false, code: 1, lines: [read.message] };
      const result = change(read.value);
      if (!result.ok) {
        if (result.kind === "invalid")
          return { ok: false, code: 1, lines: invalidLines(shown, result.problems) };
        if (result.kind === "input") return { ok: false, code: 2, lines: [result.message, USAGE] };
        return { ok: false, code: 1, lines: [`${result.message} (${shown})`] };
      }
      const written = writeLessonsFile(path, shown, result.text, {
        rename: deps.rename,
        chown: deps.chown,
        write: deps.write,
      });
      if (!written.ok) return { ok: false, code: 1, lines: [written.message] };
      return { ok: true, lesson: result.lesson };
    },
    { waitMs: deps.lockWaitMs, write: deps.write },
  );
  if (!locked.ok) {
    io.err(locked.message);
    return 1;
  }
  const step = locked.value;
  if (!step.ok) {
    for (const line of step.lines) io.err(line);
    return step.code;
  }
  const { lesson } = step;
  if (command === "add")
    io.out(`added ${lesson.id} (pending, expires ${lesson.expires}) to ${shown}`);
  else if (command === "sort")
    io.out(
      `${lesson.id} is now ${lesson.status}${lesson.status === "accepted" ? ` (expires ${lesson.expires})` : ""}`,
    );
  else {
    const n = lesson.confirmed.length;
    io.out(
      `confirmed ${lesson.id} (${n} confirmation${n === 1 ? "" : "s"}, expires ${lesson.expires})`,
    );
  }
  return 0;
}

function check(io: CliIo, shown: string, text: string | null, today: string): number {
  if (text === null) {
    io.out(`istack lessons check: pass — no lessons file at ${shown}; nothing to check`);
    return 0;
  }
  const { problems, failures, counts } = checkLessons(text, today);
  const reasons = [...problems.map(formatProblem), ...failures];
  if (reasons.length > 0) {
    io.err(`istack lessons check: fail — ${shown}`);
    for (const reason of reasons) io.err(`  - ${reason}`);
    return 1;
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const byStatus = (["accepted", "pending", "rejected", "backlog"] as const)
    .map((s) => `${counts[s]} ${s}`)
    .join(", ");
  io.out(`istack lessons check: pass — ${shown}: ${total} lessons: ${byStatus}`);
  return 0;
}

function list(
  io: CliIo,
  shown: string,
  text: string | null,
  status: LessonStatus | undefined,
  flags: Record<string, string | boolean | undefined>,
): number {
  const listed = listLessons(text, status);
  if (!listed.ok) {
    for (const line of invalidLines(shown, listed.problems)) io.err(line);
    return 1;
  }
  if (flags.count) io.out(String(listed.lessons.length));
  else if (flags.json) io.out(JSON.stringify(listed.lessons, null, 2));
  else if (text === null) io.out(`no lessons yet (no ${shown})`);
  else for (const lesson of listed.lessons) io.out(listLine(lesson));
  return 0;
}

function listLine(lesson: Lesson): string {
  const why = lesson.status === "rejected" && lesson.reason ? ` (rejected: ${lesson.reason})` : "";
  return `${lesson.id} ${lesson.status} expires ${lesson.expires} — ${lesson.cue} → ${lesson.lesson}${why}`;
}

function invalidLines(shown: string, problems: LessonProblem[]): string[] {
  return [
    `${shown} is malformed; fix ${shown} first:`,
    ...problems.map((p) => `  - ${formatProblem(p)}`),
  ];
}

function usage(io: CliIo, reason?: string): number {
  io.err(reason ? `${reason}\n${USAGE}` : USAGE);
  return 2;
}
