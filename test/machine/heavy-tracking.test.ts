import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { istack, requireBuild, scratchHome, until } from "./helpers.js";

beforeAll(requireBuild);

const hasPerl = spawnSync("perl", ["-e", "1"]).status === 0;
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

describe("R4-1 a command path with spaces keeps its job tracked", () => {
  it("keeps the slot while a child of a spaced-name program runs", async () => {
    const home = scratchHome();
    const tools = join(home, "my tools");
    mkdirSync(tools);
    const program = join(tools, "test worker");
    const pidFile = join(home, "child.pid");
    // The child closes fd 9, so only the job's group/session can keep the slot.
    writeFileSync(program, `#!/bin/sh\nsleep 30 9>&- &\necho $! > '${pidFile}'\n`);
    chmodSync(program, 0o755);
    let child: number | undefined;
    try {
      const first = await istack(home, [...ONE, "--", program]).done;
      expect(first.code, first.err).toBe(0);
      child = Number(readFileSync(pidFile, "utf8"));
      const second = await istack(home, [...TRY, "--", "echo", "second started"]).done;
      expect(second.code, "a second job started beside the spaced program's child").toBe(75);
    } finally {
      kill(child);
    }
  }, 20_000);

  it("counts a slot with a note it cannot read as busy, never free", async () => {
    const home = scratchHome();
    mkdirSync(join(home, "machine", "slots"), { recursive: true });
    writeFileSync(slotOf(home), "pid 1 pgid 2 running test worker since sometime", { mode: 0o600 });
    const r = await istack(home, [...TRY, "--", "true"]).done;
    expect(r.code).toBe(75);
    expect(r.err).toMatch(/note/);
  }, 10_000);
});

describe("R4-2 the slot follows the job's session, not just its group", () => {
  it.skipIf(!hasPerl)(
    "keeps the slot while a child that moved to its own group (fds closed) runs",
    async () => {
      const home = scratchHome();
      const pidFile = join(home, "child.pid");
      // perl writes its pid only after it has left the group, so the check below cannot race it.
      const job = `perl -e 'setpgrp(0,0); open(my $f, ">", $ARGV[0]); print $f $$; close $f; exec "sleep", "30"' '${pidFile}' 9>&- &`;
      let child: number | undefined;
      try {
        const first = await istack(home, [...ONE, "--", "sh", "-c", job]).done;
        expect(first.code, first.err).toBe(0);
        expect(
          await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "", 3000),
        ).toBe(true);
        child = Number(readFileSync(pidFile, "utf8"));
        // It really left the job's group.
        const pgid = Number(
          execFileSync("ps", ["-o", "pgid=", "-p", String(child)], { encoding: "utf8" }),
        );
        expect(pgid).toBe(child);
        const second = await istack(home, [...TRY, "--", "echo", "second started"]).done;
        expect(second.code, "a second job started beside a same-session child").toBe(75);
      } finally {
        kill(child);
      }
    },
    20_000,
  );
});

describe("R4-3 a symlinked ISTACK_HOME/machine is refused before anything is created", () => {
  it("leaves the symlink's target untouched", async () => {
    const home = scratchHome();
    const outside = join(home, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(home, "machine"));
    const r = await istack(home, [...TRY, "--", "true"]).done;
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/symlink/);
    expect(readdirSync(outside)).toEqual([]);
  }, 10_000);
});

describe("R4-4 printed commands quote paths", () => {
  it("prints an lsof hint that a shell reads back as the exact slot path", async () => {
    const home = scratchHome(null);
    const spaced = join(home, "with spaces 'and quotes'");
    mkdirSync(spaced);
    writeFileSync(
      join(spaced, "machine.yaml"),
      "swapUsedMaxGb: 1024\nswapOutMaxMBps: 10000\ndiskFreeMinGb: 0\n",
    );
    const pidFile = join(spaced, "job.pid");
    const holder = istack(spaced, [
      ...ONE,
      "--",
      "sh",
      "-c",
      `echo $$ > "$1"; exec sleep 30`,
      "sh",
      pidFile,
    ]);
    let job: number | undefined;
    try {
      expect(
        await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "", 5000),
      ).toBe(true);
      job = Number(readFileSync(pidFile, "utf8"));
      const busy = await istack(spaced, [...TRY, "--", "true"]).done;
      expect(busy.code).toBe(75);
      const hint = /find holders with: (lsof -t .*)$/m.exec(busy.err)?.[1] ?? "";
      expect(hint).not.toBe("");
      // Same words, lsof swapped for printf, so the check needs no lsof.
      const words = execFileSync("sh", ["-c", hint.replace(/^lsof -t /, "printf '%s\\n' ")], {
        encoding: "utf8",
      });
      expect(words).toBe(`${slotOf(spaced)}\n`);
    } finally {
      holder.child.kill("SIGKILL");
      kill(job);
    }
  }, 20_000);
});
