import { readlinkSync } from "node:fs";
import { connect } from "node:net";
import type { Exec } from "../env/git.js";
import { type ProcessOps, ProcessReadError, processGroupOf } from "./process.js";

/**
 * Who listens on a TCP port, on every address it is bound to. The source of truth is the
 * listening-socket table (lsof, or ss on Linux), never a pair of loopback connects: a server can
 * listen on any interface, and two processes can hold one port on different addresses.
 * A failed read is unknown (ProcessReadError), never "nobody".
 */

export interface ListenerContext {
  ops: ProcessOps;
  exec: Exec;
  cwd: string;
}

/** One LISTEN socket: who holds it and the local address it is bound to ("*:3000", "[::1]:3000"). */
export interface ListenSocket {
  pid: number;
  address: string;
}

export const NO_TOOL = "neither lsof nor ss can run here";

/**
 * Every LISTEN socket on `port`, on any address. null when neither lsof nor ss can run. [] when
 * the tool ran and saw none (lsof exits 1 with no output for that). Throws ProcessReadError on
 * any other failure. lsof only sees this user's processes unless run as root.
 */
export function listenSockets(port: number, ctx: ListenerContext): ListenSocket[] | null {
  const lsof = ctx.exec("lsof", ["-nP", "-a", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpn"], {
    cwd: ctx.cwd,
  });
  if (!lsof.error) {
    if (lsof.code === 1 && lsof.stdout.trim() === "") return [];
    if (lsof.code !== 0) throw new ProcessReadError(`lsof exited ${lsof.code} for port ${port}`);
    const sockets: ListenSocket[] = [];
    let pid = 0;
    for (const line of lsof.stdout.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("n") && pid > 0) sockets.push({ pid, address: line.slice(1) });
    }
    if (sockets.length === 0) throw new ProcessReadError(`lsof listed no sockets for port ${port}`);
    return sockets;
  }
  const ss = ctx.exec("ss", ["-Hltnp", `sport = :${port}`], { cwd: ctx.cwd });
  if (ss.error) return null;
  if (ss.code !== 0) throw new ProcessReadError(`ss exited ${ss.code} for port ${port}`);
  const sockets: ListenSocket[] = [];
  for (const line of ss.stdout.split("\n").filter((l) => l.trim() !== "")) {
    const address = line.trim().split(/\s+/)[3] ?? "";
    const pids = [...line.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]));
    if (pids.length === 0) {
      throw new ProcessReadError(`ss shows a listener on port ${port} without its process`);
    }
    for (const pid of pids) sockets.push({ pid, address });
  }
  return sockets;
}

/**
 * The hosts to connect to for a listen address. A wildcard ("*", which lsof prints for both an
 * IPv4 and an IPv6 wildcard, "0.0.0.0" or "::") is probed on both loopbacks, so an IPv6-only
 * server is found on ::1. Any other address is probed as is.
 */
function connectHosts(address: string): string[] {
  const host = address
    .slice(0, address.lastIndexOf(":"))
    .replace(/^\[|\]$/g, "")
    .replace(/%.*$/, "");
  if (host === "*" || host === "0.0.0.0" || host === "::" || host === "") {
    return ["127.0.0.1", "::1"];
  }
  return [host];
}

/** True when at least one of the verified sockets accepts a TCP connection. */
export async function endpointAnswers(port: number, sockets: ListenSocket[]): Promise<boolean> {
  for (const host of new Set(sockets.flatMap((s) => connectHosts(s.address)))) {
    const answered = await new Promise<boolean>((resolve) => {
      const socket = connect({ host, port });
      const done = (ok: boolean) => {
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(1_000, () => done(false));
      socket.once("connect", () => done(true));
      socket.once("error", () => done(false));
    });
    if (answered) return true;
  }
  return false;
}

/** The working directory of `pid`, for messages only. */
export function cwdOf(pid: number, ctx: ListenerContext): string {
  const r = ctx.exec("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { cwd: ctx.cwd });
  const fromLsof = r.error
    ? undefined
    : r.stdout
        .split("\n")
        .find((line) => line.startsWith("n"))
        ?.slice(1);
  if (fromLsof) return fromLsof;
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return "unknown";
  }
}

/**
 * Null when every LISTEN socket on `port` belongs to process group `pgid`. Otherwise the reason a
 * lease must not be recorded: the first listener outside the group, or that no tool can tell.
 * `sockets` may be passed when already read.
 */
export function outsideListener(
  port: number,
  pgid: number,
  ctx: ListenerContext,
  sockets: ListenSocket[] | null = listenSockets(port, ctx),
): string | null {
  if (sockets === null) {
    return `cannot confirm that port ${port} is answered by the started server: ${NO_TOOL}; not recording a lease`;
  }
  if (sockets.length === 0) return `port ${port} is no longer listened on by the started server`;
  for (const { pid } of sockets) {
    if (processGroupOf(pid, ctx.ops) !== pgid) {
      return `port ${port} is answered by pid ${pid} (cwd ${cwdOf(pid, ctx)}), which is outside the started group; not stopped`;
    }
  }
  return null;
}

/**
 * After a stop: [] when no LISTEN socket remains on `port` (closed), otherwise one sentence per
 * listener naming it and how to stop it by hand. Throws ProcessReadError when it can't be read.
 */
export function portLeftovers(port: number, ctx: ListenerContext): string[] {
  const sockets = listenSockets(port, ctx);
  if (sockets === null) return [`could not confirm that port ${port} is closed: ${NO_TOOL}`];
  return [...new Set(sockets.map((s) => s.pid))].map(
    (pid) =>
      `port ${port} is still answered by pid ${pid} (cwd ${cwdOf(pid, ctx)}); not stopped. Stop it by hand: kill -TERM ${pid}`,
  );
}
