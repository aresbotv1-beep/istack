import { readlinkSync } from "node:fs";
import type { Exec } from "../env/git.js";
import { NO_TOOL } from "../serve/listener.js";
import type { ProcessOps } from "../serve/process.js";

/**
 * Every listening TCP socket on the machine, grouped by pid and port, with what a person needs to
 * recognise it: command name, working directory, age and process group. Read-only: nothing here
 * signals. Without root, lsof and ss only see this user's processes; the scan says so (`scope`)
 * and counts sockets it saw without their process (`hidden`, ss only; lsof omits them silently).
 */

export interface Listener {
  pid: number;
  /** null when ps could not read it (the process may have exited during the scan). */
  pgid: number | null;
  port: number;
  /** Every local address this pid listens on for `port` ("*:3000", "[::1]:3000"). */
  addresses: string[];
  command: string;
  /** "unknown" when it could not be read. */
  cwd: string;
  /** Seconds since the process started; null when unknown. */
  ageSeconds: number | null;
}

export type ListenerScan =
  | {
      ok: true;
      tool: "lsof" | "ss";
      /** "all" when run as root; otherwise only this user's processes are visible. */
      scope: "all" | "user";
      /** Listening sockets seen without their owning process. */
      hidden: number;
      listeners: Listener[];
    }
  | { ok: false; reason: string };

export interface ScanContext {
  exec: Exec;
  ops: ProcessOps;
  /** The effective uid; root sees every user's processes. */
  uid?: number;
}

interface Raw {
  pid: number;
  command: string;
  address: string;
}

/** ps etime ("[[dd-]hh:]mm:ss") in seconds, or null when it does not parse. */
export function parseEtime(text: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text.trim());
  if (!m) return null;
  const [, d, h, min, s] = m;
  return Number(d ?? 0) * 86_400 + Number(h ?? 0) * 3_600 + Number(min) * 60 + Number(s);
}

function portOf(address: string): number | null {
  const port = Number(address.slice(address.lastIndexOf(":") + 1));
  return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : null;
}

/** lsof output in -F form (p, c, n fields). Null when lsof can't run. */
function fromLsof(ctx: ScanContext): Raw[] | null | string {
  const r = ctx.exec("lsof", ["+c", "0", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"], { cwd: "/" });
  if (r.error) return null;
  // lsof exits 1 both for "nothing found" and for partial trouble; trust what it printed.
  if (r.stdout.trim() === "") return r.code === 1 || r.code === 0 ? [] : `lsof exited ${r.code}`;
  const raws: Raw[] = [];
  let pid = 0;
  let command = "";
  for (const line of r.stdout.split("\n")) {
    const field = line.slice(1);
    if (line.startsWith("p")) {
      pid = Number(field);
      command = "";
    } else if (line.startsWith("c")) command = field;
    else if (line.startsWith("n") && pid > 0) raws.push({ pid, command, address: field });
  }
  return raws;
}

/** ss output; sockets without a visible process are counted in `hidden`. Null when ss can't run. */
function fromSs(ctx: ScanContext): { raws: Raw[]; hidden: number } | null | string {
  const r = ctx.exec("ss", ["-Hltnp"], { cwd: "/" });
  if (r.error) return null;
  if (r.code !== 0) return `ss exited ${r.code}`;
  const raws: Raw[] = [];
  let hidden = 0;
  for (const line of r.stdout.split("\n").filter((l) => l.trim() !== "")) {
    const address = line.trim().split(/\s+/)[3] ?? "";
    const owners = [...line.matchAll(/\("([^"]*)",pid=(\d+)/g)];
    if (owners.length === 0) hidden++;
    for (const [, command, pid] of owners) {
      raws.push({ pid: Number(pid), command: command ?? "", address });
    }
  }
  return { raws, hidden };
}

/** pid -> [pgid, age seconds] from one ps call. Missing pids are simply absent. */
function processFacts(pids: number[], ops: ProcessOps): Map<number, [number, number | null]> {
  const facts = new Map<number, [number, number | null]>();
  if (pids.length === 0) return facts;
  const r = ops.run("ps", ["-o", "pid=,pgid=,etime=", "-p", pids.join(",")]);
  if (r.error) return facts;
  for (const line of r.stdout.split("\n")) {
    const [pid, pgid, etime] = line.trim().split(/\s+/);
    if (!pid || !pgid) continue;
    facts.set(Number(pid), [Number(pgid), etime ? parseEtime(etime) : null]);
  }
  return facts;
}

/** pid -> cwd, from one lsof call; /proc on Linux for any lsof did not answer. */
function workingDirs(pids: number[], exec: Exec): Map<number, string> {
  const dirs = new Map<number, string>();
  if (pids.length === 0) return dirs;
  const r = exec("lsof", ["-a", "-p", pids.join(","), "-d", "cwd", "-Fn"], { cwd: "/" });
  if (!r.error) {
    let pid = 0;
    for (const line of r.stdout.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("n") && pid > 0) dirs.set(pid, line.slice(1));
    }
  }
  for (const pid of pids) {
    if (dirs.has(pid)) continue;
    try {
      dirs.set(pid, readlinkSync(`/proc/${pid}/cwd`));
    } catch {
      // not Linux, or not ours to read
    }
  }
  return dirs;
}

export function scanListeners(ctx: ScanContext): ListenerScan {
  const uid = ctx.uid ?? process.getuid?.() ?? -1;
  const scope = uid === 0 ? ("all" as const) : ("user" as const);
  let tool: "lsof" | "ss" = "lsof";
  let raws: Raw[];
  let hidden = 0;
  const lsof = fromLsof(ctx);
  if (typeof lsof === "string") return { ok: false, reason: lsof };
  if (lsof !== null) raws = lsof;
  else {
    const ss = fromSs(ctx);
    if (ss === null) return { ok: false, reason: NO_TOOL };
    if (typeof ss === "string") return { ok: false, reason: ss };
    tool = "ss";
    raws = ss.raws;
    hidden = ss.hidden;
  }

  const byKey = new Map<
    string,
    { pid: number; port: number; command: string; addresses: string[] }
  >();
  for (const raw of raws) {
    const port = portOf(raw.address);
    if (port === null) continue;
    const key = `${raw.pid}:${port}`;
    const entry = byKey.get(key) ?? { pid: raw.pid, port, command: raw.command, addresses: [] };
    if (!entry.addresses.includes(raw.address)) entry.addresses.push(raw.address);
    byKey.set(key, entry);
  }
  const pids = [...new Set([...byKey.values()].map((e) => e.pid))];
  const facts = processFacts(pids, ctx.ops);
  const dirs = workingDirs(pids, ctx.exec);
  const listeners = [...byKey.values()].map((e) => ({
    pid: e.pid,
    pgid: facts.get(e.pid)?.[0] ?? null,
    port: e.port,
    addresses: e.addresses,
    command: e.command,
    cwd: dirs.get(e.pid) ?? "unknown",
    ageSeconds: facts.get(e.pid)?.[1] ?? null,
  }));
  return { ok: true, tool, scope, hidden, listeners };
}
