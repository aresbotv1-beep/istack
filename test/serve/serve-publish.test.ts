import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { machinePaths, readRegistry, withRegistry } from "../../src/serve/registry.js";
import { startServer, stopServer } from "../../src/serve/service.js";
import {
  FIXTURE,
  freePort,
  httpStatus,
  running,
  serve,
  tempDir,
  tempHome,
  waitFor,
} from "./helpers.js";

// Publishing: the registry is re-checked before anything is published (one rename, never a
// corrective second write), and writes keep the registry's file mode.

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
const sleeper = new Int32Array(new SharedArrayBuffer(4));
function waitForFileSync(path: string, ms = 5_000): void {
  const end = Date.now() + ms;
  while (!existsSync(path) && Date.now() < end) Atomics.wait(sleeper, 0, 0, 5);
  if (!existsSync(path)) throw new Error(`fixture never wrote ${path}`);
}
/** Names in the registry as it is on disk right now (what `serve list` would read). */
function onDisk(registry: string): string[] {
  return existsSync(registry) ? readRegistry(registry).servers.map((s) => s.name) : [];
}

async function started(home: string, cwd: string) {
  const port = await freePort();
  const r = await serve(home, cwd, [
    "--name",
    "demo",
    "--json",
    "--port",
    String(port),
    "--",
    process.execPath,
    FIXTURE,
  ]);
  expect(r.code).toBe(0);
  const lease = JSON.parse(r.out);
  ownGroup(lease.pgid);
  return { port, lease };
}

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

describe("R28: re-check before publishing; a rejected state is never on disk", () => {
  it("stop: a listener appearing before the commit publishes the orphaned lease, never its removal", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const { registry } = machinePaths(home);
    const { port } = await started(home, cwd);
    const outsider = triggerServer(cwd, port, "bind-on-trigger");
    const seen: string[][] = [];
    const r = await stopServer({
      home,
      name: "demo",
      beforeRename: () => {
        seen.push(onDisk(registry));
        if (seen.length === 1) {
          writeFileSync(outsider.trigger, "bind");
          waitForFileSync(outsider.ready);
        }
      },
    });
    // Every look at the disk during the commit still showed the lease.
    expect(seen.length).toBeGreaterThan(0);
    for (const names of seen) expect(names).toEqual(["demo"]);
    expect(r).toMatchObject({ ok: false, kind: "orphaned", newlyOrphaned: true });
    expect(readRegistry(registry).servers[0]?.orphanedSince).toEqual(expect.any(String));
  }, 30_000);

  it("start: a listener closing before the commit never publishes the new lease", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const { registry } = machinePaths(home);
    const port = await freePort();
    const trigger = join(cwd, "close");
    const ready = join(cwd, "ready");
    const seen: string[][] = [];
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
        seen.push(onDisk(registry));
        writeFileSync(trigger, "close");
        waitForFileSync(`${trigger}.done`);
      },
    });
    const pid = existsSync(ready) ? Number(readFileSync(ready, "utf8")) : 0;
    if (pid > 0) ownGroup(pid);
    expect(r.ok).toBe(false);
    for (const names of seen) expect(names).toEqual([]);
    expect(onDisk(registry)).toEqual([]);
    expect(running(pid)).toBe(false);
  }, 30_000);

  it.skipIf(process.platform !== "darwin")(
    "a failed rename changes nothing on disk and is reported",
    async () => {
      const home = tempHome();
      const cwd = tempDir();
      const { registry } = machinePaths(home);
      await started(home, cwd);
      const before = readFileSync(registry, "utf8");
      cleanups.push(() => {
        spawnSync("/bin/chmod", ["-N", registry]);
      });
      const r = await stopServer({
        home,
        name: "demo",
        beforeRename: () => {
          spawnSync("/bin/chmod", ["+a", "everyone deny delete", registry]);
        },
      });
      expect(r).toMatchObject({ ok: false, kind: "failed" });
      expect(r.ok ? "" : r.reason).toMatch(/could not update its lease .*EACCES/);
      spawnSync("/bin/chmod", ["-N", registry]);
      expect(readFileSync(registry, "utf8")).toBe(before);
    },
    30_000,
  );
});

describe("R29: registry writes keep its file mode", () => {
  const umask = process.umask();
  afterEach(() => {
    process.umask(umask);
  });
  const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);

  it("creates the registry 0600 and keeps 0600 through a refused stop and a normal write", async () => {
    process.umask(0o022);
    const home = tempHome();
    const cwd = tempDir();
    const { registry } = machinePaths(home);
    const { port, lease } = await started(home, cwd);
    expect(mode(registry)).toBe("600");
    // A refused stop: the lease names a group that is not the server's.
    const otherPort = await freePort();
    const other = triggerServer(cwd, otherPort, "listen");
    expect(await waitFor(() => existsSync(other.ready), 5_000)).toBe(true);
    withRegistry(registry, (r) => {
      const s = r.servers[0];
      if (s) s.pgid = other.pid;
    });
    expect(mode(registry)).toBe("600");
    const stop = await serve(home, cwd, ["stop", "demo"]);
    expect(stop.code).toBe(1);
    expect(stop.err).toContain("nothing was signalled");
    expect(await httpStatus(port)).toBe(200);
    expect(mode(registry)).toBe("600");
    withRegistry(registry, (r) => {
      const s = r.servers[0];
      if (s) s.pgid = lease.pgid;
    });
    expect((await serve(home, cwd, ["extend", "demo", "--ttl", "2h"])).code).toBe(0);
    expect(mode(registry)).toBe("600");
  }, 30_000);
});
