import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_THRESHOLDS, loadMachineConfig } from "../../src/machine/check.js";
import { runMachineCli } from "../../src/machine/cli.js";

function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "istack-install-")));
  const home = join(root, "home");
  const agents = join(root, "LaunchAgents");
  const bin = join(root, "bin");
  mkdirSync(bin);
  const node = join(bin, "node");
  const istack = join(bin, "istack.js");
  writeFileSync(node, "");
  writeFileSync(istack, "");
  return { root, home, agents, node, istack };
}

async function machine(
  w: ReturnType<typeof world>,
  args: string[],
  platform: NodeJS.Platform = "darwin",
  hooks?:
    | ((path: string) => void)
    | { beforePublish?: (p: string) => void; beforeRemove?: (p: string) => void },
) {
  const seams = typeof hooks === "function" ? { beforePublish: hooks } : (hooks ?? {});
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
    {
      install: { platform, launchAgentsDir: w.agents, ...seams },
    },
  );
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const plistOf = (text: string) => text.slice(text.indexOf("<?xml"), text.indexOf("</plist>") + 8);
const PLIST = "dev.istack.machine.reap.plist";
/** MG-4: the second job; an earlier install in the same test wrote it too. */
const SAMPLE_PLIST = "dev.istack.machine.sample.plist";

describe("istack machine install (macOS)", () => {
  it("receipt (d): --dry-run prints a plist plutil accepts, writes nothing, and names no path under the real home", async () => {
    const w = world();
    const r = await machine(w, ["install", "--dry-run", "--istack", w.istack, "--node", w.node]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const plist = plistOf(r.out);
    expect(plist).toContain("<string>dev.istack.machine.reap</string>");
    expect(plist).toContain("<integer>600</integer>");
    expect(plist).toMatch(/<key>ProcessType<\/key>\s*<string>Background<\/string>/);
    expect(plist).toMatch(/<key>LowPriorityIO<\/key>\s*<true\/>/);
    expect(plist).toMatch(/<key>Nice<\/key>\s*<integer>5<\/integer>/);
    expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<false\/>/);
    expect(plist).toContain(`<string>${w.node}</string>`);
    expect(plist).toContain(`<string>${w.istack}</string>`);
    expect(plist).toContain(`<string>${join(w.home, "machine", "logs", "reap.out.log")}</string>`);
    expect(plist).toContain(`<string>${join(w.home, "machine", "logs", "reap.err.log")}</string>`);
    expect(plist).toMatch(/<key>PATH<\/key>\s*<string>[^<]*\/usr\/sbin[^<]*\/opt\/homebrew\/bin/);
    expect(r.out).toContain(`launchctl bootstrap gui/$(id -u) ${join(w.agents, PLIST)}`);
    expect(r.out).not.toContain(homedir());
    expect(existsSync(w.agents)).toBe(false);
    expect(existsSync(w.home)).toBe(false);
    if (process.platform === "darwin") {
      const file = join(w.root, "lint.plist");
      writeFileSync(file, plist);
      const lint = spawnSync("plutil", ["-lint", file], { encoding: "utf8" });
      expect(lint.stdout).toContain("OK");
      expect(lint.status).toBe(0);
    }
  });

  it("escapes XML in paths, so an odd path still lints", async () => {
    const w = world();
    const odd = join(w.root, "a&b<c>");
    mkdirSync(odd);
    const istack = join(odd, "istack.js");
    writeFileSync(istack, "");
    const r = await machine(w, ["install", "--dry-run", "--istack", istack, "--node", w.node]);
    expect(r.code).toBe(0);
    const plist = plistOf(r.out);
    expect(plist).toContain("a&amp;b&lt;c&gt;");
    if (process.platform === "darwin") {
      const file = join(w.root, "odd.plist");
      writeFileSync(file, plist);
      expect(spawnSync("plutil", ["-lint", file]).status).toBe(0);
    }
  });

  it("writes the plist and machine.yaml, prints the load command, and never runs launchctl", async () => {
    const w = world();
    const r = await machine(w, ["install", "--istack", w.istack, "--node", w.node]);
    expect(r.code).toBe(0);
    const path = join(w.agents, PLIST);
    expect(readFileSync(path, "utf8")).toContain("<string>dev.istack.machine.reap</string>");
    expect(existsSync(join(w.home, "machine", "logs"))).toBe(true);
    expect(r.out).toContain(`launchctl bootstrap gui/$(id -u) ${path}`);
    expect(r.out).toMatch(/not loaded/i);
    const again = await machine(w, ["install", "--istack", w.istack, "--node", w.node]);
    expect(again.code).toBe(0);
    expect(again.out).toContain("unchanged");
  });

  it("MG-I06: a second install still prints the load commands for our plists", async () => {
    const w = world();
    expect((await machine(w, ["install", "--istack", w.istack, "--node", w.node])).code).toBe(0);
    const again = await machine(w, ["install", "--istack", w.istack, "--node", w.node]);
    expect(again.code).toBe(0);
    for (const plist of [PLIST, SAMPLE_PLIST]) {
      expect(again.out).toContain(`launchctl bootstrap gui/$(id -u) ${join(w.agents, plist)}`);
    }
    expect(again.out).not.toMatch(/bootout/);
  });

  it("MG-I07: machine.yaml is created 0600 (it will hold the alert URL)", async () => {
    const w = world();
    expect((await machine(w, ["install", "--istack", w.istack, "--node", w.node])).code).toBe(0);
    expect(statSync(join(w.home, "machine.yaml")).mode & 0o777).toBe(0o600);
  });

  it("refuses to overwrite a foreign plist, even with --force", async () => {
    const w = world();
    mkdirSync(w.agents, { recursive: true });
    const path = join(w.agents, PLIST);
    writeFileSync(path, "<plist>someone else's</plist>");
    const r = await machine(w, ["install", "--istack", w.istack, "--node", w.node]);
    expect(r.code).toBe(1);
    expect(readFileSync(path, "utf8")).toBe("<plist>someone else's</plist>");
    expect(existsSync(join(w.home, "machine.yaml"))).toBe(false);
    const forced = await machine(w, ["install", "--force", "--istack", w.istack, "--node", w.node]);
    expect(forced.code).toBe(1);
    expect(forced.err).toContain("not an istack plist");
    expect(readFileSync(path, "utf8")).toBe("<plist>someone else's</plist>");
  });

  it("replaces an older istack plist only with --force", async () => {
    const w = world();
    const oldNode = join(w.root, "bin", "node-old");
    writeFileSync(oldNode, "");
    await machine(w, ["install", "--istack", w.istack, "--node", oldNode]);
    const path = join(w.agents, PLIST);
    const r = await machine(w, ["install", "--istack", w.istack, "--node", w.node]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("--force");
    expect(readFileSync(path, "utf8")).toContain(oldNode);
    const forced = await machine(w, ["install", "--force", "--istack", w.istack, "--node", w.node]);
    expect(forced.code).toBe(0);
    expect(readFileSync(path, "utf8")).not.toContain(oldNode);
    expect(forced.out).toContain("launchctl bootout gui/$(id -u)/dev.istack.machine.reap");
  });

  it("MG2-R2: a foreign plist that appears after the preflight is never overwritten", async () => {
    const w = world();
    const path = join(w.agents, PLIST);
    const r = await machine(
      w,
      ["install", "--istack", w.istack, "--node", w.node],
      "darwin",
      (p) => {
        if (p === path) writeFileSync(p, "foreign arrived");
      },
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain(path);
    expect(readFileSync(path, "utf8")).toBe("foreign arrived");
    expect(readdirSync(w.agents)).toEqual([PLIST]);
  });

  it("MG2-R2: with --force, a plist swapped for a foreign one before the rename is kept", async () => {
    const w = world();
    const oldNode = join(w.root, "bin", "node-old");
    writeFileSync(oldNode, "");
    await machine(w, ["install", "--istack", w.istack, "--node", oldNode]);
    const path = join(w.agents, PLIST);
    const r = await machine(
      w,
      ["install", "--force", "--istack", w.istack, "--node", w.node],
      "darwin",
      (p) => {
        if (p === path) writeFileSync(p, "foreign arrived");
      },
    );
    expect(r.code).toBe(1);
    expect(readFileSync(path, "utf8")).toBe("foreign arrived");
    expect(readdirSync(w.agents)).toEqual([PLIST, SAMPLE_PLIST]);
  });

  it("MG2-R6: the printed launchctl commands keep a path with spaces as one word", async () => {
    const w = world();
    const spaced = { ...w, agents: join(w.root, "Launch Agents") };
    const r = await machine(spaced, ["install", "--istack", w.istack, "--node", w.node]);
    expect(r.code).toBe(0);
    const line = r.out.split("\n").find((l) => l.includes("launchctl bootstrap")) as string;
    const words = spawnSync("/bin/sh", ["-c", `set -- ${line.trim()}; printf '%s\\n' "$#" "$4"`], {
      encoding: "utf8",
    })
      .stdout.trim()
      .split("\n");
    expect(words).toEqual(["4", join(spaced.agents, PLIST)]);
  });

  it("refuses an istack or node path that does not exist", async () => {
    const w = world();
    const r = await machine(w, ["install", "--istack", join(w.root, "nope.js"), "--node", w.node]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("nope.js");
    expect(existsSync(w.agents)).toBe(false);
  });

  it("uninstall removes the plist and prints the bootout command; --dry-run removes nothing", async () => {
    const w = world();
    await machine(w, ["install", "--istack", w.istack, "--node", w.node]);
    const path = join(w.agents, PLIST);
    const dry = await machine(w, ["uninstall", "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(existsSync(path)).toBe(true);
    expect(dry.out).toContain("launchctl bootout gui/$(id -u)/dev.istack.machine.reap");
    const r = await machine(w, ["uninstall"]);
    expect(r.code).toBe(0);
    expect(existsSync(path)).toBe(false);
    expect(r.out).toContain("launchctl bootout gui/$(id -u)/dev.istack.machine.reap");
    expect(existsSync(join(w.home, "machine.yaml"))).toBe(true);
  });

  it("MG-I09: uninstall works when the logs directory was replaced by a symlink", async () => {
    const w = world();
    await machine(w, ["install", "--istack", w.istack, "--node", w.node]);
    const logs = join(w.home, "machine", "logs");
    const moved = join(w.root, "logs-elsewhere");
    renameSync(logs, moved);
    symlinkSync(moved, logs);
    const r = await machine(w, ["uninstall"]);
    expect(r.code, r.err).toBe(0);
    expect(existsSync(join(w.agents, PLIST))).toBe(false);
  });

  it("MG2-R5: uninstall refuses a foreign plist at the managed filename", async () => {
    const w = world();
    mkdirSync(w.agents, { recursive: true });
    const path = join(w.agents, PLIST);
    writeFileSync(path, "foreign");
    for (const args of [["uninstall", "--dry-run"], ["uninstall"]]) {
      const r = await machine(w, args);
      expect(r.code).toBe(1);
      expect(r.err).toContain("not an istack plist");
      expect(readFileSync(path, "utf8")).toBe("foreign");
    }
  });
});

describe("machine.yaml defaults", () => {
  it("are written once with every key commented, load as the defaults, and are never overwritten", async () => {
    const w = world();
    await machine(w, ["install", "--istack", w.istack, "--node", w.node]);
    const path = join(w.home, "machine.yaml");
    const text = readFileSync(path, "utf8");
    for (const key of Object.keys(DEFAULT_THRESHOLDS))
      expect(text).toMatch(new RegExp(`^# ${key}: `, "m"));
    expect(loadMachineConfig(w.home)).toEqual({ ok: true, config: DEFAULT_THRESHOLDS });
    writeFileSync(path, "slots: 3\n");
    await machine(w, ["install", "--force", "--istack", w.istack, "--node", w.node]);
    expect(readFileSync(path, "utf8")).toBe("slots: 3\n");
  });
});

describe("istack machine install (Linux)", () => {
  it("prints a systemd user service and timer instead of installing", async () => {
    const w = world();
    const r = await machine(w, ["install", "--istack", w.istack, "--node", w.node], "linux");
    expect(r.code).toBe(0);
    expect(r.out).toContain("istack-machine-reap.service");
    expect(r.out).toContain("istack-machine-reap.timer");
    expect(r.out).toContain("OnUnitActiveSec=600");
    expect(r.out).toContain(`ExecStart="${w.node}" "${w.istack}" "reap" "--quiet"`);
    expect(r.out).toContain("Nice=5");
    expect(r.out).toContain("systemctl --user enable --now istack-machine-reap.timer");
    expect(existsSync(w.agents)).toBe(false);
  });

  it("refuses other platforms", async () => {
    const w = world();
    const r = await machine(w, ["install", "--istack", w.istack, "--node", w.node], "win32");
    expect(r.code).toBe(1);
    expect(r.err).toContain("win32");
  });
});

// Review round 3: "ours" means exactly the bytes this machine's install wrote (MG2-R10..R12).
const FOREIGN_WITH_OUR_LABEL = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>dev.istack.machine.reap</string>
<key>ProgramArguments</key><array><string>/bin/echo</string><string>nightly backup</string><string>reap</string></array>
</dict></plist>
`;

describe("plist ownership by recorded hash", () => {
  it("records the sha256 of the plist it wrote in <home>/machine/installed.json", async () => {
    const w = world();
    expect((await machine(w, ["install", "--istack", w.istack, "--node", w.node])).code).toBe(0);
    const path = join(w.agents, PLIST);
    const record = JSON.parse(readFileSync(join(w.home, "machine", "installed.json"), "utf8"));
    const sha = createHash("sha256").update(readFileSync(path)).digest("hex");
    expect(record.plists[path]).toBe(sha);
  });

  it("MG2-R11: a plist with our label but foreign arguments is foreign: never force-replaced or uninstalled", async () => {
    const w = world();
    mkdirSync(w.agents, { recursive: true });
    const path = join(w.agents, PLIST);
    writeFileSync(path, FOREIGN_WITH_OUR_LABEL);
    const forced = await machine(w, ["install", "--force", "--istack", w.istack, "--node", w.node]);
    expect(forced.code).toBe(1);
    expect(forced.err).toContain("move it");
    const removed = await machine(w, ["uninstall"]);
    expect(removed.code).toBe(1);
    expect(readFileSync(path, "utf8")).toBe(FOREIGN_WITH_OUR_LABEL);
  });

  it("MG2-R11: without a record, an istack plist is never force-replaced or uninstalled", async () => {
    const w = world();
    const oldNode = join(w.root, "bin", "node-old");
    writeFileSync(oldNode, "");
    await machine(w, ["install", "--istack", w.istack, "--node", oldNode]);
    rmSync(join(w.home, "machine", "installed.json"));
    const path = join(w.agents, PLIST);
    const before = readFileSync(path, "utf8");
    const forced = await machine(w, ["install", "--force", "--istack", w.istack, "--node", w.node]);
    expect(forced.code).toBe(1);
    expect(forced.err).toContain("move it");
    expect((await machine(w, ["uninstall"])).code).toBe(1);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("MG2-R11: a recorded plist edited by hand afterwards is no longer ours", async () => {
    const w = world();
    await machine(w, ["install", "--istack", w.istack, "--node", w.node]);
    const path = join(w.agents, PLIST);
    writeFileSync(path, readFileSync(path, "utf8").replace("--quiet", "--json"));
    expect((await machine(w, ["uninstall"])).code).toBe(1);
    expect(readFileSync(path, "utf8")).toContain("--json");
  });

  it("MG2-R12: uninstall never deletes a foreign plist swapped in at the last moment", async () => {
    const w = world();
    await machine(w, ["install", "--istack", w.istack, "--node", w.node]);
    const path = join(w.agents, PLIST);
    const r = await machine(w, ["uninstall"], "darwin", {
      beforeRemove: (p) => {
        if (p === path) writeFileSync(p, FOREIGN_WITH_OUR_LABEL);
      },
    });
    expect(r.code).toBe(1);
    expect(readFileSync(path, "utf8")).toBe(FOREIGN_WITH_OUR_LABEL);
    expect(readdirSync(w.agents)).toEqual([PLIST, SAMPLE_PLIST]);
  });

  it("uninstall of the recorded plist removes it and its record", async () => {
    const w = world();
    await machine(w, ["install", "--istack", w.istack, "--node", w.node]);
    const path = join(w.agents, PLIST);
    expect((await machine(w, ["uninstall"])).code).toBe(0);
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(w.agents)).toEqual([]);
    const record = JSON.parse(readFileSync(join(w.home, "machine", "installed.json"), "utf8"));
    expect(record.plists[path]).toBeUndefined();
  });
});
