import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  machinePaths,
  RegistryError,
  readRegistry,
  withRegistry,
} from "../../src/serve/registry.js";
import { serve, tempDir, tempHome, waitFor } from "./helpers.js";

// The lock is held by the kernel for as long as the writer's open file lives, so these tests use
// real writer processes (the TypeScript source, run by vite-node) and real signals.
const VITE_NODE = fileURLToPath(
  new URL("../../node_modules/vite-node/vite-node.mjs", import.meta.url),
);
const WRITER = fileURLToPath(new URL("./fixtures/lock-writer.ts", import.meta.url));
const writers: ChildProcess[] = [];

afterEach(() => {
  for (const w of writers.splice(0)) {
    if (w.exitCode === null && w.signalCode === null) {
      w.kill("SIGCONT");
      w.kill("SIGKILL");
    }
  }
});

function writer(registry: string, name: string, holdMs: number) {
  const child = spawn(process.execPath, [VITE_NODE, WRITER, registry, name, String(holdMs)], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  writers.push(child);
  let stderr = "";
  child.stderr?.on("data", (c) => {
    stderr += c;
  });
  const done = once(child, "close").then(([code, signal]) => ({ code, signal, stderr }));
  return { child, done };
}

const inside = (registry: string, name: string) => existsSync(`${registry}.inside-${name}`);
const names = (registry: string) =>
  readRegistry(registry)
    .servers.map((s) => s.name)
    .sort();

describe("server registry lock (kernel-held)", () => {
  it("a paused writer keeps the lock however old the lock file looks; the next writer waits, then both writes survive", async () => {
    const { registry } = machinePaths(tempHome());
    const a = writer(registry, "A", 300);
    expect(await waitFor(() => inside(registry, "A"), 10_000)).toBe(true);
    a.child.kill("SIGSTOP");
    // Make the lock look abandoned: any time-based takeover would now steal it.
    const old = (Date.now() - 11 * 60_000) / 1000;
    utimesSync(`${registry}.lock`, old, old);
    const b = writer(registry, "B", 0);
    await new Promise((r) => setTimeout(r, 1_500));
    expect(inside(registry, "B")).toBe(false);
    expect(b.child.exitCode).toBe(null);
    a.child.kill("SIGCONT");
    const [aExit, bExit] = await Promise.all([a.done, b.done]);
    expect(aExit.code).toBe(0);
    expect(bExit.code).toBe(0);
    expect(names(registry)).toEqual(["A", "B"]);
  }, 30_000);

  it("a writer that dies holding the lock releases it with its process", async () => {
    const { registry } = machinePaths(tempHome());
    const a = writer(registry, "A", 20_000);
    expect(await waitFor(() => inside(registry, "A"), 10_000)).toBe(true);
    a.child.kill("SIGKILL");
    await a.done;
    const b = writer(registry, "B", 0);
    expect((await b.done).code).toBe(0);
    expect(names(registry)).toEqual(["B"]);
  }, 30_000);

  it("times out, without writing, while a live writer holds the lock", async () => {
    const { registry } = machinePaths(tempHome());
    writer(registry, "A", 20_000);
    expect(await waitFor(() => inside(registry, "A"), 10_000)).toBe(true);
    expect(() => withRegistry(registry, () => undefined, { lockWaitMs: 300 })).toThrow(
      /timed out after 0.3s waiting for the server registry lock/,
    );
    expect(existsSync(registry)).toBe(false);
  }, 30_000);

  it("refuses a lock path that is a symlink and leaves its target alone", () => {
    const { registry, dir } = machinePaths(tempHome());
    mkdirSync(dir, { recursive: true });
    const target = join(tempDir(), "elsewhere");
    writeFileSync(target, "keep me");
    symlinkSync(target, `${registry}.lock`);
    expect(() => withRegistry(registry, () => undefined, { lockWaitMs: 300 })).toThrow(
      /refusing the registry lock .*: it is a symlink/,
    );
    expect(readFileSync(target, "utf8")).toBe("keep me");
    expect(existsSync(registry)).toBe(false);
  });

  it("writes atomically and leaves only the registry and its lock file", () => {
    const { registry, dir } = machinePaths(tempHome());
    withRegistry(registry, (r) => {
      r.servers.push({ name: "a" } as never);
    });
    expect(names(registry)).toEqual(["a"]);
    expect(readdirSync(dir).sort()).toEqual(["servers.json", "servers.json.lock"]);
  });
});

describe("server registry file", () => {
  it("R5: a truncated registry is a clear error naming the file, and is left untouched", async () => {
    const home = tempHome();
    const { registry, dir } = machinePaths(home);
    mkdirSync(dir, { recursive: true });
    writeFileSync(registry, '{"version":1,"servers":[');
    expect(() => readRegistry(registry)).toThrow(RegistryError);
    const r = await serve(home, tempDir(), ["list", "--json"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`${registry} is not a valid server registry`);
    expect(r.err).toContain(`mv ${registry} ${registry}.bad`);
    expect(r.err).not.toMatch(/\n\s+at /);
    expect(readFileSync(registry, "utf8")).toBe('{"version":1,"servers":[');
  });
});
