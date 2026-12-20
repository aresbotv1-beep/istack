import { randomBytes } from "node:crypto";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

/**
 * Disk mechanics for the lessons file: read it strictly, lock it for one writer at a time, and
 * replace it whole. Every function takes explicit paths and returns a structured result; `shown`
 * is the path as the user wrote it, used only inside messages. Nothing here prints.
 */

export type Outcome<T = undefined> = { ok: true; value: T } | { ok: false; message: string };

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** The file's text, or null when it does not exist. Refuses bytes that are not UTF-8. */
export function readLessonsFile(path: string, shown: string): Outcome<string | null> {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: true, value: null };
    if (code === "EISDIR")
      return { ok: false, message: `could not read ${shown}: it is a directory` };
    return { ok: false, message: `could not read ${shown}: ${(error as Error).message}` };
  }
  try {
    return { ok: true, value: utf8.decode(bytes) };
  } catch {
    return { ok: false, message: `${shown} is not valid UTF-8; fix its encoding first` };
  }
}

/** A write would replace a symlink with a plain file, so writes through one are refused. */
export function refuseSymlink(path: string, shown: string): Outcome {
  try {
    if (lstatSync(path).isSymbolicLink())
      return {
        ok: false,
        message: `${shown} is a symlink; istack lessons will not write through it (point --file at the real file)`,
      };
  } catch {
    // Missing is fine: the write creates it.
  }
  return { ok: true, value: undefined };
}

export interface LockOptions {
  /** How long to wait for another writer to finish. */
  waitMs?: number;
  /** A lock whose holder cannot be identified is taken over after this long. */
  staleMs?: number;
}

/**
 * Run `change` while holding `<path>.lock`, created with O_EXCL so only one writer reads, changes
 * and writes at a time. A lock whose process has exited is taken over; a live one is waited on,
 * then refused. The lock is removed afterwards only if it is still this run's.
 */
export function withLock<T>(
  path: string,
  shown: string,
  change: () => T,
  options: LockOptions = {},
): Outcome<T> {
  const lock = `${path}.lock`;
  const token = `${process.pid} ${randomBytes(6).toString("hex")}\n`;
  const deadline = Date.now() + (options.waitMs ?? 10_000);
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch (error) {
    return {
      ok: false,
      message: `could not create the folder for ${shown}: ${(error as Error).message}`,
    };
  }
  for (;;) {
    try {
      const fd = openSync(lock, "wx");
      try {
        writeSync(fd, token);
      } finally {
        closeSync(fd);
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST")
        return { ok: false, message: `could not lock ${shown}: ${(error as Error).message}` };
    }
    if (isStale(lock, options.staleMs ?? 30_000)) {
      try {
        unlinkSync(lock);
      } catch {
        // Another writer removed it first; try again.
      }
      continue;
    }
    if (Date.now() >= deadline)
      return {
        ok: false,
        message: `another istack lessons command is changing ${shown}; try again (if none is running, delete ${shown}.lock)`,
      };
    sleep(25);
  }
  try {
    return { ok: true, value: change() };
  } finally {
    try {
      if (readFileSync(lock, "utf8") === token) unlinkSync(lock);
    } catch {
      // Already gone.
    }
  }
}

function isStale(lock: string, staleMs: number): boolean {
  let text: string;
  try {
    text = readFileSync(lock, "utf8");
  } catch {
    return false; // Gone already; the next create attempt decides.
  }
  const pid = Number(text.split(/\s/)[0]);
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  }
  try {
    return Date.now() - statSync(lock).mtimeMs > staleMs;
  } catch {
    return false;
  }
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export interface WriteOptions {
  /** Defaults to fs.renameSync; tests replace it to make the final step fail. */
  rename?: (from: string, to: string) => void;
}

/**
 * Write beside the target, then rename over it, so a reader never sees half a file. The temp file
 * is created exclusively (so it is ours) and removed on every failure.
 */
export function writeLessonsFile(
  path: string,
  shown: string,
  text: string,
  options: WriteOptions = {},
): Outcome {
  const linked = refuseSymlink(path, shown);
  if (!linked.ok) return linked;
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  let created = false;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const fd = openSync(temp, "wx");
    created = true;
    try {
      writeSync(fd, text);
    } finally {
      closeSync(fd);
    }
    (options.rename ?? renameSync)(temp, path);
    return { ok: true, value: undefined };
  } catch (error) {
    if (created) {
      try {
        unlinkSync(temp);
      } catch {
        // Nothing left to remove.
      }
    }
    return { ok: false, message: `could not write ${shown}: ${(error as Error).message}` };
  }
}
