import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { parseDuration, runHeavyCli } from "../../src/machine/cli.js";
import { backgroundCommand, type Gate, runHeavy } from "../../src/machine/heavy.js";
import { platformLocker } from "../../src/machine/slots.js";
import { istack, requireBuild, scratchHome } from "./helpers.js";

beforeAll(requireBuild);

/** A clock that only moves when the queue sleeps, so waits take no real time. */
function fakeClock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

function base(home: string, gates: Gate[], err: string[]) {
  return {
    slots: 2,
    waitMaxMs: 60_000,
    pollMs: 5000,
    background: false,
    home,
    locker: platformLocker(),
    gate: async () => (gates.length > 1 ? (gates.shift() as Gate) : (gates[0] as Gate)),
    err: (l: string) => err.push(l),
    ...fakeClock(),
  };
}

describe("istack heavy: the machine check gate", () => {
  it("waits while the machine says wait, printing the reason once, then starts", async () => {
    const home = scratchHome(null);
    const marker = join(home, "ran");
    const err: string[] = [];
    const busy: Gate = {
      status: "wait",
      reason: "swap used 6.0 GB is over the 4 GB limit",
      warnings: [],
    };
    const code = await runHeavy({
      ...base(home, [busy, busy, { status: "ok", warnings: [] }], err),
      cmd: ["sh", "-c", `touch '${marker}'`],
    });
    expect(code).toBe(0);
    expect(existsSync(marker)).toBe(true);
    expect(err).toEqual([
      "waiting: the machine is busy: swap used 6.0 GB is over the 4 GB limit",
      "starting on slot 0",
    ]);
  });

  it("gives up after --wait-max with exit 75 and the reason, without running the command", async () => {
    const home = scratchHome(null);
    const marker = join(home, "ran");
    const err: string[] = [];
    const code = await runHeavy({
      ...base(
        home,
        [{ status: "wait", reason: "disk free 2.0 GB on /h is under 10 GB", warnings: [] }],
        err,
      ),
      cmd: ["sh", "-c", `touch '${marker}'`],
    });
    expect(code).toBe(75);
    expect(existsSync(marker)).toBe(false);
    expect(err.at(-1)).toBe(
      "gave up waiting after 1m: the machine is busy: disk free 2.0 GB on /h is under 10 GB",
    );
  });

  it("starts anyway, with a warning, when the machine cannot be read (never a stuck queue)", async () => {
    const home = scratchHome(null);
    const err: string[] = [];
    const code = await runHeavy({
      ...base(home, [{ status: "error", reason: "no sysctl" }], err),
      cmd: ["true"],
    });
    expect(code).toBe(0);
    expect(err).toEqual(["machine check could not run (no sysctl); starting anyway"]);
  });

  it("times out for real through the CLI when machine.yaml makes the machine always busy", async () => {
    // Only disk can trip, whatever this computer's swap looks like today.
    const home = scratchHome("swapUsedMaxGb: 1024\nswapOutMaxMBps: 10000\ndiskFreeMinGb: 100000\n");
    const marker = join(home, "ran");
    const r = await istack(home, [
      "heavy",
      "--wait-max",
      "1s",
      "--poll",
      "0.2s",
      "--interval",
      "0",
      "--",
      "sh",
      "-c",
      `touch '${marker}'`,
    ]).done;
    expect(r.code).toBe(75);
    expect(r.err).toMatch(/waiting: the machine is busy: disk free .* is under 100000 GB/);
    expect(r.err).toMatch(/gave up waiting after 1s: the machine is busy: disk free/);
    expect(existsSync(marker)).toBe(false);
  }, 10_000);
});

describe("istack heavy: background priority", () => {
  it("wraps the command in taskpolicy on macOS and nice on Linux, unless --no-background", () => {
    expect(backgroundCommand(["npm", "test"], true, "darwin")).toEqual([
      "taskpolicy",
      "-c",
      "background",
      "npm",
      "test",
    ]);
    expect(backgroundCommand(["npm", "test"], true, "linux")).toEqual([
      "nice",
      "-n",
      "10",
      "npm",
      "test",
    ]);
    expect(backgroundCommand(["npm", "test"], false, "darwin")).toEqual(["npm", "test"]);
  });

  it("really runs the job at a lower priority than --no-background", async () => {
    const home = scratchHome();
    // macOS shows the background clamp in `pri`; Linux shows nice in `ni`.
    const field = process.platform === "darwin" ? "pri=" : "ni=";
    const job = ["--", "sh", "-c", `ps -o ${field} -p $$`];
    const bg = await istack(home, ["heavy", "--interval", "0", ...job]).done;
    const fg = await istack(home, ["heavy", "--interval", "0", "--no-background", ...job]).done;
    expect(bg.code, bg.err).toBe(0);
    expect(fg.code, fg.err).toBe(0);
    const value = (s: string) => Number(s.trim());
    if (process.platform === "darwin") expect(value(bg.out)).toBeLessThan(value(fg.out));
    else expect(value(bg.out) - value(fg.out)).toBe(10);
  }, 10_000);
});

describe("istack heavy: usage", () => {
  const io = (err: string[]) => ({
    cwd: "/",
    out: () => {},
    err: (l: string) => err.push(l),
    env: { ISTACK_HOME: scratchHome(null) },
  });

  it("needs -- and a command, and sane flag values (exit 2)", async () => {
    const err: string[] = [];
    expect(await runHeavyCli(["npm", "test"], io(err))).toBe(2);
    expect(await runHeavyCli(["--"], io(err))).toBe(2);
    expect(await runHeavyCli(["--slots", "0", "--", "true"], io(err))).toBe(2);
    expect(await runHeavyCli(["--wait-max", "soon", "--", "true"], io(err))).toBe(2);
    expect(await runHeavyCli(["--bogus", "--", "true"], io(err))).toBe(2);
    expect(err.join("\n")).toMatch(/usage: istack heavy/);
  });

  it("parses durations", () => {
    expect(parseDuration("30m")).toBe(1_800_000);
    expect(parseDuration("1.5s")).toBe(1500);
    expect(parseDuration("250ms")).toBe(250);
    expect(parseDuration("5")).toBe(5000);
    expect(parseDuration("2h")).toBe(7_200_000);
    expect(parseDuration("soon")).toBeUndefined();
  });
});
