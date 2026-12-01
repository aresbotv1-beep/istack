import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The compiled CLI. These tests run real processes, so they need `npm run build` first. */
export const CLI = fileURLToPath(new URL("../../dist/bin/istack.js", import.meta.url));

export function requireBuild(): void {
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing: run npm run build before npm test`);
}

/** Thresholds no real machine trips, so queue tests never wait on this computer's memory. */
export const PERMISSIVE = "swapUsedMaxGb: 1024\nswapOutMaxMBps: 10000\ndiskFreeMinGb: 0\n";

/** A fresh ISTACK_HOME in a temp dir, with an optional machine.yaml. */
export function scratchHome(machineYaml: string | null = PERMISSIVE): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "istack-machine-")));
  if (machineYaml !== null) writeFileSync(join(home, "machine.yaml"), machineYaml);
  return home;
}

export interface Run {
  child: ChildProcess;
  done: Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string; err: string }>;
}

/** Starts `istack <args>` as its own process with ISTACK_HOME set. */
export function istack(home: string, args: string[]): Run {
  // Never inherit a heavy marker from whatever runs the tests: each test is its own world.
  const env: Record<string, string | undefined> = { ...process.env, ISTACK_HOME: home };
  delete env.ISTACK_HEAVY_SLOT;
  delete env.ISTACK_HEAVY_SLOT_FD;
  const child = spawn(process.execPath, [CLI, ...args], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout?.on("data", (d) => {
    out += d;
  });
  child.stderr?.on("data", (d) => {
    err += d;
  });
  const done = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    out: string;
    err: string;
  }>((ok) =>
    // `close` waits for every holder of the output pipes, and a job left running on purpose
    // keeps them open; so settle on `exit`, then give buffered output a moment to arrive.
    child.on("exit", (code, signal) => {
      const settle = () => ok({ code, signal, out, err });
      const timer = setTimeout(settle, 300);
      child.on("close", () => {
        clearTimeout(timer);
        settle();
      });
    }),
  );
  return { child, done };
}

export const pause = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/** Polls until `test` is true or the time runs out; returns whether it became true. */
export async function until(test: () => boolean, ms: number, every = 25): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (test()) return true;
    await pause(every);
  }
  return test();
}
