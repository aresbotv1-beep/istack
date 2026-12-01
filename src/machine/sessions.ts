import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

/**
 * Process facts heavy needs and Node does not expose (no getpgid or getsid in Node).
 *
 * A heavy job leads its own session (heavy spawns it detached, which calls setsid), so the job's
 * pid is also its session id. Everything the job starts stays in that session, even a child that
 * moves to a process group of its own, unless it deliberately calls setsid itself (out of scope).
 * The slot follows the session.
 *
 * - Linux: /proc/<pid>/stat gives each process's session and start time.
 * - macOS: `ps` lists start times, but macOS 26 prints 0 for its `sess` column and has no `sid`
 *   keyword, so the session id comes from getsid(2), syscall 310, called through perl (or
 *   /usr/bin/perl, or python3), each checked to really work before it is believed.
 */

/** True while process group `pgid` has at least one member (EPERM: exists, not ours). */
export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** macOS getsid(2) syscall number (the same on x86_64 and arm64). */
const SYS_GETSID = 310;

/**
 * Each lookup first proves it works: getsid(0) must be positive and equal getsid of its own pid,
 * and launchd's session (pid 1) must be 1. Only then are the pids looked up, so a perl or python
 * that cannot really call getsid is skipped instead of reporting every process as sessionless.
 */
// `$$ + 0`: syscall() does not coerce the magic $$ to a number on macOS perl, so a bare $$ fails.
const PERL = `my $s = syscall(${SYS_GETSID}, 0); my $p = syscall(${SYS_GETSID}, $$ + 0);
exit 3 unless $s > 0 && $s == $p && syscall(${SYS_GETSID}, 1) == 1;
print "ok $s\n";
for (@ARGV) { my $x = syscall(${SYS_GETSID}, $_ + 0); print "$_ $x\n" if $x > 0 }`;
const PYTHON = `import os, sys
s = os.getsid(0)
if s <= 0 or s != os.getsid(os.getpid()) or os.getsid(1) != 1: sys.exit(3)
print("ok", s)
for a in sys.argv[1:]:
    try: print(a, os.getsid(int(a)))
    except OSError: pass`;

/** Tried in order: perl on PATH, the system perl, then python3. */
const DEFAULT_TOOLS: string[][] = [["perl"], ["/usr/bin/perl"], ["python3"]];
let tools: string[][] = DEFAULT_TOOLS;
let problem: string | undefined;

/** Test seam: replace the lookup tools (null restores the defaults). */
export function setSessionTools(next: string[][] | null): void {
  tools = next ?? DEFAULT_TOOLS;
  problem = undefined;
}

/** macOS: this process's session (as its child sees it) and the session of each of `pids`. */
function getsids(pids: number[]): { self: number; sids: Map<number, number> } | undefined {
  const tried: string[] = [];
  for (const tool of tools) {
    const [bin, ...pre] = tool as [string, ...string[]];
    const python = bin.includes("python");
    let out: string;
    try {
      out = execFileSync(
        bin,
        [...pre, python ? "-c" : "-e", python ? PYTHON : PERL, ...pids.map(String)],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
    } catch (error) {
      tried.push(`${bin}: ${(error as Error).message.split("\n")[0]}`);
      continue;
    }
    const lines = out.split("\n");
    const head = /^ok (\d+)$/.exec(lines[0]?.trim() ?? "");
    if (!head) {
      tried.push(`${bin}: no getsid self-check`);
      continue;
    }
    const sids = new Map<number, number>();
    for (const line of lines.slice(1)) {
      const [pid, sid] = line.trim().split(" ").map(Number);
      if (Number.isSafeInteger(pid) && Number.isSafeInteger(sid) && (sid as number) > 0) {
        sids.set(pid as number, sid as number);
      }
    }
    problem = undefined;
    return { self: Number(head[1]), sids };
  }
  problem = `no working getsid (${tried.join("; ")})`;
  return undefined;
}

/**
 * Why session tracking is unavailable on this machine, or undefined when it works. Without it,
 * a slot falls back to its job's process group, and a nested heavy refuses rather than guess.
 */
export function sessionLookupProblem(): string | undefined {
  if (process.platform === "linux") {
    try {
      readFileSync("/proc/self/stat", "utf8");
      return undefined;
    } catch (error) {
      return `cannot read /proc (${(error as Error).message})`;
    }
  }
  if (problem === undefined) getsids([]);
  return problem;
}

/**
 * One Linux /proc/<pid>/stat: state (field 3), session (field 6) and start time (field 22, clock
 * ticks).
 */
function linuxStat(text: string): { state: string; sid: number; startTicks: number } | undefined {
  const close = text.lastIndexOf(")");
  if (close < 0) return undefined;
  const rest = text.slice(close + 2).split(" ");
  if (rest.length < 20) return undefined;
  const state = rest[0] as string;
  const sid = Number(rest[3]);
  const startTicks = Number(rest[19]);
  return Number.isSafeInteger(sid) && Number.isFinite(startTicks)
    ? { state, sid, startTicks }
    : undefined;
}

/** Process states that hold nothing: a zombie (finished, not yet reaped) or a dead process. */
const GONE = /^[ZX]/;

/**
 * The start time (clock ticks) of the process behind one /proc/<pid>/stat line when it counts as
 * a member of session `sid`, or undefined when it does not. A zombie (Z) or dead (X) process is
 * not a member: its work is done, it only waits for its parent to reap it.
 */
export function linuxMemberStart(text: string, sid: number): number | undefined {
  const stat = linuxStat(text);
  if (!stat || stat.sid !== sid || GONE.test(stat.state)) return undefined;
  return stat.startTicks;
}

/**
 * macOS: the pids in `ps -A -o pid=,stat=,lstart=` output that started at or after `floor` (ms),
 * or whose start time does not parse. Zombies (stat Z) are left out, as on Linux. getsid(2) on
 * macOS already fails with ESRCH for a zombie (checked on macOS 26), so the session lookup would
 * drop them anyway; filtering here does not depend on that.
 */
export function psRecent(out: string, floor: number): number[] {
  const recent: number[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!m || GONE.test(m[2] as string)) continue;
    const started = Date.parse(m[3] as string);
    if (!Number.isFinite(started) || started >= floor) recent.push(Number(m[1]));
  }
  return recent;
}

/** This process's own session id, or undefined when it cannot be read. */
export function ownSid(): number | undefined {
  if (process.platform === "linux") {
    try {
      return linuxStat(readFileSync("/proc/self/stat", "utf8"))?.sid;
    } catch {
      return undefined;
    }
  }
  // The lookup tool is our child in our session, so its getsid(0) is ours.
  return getsids([])?.self;
}

/**
 * Live processes in session `sid` that started at or after `since` (to the second, less one second
 * of slack for the moment between starting the job and writing its note). A session id reused
 * after the job ended has newer members and so still counts: the safe direction, and the busy
 * message says the id may have been reused. Undefined when the process table cannot be read.
 */
export function sessionMembers(sid: number, since: Date): number[] | undefined {
  const floor = Math.floor(since.getTime() / 1000) * 1000 - 1000;
  if (process.platform === "linux") return linuxMembers(sid, floor);
  let out: string;
  try {
    out = execFileSync("ps", ["-A", "-o", "pid=,stat=,lstart="], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
    });
  } catch {
    return undefined;
  }
  const recent = psRecent(out, floor);
  const found = getsids(recent);
  if (!found) return undefined;
  return recent.filter((pid) => found.sids.get(pid) === sid);
}

function linuxMembers(sid: number, floor: number): number[] | undefined {
  let bootMs: number;
  let ticks = 100;
  try {
    const btime = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"));
    if (!btime) return undefined;
    bootMs = Number(btime[1]) * 1000;
  } catch {
    return undefined;
  }
  try {
    const hz = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
    if (hz > 0) ticks = hz;
  } catch {
    // 100 Hz is USER_HZ on every mainstream Linux; only the reused-id filter depends on it.
  }
  const members: number[] = [];
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return undefined;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let startTicks: number | undefined;
    try {
      startTicks = linuxMemberStart(readFileSync(`/proc/${name}/stat`, "utf8"), sid);
    } catch {
      continue; // exited while we looked
    }
    if (startTicks === undefined) continue;
    if (bootMs + (startTicks / ticks) * 1000 >= floor) members.push(Number(name));
  }
  return members;
}

/** Quotes a word for a POSIX shell, so printed commands can be pasted as they are. */
export function shellQuote(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}
