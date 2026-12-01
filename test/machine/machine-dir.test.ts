import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeAlertState } from "../../src/machine/alert.js";
import { runMachineCli } from "../../src/machine/cli.js";
import { takeSample } from "../../src/machine/sample.js";
import { reap } from "../../src/reap/reap.js";
import { withRegistryLock } from "../../src/serve/registry.js";
import { extendServer } from "../../src/serve/service.js";
import { scratchHome } from "./helpers.js";
import { clock, sampleDeps } from "./sample-helpers.js";

/**
 * MG-I05: every writer under ISTACK_HOME/machine follows the same rules as heavy: no symlinked
 * machine directory or part below it, and lock files are regular files with one link, opened
 * without following a symlink.
 */

/** A home whose machine directory is a symlink to `outside`, with a lease to change. */
function symlinkedHome(): { home: string; outside: string } {
  const home = scratchHome(null);
  const outside = join(home, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(home, "machine"));
  return { home, outside };
}

describe("MG-I05: one set of filesystem rules for every writer under ISTACK_HOME/machine", () => {
  it("machine sample refuses a symlinked machine directory and writes nothing through it", async () => {
    const { home, outside } = symlinkedHome();
    const r = await takeSample(sampleDeps(home, clock(), () => ({})));
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.reason).toMatch(/symlink/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("the alert state refuses a symlinked machine directory", () => {
    const { home, outside } = symlinkedHome();
    expect(() =>
      writeAlertState(home, { version: 1, level: "ok", open: false, last: {}, history: [] }),
    ).toThrow(/symlink/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("machine install refuses a symlinked machine directory", async () => {
    const { home, outside } = symlinkedHome();
    const root = realpathSync(mkdtempSync(join(tmpdir(), "istack-mdir-")));
    const node = join(root, "node");
    const cli = join(root, "istack.js");
    writeFileSync(node, "");
    writeFileSync(cli, "");
    const err: string[] = [];
    const io = {
      cwd: root,
      out: () => {},
      err: (l: string) => err.push(l),
      env: { ISTACK_HOME: home },
    };
    const deps = {
      install: { platform: "darwin" as const, launchAgentsDir: join(root, "agents") },
    };
    expect(await runMachineCli(["install", "--istack", cli, "--node", node], io, deps)).not.toBe(0);
    expect(err.join("\n")).toMatch(/symlink/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("the reaper's state and log refuse a symlinked machine directory", async () => {
    const { home, outside } = symlinkedHome();
    const r = await reap({ home });
    expect(r.errors.map((e) => e.reason).join("\n")).toMatch(/symlink/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("a serve registry write refuses a symlinked machine directory", () => {
    const { home, outside } = symlinkedHome();
    const r = extendServer({ home, name: "probe", keep: true });
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.reason).toMatch(/symlink/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("the registry locker refuses a hard-linked lock file, as the slot locker does", () => {
    const home = scratchHome(null);
    mkdirSync(join(home, "machine"));
    const lock = join(home, "machine", "servers.json.lock");
    writeFileSync(lock, "");
    linkSync(lock, join(home, "elsewhere.lock"));
    expect(() => withRegistryLock(lock, () => 1)).toThrow(/2 hard links/);
  });
});
