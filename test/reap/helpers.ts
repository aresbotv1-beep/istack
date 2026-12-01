import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ReapDeps, runReapCli } from "../../src/reap/cli.js";
import { machinePaths, readRegistry } from "../../src/serve/registry.js";
import { running, serve, waitFor } from "../serve/helpers.js";

/** Runs `istack reap ...` in-process with ISTACK_HOME pointed at `home`. */
export async function reap(home: string, cwd: string, args: string[], deps: ReapDeps = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io = {
    cwd,
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    env: { ...process.env, ISTACK_HOME: home },
  };
  const code = await runReapCli(args, io, deps);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

export const leases = (home: string) => readRegistry(machinePaths(home).registry).servers;

export const reapLog = (home: string) => {
  const path = join(machinePaths(home).logs, "reap.log");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
};

/**
 * A process the test starts in its OWN session and group (so it is outside any lease), listening
 * on every port given. Its pid is returned once all ports listen.
 */
export async function outsider(ports: number[], track: number[]): Promise<number> {
  const code = `
    const http = require("node:http");
    const ports = ${JSON.stringify(ports)};
    let left = ports.length;
    for (const p of ports) {
      http.createServer((_q, r) => r.end("outsider\\n")).listen(p, "127.0.0.1", () => {
        if (--left === 0) console.log("ready");
      });
    }
    setTimeout(() => process.exit(0), 60000);
  `;
  const child = spawn(process.execPath, ["-e", code], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const pid = child.pid as number;
  track.push(pid);
  await new Promise<void>((resolve, reject) => {
    child.stdout?.on("data", (d: Buffer) => {
      if (d.toString().includes("ready")) resolve();
    });
    child.once("exit", (c) => reject(new Error(`outsider exited ${c}`)));
  });
  child.unref();
  child.stdout?.destroy();
  return pid;
}

/** Starts a fixture server through `istack serve` and returns its lease. */
export async function leased(
  home: string,
  cwd: string,
  name: string,
  port: number,
  fixture: string,
  extra: string[],
) {
  const r = await serve(home, cwd, [
    "--name",
    name,
    "--json",
    "--port",
    String(port),
    ...extra,
    "--",
    process.execPath,
    fixture,
  ]);
  if (r.code !== 0) throw new Error(`serve ${name} failed: ${r.err}`);
  return JSON.parse(r.out) as { name: string; pid: number; pgid: number; port: number };
}

/** Kills a lease's group the test itself started, and waits until it is empty. */
export async function killGroup(pgid: number, members: () => number[]): Promise<void> {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // already gone
  }
  await waitFor(() => members().length === 0, 5_000);
}

export const isRunning = running;
