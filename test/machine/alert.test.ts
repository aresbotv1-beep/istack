import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type AlertState, alertBody, planAlert, recordDelivery } from "../../src/machine/alert.js";
import { DEFAULT_ALERT, loadAlertSettings, loadMachineConfig } from "../../src/machine/check.js";
import { defaultMachineYaml } from "../../src/machine/install.js";
import { takeSample } from "../../src/machine/sample.js";
import { scratchHome } from "./helpers.js";
import { alertYaml, clock, listener, SECRET_TOP, sampleDeps } from "./sample-helpers.js";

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

/** The words an alert may use besides its numbers and the owner's label. */
const VOCABULARY = [
  "swap",
  "GB",
  "used",
  "free",
  "disk",
  "load",
  "warn",
  "alarm",
  "back",
  "to",
  "normal",
  "unknown",
];

/** What is left of a payload once the label and the fixed words are removed: numbers only. */
function leftover(text: string, label: string): string {
  let rest = text.split(label).join(" ");
  for (const w of VOCABULARY) rest = rest.replace(new RegExp(`\\b${w}\\b`, "g"), " ");
  return rest;
}

describe("receipt (a): alert payloads carry numbers only", () => {
  it("never contains a path, a process name, a command or a project name", async () => {
    const l = await open();
    const home = scratchHome(alertYaml(l.url));
    const c = clock();
    let fig = { swapUsedGb: 20, diskFreeGb: 8, load: 87.4 };
    const deps = sampleDeps(home, c, () => fig);
    await takeSample(deps); // alarm
    c.advance(MIN);
    fig = { swapUsedGb: 1, diskFreeGb: 200, load: 2 };
    await takeSample(deps); // recovery
    expect(l.received).toHaveLength(2);
    const sent = [
      ...l.received.map((r) => r.body),
      ...l.received.flatMap((r) => [String(r.headers.title ?? ""), String(r.headers.tags ?? "")]),
    ];
    for (const text of sent) {
      expect(text).not.toContain("/");
      for (const p of SECRET_TOP) {
        expect(text).not.toContain(p.name);
        for (const word of p.name.split(/[^A-Za-z]+/).filter((w) => w.length > 3)) {
          expect(text.toLowerCase()).not.toContain(word.toLowerCase());
        }
      }
      expect(text).not.toContain("acme");
      expect(text).not.toContain("127.0.0.1");
      expect(text).not.toContain("istack-test-topic");
      expect(leftover(text, "mini"), text).toMatch(/^[\d\s.,:()-]*$/);
    }
  });

  it("builds every kind of body from numbers and the label alone", () => {
    const fig = { swapUsedGb: 14.234, swapFreeGb: 0.4, diskFreeGb: 41.2, load: 87.4 };
    expect(alertBody("alarm", fig, "mini")).toBe(
      "mini: swap 14.2 GB used, disk 41 GB free, load 87 (alarm)",
    );
    expect(alertBody("warn", { ...fig, load: 3.14 }, "mini")).toBe(
      "mini: swap 14.2 GB used, disk 41 GB free, load 3.1 (warn)",
    );
    expect(
      alertBody("recovery", { swapUsedGb: 2, swapFreeGb: 1, diskFreeGb: 41, load: 3 }, "mini"),
    ).toBe("mini: back to normal. swap 2.0 GB used, disk 41 GB free, load 3.0");
    expect(
      alertBody(
        "alarm",
        { swapUsedGb: null, swapFreeGb: null, diskFreeGb: null, load: null },
        "mini",
      ),
    ).toBe("mini: swap unknown, disk unknown, load unknown (alarm)");
  });

  it("refuses a label that could carry a path or a name, and an alert URL that is not https", () => {
    for (const yaml of [
      "alert:\n  label: clients/acme\n",
      "alert:\n  label: a very long label that is surely not short\n",
      "alert:\n  url: http://ntfy.sh/topic\n",
      "alert:\n  url: ftp://example.com/x\n",
      "alert:\n  url: not a url\n",
      "alert:\n  urll: https://ntfy.sh/x\n",
    ]) {
      expect(loadAlertSettings(scratchHome(yaml)).ok, yaml).toBe(false);
      expect(loadMachineConfig(scratchHome(yaml)).ok, yaml).toBe(false);
    }
    const ok = loadAlertSettings(
      scratchHome("alert:\n  url: https://ntfy.sh/abc\n  label: mini\n"),
    );
    expect(ok).toEqual({
      ok: true,
      alert: { ...DEFAULT_ALERT, url: "https://ntfy.sh/abc", label: "mini" },
    });
    // http only to this machine itself, so a local relay (and the tests) can listen.
    expect(loadAlertSettings(scratchHome("alert:\n  url: http://127.0.0.1:8080/t\n")).ok).toBe(
      true,
    );
  });

  it("documents a valid alert block in the default machine.yaml", () => {
    const text = defaultMachineYaml();
    const block = text
      .split("\n")
      .filter((l) => l.startsWith("# alert:") || l.startsWith("#   "))
      .map((l) => l.slice(2).replace("<your-private-topic>", "abc"))
      .join("\n");
    expect(loadAlertSettings(scratchHome(`${block}\n`))).toEqual({
      ok: true,
      alert: { ...DEFAULT_ALERT, url: "https://ntfy.sh/abc" },
    });
  });

  it("keeps the alert URL out of machine check's thresholds", () => {
    const home = scratchHome("alert:\n  url: https://ntfy.sh/secret-topic\n");
    const r = loadMachineConfig(home);
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r)).not.toContain("secret-topic");
  });
});

describe("receipt (b): a held condition alerts once in 60 min, then recovery sends once", () => {
  it("holds an alarm for 59 minutes with one alert, then sends one recovery", async () => {
    const l = await open();
    const home = scratchHome(alertYaml(l.url));
    const c = clock();
    let fig = { swapUsedGb: 20, diskFreeGb: 200, load: 50 };
    const deps = sampleDeps(home, c, () => fig);
    for (let i = 0; i < 60; i++) {
      await takeSample(deps);
      c.advance(MIN);
    }
    expect(l.received.map((r) => r.body)).toEqual([
      "mini: swap 20.0 GB used, disk 200 GB free, load 50 (alarm)",
    ]);
    fig = { swapUsedGb: 1, diskFreeGb: 200, load: 3 };
    for (let i = 0; i < 5; i++) {
      await takeSample(deps);
      c.advance(MIN);
    }
    expect(l.received.map((r) => r.body)).toEqual([
      "mini: swap 20.0 GB used, disk 200 GB free, load 50 (alarm)",
      "mini: back to normal. swap 1.0 GB used, disk 200 GB free, load 3.0",
    ]);
  });

  it("reminds once more only after the 60 minutes are up", () => {
    let state: AlertState | null = null;
    const sent: string[] = [];
    const start = Date.parse("2026-11-30T12:00:00Z");
    for (let m = 0; m <= 125; m++) {
      const plan = planAlert(state, "alarm", start + m * MIN, DEFAULT_ALERT);
      if (plan.send) sent.push(`${m}:${plan.send}`);
      state = plan.state;
    }
    expect(sent).toEqual(["0:alarm", "60:alarm", "120:alarm"]);
  });

  it("does not repeat a warn when the machine flaps across the line", () => {
    let state: AlertState | null = null;
    const sent: string[] = [];
    const start = Date.parse("2026-11-30T12:00:00Z");
    for (let m = 0; m < 50; m++) {
      const now = start + m * MIN;
      const plan = planAlert(state, m % 2 === 0 ? "warn" : "ok", now, DEFAULT_ALERT);
      state = plan.state;
      if (plan.send) {
        sent.push(`${m}:${plan.send}`);
        // Every message arrives (MG4-R2: only a delivered warn earns a recovery).
        state = recordDelivery(state, plan.send, new Date(now).toISOString(), true);
      }
    }
    expect(sent).toEqual(["0:warn", "1:recovery"]);
  });
});

describe("receipt (c): readings stepping down give exactly one warn, one alarm and one recovery", () => {
  it("posts them in order to the local listener, with ntfy headers", async () => {
    const l = await open();
    const home = scratchHome(alertYaml(l.url));
    const c = clock();
    // ok, then swap climbs past the warn line for 5 samples, then past the alarm line, then eases
    // back to warn (no message) and back to normal.
    const steps = [2, 9, 9.5, 10, 10.5, 11, 11, 17, 18, 18, 12, 11, 3, 2, 2];
    let i = 0;
    const deps = sampleDeps(home, c, () => ({
      swapUsedGb: steps[i] as number,
      diskFreeGb: 150,
      load: 40,
    }));
    const levels: string[] = [];
    for (i = 0; i < steps.length; i++) {
      const r = await takeSample(deps);
      if (!r.ok) throw new Error(r.reason);
      levels.push(r.line.level);
      c.advance(MIN);
    }
    expect(levels).toEqual([
      "ok",
      "ok",
      "ok",
      "ok",
      "ok",
      "warn",
      "warn",
      "alarm",
      "alarm",
      "alarm",
      "warn",
      "warn",
      "ok",
      "ok",
      "ok",
    ]);
    expect(l.received.map((r) => r.body)).toEqual([
      "mini: swap 11.0 GB used, disk 150 GB free, load 40 (warn)",
      "mini: swap 17.0 GB used, disk 150 GB free, load 40 (alarm)",
      "mini: back to normal. swap 3.0 GB used, disk 150 GB free, load 40",
    ]);
    expect(l.received.every((r) => r.method === "POST")).toBe(true);
    expect(l.received.map((r) => r.headers.priority)).toEqual(["4", "5", "3"]);
    expect(l.received.map((r) => r.headers.title)).toEqual([
      "mini warn",
      "mini alarm",
      "mini back to normal",
    ]);
    const lines = readFileSync(join(home, "machine", "samples.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(lines).toHaveLength(steps.length);
    expect(lines.map((x) => JSON.parse(x).alert).filter(Boolean)).toEqual([
      "warn",
      "alarm",
      "recovery",
    ]);
  });

  it("warns at once on low disk, and alarms on lower disk", async () => {
    const l = await open();
    const home = scratchHome(alertYaml(l.url));
    const c = clock();
    const disk = [100, 19, 19, 9, 50];
    let i = 0;
    const deps = sampleDeps(home, c, () => ({
      swapUsedGb: 1,
      diskFreeGb: disk[i] as number,
      load: 1,
    }));
    for (i = 0; i < disk.length; i++) {
      await takeSample(deps);
      c.advance(MIN);
    }
    expect(l.received.map((r) => r.body.match(/\((\w+)\)$/)?.[1] ?? "recovery")).toEqual([
      "warn",
      "alarm",
      "recovery",
    ]);
  });

  it("sends nothing and keeps no alert state when alert.url is not set", async () => {
    const home = scratchHome(null);
    const c = clock();
    const deps = sampleDeps(home, c, () => ({ swapUsedGb: 30, diskFreeGb: 5 }));
    const r = await takeSample(deps);
    expect(r.ok && r.line.level).toBe("alarm");
    expect(r.ok && r.line.alert).toBeNull();
    expect(existsSync(join(home, "machine", "alert-state.json"))).toBe(false);
  });
});

describe("receipt (d): a slow or failing alert endpoint never fails the sample", () => {
  for (const mode of ["hang", "500"] as const) {
    it(`writes the line and reports the failure when the endpoint ${mode === "hang" ? "hangs" : "returns 500"}`, async () => {
      const l = await open(mode);
      const home = scratchHome(alertYaml(l.url));
      const c = clock();
      const deps = sampleDeps(home, c, () => ({ swapUsedGb: 20 }), { alertTimeoutMs: 300 });
      const started = Date.now();
      const r = await takeSample(deps);
      expect(Date.now() - started).toBeLessThan(3000);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.alert).toMatchObject({ kind: "alarm", delivered: false });
      expect(r.alert?.reason).toMatch(mode === "hang" ? /timed out after 300 ms/ : /HTTP 500/);
      expect(r.alert?.reason).not.toContain("istack-test-topic");
      const lines = readFileSync(join(home, "machine", "samples.jsonl"), "utf8")
        .trim()
        .split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] as string)).toMatchObject({ level: "alarm", alert: "alarm" });
      const state = JSON.parse(readFileSync(join(home, "machine", "alert-state.json"), "utf8"));
      expect(state.history.at(-1)).toMatchObject({ kind: "alarm", delivered: false });
      expect(l.received).toHaveLength(1);
    });
  }

  it("retries a failed alert after 5 minutes, not every minute", async () => {
    const l = await open("500");
    const home = scratchHome(alertYaml(l.url));
    const c = clock();
    const deps = sampleDeps(home, c, () => ({ swapUsedGb: 20 }), { alertTimeoutMs: 300 });
    for (let m = 0; m <= 10; m++) {
      await takeSample(deps);
      c.advance(MIN);
    }
    expect(l.received).toHaveLength(3); // minutes 0, 5 and 10
  });
});
