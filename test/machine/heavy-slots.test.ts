import { execFileSync, spawn } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { runHeavyCli } from "../../src/machine/cli.js";
import { type ReadDeps, readMachine } from "../../src/machine/readings.js";
import { CLI, istack, requireBuild, scratchHome, until } from "./helpers.js";

beforeAll(requireBuild);

const hasPython = (() => {
  try {
    return execFileSync("python3", ["-c", "print(1)"], { encoding: "utf8" }).trim() === "1";
  } catch {
    return false;
  }
})();

const slotOf = (home: string) => join(home, "machine", "slots", "slot-0.lock");
const ONE = ["heavy", "--slots", "1", "--interval", "0"];
const TRY = [...ONE, "--wait-max", "0"];

/** Python closes fd 3+ in its children by default, so only the process group can follow them. */
const LAUNCHER = `import subprocess, sys
p = subprocess.Popen(["sleep", "30"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
open(sys.argv[1], "w").write(str(p.pid))`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function kill(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // gone
  }
}

/** Runs `istack <args>` with an extra environment, independent of any heavy job. */
function istackEnv(home: string, args: string[], extra: Record<string, string>) {
  const child = spawn(process.execPath, [CLI, ...args], {
    env: { ...process.env, ISTACK_HOME: home, ...extra },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => {
    out += d;
  });
  child.stderr.on("data", (d) => {
    err += d;
  });
  return new Promise<{ code: number | null; out: string; err: string }>((ok) =>
    child.on("exit", (code) => setTimeout(() => ok({ code, out, err }), 100)),
  );
}

describe("R1 a nested heavy keeps its descendants in the outer job's group", () => {
  it.skipIf(!hasPython)(
    "keeps the outer slot while a close_fds child of the nested job runs",
    async () => {
      const home = scratchHome();
      const pidFile = join(home, "sleep.pid");
      let sleeper: number | undefined;
      try {
        const r = await istack(home, [
          ...ONE,
          "--",
          process.execPath,
          CLI,
          ...TRY,
          "--",
          "python3",
          "-c",
          LAUNCHER,
          pidFile,
        ]).done;
        expect(r.code, r.err).toBe(0);
        sleeper = Number(readFileSync(pidFile, "utf8"));
        expect(alive(sleeper)).toBe(true);
        const contender = await istack(home, [...TRY, "--", "true"]).done;
        expect(contender.code, "a job started beside the nested job's child").toBe(75);
      } finally {
        kill(sleeper);
      }
    },
    20_000,
  );
});

describe("R2 ISTACK_HEAVY_SLOT from an independent process gets no pass", () => {
  it("queues normally when the slot is locked by a job it does not belong to", async () => {
    const home = scratchHome();
    const pidFile = join(home, "job.pid");
    const holder = istack(home, [
      ...ONE,
      "--",
      "sh",
      "-c",
      `echo $$ > '${pidFile}'; exec sleep 30`,
    ]);
    let job: number | undefined;
    try {
      expect(
        await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "", 5000),
      ).toBe(true);
      job = Number(readFileSync(pidFile, "utf8"));
      const spoof = await istackEnv(home, [...TRY, "--", "echo", "ran"], {
        ISTACK_HEAVY_SLOT: slotOf(home),
      });
      expect(spoof.code, spoof.err).toBe(75);
      expect(spoof.out).not.toMatch(/ran/);
    } finally {
      holder.child.kill("SIGKILL");
      kill(job);
    }
  }, 20_000);

  it.skipIf(!hasPython)(
    "queues normally when only the job's group (no lock) holds the slot",
    async () => {
      const home = scratchHome();
      const pidFile = join(home, "sleep.pid");
      let sleeper: number | undefined;
      try {
        const first = await istack(home, [...ONE, "--", "python3", "-c", LAUNCHER, pidFile]).done;
        expect(first.code, first.err).toBe(0);
        sleeper = Number(readFileSync(pidFile, "utf8"));
        const spoof = await istackEnv(home, [...TRY, "--", "echo", "ran"], {
          ISTACK_HEAVY_SLOT: slotOf(home),
        });
        expect(spoof.code, spoof.err).toBe(75);
      } finally {
        kill(sleeper);
      }
    },
    20_000,
  );
});

describe("R3 the note stays after release, and busy messages say where to look", () => {
  it("leaves the last job's note in place and names the slot path with a hint", async () => {
    const home = scratchHome();
    const done = await istack(home, [...ONE, "--", "true"]).done;
    expect(done.code, done.err).toBe(0);
    expect(readFileSync(slotOf(home), "utf8")).toMatch(
      /^\{"pid":\d+,"sid":\d+,"program":"true","since":/,
    );

    const pidFile = join(home, "job.pid");
    const holder = istack(home, [
      ...ONE,
      "--",
      "sh",
      "-c",
      `echo $$ > '${pidFile}'; exec sleep 30`,
    ]);
    let job: number | undefined;
    try {
      expect(
        await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "", 5000),
      ).toBe(true);
      job = Number(readFileSync(pidFile, "utf8"));
      const busy = await istack(home, [...TRY, "--", "true"]).done;
      expect(busy.code).toBe(75);
      expect(busy.err).toContain(slotOf(home));
      expect(busy.err).toContain(`lsof -t ${slotOf(home)}`);
    } finally {
      holder.child.kill("SIGKILL");
      kill(job);
    }
  }, 20_000);
});

describe("R4 a recorded session counts only if it has a member started since the note", () => {
  it("ignores a live session whose members all started before the note", async () => {
    const home = scratchHome();
    const live = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    try {
      mkdirSync(join(home, "machine", "slots"), { recursive: true });
      writeFileSync(
        slotOf(home),
        JSON.stringify({
          pid: 2,
          sid: live.pid,
          program: "old-job",
          since: "2099-01-01T00:00:00.000Z",
        }),
        { mode: 0o600 },
      );
      const r = await istack(home, [...TRY, "--", "true"]).done;
      expect(r.code, r.err).toBe(0);
    } finally {
      kill(live.pid);
    }
  }, 10_000);

  it("still says busy for a newer session, warning it may be a reused session id", async () => {
    const home = scratchHome();
    const live = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    try {
      mkdirSync(join(home, "machine", "slots"), { recursive: true });
      writeFileSync(
        slotOf(home),
        JSON.stringify({
          pid: 2,
          sid: live.pid,
          program: "old-job",
          since: "2000-01-01T00:00:00.000Z",
        }),
        { mode: 0o600 },
      );
      const r = await istack(home, [...TRY, "--", "true"]).done;
      expect(r.code).toBe(75);
      expect(r.err).toMatch(/reused session id/);
      expect(r.err).toContain(`ps -o pid,command -p ${live.pid}`);
    } finally {
      kill(live.pid);
    }
  }, 10_000);
});

describe("R5 --keep-fd is gone", () => {
  it("rejects --keep-fd as an unknown option (exit 2)", async () => {
    const err: string[] = [];
    const io = {
      cwd: "/",
      out: () => {},
      err: (l: string) => err.push(l),
      env: { ISTACK_HOME: scratchHome() },
    };
    expect(await runHeavyCli(["--keep-fd", "3", "--interval", "0", "--", "true"], io)).toBe(2);
  });
});

describe("R6 a hard-linked slot file is refused and left untouched", () => {
  it("refuses a slot with more than one link", async () => {
    const home = scratchHome();
    const outside = join(home, "outside");
    writeFileSync(outside, "preserve", { mode: 0o644 });
    mkdirSync(join(home, "machine", "slots"), { recursive: true });
    linkSync(outside, slotOf(home));
    const r = await istack(home, [...TRY, "--", "true"]).done;
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/hard link/);
    expect(readFileSync(outside, "utf8")).toBe("preserve");
    expect(lstatSync(outside).mode & 0o777).toBe(0o644);
  }, 10_000);
});

describe("R7 an unknown Linux page size makes swap-out unknown", () => {
  it("never assumes 4 KiB when getconf PAGESIZE fails", async () => {
    let n = 0;
    const deps: ReadDeps = {
      platform: "linux",
      diskPaths: ["/repo"],
      exec: () => ({ code: 1, stdout: "", stderr: "getconf: not found" }),
      readFile: (path) => {
        const files: Record<string, string> = {
          "/proc/meminfo": "SwapTotal:       1048576 kB\nSwapFree:        1048576 kB\n",
          "/proc/loadavg": "1.0 2.0 3.0 1/1 1\n",
          "/proc/pressure/memory": "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
          "/proc/vmstat": `pswpout ${1000 + 32 * n++}\n`,
        };
        const text = files[path];
        if (text === undefined) throw new Error("ENOENT");
        return text;
      },
      statfs: () => ({ bavail: 100, bsize: 2 ** 30, blocks: 200 }),
      sleep: async () => {},
      monotonic: () => 0,
      now: () => new Date(),
    };
    const r = await readMachine(deps, 1);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.readings.swapOut).toBeNull();
    expect(r.readings.unknown.find((u) => u.metric === "swapOut")?.reason).toMatch(/page size/);
  });
});
