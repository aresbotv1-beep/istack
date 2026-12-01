import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runReapCli } from "../../src/reap/cli.js";
import { reap as reapService } from "../../src/reap/reap.js";
import { type ProcessOps, processStartTime, realOps } from "../../src/serve/process.js";
import { machinePaths } from "../../src/serve/registry.js";
import { extendServer } from "../../src/serve/service.js";
import { FIXTURE, freePort, serve, tempDir, tempHome } from "../serve/helpers.js";
import { isRunning, leased, leases, outsider } from "./helpers.js";

// Locking: the final lease check and the signal hold the registry lock (MG2-R9, R13, R14).

const VITE_NODE = fileURLToPath(
  new URL("../../node_modules/vite-node/vite-node.mjs", import.meta.url),
);
const EXTEND = fileURLToPath(new URL("./fixtures/extend-keep.ts", import.meta.url));

const homes: { home: string; cwd: string }[] = [];
const cleanups: (() => void)[] = [];

afterEach(async () => {
  for (const undo of cleanups.splice(0).reverse()) undo();
  for (const { home, cwd } of homes.splice(0)) {
    for (const s of leases(home)) await serve(home, cwd, ["stop", s.name]);
  }
});

function setup() {
  const home = tempHome();
  const cwd = tempDir();
  homes.push({ home, cwd });
  return { home, cwd };
}

const HOUR = 3_600_000;
const later = (ms: number) => () => new Date(Date.now() + ms);
const noScan = () => ({
  ok: true as const,
  tool: "lsof" as const,
  scope: "user" as const,
  hidden: 0,
  listeners: [],
});

const sleeper = new Int32Array(new SharedArrayBuffer(4));
/** Polls `check` without yielding to the event loop (the caller is synchronous), up to `ms`. */
function waitSync(check: () => boolean, ms: number): boolean {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    Atomics.wait(sleeper, 0, 0, 20);
  }
  return check();
}

describe("MG2-R9: the final lease check and the signal hold the registry lock", () => {
  it("an extend --keep racing the signal waits for it: no signal ever goes after the keep lands", async () => {
    const { home, cwd } = setup();
    const port = await freePort();
    await leased(home, cwd, "demo", port, FIXTURE, ["--ttl", "1h"]);
    const mark = join(cwd, "extend");
    const sent: { at: number; keep: boolean | undefined }[] = [];
    let child: ChildProcess | undefined;
    const r = await reapService({
      home,
      now: later(2 * HOUR),
      scan: noScan,
      // Runs after the final check passed, immediately before the signal: a second istack process
      // starts `serve extend --keep` here. Without the lock it lands before the signal.
      beforeSignal: () => {
        if (child) return;
        child = spawn(process.execPath, [VITE_NODE, EXTEND], {
          env: { ...process.env, EXT_HOME: home, EXT_NAME: "demo", EXT_MARK: mark },
          stdio: "ignore",
        });
        const started = child;
        cleanups.push(() => {
          if (started.exitCode === null) started.kill("SIGKILL");
        });
        waitSync(() => existsSync(`${mark}.start`), 30_000);
        waitSync(() => existsSync(`${mark}.done`), 1_500);
      },
      ops: {
        run: realOps.run,
        kill: (target, signal) => {
          sent.push({ at: Date.now(), keep: leases(home)[0]?.keep });
          return realOps.kill(target, signal);
        },
      },
    });
    expect(child).toBeDefined();
    if (child && child.exitCode === null) await once(child, "exit");
    const done = JSON.parse(readFileSync(`${mark}.done`, "utf8"));
    expect(sent.length).toBeGreaterThan(0);
    for (const s of sent) expect(s.keep).toBe(false);
    // The extend returned only after the signal: serialized by the lock.
    expect(done.at).toBeGreaterThanOrEqual((sent[0] as { at: number }).at);
    expect(r.counts.stopped + r.counts.skipped).toBe(1);
  }, 60_000);
});

describe("MG2-R13: a TERM sent before the lease changed is reported as sent", () => {
  it("says TERM was sent and KILL withheld, and exits 1 while the server may still run", async () => {
    const { home, cwd } = setup();
    const port = await freePort();
    const started = await serve(
      home,
      cwd,
      [
        "--name",
        "demo",
        "--json",
        "--ttl",
        "1h",
        "--port",
        String(port),
        "--",
        process.execPath,
        FIXTURE,
      ],
      { FIXTURE_LEADER_IGNORES_TERM: "1" },
    );
    expect(started.code).toBe(0);
    const lease = JSON.parse(started.out);
    cleanups.push(() => {
      try {
        process.kill(-lease.pgid, "SIGKILL");
      } catch {
        // gone
      }
    });
    // The lease is kept right after the TERM went: on the stop's next process read (outside the
    // registry lock), before it would send KILL.
    let termSent = false;
    let extended = false;
    const ops: ProcessOps = {
      run: (cmd, args) => {
        if (termSent && !extended) {
          extended = extendServer({ home, name: "demo", keep: true }).ok;
        }
        return realOps.run(cmd, args);
      },
      kill: (target, signal) => {
        realOps.kill(target, signal);
        if (signal === "SIGTERM") termSent = true;
      },
    };
    const out: string[] = [];
    const err: string[] = [];
    const code = await runReapCli(
      ["--json"],
      {
        cwd,
        out: (l) => out.push(l),
        err: (l) => err.push(l),
        env: { ...process.env, ISTACK_HOME: home },
      },
      { now: later(2 * HOUR), graceMs: 200, scan: noScan, ops },
    );
    const report = JSON.parse(out.join("\n"));
    expect(report.skipped).toEqual([
      expect.objectContaining({ name: "demo", sent: ["SIGTERM"], stillRunning: true }),
    ]);
    expect(extended).toBe(true);
    expect(code).toBe(1);
    expect(isRunning(lease.pid)).toBe(true);

    expect(report.skipped[0].detail).toMatch(/lease/);
  }, 60_000);

  it("the text output names what was sent instead of 'nothing was signalled'", async () => {
    const { formatSkipped } = await import("../../src/reap/cli.js");
    expect(
      formatSkipped({
        name: "demo",
        port: 4000,
        reason: "changed",
        detail: "the lease changed in the registry",
        sent: ["SIGTERM"],
        stillRunning: true,
      }),
    ).toBe(
      "skipped demo (port 4000): sent TERM; KILL withheld: the lease changed in the registry; the server may still be running",
    );
    expect(
      formatSkipped({
        name: "demo",
        port: 4000,
        reason: "changed",
        detail: "the lease changed in the registry",
        sent: [],
        stillRunning: true,
      }),
    ).toBe("skipped demo (port 4000): the lease changed in the registry; nothing was signalled");
  });
});

describe("MG2-R14: the dry run applies the leader-group check too", () => {
  it("predicts 'would not stop (group mismatch)' exactly as the real pass refuses", async () => {
    const { home, cwd } = setup();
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
            pgid: 99_999_990,
            startTime: processStartTime(pid),
            startedAt: new Date(0).toISOString(),
            expiresAt: new Date(0).toISOString(),
            keep: false,
            log: join(cwd, "x.log"),
          },
        ],
      }),
    );
    const sent: unknown[] = [];
    const ops: ProcessOps = {
      run: realOps.run,
      kill: (...args) => {
        sent.push(args);
        throw new Error("no signal expected");
      },
    };
    const dry = await reapService({ home, scan: noScan, ops, dryRun: true });
    const real = await reapService({ home, scan: noScan, ops });
    for (const r of [dry, real]) {
      expect(r.counts.stopped).toBe(0);
      expect(r.errors).toEqual([
        expect.objectContaining({ name: "demo", reason: expect.stringMatching(/group mismatch/) }),
      ]);
    }
    expect(dry.errors[0]?.reason).toMatch(/would not stop \(group mismatch/);
    expect(sent).toEqual([]);
    expect(leases(home)).toHaveLength(1);
    expect(isRunning(pid)).toBe(true);
  }, 30_000);
});
