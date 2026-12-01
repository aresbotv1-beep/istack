import fs, { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runReapCli } from "../../src/reap/cli.js";
import { processStartTime, realOps } from "../../src/serve/process.js";
import { machinePaths } from "../../src/serve/registry.js";
import { freePort, tempDir, tempHome } from "../serve/helpers.js";
import { isRunning, leases, outsider } from "./helpers.js";

// Errors at signal time: a lock or IO failure is an error, not a lease change (MG2-R18).

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const undo of cleanups.splice(0).reverse()) undo();
});

const noScan = () => ({
  ok: true as const,
  tool: "lsof" as const,
  scope: "user" as const,
  hidden: 0,
  listeners: [],
});

describe("MG2-R18: a lock or IO failure at signal time is an error, not a lease change", () => {
  it("reports a structured error and exits 1 when the registry lock can't be opened", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const port = await freePort();
    const holders: number[] = [];
    const pid = await outsider([port], holders);
    cleanups.push(() => {
      for (const p of holders) if (isRunning(p)) process.kill(p, "SIGKILL");
    });
    const { dir, registry } = machinePaths(home);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      registry,
      JSON.stringify({
        version: 1,
        servers: [
          {
            name: "demo",
            owner: "t",
            cwd,
            command: ["x"],
            port,
            pid,
            pgid: pid,
            startTime: processStartTime(pid),
            startedAt: new Date(0).toISOString(),
            expiresAt: new Date(0).toISOString(),
            keep: false,
            log: join(cwd, "x.log"),
          },
        ],
      }),
    );
    // The stop's own registry check opens the lock first; the reaper's signal-time lock is next.
    const open = fs.openSync;
    let opens = 0;
    fs.openSync = ((name: fs.PathLike, ...rest: unknown[]) => {
      if (String(name) === `${registry}.lock` && ++opens === 2) {
        throw Object.assign(new Error("injected EIO opening registry lock"), { code: "EIO" });
      }
      return (open as (...a: unknown[]) => number)(name, ...rest);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    cleanups.push(() => {
      fs.openSync = open;
      syncBuiltinESMExports();
    });
    const sent: unknown[] = [];
    const out: string[] = [];
    const code = await runReapCli(
      ["--json"],
      { cwd, out: (l) => out.push(l), err: () => {}, env: { ...process.env, ISTACK_HOME: home } },
      {
        scan: noScan,
        ops: {
          run: realOps.run,
          kill: (...args) => {
            sent.push(args);
          },
        },
      },
    );
    const report = JSON.parse(out.join("\n"));
    expect(opens).toBeGreaterThanOrEqual(2);
    expect(code).toBe(1);
    expect(report.skipped).toEqual([]);
    expect(report.errors).toEqual([
      expect.objectContaining({ name: "demo", reason: expect.stringContaining("injected EIO") }),
    ]);
    expect(report.errors[0].reason).toContain("nothing was signalled");
    expect(sent).toEqual([]);
    expect(leases(home)).toHaveLength(1);
    expect(isRunning(pid)).toBe(true);
  }, 30_000);
});
