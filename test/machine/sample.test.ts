import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CliIo } from "../../src/cli.js";
import { runMachineCli } from "../../src/machine/cli.js";
import { parsePsTop, parseTop, realLeaseCounts, takeSample } from "../../src/machine/sample.js";
import { listServers } from "../../src/serve/service.js";
import { scratchHome } from "./helpers.js";
import { clock, readingsOf, SECRET_TOP, sampleDeps } from "./sample-helpers.js";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

describe("istack machine sample", () => {
  it("appends one JSON line with every field", async () => {
    const home = scratchHome(null);
    const c = clock();
    const deps = sampleDeps(home, c, () => ({
      swapUsedGb: 3.25,
      swapFreeGb: 0.75,
      diskFreeGb: 41,
      load: 7.5,
    }));
    const r = await takeSample(deps);
    expect(r.ok).toBe(true);
    const text = readFileSync(join(home, "machine", "samples.jsonl"), "utf8");
    expect(text.endsWith("\n")).toBe(true);
    const lines = text.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toEqual({
      v: 1,
      time: "2026-11-30T12:00:00.000Z",
      load: { one: 7.5, five: 2, fifteen: 1.5 },
      swap: { totalGb: 4, usedGb: 3.25, freeGb: 0.75 },
      swapOutMBps: 1,
      disk: { freeGb: 41, path: "/home/sam/clients/acme-renovation" },
      pressure: 1,
      top: SECRET_TOP,
      leases: { total: 3, live: 1, expired: 1, orphaned: 1, gone: 0 },
      unleased: { count: 4, asOf: "2026-11-30T12:00:00.000Z" },
      level: "ok",
      alert: null,
      unknown: [],
    });
    // Process names live only in the local file, which only its owner can read.
    expect(statSync(join(home, "machine", "samples.jsonl")).mode & 0o777).toBe(0o600);
  });

  it("records what could not be read as null and names it, without failing", async () => {
    const home = scratchHome(null);
    const c = clock();
    const r = await takeSample({
      ...sampleDeps(home, c, () => ({})),
      read: async () => ({
        ok: true,
        readings: {
          ...readingsOf({}),
          swap: null,
          swapOut: null,
          unknown: [
            { metric: "swap", reason: "sysctl vm.swapusage failed" },
            { metric: "swapOut", reason: "vm_stat failed" },
          ],
        },
      }),
      top: () => null,
      leases: () => null,
      unleased: () => null,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.line).toMatchObject({
      swap: null,
      swapOutMBps: null,
      top: null,
      leases: null,
      unleased: null,
    });
    expect(r.line.unknown).toEqual(["swap", "swapOut", "top", "leases"]);
  });

  it("rotates the file daily and keeps 7 days", async () => {
    const home = scratchHome(null);
    const c = clock("2026-11-01T23:59:00Z");
    const deps = sampleDeps(home, c, () => ({}));
    for (let d = 0; d < 10; d++) {
      await takeSample(deps);
      c.advance(30_000);
      await takeSample(deps);
      c.advance(DAY - 30_000);
    }
    const dir = join(home, "machine");
    const rotated = readdirSync(dir)
      .filter((f) => /^samples-.*\.jsonl$/.test(f))
      .sort();
    // The last samples fell on Nov 10, so the current file holds Nov 10 and the 6 days before it
    // are kept as rotated files: 7 days in all.
    expect(rotated).toEqual([
      "samples-2026-11-04.jsonl",
      "samples-2026-11-05.jsonl",
      "samples-2026-11-06.jsonl",
      "samples-2026-11-07.jsonl",
      "samples-2026-11-08.jsonl",
      "samples-2026-11-09.jsonl",
    ]);
    const current = readFileSync(join(dir, "samples.jsonl"), "utf8").trim().split("\n");
    expect(current.map((l) => JSON.parse(l).time.slice(0, 10))).toEqual([
      "2026-11-10",
      "2026-11-10",
    ]);
    expect(
      readFileSync(join(dir, "samples-2026-11-09.jsonl"), "utf8").trim().split("\n"),
    ).toHaveLength(2);
  });

  it("parses top's footprint column and ps's rss column", () => {
    const top = `Processes: 712 total, 4 running, 708 sleeping, 3810 threads
Disks: 413822611/6333G read, 118100948/1873G written.

PID    MEM   COMMAND
87512  2016M node
88189  1073M+ T3 Code (Beta) H
413    913M- WindowServer
38525  1.2G  Claude Helper (R
96070  798K  Codex (Aperitif
`;
    expect(parseTop(top)).toEqual([
      { pid: 87512, name: "node", mb: 2016 },
      { pid: 38525, name: "Claude Helper (R", mb: 1228.8 },
      { pid: 88189, name: "T3 Code (Beta) H", mb: 1073 },
      { pid: 413, name: "WindowServer", mb: 913 },
      { pid: 96070, name: "Codex (Aperitif", mb: 0.8 },
    ]);
    expect(parseTop("garbage")).toBeNull();
    expect(parsePsTop("  101 204800 node\n  102 1024 /usr/bin/ssh-agent\n")).toEqual([
      { pid: 101, name: "node", mb: 200 },
      { pid: 102, name: "ssh-agent", mb: 1 },
    ]);
  });

  it("CLI: --json prints the line; a missing reading fails with exit 2", async () => {
    const home = scratchHome(null);
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = {
      cwd: home,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      env: { ISTACK_HOME: home },
    };
    const c = clock();
    const deps = sampleDeps(home, c, () => ({ swapUsedGb: 2 }));
    const code = await runMachineCli(["sample", "--json"], io, {
      read: deps.read,
      sample: { top: deps.top, leases: deps.leases, unleased: deps.unleased, now: c.now },
    });
    expect(err.join("\n")).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(out.join("\n"))).toMatchObject({ v: 1, level: "ok", swap: { usedGb: 2 } });
    const failed = await runMachineCli(["sample"], io, {
      read: async () => ({ ok: false, reason: "no reader for plan9" }),
      sample: { top: deps.top, leases: deps.leases, unleased: deps.unleased, now: c.now },
    });
    expect(failed).toBe(2);
    expect(err.join("\n")).toContain("no reader for plan9");
  });

  it("CLI: a broken machine.yaml still writes the line, says why, and exits 1", async () => {
    const home = scratchHome("alert:\n  url: http://ntfy.sh/x\n");
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = {
      cwd: home,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      env: { ISTACK_HOME: home },
    };
    const c = clock();
    const deps = sampleDeps(home, c, () => ({ swapUsedGb: 2 }));
    const code = await runMachineCli(["sample", "--quiet"], io, {
      read: deps.read,
      sample: { top: deps.top, leases: deps.leases, unleased: deps.unleased, now: c.now },
    });
    expect(code).toBe(1);
    expect(err.join("\n")).toMatch(/machine\.yaml is invalid/);
    expect(existsSync(join(home, "machine", "samples.jsonl"))).toBe(true);
    expect(out).toEqual([]);
  });
});

describe("receipt (e): machine install --dry-run shows both plists", () => {
  it("prints the reap and the sample plists, and both pass plutil -lint", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "istack-sample-install-")));
    const home = join(root, "home");
    const agents = join(root, "LaunchAgents");
    mkdirSync(join(root, "bin"));
    const node = join(root, "bin", "node");
    const istack = join(root, "bin", "istack.js");
    writeFileSync(node, "");
    writeFileSync(istack, "");
    const out: string[] = [];
    const err: string[] = [];
    const code = await runMachineCli(
      ["install", "--dry-run", "--istack", istack, "--node", node],
      { cwd: root, out: (l) => out.push(l), err: (l) => err.push(l), env: { ISTACK_HOME: home } },
      { install: { platform: "darwin", launchAgentsDir: agents } },
    );
    expect(err.join("\n")).toBe("");
    expect(code).toBe(0);
    const text = out.join("\n");
    const plists = text.match(/<\?xml[\s\S]*?<\/plist>/g) ?? [];
    expect(plists).toHaveLength(2);
    const sample = plists.find((p) => p.includes("<string>dev.istack.machine.sample</string>"));
    expect(sample).toBeDefined();
    expect(sample).toMatch(/<key>StartInterval<\/key>\s*<integer>60<\/integer>/);
    expect(sample).toMatch(/<key>ProcessType<\/key>\s*<string>Background<\/string>/);
    expect(sample).toMatch(/<key>LowPriorityIO<\/key>\s*<true\/>/);
    expect(sample).toMatch(/<key>Nice<\/key>\s*<integer>5<\/integer>/);
    expect(sample).toContain(`<string>${node}</string>`);
    expect(sample).toContain(`<string>${istack}</string>`);
    expect(sample).toMatch(
      /<string>machine<\/string>\s*<string>sample<\/string>\s*<string>--quiet<\/string>/,
    );
    expect(sample).toContain(`<string>${join(home, "machine", "logs", "sample.err.log")}</string>`);
    expect(text).toContain(
      `launchctl bootstrap gui/$(id -u) ${join(agents, "dev.istack.machine.sample.plist")}`,
    );
    expect(text).toContain(
      `launchctl bootstrap gui/$(id -u) ${join(agents, "dev.istack.machine.reap.plist")}`,
    );
    if (process.platform === "darwin") {
      plists.forEach((p, i) => {
        const file = join(root, `lint-${i}.plist`);
        writeFileSync(file, p);
        const lint = spawnSync("plutil", ["-lint", file], { encoding: "utf8" });
        expect(lint.stdout).toContain("OK");
        expect(lint.status).toBe(0);
      });
    }
  });

  it("records each plist on its own in installed.json, and uninstall removes both", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "istack-sample-install-")));
    const home = join(root, "home");
    const agents = join(root, "LaunchAgents");
    mkdirSync(join(root, "bin"));
    const node = join(root, "bin", "node");
    const istack = join(root, "bin", "istack.js");
    writeFileSync(node, "");
    writeFileSync(istack, "");
    const io = { cwd: root, out: () => {}, err: () => {}, env: { ISTACK_HOME: home } };
    const deps = { install: { platform: "darwin" as const, launchAgentsDir: agents } };
    expect(await runMachineCli(["install", "--istack", istack, "--node", node], io, deps)).toBe(0);
    const record = JSON.parse(readFileSync(join(home, "machine", "installed.json"), "utf8"));
    expect(Object.keys(record.plists).sort()).toEqual([
      join(agents, "dev.istack.machine.reap.plist"),
      join(agents, "dev.istack.machine.sample.plist"),
    ]);
    expect(await runMachineCli(["uninstall"], io, deps)).toBe(0);
    expect(readdirSync(agents)).toEqual([]);
  });
});

describe("MG-I03: the sampler counts leases the way serve list does", () => {
  it("an expired lease with a departed leader and a listener on its port is orphaned", async () => {
    const home = scratchHome(null);
    const gone = spawnSync("true");
    const holder = createServer();
    await new Promise<void>((ok) => holder.listen(0, "127.0.0.1", ok));
    try {
      const port = (holder.address() as AddressInfo).port;
      const lease = {
        name: "probe",
        owner: "test",
        cwd: home,
        port,
        command: ["node", "server.mjs"],
        pid: gone.pid,
        pgid: gone.pid,
        startTime: "Mon Nov 30 12:00:00 2026",
        startedAt: "2026-11-29T12:00:00.000Z",
        expiresAt: "2026-11-30T11:00:00.000Z",
        keep: false,
        log: join(home, "probe.log"),
      };
      mkdirSync(join(home, "machine"), { recursive: true });
      writeFileSync(
        join(home, "machine", "servers.json"),
        JSON.stringify({ version: 1, servers: [lease] }),
      );
      const now = new Date("2026-11-30T12:00:00.000Z");
      const listed = await listServers({ home, now: () => now });
      expect(listed.servers[0]?.state).toBe("orphaned");
      expect(realLeaseCounts(home, now)).toEqual({
        total: 1,
        live: 0,
        expired: 0,
        orphaned: 1,
        gone: 0,
      });
    } finally {
      await new Promise<void>((ok) => holder.close(() => ok()));
    }
  });
});
