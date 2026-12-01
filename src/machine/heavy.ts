import { type StdioOptions, spawn } from "node:child_process";
import { constants } from "node:os";
import { basename, join } from "node:path";
import { groupAlive, ownSid, sessionLookupProblem, sessionMembers } from "./sessions.js";
import {
  isLocked,
  isSlotOf,
  type Locker,
  parseNote,
  readNote,
  sameFile,
  slotNote,
  takeSlot,
} from "./slots.js";

/**
 * What the machine check told the queue. `warnings` name gating metrics that could not be read
 * (the check fails open on those, loudly). `error` means the machine could not be read at all.
 */
export type Gate =
  | { status: "ok"; warnings: string[] }
  | { status: "wait"; reason: string; warnings: string[] }
  | { status: "error"; reason: string };

export interface HeavyInput {
  cmd: string[];
  slots: number;
  waitMaxMs: number;
  pollMs: number;
  background: boolean;
  /** <home>/machine/slots holds the slot files. */
  home: string;
  locker: Locker;
  /** Runs before every start attempt while a slot is held. Omitted: always ok. */
  gate?: () => Promise<Gate>;
  /** ISTACK_HEAVY_SLOT from the environment: set when this heavy runs inside another's job. */
  parentSlot?: string;
  /** The environment heavy was started with (ISTACK_HEAVY_SLOT_FD). Defaults to process.env. */
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  err: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** 75 (EX_TEMPFAIL): the job did not start because the wait ran out. */
export const WAIT_EXIT = 75;

/** Set in the job's environment to the slot file it runs under. */
export const SLOT_ENV = "ISTACK_HEAVY_SLOT";

/** Set in the job's environment to the descriptor that holds the slot. */
export const SLOT_FD_ENV = "ISTACK_HEAVY_SLOT_FD";

/**
 * The job's slot descriptor. heavy passes the job only stdin, stdout, stderr and this descriptor:
 * Node's spawn closes every other one, and heavy cannot tell a caller's descriptors from Node's
 * own (they share the low numbers), so it does not try. fd 9 keeps clear of the low numbers.
 */
export const SLOT_FD = 9;

/**
 * The argv that runs `cmd` at background priority: `taskpolicy -c background` on macOS (lower CPU
 * and I/O priority, so demos stay responsive), `nice -n 10` on Linux, unchanged elsewhere.
 */
export function backgroundCommand(
  cmd: string[],
  background: boolean,
  platform: NodeJS.Platform,
): string[] {
  if (!background) return cmd;
  if (platform === "darwin") return ["taskpolicy", "-c", "background", ...cmd];
  if (platform === "linux") return ["nice", "-n", "10", ...cmd];
  return cmd;
}

/**
 * Takes one of `slots` heavy-job slots, checks the machine, and runs the command; waits and polls
 * while every slot is busy or the machine says wait. Returns the process exit code: the command's
 * own, 128+signal when it was killed, 75 when the wait ran out, 2 when the slots cannot be used.
 * The first attempt may always start (measuring the machine is not waiting); no later attempt
 * starts once `waitMaxMs` has passed.
 */
export async function runHeavy(input: HeavyInput): Promise<number> {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
  const platform = input.platform ?? process.platform;

  const env = input.env ?? process.env;
  if (input.parentSlot) {
    const nested = await nestedDecision(input.parentSlot, input.home, input.locker, sleep);
    if (nested.kind === "inside") {
      input.err(
        `already inside heavy slot ${input.parentSlot} (job session ${nested.sid}); running in it without taking another`,
      );
      // Same session and process group, no setsid: everything this command starts stays in the
      // outer job's recorded session, so the outer slot keeps counting it. fd 9 is passed on only
      // when it really is that slot (a launcher may have closed it, and Node may reuse the number).
      return run(input.cmd, {
        err: input.err,
        lockFd: inheritedSlotFd(env, input.parentSlot),
        ownGroup: false,
      });
    }
    if (nested.kind === "unknown") {
      input.err(
        `${SLOT_ENV} names a held slot, but session lookup is unavailable (${nested.why}), so heavy cannot tell whether this is that slot's own job; refusing rather than waiting on what may be its own parent`,
      );
      return 2;
    }
    input.err(`${SLOT_ENV} is set, but ${nested.why}; queueing normally`);
  }
  const off = sessionLookupProblem();
  if (off) {
    input.err(
      `warning: session tracking is off (${off}); slots fall back to each job's process group`,
    );
  }

  const dir = join(input.home, "machine", "slots");
  const deadline = now() + input.waitMaxMs;
  const late = (attempt: number) => attempt > 1 && now() > deadline;
  const giveUp = (reason: string) => {
    input.err(`gave up waiting after ${formatMs(input.waitMaxMs)}: ${reason}`);
    return WAIT_EXIT;
  };
  let lastReason = "";
  let lastWarnings = "";
  for (let attempt = 1; ; attempt++) {
    if (late(attempt)) return giveUp(lastReason);
    const taken = await takeSlot(dir, input.slots, input.locker);
    if (taken.status === "error") {
      input.err(taken.reason);
      return 2;
    }
    let reason: string;
    if (taken.status === "held") {
      const { lock, index, path } = taken.slot;
      const gate: Gate = input.gate ? await input.gate() : { status: "ok", warnings: [] };
      if (gate.status === "error") {
        input.err(`machine check could not run (${gate.reason}); starting anyway`);
      } else {
        const list = gate.warnings ?? [];
        const warnings = list.join("\n");
        if (warnings && warnings !== lastWarnings) {
          for (const w of list) input.err(`warning: ${w}`);
        }
        lastWarnings = warnings;
      }
      if (gate.status !== "wait") {
        if (late(attempt)) {
          await lock.release();
          return giveUp(lastReason);
        }
        if (lastReason) input.err(`starting on slot ${index}`);
        const program = basename(input.cmd[0] as string);
        let sid: number | undefined;
        let since = new Date(now());
        try {
          const code = await run(backgroundCommand(input.cmd, input.background, platform), {
            err: input.err,
            lockFd: lock.fd,
            slotPath: path,
            // The job leads its own session; the note records it so the slot stays taken while
            // anything in that session runs, even after fd 9 is gone.
            onSpawn: (pid) => {
              sid = pid;
              since = new Date(now());
              try {
                lock.note(slotNote(process.pid, pid, program, since));
              } catch {
                // A slot without a note is still locked; only the group tracking is lost.
              }
            },
          });
          return code;
        } finally {
          const left = sid === undefined ? undefined : leftBehind(sid, since);
          if (left) input.err(left);
          await lock.release();
        }
      }
      await lock.release();
      reason = `the machine is busy: ${gate.reason}`;
    } else {
      reason = `all ${input.slots} heavy slots are busy: ${taken.holders.join("; ")}`;
    }
    if (now() >= deadline) return giveUp(reason);
    if (reason !== lastReason) input.err(`waiting: ${reason}`);
    lastReason = reason;
    await sleep(Math.min(input.pollMs, Math.max(0, deadline - now())));
  }
}

type Nested =
  | { kind: "inside"; sid: number }
  | { kind: "outside"; why: string }
  | { kind: "unknown"; why: string };

/**
 * Whether this heavy may run straight through inside an outer job. The slot must be a slot file
 * of this ISTACK_HOME, this process's session must be the session recorded in its note, and the
 * slot must be locked. An independent process with a copied ISTACK_HEAVY_SLOT is not in that
 * session and gets no pass. Without session lookup the answer is unknown. The note is read a few
 * times because the outer heavy writes it just after starting the job.
 */
async function nestedDecision(
  slotPath: string,
  home: string,
  locker: Locker,
  sleep: (ms: number) => Promise<void>,
): Promise<Nested> {
  if (!isSlotOf(slotPath, home)) {
    return { kind: "outside", why: "it names no slot of this ISTACK_HOME" };
  }
  const mine = ownSid();
  if (mine === undefined) {
    if (await isLocked(slotPath, locker)) {
      return { kind: "unknown", why: sessionLookupProblem() ?? "own session unreadable" };
    }
    return { kind: "outside", why: "that slot is not held" };
  }
  for (let tries = 0; tries < 3; tries++) {
    if (tries > 0) await sleep(100);
    const note = parseNote(readNote(slotPath));
    if (note?.sid === mine && (await isLocked(slotPath, locker)))
      return { kind: "inside", sid: mine };
  }
  return { kind: "outside", why: "this process is not in that slot's running job session" };
}

/**
 * The message for processes a job left running in its session, or undefined when none did. Falls
 * back to the job's process group when the process table cannot be read.
 */
function leftBehind(sid: number, since: Date): string | undefined {
  const members = sessionMembers(sid, since);
  if (members === undefined) {
    if (!groupAlive(sid)) return undefined;
    return `the job left processes running in group ${sid}; its slot stays taken until they exit (see them with: pgrep -l -g ${sid})`;
  }
  if (members.length === 0) return undefined;
  const shown = members.slice(0, 5).join(",");
  return `the job left processes running in session ${sid}: ${shown}; its slot stays taken until they exit (see them with: ps -o pid,command -p ${shown})`;
}

/** fd 9, when ISTACK_HEAVY_SLOT_FD says so and fd 9 really is the slot file `slotPath`. */
function inheritedSlotFd(
  env: Record<string, string | undefined>,
  slotPath: string,
): number | undefined {
  if (env[SLOT_FD_ENV] !== String(SLOT_FD)) return undefined;
  return sameFile(SLOT_FD, slotPath) ? SLOT_FD : undefined;
}

const FORWARD: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Runs the command as the leader of its own session and process group. Stop signals sent to heavy
 * go to the whole group, so a shell job's children stop too. With a lock, the job gets the locked
 * descriptor as fd 9 (ISTACK_HEAVY_SLOT_FD) and the slot path in ISTACK_HEAVY_SLOT.
 *
 * Heavy jobs run without a controlling terminal; interactive prompts won't work. That is the cost
 * of the job's own session, which is what lets the slot follow the job's whole process group.
 * Standard input, output and error are still the caller's.
 */
function run(
  argv: string[],
  opts: {
    err: (line: string) => void;
    lockFd?: number;
    slotPath?: string;
    /** false: stay in this process's group and session (a nested heavy). Default true. */
    ownGroup?: boolean;
    onSpawn?: (pid: number) => void;
  },
): Promise<number> {
  const [file, ...args] = argv as [string, ...string[]];
  const own = opts.ownGroup !== false;
  return new Promise((done) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, {
        stdio: stdioFor(opts.lockFd),
        detached: own,
        env: opts.slotPath
          ? { ...process.env, [SLOT_ENV]: opts.slotPath, [SLOT_FD_ENV]: String(SLOT_FD) }
          : process.env,
      });
    } catch (error) {
      // e.g. EBADF: a descriptor that cannot be passed on.
      opts.err(`cannot start ${file}: ${(error as Error).message}`);
      done(127);
      return;
    }
    // detached: the job leads a new session, so its pid is also its process group id.
    if (own && child.pid !== undefined) opts.onSpawn?.(child.pid);
    const forward = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        child.kill(signal);
      }
    };
    // In its own group the job does not see signals sent to heavy, so heavy forwards them. A nested
    // job shares heavy's group and already receives every signal sent to that group.
    if (own) for (const s of FORWARD) process.on(s, forward);
    const stop = (code: number) => {
      for (const s of FORWARD) process.off(s, forward);
      done(code);
    };
    child.on("error", (error) => {
      opts.err(`cannot start ${file}: ${error.message}`);
      stop(127);
    });
    child.on("exit", (code, signal) => {
      if (code !== null) stop(code);
      else stop(128 + (signal ? (constants.signals[signal] ?? 0) : 0));
    });
  });
}

/** 0-2 from this terminal and the slot on fd 9; nothing else reaches the job. */
function stdioFor(lockFd: number | undefined): StdioOptions {
  const stdio: (number | "inherit" | "ignore")[] = ["inherit", "inherit", "inherit"];
  if (lockFd === undefined) return stdio;
  for (let fd = 3; fd < SLOT_FD; fd++) stdio.push("ignore");
  stdio.push(lockFd);
  return stdio;
}

function formatMs(ms: number): string {
  if (ms % 3_600_000 === 0 && ms > 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0 && ms > 0) return `${ms / 60_000}m`;
  return `${ms / 1000}s`;
}
