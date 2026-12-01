import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
} from "./helpers.js";

// Everything a test starts is stopped again here, even when an assertion failed: servers through
// `serve stop`, and any grandchild the fixture reported (it is ours: the test started its parent).
const homes: { home: string; cwd: string }[] = [];
const grandchildren: number[] = [];

afterEach(async () => {
  for (const { home, cwd } of homes.splice(0)) {
    const listed = await serve(home, cwd, ["list", "--json"]);
    const servers = listed.code === 0 ? JSON.parse(listed.out).servers : [];
    for (const s of servers) await serve(home, cwd, ["stop", s.name]);
  }
  for (const pid of grandchildren.splice(0)) {
    if (running(pid)) process.kill(pid, "SIGKILL");
  }
});

function setup() {
  const home = tempHome();
  const cwd = tempDir();
  homes.push({ home, cwd });
  return { home, cwd, pidfile: join(cwd, "grandchild.pid") };
}

describe("istack serve stop", () => {
  it("leaves no process from the server's tree behind, grandchild included", async () => {
    const { home, cwd, pidfile } = setup();
    const port = await freePort();
    const started = await serve(
      home,
      cwd,
      ["--name", "tree", "--port", String(port), "--", process.execPath, FIXTURE],
      { FIXTURE_CHILD_PIDFILE: pidfile },
    );
    expect(started.err).toBe("");
    expect(started.code).toBe(0);
    const grandchild = Number(readFileSync(pidfile, "utf8"));
    grandchildren.push(grandchild);
    const lease = JSON.parse((await serve(home, cwd, ["list", "--json"])).out).servers[0];
    expect(running(lease.pid)).toBe(true);
    expect(running(grandchild)).toBe(true);

    const stopped = await serve(home, cwd, ["stop", "tree"]);
    expect(stopped.code).toBe(0);

    expect(running(lease.pid)).toBe(false);
    expect(running(grandchild)).toBe(false);
    expect(groupMembers(lease.pgid)).toEqual([]);
  }, 30_000);

  it("acceptance: answers 200, lists every field, stops, then the port refuses and the group is empty", async () => {
    const { home, cwd, pidfile } = setup();
    const port = await freePort();
    const started = await serve(
      home,
      cwd,
      [
        "--name",
        "demo",
        "--owner",
        "test-agent",
        "--ttl",
        "2h",
        "--port",
        String(port),
        "--",
        process.execPath,
        FIXTURE,
      ],
      { FIXTURE_CHILD_PIDFILE: pidfile },
    );
    expect(started.code).toBe(0);
    grandchildren.push(Number(readFileSync(pidfile, "utf8")));
    expect(await httpStatus(port)).toBe(200);

    const before = await serve(home, cwd, ["list", "--json"]);
    expect(before.code).toBe(0);
    const servers = JSON.parse(before.out).servers;
    expect(servers).toHaveLength(1);
    const s = servers[0];
    expect(s).toMatchObject({
      name: "demo",
      owner: "test-agent",
      cwd,
      port,
      command: [process.execPath, FIXTURE],
      keep: false,
      state: "alive",
      alive: true,
      expired: false,
      expiringSoon: false,
    });
    expect(s.pgid).toBe(s.pid);
    expect(typeof s.startTime).toBe("string");
    expect(s.startTime.length).toBeGreaterThan(0);
    const startedAt = Date.parse(s.startedAt);
    expect(Date.parse(s.expiresAt) - startedAt).toBe(2 * 60 * 60 * 1000);
    expect(s.log).toBe(join(home, "machine", "logs", "demo.log"));
    expect(readFileSync(s.log, "utf8")).toContain(`fixture listening on ${port}`);

    const stopped = await serve(home, cwd, ["stop", "demo"]);
    expect(stopped.code).toBe(0);
    expect(await refuses(port)).toBe(true);
    expect(groupMembers(s.pgid)).toEqual([]);
    const after = await serve(home, cwd, ["list", "--json"]);
    expect(JSON.parse(after.out).servers).toEqual([]);
  }, 30_000);

  it("refuses to signal a recycled pid: a live process whose start time differs is left alone", async () => {
    const { home, cwd } = setup();
    // Stand-in for "the pid now belongs to someone else": a process this test owns, recorded
    // under a different start time.
    const { spawn } = await import("node:child_process");
    const bystander = spawn("sleep", ["30"], { stdio: "ignore" });
    const pid = bystander.pid as number;
    try {
      const { machinePaths, withRegistry } = await import("../../src/serve/registry.js");
      withRegistry(machinePaths(home).registry, (registry) => {
        registry.servers.push({
          name: "ghost",
          owner: "test",
          cwd,
          port: 1,
          command: ["sleep", "30"],
          pid,
          pgid: pid,
          startTime: "Thu Jan  1 00:00:00 1970",
          startedAt: new Date().toISOString(),
          expiresAt: null,
          keep: true,
          log: join(home, "machine", "logs", "ghost.log"),
        });
      });
      const listed = JSON.parse((await serve(home, cwd, ["list", "--json"])).out).servers;
      expect(listed[0].state).toBe("dead");
      const stopped = await serve(home, cwd, ["stop", "ghost"]);
      expect(stopped.code).toBe(0);
      expect(stopped.out).toMatch(/not signalled/);
      expect(running(pid)).toBe(true);
      expect(JSON.parse((await serve(home, cwd, ["list", "--json"])).out).servers).toEqual([]);
    } finally {
      bystander.kill("SIGKILL");
    }
  }, 30_000);

  it("KILLs the group after the grace period when the verified leader ignores TERM", async () => {
    const { home, cwd, pidfile } = setup();
    const port = await freePort();
    const started = await serve(
      home,
      cwd,
      ["--name", "stubborn", "--port", String(port), "--", process.execPath, FIXTURE],
      { FIXTURE_CHILD_PIDFILE: pidfile, FIXTURE_LEADER_IGNORES_TERM: "1" },
    );
    expect(started.code).toBe(0);
    const grandchild = Number(readFileSync(pidfile, "utf8"));
    grandchildren.push(grandchild);
    const { stopServer } = await import("../../src/serve/service.js");
    const result = await stopServer({ home, name: "stubborn", graceMs: 500 });
    expect(result).toMatchObject({ ok: true, outcome: "killed" });
    expect(running(grandchild)).toBe(false);
    expect(await refuses(port)).toBe(true);
  }, 30_000);

  it("reports, and does not KILL, a member that outlives the leader by ignoring TERM", async () => {
    const { home, cwd, pidfile } = setup();
    const port = await freePort();
    const started = await serve(
      home,
      cwd,
      ["--name", "leftover", "--port", String(port), "--", process.execPath, FIXTURE],
      { FIXTURE_CHILD_PIDFILE: pidfile, FIXTURE_CHILD_IGNORES_TERM: "1" },
    );
    expect(started.code).toBe(0);
    const grandchild = Number(readFileSync(pidfile, "utf8"));
    grandchildren.push(grandchild);
    const lease = JSON.parse((await serve(home, cwd, ["list", "--json"])).out).servers[0];
    const { stopServer } = await import("../../src/serve/service.js");
    const result = await stopServer({ home, name: "leftover", graceMs: 500 });
    expect(result).toMatchObject({ ok: false, kind: "orphaned", group: [grandchild] });
    expect(result.ok ? "" : result.reason).toContain(`kill -KILL -${lease.pgid}`);
    expect(running(grandchild)).toBe(true);
    expect(await refuses(port)).toBe(true);
  }, 30_000);
});
