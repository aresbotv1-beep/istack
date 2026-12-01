import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { reap as reapService } from "../../src/reap/reap.js";
import { type ProcessOps, processStartTime, realOps } from "../../src/serve/process.js";
import { machinePaths } from "../../src/serve/registry.js";
import { extendServer } from "../../src/serve/service.js";
import { FIXTURE, freePort, serve, tempDir, tempHome } from "../serve/helpers.js";
import { isRunning, leased, leases, outsider, reap } from "./helpers.js";

// Review round 1 (Codex on ef35fce): MG2-R1, R3, R4, R7, R8.

const homes: { home: string; cwd: string }[] = [];
const outsiders: number[] = [];

afterEach(async () => {
  for (const { home, cwd } of homes.splice(0)) {
    let listed: { name: string }[] = [];
    try {
      listed = leases(home);
    } catch {
      // a test left the registry corrupt on purpose
    }
    for (const s of listed) await serve(home, cwd, ["stop", s.name]);
  }
  for (const pid of outsiders.splice(0)) {
    if (isRunning(pid)) process.kill(pid, "SIGKILL");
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

/** Writes a registry holding exactly `lease` (fields a test chooses), bypassing `serve`. */
function register(home: string, lease: Record<string, unknown>) {
  const { dir, registry } = machinePaths(home);
  mkdirSync(dir, { recursive: true });
  const full = {
    name: "demo",
    owner: "test",
    cwd: home,
    command: ["x"],
    startedAt: new Date(0).toISOString(),
    keep: false,
    log: join(home, "demo.log"),
    ...lease,
  };
  writeFileSync(registry, JSON.stringify({ version: 1, servers: [full] }));
}

/** Records every signal and sends none. */
function recordingOps(sent: [number, string][]): ProcessOps {
  return {
    run: realOps.run,
    kill: (target, signal) => {
      sent.push([target, signal]);
      throw Object.assign(new Error("test intercepted the signal"), { code: "EPERM" });
    },
  };
}

// Pids above macOS and Linux pid_max: no real ps or kill can reach them.
const NOBODY = 99_999_990;

describe("MG2-R1: every signal is bound to the same still-expired lease", () => {
  it("(a) `serve extend --keep` landing during the stop's first process read: no signal, lease kept, skipped: changed", async () => {
    const { home, cwd } = setup();
    const port = await freePort();
    const lease = await leased(home, cwd, "demo", port, FIXTURE, ["--ttl", "1h"]);
    let extended: { ok: boolean } | undefined;
    const sent: [number, string][] = [];
    const r = await reapService({
      home,
      now: later(2 * HOUR),
      scan: noScan,
      graceMs: 200,
      ops: {
        run: (cmd, args) => {
          extended ??= extendServer({ home, name: "demo", keep: true });
          return realOps.run(cmd, args);
        },
        kill: (target, signal) => {
          sent.push([target, signal]);
          return realOps.kill(target, signal);
        },
      },
    });
    expect(extended?.ok).toBe(true);
    expect(sent).toEqual([]);
    expect(isRunning(lease.pid)).toBe(true);
    expect(leases(home)).toEqual([expect.objectContaining({ name: "demo", keep: true })]);
    expect(r.counts.stopped).toBe(0);
    expect(r.skipped).toEqual([expect.objectContaining({ name: "demo", reason: "changed" })]);
    expect(r.counts.skipped).toBe(1);
  }, 30_000);

  it("(b) a start token changed between the reaper's check and the stop's read: no signal reaches the replacement", async () => {
    const { home } = setup();
    const port = await freePort();
    const pid = await outsider([port], outsiders);
    const original = {
      pid,
      pgid: pid,
      port,
      startTime: "old-token",
      expiresAt: new Date(Date.now() - HOUR).toISOString(),
    };
    register(home, original);
    const token = processStartTime(pid);
    let calls = 0;
    let swapped = false;
    const sent: [number, string][] = [];
    const r = await reapService({
      home,
      scan: noScan,
      // Call 3 is the first after the lease was listed and settled on, before stopServer reads it.
      now: () => {
        if (++calls === 3) {
          register(home, { ...original, startTime: token });
          swapped = true;
        }
        return new Date();
      },
      ops: recordingOps(sent),
    });
    expect(swapped).toBe(true);
    expect(sent).toEqual([]);
    expect(isRunning(pid)).toBe(true);
    expect(r.skipped).toEqual([expect.objectContaining({ name: "demo", reason: "changed" })]);
  }, 30_000);
});

describe("MG2-R3: a listener counts as leased only under a lease whose leader is verified", () => {
  it("a lease with a stale start token does not hide the process now listening in that group", async () => {
    const { home, cwd } = setup();
    const port = await freePort();
    const pid = await outsider([port], outsiders);
    register(home, {
      pid,
      pgid: pid,
      port,
      startTime: "different-start-token",
      expiresAt: new Date(Date.now() + HOUR).toISOString(),
    });
    const report = JSON.parse((await reap(home, cwd, ["--json"])).out);
    expect(report.unleased.map((u: { pid: number }) => u.pid)).toContain(pid);
    expect(isRunning(pid)).toBe(true);
  }, 30_000);
});

describe("MG2-R4: the scheduled --quiet run names each unleased listener once", () => {
  it("reports a new unleased listener on the first quiet run and not on the next", async () => {
    const { home, cwd } = setup();
    const port = await freePort();
    const pid = await outsider([port], outsiders);
    const first = await reap(home, cwd, ["--quiet"]);
    expect(first.out).toContain(`unleased (new): pid ${pid} port ${port}`);
    const second = await reap(home, cwd, ["--quiet"]);
    expect(second.out).not.toContain(`pid ${pid}`);
    const json = JSON.parse((await reap(home, cwd, ["--json"])).out);
    expect(json.unleased.find((u: { pid: number }) => u.pid === pid)).toMatchObject({ new: false });
    expect(existsSync(join(machinePaths(home).dir, "reap-state.json"))).toBe(true);
  }, 30_000);

  it("--dry-run does not mark listeners as seen", async () => {
    const { home, cwd } = setup();
    const port = await freePort();
    const pid = await outsider([port], outsiders);
    await reap(home, cwd, ["--dry-run", "--quiet"]);
    expect(existsSync(join(machinePaths(home).dir, "reap-state.json"))).toBe(false);
    expect((await reap(home, cwd, ["--quiet"])).out).toContain(`pid ${pid}`);
  }, 30_000);
});

describe("MG2-R7: a registry that goes bad mid-pass is reported, not thrown", () => {
  it("returns a structured error", async () => {
    const { home } = setup();
    register(home, {
      pid: NOBODY,
      pgid: NOBODY,
      port: 1,
      startTime: "old",
      expiresAt: new Date(0).toISOString(),
    });
    let calls = 0;
    const r = await reapService({
      home,
      scan: noScan,
      now: () => {
        if (++calls === 3) writeFileSync(machinePaths(home).registry, "{bad");
        return new Date();
      },
    });
    expect(r.errors).toEqual([
      expect.objectContaining({
        name: "demo",
        reason: expect.stringContaining("not a valid server registry"),
      }),
    ]);
    expect(r.counts.errors).toBe(1);
  }, 30_000);
});

describe("MG2-R8: unknown process state is never a predicted stop", () => {
  const RUNNER = fileURLToPath(new URL("../serve/fixtures/cli-runner.ts", import.meta.url));
  const VITE_NODE = fileURLToPath(
    new URL("../../node_modules/vite-node/vite-node.mjs", import.meta.url),
  );
  async function cliWithoutPs(home: string, args: string[]) {
    // PATH without /bin: ps can't run, so every lease's state is unknown.
    const child = spawn(process.execPath, [VITE_NODE, RUNNER], {
      cwd: home,
      env: {
        ...process.env,
        PATH: "/usr/sbin",
        ISTACK_HOME: home,
        ISTACK_TEST_ARGV: JSON.stringify(args),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout?.on("data", (c) => {
      out += c;
    });
    const [code] = await once(child, "close");
    return { code, report: JSON.parse(out) };
  }

  it("dry run and real run agree: would not stop, reported as unknown, exit 1", async () => {
    const { home } = setup();
    register(home, {
      pid: NOBODY,
      pgid: NOBODY,
      port: 1,
      startTime: "old",
      expiresAt: new Date(0).toISOString(),
    });
    const dry = await cliWithoutPs(home, ["reap", "--json", "--dry-run"]);
    const real = await cliWithoutPs(home, ["reap", "--json"]);
    for (const { code, report } of [dry, real]) {
      expect(code).toBe(1);
      expect(report.counts.stopped).toBe(0);
      expect(report.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "demo",
            reason: expect.stringMatching(
              /process state is unknown \(cannot run ps.*\); (would not stop|not stopped)$/,
            ),
          }),
        ]),
      );
    }
    expect(leases(home)).toHaveLength(1);
  }, 60_000);
});
