import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CliIo } from "../../src/cli.js";
import { type AlertState, alertStatePath, levelFor, planAlert } from "../../src/machine/alert.js";
import { DEFAULT_ALERT, loadAlertSettings, loadMachineConfig } from "../../src/machine/check.js";
import { runMachineCli } from "../../src/machine/cli.js";
import type { Readings } from "../../src/machine/readings.js";
import { readSamples, samplesPath, takeSample } from "../../src/machine/sample.js";
import { formatSummary, summarizeHour } from "../../src/machine/status.js";
import { scratchHome } from "./helpers.js";
import { alertYaml, clock, listener, readingsOf, sampleDeps } from "./sample-helpers.js";

/** Alert safety: no secret in config errors, no false all-clear, one alert at a time (MG4-R1, R2, R4 to R8). */

const MIN = 60_000;
let closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers) await c();
  closers = [];
});
async function open(mode: "ok" | "hang" | "500" = "ok") {
  const l = await listener(mode);
  closers.push(l.close);
  return l;
}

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

const SECRET = "secret-topic-zq7";

describe("MG4-R1: an invalid machine.yaml never echoes its values", () => {
  const cases: [string, string, RegExp][] = [
    [
      "duplicate key",
      `alert:\n  url: null\n  url: https://ntfy.sh/${SECRET}\n`,
      /line 3: alert\.url: duplicate key/,
    ],
    ["parse error", `alert:\n  url: https://ntfy.sh/${SECRET}\n   label: [mini\n`, /line \d+: /],
    [
      "schema error (http)",
      `alert:\n  url: http://ntfy.sh/${SECRET}\n`,
      /line 2: alert\.url: must be an https URL/,
    ],
    [
      "schema error (wrong type)",
      `alert:\n  url: [https://ntfy.sh/${SECRET}]\n`,
      /line 2: alert\.url: expected string/,
    ],
    [
      "unknown key that is a URL",
      `alert:\n  https://ntfy.sh/${SECRET}: 1\n`,
      /line 2: alert: an unknown key/,
    ],
  ];
  for (const [name, yaml, shape] of cases) {
    it(`${name}: the reason names the line and the problem, never the value`, () => {
      const home = scratchHome(yaml);
      for (const r of [loadMachineConfig(home), loadAlertSettings(home)]) {
        expect(r.ok).toBe(false);
        if (r.ok) continue;
        expect(r.reason).not.toContain(SECRET);
        expect(r.reason).not.toContain("ntfy.sh");
        expect(r.reason).toMatch(shape);
      }
    });
  }

  it("keeps a plain key name in the reason, so a typo is still findable", () => {
    const r = loadMachineConfig(scratchHome("slots: 2\nswapUsedMaxGB: 8\n"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/line 2: an unknown key swapUsedMaxGB/);
  });

  it("machine check --json and machine sample --quiet print no URL on a duplicate key", async () => {
    const home = scratchHome(`alert:\n  url: null\n  url: https://ntfy.sh/${SECRET}\n`);
    const c = clock();
    const deps = sampleDeps(home, c, () => ({}));
    const check = io(home);
    expect(await runMachineCli(["check", "--json"], check.cli, { read: deps.read })).toBe(2);
    const sample = io(home);
    expect(
      await runMachineCli(["sample", "--quiet"], sample.cli, {
        read: deps.read,
        sample: { top: deps.top, leases: deps.leases, unleased: deps.unleased, now: c.now },
      }),
    ).toBe(1);
    for (const text of [...check.out, ...check.err, ...sample.out, ...sample.err]) {
      expect(text).not.toContain(SECRET);
    }
    expect(sample.err.join("\n")).toMatch(/line 3/);
  });

  it("MG-I07: machine check warns when machine.yaml holds alert.url and others can read it", async () => {
    const home = scratchHome(alertYaml(`https://ntfy.sh/${SECRET}`));
    const path = join(home, "machine.yaml");
    const deps = sampleDeps(home, clock(), () => ({}));
    chmodSync(path, 0o644);
    const open = io(home);
    expect(await runMachineCli(["check"], open.cli, { read: deps.read })).toBe(0);
    expect(open.err.join("\n")).toMatch(/machine\.yaml holds alert\.url and is readable by others/);
    expect(open.err.join("\n")).toContain(`chmod 600 ${path}`);
    expect(open.err.join("\n")).not.toContain(SECRET);
    chmodSync(path, 0o620); // MG-I10: group write only, nobody else can read the topic
    const writeOnly = io(home);
    expect(await runMachineCli(["check"], writeOnly.cli, { read: deps.read })).toBe(0);
    expect(writeOnly.err.join("\n")).not.toMatch(/readable by others/);
    chmodSync(path, 0o600);
    const closed = io(home);
    expect(await runMachineCli(["check"], closed.cli, { read: deps.read })).toBe(0);
    expect(closed.err.join("\n")).not.toMatch(/readable by others/);
  });

  it("MG-I02: an unreadable machine.yaml is a config error; sample still records", async () => {
    const home = scratchHome(null);
    mkdirSync(join(home, "machine.yaml")); // EISDIR on read
    const c = clock();
    const deps = sampleDeps(home, c, () => ({}));
    const check = io(home);
    expect(await runMachineCli(["check", "--json"], check.cli, { read: deps.read })).toBe(2);
    expect(check.err.join("\n")).toMatch(/machine\.yaml could not be read \(EISDIR\)/);
    const sample = io(home);
    expect(
      await runMachineCli(["sample", "--quiet"], sample.cli, {
        read: deps.read,
        sample: { top: deps.top, leases: deps.leases, unleased: deps.unleased, now: c.now },
      }),
    ).toBe(1);
    expect(sample.err.join("\n")).toMatch(/machine\.yaml could not be read \(EISDIR\)/);
    for (const text of [...check.err, ...sample.err]) expect(text).not.toMatch(/\n\s+at /);
    const lines = readSamples(home, 0, Date.now() + 1e12);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.alert).toBeNull();
  });
});

/** Readings in which swap and every disk could not be read. */
const blind = (at: Date): Readings => ({
  ...readingsOf({ at }),
  swap: null,
  disks: [],
  unknown: [
    { metric: "swap", reason: "sysctl vm.swapusage failed" },
    { metric: "disk", reason: "cannot read free disk" },
  ],
});

describe("MG4-R2: no false all-clear", () => {
  it("sends no recovery after a warning that was not delivered", async () => {
    const l = await open("500");
    const home = scratchHome(alertYaml(l.url));
    const c = clock();
    let disk = 19;
    const deps = sampleDeps(home, c, () => ({ diskFreeGb: disk }), { alertTimeoutMs: 300 });
    await takeSample(deps); // warn, 500
    l.set({ mode: "ok" });
    disk = 100;
    c.advance(MIN);
    const r = await takeSample(deps);
    expect(r.ok && r.alert).toBeNull();
    expect(l.received.map((x) => x.body.match(/\((\w+)\)$/)?.[1] ?? "recovery")).toEqual(["warn"]);
  });

  it("treats unreadable swap and disk as unknown, never as normal", async () => {
    const l = await open();
    const home = scratchHome(alertYaml(l.url));
    const c = clock();
    const deps = sampleDeps(home, c, () => ({ diskFreeGb: 19 }));
    await takeSample(deps); // warn, delivered
    c.advance(MIN);
    const r = await takeSample({
      ...deps,
      read: async () => ({ ok: true, readings: blind(c.now()) }),
    });
    expect(r.ok && r.line.level).toBe("unknown");
    expect(r.ok && r.alert).toBeNull();
    expect(l.received).toHaveLength(1);
    // Known and back under the line: now the recovery goes.
    c.advance(MIN);
    const back = await takeSample({ ...sampleDeps(home, c, () => ({ diskFreeGb: 100 })) });
    expect(back.ok && back.alert?.kind).toBe("recovery");
    expect(l.received).toHaveLength(2);
  });

  it("an unknown figure never lowers a level the known ones prove", () => {
    const f = { swapUsedGb: 20, swapFreeGb: null, diskFreeGb: null, load: null };
    expect(levelFor(f, [], DEFAULT_ALERT).level).toBe("alarm");
    expect(levelFor({ ...f, swapUsedGb: 1 }, [], DEFAULT_ALERT).level).toBe("unknown");
  });
});

describe("MG-I01: a metric with any part unread is unknown", () => {
  /** Two volumes measured; `missing` drops the low one, as a failed statfs would. */
  const volumes = (at: Date, missing: boolean): Readings => {
    const r = readingsOf({ at });
    const low = { path: "/Volumes/work", freeBytes: 5 * 2 ** 30, totalBytes: 460 * 2 ** 30 };
    const healthy = { path: "/", freeBytes: 40 * 2 ** 30, totalBytes: 460 * 2 ** 30 };
    return missing
      ? {
          ...r,
          disks: [healthy],
          unknown: [{ metric: "disk", reason: "cannot read free disk for /Volumes/work" }],
        }
      : { ...r, disks: [low, healthy] };
  };

  it("sends no recovery when the low volume could not be read", async () => {
    const l = await open();
    const home = scratchHome(alertYaml(l.url));
    const c = clock();
    let missing = false;
    const deps = sampleDeps(home, c, () => ({}), {
      read: async () => ({ ok: true, readings: volumes(c.now(), missing) }),
    });
    const first = await takeSample(deps);
    expect(first.ok && first.alert?.kind).toBe("alarm");
    missing = true;
    c.advance(MIN);
    const r = await takeSample(deps);
    expect(r.ok && r.line.unknown).toContain("disk");
    expect(r.ok && r.line.level).toBe("unknown");
    expect(r.ok && r.alert).toBeNull();
    expect(l.received).toHaveLength(1);
  });

  it("a known part under the line still proves the alarm", async () => {
    const home = scratchHome(null);
    const c = clock();
    const r = await takeSample(
      sampleDeps(home, c, () => ({}), {
        read: async () => {
          const v = volumes(c.now(), true);
          const low = { path: "/", freeBytes: 5 * 2 ** 30, totalBytes: 460 * 2 ** 30 };
          return { ok: true, readings: { ...v, disks: [low] } };
        },
      }),
    );
    expect(r.ok && r.line.level).toBe("alarm");
  });
});

describe("MG4-R4: one alert decision, send and state write at a time", () => {
  it("sends nothing when the alert state cannot be written, even from two samples at once", async () => {
    const l = await open();
    const home = scratchHome(alertYaml(l.url));
    mkdirSync(alertStatePath(home), { recursive: true }); // a directory: every write fails
    const c = clock();
    const deps = sampleDeps(home, c, () => ({ swapUsedGb: 20 }));
    const [a, b] = await Promise.all([takeSample(deps), takeSample(deps)]);
    expect(l.received).toHaveLength(0);
    for (const r of [a, b]) {
      expect(r.ok).toBe(true);
      if (r.ok)
        expect(r.problems.join("\n")).toMatch(/could not save the alert state; no alert sent/);
    }
    expect(readFileSync(samplesPath(home), "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("two samples at once with a slow endpoint send one alert", async () => {
    const l = await open();
    l.set({ delayMs: 200 });
    const home = scratchHome(alertYaml(l.url));
    const c = clock();
    const deps = sampleDeps(home, c, () => ({ swapUsedGb: 20 }));
    await Promise.all([takeSample(deps), takeSample(deps), takeSample(deps)]);
    expect(l.received).toHaveLength(1);
  });
});

describe("MG4-R5: a lost or bad state never resets the cooldown or leaks text", () => {
  it("rebuilds the last alert from samples.jsonl when the state is torn or deleted", async () => {
    const l = await open();
    const home = scratchHome(alertYaml(l.url));
    const c = clock();
    const deps = sampleDeps(home, c, () => ({ diskFreeGb: 19 }));
    await takeSample(deps); // warn, delivered
    writeFileSync(alertStatePath(home), "{torn");
    c.advance(MIN);
    const torn = await takeSample(deps);
    rmSync(alertStatePath(home));
    c.advance(MIN);
    const gone = await takeSample(deps);
    expect(l.received).toHaveLength(1);
    for (const r of [torn, gone]) {
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.notes.join("\n")).toMatch(/alert state .* rebuilt from samples\.jsonl/);
    }
  });

  it("status survives a history entry that is not an object, and never prints free text", () => {
    const home = scratchHome(null);
    const now = new Date("2026-11-30T12:00:00Z");
    mkdirSync(join(home, "machine"), { recursive: true });
    writeFileSync(
      samplesPath(home),
      `${JSON.stringify({ v: 1, time: now.toISOString(), level: "warn" })}\n`,
    );
    writeFileSync(
      alertStatePath(home),
      JSON.stringify({
        version: 1,
        level: "warn",
        open: true,
        last: {},
        history: [
          null,
          {
            at: now.toISOString(),
            kind: "warn",
            delivered: false,
            reason: "https://ntfy.sh/leaked",
            debug: "x",
          },
        ],
      }),
    );
    const s = summarizeHour(home, now);
    expect(s.alerts).toEqual([{ at: now.toISOString(), kind: "warn", delivered: false }]);
    const text = [...formatSummary(s), JSON.stringify(s)].join("\n");
    expect(text).not.toContain("ntfy.sh");
    expect(text).not.toContain("debug");
    expect(text).toContain("12:00 warn (not delivered)");
  });
});

describe("MG4-R6: a clock that moved back", () => {
  it("treats a last-sent time in the future as an expired cooldown", () => {
    const future: AlertState = {
      version: 1,
      level: "ok",
      open: false,
      last: { warn: { at: "2026-11-30T14:00:00.000Z", delivered: true } },
      history: [],
    };
    expect(planAlert(future, "warn", Date.parse("2026-11-30T12:00:00Z"), DEFAULT_ALERT).send).toBe(
      "warn",
    );
  });

  it("status orders samples by time, not by file order", async () => {
    const home = scratchHome(null);
    const c = clock();
    c.advance(10 * MIN);
    await takeSample(sampleDeps(home, c, () => ({ swapUsedGb: 2 })));
    c.advance(-5 * MIN);
    await takeSample(sampleDeps(home, c, () => ({ swapUsedGb: 3 })));
    const s = summarizeHour(home, new Date(Date.parse("2026-11-30T12:11:00Z")));
    expect(s.lastAt).toBe("2026-11-30T12:10:00.000Z");
  });
});

describe("MG4-R7: a torn last line never swallows the next sample", () => {
  it("starts the next line on a line of its own", async () => {
    const home = scratchHome(null);
    const c = clock();
    const deps = sampleDeps(home, c, () => ({}));
    await takeSample(deps);
    appendFileSync(samplesPath(home), '{"torn":');
    c.advance(MIN);
    await takeSample(deps);
    const seen = readSamples(home, Date.parse("2026-11-30T11:59:00Z"), c.now().getTime());
    expect(seen.map((l) => l.time)).toEqual([
      "2026-11-30T12:00:00.000Z",
      "2026-11-30T12:01:00.000Z",
    ]);
  });
});

describe("MG4-R8: the swap warning needs time, not just calls", () => {
  it("five samples over 8 GB within seconds do not warn", async () => {
    const l = await open();
    const home = scratchHome(alertYaml(l.url));
    const c = clock();
    const deps = sampleDeps(home, c, () => ({ swapUsedGb: 9 }));
    let level = "";
    for (let i = 0; i < 5; i++) {
      const r = await takeSample(deps);
      if (r.ok) level = r.line.level;
      c.advance(1000);
    }
    expect(level).toBe("ok");
    expect(l.received).toHaveLength(0);
  });

  it("warnForSamples 1 warns on the sample itself, whatever came before", () => {
    const f = { swapUsedGb: 9, swapFreeGb: 5, diskFreeGb: 40, load: 5 };
    const one = { ...DEFAULT_ALERT, warnForSamples: 1 };
    expect(levelFor(f, [{ ...f, swapUsedGb: 1 }], one).level).toBe("warn");
  });
});
