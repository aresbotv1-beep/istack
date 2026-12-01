import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { loadConfig } from "../config/load.js";
import { type EnvConfig, envSchema } from "../config/schema.js";
import { gatedPorts } from "../env/actions.js";
import { type Exec, realExec, registryPathFor, resolveWorktree } from "../env/git.js";
import { findLease } from "../env/ports.js";
import { machineDirProblem } from "../machine/machine-dir.js";
import {
  endpointAnswers,
  type ListenerContext,
  listenSockets,
  outsideListener,
  portLeftovers,
} from "./listener.js";
import {
  identify,
  type ProcessOps,
  type ProcRow,
  processStartTime,
  realOps,
  stopTree,
  unconfirmed,
} from "./process.js";
import {
  machinePaths,
  readRegistry,
  registryWriteProblem,
  type ServerLease,
  withRegistry,
} from "./registry.js";

/**
 * The serve service: start a server detached in its own process group with a lease, list leases
 * with their real state, stop a lease's whole process tree, and change a lease's expiry. Each
 * function takes explicit inputs and returns a structured result; the CLI only prints.
 */

type Failure = { ok: false; reason: string };

export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_WAIT_MS = 60_000;
export const DEFAULT_GRACE_MS = 10_000;
export const MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SOON_MS = 60 * 60 * 1000;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const UNITS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** "90s", "30m", "24h", "2d", or a sequence like "1h30m". Null when it isn't one. */
export function parseDuration(text: string): number | null {
  if (!/^(\d+[smhd])+$/.test(text)) return null;
  let total = 0;
  for (const [, n, unit] of text.matchAll(/(\d+)([smhd])/g)) {
    total += Number(n) * (UNITS[unit as string] as number);
  }
  return Number.isFinite(total) && total > 0 ? total : null;
}

// ---------------------------------------------------------------- port

const OUTSIDE = "which is outside the started group";

/**
 * The port an env lease gives `name` in the worktree around `cwd`, taken exactly as `istack env up`
 * takes it: the existing lease is reused only while the current istack.yaml still allows it (same
 * names, inside the range, no port reserved by an ownership gate since); otherwise it is replaced.
 */
export function leasedPort(input: {
  cwd: string;
  name: string;
  exec?: Exec;
}): { ok: true; port: number; worktree: string } | Failure {
  const exec = input.exec ?? realExec;
  const wt = resolveWorktree(input.cwd, exec);
  if (!wt.ok) return { ok: false, reason: `--lease needs a git worktree: ${wt.reason}` };
  const { root, commonDir } = wt.info;
  const registryPath = registryPathFor(commonDir);
  let env: EnvConfig = envSchema.parse(undefined);
  let reserved: number[] = [];
  const configPath = join(root, "istack.yaml");
  if (existsSync(configPath)) {
    const loaded = loadConfig(readFileSync(configPath, "utf8"));
    if (!loaded.ok)
      return { ok: false, reason: `${configPath} is invalid; run istack config check` };
    env = loaded.config.env;
    reserved = gatedPorts(loaded.config.ownershipGates);
  }
  if (!env.ports.names.includes(input.name)) {
    return {
      ok: false,
      reason: `no env port named ${input.name}; env.ports.names has: ${env.ports.names.join(", ")}`,
    };
  }
  // Read-only: serve uses the lease `istack env up` made and never takes or replaces one, so the
  // env files env up wrote can never drift from the lease (PR #15 review S2, S3).
  const lease = findLease({ worktree: root, registryPath });
  const fix =
    "run istack env up for a fresh lease (it keeps an existing env file such as .env.local, so update its port keys or delete it first)";
  if (!lease) {
    return { ok: false, reason: `this worktree has no port lease yet; run istack env up first` };
  }
  // Own properties only, so a name like "constructor" can never read an inherited value.
  const port = Object.hasOwn(lease.ports, input.name) ? lease.ports[input.name] : undefined;
  if (!Number.isInteger(port)) {
    return { ok: false, reason: `this worktree's lease has no ${input.name} port; ${fix}` };
  }
  // The whole lease must still be valid: env files set every leased port, so a gated or
  // out-of-range port anywhere in it would reach the server too.
  for (const [name, p] of Object.entries(lease.ports)) {
    if (p < env.ports.from || p > env.ports.to) {
      return {
        ok: false,
        reason: `this worktree's ${name} lease uses port ${p}, outside env.ports ${env.ports.from}-${env.ports.to}; ${fix}`,
      };
    }
    if (reserved.includes(p)) {
      return {
        ok: false,
        reason: `this worktree's ${name} lease uses port ${p}, which an ownership gate now reserves; ${fix}`,
      };
    }
  }
  return { ok: true, port: port as number, worktree: root };
}

// ---------------------------------------------------------------- start

export interface StartInput {
  home: string;
  cwd: string;
  command: string[];
  port: number;
  owner: string;
  name?: string;
  ttlMs?: number;
  keep?: boolean;
  /** How long to wait for the port to answer. */
  waitMs?: number;
  /** Extra environment for the server; PORT is always set to `port`. */
  env?: Record<string, string | undefined>;
  now?: () => Date;
  exec?: Exec;
  ops?: ProcessOps;
  /** TERM-to-KILL grace when a failed start is rolled back. */
  graceMs?: number;
  /** Test seam: runs after the new registry is in its temp file, before the last re-check and rename. */
  beforeRename?: () => void;
}

export type StartResult = { ok: true; lease: ServerLease } | Failure;

export async function startServer(input: StartInput): Promise<StartResult> {
  const now = input.now ?? (() => new Date());
  const [program, ...args] = input.command;
  if (!program) return { ok: false, reason: "no command given after --" };
  // Everything that can be refused is checked before anything is spawned.
  const ttlProblem = checkTtl(input.ttlMs);
  if (ttlProblem) return { ok: false, reason: ttlProblem };
  const name = input.name ?? defaultName(input.cwd, input.port);
  if (!NAME.test(name)) {
    return {
      ok: false,
      reason: `name "${name}" must be 1-64 letters, digits, '.', '_' or '-', starting with a letter or digit`,
    };
  }
  const badDir = machineDirProblem(input.home, ["logs"]);
  if (badDir) return { ok: false, reason: badDir };
  const paths = machinePaths(input.home);
  const clash = existingLease(paths.registry, name);
  if (clash) return { ok: false, reason: clash };
  const taken = await portTaken(input.port, {
    ops: input.ops ?? realOps,
    exec: input.exec ?? realExec,
    cwd: input.cwd,
  });
  if (taken) return { ok: false, reason: taken };

  mkdirSync(paths.logs, { recursive: true });
  const log = join(paths.logs, `${name}.log`);
  const logFd = openSync(log, "a");
  try {
    writeSync(
      logFd,
      `\n--- istack serve ${name} ${now().toISOString()}: ${input.command.join(" ")}\n`,
    );
  } catch (error) {
    closeSync(logFd);
    throw error;
  }

  // detached: the child calls setsid(), so it leads a new session and process group (pgid = pid)
  // and survives this CLI exiting.
  const child = spawn(program, args, {
    cwd: input.cwd,
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: { ...(input.env ?? process.env), PORT: String(input.port) },
  });
  closeSync(logFd);

  const state: { exited: string | null } = { exited: null };
  child.once("exit", (code, signal) => {
    state.exited = signal ? `signal ${signal}` : `code ${code}`;
  });
  const spawnError = await new Promise<Error | null>((resolve) => {
    child.once("error", resolve);
    child.once("spawn", () => resolve(null));
  });
  if (spawnError || child.pid === undefined) {
    return { ok: false, reason: `could not start ${program}: ${spawnError?.message}` };
  }
  const pid = child.pid;
  const ops = input.ops ?? realOps;
  const exec = input.exec ?? realExec;
  const startTime = await captureStartTime(pid, ops, state);
  // An empty start time never matches, so a leader that already exited is treated as gone and
  // only its group (if anything in it still runs) is stopped.
  const ident = { pid, pgid: pid, startTime: startTime ?? "" };

  const ctx: ListenerContext = { ops, exec, cwd: input.cwd };

  /**
   * Rollback: stop exactly what was started, keep `reason` first, say plainly what is left, and
   * never keep this process alive waiting for the server.
   */
  const giveUp = async (reason: string): Promise<StartResult> => {
    child.unref();
    const notes: string[] = [];
    let confirmed = true;
    if (startTime === null && !state.exited) {
      confirmed = false;
      notes.push(
        unconfirmed(
          ident,
          `the start time of pid ${pid} could not be read, so nothing was signalled`,
        ),
      );
    } else {
      const stop = await stopTree(ident, { graceMs: input.graceMs ?? DEFAULT_GRACE_MS, ops });
      if (!stop.ok) {
        confirmed = false;
        notes.push(stop.reason);
      }
    }
    if (confirmed) {
      try {
        const left = whatIsLeft(ident, input.port, ctx);
        // An outside listener named in `reason` is not repeated.
        notes.push(
          ...left.notes.filter((n) => !(reason.includes(OUTSIDE) && n.startsWith("port "))),
        );
      } catch (error) {
        notes.push(`could not check what is left: ${(error as Error).message}`);
      }
    }
    // The log's path, never its content: a server's output can hold tokens or client paths.
    return { ok: false, reason: [reason, ...notes, `its output is in ${log}`].join("; ") };
  };

  // From here on, any failure, thrown or returned, stops exactly what was started.
  try {
    const result = await confirmAndRecord({
      ...input,
      name,
      log,
      ident,
      program,
      state,
      now,
      ops,
      exec,
      ctx,
    });
    if (!result.ok) return giveUp(result.reason);
    child.unref();
    return result;
  } catch (error) {
    return giveUp(`${(error as Error).message}`);
  }
}

/**
 * The child's start time, read right after spawn. One failed lookup is retried for up to a
 * second, so a slow or flaky ps never makes a rollback mistake its own child for a recycled pid.
 */
async function captureStartTime(
  pid: number,
  ops: ProcessOps,
  state: { exited: string | null },
): Promise<string | null> {
  const deadline = Date.now() + 1_000;
  for (;;) {
    try {
      const start = processStartTime(pid, ops);
      if (start !== null) return start;
    } catch {
      // ps could not run this time; retry until the deadline.
    }
    if (state.exited || Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * Why `port` can't be used for a new server: something already listens on it (any address), or
 * who listens can't be read. Without lsof or ss, a loopback connect is the best available check;
 * the start is refused later anyway, because its listener can't be verified.
 */
async function portTaken(port: number, ctx: ListenerContext): Promise<string | undefined> {
  let sockets: ReturnType<typeof listenSockets>;
  try {
    sockets = listenSockets(port, ctx);
  } catch (error) {
    return `cannot read who listens on port ${port}: ${(error as Error).message}`;
  }
  if (sockets === null) {
    const answers = await endpointAnswers(port, [
      { pid: 0, address: `127.0.0.1:${port}` },
      { pid: 0, address: `[::1]:${port}` },
    ]);
    return answers ? `port ${port} already answers; another process holds it` : undefined;
  }
  if (sockets.length === 0) return undefined;
  const pids = [...new Set(sockets.map((s) => s.pid))].join(", ");
  return `port ${port} already answers (pid ${pids} listens on it); another process holds it`;
}

/**
 * What a stop left behind, for the report: members still in the group number (never when the
 * leader pid now names another process; then the number isn't ours to name) and every LISTEN
 * socket still on the port. Each note carries the exact command to stop it by hand.
 * Throws ProcessReadError when either can't be read.
 */
function whatIsLeft(
  lease: { pid: number; pgid: number; startTime: string },
  port: number,
  ctx: ListenerContext,
): { group: number[]; notes: string[] } {
  const { identity, members } = identify(lease, ctx.ops);
  const notes: string[] = [];
  let group: number[] = [];
  if (identity === "alive") {
    notes.push(
      `the server (pid ${lease.pid}) is still running. Stop it by hand: kill -TERM ${lease.pid}`,
    );
  } else if (identity === "orphaned") {
    group = members;
    notes.push(
      `process group ${lease.pgid} still has pid ${members.join(", ")}; not stopped. Stop it by hand: kill -KILL -${lease.pgid}`,
    );
  }
  notes.push(...portLeftovers(port, ctx));
  return { group, notes };
}

async function confirmAndRecord(
  input: StartInput & {
    name: string;
    log: string;
    ident: { pid: number; pgid: number; startTime: string };
    program: string;
    state: { exited: string | null };
    now: () => Date;
    ops: ProcessOps;
    exec: Exec;
    ctx: ListenerContext;
  },
): Promise<{ ok: true; lease: ServerLease; replaced?: string } | Failure> {
  const { name, ident, program, state } = input;
  if (ident.startTime === "") {
    return {
      ok: false,
      reason: state.exited
        ? `${program} exited at once (${state.exited})`
        : `could not read the start time of pid ${ident.pid}`,
    };
  }
  const waitMs = input.waitMs ?? DEFAULT_WAIT_MS;
  const deadline = Date.now() + waitMs;
  let answered = false;
  // Ready means: a LISTEN socket exists on the port, every one of them (on every address) belongs
  // to the started group, and the endpoint just verified accepts a connection.
  while (Date.now() < deadline && !state.exited) {
    const sockets = listenSockets(input.port, input.ctx);
    if (sockets === null || sockets.length > 0) {
      const outside = outsideListener(input.port, ident.pgid, input.ctx, sockets);
      if (outside) return { ok: false, reason: outside };
      if (await endpointAnswers(input.port, sockets ?? [])) {
        answered = true;
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (state.exited) {
    return {
      ok: false,
      reason: `${program} exited (${state.exited}) before port ${input.port} answered`,
    };
  }
  if (!answered) {
    return { ok: false, reason: `port ${input.port} did not answer within ${waitMs / 1000}s` };
  }

  const startedAt = input.now();
  const keep = input.keep ?? false;
  const lease: ServerLease = {
    name,
    owner: input.owner,
    cwd: input.cwd,
    port: input.port,
    command: input.command,
    pid: ident.pid,
    pgid: ident.pgid,
    startTime: ident.startTime,
    startedAt: startedAt.toISOString(),
    expiresAt: keep
      ? null
      : new Date(startedAt.getTime() + (input.ttlMs ?? DEFAULT_TTL_MS)).toISOString(),
    keep,
    log: input.log,
  };
  const { registry } = machinePaths(input.home);
  let recorded: { ok: true } | Failure;
  let refusedAtPublish: string | undefined; // set when the last re-check refused to publish
  try {
    recorded = withRegistry(
      registry,
      (r) => {
        // Re-verified under the lock, right before writing: the server may have died or lost its
        // port while this process waited for another writer.
        if (processStartTime(ident.pid, input.ops) !== ident.startTime) {
          return {
            ok: false as const,
            reason: `the server (pid ${ident.pid}) stopped while waiting for the registry lock`,
          };
        }
        const now = outsideListener(input.port, ident.pgid, input.ctx);
        if (now) {
          return {
            ok: false as const,
            reason: `${now} (checked again after waiting for the registry lock)`,
          };
        }
        // Another serve may have taken the name while we waited. A lease that exists is never
        // replaced: only a confirmed stop removes one.
        const other = r.servers.find((s) => s.name === name);
        if (other) return { ok: false as const, reason: existingLeaseMessage(other) };
        r.servers.push(lease);
        return { ok: true as const };
      },
      {
        ...(input.beforeRename ? { beforeRename: input.beforeRename } : {}),
        // Re-checked once more under the lock, after the new contents are in the temp file and
        // right before the rename: a server that died or lost its port in between is never
        // published. (The instant between this check and the rename syscall is the honest limit.)
        beforePublish: (r) => {
          if (!r.servers.includes(lease)) return "discard";
          let problem: string | null;
          try {
            problem =
              processStartTime(ident.pid, input.ops) !== ident.startTime
                ? `the server (pid ${ident.pid}) stopped`
                : outsideListener(input.port, ident.pgid, input.ctx);
          } catch (error) {
            problem = `could not re-check the server: ${(error as Error).message}`;
          }
          if (!problem) return "publish";
          refusedAtPublish = `${problem} (re-checked right before the lease was published; nothing was recorded)`;
          return "discard";
        },
      },
    );
  } catch (error) {
    return {
      ok: false,
      reason: `could not record the lease in ${registry}: ${(error as Error).message}`,
    };
  }
  if (!recorded.ok) return recorded;
  if (refusedAtPublish) return { ok: false, reason: refusedAtPublish };
  return { ok: true, lease };
}

/** Why a ttl can't be used, or undefined when it can (or is absent). */
export function checkTtl(ttlMs: number | undefined): string | undefined {
  if (ttlMs === undefined) return undefined;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_TTL_MS) {
    return "a lease lasts at most 30d; use --keep for a server that should not expire";
  }
  return undefined;
}

/** "<folder>-<port>", with anything outside the name alphabet turned into '-'. */
function defaultName(cwd: string, port: number): string {
  const suffix = `-${port}`;
  const slug = basename(cwd)
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .replace(/-+$/, "")
    .slice(0, 64 - suffix.length);
  return `${slug || "server"}${suffix}`;
}

/** Why `name` can't be used: a lease by that name exists. Undefined when it is free. */
function existingLease(registryPath: string, name: string): string | undefined {
  const lease = readRegistry(registryPath).servers.find((s) => s.name === name);
  return lease ? existingLeaseMessage(lease) : undefined;
}

function existingLeaseMessage(lease: ServerLease): string {
  let alive = false;
  try {
    alive = identify(lease).identity === "alive";
  } catch {
    // unknown: described as an existing lease below
  }
  if (alive) {
    return `a server named ${lease.name} is already running (pid ${lease.pid}, port ${lease.port}); stop it with: istack serve stop ${lease.name}, or pass another --name`;
  }
  const since = lease.orphanedSince ? `, orphaned since ${lease.orphanedSince}` : "";
  return `a lease named ${lease.name} still exists (port ${lease.port}${since}); it was not confirmed removed. Run istack serve stop ${lease.name} first, or pass another --name`;
}

// ---------------------------------------------------------------- list

/**
 * alive: the leader runs with the lease's start time. orphaned: the leader is gone but its group
 * number still has members, or its port still answers; the lease stays until both are clear.
 * dead: nothing answers and nothing is left. unknown: the process table could not be read.
 */
export type ServerState = "alive" | "orphaned" | "dead" | "unknown";

export interface ServerStatus extends ServerLease {
  state: ServerState;
  alive: boolean;
  expired: boolean;
  /** Not kept, not yet expired, and expiring within the hour. */
  expiringSoon: boolean;
}

/**
 * One lease's state, as `serve list` shows it. The one classification: `reap` and the sampler's
 * lease counts use it too, so the three never disagree about a server.
 */
export function leaseState(
  lease: ServerLease,
  ops: ProcessOps = realOps,
  exec: Exec = realExec,
  table?: ProcRow[],
): ServerState {
  try {
    const { identity } = identify(lease, ops, table);
    if (identity !== "dead" || lease.orphanedSince) {
      return identity === "alive" ? "alive" : "orphaned";
    }
    const sockets = listenSockets(lease.port, { ops, exec, cwd: "/" });
    return sockets === null ? "unknown" : sockets.length > 0 ? "orphaned" : "dead";
  } catch {
    return "unknown";
  }
}

export async function listServers(input: { home: string; now?: () => Date }): Promise<{
  ok: true;
  servers: ServerStatus[];
}> {
  const now = (input.now ?? (() => new Date()))().getTime();
  const leases = readRegistry(machinePaths(input.home).registry).servers;
  const servers: ServerStatus[] = [];
  for (const lease of leases) {
    const state = leaseState(lease);
    const left = lease.expiresAt === null ? null : Date.parse(lease.expiresAt) - now;
    servers.push({
      ...lease,
      state,
      alive: state === "alive",
      expired: !lease.keep && left !== null && left <= 0,
      expiringSoon: !lease.keep && left !== null && left > 0 && left <= SOON_MS,
    });
  }
  return { ok: true, servers };
}

// ---------------------------------------------------------------- stop

export type StopResult =
  | {
      ok: true;
      kind: "stopped";
      name: string;
      outcome: "stopped" | "killed" | "gone";
      /** Gone because the pid now belongs to another process, which was not signalled. */
      recycled: boolean;
      signalled: number[];
    }
  | {
      ok: false;
      /**
       * The stop ran but something is left (group members or a listener on the port). The lease
       * is kept. `reason` is stable while the situation is, and `newlyOrphaned` is true only the
       * first time, so a reaper can report it once.
       */
      kind: "orphaned";
      name: string;
      port: number;
      orphanedSince: string;
      newlyOrphaned: boolean;
      group: number[];
      reason: string;
    }
  | { ok: false; kind: "failed"; reason: string };

/**
 * Stop a lease's server, simply: refuse before signalling when the registry can't be updated;
 * TERM then KILL only while the leader is verified (see stopTree); then, under the registry lock
 * and immediately before removing the lease, confirm the group is empty and no LISTEN socket is
 * left on the port. Otherwise the lease is kept and marked orphaned, and the result names what
 * is left and the exact command to stop it by hand.
 */
export async function stopServer(input: {
  home: string;
  name: string;
  graceMs?: number;
  ops?: ProcessOps;
  exec?: Exec;
  now?: () => Date;
  /** Test seam: runs after the signals and before the commit under the registry lock. */
  beforeCommit?: () => Promise<void> | void;
  /** Test seam: runs after the new registry is in its temp file, before the last re-check and rename. */
  beforeRename?: () => void;
}): Promise<StopResult> {
  const { registry } = machinePaths(input.home);
  const lease = readRegistry(registry).servers.find((s) => s.name === input.name);
  if (!lease) {
    return {
      ok: false,
      kind: "failed",
      reason: `no server named ${input.name}; see: istack serve list`,
    };
  }
  const ops = input.ops ?? realOps;
  // A lease's cwd may be gone (a deleted worktree); the port tools don't need it.
  const ctx: ListenerContext = { ops, exec: input.exec ?? realExec, cwd: "/" };
  const unwritable = machineDirProblem(input.home) ?? registryWriteProblem(registry);
  if (unwritable) {
    return {
      ok: false,
      kind: "failed",
      reason: `cannot stop ${input.name}: the registry ${registry} is not writable (${unwritable}), so its lease could not be updated; nothing was signalled`,
    };
  }
  const stop = await stopTree(lease, { graceMs: input.graceMs ?? DEFAULT_GRACE_MS, ops });
  if (!stop.ok) {
    // Name whoever actually holds the port now, read fresh, not what the lease says.
    let port: string[] = [];
    try {
      port = portLeftovers(lease.port, ctx);
    } catch {
      // the failure above already says the stop is unconfirmed
    }
    return {
      ok: false,
      kind: "failed",
      reason: [`${input.name}: ${stop.reason}`, ...port].join("; ").concat("; lease kept"),
    };
  }
  await input.beforeCommit?.();
  const same = (s: ServerLease) =>
    s.name === lease.name && s.pid === lease.pid && s.startTime === lease.startTime;
  const now = () => (input.now ?? (() => new Date()))().toISOString();
  const orphaned = (current: ServerLease, left: { group: number[]; notes: string[] }) => {
    const newlyOrphaned = !current.orphanedSince;
    if (newlyOrphaned) current.orphanedSince = now();
    const since = current.orphanedSince as string;
    return {
      ok: false as const,
      kind: "orphaned" as const,
      name: input.name,
      port: lease.port,
      orphanedSince: since,
      newlyOrphaned,
      group: left.group,
      reason: `${input.name} is not confirmed stopped (orphaned since ${since}): ${left.notes.join("; ")}. Lease kept; run istack serve stop ${input.name} again once that is done`,
    };
  };
  let result: StopResult = { ok: false, kind: "failed", reason: "stop did not commit" };
  let removed: ServerLease | undefined;
  try {
    withRegistry(
      registry,
      (r) => {
        const current = r.servers.find(same);
        let left: { group: number[]; notes: string[] };
        try {
          left = whatIsLeft(lease, lease.port, ctx);
        } catch (error) {
          result = {
            ok: false,
            kind: "failed",
            reason: `${input.name}: could not confirm what is left (${(error as Error).message}); lease kept`,
          };
          return;
        }
        if (current && left.notes.length > 0) {
          result = orphaned(current, left);
          return;
        }
        removed = current;
        r.servers = r.servers.filter((s) => !same(s));
        result = {
          ok: true,
          kind: "stopped",
          name: input.name,
          outcome: stop.outcome,
          recycled: stop.recycled,
          signalled: stop.signalled,
        };
      },
      {
        ...(input.beforeRename ? { beforeRename: input.beforeRename } : {}),
        // Re-checked once more under the lock, after the new contents are in the temp file and
        // right before the rename: a listener that appeared in between keeps the lease (as
        // orphaned) in what is published, so its removal never reaches the disk. (The instant
        // between this check and the rename syscall is the honest limit.)
        beforePublish: (r) => {
          if (!removed) return result.kind === "failed" ? "discard" : "publish";
          let left: { group: number[]; notes: string[] };
          try {
            left = whatIsLeft(lease, lease.port, ctx);
          } catch (error) {
            left = {
              group: [],
              notes: [`could not re-check before removing the lease: ${(error as Error).message}`],
            };
          }
          if (left.notes.length === 0) return "publish";
          r.servers.push(removed);
          result = orphaned(removed, left);
          return "rewrite";
        },
      },
    );
  } catch (error) {
    return {
      ok: false,
      kind: "failed",
      reason: `${stop.outcome === "gone" ? "found nothing running for" : "stopped"} ${input.name}, but could not update its lease in ${registry}: ${(error as Error).message}`,
    };
  }
  return result;
}

// ---------------------------------------------------------------- extend

export function extendServer(input: {
  home: string;
  name: string;
  ttlMs?: number;
  keep?: boolean;
  now?: () => Date;
}): { ok: true; lease: ServerLease } | Failure {
  if ((input.ttlMs === undefined) === !input.keep) {
    return { ok: false, reason: "extend needs exactly one of --ttl or --keep" };
  }
  const ttlProblem = checkTtl(input.ttlMs);
  if (ttlProblem) return { ok: false, reason: ttlProblem };
  const now = (input.now ?? (() => new Date()))();
  const badDir = machineDirProblem(input.home);
  if (badDir) return { ok: false, reason: badDir };
  return withRegistry(machinePaths(input.home).registry, (registry) => {
    const lease = registry.servers.find((s) => s.name === input.name);
    if (!lease) return { ok: false as const, reason: `no server named ${input.name}` };
    if (input.keep) {
      lease.keep = true;
      lease.expiresAt = null;
    } else {
      lease.keep = false;
      lease.expiresAt = new Date(now.getTime() + (input.ttlMs as number)).toISOString();
    }
    return { ok: true as const, lease: { ...lease } };
  });
}
