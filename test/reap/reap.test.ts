import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import {
  FIXTURE,
  freePort,
  groupMembers,
  httpStatus,
  serve,
  tempDir,
  tempHome,
  waitFor,
} from "../serve/helpers.js";
import { isRunning, killGroup, leased, leases, outsider, reap, reapLog } from "./helpers.js";

// Everything a test starts is stopped again here: leases through `serve stop`, outsiders (which
// this test started, in their own group) by pid.
const homes: { home: string; cwd: string }[] = [];
const outsiders: number[] = [];

afterEach(async () => {
  for (const { home, cwd } of homes.splice(0)) {
    for (const s of leases(home)) await serve(home, cwd, ["stop", s.name]);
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

describe("istack reap", () => {
  it("receipt (a): an unregistered listener on an expired lease's port survives and is listed as unleased", async () => {
    const { home, cwd } = setup();
    const port = await freePort();
    const other = await freePort();
    const lease = await leased(home, cwd, "gone", port, FIXTURE, ["--ttl", "1h"]);
    // The lease's server dies; then a process iStack never started takes its port (and another).
    await killGroup(lease.pgid, () => groupMembers(lease.pgid));
    const holder = await outsider([port, other], outsiders);

    const r = await reap(home, cwd, ["--json"], { now: later(2 * HOUR) });
    const report = JSON.parse(r.out);

    // A port-based reaper would have killed the holder here.
    expect(isRunning(holder)).toBe(true);
    expect(await httpStatus(port)).toBe(200);
    expect(await httpStatus(other)).toBe(200);
    const mine = report.unleased.filter((u: { pid: number }) => u.pid === holder);
    expect(mine.map((u: { port: number }) => u.port).sort()).toEqual([port, other].sort());
    for (const u of mine) {
      expect(u).toMatchObject({
        pid: holder,
        command: expect.any(String),
        cwd: expect.any(String),
      });
      expect(u.ageSeconds).toEqual(expect.any(Number));
    }
    expect(report.stopped).toEqual([]);
    expect(report.orphaned).toEqual([expect.objectContaining({ name: "gone", port, new: true })]);
    expect(report.counts.unleased).toBe(report.unleased.length);
    expect(leases(home).map((s) => s.name)).toEqual(["gone"]);
  }, 60_000);

  it("receipt (b): with the clock past expiry, stops the expired lease and keeps the live and kept ones", async () => {
    const { home, cwd } = setup();
    const [p1, p2, p3] = [await freePort(), await freePort(), await freePort()];
    const old = await leased(home, cwd, "old", p1, FIXTURE, ["--ttl", "1h"]);
    const live = await leased(home, cwd, "live", p2, FIXTURE, ["--ttl", "48h"]);
    const kept = await leased(home, cwd, "kept", p3, FIXTURE, ["--keep"]);

    const before = await reap(home, cwd, ["--json"]);
    expect(before.code).toBe(0);
    const b = JSON.parse(before.out);
    expect(b.counts).toMatchObject({ stopped: 0, kept: 3, errors: 0 });
    expect(isRunning(old.pid)).toBe(true);

    const after = await reap(home, cwd, ["--json"], { now: later(2 * HOUR) });
    expect(after.code).toBe(0);
    const a = JSON.parse(after.out);
    expect(a.counts).toEqual({
      stopped: 1,
      dropped: 0,
      kept: 2,
      skipped: 0,
      orphaned: { new: 0, total: 0 },
      unleased: a.unleased.length,
      unleasedNew: expect.any(Number),
      errors: 0,
    });
    expect(a.stopped).toEqual([expect.objectContaining({ name: "old", port: p1 })]);
    expect(a.kept).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "live", why: "live" }),
        expect.objectContaining({ name: "kept", why: "keep" }),
      ]),
    );
    expect(await waitFor(() => !isRunning(old.pid), 5_000)).toBe(true);
    expect(groupMembers(old.pgid)).toEqual([]);
    expect(await httpStatus(p2)).toBe(200);
    expect(await httpStatus(p3)).toBe(200);
    expect(
      leases(home)
        .map((s) => s.name)
        .sort(),
    ).toEqual(["kept", "live"]);
    // Leased servers are never listed as unleased.
    const pids = a.unleased.map((u: { pid: number }) => u.pid);
    expect(pids).not.toContain(live.pid);
    expect(pids).not.toContain(kept.pid);
  }, 60_000);

  it("receipt (c): an orphaned lease is new on the first reap and new:false on the second", async () => {
    const { home, cwd } = setup();
    const port = await freePort();
    const lease = await leased(home, cwd, "orphan", port, FIXTURE, ["--ttl", "1h"]);
    await killGroup(lease.pgid, () => groupMembers(lease.pgid));
    const holder = await outsider([port], outsiders);

    const first = JSON.parse((await reap(home, cwd, ["--json"], { now: later(2 * HOUR) })).out);
    const second = JSON.parse((await reap(home, cwd, ["--json"], { now: later(3 * HOUR) })).out);

    expect(first.orphaned).toEqual([expect.objectContaining({ name: "orphan", new: true })]);
    expect(first.counts.orphaned).toEqual({ new: 1, total: 1 });
    expect(second.orphaned).toEqual([expect.objectContaining({ name: "orphan", new: false })]);
    expect(second.counts.orphaned).toEqual({ new: 0, total: 1 });
    expect(second.orphaned[0].orphanedSince).toBe(first.orphaned[0].orphanedSince);
    expect(isRunning(holder)).toBe(true);
  }, 60_000);

  it("--dry-run reports what it would stop and changes nothing", async () => {
    const { home, cwd } = setup();
    const port = await freePort();
    const old = await leased(home, cwd, "old", port, FIXTURE, ["--ttl", "1h"]);
    const r = await reap(home, cwd, ["--json", "--dry-run"], { now: later(2 * HOUR) });
    expect(r.code).toBe(0);
    const report = JSON.parse(r.out);
    expect(report.dryRun).toBe(true);
    expect(report.stopped).toEqual([expect.objectContaining({ name: "old" })]);
    expect(isRunning(old.pid)).toBe(true);
    expect(await httpStatus(port)).toBe(200);
    expect(leases(home).map((s) => s.name)).toEqual(["old"]);
    expect(reapLog(home)).toBe("");
  }, 60_000);

  it("drops a dead lease without signalling, and appends one summary line per run to reap.log", async () => {
    const { home, cwd } = setup();
    const port = await freePort();
    const lease = await leased(home, cwd, "dead", port, FIXTURE, ["--ttl", "48h"]);
    await killGroup(lease.pgid, () => groupMembers(lease.pgid));

    const r = await reap(home, cwd, []);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(
      /^reap: stopped 0, dropped 1, kept 0, skipped 0, orphaned 0 \(0 new\), unleased \d+ \(\d+ new\), errors 0/,
    );
    expect(leases(home)).toEqual([]);
    await reap(home, cwd, ["--json"]);
    const lines = reapLog(home).trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(
      /^\S+Z reap stopped=0 dropped=1 kept=0 skipped=0 orphaned=0 new=0 unleased=\d+ unleasedNew=\d+ errors=0$/,
    );
    expect(lines[1]).toMatch(/ reap stopped=0 dropped=0 /);
  }, 60_000);

  it("--quiet prints nothing when nothing changed", async () => {
    const { home, cwd } = setup();
    const noListeners = () => ({
      ok: true as const,
      tool: "lsof" as const,
      scope: "user" as const,
      hidden: 0,
      listeners: [],
    });
    const r = await reap(home, cwd, ["--quiet"], { scan: noListeners });
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
    expect(reapLog(home)).toMatch(/ reap stopped=0 /);
  }, 30_000);

  it("is wired into the istack CLI", async () => {
    const { home, cwd } = setup();
    const out: string[] = [];
    const code = await runCli(["reap", "--json", "--dry-run"], {
      cwd,
      out: (l) => out.push(l),
      err: () => {},
      env: { ...process.env, ISTACK_HOME: home },
    });
    expect(code).toBe(0);
    expect(JSON.parse(out.join("\n"))).toMatchObject({ version: 1, dryRun: true });
  }, 30_000);

  it("rejects unknown flags with usage", async () => {
    const { home, cwd } = setup();
    const r = await reap(home, cwd, ["--bogus"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("usage: istack reap");
  });
});
