import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Exec, ExecResult } from "../../src/env/git.js";
import { parseEtime, scanListeners } from "../../src/reap/listeners.js";
import { bindSignals } from "../../src/reap/reap.js";
import type { ProcessOps } from "../../src/serve/process.js";

const ok = (stdout: string, code = 0): ExecResult => ({ code, stdout, stderr: "" });
const missing: ExecResult = { code: -1, stdout: "", stderr: "", error: "spawn ENOENT" };

function fakeExec(table: Record<string, ExecResult>): Exec {
  return (cmd, args) => {
    const key = `${cmd} ${args.join(" ")}`;
    for (const [prefix, result] of Object.entries(table)) if (key.startsWith(prefix)) return result;
    return missing;
  };
}

const psOps = (stdout: string): ProcessOps => ({
  run: () => ({ status: 0, stdout }),
  kill: () => {
    throw new Error("a scan must never signal");
  },
});

describe("parseEtime", () => {
  it("reads ps etime forms", () => {
    expect(parseEtime("00:05")).toBe(5);
    expect(parseEtime("12:34")).toBe(754);
    expect(parseEtime("01:00:00")).toBe(3600);
    expect(parseEtime("2-03:04:05")).toBe(2 * 86400 + 3 * 3600 + 4 * 60 + 5);
    expect(parseEtime("garbage")).toBeNull();
  });
});

describe("scanListeners", () => {
  it("lists each pid and port once from lsof, with command, cwd, age and group", () => {
    const exec = fakeExec({
      "lsof +c 0 -nP -iTCP -sTCP:LISTEN": ok(
        [
          "p101",
          "cnode",
          "f20",
          "n*:3000",
          "f21",
          "n[::1]:3000",
          "p202",
          "cpython3.12",
          "f5",
          "n127.0.0.1:8000",
        ].join("\n"),
      ),
      "lsof -a -p 101,202 -d cwd": ok("p101\nfcwd\nn/work/app\np202\nfcwd\nn/srv/py\n"),
    });
    const scan = scanListeners({
      exec,
      ops: psOps("  101   101   2-00:00:00\n  202   7   00:30\n"),
      uid: 501,
    });
    expect(scan).toEqual({
      ok: true,
      tool: "lsof",
      scope: "user",
      hidden: 0,
      listeners: [
        {
          pid: 101,
          pgid: 101,
          port: 3000,
          addresses: ["*:3000", "[::1]:3000"],
          command: "node",
          cwd: "/work/app",
          ageSeconds: 172800,
        },
        {
          pid: 202,
          pgid: 7,
          port: 8000,
          addresses: ["127.0.0.1:8000"],
          command: "python3.12",
          cwd: "/srv/py",
          ageSeconds: 30,
        },
      ],
    });
  });

  it("an empty lsof (exit 1, no output) is no listeners, not an error", () => {
    const scan = scanListeners({ exec: fakeExec({ lsof: ok("", 1) }), ops: psOps(""), uid: 0 });
    expect(scan).toEqual({ ok: true, tool: "lsof", scope: "all", hidden: 0, listeners: [] });
  });

  it("falls back to ss on Linux and counts sockets whose process it cannot see", () => {
    const exec = fakeExec({
      "ss -Hltnp": ok(
        [
          'LISTEN 0 511 0.0.0.0:3000 0.0.0.0:* users:(("node",pid=301,fd=19))',
          "LISTEN 0 128 0.0.0.0:22 0.0.0.0:*",
        ].join("\n"),
      ),
    });
    const scan = scanListeners({ exec, ops: psOps("301 301 05:00\n"), uid: 1000 });
    expect(scan).toMatchObject({ ok: true, tool: "ss", scope: "user", hidden: 1 });
    expect(scan.ok && scan.listeners).toEqual([
      expect.objectContaining({ pid: 301, port: 3000, command: "node", ageSeconds: 300 }),
    ]);
  });

  it("is not ok when neither lsof nor ss can run", () => {
    const scan = scanListeners({ exec: fakeExec({}), ops: psOps(""), uid: 501 });
    expect(scan).toEqual({ ok: false, reason: "neither lsof nor ss can run here" });
  });
});

describe("bindSignals", () => {
  const LEASE = {
    name: "demo",
    owner: "t",
    cwd: "/",
    port: 3000,
    command: ["x"],
    pid: 4242,
    pgid: 4242,
    startTime: "Mon Nov 30 10:00:00 2026",
    startedAt: new Date(0).toISOString(),
    expiresAt: new Date(1000).toISOString(),
    keep: false,
    log: "/dev/null",
  };
  function world(registered: object, live: { start: string; pgid: number }) {
    const home = mkdtempSync(join(tmpdir(), "istack-bind-"));
    mkdirSync(join(home, "machine"));
    writeFileSync(
      join(home, "machine", "servers.json"),
      JSON.stringify({ version: 1, servers: [registered] }),
    );
    const sent: [number, string][] = [];
    const base: ProcessOps = {
      run: (_cmd, args) =>
        args.includes("pgid=")
          ? { status: 0, stdout: `${live.pgid}\n` }
          : { status: 0, stdout: `S ${live.start}\n` },
      kill: (t, s) => void sent.push([t, s]),
    };
    return { home, base, sent, now: () => new Date(5000) };
  }

  it("lets a signal through to the unchanged, still-expired lease's verified group", () => {
    const w = world(LEASE, { start: LEASE.startTime, pgid: 4242 });
    const bound = bindSignals(LEASE, w);
    bound.ops.kill(-4242, "SIGTERM");
    expect(w.sent).toEqual([[-4242, "SIGTERM"]]);
    expect(bound.refusal()).toBeNull();
  });

  it.each([
    ["another target", LEASE, { start: LEASE.startTime, pgid: 4242 }, -999, /targets -999/],
    [
      "kept since",
      { ...LEASE, keep: true, expiresAt: null },
      { start: LEASE.startTime, pgid: 4242 },
      -4242,
      /changed/,
    ],
    [
      "extended since",
      { ...LEASE, expiresAt: new Date(9e12).toISOString() },
      { start: LEASE.startTime, pgid: 4242 },
      -4242,
      /changed/,
    ],
    [
      "a new start token in the registry",
      { ...LEASE, startTime: "Tue" },
      { start: LEASE.startTime, pgid: 4242 },
      -4242,
      /changed/,
    ],
    [
      "a recycled leader",
      LEASE,
      { start: "Wed Dec  2 00:00:00 2026", pgid: 4242 },
      -4242,
      /no longer the process/,
    ],
    [
      "a leader in another group",
      LEASE,
      { start: LEASE.startTime, pgid: 7 },
      -4242,
      /process group 7/,
    ],
  ])("refuses on %s", (_label, registered, live, target, why) => {
    const w = world(registered, live);
    const bound = bindSignals(LEASE, w);
    expect(() => bound.ops.kill(target, "SIGTERM")).toThrow(/refused/);
    expect(w.sent).toEqual([]);
    expect(bound.refusal()).toMatch(why);
  });

  it("with no lease, refuses every signal", () => {
    const w = world(LEASE, { start: LEASE.startTime, pgid: 4242 });
    const bound = bindSignals(null, w);
    expect(() => bound.ops.kill(-4242, "SIGKILL")).toThrow(/refused/);
    expect(w.sent).toEqual([]);
  });
});
