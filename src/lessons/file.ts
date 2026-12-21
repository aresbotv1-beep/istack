import { randomBytes } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fchownSync,
  fsyncSync,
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
    if (code === "ENOENT") {
      // A link to nothing is a broken lessons file, not a repo without one.
      if (isSymlink(path))
        return {
          ok: false,
          message: `${shown} is a symlink to a missing file; fix or remove the link`,
        };
      return { ok: true, value: null };
    }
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
  if (isSymlink(path))
    return {
      ok: false,
      message: `${shown} is a symlink; istack lessons will not write through it (point --file at the real file)`,
    };
  return { ok: true, value: undefined };
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false; // Nothing there.
  }
}

/** One write call, as fs.writeSync: returns how many bytes it took, which may be fewer than asked. */
export type WriteBytes = (fd: number, bytes: Buffer, offset: number, length: number) => number;

/** Write every byte, or throw. A short write is continued, never ignored. */
function writeAll(fd: number, text: string, write: WriteBytes = writeSync): void {
  const bytes = Buffer.from(text, "utf8");
  let done = 0;
  while (done < bytes.length) {
    const wrote = write(fd, bytes, done, bytes.length - done);
    if (!(wrote > 0)) throw new Error(`only ${done} of ${bytes.length} bytes could be written`);
    done += wrote;
  }
}

export interface LockOptions {
  /** How long to wait for another writer to finish. */
  waitMs?: number;
  /** Defaults to fs.writeSync; tests replace it to make writes fall short. */
  write?: WriteBytes;
}

/**
 * Run `change` while holding `<path>.lock`, created with O_EXCL so only one writer reads, changes
 * and writes at a time. An existing lock is waited on, then refused; it is never taken over,
 * whatever it holds (a dead pid, nothing, a folder, a dangling link). Deciding a lock is stale and
 * removing it cannot be made atomic, and a wrong guess lets two writers both commit; writes are
 * rare, so a leftover lock costs a person one delete instead. The lock is removed afterwards only
 * if it still holds this run's token: never a lock this run did not create.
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
    let fd: number | undefined;
    try {
      fd = openSync(lock, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST")
        return { ok: false, message: `could not lock ${shown}: ${(error as Error).message}` };
    }
    if (fd !== undefined) {
      try {
        writeAll(fd, token, options.write);
        break;
      } catch (error) {
        // This run just created the lock, so it may remove it; without its token nobody else could.
        try {
          unlinkSync(lock);
        } catch {
          // Already gone.
        }
        return { ok: false, message: `could not lock ${shown}: ${(error as Error).message}` };
      } finally {
        closeSync(fd);
      }
    }
    if (Date.now() >= deadline)
      return {
        ok: false,
        message: `another istack lessons command may be running; if none is, delete ${shown}.lock and retry`,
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

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export interface WriteOptions {
  /** Defaults to fs.writeSync; tests replace it to make writes fall short. */
  write?: WriteBytes;
  /** Defaults to fs.renameSync; tests replace it to make the final step fail. */
  rename?: (from: string, to: string) => void;
  /** Defaults to fs.fchownSync; tests replace it to make keeping the owner fail. */
  chown?: (fd: number, uid: number, gid: number) => void;
}

/**
 * Write beside the target, then rename over it, so a reader never sees half a file. Call it only
 * while holding the lock. The temp file has a name unique to this write, is created exclusively
 * (so it is ours), holds every byte before the rename, takes the target's owner, group and mode (or the write is refused rather than
 * change them), and is removed on every failure.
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
  let refusal: string | undefined;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const owner = existingOwner(path);
    const fd = openSync(temp, "wx");
    created = true;
    try {
      if (owner) {
        try {
          (options.chown ?? fchownSync)(fd, owner.uid, owner.gid);
        } catch (error) {
          refusal = `could not keep the owner and group of ${shown} (${(error as Error).message}); not writing`;
          throw error;
        }
        // After chown, which may clear set-id bits.
        fchmodSync(fd, owner.mode);
      }
      writeAll(fd, text, options.write);
      fsyncSync(fd);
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
    return {
      ok: false,
      message: refusal ?? `could not write ${shown}: ${(error as Error).message}`,
    };
  }
}

function existingOwner(path: string): { mode: number; uid: number; gid: number } | undefined {
  try {
    const { mode, uid, gid } = statSync(path);
    return { mode: mode & 0o7777, uid, gid };
  } catch {
    return undefined;
  }
}
