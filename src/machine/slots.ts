import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { lockFileProblem, safeDirs } from "./machine-dir.js";
import { groupAlive, sessionMembers, shellQuote } from "./sessions.js";

/**
 * Heavy-job slots are regular files under <home>/machine/slots/. A slot is taken while either of
 * two things holds, and free only when neither does:
 *
 * 1. Its file lock (flock). flock belongs to the open file, not to a process: it lasts until the
 *    last descriptor for that open file closes. `istack heavy` hands its descriptor to the job as
 *    fd 9, so the lock outlives a SIGKILLed heavy while the job runs, and the kernel drops it the
 *    moment the last holder exits.
 * 2. The job's session, recorded in the slot's note (JSON) as `sid`. Many launchers close every
 *    inherited descriptor in their children (Python's subprocess does by default, and so do pytest
 *    and most pipelines), so fd 9 alone cannot follow the whole job. The job leads its own
 *    session, and every process it starts stays in that session, even one that moves to a process
 *    group of its own; while the session has a member, the slot stays taken. Only members started
 *    at or after the note's time count. A session id reused after the job ended still has newer
 *    members, so the worst case is a false "busy" until they end: the safe direction for a memory
 *    cap. A note heavy cannot read also counts as busy.
 *
 * Out of scope: a job that deliberately escapes with setsid (a new session) and closes fd 9;
 * nothing short of a kernel cgroup can follow it.
 *
 * Tradeoff, on purpose: a job that leaves a daemon behind keeps its slot until that daemon exits.
 * Erring towards a held slot is the safe side for a memory cap.
 *
 * heavy only ever writes to the slot file it holds, through the locked descriptor. Other files in
 * the directory are at most opened read-only to see whether someone else holds them. The note is
 * not cleared on release: the next job to take the slot overwrites it, and until then it says
 * which job ran last (and which session to watch).
 */

/** A lock held on one slot file. */
export interface Lock {
  /** The locked descriptor; pass it to the job so the lock lives as long as the job tree. */
  fd: number;
  /** The note currently in the slot file. */
  read: () => string;
  /** Replaces the note in the slot file, through the locked descriptor. */
  note: (text: string) => void;
  /** Closes the descriptor and leaves the file exactly as it is. */
  release: () => Promise<void>;
}

export type TryLock =
  | { status: "held"; lock: Lock }
  | { status: "busy" }
  | { status: "error"; reason: string };

/**
 * Tries once, without waiting, to lock `path`. With `probe`, only looks: never creates the file,
 * never changes its mode, opens it read-only.
 */
export type Locker = (path: string, probe?: boolean) => Promise<TryLock>;

/** macOS open(2) flag O_EXLOCK: the open itself takes flock(LOCK_EX); with O_NONBLOCK it never waits. */
const O_EXLOCK = 0x20;

/** Opens a slot file safely: never through a symlink, only a regular file; created 0600. */
function openSlot(
  path: string,
  extra: number,
  probe: boolean,
): { fd: number } | { errno: string; reason: string } {
  const base = probe ? constants.O_RDONLY : constants.O_RDWR | constants.O_CREAT;
  let fd: number;
  try {
    fd = openSync(path, base | constants.O_NOFOLLOW | extra, 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    const why = code === "ELOOP" ? "it is a symlink" : (error as Error).message;
    return { errno: code, reason: `refusing slot ${path}: ${why}` };
  }
  const why = lockFileProblem(fstatSync(fd));
  if (why) {
    closeSync(fd);
    return { errno: "", reason: `refusing slot ${path}: ${why}` };
  }
  if (!probe) {
    try {
      fchmodSync(fd, 0o600);
    } catch {
      // Not ours to change; the lock still works.
    }
  }
  return { fd };
}

/** True when `path` still names the open file `fd` (same device and inode, not a symlink). */
export function sameFile(fd: number, path: string): boolean {
  try {
    const open = fstatSync(fd);
    const named = lstatSync(path);
    return named.isFile() && open.dev === named.dev && open.ino === named.ino;
  } catch {
    return false;
  }
}

function readFd(fd: number): string {
  const buf = Buffer.alloc(4096);
  const n = readSync(fd, buf, 0, buf.length, 0);
  return buf.subarray(0, n).toString("utf8").trim();
}

function held(fd: number, path: string): TryLock {
  if (!sameFile(fd, path)) {
    closeSync(fd);
    return { status: "error", reason: `refusing slot ${path}: it was replaced while being locked` };
  }
  return {
    status: "held",
    lock: {
      fd,
      read: () => readFd(fd),
      note: (text) => {
        ftruncateSync(fd, 0);
        writeSync(fd, text, 0);
      },
      release: async () => closeSync(fd),
    },
  };
}

/**
 * macOS: open with O_EXLOCK | O_NONBLOCK, so opening and locking are one step. Node passes open
 * flags straight to the OS, so no native module is needed.
 */
export const exlockLocker: Locker = async (path, probe = false) => {
  const opened = openSlot(path, O_EXLOCK | constants.O_NONBLOCK, probe);
  if ("fd" in opened) return held(opened.fd, path);
  if (opened.errno === "EAGAIN" || opened.errno === "EWOULDBLOCK") return { status: "busy" };
  return { status: "error", reason: opened.reason };
};

/** Exit code the lock tools use for "someone else holds it" (EX_TEMPFAIL). */
const BUSY = 75;

/**
 * Anywhere without O_EXLOCK (Linux): Node cannot call flock(2), so it opens the file itself and
 * lets a tool lock that same open file through fd 3, e.g. `flock -n -E 75 3`. The lock belongs to
 * the open file, so it stays after the tool exits, for as long as this process (or the job it
 * hands the file to as fd 9) keeps it open. `tool` must exit 0 when it locked fd 3 and 75 when busy.
 */
export function fdLocker(tool: string[]): Locker {
  const [bin, ...args] = tool as [string, ...string[]];
  return async (path, probe = false) => {
    // O_NONBLOCK: a FIFO planted under a slot name must not hang the open; it is then refused as
    // not a regular file.
    const opened = openSlot(path, constants.O_NONBLOCK, probe);
    if (!("fd" in opened)) return { status: "error", reason: opened.reason };
    const r = spawnSync(bin, args, { stdio: ["ignore", "ignore", "pipe", opened.fd] });
    if (r.status === 0) return held(opened.fd, path);
    closeSync(opened.fd);
    if (r.error) {
      return {
        status: "error",
        reason: `heavy slots need ${bin} on this machine (${r.error.message})`,
      };
    }
    if (r.status === BUSY) return { status: "busy" };
    return {
      status: "error",
      reason: `${bin} exited ${r.status} locking ${path}: ${String(r.stderr ?? "").trim()}`,
    };
  };
}

/** The most reliable lock this platform offers without native modules. */
export function platformLocker(platform: NodeJS.Platform = process.platform): Locker {
  if (platform === "darwin") return exlockLocker;
  return fdLocker(["flock", "-n", "-E", String(BUSY), "3"]);
}

/**
 * The note a running slot carries, as one line of JSON so no field (a program name with spaces,
 * say) can run into another: who started it, the job's session id, what, since when.
 */
export function slotNote(pid: number, sid: number, program: string, since: Date): string {
  // Cap the program by its written (escaped, UTF-8) size, so every note fits one short read.
  let name = program;
  while (Buffer.byteLength(JSON.stringify(name)) > 120) name = name.slice(0, -1);
  return JSON.stringify({ pid, sid, program: name, since: since.toISOString() });
}

export interface Note {
  pid: number;
  sid: number;
  program: string;
  since: Date;
}

/** Reads a note written by slotNote; undefined for anything else. */
export function parseNote(text: string): Note | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const { pid, sid, program, since } = raw as Record<string, unknown>;
  const at = typeof since === "string" ? new Date(since) : new Date(Number.NaN);
  const above = (n: unknown, min: number) =>
    typeof n === "number" && Number.isSafeInteger(n) && n > min;
  // A session id of 1 would be launchd/init's session, never a job's.
  if (
    !above(pid, 0) ||
    !above(sid, 1) ||
    typeof program !== "string" ||
    Number.isNaN(at.getTime())
  ) {
    return undefined;
  }
  return { pid: pid as number, sid: sid as number, program, since: at };
}

function who(n: Note): string {
  return `pid ${n.pid} (session ${n.sid}, ${JSON.stringify(n.program)}) since ${n.since.toISOString()}`;
}

/** Why a locked slot is busy, with where to look. */
function lockedBy(path: string, text: string): string {
  const n = parseNote(text);
  const holder = n ? `held by ${who(n)}` : text ? `locked (note: ${text})` : "locked (no note)";
  return `${path} ${holder}; find holders with: lsof -t ${shellQuote(path)}`;
}

/**
 * Why an unlocked slot is still busy, or undefined when it is free. Free only with no note (a new
 * slot) or with a readable note whose session has no processes left. A note that cannot be read
 * counts as busy, never free. When the process table cannot be read, the job's own process group
 * stands in for its session.
 */
function sessionHolds(path: string, text: string): string | undefined {
  if (text === "") return undefined;
  const n = parseNote(text);
  if (!n) {
    return (
      `${path} has a note heavy cannot read (${JSON.stringify(text.slice(0, 80))}); if no istack job ` +
      `is running, empty it with: : > ${shellQuote(path)}`
    );
  }
  const members = sessionMembers(n.sid, n.since);
  if (members === undefined) {
    if (!groupAlive(n.sid)) return undefined;
    return (
      `${path}: the job group ${n.sid} of ${who(n)} still has processes (if no istack job is running, ` +
      `this may be a reused id); see them with: pgrep -l -g ${n.sid}`
    );
  }
  if (members.length === 0) return undefined;
  const shown = members.slice(0, 5).join(",");
  return (
    `${path}: the job session ${n.sid} of ${who(n)} still has processes ${shown} (if no istack job ` +
    `is running, this may be a reused session id); see them with: ps -o pid,command -p ${shown}`
  );
}

function readLock(lock: Lock): string {
  try {
    return lock.read();
  } catch {
    return "";
  }
}

export interface HeldSlot {
  index: number;
  path: string;
  lock: Lock;
}

export type TakeSlot =
  | { status: "held"; slot: HeldSlot }
  | { status: "busy"; holders: string[] }
  | { status: "error"; reason: string };

/**
 * Makes the slots directory `dir` (<home>/machine/slots) under machine-dir's rules: private, and
 * neither it nor <home>/machine may be a symlink. The reason when refused, else null.
 */
export function prepareDir(
  dir: string,
  mkdir: (path: string, opts: { mode: number }) => unknown = mkdirSync,
): string | null {
  try {
    const machine = dirname(dir);
    safeDirs(dirname(machine), [basename(machine), basename(dir)], mkdir);
    return null;
  } catch (error) {
    const { message } = error as Error;
    if (message.startsWith("refusing ")) return `refusing slots directory ${message.slice(9)}`;
    throw error;
  }
}

/** Tries slots 0..slots-1 once each and keeps the first one that is free. */
export async function takeSlot(dir: string, slots: number, locker: Locker): Promise<TakeSlot> {
  let problem: string | null;
  try {
    problem = prepareDir(dir);
  } catch (error) {
    problem = `cannot use slots directory ${dir}: ${(error as Error).message}`;
  }
  if (problem) return { status: "error", reason: problem };
  const holders: string[] = [];
  for (let index = 0; index < slots; index++) {
    const path = join(dir, `slot-${index}.lock`);
    const result = await locker(path);
    if (result.status === "error") return result;
    if (result.status === "busy") {
      holders.push(lockedBy(path, readNote(path)));
      continue;
    }
    const running = sessionHolds(path, readLock(result.lock));
    if (running) {
      await result.lock.release();
      holders.push(running);
      continue;
    }
    // The cap counts every taken slot file in the directory, whatever its number, so renaming a
    // held slot (say to slot-0.saved) cannot make room for another job.
    const others = await otherHolders(dir, path, locker);
    if (others.length + 1 <= slots) {
      return { status: "held", slot: { index, path, lock: result.lock } };
    }
    await result.lock.release();
    return { status: "busy", holders: others };
  }
  return { status: "busy", holders };
}

/**
 * Notes of the other slot files (names starting "slot-") that are taken right now. Files are only
 * probed: opened read-only, never created, changed or truncated. Other names are not opened.
 */
async function otherHolders(dir: string, mine: string, locker: Locker): Promise<string[]> {
  const notes: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (path === mine || !name.startsWith("slot-")) continue;
    const taken = await occupied(path, locker);
    if (taken) notes.push(taken);
  }
  return notes;
}

/** The holder's note when `path` is a taken slot (locked, or its job group still running). */
async function occupied(path: string, locker: Locker): Promise<string | undefined> {
  try {
    if (!lstatSync(path).isFile()) return undefined;
  } catch {
    return undefined;
  }
  const probe = await locker(path, true);
  if (probe.status === "busy") return lockedBy(path, readNote(path));
  if (probe.status !== "held") return undefined;
  const running = sessionHolds(path, readLock(probe.lock));
  await probe.lock.release();
  return running;
}

/** True when someone holds the file lock on the slot at `path` (a read-only probe). */
export async function isLocked(path: string, locker: Locker): Promise<boolean> {
  const probe = await locker(path, true);
  if (probe.status === "held") await probe.lock.release();
  return probe.status === "busy";
}

/**
 * True when `path` is a slot file directly inside <home>/machine/slots: named slot-*, a regular
 * file, in that very directory (same device and inode, so not another home's slots or a symlink).
 */
export function isSlotOf(path: string, home: string): boolean {
  if (!basename(path).startsWith("slot-")) return false;
  try {
    // Same rule as prepareDir: neither <home>/machine nor its slots directory may be a symlink.
    if (lstatSync(join(home, "machine")).isSymbolicLink()) return false;
    const want = lstatSync(join(home, "machine", "slots"));
    const got = lstatSync(dirname(path));
    return (
      want.isDirectory() &&
      !want.isSymbolicLink() &&
      got.dev === want.dev &&
      got.ino === want.ino &&
      lstatSync(path).isFile()
    );
  } catch {
    return false;
  }
}

/** The slot's note, read without following a symlink; "" when there is none. */
export function readNote(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    return readFd(fd);
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
