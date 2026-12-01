import { spawnSync } from "node:child_process";

/**
 * Process facts read from the OS (start times, the process table, process groups) and the one
 * place `istack serve` sends signals. Every signal is preceded by a fresh proof that its target
 * is still the process group the lease started. A failed read is "unknown", never "empty".
 */

export interface RunResult {
  status: number | null;
  stdout: string;
  error?: Error;
}

/** How this module reaches the OS. Injected in tests to make reads fail or to fake a table. */
export interface ProcessOps {
  run: (cmd: string, args: string[]) => RunResult;
  kill: (target: number, signal: NodeJS.Signals) => void;
}

/**
 * ps runs with TZ=UTC and LC_ALL=C, so a start-time token is the same whatever the caller's
 * timezone or locale. (A lease recorded by a build before this used local time; its token no
 * longer matches, so that lease reads as recycled and is never signalled: the safe direction.)
 */
const PS_ENV_FIXED = { TZ: "UTC", LC_ALL: "C" };

export const realOps: ProcessOps = {
  run: (cmd, args) => {
    const r = spawnSync(cmd, args, { encoding: "utf8", env: { ...process.env, ...PS_ENV_FIXED } });
    return { status: r.status, stdout: r.stdout ?? "", ...(r.error ? { error: r.error } : {}) };
  },
  kill: (target, signal) => {
    process.kill(target, signal);
  },
};

/** The OS could not be asked. Whatever was being checked is unknown. */
export class ProcessReadError extends Error {}

export interface ProcRow {
  pid: number;
  ppid: number;
  pgid: number;
  zombie: boolean;
}

/**
 * The start time of `pid` as an opaque token (`ps -o lstart`, one-second resolution), or null
 * when no such live process exists. ps reports "no such process" as exit 1 with no output; any
 * other failure is unknown and throws ProcessReadError.
 */
export function processStartTime(pid: number, ops: ProcessOps = realOps): string | null {
  const r = ops.run("ps", ["-o", "stat=,lstart=", "-p", String(pid)]);
  if (r.error) throw new ProcessReadError(`cannot run ps: ${r.error.message}`);
  const line = r.stdout.trim();
  if (line === "") {
    if (r.status === 1) return null;
    throw new ProcessReadError(`ps -p ${pid} exited ${r.status} with no output`);
  }
  if (r.status !== 0) throw new ProcessReadError(`ps -p ${pid} exited ${r.status}`);
  const [stat, ...rest] = line.split(/\s+/);
  if (stat?.startsWith("Z")) return null;
  return rest.join(" ");
}

/** The pgid of a live `pid`, null when it is gone. Throws ProcessReadError when unknown. */
export function processGroupOf(pid: number, ops: ProcessOps = realOps): number | null {
  const r = ops.run("ps", ["-o", "pgid=", "-p", String(pid)]);
  if (r.error) throw new ProcessReadError(`cannot run ps: ${r.error.message}`);
  const text = r.stdout.trim();
  if (text === "") {
    if (r.status === 1) return null;
    throw new ProcessReadError(`ps -p ${pid} exited ${r.status} with no output`);
  }
  const pgid = Number(text);
  if (r.status !== 0 || !Number.isInteger(pgid)) {
    throw new ProcessReadError(`ps -p ${pid} gave no process group`);
  }
  return pgid;
}

/** One snapshot of every process. Throws ProcessReadError unless ps ran and listed processes. */
export function processTable(ops: ProcessOps = realOps): ProcRow[] {
  const r = ops.run("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat="]);
  if (r.error) throw new ProcessReadError(`cannot run ps: ${r.error.message}`);
  if (r.status !== 0) throw new ProcessReadError(`ps -A exited ${r.status}`);
  const rows = r.stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((f) => f.length >= 4)
    .map((f) => ({
      pid: Number(f[0]),
      ppid: Number(f[1]),
      pgid: Number(f[2]),
      zombie: (f[3] ?? "").startsWith("Z"),
    }))
    .filter((row) => Number.isInteger(row.pid) && row.pid > 0);
  if (rows.length === 0) throw new ProcessReadError("ps -A listed no processes");
  return rows;
}

/** Live members of process group `pgid`, never this process. */
export function groupMembers(pgid: number, table: ProcRow[]): number[] {
  return table
    .filter((row) => row.pgid === pgid && !row.zombie && row.pid !== process.pid)
    .map((row) => row.pid);
}

export type Identity = "alive" | "orphaned" | "dead";

/**
 * The leader's state, read so that "unknown" is never mistaken for "gone": when ps -p says the
 * leader is gone but the process table still lists it, the answer is unknown (throws).
 * - alive: the leader pid runs with the lease's start time.
 * - orphaned: the leader is gone but its group number still has members. Who they are can't be
 *   proven, so they are reported and never signalled automatically.
 * - dead: the leader is gone and the group is empty, or the leader pid now names another process
 *   (recycled; then the number is not ours and nothing is reported as left).
 */
export function identify(
  lease: { pid: number; pgid: number; startTime: string },
  ops: ProcessOps = realOps,
  table?: ProcRow[],
): { identity: Identity; recycled: boolean; members: number[]; leaderPgid: number | null } {
  let rows = table ?? processTable(ops);
  for (let attempt = 0; ; attempt++) {
    const start = processStartTime(lease.pid, ops);
    const row = rows.find((r) => r.pid === lease.pid && !r.zombie);
    // The table and ps -p are two reads. If the leader exited (or started) between them they
    // disagree; read the table again rather than guess. Still disagreeing after that: unknown.
    if ((start === null) !== (row === undefined) && attempt < 2) {
      rows = processTable(ops);
      continue;
    }
    if (start === null && row) {
      throw new ProcessReadError(`ps -p ${lease.pid} says gone, but the process table lists it`);
    }
    const members = groupMembers(lease.pgid, rows);
    if (start !== null && start === lease.startTime) {
      return { identity: "alive", recycled: false, members, leaderPgid: row?.pgid ?? null };
    }
    if (start !== null) return { identity: "dead", recycled: true, members: [], leaderPgid: null };
    return {
      identity: members.length > 0 ? "orphaned" : "dead",
      recycled: false,
      members,
      leaderPgid: null,
    };
  }
}

export type StopOutcome =
  | {
      ok: true;
      /** stopped: the leader exited after TERM; killed: it needed KILL; gone: nothing was signalled. */
      outcome: "stopped" | "killed" | "gone";
      recycled: boolean;
      /** Members of the group when TERM was sent. */
      signalled: number[];
    }
  | { ok: false; reason: string };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The plain-words failure for a stop that could not be confirmed. */
export function unconfirmed(lease: { pid: number; pgid: number }, why: string): string {
  return `could not confirm that the server stopped (${why}); pid ${lease.pid}, process group ${lease.pgid} may still be running. Stop it by hand: kill -TERM -${lease.pgid}`;
}

/** Signal the group; ESRCH means the group is gone. */
function signalGroup(pgid: number, sig: NodeJS.Signals, ops: ProcessOps): "sent" | "gone" {
  try {
    ops.kill(-pgid, sig);
    return "sent";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return "gone";
    throw error;
  }
}

/**
 * Stop the process group a lease started, simply and conservatively:
 * - TERM to the group, then KILL after `graceMs`, each sent only right after the leader is
 *   verified again as the process iStack started (pid plus start time). While the leader lives,
 *   its group number can't name anyone else.
 * - Once the leader is gone (at entry or after TERM), no further signal is sent. Whatever is
 *   still in the group or on the port is for the caller to report, with the manual command.
 * - ESRCH means the group is gone. Any failed read ends the stop as unconfirmed: never a guess,
 *   never a hang (every wait has a deadline).
 * After the leader exits, it waits up to `settleMs` (no signals) for the rest of the group to
 * finish exiting, so a normal shutdown is not reported as something left behind.
 */
export async function stopTree(
  lease: { pid: number; pgid: number; startTime: string },
  opts: {
    graceMs: number;
    killWaitMs?: number;
    settleMs?: number;
    pollMs?: number;
    ops?: ProcessOps;
  },
): Promise<StopOutcome> {
  const ops = opts.ops ?? realOps;
  const pollMs = opts.pollMs ?? 50;
  /**
   * True while the leader is the verified process AND its actual process group (from the table)
   * is the lease's. A verified leader in another group means the lease's group number is not
   * this server's: GroupMismatch, and nothing more is signalled.
   */
  const verified = (): boolean => {
    const id = identify(lease, ops);
    if (id.identity !== "alive") return false;
    if (id.leaderPgid !== lease.pgid) throw new GroupMismatch(lease, id.leaderPgid);
    return true;
  };
  const settle = async () => {
    const deadline = Date.now() + (opts.settleMs ?? 1_000);
    while (groupMembers(lease.pgid, processTable(ops)).length > 0 && Date.now() < deadline) {
      await sleep(pollMs);
    }
  };
  /** True once the leader is no longer the verified process; false at the deadline. */
  const leaderGone = async (ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms;
    for (;;) {
      if (!verified()) return true;
      if (Date.now() >= deadline) return false;
      await sleep(pollMs);
    }
  };
  let termSent = false;
  try {
    const first = identify(lease, ops);
    if (first.identity !== "alive") {
      return { ok: true, outcome: "gone", recycled: first.recycled, signalled: [] };
    }
    const signalled = first.members;
    if (!verified()) return { ok: true, outcome: "gone", recycled: false, signalled: [] };
    termSent = true;
    if (signalGroup(lease.pgid, "SIGTERM", ops) === "gone") {
      return { ok: true, outcome: "stopped", recycled: false, signalled };
    }
    if (await leaderGone(opts.graceMs)) {
      await settle();
      return { ok: true, outcome: "stopped", recycled: false, signalled };
    }
    if (!verified() || signalGroup(lease.pgid, "SIGKILL", ops) === "gone") {
      await settle();
      return { ok: true, outcome: "stopped", recycled: false, signalled };
    }
    if (await leaderGone(opts.killWaitMs ?? 3_000)) {
      await settle();
      return { ok: true, outcome: "killed", recycled: false, signalled };
    }
    return { ok: false, reason: unconfirmed(lease, "the leader is still running after KILL") };
  } catch (error) {
    if (error instanceof GroupMismatch) {
      return {
        ok: false,
        reason: error.describe(termSent ? "no KILL was sent" : "nothing was signalled"),
      };
    }
    return { ok: false, reason: unconfirmed(lease, (error as Error).message) };
  }
}

/** The verified leader is not in the lease's process group. */
class GroupMismatch extends Error {
  constructor(
    readonly lease: { pid: number; pgid: number },
    readonly actual: number | null,
  ) {
    super("process group mismatch");
  }
  describe(done: string): string {
    const where =
      this.actual === null
        ? "its process group could not be read"
        : `pid ${this.lease.pid} is in process group ${this.actual}`;
    return `the lease names process group ${this.lease.pgid}, but ${where}; ${done}. Stop the server by hand: kill -TERM ${this.lease.pid}`;
  }
}
