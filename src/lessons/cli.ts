import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { CliIo } from "../cli.js";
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
  /** Today as YYYY-MM-DD. Defaults to the local calendar day; `--today` overrides both. */
  today?: () => string;
}

const USAGE = [
  "usage: istack lessons add --cue <text> --lesson <text> --evidence <log line>",
  "       istack lessons sort <id> accepted|rejected|backlog [--reason <text>]",
  "       istack lessons confirm <id> --evidence <log line>",
  "       istack lessons list [--status pending|accepted|rejected|backlog] [--json] [--count]",
  "       istack lessons check",
  `options: --file <path> (${LESSONS_PATH})  --today <YYYY-MM-DD> (the local date)`,
].join("\n");

const OPTIONS = {
  add: ["cue", "lesson", "evidence"],
  sort: ["reason"],
  confirm: ["evidence"],
  list: ["status", "json", "count"],
  check: [],
} as const;
type Command = keyof typeof OPTIONS;
const BOOLEAN = new Set(["json", "count"]);

/**
 * `args` are the words after `lessons`. Exit codes: 0 done (check: pass, or no file), 1 the file is
 * malformed, a rule refused the change, or check failed; 2 bad arguments.
 */
export function runLessonsCli(args: string[], io: CliIo, deps: LessonsDeps = {}): number {
  const [command, ...rest] = args;
  if (!command || !(command in OPTIONS)) return usage(io);
  const allowed = [...OPTIONS[command as Command], "file", "today"];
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
  const today = str("today") ?? deps.today?.() ?? localDay(new Date());
  if (!isDay(today)) return usage(io, "--today is a date like 2026-12-20");
  const shown = str("file") ?? LESSONS_PATH;
  const path = resolve(io.cwd, shown);
  const text = existsSync(path) ? readFileSync(path, "utf8") : null;

  if (command === "check") {
    if (positionals.length > 0) return usage(io);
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

  if (command === "list") {
    const status = str("status");
    if (status !== undefined && !(STATUSES as readonly string[]).includes(status))
      return usage(io, `--status is one of ${STATUSES.join(", ")}`);
    if (positionals.length > 0) return usage(io);
    const listed = listLessons(text, status as LessonStatus | undefined);
    if (!listed.ok) return invalid(io, shown, listed.problems);
    if (values.count) io.out(String(listed.lessons.length));
    else if (values.json) io.out(JSON.stringify(listed.lessons, null, 2));
    else if (text === null) io.out(`no lessons yet (no ${shown})`);
    else for (const lesson of listed.lessons) io.out(listLine(lesson));
    return 0;
  }

  let result: ChangeResult;
  if (command === "add") {
    if (positionals.length > 0) return usage(io);
    result = addLesson(
      text,
      { cue: str("cue") ?? "", lesson: str("lesson") ?? "", evidence: str("evidence") ?? "" },
      today,
    );
  } else if (command === "sort") {
    const [id, status, ...extra] = positionals;
    if (
      !id ||
      !status ||
      extra.length > 0 ||
      !(SORT_STATUSES as readonly string[]).includes(status)
    )
      return usage(io);
    result = sortLesson(text, id, status as SortStatus, str("reason"), today);
  } else {
    const [id = "", ...extra] = positionals;
    if (extra.length > 0) return usage(io);
    result = confirmLesson(text, id, str("evidence") ?? "", today);
  }

  if (!result.ok) {
    if (result.kind === "invalid") return invalid(io, shown, result.problems);
    if (result.kind === "input") return usage(io, result.message);
    io.err(`${result.message} (${shown})`);
    return 1;
  }
  try {
    write(path, result.text);
  } catch (error) {
    io.err(`could not write ${shown}: ${(error as Error).message}`);
    return 1;
  }
  const { lesson } = result;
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

function listLine(lesson: Lesson): string {
  const why = lesson.status === "rejected" && lesson.reason ? ` (rejected: ${lesson.reason})` : "";
  return `${lesson.id} ${lesson.status} expires ${lesson.expires} — ${lesson.cue} → ${lesson.lesson}${why}`;
}

function invalid(io: CliIo, shown: string, problems: LessonProblem[]): number {
  io.err(`${shown} is malformed; fix ${shown} first:`);
  for (const problem of problems) io.err(`  - ${formatProblem(problem)}`);
  return 1;
}

function usage(io: CliIo, reason?: string): number {
  io.err(reason ? `${reason}\n${USAGE}` : USAGE);
  return 2;
}

/** Write beside the target, then rename, so a crash never leaves half a lessons file. */
function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

function localDay(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
