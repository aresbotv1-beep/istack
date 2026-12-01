import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { runHeavy } from "../../src/machine/heavy.js";
import { setSessionTools } from "../../src/machine/sessions.js";
import {
  parseNote,
  platformLocker,
  prepareDir,
  readNote,
  slotNote,
  takeSlot,
} from "../../src/machine/slots.js";
import { CLI, istack, requireBuild, scratchHome, until } from "./helpers.js";

beforeAll(requireBuild);
afterEach(() => setSessionTools(null));

const hasPython = spawnSync("python3", ["-c", "1"]).status === 0;
const hasPerl = spawnSync("perl", ["-e", "1"]).status === 0;
const mac = process.platform === "darwin";
const slotOf = (home: string) => join(home, "machine", "slots", "slot-0.lock");
const ONE = ["heavy", "--slots", "1", "--interval", "0"];
const TRY = [...ONE, "--wait-max", "0"];

function kill(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // gone
  }
}

/** `istack <args>` with extra environment (and no inherited heavy markers). */
function istackEnv(home: string, args: string[], extra: Record<string, string>) {
  const env: Record<string, string | undefined> = { ...process.env, ISTACK_HOME: home, ...extra };
  delete env.ISTACK_HEAVY_SLOT;
  delete env.ISTACK_HEAVY_SLOT_FD;
  const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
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

describe("R5-1 a nested heavy behind a launcher that closed fd 9", () => {
  it.skipIf(!hasPython)(
    "runs straight through without passing a descriptor that is not the slot",
    async () => {
      const home = scratchHome();
      const launcher = "import subprocess, sys; sys.exit(subprocess.run(sys.argv[1:]).returncode)";
      const r = await istack(home, [
        ...ONE,
        "--",
        "python3",
        "-c",
        launcher,
        process.execPath,
        CLI,
        ...TRY,
        "--",
        "/bin/echo",
        "ok",
      ]).done;
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("ok");
      expect(r.err).toMatch(/already inside heavy slot/);
    },
    20_000,
  );
});

describe("R5-2 concurrent first runs on a fresh ISTACK_HOME", () => {
  it("treats a directory another caller made first (EEXIST) as made", () => {
    const home = scratchHome();
    const dir = join(home, "machine", "slots");
    // Stands in for a second heavy winning the race between our lstat and our mkdir.
    const raced = (path: string, opts: { mode: number }) => {
      mkdirSync(path, opts);
      throw Object.assign(new Error(`EEXIST: file already exists, mkdir '${path}'`), {
        code: "EEXIST",
      });
    };
    expect(prepareDir(dir, raced)).toBeNull();
    expect(existsSync(dir)).toBe(true);
  });

  it("still refuses a symlink that won the race", () => {
    const home = scratchHome();
    const outside = join(home, "outside");
    mkdirSync(outside);
    const dir = join(home, "machine", "slots");
    const raced = (path: string) => {
      symlinkSync(outside, path);
      throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
    };
    expect(prepareDir(dir, raced)).toMatch(/symlink/);
  });

  it("never fails a caller because another one made the directories first", async () => {
    for (let trial = 0; trial < 5; trial++) {
      const home = scratchHome(); // machine.yaml only; no machine/ yet
      const runs = await Promise.all(
        [1, 2, 3].map(
          () => istack(home, ["heavy", "--slots", "3", "--interval", "0", "--", "true"]).done,
        ),
      );
      for (const r of runs) expect(r.code, r.err).toBe(0);
    }
  }, 60_000);
});

describe("R5-3 session lookup never fails open", () => {
  it.skipIf(!mac || !hasPerl)(
    "does not read a slot as free when the first perl on PATH cannot really call getsid",
    async () => {
      const home = scratchHome();
      const fake = join(home, "fake-bin");
      mkdirSync(fake);
      writeFileSync(join(fake, "perl"), "#!/bin/sh\nexit 0\n"); // prints nothing, exits 0
      chmodSync(join(fake, "perl"), 0o755);
      const pidFile = join(home, "child.pid");
      const job = `perl -e 'setpgrp(0,0); open(my $f, ">", $ARGV[0]); print $f $$; close $f; exec "sleep", "30"' '${pidFile}' 9>&- &`;
      let child: number | undefined;
      try {
        const first = await istack(home, [...ONE, "--", "sh", "-c", job]).done;
        expect(first.code, first.err).toBe(0);
        expect(
          await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "", 3000),
        ).toBe(true);
        child = Number(readFileSync(pidFile, "utf8"));
        const second = await istackEnv(home, [...TRY, "--", "echo", "second started"], {
          PATH: `${fake}:${process.env.PATH}`,
        });
        expect(second.code, "a broken perl made a busy slot look free").toBe(75);
      } finally {
        kill(child);
      }
    },
    20_000,
  );

  it.skipIf(!mac)("warns that session tracking is off when no lookup tool works", async () => {
    setSessionTools([["false"]]);
    const err: string[] = [];
    const code = await runHeavy({
      cmd: ["true"],
      slots: 1,
      waitMaxMs: 0,
      pollMs: 100,
      background: false,
      home: scratchHome(),
      locker: platformLocker(),
      err: (l) => err.push(l),
    });
    expect(code).toBe(0);
    expect(err.join("\n")).toMatch(/session tracking is off/);
  });

  it.skipIf(!mac)(
    "refuses a nested heavy it cannot place, instead of waiting on its own parent",
    async () => {
      const home = scratchHome();
      const dir = join(home, "machine", "slots");
      const held = await takeSlot(dir, 1, platformLocker());
      expect(held.status).toBe("held");
      if (held.status !== "held") return;
      held.slot.lock.note(slotNote(process.pid, 4242, "outer", new Date()));
      setSessionTools([["false"]]);
      const err: string[] = [];
      const code = await runHeavy({
        cmd: ["true"],
        slots: 1,
        waitMaxMs: 60_000,
        pollMs: 100,
        background: false,
        home,
        locker: platformLocker(),
        parentSlot: held.slot.path,
        err: (l) => err.push(l),
      });
      await held.slot.lock.release();
      expect(code).toBe(2);
      expect(err.join("\n")).toMatch(/session lookup/);
    },
  );
});

describe("R5-4 ISTACK_HEAVY_SLOT must name a slot of this ISTACK_HOME", () => {
  it("gives no pass for another home's slot, even from inside that slot's job", async () => {
    const outer = scratchHome();
    const inner = scratchHome();
    const r = await istack(outer, [
      ...ONE,
      "--",
      "sh",
      "-c",
      `ISTACK_HOME='${inner}' '${process.execPath}' '${CLI}' heavy --slots 1 --interval 0 --wait-max 0 -- echo ok`,
    ]).done;
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("ok");
    expect(r.err).not.toMatch(/already inside/);
    expect(existsSync(slotOf(inner))).toBe(true); // it took a slot of its own home
  }, 20_000);
});

describe("R5-6 long program names never wedge a slot", () => {
  it("caps the note by bytes and reads a long note back whole", async () => {
    const home = scratchHome();
    const dir = join(home, "machine", "slots");
    const program = "\u0001".repeat(200); // JSON writes each as \\u0001, six bytes
    const held = await takeSlot(dir, 1, platformLocker());
    expect(held.status).toBe("held");
    if (held.status !== "held") return;
    held.slot.lock.note(slotNote(process.pid, 4242, program, new Date()));
    await held.slot.lock.release();
    const note = parseNote(readNote(slotOf(home)));
    expect(note).toBeDefined();
    expect(Buffer.byteLength(JSON.stringify(note?.program))).toBeLessThanOrEqual(120);
    const again = await takeSlot(dir, 1, platformLocker());
    expect(again.status).toBe("held");
    if (again.status === "held") await again.slot.lock.release();
  });

  it("reads back a valid note of about 800 bytes (written by an older or other writer)", () => {
    const home = scratchHome();
    mkdirSync(join(home, "machine", "slots"), { recursive: true });
    const long = JSON.stringify({
      pid: 2,
      sid: 4242,
      program: "a".repeat(760),
      since: new Date().toISOString(),
    });
    expect(long.length).toBeGreaterThan(780);
    writeFileSync(slotOf(home), long, { mode: 0o600 });
    expect(parseNote(readNote(slotOf(home)))?.program).toBe("a".repeat(760));
  });
});
