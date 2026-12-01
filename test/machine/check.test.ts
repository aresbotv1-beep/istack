import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CliIo } from "../../src/cli.js";
import { DEFAULT_THRESHOLDS, decide, loadMachineConfig } from "../../src/machine/check.js";
import { runMachineCli } from "../../src/machine/cli.js";
import {
  parseLinuxPressure,
  parseLoadAvg,
  parseMeminfo,
  parseProcVmstat,
  parseSwapUsage,
  parseVmStat,
  type ReadDeps,
  type Readings,
  readMachine,
} from "../../src/machine/readings.js";
import { scratchHome } from "./helpers.js";

const GB = 2 ** 30;
const MB = 2 ** 20;

/** Real `vm_stat` output from a 16 KB-page Mac (trimmed). */
const vmStat = (swapouts: number) => `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     6454.
Pages active:                                 195409.
Swapins:                                    31292548.
Swapouts:                                   ${swapouts}.
`;

const healthy: Readings = {
  platform: "darwin",
  sampledAt: "2026-11-30T18:00:00.000Z",
  swap: { totalBytes: 2 * GB, usedBytes: 0.5 * GB, freeBytes: 1.5 * GB },
  swapOut: { pagesPerSec: 0, bytesPerSec: 0, overSeconds: 5 },
  load: { one: 1.2, five: 1.1, fifteen: 1 },
  disks: [{ path: "/home/sam", freeBytes: 200 * GB, totalBytes: 460 * GB }],
  memoryPressure: { source: "kern.memorystatus_vm_pressure_level", value: 1 },
  unknown: [],
};

describe("parsers (real output formats)", () => {
  it("reads macOS vm.swapusage in M and G", () => {
    expect(
      parseSwapUsage("total = 13312.00M  used = 12217.69M  free = 1094.31M  (encrypted)"),
    ).toEqual({
      totalBytes: Math.round(13312 * MB),
      usedBytes: Math.round(12217.69 * MB),
      freeBytes: Math.round(1094.31 * MB),
    });
    expect(
      parseSwapUsage("total = 37.90G  used = 37.50G  free = 0.40G  (encrypted)")?.usedBytes,
    ).toBe(Math.round(37.5 * GB));
    expect(parseSwapUsage("total = 0.00M  used = 0.00M  free = 0.00M  (encrypted)")).toEqual({
      totalBytes: 0,
      usedBytes: 0,
      freeBytes: 0,
    });
    expect(parseSwapUsage("nonsense")).toBeNull();
  });

  it("reads the page size and Swapouts from vm_stat", () => {
    expect(parseVmStat(vmStat(36035056))).toEqual({ pageSize: 16384, swapouts: 36035056 });
    expect(parseVmStat("no counters")).toBeNull();
  });

  it("reads load averages from macOS sysctl and Linux /proc/loadavg", () => {
    expect(parseLoadAvg("{ 8.21 10.40 10.85 }")).toEqual({ one: 8.21, five: 10.4, fifteen: 10.85 });
    expect(parseLoadAvg("0.52 0.58 0.59 1/389 12345\n")).toEqual({
      one: 0.52,
      five: 0.58,
      fifteen: 0.59,
    });
    expect(parseLoadAvg("")).toBeNull();
  });

  it("reads swap from /proc/meminfo, pswpout from /proc/vmstat and PSI from /proc/pressure", () => {
    const meminfo =
      "MemTotal:       16314512 kB\nSwapTotal:       4194300 kB\nSwapFree:        4194044 kB\n";
    expect(parseMeminfo(meminfo)).toEqual({
      totalBytes: 4194300 * 1024,
      usedBytes: (4194300 - 4194044) * 1024,
      freeBytes: 4194044 * 1024,
    });
    expect(parseProcVmstat("pswpin 120\npswpout 3456\n")).toBe(3456);
    expect(parseProcVmstat("nr_free_pages 1\n")).toBeNull();
    expect(
      parseLinuxPressure("some avg10=1.25 avg60=0.50 avg300=0.10 total=123\nfull avg10=0.00"),
    ).toBe(1.25);
  });
});

describe("decide (injected readings, no OS)", () => {
  // The gate-1 limit, pinned: these test the decision, not the default (RAM size since the
  // 2026-12-01 ruling; see check-ram-default.test.ts).
  const t = { ...DEFAULT_THRESHOLDS, swapUsedMaxGb: 4 };

  it("says ok on a healthy machine", () => {
    expect(decide(healthy, t)).toEqual({ status: "ok", reasons: [], warnings: [] });
  });

  it("says ok with no swap at all (macOS before its first swapfile, or a Linux box without swap)", () => {
    const none = { ...healthy, swap: { totalBytes: 0, usedBytes: 0, freeBytes: 0 } };
    expect(decide(none, t).status).toBe("ok");
  });

  it("waits when swap used is over the limit", () => {
    const r = decide(
      { ...healthy, swap: { totalBytes: 37.9 * GB, usedBytes: 37.5 * GB, freeBytes: 0.4 * GB } },
      t,
    );
    expect(r.status).toBe("wait");
    expect(r.reasons).toEqual(["swap used 37.5 GB is over the 4 GB limit"]);
  });

  it("waits when the machine is swapping out faster than the limit", () => {
    const r = decide(
      { ...healthy, swapOut: { pagesPerSec: 200, bytesPerSec: 200 * 16384, overSeconds: 5 } },
      t,
    );
    expect(r).toEqual({
      status: "wait",
      reasons: ["swapping out 3.1 MB/s over 5 s (limit 1 MB/s)"],
      warnings: [],
    });
  });

  it("waits when the home disk is low", () => {
    const r = decide(
      { ...healthy, disks: [{ path: "/home/sam", freeBytes: 8.4 * GB, totalBytes: 460 * GB }] },
      t,
    );
    expect(r).toEqual({
      status: "wait",
      reasons: ["disk free 8.4 GB on /home/sam is under 10 GB"],
      warnings: [],
    });
  });

  it("applies the optional swap-free floor only when a machine sets one", () => {
    const low = { ...healthy, swap: { totalBytes: 2 * GB, usedBytes: 1 * GB, freeBytes: 1 * GB } };
    expect(decide(low, t).status).toBe("ok");
    expect(decide(low, { ...t, swapFreeMinGb: 4 })).toEqual({
      status: "wait",
      reasons: ["swap free 1.0 GB is under 4 GB"],
      warnings: [],
    });
  });

  it("lists every reason at once and ignores memory pressure (informational only)", () => {
    const bad: Readings = {
      ...healthy,
      swap: { totalBytes: 12 * GB, usedBytes: 11 * GB, freeBytes: 1 * GB },
      swapOut: { pagesPerSec: 1000, bytesPerSec: 1000 * 16384, overSeconds: 5 },
      disks: [{ path: "/home/sam", freeBytes: 2 * GB, totalBytes: 460 * GB }],
      memoryPressure: { source: "kern.memorystatus_vm_pressure_level", value: 4 },
    };
    expect(decide(bad, t).reasons).toHaveLength(3);
    const pressured = { ...healthy, memoryPressure: { source: "x", value: 4 } };
    expect(decide(pressured, t).status).toBe("ok");
  });

  it("does not gate on swap-out when there was no interval to measure it", () => {
    expect(decide({ ...healthy, swapOut: null }, t).status).toBe("ok");
  });
});

describe("machine.yaml", () => {
  it("uses the defaults when the file is missing", () => {
    expect(loadMachineConfig(scratchHome(null))).toEqual({ ok: true, config: DEFAULT_THRESHOLDS });
  });

  it("overrides only the keys it sets", () => {
    const home = scratchHome("swapUsedMaxGb: 8\nslots: 1\n");
    expect(loadMachineConfig(home)).toEqual({
      ok: true,
      config: { ...DEFAULT_THRESHOLDS, swapUsedMaxGb: 8, slots: 1 },
    });
  });

  it("rejects unknown keys and bad values with the field named", () => {
    const typo = loadMachineConfig(scratchHome("swapUsedMaxGB: 8\n"));
    expect(typo.ok).toBe(false);
    if (!typo.ok) expect(typo.reason).toMatch(/swapUsedMaxGB/);
    const bad = loadMachineConfig(scratchHome("slots: 0\n"));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toMatch(/slots/);
  });
});

function fakeDeps(platform: NodeJS.Platform, files: Record<string, string[]>): ReadDeps {
  const queue = (key: string) => {
    const list = files[key];
    if (!list || list.length === 0) return null;
    return list.length > 1 ? (list.shift() as string) : (list[0] as string);
  };
  let clock = 0; // a monotonic clock that sleep advances by exactly what was asked
  return {
    platform,
    diskPaths: ["/home/sam"],
    exec: (cmd, args) => {
      const stdout = queue([cmd, ...args].join(" "));
      return stdout === null
        ? { code: 1, stdout: "", stderr: "failed" }
        : { code: 0, stdout, stderr: "" };
    },
    readFile: (path) => {
      const text = queue(path);
      if (text === null) throw new Error(`ENOENT ${path}`);
      return text;
    },
    statfs: () => ({ bavail: 50 * 1024, bsize: 1024 * 1024, blocks: 400 * 1024 }),
    sleep: async (ms) => {
      clock += ms;
    },
    monotonic: () => clock,
    now: () => new Date("2026-11-30T18:00:00Z"),
  };
}

describe("readMachine (injected OS)", () => {
  it("reads a Mac, with the swap-out rate from two vm_stat samples", async () => {
    const deps = fakeDeps("darwin", {
      "sysctl -n vm.swapusage": [
        "total = 13312.00M  used = 12217.69M  free = 1094.31M  (encrypted)",
      ],
      vm_stat: [vmStat(1000), vmStat(1500)],
      "sysctl -n vm.loadavg": ["{ 8.21 10.40 10.85 }"],
      "sysctl -n kern.memorystatus_vm_pressure_level": ["2"],
    });
    const r = await readMachine(deps, 5);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.readings.swap?.usedBytes).toBe(Math.round(12217.69 * MB));
    expect(r.readings.swapOut).toEqual({
      pagesPerSec: 100,
      bytesPerSec: 100 * 16384,
      overSeconds: 5,
    });
    expect(r.readings.load?.one).toBe(8.21);
    expect(r.readings.disks[0]).toEqual({
      path: "/home/sam",
      freeBytes: 50 * GB,
      totalBytes: 400 * GB,
    });
    expect(r.readings.memoryPressure).toEqual({
      source: "kern.memorystatus_vm_pressure_level",
      value: 2,
    });
  });

  it("reads Linux from /proc", async () => {
    const deps = fakeDeps("linux", {
      "/proc/meminfo": ["SwapTotal:       4194300 kB\nSwapFree:        4194044 kB\n"],
      "/proc/vmstat": ["pswpout 100\n", "pswpout 600\n"],
      "/proc/loadavg": ["0.52 0.58 0.59 1/389 12345\n"],
      "/proc/pressure/memory": ["some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n"],
      "getconf PAGESIZE": ["4096\n"],
    });
    const r = await readMachine(deps, 5);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.readings.swap?.freeBytes).toBe(4194044 * 1024);
    expect(r.readings.swapOut).toEqual({
      pagesPerSec: 100,
      bytesPerSec: 100 * 4096,
      overSeconds: 5,
    });
    expect(r.readings.memoryPressure).toEqual({ source: "psi memory some avg10", value: 0 });
  });

  it("divides by the time that really passed, not the interval asked for", async () => {
    // A loaded machine: a 10 ms sleep takes 100 ms. 4 pages in 0.1 s is 40 pages/s, not 400.
    let clock = 0;
    const deps: ReadDeps = {
      ...fakeDeps("darwin", {
        "sysctl -n vm.swapusage": ["total = 0.00M  used = 0.00M  free = 0.00M  (encrypted)"],
        vm_stat: [vmStat(1000), vmStat(1004)],
        "sysctl -n vm.loadavg": ["{ 1.00 1.00 1.00 }"],
        "sysctl -n kern.memorystatus_vm_pressure_level": ["1"],
      }),
      sleep: async () => {
        clock += 100;
      },
      monotonic: () => clock,
    };
    const r = await readMachine(deps, 0.01);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.readings.swapOut?.pagesPerSec).toBeCloseTo(40);
    expect(r.readings.swapOut?.bytesPerSec).toBeCloseTo(40 * 16384);
    expect(r.readings.swapOut?.overSeconds).toBeCloseTo(0.1);
  });

  it("skips the swap-out sample when the interval is 0", async () => {
    const deps = fakeDeps("darwin", {
      "sysctl -n vm.swapusage": ["total = 0.00M  used = 0.00M  free = 0.00M  (encrypted)"],
      "sysctl -n vm.loadavg": ["{ 1.00 1.00 1.00 }"],
      "sysctl -n kern.memorystatus_vm_pressure_level": ["1"],
    });
    const r = await readMachine(deps, 0);
    expect(r.ok && r.readings.swapOut).toBeNull();
  });

  it("marks unreadable swap as unknown, and fails on an unsupported platform", async () => {
    const deps = fakeDeps("darwin", { "sysctl -n vm.swapusage": ["garbage"] });
    const r = await readMachine(deps, 0);
    expect(r.ok && r.readings.swap).toBeNull();
    expect(r.ok && r.readings.unknown.find((u) => u.metric === "swap")?.reason).toMatch(
      /vm.swapusage/,
    );
    expect(await readMachine(fakeDeps("win32", {}), 0)).toEqual({
      ok: false,
      reason: expect.stringMatching(/win32/),
    });
  });
});

function io(home: string) {
  const out: string[] = [];
  const err: string[] = [];
  const cli: CliIo = {
    cwd: home,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    env: { ISTACK_HOME: home },
  };
  return { cli, out, err };
}

describe("istack machine check (CLI, injected readings)", () => {
  it("prints ok as JSON and exits 0", async () => {
    const home = scratchHome(null);
    const { cli, out } = io(home);
    const code = await runMachineCli(["check", "--json"], cli, {
      read: async () => ({ ok: true, readings: healthy }),
    });
    expect(code).toBe(0);
    const json = JSON.parse(out.join("\n"));
    expect(json).toMatchObject({ status: "ok", reasons: [], readings: healthy });
    expect(json.thresholds).toEqual(DEFAULT_THRESHOLDS);
  });

  it("prints wait with its reason and exits 75; a machine.yaml limit changes the answer", async () => {
    const home = scratchHome("swapUsedMaxGb: 4\n");
    const swapping = {
      ...healthy,
      swap: { totalBytes: 13 * GB, usedBytes: 6 * GB, freeBytes: 7 * GB },
    };
    const read = async () => ({ ok: true as const, readings: swapping });
    const first = io(home);
    expect(await runMachineCli(["check"], first.cli, { read })).toBe(75);
    expect(first.out.join("\n")).toMatch(
      /^machine: wait\n {2}- swap used 6.0 GB is over the 4 GB limit/,
    );
    writeFileSync(join(home, "machine.yaml"), "swapUsedMaxGb: 8\n");
    const second = io(home);
    expect(await runMachineCli(["check", "--json"], second.cli, { read })).toBe(0);
  });

  it("passes --interval to the reader and rejects bad usage with 2", async () => {
    const home = scratchHome(null);
    const seen: number[] = [];
    const read = async (interval: number) => {
      seen.push(interval);
      return { ok: true as const, readings: healthy };
    };
    expect(await runMachineCli(["check", "--json"], io(home).cli, { read })).toBe(0);
    expect(await runMachineCli(["check", "--interval", "2"], io(home).cli, { read })).toBe(0);
    expect(seen).toEqual([5, 2]);
    expect(await runMachineCli(["check", "--interval", "soon"], io(home).cli, { read })).toBe(2);
    expect(await runMachineCli(["check", "--bogus"], io(home).cli, { read })).toBe(2);
    expect(await runMachineCli(["nope"], io(home).cli, { read })).toBe(2);
  });

  it("exits 2 when the machine cannot be read or machine.yaml is invalid", async () => {
    const home = scratchHome(null);
    const failing = io(home);
    expect(
      await runMachineCli(["check"], failing.cli, {
        read: async () => ({ ok: false, reason: "no sysctl" }),
      }),
    ).toBe(2);
    expect(failing.err.join("\n")).toMatch(/no sysctl/);
    const bad = io(scratchHome("slots: many\n"));
    expect(
      await runMachineCli(["check"], bad.cli, {
        read: async () => ({ ok: true, readings: healthy }),
      }),
    ).toBe(2);
  });
});
