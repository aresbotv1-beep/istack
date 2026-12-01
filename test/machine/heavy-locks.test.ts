import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  exlockLocker,
  fdLocker,
  type Locker,
  platformLocker,
  slotNote,
  takeSlot,
} from "../../src/machine/slots.js";
import { CLI, requireBuild, scratchHome, until } from "./helpers.js";

beforeAll(requireBuild);

const has = (bin: string) => spawnSync("sh", ["-c", `command -v ${bin}`]).status === 0;

/**
 * A stand-in for `flock -n -E 75 3` that also runs on macOS, so the Linux code path (lock the
 * open file through fd 3) is exercised on every machine that has perl.
 */
const PERL_FLOCK = [
  "perl",
  "-e",
  'use Fcntl qw(:flock); open(my $f, "<&=", 3) or exit 2; flock($f, LOCK_EX|LOCK_NB) or exit 75; exit 0',
];

/** Every lock implementation this machine can run, with how a child process builds it. */
const lockers: { name: string; locker: Locker; build: string }[] = [];
if (process.platform === "darwin") {
  lockers.push({ name: "O_EXLOCK (macOS)", locker: exlockLocker, build: "m.exlockLocker" });
}
if (has("perl"))
  lockers.push({
    name: "fd 3 locked by perl flock (the Linux code path)",
    locker: fdLocker(PERL_FLOCK),
    build: `m.fdLocker(${JSON.stringify(PERL_FLOCK)})`,
  });
if (has("flock"))
  lockers.push({
    name: "fd 3 locked by flock(1) (Linux)",
    locker: fdLocker(["flock", "-n", "-E", "75", "3"]),
    build: 'm.fdLocker(["flock", "-n", "-E", "75", "3"])',
  });

const SLOTS_JS = pathToFileURL(join(CLI, "..", "..", "src", "machine", "slots.js")).href;

describe.each(lockers)("slot lock: $name", ({ locker, build }) => {
  it("is exclusive while held and free again after release", async () => {
    const path = join(scratchHome(null), "slot-0.lock");
    const first = await locker(path);
    expect(first.status).toBe("held");
    expect((await locker(path)).status).toBe("busy");
    if (first.status === "held") await first.lock.release();
    const again = await locker(path);
    expect(again.status).toBe("held");
    if (again.status === "held") await again.lock.release();
  });

  it("is freed when the holding process is killed with SIGKILL", async () => {
    const path = join(scratchHome(null), "slot-0.lock");
    const script = `const m = await import(${JSON.stringify(SLOTS_JS)});
const r = await (${build})(${JSON.stringify(path)});
console.log(r.status);
setInterval(() => {}, 1000);`;
    const holder = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let said = "";
    holder.stdout.on("data", (d) => {
      said += d;
    });
    try {
      expect(await until(() => said.includes("held"), 5000)).toBe(true);
      expect((await locker(path)).status).toBe("busy");
      holder.kill("SIGKILL");
      expect(await pollFor(locker, path, 1000)).toBe(true);
    } finally {
      holder.kill("SIGKILL");
    }
  }, 15_000);

  it("stays held by a child that inherited the descriptor after the holder is SIGKILLed", async () => {
    const path = join(scratchHome(null), "slot-0.lock");
    const script = `const m = await import(${JSON.stringify(SLOTS_JS)});
const { spawn } = await import("node:child_process");
const r = await (${build})(${JSON.stringify(path)});
const c = spawn("sleep", ["30"], { stdio: ["ignore", "ignore", "ignore", r.lock.fd], detached: true });
console.log(r.status, c.pid);
setInterval(() => {}, 1000);`;
    const holder = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let said = "";
    holder.stdout.on("data", (d) => {
      said += d;
    });
    let child = 0;
    try {
      expect(await until(() => /held \d+/.test(said), 5000)).toBe(true);
      child = Number(/held (\d+)/.exec(said)?.[1]);
      holder.kill("SIGKILL");
      await new Promise((ok) => holder.once("exit", ok));
      expect((await locker(path)).status).toBe("busy");
      process.kill(child, "SIGKILL");
      expect(await pollFor(locker, path, 1000)).toBe(true);
    } finally {
      holder.kill("SIGKILL");
      try {
        if (child) process.kill(child, "SIGKILL");
      } catch {
        // gone
      }
    }
  }, 15_000);
});

/** Tries the lock every 50 ms for up to `ms`; true once it is taken (and releases it again). */
async function pollFor(locker: Locker, path: string, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await locker(path);
    if (r.status === "held") {
      await r.lock.release();
      return true;
    }
    await new Promise((ok) => setTimeout(ok, 50));
  }
  return false;
}

describe("slot locks", () => {
  it("runs at least one real lock implementation on this machine", () => {
    expect(lockers.length).toBeGreaterThan(0);
    expect(platformLocker).toBeTypeOf("function");
  });

  it("reports a missing lock tool as an error, never as a slot that stays busy", async () => {
    const path = join(scratchHome(null), "slot-0.lock");
    const r = await fdLocker(["istack-no-such-lock-tool", "3"])(path);
    expect(r.status).toBe("error");
  });

  it("takes the first free slot and lists the holders' notes when all are busy", async () => {
    const dir = join(scratchHome(null), "slots");
    const locker = lockers[0]?.locker as Locker;
    const a = await takeSlot(dir, 2, locker);
    const b = await takeSlot(dir, 2, locker);
    expect(a.status === "held" && a.slot.index).toBe(0);
    expect(b.status === "held" && b.slot.index).toBe(1);
    const since = new Date("2026-11-30T18:00:00.000Z");
    if (a.status === "held") a.slot.lock.note(slotNote(1, 2, "npm", since));
    const c = await takeSlot(dir, 2, locker);
    expect(c.status).toBe("busy");
    const first = c.status === "busy" ? (c.holders[0] ?? "") : "";
    expect(first).toContain(`${join(dir, "slot-0.lock")} held by pid 1 (session 2, "npm") since`);
    expect(first).toContain(`find holders with: lsof -t ${join(dir, "slot-0.lock")}`);
    if (a.status === "held") await a.slot.lock.release();
    if (b.status === "held") await b.slot.lock.release();
  });
});
