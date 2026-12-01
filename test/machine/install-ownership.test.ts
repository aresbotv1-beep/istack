import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs, {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runMachineCli } from "../../src/machine/cli.js";
import type { InstallDeps } from "../../src/machine/install-cli.js";

// Plist ownership: a file istack did not write is never adopted, install and uninstall are
// serialized with the record, a failure puts the old plist back (MG2-R15, R16, R17).

const VITE_NODE = fileURLToPath(
  new URL("../../node_modules/vite-node/vite-node.mjs", import.meta.url),
);
const RUNNER = fileURLToPath(new URL("../serve/fixtures/cli-runner.ts", import.meta.url));
const PLIST = "dev.istack.machine.reap.plist";
/** MG-4: the second job; an earlier install in the same test wrote it too. */
const SAMPLE_PLIST = "dev.istack.machine.sample.plist";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const undo of cleanups.splice(0).reverse()) undo();
});

/** A temp world: an ISTACK_HOME and a HOME whose Library/LaunchAgents is the agents dir. */
function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "istack-install4-")));
  const user = join(root, "user");
  const agents = join(user, "Library", "LaunchAgents");
  mkdirSync(agents, { recursive: true });
  const bin = join(root, "bin");
  mkdirSync(bin);
  const node = join(bin, "node");
  const istack = join(bin, "istack.js");
  writeFileSync(node, "");
  writeFileSync(istack, "");
  return {
    root,
    user,
    home: join(root, "home"),
    agents,
    node,
    istack,
    path: join(agents, PLIST),
    record: join(root, "home", "machine", "installed.json"),
  };
}
type World = ReturnType<typeof world>;

async function machine(w: World, args: string[], seams: Partial<InstallDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runMachineCli(
    args,
    {
      cwd: w.root,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      env: { ...process.env, ISTACK_HOME: w.home },
    },
    { install: { platform: "darwin", launchAgentsDir: w.agents, ...seams } },
  );
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const install = (w: World, extra: string[] = [], seams: Partial<InstallDeps> = {}) =>
  machine(w, ["install", ...extra, "--istack", w.istack, "--node", w.node], seams);
const recorded = (w: World): string | undefined =>
  existsSync(w.record) ? JSON.parse(readFileSync(w.record, "utf8")).plists[w.path] : undefined;
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

const sleeper = new Int32Array(new SharedArrayBuffer(4));
function waitSync(check: () => boolean, ms: number): boolean {
  const end = Date.now() + ms;
  while (Date.now() < end && !check()) Atomics.wait(sleeper, 0, 0, 20);
  return check();
}

describe("MG2-R15: a file istack did not write is never adopted", () => {
  it("an identical but unrecorded plist is reported, never recorded, and never uninstalled", async () => {
    const w = world();
    await install(w);
    rmSync(w.record); // the bytes are identical to what install would write, but not recorded here
    const r = await install(w);
    expect(r.code).toBe(1);
    expect(r.err).toContain("not installed by this istack home");
    expect(r.err).toContain("move it by hand");
    expect(recorded(w)).toBeUndefined();
    expect((await machine(w, ["uninstall"])).code).toBe(1);
    expect(existsSync(w.path)).toBe(true);
  });

  it("a symlink at the plist path is refused, even when its target holds the recorded bytes", async () => {
    const w = world();
    await install(w);
    const external = join(w.root, "elsewhere.plist");
    renameSync(w.path, external);
    symlinkSync(external, w.path);
    const r = await machine(w, ["uninstall"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("symlink");
    expect(lstatSync(w.path).isSymbolicLink()).toBe(true);
    expect(existsSync(external)).toBe(true);
    const forced = await install(w, ["--force"]);
    expect(forced.code).toBe(1);
    expect(lstatSync(w.path).isSymbolicLink()).toBe(true);
  });

  it("a symlink swapped in at the move-aside is refused and put back", async () => {
    const w = world();
    await install(w);
    const external = join(w.root, "elsewhere.plist");
    writeFileSync(external, readFileSync(w.path)); // same bytes as the record
    const r = await machine(w, ["uninstall"], {
      beforeRemove: (p) => {
        rmSync(p);
        symlinkSync(external, p);
      },
    });
    expect(r.code).toBe(1);
    expect(lstatSync(w.path).isSymbolicLink()).toBe(true);
    expect(existsSync(external)).toBe(true);
    expect(readdirSync(w.agents)).toEqual([PLIST, SAMPLE_PLIST]);
  });
});

describe("MG2-R16: install and uninstall are serialized with the ownership record", () => {
  // The second install runs as a real process on the host platform, and only macOS installs
  // LaunchAgents (Linux prints systemd units), so this race exists on macOS only.
  it.skipIf(process.platform !== "darwin")(
    "an install by a second process during an uninstall never leaves a plist without its record",
    async () => {
      const w = world();
      await install(w);
      let child: ChildProcess | undefined;
      const r = await machine(w, ["uninstall"], {
        // Runs after the plist was removed, right before the record is written.
        beforeRecord: () => {
          if (child) return;
          child = spawn(process.execPath, [VITE_NODE, RUNNER], {
            cwd: w.root,
            env: {
              ...process.env,
              HOME: w.user,
              ISTACK_HOME: w.home,
              ISTACK_TEST_ARGV: JSON.stringify([
                "machine",
                "install",
                "--istack",
                w.istack,
                "--node",
                w.node,
              ]),
            },
            stdio: "ignore",
          });
          const started = child;
          cleanups.push(() => {
            if (started.exitCode === null) started.kill("SIGKILL");
          });
          // Without a lock the second install finishes in here; with one it waits for us.
          waitSync(() => started.exitCode !== null, 6_000);
        },
      });
      expect(r.code).toBe(0);
      expect(child).toBeDefined();
      if (child && child.exitCode === null) await once(child, "exit");
      expect(child?.exitCode).toBe(0);
      expect(existsSync(w.path)).toBe(true);
      expect(recorded(w)).toBe(sha(w.path));
    },
    60_000,
  );
});

describe("MG2-R17: a failure after the move-aside puts the old plist back", () => {
  it("a replacement link that fails restores the plist and leaves the record untouched", async () => {
    const w = world();
    const oldNode = join(w.root, "bin", "node-old");
    writeFileSync(oldNode, "");
    await machine(w, ["install", "--istack", w.istack, "--node", oldNode]);
    const before = recorded(w);
    const bytes = readFileSync(w.path, "utf8");
    const link = fs.linkSync;
    fs.linkSync = (from, to) => {
      if (String(to) === w.path && String(from).endsWith(".tmp")) {
        throw Object.assign(new Error("injected EIO publishing replacement"), { code: "EIO" });
      }
      return link(from, to);
    };
    syncBuiltinESMExports();
    cleanups.push(() => {
      fs.linkSync = link;
      syncBuiltinESMExports();
    });
    const r = await install(w, ["--force"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("injected EIO");
    expect(readFileSync(w.path, "utf8")).toBe(bytes);
    expect(readdirSync(w.agents)).toEqual([PLIST, SAMPLE_PLIST]);
    expect(recorded(w)).toBe(before);
  });
});
