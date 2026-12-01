import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { lockFileProblem } from "../machine/machine-dir.js";

/**
 * The machine-wide record of servers started through `istack serve`. One file for the whole
 * machine, because servers from many repos and worktrees share one Mac.
 */
export interface ServerLease {
  name: string;
  /** Who started it: an agent or session label. */
  owner: string;
  cwd: string;
  port: number;
  /** The argv that was run, without a shell. */
  command: string[];
  pid: number;
  /** Process-group id. The server runs in its own group, so this equals pid. */
  pgid: number;
  /**
   * The process start time as `ps -o lstart` reports it, on macOS and Linux alike. Together with
   * pid it names this exact process, so a recycled pid is never signalled.
   */
  startTime: string;
  startedAt: string;
  /** null when the lease is kept (no expiry). */
  expiresAt: string | null;
  keep: boolean;
  log: string;
  /** Set the first time a stop could not confirm the server gone; the lease is kept until it is. */
  orphanedSince?: string;
}

export interface Registry {
  version: 1;
  servers: ServerLease[];
}

/** <home> is ~/.istack unless ISTACK_HOME names another directory. */
export function istackHome(env: Record<string, string | undefined>): string {
  const override = env.ISTACK_HOME?.trim();
  return override ? override : join(homedir(), ".istack");
}

export function machinePaths(home: string): { dir: string; registry: string; logs: string } {
  const dir = join(home, "machine");
  return { dir, registry: join(dir, "servers.json"), logs: join(dir, "logs") };
}

/** The registry file exists but cannot be used. It is never overwritten. */
export class RegistryError extends Error {}

export function readRegistry(path: string): Registry {
  if (!existsSync(path)) return { version: 1, servers: [] };
  const text = readFileSync(path, "utf8");
  let parsed: Partial<Registry> | null;
  try {
    parsed = JSON.parse(text) as Partial<Registry> | null;
  } catch (error) {
    throw unusable(path, (error as Error).message);
  }
  if (!parsed || !Array.isArray(parsed.servers)) throw unusable(path, "no servers list");
  return { version: 1, servers: parsed.servers };
}

function unusable(path: string, detail: string): RegistryError {
  return new RegistryError(
    `${path} is not a valid server registry (${detail}). It was left untouched. To start a fresh registry: mv ${path} ${path}.bad (servers it listed keep running; stop those by hand).`,
  );
}

/**
 * Null when the registry can be updated, proven by doing it: under its lock, the current
 * contents are written to a temp file and renamed over the registry, which is exactly the path a
 * real update takes (so a directory or an ACL that refuses the replace is caught). Otherwise the
 * reason. A stop runs this before signalling, so it never stops a server it then can't record.
 */
export function registryWriteProblem(path: string): string | null {
  try {
    withRegistryLock(`${path}.lock`, () => {
      const text = existsSync(path)
        ? readFileSync(path, "utf8")
        : `${JSON.stringify({ version: 1, servers: [] }, null, 2)}\n`;
      publish(path, () => text);
    });
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

export interface RegistryOptions {
  /** How long to wait for another writer to finish. */
  lockWaitMs?: number;
  /**
   * The last check before anything is published, run under the lock after the new contents are
   * in the temp file and immediately before the rename:
   * - "publish": rename the temp file into place;
   * - "rewrite": the callback changed `registry`; write it to the temp file again, then rename;
   * - "discard": drop the temp file; the registry on disk is untouched.
   * So a state the re-check rejects is never published. The honest limit: the instant between
   * this check and the rename syscall itself is not covered.
   */
  beforePublish?: (registry: Registry) => "publish" | "rewrite" | "discard";
  /** Test seam: runs after the temp file is written, before the final check and the rename. */
  beforeRename?: () => void;
}

/** The registry's current permission bits, or 0600 for a registry not created yet. */
function modeFor(path: string): number {
  const st = statSync(path, { throwIfNoEntry: false });
  return st ? st.mode & 0o777 : 0o600;
}

/**
 * Replace the contents of the open temp file with `text`: every byte, checked. Loops until all
 * bytes are written (a short write is retried; a write of 0 bytes or any error such as EFBIG
 * throws), fsyncs, then checks the file's size is the byte length.
 */
function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  ftruncateSync(fd, 0);
  let written = 0;
  while (written < bytes.length) {
    const n = writeSync(fd, bytes, written, bytes.length - written, written);
    if (n <= 0) {
      throw new Error(
        `short write to the registry temp file (${written} of ${bytes.length} bytes)`,
      );
    }
    written += n;
  }
  fsyncSync(fd);
  const size = fstatSync(fd).size;
  if (size !== bytes.length) {
    throw new Error(`the registry temp file holds ${size} bytes, expected ${bytes.length}`);
  }
}

/**
 * One publish: write `text` in full to a new temp file next to `path`, let `decide` accept,
 * rewrite or discard it, then rename it over `path`. The temp file's descriptor stays open and
 * writable through any rewrite; `path`'s mode is applied (fchmod) only once the contents are
 * final, just before the rename. Any failure discards the temp file and leaves `path` as it was.
 */
function publish(
  path: string,
  text: () => string,
  decide?: () => "publish" | "rewrite" | "discard",
  beforeRename?: () => void,
): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const mode = modeFor(path);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeAll(fd, text());
    beforeRename?.();
    const verdict = decide?.() ?? "publish";
    if (verdict === "discard") return;
    if (verdict === "rewrite") writeAll(fd, text());
    fchmodSync(fd, mode);
    renameSync(tmp, path);
  } finally {
    // Best effort: a cleanup failure must never hide the error that matters.
    try {
      closeSync(fd);
    } catch {
      // already closed
    }
    try {
      rmSync(tmp, { force: true });
    } catch {
      // left behind; harmless, named *.tmp
    }
  }
}

/**
 * Read-modify-write of the registry while holding its lock, published with a single rename of a
 * temp file, so a reader never sees half a file, two writers never lose each other's change, and
 * (with `beforePublish`) nothing a last re-check rejects ever reaches the disk.
 */
export function withRegistry<T>(
  path: string,
  change: (registry: Registry) => T,
  opts: RegistryOptions = {},
): T {
  return withRegistryLock(
    `${path}.lock`,
    () => {
      const registry = readRegistry(path);
      const result = change(registry);
      publish(
        path,
        () => `${JSON.stringify(registry, null, 2)}\n`,
        opts.beforePublish
          ? () => (opts.beforePublish as NonNullable<typeof opts.beforePublish>)(registry)
          : undefined,
        opts.beforeRename,
      );
      return result;
    },
    opts.lockWaitMs,
  );
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
const LOCK_WAIT_MS = 10_000;
/** macOS open(2) flag: the open itself takes flock(LOCK_EX). Node does not export it. */
const O_EXLOCK = 0x20;
/** Exit code `flock -n -E 75` uses for "someone else holds it". */
const BUSY = 75;

/**
 * Runs `fn` while holding an exclusive kernel lock (flock) on `lockPath`. The lock belongs to an
 * open file of this process, so it is released when `fn` returns or the process dies, however it
 * dies, and a paused holder keeps it. There is no notion of a stale lock and no takeover. The
 * lock file is never deleted (deleting a locked file would let a second writer lock a new one).
 * macOS: open with O_EXLOCK | O_NONBLOCK. Elsewhere: open the file, then `flock -n` locks that
 * same open file through fd 3 and exits; the lock stays with this process's open file.
 * The lock file follows machine-dir's rule: opened O_NOFOLLOW, a regular file with one link.
 * `what` names the lock in messages ("sample lock", "install lock"); the registry's by default.
 */
export function withRegistryLock<T>(
  lockPath: string,
  fn: () => T,
  waitMs = LOCK_WAIT_MS,
  what = "server registry lock",
): T {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + waitMs;
  for (;;) {
    const fd = tryLock(lockPath, what.replace(/^server /, ""));
    if (fd !== null) {
      try {
        return fn();
      } finally {
        closeSync(fd);
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `timed out after ${waitMs / 1000}s waiting for the ${what} ${lockPath}; another istack process holds it`,
      );
    }
    Atomics.wait(sleeper, 0, 0, 25);
  }
}

/** The locked fd, or null when another process holds the lock. Throws when it must refuse. */
function tryLock(lockPath: string, what: string): number | null {
  const darwin = process.platform === "darwin";
  const flags =
    constants.O_RDWR |
    constants.O_CREAT |
    constants.O_NOFOLLOW |
    (darwin ? O_EXLOCK | constants.O_NONBLOCK : 0);
  let fd: number;
  try {
    fd = openSync(lockPath, flags, 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EAGAIN" || code === "EWOULDBLOCK") return null;
    if (code === "ELOOP") throw new Error(`refusing the ${what} ${lockPath}: it is a symlink`);
    throw error;
  }
  try {
    const why = lockFileProblem(fstatSync(fd));
    if (why) throw new Error(`refusing the ${what} ${lockPath}: ${why}`);
    if (!darwin) {
      const r = spawnSync("flock", ["-n", "-E", String(BUSY), "3"], {
        stdio: ["ignore", "ignore", "pipe", fd],
      });
      if (r.status === BUSY) {
        closeSync(fd);
        return null;
      }
      if (r.error) throw new Error(`the ${what} needs flock(1): ${r.error.message}`);
      if (r.status !== 0) {
        throw new Error(`flock exited ${r.status} locking ${lockPath}: ${String(r.stderr).trim()}`);
      }
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
