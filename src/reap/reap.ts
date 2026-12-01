import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Exec, realExec } from "../env/git.js";
import { machineDir } from "../machine/machine-dir.js";
import {
  identify,
  type ProcessOps,
  processGroupOf,
  processStartTime,
  processTable,
  realOps,
} from "../serve/process.js";
import {
  machinePaths,
  readRegistry,
  type ServerLease,
  withRegistryLock,
} from "../serve/registry.js";
import { listServers, type ServerStatus, stopServer } from "../serve/service.js";
import { type Listener, type ListenerScan, scanListeners } from "./listeners.js";

/**
 * The reaper: one pass over the server registry and the machine's listening sockets.
 * - A lease that is expired and not kept is stopped through MG-1's stopServer, and nothing else.
 *   Every signal is bound to that exact lease (see `bindSignals`): if the lease or its leader
 *   changed in any way by the time a signal would go, no signal goes and it is reported as
 *   skipped: changed.
 * - A lease whose server is already gone is handed to the same stopServer with every signal
 *   refused, so it is removed only by MG-1's own rules (confirmed: group empty, port closed).
 * - What MG-1 reports as orphaned is reported, marked new only the first time.
 * - A lease whose process state can't be read is never stopped, in a dry run or a real one.
 * - Listening processes outside every verified lease's process group are listed as unleased,
 *   never signalled, and marked new the first run they are seen.
 */

export interface ReapInput {
  home: string;
  now?: () => Date;
  dryRun?: boolean;
  /** TERM-to-KILL grace for each stop (MG-1's default when absent). */
  graceMs?: number;
  ops?: ProcessOps;
  exec?: Exec;
  /** Listener scan; the real lsof/ss scan when absent. */
  scan?: () => ListenerScan;
  /** Test seam: runs after a signal's final check passed, immediately before it is sent. */
  beforeSignal?: () => void;
}

export interface Stopped {
  name: string;
  port: number;
  owner: string;
  expiresAt: string | null;
  outcome: "stopped" | "killed";
  signalled: number[];
}
export interface Dropped {
  name: string;
  port: number;
  /** Why it was removed: its server had already exited, or its pid now names another process. */
  reason: "gone" | "recycled";
}
export interface Kept {
  name: string;
  port: number;
  why: "keep" | "live";
  expiresAt: string | null;
}
export interface Skipped {
  name: string;
  port: number;
  /** The lease or its leader changed between the decision and a signal; nothing was signalled. */
  reason: "changed";
  detail: string;
  /** Signals that did go before the change was seen (e.g. TERM, with KILL withheld). */
  sent: NodeJS.Signals[];
  /** The lease's leader still runs (or could not be checked). */
  stillRunning: boolean;
}
export interface Orphaned {
  name: string;
  port: number;
  orphanedSince: string;
  /** True only on the run that first found it orphaned. */
  new: boolean;
  reason: string;
}
export interface Unleased extends Listener {
  /** True on the first run that sees this listener (pid, port and command). */
  new: boolean;
}
export interface ReapError {
  name?: string;
  reason: string;
}

export interface ReapReport {
  version: 1;
  at: string;
  dryRun: boolean;
  counts: {
    stopped: number;
    dropped: number;
    kept: number;
    skipped: number;
    orphaned: { new: number; total: number };
    unleased: number;
    unleasedNew: number;
    errors: number;
  };
  stopped: Stopped[];
  dropped: Dropped[];
  kept: Kept[];
  skipped: Skipped[];
  orphaned: Orphaned[];
  unleased: Unleased[];
  /** How much of the machine the unleased scan could see. */
  visibility: { tool: "lsof" | "ss" | null; scope: "all" | "user"; hidden: number };
  errors: ReapError[];
}

const sameLease = (a: ServerLease, b: ServerLease) =>
  a.name === b.name && a.pid === b.pid && a.startTime === b.startTime;

function isExpired(lease: ServerLease, now: number): boolean {
  return !lease.keep && lease.expiresAt !== null && Date.parse(lease.expiresAt) <= now;
}

/**
 * Why a signal to `target` must not go, or null when it may: it targets `expected`'s own process
 * group, the registry (read fresh) still holds `expected` unchanged (name, pid, pgid, start token,
 * expiry, not kept) and still expired, and the leader running now is `expected`'s (start token)
 * in `expected`'s group. Any failed read is a refusal.
 */
export function signalRefusal(
  target: number,
  expected: ServerLease,
  ctx: { home: string; base: ProcessOps; now: () => Date },
): string | null {
  if (target !== -expected.pgid) {
    return `the signal targets ${target}, not process group ${expected.pgid}`;
  }
  let current: ServerLease | undefined;
  try {
    current = readRegistry(machinePaths(ctx.home).registry).servers.find(
      (l) => l.name === expected.name,
    );
  } catch (error) {
    return `the registry could not be read (${(error as Error).message})`;
  }
  if (
    !current ||
    current.pid !== expected.pid ||
    current.pgid !== expected.pgid ||
    current.startTime !== expected.startTime ||
    current.expiresAt !== expected.expiresAt ||
    current.keep !== false
  ) {
    return "the lease changed in the registry";
  }
  if (!isExpired(current, ctx.now().getTime())) return "the lease is no longer expired";
  return leaderRefusal(expected, ctx.base);
}

/** Why the running leader is not `lease`'s (start token, actual process group), or null. */
export function leaderRefusal(lease: ServerLease, base: ProcessOps): string | null {
  try {
    if (processStartTime(lease.pid, base) !== lease.startTime) {
      return `pid ${lease.pid} is no longer the process the lease started`;
    }
    const group = processGroupOf(lease.pid, base);
    if (group !== lease.pgid) {
      return `group mismatch: pid ${lease.pid} is in process group ${group}, the lease names ${lease.pgid}`;
    }
  } catch (error) {
    return `the leader could not be verified (${(error as Error).message})`;
  }
  return null;
}

/**
 * Process ops for one stop. With `expected`, a signal goes only from inside the registry's OS
 * lock (the lock `serve extend` and every registry writer take), after `signalRefusal` found
 * nothing under that same lock. So a change to the lease and a signal are serialized: a change
 * that lands first is seen and nothing is sent; a change that comes later waits until the signal
 * has gone. With null, every signal is refused. A refusal throws (not ESRCH), so MG-1 treats the
 * stop as unconfirmed and keeps the lease; `refusal()` says why and `sent()` what did go.
 */
export function bindSignals(
  expected: ServerLease | null,
  ctx: { home: string; base: ProcessOps; now: () => Date; beforeSignal?: () => void },
): {
  ops: ProcessOps;
  refusal: () => string | null;
  failure: () => string | null;
  sent: () => NodeJS.Signals[];
} {
  let refusal: string | null = null;
  let failure: string | null = null;
  const sent: NodeJS.Signals[] = [];
  const lock = `${machinePaths(ctx.home).registry}.lock`;
  const refuse = (signal: NodeJS.Signals, why: string): never => {
    refusal = why;
    throw Object.assign(new Error(`the reaper refused to send ${signal}: ${why}`), {
      code: "EPERM",
    });
  };
  return {
    refusal: () => refusal,
    failure: () => failure,
    sent: () => [...sent],
    ops: {
      run: ctx.base.run,
      kill: (target, signal) => {
        if (!expected) return refuse(signal, "this lease is not one the reaper may signal");
        // A cheap early look outside the lock; everything is checked again under it.
        const early = leaderRefusal(expected, ctx.base);
        if (early) return refuse(signal, early);
        let attempted = false;
        let why: string | null;
        try {
          why = withRegistryLock(lock, () => {
            const late = signalRefusal(target, expected, ctx);
            if (late) return late;
            ctx.beforeSignal?.();
            attempted = true;
            ctx.base.kill(target, signal);
            sent.push(signal);
            return null;
          });
        } catch (error) {
          if (attempted) throw error; // the kill itself failed (ESRCH: the group is gone)
          // A lock or IO error is not a lease change: nothing is sent and it is an error.
          failure = `the registry lock could not be taken (${(error as Error).message})`;
          throw Object.assign(new Error(`the reaper did not send ${signal}: ${failure}`), {
            code: "EPERM",
          });
        }
        if (why) refuse(signal, why);
      },
    },
  };
}

type Plan = { kind: "keep" | "stop" | "settle" | "unknown" } | { kind: "refuse"; why: string };

/**
 * One decision for a listed lease, shared by the dry run and the real pass. An expired lease is
 * a stop only when its leader is verified in the lease's own process group, as at signal time.
 */
function plan(s: ServerStatus, now: number, ops: ProcessOps): Plan {
  if (s.state === "unknown") return { kind: "unknown" };
  if (s.state !== "alive") return { kind: "settle" }; // dead or orphaned: never signalled
  if (!isExpired(s, now)) return { kind: "keep" };
  const why = leaderRefusal(s, ops);
  return why ? { kind: "refuse", why } : { kind: "stop" };
}

export async function reap(input: ReapInput): Promise<ReapReport> {
  const nowFn = input.now ?? (() => new Date());
  const at = nowFn();
  const dryRun = input.dryRun ?? false;
  const ops = input.ops ?? realOps;
  const exec = input.exec ?? realExec;
  const report: ReapReport = {
    version: 1,
    at: at.toISOString(),
    dryRun,
    counts: {
      stopped: 0,
      dropped: 0,
      kept: 0,
      skipped: 0,
      orphaned: { new: 0, total: 0 },
      unleased: 0,
      unleasedNew: 0,
      errors: 0,
    },
    stopped: [],
    dropped: [],
    kept: [],
    skipped: [],
    orphaned: [],
    unleased: [],
    visibility: { tool: null, scope: "user", hidden: 0 },
    errors: [],
  };

  let servers: ServerStatus[] = [];
  try {
    servers = (await listServers({ home: input.home, now: nowFn })).servers;
  } catch (error) {
    report.errors.push({ reason: (error as Error).message });
  }

  for (const s of servers) {
    const p = plan(s, at.getTime(), ops);
    if (p.kind === "keep") {
      report.kept.push(kept(s));
    } else if (p.kind === "refuse") {
      report.errors.push({
        name: s.name,
        reason: `${s.name}: ${dryRun ? "would not stop" : "not stopped"} (${p.why})`,
      });
    } else if (p.kind === "unknown") {
      report.errors.push({
        name: s.name,
        reason: `${s.name}: its process state is unknown (${unknownWhy(s, ops)}); ${dryRun ? "would not stop" : "not stopped"}`,
      });
    } else if (dryRun) {
      planOnly(report, s, p.kind);
    } else {
      try {
        await settle(report, s, {
          home: input.home,
          ops,
          exec,
          nowFn,
          graceMs: input.graceMs,
          beforeSignal: input.beforeSignal,
        });
      } catch (error) {
        report.errors.push({ name: s.name, reason: (error as Error).message });
      }
    }
  }

  const scan = (input.scan ?? (() => scanListeners({ exec, ops })))();
  if (scan.ok) {
    report.visibility = { tool: scan.tool, scope: scan.scope, hidden: scan.hidden };
    const groups = verifiedGroups(input.home, ops);
    const seen = readSeen(input.home);
    report.unleased = scan.listeners
      .filter((l) => l.pgid === null || !groups.has(l.pgid))
      .sort((a, b) => a.port - b.port || a.pid - b.pid)
      .map((l) => ({ ...l, new: !seen.has(seenKey(l)) }));
    if (!dryRun) {
      const problem = writeSeen(input.home, report.unleased);
      if (problem) report.errors.push({ reason: problem });
    }
  } else {
    report.errors.push({ reason: `could not list listening servers: ${scan.reason}` });
  }

  recount(report);
  if (!dryRun) appendLog(input.home, report);
  return report;
}

/** Why a lease's state can't be read, asked once more for the message only. */
function unknownWhy(lease: ServerLease, ops: ProcessOps): string {
  try {
    identify(lease, ops);
    return "the process table could not be read";
  } catch (error) {
    return (error as Error).message;
  }
}

function kept(s: ServerLease): Kept {
  return { name: s.name, port: s.port, why: s.keep ? "keep" : "live", expiresAt: s.expiresAt };
}

function recount(report: ReapReport): void {
  report.counts = {
    stopped: report.stopped.length,
    dropped: report.dropped.length,
    kept: report.kept.length,
    skipped: report.skipped.length,
    orphaned: {
      new: report.orphaned.filter((o) => o.new).length,
      total: report.orphaned.length,
    },
    unleased: report.unleased.length,
    unleasedNew: report.unleased.filter((u) => u.new).length,
    errors: report.errors.length,
  };
}

/** What a real pass would do with this lease, from its listed state; nothing is changed. */
function planOnly(report: ReapReport, s: ServerStatus, p: "stop" | "settle" | "keep"): void {
  if (p === "stop") {
    report.stopped.push({
      name: s.name,
      port: s.port,
      owner: s.owner,
      expiresAt: s.expiresAt,
      outcome: "stopped",
      signalled: [],
    });
  } else if (s.state === "orphaned") {
    report.orphaned.push({
      name: s.name,
      port: s.port,
      orphanedSince: s.orphanedSince ?? report.at,
      new: !s.orphanedSince,
      reason: `${s.name}: its server is gone but something is left in its group or on port ${s.port}`,
    });
  } else {
    report.dropped.push({ name: s.name, port: s.port, reason: "gone" });
  }
}

/**
 * Hands one lease to MG-1's stopServer. Signals are bound to the exact lease read here, and only
 * when it is still expired; any other lease goes with every signal refused, so MG-1 can only
 * confirm it gone and drop it, or report it orphaned. Registry errors throw (the caller reports).
 */
async function settle(
  report: ReapReport,
  s: ServerStatus,
  ctx: {
    home: string;
    ops: ProcessOps;
    exec: Exec;
    nowFn: () => Date;
    graceMs: number | undefined;
    beforeSignal: (() => void) | undefined;
  },
): Promise<void> {
  const current = readRegistry(machinePaths(ctx.home).registry).servers.find((l) =>
    sameLease(l, s),
  );
  if (!current) return; // removed by someone else since it was listed
  const wasExpired = isExpired(s, Date.parse(report.at));
  const stillExpired = isExpired(current, ctx.nowFn().getTime());
  if (wasExpired && !stillExpired) {
    report.skipped.push({
      name: s.name,
      port: s.port,
      reason: "changed",
      detail: "the lease was extended or kept after it was listed",
      sent: [],
      stillRunning: true,
    });
    return;
  }
  const bound = bindSignals(stillExpired ? current : null, {
    home: ctx.home,
    base: ctx.ops,
    now: ctx.nowFn,
    ...(ctx.beforeSignal ? { beforeSignal: ctx.beforeSignal } : {}),
  });
  const result = await stopServer({
    home: ctx.home,
    name: s.name,
    ops: bound.ops,
    exec: ctx.exec,
    now: ctx.nowFn,
    ...(ctx.graceMs === undefined ? {} : { graceMs: ctx.graceMs }),
  });
  if (result.ok) {
    if (result.outcome === "gone") {
      report.dropped.push({
        name: s.name,
        port: s.port,
        reason: result.recycled ? "recycled" : "gone",
      });
    } else {
      report.stopped.push({
        name: s.name,
        port: s.port,
        owner: s.owner,
        expiresAt: s.expiresAt,
        outcome: result.outcome,
        signalled: result.signalled,
      });
    }
    return;
  }
  if (result.kind === "orphaned") {
    report.orphaned.push({
      name: result.name,
      port: result.port,
      orphanedSince: result.orphanedSince,
      new: result.newlyOrphaned,
      reason: result.reason,
    });
    return;
  }
  const failure = bound.failure();
  if (failure) {
    const sent = bound.sent().map((sig) => sig.replace(/^SIG/, ""));
    report.errors.push({
      name: s.name,
      reason: `${s.name}: ${failure}; ${sent.length > 0 ? `sent ${sent.join(", ")}; KILL withheld` : "nothing was signalled"}; lease kept`,
    });
    return;
  }
  const refusal = bound.refusal();
  if (refusal) {
    let stillRunning = true;
    try {
      stillRunning = processStartTime(current.pid, ctx.ops) === current.startTime;
    } catch {
      // unknown: say it may still run
    }
    report.skipped.push({
      name: s.name,
      port: s.port,
      reason: "changed",
      detail: refusal,
      sent: bound.sent(),
      stillRunning,
    });
    return;
  }
  // Removed meanwhile by another reap or `serve stop` (it holds the same registry lock): not ours.
  if (!stillListed(ctx.home, current)) return;
  report.errors.push({ name: s.name, reason: result.reason });
}

function stillListed(home: string, lease: ServerLease): boolean {
  try {
    return readRegistry(machinePaths(home).registry).servers.some((l) => sameLease(l, lease));
  } catch {
    return true;
  }
}

/**
 * Process groups of leases whose leader is verified now (pid plus start token, in the lease's
 * group). A lease with a stale token or a dead leader hides nothing. Read failures hide nothing.
 */
function verifiedGroups(home: string, ops: ProcessOps): Set<number> {
  const groups = new Set<number>();
  try {
    const leases = readRegistry(machinePaths(home).registry).servers;
    if (leases.length === 0) return groups;
    const table = processTable(ops);
    for (const lease of leases) {
      try {
        const id = identify(lease, ops, table);
        if (id.identity === "alive" && id.leaderPgid === lease.pgid) groups.add(lease.pgid);
      } catch {
        // unknown: this lease hides nothing
      }
    }
  } catch {
    // registry or process table unreadable: every listener is listed
  }
  return groups;
}

// ---------------------------------------------------------------- seen unleased listeners

const seenKey = (l: Listener) => `${l.pid}:${l.port}:${l.command}`;
const statePath = (home: string) => join(machinePaths(home).dir, "reap-state.json");

function readSeen(home: string): Set<string> {
  const path = statePath(home);
  if (!existsSync(path)) return new Set();
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { unleased?: unknown };
    return new Set(Array.isArray(parsed.unleased) ? parsed.unleased.map(String) : []);
  } catch {
    return new Set(); // unreadable: everything is new once, then the file is rewritten
  }
}

/** The listeners seen this run, replacing the last set. A problem is returned, not thrown. */
function writeSeen(home: string, unleased: Unleased[]): string | null {
  const path = statePath(home);
  try {
    machineDir(home);
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, unleased: unleased.map(seenKey) })}\n`);
    renameSync(tmp, path);
    return null;
  } catch (error) {
    return `could not record seen listeners in ${path}: ${(error as Error).message}`;
  }
}

// ---------------------------------------------------------------- log

/** One line per run: `<iso> reap stopped=N dropped=N kept=N orphaned=N new=N unleased=N errors=N`. */
export function summaryLine(r: ReapReport): string {
  const c = r.counts;
  return `${r.at} reap stopped=${c.stopped} dropped=${c.dropped} kept=${c.kept} skipped=${c.skipped} orphaned=${c.orphaned.total} new=${c.orphaned.new} unleased=${c.unleased} unleasedNew=${c.unleasedNew} errors=${c.errors}`;
}

function appendLog(home: string, report: ReapReport): void {
  const { logs } = machinePaths(home);
  try {
    machineDir(home, ["logs"]);
    // Counted before the line is written, so the line and the report agree.
    appendFileSync(join(logs, "reap.log"), `${summaryLine(report)}\n`);
  } catch (error) {
    report.errors.push({
      reason: `could not append to ${join(logs, "reap.log")}: ${(error as Error).message}`,
    });
    report.counts.errors = report.errors.length;
  }
}
