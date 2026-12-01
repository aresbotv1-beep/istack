import { describe, expect, it } from "vitest";
import type { CliIo } from "../../src/cli.js";
import { defaultThresholds, loadMachineConfig } from "../../src/machine/check.js";
import { runMachineCli } from "../../src/machine/cli.js";
import type { Readings } from "../../src/machine/readings.js";
import { scratchHome } from "./helpers.js";

/**
 * Owner ruling (2026-12-01, "Size of RAM"): machine check's default swap-used limit is the
 * machine's physical RAM in GB. An explicit machine.yaml value still wins; the swap-out gate stays.
 */

const GB = 2 ** 30;
const HOST_16 = 16 * GB;

const withSwapUsed = (usedGb: number): Readings => ({
  platform: "darwin",
  sampledAt: "2026-12-01T12:00:00.000Z",
  swap: { totalBytes: (usedGb + 1) * GB, usedBytes: usedGb * GB, freeBytes: GB },
  swapOut: { pagesPerSec: 0, bytesPerSec: 0, overSeconds: 5 },
  load: { one: 3, five: 3, fifteen: 3 },
  disks: [{ path: "/home/sam", freeBytes: 200 * GB, totalBytes: 460 * GB }],
  memoryPressure: { source: "kern.memorystatus_vm_pressure_level", value: 1 },
  unknown: [],
});

async function check(home: string, usedGb: number) {
  const out: string[] = [];
  const cli: CliIo = {
    cwd: home,
    out: (l) => out.push(l),
    err: () => {},
    env: { ISTACK_HOME: home },
  };
  const code = await runMachineCli(["check", "--json"], cli, {
    read: async () => ({ ok: true, readings: withSwapUsed(usedGb) }),
    totalMemBytes: HOST_16,
  });
  return { code, json: JSON.parse(out.join("\n")) };
}

describe("machine check: the default swap-used limit is the machine's RAM", () => {
  it("on a 16 GB host, 14 GB of swap used with no swap-out is ok", async () => {
    const r = await check(scratchHome(null), 14);
    expect(r.json.status).toBe("ok");
    expect(r.code).toBe(0);
    expect(r.json.thresholds.swapUsedMaxGb).toBe(16);
  });

  it("on a 16 GB host, 17 GB of swap used waits", async () => {
    const r = await check(scratchHome(null), 17);
    expect(r.code).toBe(75);
    expect(r.json.reasons).toEqual(["swap used 17.0 GB is over the 16 GB limit"]);
  });

  it("an explicit swapUsedMaxGb: 4 in machine.yaml still waits at 5 GB", async () => {
    const r = await check(scratchHome("swapUsedMaxGb: 4\n"), 5);
    expect(r.code).toBe(75);
    expect(r.json.reasons).toEqual(["swap used 5.0 GB is over the 4 GB limit"]);
  });

  it("rounds RAM to the nearest GB and never goes under 1", () => {
    expect(defaultThresholds(17_179_869_184).swapUsedMaxGb).toBe(16);
    expect(defaultThresholds(15.6 * GB).swapUsedMaxGb).toBe(16);
    expect(defaultThresholds(64 * GB + 0.4 * GB).swapUsedMaxGb).toBe(64);
    expect(defaultThresholds(0.2 * GB).swapUsedMaxGb).toBe(1);
    const home = scratchHome(null);
    expect(loadMachineConfig(home, 32 * GB)).toEqual({
      ok: true,
      config: defaultThresholds(32 * GB),
    });
    expect(defaultThresholds(32 * GB)).toMatchObject({ swapUsedMaxGb: 32, swapOutMaxMBps: 1 });
  });
});
