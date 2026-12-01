import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { Exec } from "../../src/env/git.js";
import { realExec } from "../../src/env/git.js";
import { type ProcessOps, type RunResult, realOps, stopTree } from "../../src/serve/process.js";
import { machinePaths, readRegistry } from "../../src/serve/registry.js";
import { startServer, stopServer } from "../../src/serve/service.js";
import {
  FIXTURE,
  freePort,
  groupMembers,
  httpStatus,
  refuses,
  running,
  serve,
  tempDir,
  tempHome,
  waitFor,
} from "./helpers.js";

// Round 3: ownership is provable continuity only, a lease goes only when its port is closed and
// nothing of its group is left, and "unknown" is never read as "absent".

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const ROTATE = fixture("rotate.mjs");
const MOVE = fixture("move.mjs");
const VITE_NODE = fileURLToPath(
  new URL("../../node_modules/vite-node/vite-node.mjs", import.meta.url),
);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const undo of cleanups.splice(0).reverse()) await undo();
});

/** Kill a process this test started (a fixture or its heir), if it still runs. */
function own(pid: number) {
  cleanups.push(() => {
    if (pid > 0 && running(pid)) process.kill(pid, "SIGKILL");
  });
}
function ownGroup(pgid: number) {
  cleanups.push(() => {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // gone
    }
  });
}
function ownHome(home: string, cwd: string) {
  cleanups.push(async () => {
    const listed = await serve(home, cwd, ["list", "--json"]);
    if (listed.code !== 0) return;
    for (const s of JSON.parse(listed.out).servers) {
      if (s.state === "alive") ownGroup(s.pgid);
    }
  });
}

function get(port: number, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, timeout: 2000 }, (res) => {
      let body = "";
      res.on("data", (c) => {
        body += c;
      });
      res.on("end", () => resolve(body));
    });
    req.on("error", reject);
    req.end();
  });
}

async function started(home: string, cwd: string, script: string, env: Record<string, string>) {
  const port = await freePort();
  const r = await serve(
    home,
    cwd,
    ["--name", "probe", "--json", "--port", String(port), "--", process.execPath, script],
    env,
  );
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  const lease = JSON.parse(r.out);
  ownGroup(lease.pgid);
  return { port, lease };
}

const leases = (home: string) => readRegistry(machinePaths(home).registry).servers;

// ---------------------------------------------------------------- fake process world

// Pids above macOS and Linux pid_max: a real ps or kill can never reach a real process.
const LEADER = 99_999_990;
const HEIR = 99_999_991;
const STRANGER = 99_999_992;
const MON = "Mon Nov 30 10:00:00 2026";
const TUE = "Tue Dec  1 09:00:00 2026";

interface World {
  /** pid -> [pgid, start time] of live processes */
  procs: Map<number, [number, string]>;
  /** called after each signal, to move the world on */
  onKill?: (target: number, sig: string) => void;
  /** make a read fail: returns a RunResult to use instead */
  fault?: (args: string[]) => RunResult | undefined;
}

function fake(world: World): { ops: ProcessOps; kills: [number, string][]; log: string[] } {
  const kills: [number, string][] = [];
  const log: string[] = [];
  const ops: ProcessOps = {
    run: (cmd, args) => {
      if (cmd !== "ps") throw new Error(`unexpected ${cmd}`);
      log.push(args.includes("-A") ? "table" : `lookup ${args.at(-1)}`);
      const injected = world.fault?.(args);
      if (injected) return injected;
      if (args.includes("-A")) {
        const rows = [...world.procs].map(([pid, [pgid]]) => `${pid} 1 ${pgid} S`);
        return { status: 0, stdout: `1 0 1 Ss\n${rows.join("\n")}\n` };
      }
      const proc = world.procs.get(Number(args.at(-1)));
      if (!proc) return { status: 1, stdout: "" };
      if (args.includes("pgid=")) return { status: 0, stdout: `${proc[0]}\n` };
      return { status: 0, stdout: `S ${proc[1]}\n` };
    },
    kill: (target, sig) => {
      kills.push([target, sig]);
      log.push(`${sig} ${target}`);
      world.onKill?.(target, sig);
    },
  };
  return { ops, kills, log };
}

const lease = { pid: LEADER, pgid: LEADER, startTime: MON };
const fast = { graceMs: 60, killWaitMs: 60, settleMs: 30, pollMs: 5 };

describe("stopTree: signals only while the leader is verified (round 4 ruling)", () => {
  it("TERM, then no further signal once the leader is gone, even if the group still has a member", async () => {
    const world: World = { procs: new Map([[LEADER, [LEADER, MON]]]) };
    world.onKill = (_t, sig) => {
      if (sig === "SIGTERM") world.procs = new Map([[HEIR, [LEADER, TUE]]]);
    };
    const { ops, kills } = fake(world);
    const r = await stopTree(lease, { ...fast, ops });
    expect(kills).toEqual([[-LEADER, "SIGTERM"]]);
    expect(r).toMatchObject({ ok: true, outcome: "stopped" });
  });

  it("KILLs after the grace period only while the leader is still verified, re-checked right before", async () => {
    const world: World = { procs: new Map([[LEADER, [LEADER, MON]]]) };
    world.onKill = (_t, sig) => {
      if (sig === "SIGKILL") world.procs = new Map();
    };
    const { ops, kills, log } = fake(world);
    const r = await stopTree(lease, { ...fast, ops });
    expect(kills).toEqual([
      [-LEADER, "SIGTERM"],
      [-LEADER, "SIGKILL"],
    ]);
    expect(r).toMatchObject({ ok: true, outcome: "killed" });
    for (const sig of ["SIGTERM", "SIGKILL"]) {
      expect(log[log.indexOf(`${sig} -${LEADER}`) - 1]).toBe(`lookup ${LEADER}`);
    }
  });

  it("sends no KILL when the leader's identity changes right before it", async () => {
    const world: World = { procs: new Map([[LEADER, [LEADER, MON]]]) };
    const { ops, kills } = fake(world);
    const late: ProcessOps = {
      ...ops,
      run: (cmd, args) => {
        // Through the grace period the leader is ours; at the last look before KILL it is not.
        if (kills.length === 1 && !args.includes("-A"))
          world.procs = new Map([[LEADER, [LEADER, TUE]]]);
        return ops.run(cmd, args);
      },
    };
    const r = await stopTree(lease, { graceMs: 0, killWaitMs: 60, pollMs: 5, ops: late });
    expect(kills).toEqual([[-LEADER, "SIGTERM"]]);
    expect(r.ok).toBe(true);
  });

  it("treats ESRCH on TERM as the group being gone: no further signal", async () => {
    const { ops, kills } = fake({ procs: new Map([[LEADER, [LEADER, MON]]]) });
    const esrch: ProcessOps = {
      ...ops,
      kill: (target, sig) => {
        ops.kill(target, sig);
        throw Object.assign(new Error("no such process"), { code: "ESRCH" });
      },
    };
    const r = await stopTree(lease, { ...fast, ops: esrch });
    expect(kills).toEqual([[-LEADER, "SIGTERM"]]);
    expect(r).toMatchObject({ ok: true, outcome: "stopped" });
  });

  it("R11B (identity): signals nothing when the leader is already gone at the start", async () => {
    const { ops, kills } = fake({ procs: new Map([[STRANGER, [LEADER, TUE]]]) });
    const r = await stopTree(lease, { ...fast, ops });
    expect(kills).toEqual([]);
    expect(r).toMatchObject({ ok: true, outcome: "gone", recycled: false });
  });

  it("signals nothing when the leader pid now belongs to another process", async () => {
    const { ops, kills } = fake({ procs: new Map([[LEADER, [LEADER, TUE]]]) });
    const r = await stopTree(lease, { ...fast, ops });
    expect(kills).toEqual([]);
    expect(r).toMatchObject({ ok: true, outcome: "gone", recycled: true });
  });

  for (const [label, fault] of [
    [
      "ps -p exits 2 (unknown, not gone)",
      (a: string[]) => (a.includes("-p") ? { status: 2, stdout: "" } : undefined),
    ],
    [
      "ps cannot run",
      (a: string[]) =>
        a.includes("-p") ? { status: null, stdout: "", error: new Error("ENOENT") } : undefined,
    ],
    ["ps -A exits 1", (a: string[]) => (a.includes("-A") ? { status: 1, stdout: "" } : undefined)],
  ] as const) {
    it(`R14: ${label} means unknown: no signal, an unconfirmed result`, async () => {
      const { ops, kills } = fake({ procs: new Map([[LEADER, [LEADER, MON]]]), fault });
      const r = await stopTree(lease, { ...fast, ops });
      expect(kills).toEqual([]);
      expect(r.ok).toBe(false);
      expect(r.ok ? "" : r.reason).toContain(`kill -TERM -${LEADER}`);
    });
  }

  it("R14: ps -p says gone while the table lists the leader: unknown, no signal", async () => {
    const { ops, kills } = fake({
      procs: new Map([[LEADER, [LEADER, MON]]]),
      fault: (a) =>
        a.includes("-p") && a.includes("stat=,lstart=") ? { status: 1, stdout: "" } : undefined,
    });
    const r = await stopTree(lease, { ...fast, ops });
    expect(kills).toEqual([]);
    expect(r.ok).toBe(false);
  });

  it("R14: a read that fails after TERM ends signalling (no KILL), unconfirmed", async () => {
    const world: World = { procs: new Map([[LEADER, [LEADER, MON]]]) };
    let broken = false;
    world.onKill = () => {
      broken = true;
    };
    world.fault = () => (broken ? { status: 2, stdout: "" } : undefined);
    const { ops, kills } = fake(world);
    const r = await stopTree(lease, { ...fast, ops });
    expect(kills).toEqual([[-LEADER, "SIGTERM"]]);
    expect(r.ok).toBe(false);
  });
});

// ---------------------------------------------------------------- real processes

describe("serve stop: the lease goes only when the port is closed and nothing is left", () => {
  it("rotate: a same-group heir that took the port after TERM is reported, not KILLed (leader gone)", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const heirFile = join(cwd, "heir.pid");
    cleanups.push(() => {
      if (existsSync(heirFile)) own(Number(readFileSync(heirFile, "utf8")));
    });
    const { port, lease } = await started(home, cwd, ROTATE, { FIXTURE_HEIR_PIDFILE: heirFile });
    const r = await stopServer({ home, name: "probe", graceMs: 1_000 });
    const heir = Number(readFileSync(heirFile, "utf8"));
    expect(r).toMatchObject({ ok: false, kind: "orphaned", group: [heir] });
    const reason = r.ok ? "" : r.reason;
    expect(reason).toContain(`process group ${lease.pgid} still has pid ${heir}`);
    expect(reason).toContain(`kill -KILL -${lease.pgid}`);
    expect(reason).toContain(`port ${port} is still answered by pid ${heir}`);
    expect(running(heir)).toBe(true);
    expect(leases(home)[0]?.orphanedSince).toEqual(expect.any(String));
  }, 30_000);

  it("R12B (move): keeps the lease and names the outside listener when the port is still answered", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const heirFile = join(cwd, "heir.pid");
    cleanups.push(() => {
      if (existsSync(heirFile)) own(Number(readFileSync(heirFile, "utf8")));
    });
    const { port } = await started(home, cwd, MOVE, { FIXTURE_HEIR_PIDFILE: heirFile });
    expect(await get(port, "/move")).toBe("moving\n");
    expect(await waitFor(() => existsSync(heirFile), 5_000)).toBe(true);
    const heir = Number(readFileSync(heirFile, "utf8"));
    const stop = await serve(home, cwd, ["stop", "probe"]);
    expect(stop.code).toBe(1);
    expect(stop.err).toMatch(
      new RegExp(
        `port ${port} is still answered by pid ${heir} \\(cwd .+\\); not stopped\\. Stop it by hand: kill -TERM ${heir}`,
      ),
    );
    expect(stop.err).not.toMatch(/\n\s+at /);
    expect(running(heir)).toBe(true);
    expect(leases(home).map((s) => s.name)).toEqual(["probe"]);
    const listed = JSON.parse((await serve(home, cwd, ["list", "--json"])).out).servers[0];
    expect(listed.state).toBe("orphaned");
    // Once the owner stops it by hand, the next stop removes the lease.
    process.kill(heir, "SIGTERM");
    expect(await waitFor(() => !running(heir), 5_000)).toBe(true);
    expect((await serve(home, cwd, ["stop", "probe"])).code).toBe(0);
    expect(leases(home)).toEqual([]);
  }, 30_000);

  it("R14 (move-exit): a dead leader with its port still answered is orphaned, not gone", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const heirFile = join(cwd, "heir.pid");
    cleanups.push(() => {
      if (existsSync(heirFile)) own(Number(readFileSync(heirFile, "utf8")));
    });
    const { port, lease } = await started(home, cwd, MOVE, { FIXTURE_HEIR_PIDFILE: heirFile });
    await get(port, "/move");
    expect(await waitFor(() => existsSync(heirFile), 5_000)).toBe(true);
    process.kill(lease.pid, "SIGTERM");
    expect(await waitFor(() => !running(lease.pid), 5_000)).toBe(true);
    const stop = await serve(home, cwd, ["stop", "probe", "--json"]);
    expect(stop.code).toBe(1);
    expect(stop.err).toContain(`port ${port} is still answered by pid`);
    expect(leases(home)).toHaveLength(1);
  }, 30_000);

  it("R14 (ps-status): an unknown process read keeps the lease and the server, and says so", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const { port } = await started(home, cwd, FIXTURE, {});
    const ops: ProcessOps = {
      ...realOps,
      run: (cmd, args) =>
        cmd === "ps" && args.includes("stat=,lstart=")
          ? { status: 2, stdout: "" }
          : realOps.run(cmd, args),
    };
    const r = await stopServer({ home, name: "probe", ops });
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.reason).toMatch(/could not confirm/);
    expect(await httpStatus(port)).toBe(200);
    expect(leases(home)).toHaveLength(1);
  }, 30_000);

  it("R15: refuses a stop before signalling when the registry is not writable", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const { port } = await started(home, cwd, FIXTURE, {});
    const { dir, registry } = machinePaths(home);
    chmodSync(dir, 0o555);
    cleanups.push(() => chmodSync(dir, 0o755));
    const stop = await serve(home, cwd, ["stop", "probe"]);
    expect(stop.code).toBe(1);
    expect(stop.err).toContain(`cannot stop probe: the registry ${registry} is not writable`);
    expect(stop.err).toContain("nothing was signalled");
    expect(stop.err).not.toMatch(/\n\s+at /);
    expect(await httpStatus(port)).toBe(200);
    chmodSync(dir, 0o755);
    expect(leases(home).map((s) => s.name)).toEqual(["probe"]);
  }, 30_000);
});

describe("serve start: verified listeners and a re-check under the lock", () => {
  it("R12A: refuses to record a lease when no tool can say who answers the port", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const port = await freePort();
    const noTools: Exec = (cmd, args, opts) =>
      cmd === "lsof" || cmd === "ss"
        ? { code: -1, stdout: "", stderr: "", error: `spawn ${cmd} ENOENT` }
        : realExec(cmd, args, opts);
    const r = await startServer({
      home,
      cwd,
      command: [process.execPath, FIXTURE],
      port,
      owner: "t",
      exec: noTools,
    });
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.reason).toMatch(
      /cannot confirm that port \d+ is answered by the started server: neither lsof nor ss/,
    );
    expect(await refuses(port)).toBe(true);
    expect(leases(home)).toEqual([]);
  }, 30_000);

  it("R13: re-checks the server under the registry lock and records nothing if it died while waiting", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const { registry } = machinePaths(home);
    const holder = spawn(
      process.execPath,
      [VITE_NODE, fixture("lock-writer.ts"), registry, "holder", "4000"],
      { stdio: "ignore" },
    );
    const holderClosed = once(holder, "close");
    cleanups.push(() => {
      if (holder.exitCode === null) holder.kill("SIGKILL");
    });
    expect(await waitFor(() => existsSync(`${registry}.inside-holder`), 10_000)).toBe(true);
    const port = await freePort();
    const r = await startServer({
      home,
      cwd,
      command: [
        process.execPath,
        "-e",
        "const s=require('http').createServer((q,r)=>r.end('x')).listen(+process.env.PORT,()=>setTimeout(()=>process.exit(0),1500))",
      ],
      port,
      owner: "t",
    });
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.reason).toMatch(/while waiting for the registry lock/);
    await holderClosed;
    expect(leases(home).map((s) => s.name)).toEqual(["holder"]);
  }, 30_000);
});

describe("serve CLI as its own process", () => {
  const RUNNER = fixture("cli-runner.ts");
  const PRELOAD = fixture("fault-preload.cjs");

  function cli(home: string, cwd: string, args: string[], fault: string) {
    const child = spawn(process.execPath, ["--require", PRELOAD, VITE_NODE, RUNNER], {
      cwd,
      env: {
        ...process.env,
        ISTACK_HOME: home,
        ISTACK_TEST_ARGV: JSON.stringify(args),
        ISTACK_TEST_FAULT: fault,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (c) => {
      stderr += c;
    });
    const begun = Date.now();
    return once(child, "close").then(([code]) => ({ code, stderr, ms: Date.now() - begun }));
  }

  it("R9: exits right after an unconfirmed rollback, without waiting for the server", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const port = await freePort();
    // The server lives 20 s unless stopped; the CLI must not wait for it.
    const r = await cli(
      home,
      cwd,
      [
        "serve",
        "--name",
        "probe",
        "--port",
        String(port),
        "--",
        process.execPath,
        "-e",
        "require('http').createServer((q,r)=>r.end('x')).listen(+process.env.PORT);setTimeout(()=>process.exit(0),20000)",
      ],
      "rollback-unconfirmed",
    );
    const pgid = Number(/kill -TERM -(\d+)/.exec(r.stderr)?.[1]);
    if (pgid > 0) ownGroup(pgid);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^could not record the lease .*EROFS \(injected at registry rename\)/);
    expect(r.stderr).toContain("could not confirm that the server stopped");
    expect(r.stderr).not.toMatch(/\n\s+at /);
    expect(r.ms).toBeLessThan(10_000);
    expect(await httpStatus(port)).toBe(200);
  }, 40_000);

  it("R15: a temp-file cleanup failure never hides the original registry error", async () => {
    const home = tempHome();
    const cwd = tempDir();
    ownHome(home, cwd);
    const port = await freePort();
    const r = await cli(
      home,
      cwd,
      ["serve", "--name", "probe", "--port", String(port), "--", process.execPath, FIXTURE],
      "temp-cleanup",
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^could not record the lease .*EROFS \(injected at registry rename\)/);
    expect(r.stderr).not.toContain("temp cleanup");
    expect(r.stderr).not.toMatch(/\n\s+at /);
    expect(await refuses(port)).toBe(true);
    expect(readdirSync(machinePaths(home).dir).filter((f) => !f.endsWith(".tmp"))).not.toContain(
      "servers.json",
    );
  }, 40_000);
});

// ---------------------------------------------------------------- round 4: ports and leases

const LAN = Object.values(networkInterfaces())
  .flat()
  .find((n) => n?.family === "IPv4" && !n.internal)?.address;

function listenOn(host: string, port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer((_q, r) => r.end("outside\n"));
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
    cleanups.push(() => new Promise<void>((done) => server.close(() => done())));
  });
}
const closeServer = (s: Server) => new Promise<void>((done) => s.close(() => done()));

/** A lease whose leader is gone while something outside still listens on its port. */
async function orphanedLease(home: string, cwd: string) {
  const { port, lease } = await started(home, cwd, FIXTURE, {});
  process.kill(-lease.pgid, "SIGKILL");
  expect(await waitFor(() => groupMembers(lease.pgid).length === 0, 5_000)).toBe(true);
  let holder: Server | undefined;
  for (let i = 0; i < 50 && !holder; i++) {
    holder = await listenOn("127.0.0.1", port).catch(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return undefined;
    });
  }
  expect(holder).toBeDefined();
  return { port, holder: holder as Server };
}

describe("round 4: every bind counts, closure is per lsof/ss, leases are never silently replaced", () => {
  it.skipIf(!LAN)(
    "R18: refuses a start when another process listens on the same port at another address",
    async () => {
      const home = tempHome();
      const cwd = tempDir();
      const helperFile = join(cwd, "helper.pid");
      cleanups.push(() => {
        if (existsSync(helperFile)) own(Number(readFileSync(helperFile, "utf8")));
      });
      const port = await freePort();
      const r = await serve(
        home,
        cwd,
        [
          "--name",
          "split",
          "--port",
          String(port),
          "--",
          process.execPath,
          fixture("bind-split.mjs"),
        ],
        { FIXTURE_BIND: LAN as string, FIXTURE_HEIR_PIDFILE: helperFile },
      );
      expect(await waitFor(() => existsSync(helperFile), 5_000)).toBe(true);
      const helper = Number(readFileSync(helperFile, "utf8"));
      expect(r.code).toBe(1);
      expect(r.err).toMatch(
        new RegExp(
          `port ${port} is answered by pid ${helper} \\(cwd .+\\), which is outside the started group`,
        ),
      );
      expect(running(helper)).toBe(true);
      expect(leases(home)).toEqual([]);
    },
    30_000,
  );

  it.skipIf(!LAN)(
    "R18: accepts a server that listens only on a non-loopback address, probing that endpoint",
    async () => {
      const home = tempHome();
      const cwd = tempDir();
      const port = await freePort();
      const r = await serve(
        home,
        cwd,
        [
          "--name",
          "lan",
          "--json",
          "--wait",
          "5s",
          "--port",
          String(port),
          "--",
          process.execPath,
          FIXTURE,
        ],
        { FIXTURE_BIND: LAN as string },
      );
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      ownGroup(JSON.parse(r.out).pgid);
      expect(leases(home).map((s) => s.name)).toEqual(["lan"]);
    },
    30_000,
  );

  it.skipIf(!LAN)(
    "R19: a port still listened on at another address is not closed: the lease stays",
    async () => {
      const home = tempHome();
      const cwd = tempDir();
      const port = await freePort();
      const r = await serve(
        home,
        cwd,
        ["--name", "probe", "--json", "--port", String(port), "--", process.execPath, FIXTURE],
        { FIXTURE_BIND: "127.0.0.1" },
      );
      expect(r.code).toBe(0);
      ownGroup(JSON.parse(r.out).pgid);
      const other = await listenOn(LAN as string, port);
      const stop = await serve(home, cwd, ["stop", "probe"]);
      expect(stop.code).toBe(1);
      expect(stop.err).toContain(`port ${port} is still answered by pid ${process.pid}`);
      expect(leases(home)).toHaveLength(1);
      await closeServer(other);
      expect((await serve(home, cwd, ["stop", "probe"])).code).toBe(0);
      expect(leases(home)).toEqual([]);
    },
    30_000,
  );

  it("R17: the port is re-checked at commit, after the stop, before the lease is removed", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const { port } = await started(home, cwd, FIXTURE, {});
    const r = await stopServer({
      home,
      name: "probe",
      beforeCommit: async () => {
        // A listener that appears after the server stopped but before the lease is removed.
        await listenOn("127.0.0.1", port);
      },
    });
    expect(r).toMatchObject({ ok: false, kind: "orphaned" });
    expect(r.ok ? "" : r.reason).toContain(`port ${port} is still answered by pid ${process.pid}`);
    expect(leases(home)).toHaveLength(1);
  }, 30_000);

  it("R20: a same-name start never replaces a lease that was not confirmed removed", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const { port: oldPort } = await orphanedLease(home, cwd);
    expect((await serve(home, cwd, ["stop", "probe"])).code).toBe(1);
    const next = await freePort();
    const r = await serve(home, cwd, [
      "--name",
      "probe",
      "--port",
      String(next),
      "--",
      process.execPath,
      FIXTURE,
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(
      new RegExp(`a lease named probe still exists \\(port ${oldPort}, orphaned since .+\\)`),
    );
    expect(await refuses(next)).toBe(true);
    expect(leases(home).map((s) => s.port)).toEqual([oldPort]);
  }, 30_000);

  it("R21: repeated stops of an orphaned lease give one stable result; orphanedSince is set once", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const { holder } = await orphanedLease(home, cwd);
    const first = await stopServer({ home, name: "probe" });
    const second = await stopServer({ home, name: "probe" });
    expect(first).toMatchObject({ ok: false, kind: "orphaned", newlyOrphaned: true });
    expect(second).toMatchObject({ ok: false, kind: "orphaned", newlyOrphaned: false });
    const since = (first as { orphanedSince: string }).orphanedSince;
    expect(since).toEqual(expect.any(String));
    expect((second as { orphanedSince: string }).orphanedSince).toBe(since);
    expect((second as { reason: string }).reason).toBe((first as { reason: string }).reason);
    expect(leases(home)[0]?.orphanedSince).toBe(since);
    const a = await serve(home, cwd, ["stop", "probe"]);
    const b = await serve(home, cwd, ["stop", "probe"]);
    expect([a.code, b.code]).toEqual([1, 1]);
    expect(b.err).toBe(a.err);
    await closeServer(holder);
    expect((await serve(home, cwd, ["stop", "probe"])).code).toBe(0);
    expect(leases(home)).toEqual([]);
  }, 30_000);
});
