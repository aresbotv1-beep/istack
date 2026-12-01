import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { CliIo } from "../../src/cli.js";
import { DEFAULT_THRESHOLDS, decide, loadMachineConfig } from "../../src/machine/check.js";
import { runHeavyCli, runMachineCli } from "../../src/machine/cli.js";
import { type Gate, runHeavy } from "../../src/machine/heavy.js";
import {
  parseLoadAvg,
  parseSwapUsage,
  parseVmStat,
  type ReadDeps,
  readMachine,
} from "../../src/machine/readings.js";
import { platformLocker, sameFile } from "../../src/machine/slots.js";
import { CLI, istack, requireBuild, scratchHome, until } from "./helpers.js";

beforeAll(requireBuild);

const GB = 2 ** 30;
const VM = (n: string, page = "16384") =>
  `Mach Virtual Memory Statistics: (page size of ${page} bytes)\nSwapouts:   ${n}.\n`;

/** A Mac whose commands answer from `answers`; a missing answer is a failed command. */
function mac(
  answers: Record<string, string | string[] | undefined>,
  disks?: Record<string, number>,
): ReadDeps {
  const left: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(answers))
    if (v !== undefined) left[k] = Array.isArray(v) ? [...v] : [v];
  let clock = 0; // a monotonic clock that sleep advances by exactly what was asked
  return {
    platform: "darwin",
    diskPaths: Object.keys(disks ?? { "/work": 50 }),
    exec: (cmd, args) => {
      const list = left[[cmd, ...args].join(" ")];
      if (!list) return { code: 1, stdout: "", stderr: "failed" };
      return { code: 0, stdout: (list.length > 1 ? list.shift() : list[0]) as string, stderr: "" };
    },
    readFile: () => {
      throw new Error("no /proc on a Mac");
    },
    statfs: (path) => ({ bavail: (disks ?? { "/work": 50 })[path] ?? 0, bsize: GB, blocks: 400 }),
    sleep: async (ms) => {
      clock += ms;
    },
    monotonic: () => clock,
    now: () => new Date("2026-11-30T18:00:00Z"),
  };
}

const SWAP_OK = "total = 2.00G  used = 0.50G  free = 1.50G  (encrypted)";
const SWAP_BAD = "total = 12.00G  used = 6.00G  free = 6.00G  (encrypted)";
const LOAD = "{ 1.00 1.00 1.00 }";

describe("MG3-02 a gating metric that cannot be read is an explicit, loud unknown", () => {
  it("lists swapOut as unknown when vm_stat fails, and warns naming it", async () => {
    const r = await readMachine(
      mac({ "sysctl -n vm.swapusage": SWAP_OK, "sysctl -n vm.loadavg": LOAD }),
      5,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.readings.swapOut).toBeNull();
    expect(r.readings.unknown.map((u) => u.metric)).toContain("swapOut");
    const v = decide(r.readings, DEFAULT_THRESHOLDS);
    expect(v.status).toBe("ok"); // fail-open, by decision
    expect(v.warnings.join("\n")).toMatch(/swap-out rate could not be read/);
  });

  it("shows unknown in check --json and warns on stderr", async () => {
    const home = scratchHome(null);
    const { cli, out, err } = io(home);
    const code = await runMachineCli(["check", "--json"], cli, {
      read: (s) =>
        readMachine(mac({ "sysctl -n vm.swapusage": SWAP_OK, "sysctl -n vm.loadavg": LOAD }), s),
    });
    expect(code).toBe(0);
    const json = JSON.parse(out.join("\n"));
    expect(json.unknown.map((u: { metric: string }) => u.metric)).toContain("swapOut");
    expect(err.join("\n")).toMatch(/warning: swap-out rate could not be read/);
  });
});

describe("MG3-05 one failed metric never cancels another's verdict", () => {
  it("still waits on swap used when the load average cannot be read", async () => {
    const r = await readMachine(mac({ "sysctl -n vm.swapusage": SWAP_BAD }), 0);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // The gate-1 limit, pinned: the subject is the unreadable load, not the default.
    expect(decide(r.readings, { ...DEFAULT_THRESHOLDS, swapUsedMaxGb: 4 }).status).toBe("wait");
    expect(r.readings.unknown.map((u) => u.metric)).toContain("load");
  });
});

describe("MG3-06 malformed samples are unknown, never 0 and never healthy", () => {
  it("rejects malformed numbers in each parser", () => {
    expect(parseSwapUsage("total = 12.00G  used = 5..0G  free = 7.00G")).toBeNull();
    expect(parseVmStat(VM("100.5"))).toBeNull();
    expect(parseVmStat(VM("100", "0"))).toBeNull();
    expect(parseLoadAvg("{ . 0.50 0.75 }")).toBeNull();
    expect(parseSwapUsage("total = 1.00G  used = 3.00G  free = 0.00G")).toBeNull(); // used > total
  });

  it("marks malformed swap and a counter that goes backwards as unknown", async () => {
    const r = await readMachine(
      mac({
        "sysctl -n vm.swapusage": "total = 12.00G  used = 5..0G  free = 7.00G",
        vm_stat: [VM("2000"), VM("1000")],
        "sysctl -n vm.loadavg": LOAD,
        "sysctl -n kern.memorystatus_vm_pressure_level": "1",
      }),
      5,
    );
    expect(r.ok && r.readings.unknown.map((u) => u.metric).sort()).toEqual(["swap", "swapOut"]);
  });
});

describe("MG3-10 the disk gate measures the working volume and ISTACK_HOME's volume", () => {
  it("gates on the smaller of the two", async () => {
    const r = await readMachine(
      mac(
        { "sysctl -n vm.swapusage": SWAP_OK, "sysctl -n vm.loadavg": LOAD },
        { "/work": 200, "/istack": 3 },
      ),
      0,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.readings.disks.map((d) => d.path)).toEqual(["/work", "/istack"]);
    expect(decide(r.readings, DEFAULT_THRESHOLDS).reasons).toEqual([
      "disk free 3.0 GB on /istack is under 10 GB",
    ]);
  });
});

describe("MG3-09 flags and machine.yaml have sane bounds", () => {
  it("rejects too many slots, infinite or over-long durations (exit 2)", async () => {
    const err: string[] = [];
    const cli = { ...io(scratchHome()).cli, err: (l: string) => err.push(l) };
    for (const flags of [
      ["--slots", "65"],
      ["--slots", "9007199254740992"],
      ["--poll", `${"9".repeat(311)}ms`],
      ["--wait-max", `${"9".repeat(311)}ms`],
      ["--poll", "25h"],
    ]) {
      expect(
        await runHeavyCli([...flags, "--interval", "0", "--", "true"], cli),
        flags.join(" "),
      ).toBe(2);
    }
    expect(await runHeavyCli(["--interval", "25h", "--", "true"], cli)).toBe(2);
    expect(await runMachineCli(["check", "--interval", "2147483648ms"], cli)).toBe(2);
  });

  it("rejects absurd machine.yaml values", () => {
    for (const yaml of [
      "swapUsedMaxGb: 1e300\n",
      "swapOutMaxMBps: 1e300\n",
      "slots: 65\n",
      "diskFreeMinGb: 1e9\n",
    ]) {
      expect(loadMachineConfig(scratchHome(yaml)).ok, yaml).toBe(false);
    }
  });
});

describe("MG3-08 a job never starts after --wait-max has expired", () => {
  it("gives up instead of starting on an attempt after the deadline", async () => {
    let clock = 0;
    const err: string[] = [];
    const home = scratchHome(null);
    const code = await runHeavy({
      cmd: ["sh", "-c", `touch '${join(home, "ran")}'`],
      slots: 1,
      waitMaxMs: 100,
      pollMs: 100,
      background: false,
      home,
      locker: platformLocker(),
      gate: async (): Promise<Gate> =>
        clock < 100
          ? { status: "wait", reason: "busy", warnings: [] }
          : { status: "ok", warnings: [] },
      err: (l) => err.push(l),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms + 1;
      },
    });
    expect(code).toBe(75);
    expect(existsSync(join(home, "ran"))).toBe(false);
  });
});

describe("MG3-03 slot files: no symlinks, regular files only, 0600, same inode", () => {
  it("refuses a slots directory that is a symlink, leaving its target alone", async () => {
    const home = scratchHome();
    const elsewhere = join(home, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "slot-0.lock"), "KEEP ME\n");
    mkdirSync(join(home, "machine"));
    symlinkSync(elsewhere, join(home, "machine", "slots"));
    const r = await istack(home, ["heavy", "--interval", "0", "--", "true"]).done;
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/symlink/);
    expect(readFileSync(join(elsewhere, "slot-0.lock"), "utf8")).toBe("KEEP ME\n");
  });

  it("refuses a slot file that is a symlink, leaving its target alone", async () => {
    const home = scratchHome();
    const sentinel = join(home, "sentinel");
    writeFileSync(sentinel, "KEEP ME\n");
    mkdirSync(join(home, "machine", "slots"), { recursive: true });
    symlinkSync(sentinel, join(home, "machine", "slots", "slot-0.lock"));
    const r = await istack(home, ["heavy", "--interval", "0", "--", "true"]).done;
    expect(r.code).toBe(2);
    expect(readFileSync(sentinel, "utf8")).toBe("KEEP ME\n");
  });

  it("refuses a slot that is not a regular file", async () => {
    const home = scratchHome();
    mkdirSync(join(home, "machine", "slots", "slot-0.lock"), { recursive: true });
    const r = await istack(home, ["heavy", "--interval", "0", "--", "true"]).done;
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/not a regular file|EISDIR/);
  });

  it("creates slot files with mode 0600", async () => {
    const home = scratchHome();
    const r = await istack(home, ["heavy", "--interval", "0", "--", "true"]).done;
    expect(r.code, r.err).toBe(0);
    expect(lstatSync(join(home, "machine", "slots", "slot-0.lock")).mode & 0o777).toBe(0o600);
  });

  it("can tell when a path no longer names the open file", async () => {
    const home = scratchHome(null);
    const path = join(home, "slot-0.lock");
    const result = await platformLocker()(path);
    expect(result.status).toBe("held");
    if (result.status !== "held") return;
    expect(sameFile(result.lock.fd, path)).toBe(true);
    renameSync(path, `${path}.moved`);
    writeFileSync(path, "");
    expect(sameFile(result.lock.fd, path)).toBe(false);
    await result.lock.release();
  });
});

describe("MG3-03 a renamed active slot still counts toward the cap", () => {
  it("refuses a second job when the held slot file was renamed inside the slots directory", async () => {
    const home = scratchHome();
    const pidFile = join(home, "job.pid");
    const slot = join(home, "machine", "slots", "slot-0.lock");
    const holder = istack(home, [
      "heavy",
      "--slots",
      "1",
      "--interval",
      "0",
      "--",
      "sh",
      "-c",
      `echo $$ > '${pidFile}'; exec sleep 30`,
    ]);
    let job: number | undefined;
    try {
      expect(
        await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0, 5000),
      ).toBe(true);
      job = Number(readFileSync(pidFile, "utf8"));
      renameSync(slot, `${slot}.saved`);
      const second = await istack(home, [
        "heavy",
        "--slots",
        "1",
        "--wait-max",
        "0",
        "--interval",
        "0",
        "--",
        "true",
      ]).done;
      expect(second.code, "a second job started beside a renamed held slot").toBe(75);
    } finally {
      holder.child.kill("SIGKILL");
      if (job) kill(job);
    }
  }, 20_000);
});

describe("MG3-10 no disk path to measure is an unknown, not a pass", () => {
  it("lists disk as unknown when there are no paths", async () => {
    const deps = {
      ...mac({ "sysctl -n vm.swapusage": SWAP_OK, "sysctl -n vm.loadavg": LOAD }),
      diskPaths: [],
    };
    const r = await readMachine(deps, 0);
    expect(r.ok && r.readings.unknown.map((u) => u.metric)).toContain("disk");
  });
});

const hasPython = (() => {
  try {
    return execFileSync("python3", ["-c", "print(1)"], { encoding: "utf8" }).trim() === "1";
  } catch {
    return false;
  }
})();

describe("R2-1 the slot stays taken while the job's process group has members", () => {
  it.skipIf(!hasPython)(
    "keeps the slot after a python launcher exits until the sleep it spawned ends",
    async () => {
      const home = scratchHome();
      const pidFile = join(home, "sleep.pid");
      // Python closes fd 3 for its children (close_fds=True), so only the group can hold the slot.
      const launcher = `import subprocess, sys
p = subprocess.Popen(["sleep", "30"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
open(sys.argv[1], "w").write(str(p.pid))`;
      let sleeper: number | undefined;
      try {
        const first = await istack(home, [
          "heavy",
          "--slots",
          "1",
          "--interval",
          "0",
          "--",
          "python3",
          "-c",
          launcher,
          pidFile,
        ]).done;
        expect(first.code, first.err).toBe(0);
        sleeper = Number(readFileSync(pidFile, "utf8"));
        expect(alive(sleeper)).toBe(true);
        const blocked = await istack(home, [
          "heavy",
          "--slots",
          "1",
          "--wait-max",
          "0",
          "--interval",
          "0",
          "--",
          "true",
        ]).done;
        expect(blocked.code, "a second job started while the launcher's child still ran").toBe(75);
        expect(blocked.err).toMatch(/session \d+/);
        kill(sleeper);
        await until(() => !alive(sleeper as number), 2000);
        const freed = await istack(home, [
          "heavy",
          "--slots",
          "1",
          "--wait-max",
          "0",
          "--interval",
          "0",
          "--",
          "true",
        ]).done;
        expect(freed.code, freed.err).toBe(0);
      } finally {
        if (sleeper) kill(sleeper);
      }
    },
    20_000,
  );
});

describe("R2-2 heavy never touches files in the slots directory other than its own slot", () => {
  it("leaves an unrelated file byte-identical, mode included", async () => {
    const home = scratchHome();
    const dir = join(home, "machine", "slots");
    mkdirSync(dir, { recursive: true });
    const readme = join(dir, "README");
    writeFileSync(readme, "notes about these slots\n", { mode: 0o644 });
    const before = { text: readFileSync(readme, "utf8"), mode: lstatSync(readme).mode };
    const r = await istack(home, ["heavy", "--interval", "0", "--", "true"]).done;
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(readme, "utf8")).toBe(before.text);
    expect(lstatSync(readme).mode).toBe(before.mode);
  }, 10_000);
});

/** Runs `istack heavy <args>` with `file` open as the caller's own fd 3. */
function withCallerFd3(home: string, file: string, args: string[]) {
  const fd = openSync(file, "r");
  const child = spawn(process.execPath, [CLI, "heavy", ...args], {
    env: { ...process.env, ISTACK_HOME: home },
    stdio: ["ignore", "pipe", "pipe", fd],
  });
  closeSync(fd);
  let out = "";
  let err = "";
  child.stdout?.on("data", (d) => {
    out += d;
  });
  child.stderr?.on("data", (d) => {
    err += d;
  });
  return new Promise<{ code: number | null; out: string; err: string }>((ok) =>
    child.on("close", (code) => ok({ code, out, err })),
  );
}

describe("R3-1 the slot is fd 9, so a caller's own fds are never shadowed", () => {
  it("gives the job only stdin, stdout, stderr and the slot on fd 9 (R5)", async () => {
    const home = scratchHome();
    const mine = join(home, "callers-fd3.txt");
    writeFileSync(mine, "caller data\n");
    const r = await withCallerFd3(home, mine, [
      "--interval",
      "0",
      "--",
      "sh",
      "-c",
      'cat <&3 2>/dev/null || echo "no fd 3"; echo "slot fd $ISTACK_HEAVY_SLOT_FD"; cat <&9',
    ]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/^no fd 3\nslot fd 9\n\{"pid":\d+,"sid":\d+,"program":"sh"/);
  }, 10_000);

  it("never hands the slot to the job as fd 3", async () => {
    const home = scratchHome();
    const r = await istack(home, [
      "heavy",
      "--interval",
      "0",
      "--",
      "sh",
      "-c",
      'if cat <&3; then echo "fd 3 was open"; else echo "no fd 3"; fi',
    ]).done;
    expect(r.code, r.err).toBe(0);
    expect(r.out.trim()).toBe("no fd 3");
  }, 10_000);
});

describe("MG3-11 slot notes hold no arguments (and stay after release, R3)", () => {
  it("notes only pid, session, command name and start time", async () => {
    const home = scratchHome();
    const slot = join(home, "machine", "slots", "slot-0.lock");
    const seen = join(home, "seen");
    const r = await istack(home, [
      "heavy",
      "--interval",
      "0",
      "--",
      "sh",
      "-c",
      'cat "$1" > "$2"',
      "dummy-secret=REVIEW_ONLY",
      slot,
      seen,
    ]).done;
    expect(r.code, r.err).toBe(0);
    const note = readFileSync(seen, "utf8");
    expect(note).toMatch(/^\{"pid":\d+,"sid":\d+,"program":"sh","since":"\d{4}-/);
    expect(note).not.toMatch(/REVIEW_ONLY|cat/);
    expect(readFileSync(slot, "utf8")).toBe(note);
  });
});

describe("MG3-07 a nested istack heavy runs straight through", () => {
  it("does not wait on the slot its own parent holds", async () => {
    const home = scratchHome();
    const r = await istack(home, [
      "heavy",
      "--slots",
      "1",
      "--interval",
      "0",
      "--",
      process.execPath,
      CLI,
      "heavy",
      "--slots",
      "1",
      "--wait-max",
      "0",
      "--interval",
      "0",
      "--",
      "sh",
      "-c",
      "echo inner-ran",
    ]).done;
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/inner-ran/);
    expect(r.err).toMatch(/already inside heavy slot/);
  }, 10_000);
});

describe("MG3-01 / MG3-04 the slot lasts as long as the job tree", () => {
  it("keeps the slot when only the heavy wrapper is SIGKILLed, frees it when the job dies", async () => {
    const home = scratchHome();
    const pidFile = join(home, "job.pid");
    const holder = istack(home, [
      "heavy",
      "--slots",
      "1",
      "--interval",
      "0",
      "--",
      "sh",
      "-c",
      `echo $$ > '${pidFile}'; exec sleep 30`,
    ]);
    let job: number | undefined;
    try {
      expect(
        await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0, 5000),
      ).toBe(true);
      job = Number(readFileSync(pidFile, "utf8"));
      holder.child.kill("SIGKILL");
      await holder.done;
      const blocked = await istack(home, [
        "heavy",
        "--slots",
        "1",
        "--wait-max",
        "0",
        "--interval",
        "0",
        "--",
        "true",
      ]).done;
      expect(blocked.code, "a second job started while the first job was still running").toBe(75);
      process.kill(job, "SIGKILL");
      await until(() => !alive(job as number), 2000);
      const freed = await istack(home, [
        "heavy",
        "--slots",
        "1",
        "--wait-max",
        "0",
        "--interval",
        "0",
        "--",
        "true",
      ]).done;
      expect(freed.code, freed.err).toBe(0);
    } finally {
      holder.child.kill("SIGKILL");
      if (job) kill(job);
    }
  }, 20_000);

  it("forwards SIGTERM to the job's whole process group", async () => {
    const home = scratchHome();
    const pidFile = join(home, "bg.pid");
    const holder = istack(home, [
      "heavy",
      "--slots",
      "1",
      "--interval",
      "0",
      "--",
      "sh",
      "-c",
      `sleep 30 & echo $! > '${pidFile}'; wait`,
    ]);
    let bg: number | undefined;
    try {
      expect(
        await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0, 5000),
      ).toBe(true);
      bg = Number(readFileSync(pidFile, "utf8"));
      holder.child.kill("SIGTERM");
      await holder.done;
      expect(
        await until(() => !alive(bg as number), 2000),
        "the shell's background child survived",
      ).toBe(true);
      const next = await istack(home, [
        "heavy",
        "--slots",
        "1",
        "--wait-max",
        "0",
        "--interval",
        "0",
        "--",
        "true",
      ]).done;
      expect(next.code, next.err).toBe(0);
    } finally {
      holder.child.kill("SIGKILL");
      if (bg) kill(bg);
    }
  }, 20_000);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function kill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // gone already
  }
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
