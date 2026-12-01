import { afterEach, describe, expect, it } from "vitest";
import type { CliIo } from "../../src/cli.js";
import { runMachineCli } from "../../src/machine/cli.js";
import { takeSample } from "../../src/machine/sample.js";
import { summarizeHour } from "../../src/machine/status.js";
import { scratchHome } from "./helpers.js";
import { alertYaml, clock, listener, sampleDeps } from "./sample-helpers.js";

const MIN = 60_000;
let close: (() => Promise<void>) | null = null;
afterEach(async () => {
  await close?.();
  close = null;
});

/** Two hours of samples: the first hour calm, the second climbing into an alarm. */
async function fixtureHours(home: string, c: ReturnType<typeof clock>) {
  let fig = { swapUsedGb: 1, diskFreeGb: 300, load: 1 };
  const deps = sampleDeps(home, c, () => fig);
  for (let m = 0; m < 60; m++) {
    await takeSample(deps);
    c.advance(MIN);
  }
  for (let m = 0; m < 60; m++) {
    fig = { swapUsedGb: 2 + m * 0.3, diskFreeGb: 100 - m, load: 10 + m };
    await takeSample(deps);
    c.advance(MIN);
  }
  c.advance(-MIN); // "now" is the last sample's minute
}

describe("istack machine status", () => {
  it("summarises the fixture hour: min/avg/max, the alerts sent, the level now", async () => {
    const l = await listener();
    close = l.close;
    const home = scratchHome(alertYaml(l.url));
    const c = clock("2026-11-30T10:00:00Z");
    await fixtureHours(home, c);
    const s = summarizeHour(home, c.now());
    expect(s.samples).toBe(60);
    expect(s.swapUsedGb).toEqual({ min: 2, avg: 10.85, max: 19.7 });
    expect(s.diskFreeGb).toEqual({ min: 41, avg: 70.5, max: 100 });
    expect(s.load).toEqual({ min: 10, avg: 39.5, max: 69 });
    expect(s.level).toBe("alarm");
    // swap passes 8 GB at minute 21 (8.3), sustained for 5 samples at minute 25; 16 GB at 47 (16.1).
    expect(s.alerts.map((a) => [a.at.slice(11, 16), a.kind, a.delivered])).toEqual([
      ["11:25", "warn", true],
      ["11:47", "alarm", true],
    ]);

    const out: string[] = [];
    const io: CliIo = {
      cwd: home,
      out: (x) => out.push(x),
      err: () => {},
      env: { ISTACK_HOME: home },
    };
    expect(await runMachineCli(["status"], io, { sample: { now: c.now } })).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("level now: alarm");
    expect(text).toMatch(/swap used\s+min 2\.0\s+avg 10\.\d\s+max 19\.7 GB/);
    expect(text).toMatch(/free disk\s+min 41\s+avg 70\s+max 100 GB/);
    expect(text).toMatch(/load \(1m\)\s+min 10\s+avg 40\s+max 69/);
    expect(text).toContain("11:25 warn");
    expect(text).toContain("11:47 alarm");
    expect(text).not.toContain("istack-test-topic");
    const json: string[] = [];
    await runMachineCli(
      ["status", "--json"],
      { ...io, out: (x) => json.push(x) },
      { sample: { now: c.now } },
    );
    expect(JSON.parse(json.join("\n"))).toMatchObject({ samples: 60, level: "alarm" });
  });

  it("says so when there are no samples in the last hour", async () => {
    const home = scratchHome(null);
    const out: string[] = [];
    const io: CliIo = {
      cwd: home,
      out: (x) => out.push(x),
      err: () => {},
      env: { ISTACK_HOME: home },
    };
    expect(await runMachineCli(["status"], io)).toBe(0);
    expect(out.join("\n")).toMatch(/no samples in the last hour/);
  });
});
