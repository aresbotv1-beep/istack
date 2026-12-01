import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { type ProcessOps, realOps, stopTree } from "../../src/serve/process.js";
import { machinePaths, readRegistry, withRegistry } from "../../src/serve/registry.js";
import { startServer, stopServer } from "../../src/serve/service.js";
import {
  FIXTURE,
  freePort,
  httpStatus,
  refuses,
  running,
  serve,
  tempDir,
  tempHome,
  waitFor,
} from "./helpers.js";

// Process identity: the leader's real group must match the lease, the write preflight exercises
// the real replace, the report names the real listener, tokens don't depend on the timezone, IPv6
// wildcards are probed, and the check-to-rename gap is closed by a re-check after the write.

const TRIGGER_SERVER = fileURLToPath(new URL("./fixtures/trigger-server.mjs", import.meta.url));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const undo of cleanups.splice(0).reverse()) await undo();
});

function ownGroup(pgid: number) {
  cleanups.push(() => {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // gone
    }
  });
}
const leases = (home: string) => readRegistry(machinePaths(home).registry).servers;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
/** Synchronous wait for a file, for hooks that run inside a synchronous registry write. */
function waitForFileSync(path: string, ms = 5_000): void {
  const end = Date.now() + ms;
  while (!existsSync(path) && Date.now() < end) Atomics.wait(sleeper, 0, 0, 5);
  if (!existsSync(path)) throw new Error(`fixture never wrote ${path}`);
}

async function started(home: string, cwd: string, env: Record<string, string> = {}) {
  const port = await freePort();
  const r = await serve(
    home,
    cwd,
    [
      "--name",
      "demo",
      "--json",
      "--wait",
      "5s",
      "--port",
      String(port),
      "--",
      process.execPath,
      FIXTURE,
    ],
    env,
  );
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  const lease = JSON.parse(r.out);
  ownGroup(lease.pgid);
  return { port, lease };
}

/** A listener in its own group (this test's), driven by trigger files. */
function triggerServer(cwd: string, port: number, action: string) {
  const trigger = join(cwd, `trigger-${port}`);
  const ready = join(cwd, `ready-${port}`);
  const child = spawn(process.execPath, [TRIGGER_SERVER], {
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      PORT: String(port),
      FIXTURE_ACTION: action,
      FIXTURE_TRIGGER: trigger,
      FIXTURE_READY: ready,
    },
  });
  ownGroup(child.pid as number);
  return { pid: child.pid as number, trigger, ready };
}

describe("R22: the verified leader's real group must be the lease's group", () => {
  it("fake world: a lease whose pgid is not the leader's group gets no signal", async () => {
    const LEADER = 99_999_990;
    const OTHER = 99_999_995;
    const kills: [number, string][] = [];
    const ops: ProcessOps = {
      run: (_cmd, args) => {
        if (args.includes("-A")) {
          return {
            status: 0,
            stdout: `1 0 1 Ss\n${LEADER} 1 ${LEADER} S\n${OTHER} 1 ${OTHER} S\n`,
          };
        }
        return Number(args.at(-1)) === LEADER
          ? { status: 0, stdout: "S Mon Nov 30 10:00:00 2026" }
          : { status: 0, stdout: "S Tue Dec  1 09:00:00 2026" };
      },
      kill: (target, sig) => {
        kills.push([target, sig]);
      },
    };
    const r = await stopTree(
      { pid: LEADER, pgid: OTHER, startTime: "Mon Nov 30 10:00:00 2026" },
      { graceMs: 20, killWaitMs: 20, settleMs: 5, pollMs: 2, ops },
    );
    expect(kills).toEqual([]);
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.reason).toContain(`pid ${LEADER} is in process group ${LEADER}`);
  });

  it("real processes: stop signals nothing when the lease names another server's group", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const { port, lease } = await started(home, cwd);
    const otherPort = await freePort();
    const other = triggerServer(cwd, otherPort, "listen");
    expect(await waitFor(() => existsSync(other.ready), 5_000)).toBe(true);
    withRegistry(machinePaths(home).registry, (r) => {
      const s = r.servers[0];
      if (s) s.pgid = other.pid;
    });
    const stop = await serve(home, cwd, ["stop", "demo"]);
    expect(stop.code).toBe(1);
    expect(stop.err).toContain(`pid ${lease.pid} is in process group ${lease.pgid}`);
    expect(stop.err).toContain("nothing was signalled");
    expect(await httpStatus(port)).toBe(200);
    expect(await httpStatus(otherPort)).toBe(200);
    expect(leases(home)).toHaveLength(1);
  }, 30_000);
});

describe("R23: the write preflight exercises the real replace", () => {
  it.skipIf(process.platform !== "darwin")(
    "refuses before signalling when an ACL denies replacing the registry",
    async () => {
      const home = tempHome();
      const cwd = tempDir();
      const { port } = await started(home, cwd);
      const { registry } = machinePaths(home);
      const acl = spawnSync("/bin/chmod", ["+a", "everyone deny delete", registry], {
        encoding: "utf8",
      });
      expect(acl.status).toBe(0);
      cleanups.push(() => {
        spawnSync("/bin/chmod", ["-N", registry]);
      });
      const stop = await serve(home, cwd, ["stop", "demo"]);
      expect(stop.code).toBe(1);
      expect(stop.err).toContain(`cannot stop demo: the registry ${registry} is not writable`);
      expect(stop.err).toContain("nothing was signalled");
      expect(await httpStatus(port)).toBe(200);
    },
    30_000,
  );
});

describe("R24: the leader exits between the table read and the pid read", () => {
  it("names the process that actually holds the port, not the departed group", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const { port, lease } = await started(home, cwd);
    const outsider = triggerServer(cwd, port, "bind-on-trigger");
    let interposed = false;
    const ops: ProcessOps = {
      ...realOps,
      run: (cmd, args) => {
        const result = realOps.run(cmd, args);
        if (!interposed && args.includes("-A")) {
          // The table just read still lists the leader. Now it exits and an outsider binds.
          interposed = true;
          process.kill(-lease.pgid, "SIGKILL");
          const end = Date.now() + 3_000;
          while (running(lease.pid) && Date.now() < end) Atomics.wait(sleeper, 0, 0, 5);
          writeFileSync(outsider.trigger, "bind");
          waitForFileSync(outsider.ready);
        }
        return result;
      },
    };
    const r = await stopServer({ home, name: "demo", ops });
    expect(r).toMatchObject({ ok: false, kind: "orphaned" });
    const reason = r.ok ? "" : r.reason;
    expect(reason).toContain(`port ${port} is still answered by pid ${outsider.pid}`);
    expect(reason).not.toContain("says gone");
  }, 30_000);
});

describe("R25: start-time tokens do not depend on the timezone", () => {
  const original = process.env.TZ;
  afterEach(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });

  it("stops a server started under one TZ from a process in another", async () => {
    const home = tempHome();
    const cwd = tempDir();
    process.env.TZ = "America/Los_Angeles";
    const { port } = await started(home, cwd);
    process.env.TZ = "Asia/Tokyo";
    const r = await stopServer({ home, name: "demo" });
    expect(r).toMatchObject({ ok: true, outcome: "stopped" });
    expect(await refuses(port)).toBe(true);
  }, 30_000);
});

describe("R26: an IPv6 wildcard listener is probed on ::1 too", () => {
  let ipv6 = false;
  beforeAll(async () => {
    ipv6 = await new Promise<boolean>((resolve) => {
      const s = createServer();
      s.once("error", () => resolve(false));
      s.listen(0, "::1", () => s.close(() => resolve(true)));
    });
  });

  it("accepts a server bound IPv6-only on ::", async (ctx) => {
    if (!ipv6) ctx.skip();
    const home = tempHome();
    const cwd = tempDir();
    await started(home, cwd, { FIXTURE_BIND: "::", FIXTURE_IPV6_ONLY: "1" });
    expect(leases(home).map((s) => s.name)).toEqual(["demo"]);
  }, 30_000);
});

describe("R27: a re-check right after the write closes the check-to-rename gap", () => {
  it("stop: a listener that appears just before the rename restores the lease as orphaned", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const { port } = await started(home, cwd);
    const outsider = triggerServer(cwd, port, "bind-on-trigger");
    const r = await stopServer({
      home,
      name: "demo",
      beforeRename: () => {
        writeFileSync(outsider.trigger, "bind");
        waitForFileSync(outsider.ready);
      },
    });
    expect(r).toMatchObject({ ok: false, kind: "orphaned", newlyOrphaned: true });
    expect(r.ok ? "" : r.reason).toContain(`port ${port} is still answered by pid ${outsider.pid}`);
    expect(leases(home)).toHaveLength(1);
    expect(leases(home)[0]?.orphanedSince).toEqual(expect.any(String));
  }, 30_000);

  it("start: a listener that closes just before the rename removes the new lease and rolls back", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const port = await freePort();
    const trigger = join(cwd, "close");
    const ready = join(cwd, "ready");
    const r = await startServer({
      home,
      cwd,
      command: [process.execPath, TRIGGER_SERVER],
      port,
      owner: "t",
      graceMs: 1_000,
      env: {
        ...process.env,
        FIXTURE_ACTION: "close-on-trigger",
        FIXTURE_TRIGGER: trigger,
        FIXTURE_READY: ready,
      },
      beforeRename: () => {
        writeFileSync(trigger, "close");
        waitForFileSync(`${trigger}.done`);
      },
    });
    const pid = existsSync(ready) ? Number(readFileSync(ready, "utf8")) : 0;
    if (pid > 0) ownGroup(pid);
    expect(r.ok).toBe(false);
    // Round 6: the re-check now runs before anything is published, so nothing was recorded.
    expect(r.ok ? "" : r.reason).toMatch(/no longer listened on .*nothing was recorded/);
    expect(leases(home)).toEqual([]);
    expect(pid).toBeGreaterThan(0);
    expect(running(pid)).toBe(false);
  }, 30_000);
});
