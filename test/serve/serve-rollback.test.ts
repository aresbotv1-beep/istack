import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { type ProcessOps, realOps } from "../../src/serve/process.js";
import { machinePaths, readRegistry } from "../../src/serve/registry.js";
import { startServer } from "../../src/serve/service.js";
import { FIXTURE, freePort, refuses, running, serve, tempDir, tempHome } from "./helpers.js";

// Review findings MG1-R1, R2 and R4: no failure may leave a server running without a lease, and
// the default name must be usable from any folder name.
const cleanups: (() => Promise<void> | void)[] = [];
const grandchildren: number[] = [];

afterEach(async () => {
  for (const undo of cleanups.splice(0)) await undo();
  for (const pid of grandchildren.splice(0)) if (running(pid)) process.kill(pid, "SIGKILL");
});

function stopAllIn(home: string, cwd: string) {
  cleanups.push(async () => {
    const listed = await serve(home, cwd, ["list", "--json"]);
    const servers = listed.code === 0 ? JSON.parse(listed.out).servers : [];
    for (const s of servers) await serve(home, cwd, ["stop", s.name]);
  });
}

describe("istack serve rollback", () => {
  it("R1: stops what it started when the lease cannot be written", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const pidfile = join(cwd, "grandchild.pid");
    const { dir, logs, registry } = machinePaths(home);
    mkdirSync(logs, { recursive: true });
    chmodSync(dir, 0o555);
    cleanups.push(() => chmodSync(dir, 0o755));
    const port = await freePort();
    const r = await serve(
      home,
      cwd,
      ["--name", "demo", "--port", String(port), "--", process.execPath, FIXTURE],
      { FIXTURE_CHILD_PIDFILE: pidfile },
    );
    const grandchild = existsSync(pidfile) ? Number(readFileSync(pidfile, "utf8")) : 0;
    if (grandchild) grandchildren.push(grandchild);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/could not record the lease/);
    expect(grandchild).toBeGreaterThan(0);
    expect(running(grandchild)).toBe(false);
    expect(await refuses(port)).toBe(true);
    chmodSync(dir, 0o755);
    expect(existsSync(registry)).toBe(false);
  }, 30_000);

  it("R2: refuses an absurd --ttl before starting anything", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const port = await freePort();
    for (const ttl of ["999999999d", "31d"]) {
      const r = await serve(home, cwd, [
        "--ttl",
        ttl,
        "--port",
        String(port),
        "--",
        process.execPath,
        FIXTURE,
      ]);
      expect(r.code).toBe(2);
      expect(r.err).toMatch(/at most 30d; use --keep/);
    }
    expect((await serve(home, cwd, ["extend", "x", "--ttl", "999999999d"])).code).toBe(2);
    // The service itself refuses too, so no caller can start a server it cannot lease.
    const direct = await startServer({
      home,
      cwd,
      command: [process.execPath, FIXTURE],
      port,
      owner: "t",
      ttlMs: 1e20,
    });
    expect(direct).toMatchObject({ ok: false });
    expect(await refuses(port)).toBe(true);
    expect(existsSync(machinePaths(home).dir)).toBe(false);
  }, 30_000);

  it("R4: makes a valid default name from a folder name with spaces", async () => {
    const home = tempHome();
    const cwd = join(tempDir(), "Demo Project");
    mkdirSync(cwd);
    stopAllIn(home, cwd);
    const port = await freePort();
    const r = await serve(home, cwd, ["--port", String(port), "--", process.execPath, FIXTURE]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(readRegistry(machinePaths(home).registry).servers.map((s) => s.name)).toEqual([
      `Demo-Project-${port}`,
    ]);
    expect(readdirSync(machinePaths(home).logs)).toEqual([`Demo-Project-${port}.log`]);
  }, 30_000);
});

// ---------------------------------------------------------------- round 2 (R9 to R12)

const LAUNCHER = fileURLToPath(new URL("./fixtures/launcher.mjs", import.meta.url));

type RunResult = { status: number | null; stdout: string; error?: Error };

/** Real process access with one fault injected. */
function faulty(fault: {
  run?: (cmd: string, args: string[]) => RunResult | undefined;
  kill?: (target: number, sig: NodeJS.Signals) => boolean;
}): ProcessOps {
  return {
    run: (cmd, args) => fault.run?.(cmd, args) ?? realOps.run(cmd, args),
    kill: (target, sig) => {
      if (!fault.kill?.(target, sig)) realOps.kill(target, sig);
    },
  };
}

const eperm = () => Object.assign(new Error("kill EPERM (injected)"), { code: "EPERM" });
const isTable = (cmd: string, args: string[]) => cmd === "ps" && args.includes("-A");

/** A start whose lease write fails (read-only registry dir), so the rollback runs. */
async function failingStart(ops: ProcessOps) {
  const home = tempHome();
  const cwd = tempDir();
  const pidfile = join(cwd, "grandchild.pid");
  const { dir, logs } = machinePaths(home);
  mkdirSync(logs, { recursive: true });
  chmodSync(dir, 0o555);
  cleanups.push(() => chmodSync(dir, 0o755));
  const port = await freePort();
  const result = await startServer({
    home,
    cwd,
    command: [process.execPath, FIXTURE],
    port,
    owner: "t",
    env: { ...process.env, FIXTURE_CHILD_PIDFILE: pidfile },
    ops,
    graceMs: 300,
  });
  if (existsSync(pidfile)) grandchildren.push(Number(readFileSync(pidfile, "utf8")));
  return { result, port, home };
}

/** The test's own fixture group, named in the manual-stop command, is stopped by the test. */
function stopNamedGroup(reason: string) {
  const pgid = Number(/kill -TERM -(\d+)/.exec(reason)?.[1]);
  if (pgid > 0) cleanups.push(() => quietKill(-pgid));
  return pgid;
}

function quietKill(target: number) {
  try {
    process.kill(target, "SIGKILL");
  } catch {
    // already gone
  }
}

describe("istack serve rollback, round 2", () => {
  for (const [label, ops] of [
    [
      "the process table cannot be read (ps fails to run)",
      faulty({
        run: (c, a) =>
          isTable(c, a)
            ? { status: null, stdout: "", error: new Error("spawn ps ENOENT (injected)") }
            : undefined,
      }),
    ],
    [
      "ps exits non-zero",
      faulty({ run: (c, a) => (isTable(c, a) ? { status: 1, stdout: "" } : undefined) }),
    ],
    [
      "a signal is refused (EPERM)",
      faulty({
        kill: (target) => {
          if (target < 0) throw eperm();
          return false;
        },
      }),
    ],
  ] as const) {
    it(`R9: keeps the original error and says the stop is unconfirmed when ${label}`, async () => {
      const { result, port } = await failingStart(ops);
      expect(result.ok).toBe(false);
      const reason = result.ok ? "" : result.reason;
      const pgid = stopNamedGroup(reason);
      expect(reason).toMatch(/^could not record the lease/);
      expect(reason).toMatch(/could not confirm that the server stopped/);
      expect(reason).toContain(`pid ${pgid}, process group ${pgid}`);
      expect(reason).toContain(`kill -TERM -${pgid}`);
      expect(reason).not.toMatch(/\n\s+at /);
      expect(pgid).toBeGreaterThan(0);
      // Honest: the stop was not claimed, and indeed the server still answers.
      expect(await refuses(port)).toBe(false);
    }, 30_000);
  }

  it("R10: one failed start-time lookup right after spawn does not abort the start", async () => {
    const home = tempHome();
    const cwd = tempDir();
    stopAllIn(home, cwd);
    let failedOnce = false;
    const ops = faulty({
      run: (cmd, args) => {
        if (
          !failedOnce &&
          cmd === "ps" &&
          args.includes("-p") &&
          args.join(" ").includes("lstart")
        ) {
          failedOnce = true;
          return { status: 1, stdout: "" };
        }
        return undefined;
      },
    });
    const port = await freePort();
    const result = await startServer({
      home,
      cwd,
      command: [process.execPath, FIXTURE],
      port,
      owner: "t",
      ops,
    });
    expect(failedOnce).toBe(true);
    expect(result).toMatchObject({ ok: true });
    expect(readRegistry(machinePaths(home).registry).servers).toHaveLength(1);
  }, 30_000);

  it("R12: a listener outside the started group is reported and never stopped", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const heirFile = join(cwd, "heir.pid");
    cleanups.push(() => {
      if (existsSync(heirFile)) quietKill(Number(readFileSync(heirFile, "utf8")));
    });
    const port = await freePort();
    const r = await serve(
      home,
      cwd,
      ["--name", "launcher", "--port", String(port), "--", process.execPath, LAUNCHER],
      { FIXTURE_HEIR_PIDFILE: heirFile },
    );
    const heir = Number(readFileSync(heirFile, "utf8"));
    expect(r.code).toBe(1);
    expect(r.err).toMatch(
      new RegExp(
        `port ${port} is answered by pid ${heir} \\(cwd .+\\), which is outside the started group; not stopped`,
      ),
    );
    expect(running(heir)).toBe(true);
    expect(readRegistry(machinePaths(home).registry).servers).toEqual([]);
  }, 30_000);
});
