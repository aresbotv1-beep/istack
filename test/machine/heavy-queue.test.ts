import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { istack, pause, requireBuild, scratchHome, until } from "./helpers.js";

beforeAll(requireBuild);

/** The most jobs that were running at once, from a log of `s` (start) and `e` (end) lines. */
function mostAtOnce(log: string): { starts: number; most: number } {
  let running = 0;
  let most = 0;
  let starts = 0;
  for (const line of log.split("\n")) {
    if (line === "s") {
      starts += 1;
      running += 1;
      most = Math.max(most, running);
    }
    if (line === "e") running -= 1;
  }
  return { starts, most };
}

describe("istack heavy queue (real processes)", () => {
  it("runs three jobs started together in two waves when there are two slots", async () => {
    const home = scratchHome();
    const log = join(home, "events.log");
    const job = ["sh", "-c", `echo s >> '${log}'; sleep 1; echo e >> '${log}'`];
    const started = Date.now();
    const runs = [1, 2, 3].map(() =>
      istack(home, ["heavy", "--slots", "2", "--poll", "0.1s", "--interval", "0", "--", ...job]),
    );
    const results = await Promise.all(runs.map((r) => r.done));
    const elapsed = Date.now() - started;
    for (const r of results) expect(r.code, r.err).toBe(0);
    const { starts, most } = mostAtOnce(readFileSync(log, "utf8"));
    expect(starts).toBe(3);
    expect(most).toBe(2);
    expect(elapsed).toBeGreaterThanOrEqual(2000);
  }, 20_000);

  it("frees the slot within one poll once the holding heavy and its job are SIGKILLed", async () => {
    const home = scratchHome();
    const pidFile = join(home, "job.pid");
    const ran = join(home, "ran");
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
    let orphan: number | undefined;
    let waiter: ReturnType<typeof istack> | undefined;
    try {
      expect(await until(() => existsSync(pidFile), 5000)).toBe(true);
      orphan = Number(readFileSync(pidFile, "utf8"));
      waiter = istack(home, [
        "heavy",
        "--slots",
        "1",
        "--poll",
        "0.5s",
        "--interval",
        "0",
        "--",
        "sh",
        "-c",
        `echo ran > '${ran}'`,
      ]);
      await pause(1500);
      expect(existsSync(ran), "the waiter started while the only slot was held").toBe(false);

      // The slot belongs to the whole job tree (MG3-01): kill the wrapper and its job.
      holder.child.kill("SIGKILL");
      process.kill(orphan, "SIGKILL");
      const killedAt = Date.now();
      // One poll (0.5 s) plus room to start the job's process on a loaded machine.
      expect(await until(() => existsSync(ran), 3000)).toBe(true);
      expect(Date.now() - killedAt).toBeLessThan(3000);
      const result = await waiter.done;
      expect(result.code, result.err).toBe(0);
      expect(result.err).toMatch(/waiting/);
    } finally {
      holder.child.kill("SIGKILL");
      waiter?.child.kill("SIGKILL");
      if (orphan) {
        try {
          process.kill(orphan, "SIGKILL"); // the test's own `sleep 30`
        } catch {
          // already gone
        }
      }
    }
  }, 20_000);

  it("passes the command's exit code through", async () => {
    const home = scratchHome();
    const r = await istack(home, ["heavy", "--interval", "0", "--", "sh", "-c", "exit 7"]).done;
    expect(r.code).toBe(7);
  }, 10_000);
});
