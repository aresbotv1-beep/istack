import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { machinePaths, readRegistry, withRegistry } from "../../src/serve/registry.js";
import { stopServer } from "../../src/serve/service.js";
import { FIXTURE, freePort, serve, tempDir, tempHome } from "./helpers.js";

// Registry writes: a short write never publishes a truncated registry, and a rewrite keeps working when
// the registry's final mode is read-only.

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const VITE_NODE = fileURLToPath(
  new URL("../../node_modules/vite-node/vite-node.mjs", import.meta.url),
);
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const undo of cleanups.splice(0).reverse()) undo();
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

describe("R30: a short write fails the command and leaves the registry untouched", () => {
  const python = spawnSync("python3", ["-c", "import resource"]).status === 0;

  it.skipIf(!python)(
    "extend under a 512-byte file-size limit exits non-zero; the registry is unchanged",
    () => {
      const home = tempHome();
      const { registry } = machinePaths(home);
      withRegistry(registry, (r) => {
        r.servers.push({
          name: "demo",
          owner: "t",
          cwd: "/",
          port: 1,
          command: ["node", "x".repeat(2048)],
          pid: 1,
          pgid: 1,
          startTime: "s",
          startedAt: "2026-11-30T00:00:00.000Z",
          expiresAt: "2026-12-01T00:00:00.000Z",
          keep: false,
          log: "/l",
        });
      });
      const before = readFileSync(registry);
      expect(before.length).toBeGreaterThan(512);
      const limited =
        "import os,resource,signal,sys; resource.setrlimit(resource.RLIMIT_FSIZE,(512,512)); signal.signal(signal.SIGXFSZ,signal.SIG_IGN); os.execv(sys.argv[1],sys.argv[1:])";
      const r = spawnSync(
        "python3",
        ["-c", limited, process.execPath, VITE_NODE, fixture("cli-runner.ts")],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            ISTACK_HOME: home,
            ISTACK_TEST_ARGV: JSON.stringify(["serve", "extend", "demo", "--keep", "--json"]),
          },
        },
      );
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/EFBIG|short write/);
      expect(r.stderr).not.toMatch(/\n\s+at /);
      expect(readFileSync(registry)).toEqual(before);
      expect(readRegistry(registry).servers[0]?.keep).toBe(false);
    },
    30_000,
  );
});

describe("R31: a rewrite before publishing works when the registry is read-only (0444)", () => {
  it("keeps the orphaned mark and the 0444 mode", async () => {
    const home = tempHome();
    const cwd = tempDir();
    const { registry } = machinePaths(home);
    const port = await freePort();
    const started = await serve(home, cwd, [
      "--name",
      "demo",
      "--json",
      "--port",
      String(port),
      "--",
      process.execPath,
      FIXTURE,
    ]);
    expect(started.code).toBe(0);
    ownGroup(JSON.parse(started.out).pgid);
    chmodSync(registry, 0o444);
    const trigger = join(cwd, "bind");
    const ready = join(cwd, "bound");
    const outsider = spawn(process.execPath, [fixture("trigger-server.mjs")], {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        PORT: String(port),
        FIXTURE_ACTION: "bind-on-trigger",
        FIXTURE_TRIGGER: trigger,
        FIXTURE_READY: ready,
      },
    });
    ownGroup(outsider.pid as number);
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    const r = await stopServer({
      home,
      name: "demo",
      beforeRename: () => {
        writeFileSync(trigger, "bind");
        const end = Date.now() + 5_000;
        while (!existsSync(ready) && Date.now() < end) Atomics.wait(sleeper, 0, 0, 5);
      },
    });
    expect(r).toMatchObject({ ok: false, kind: "orphaned", newlyOrphaned: true });
    expect(readRegistry(registry).servers[0]?.orphanedSince).toEqual(expect.any(String));
    expect((statSync(registry).mode & 0o777).toString(8)).toBe("444");
  }, 30_000);
});
