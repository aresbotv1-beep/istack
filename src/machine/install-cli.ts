import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { CliIo } from "../cli.js";
import { istackHome } from "./home.js";
import { installJobs, uninstallJobs } from "./install.js";

export const INSTALL_USAGE = [
  "usage: istack machine install [--dry-run] [--force] [--istack <path>] [--node <path>]",
  "       istack machine uninstall [--dry-run]",
  "  Writes ~/Library/LaunchAgents/dev.istack.machine.reap.plist (reap every 600 s),",
  "  dev.istack.machine.sample.plist (machine sample every 60 s) and",
  "  $ISTACK_HOME/machine.yaml defaults if absent. It never loads a job: it prints the",
  "  launchctl command for you. On Linux it prints systemd user units instead. Only a plist whose",
  "  bytes match the hash in $ISTACK_HOME/machine/installed.json is ever replaced or removed.",
].join("\n");

export interface InstallDeps {
  platform?: NodeJS.Platform;
  launchAgentsDir?: string;
  /** Test seam, passed to installJobs. */
  beforePublish?: (path: string) => void;
  /** Test seam, passed to uninstallJobs. */
  beforeRemove?: (path: string) => void;
  /** Test seam, passed to uninstallJobs. */
  beforeRecord?: () => void;
}

/** The compiled CLI this module ships with (dist/bin/istack.js), when it exists. */
function bundledIstack(): string | undefined {
  const path = fileURLToPath(new URL("../../bin/istack.js", import.meta.url));
  return existsSync(path) ? path : undefined;
}

/** `command` is install or uninstall; `args` the words after it. Exit 0 ok, 1 refused, 2 usage. */
export function runInstallJobsCli(
  command: "install" | "uninstall",
  args: string[],
  io: CliIo,
  deps: InstallDeps = {},
): number {
  let values: Record<string, unknown>;
  try {
    values = parseArgs({
      args,
      options:
        command === "install"
          ? {
              "dry-run": { type: "boolean" },
              force: { type: "boolean" },
              istack: { type: "string" },
              node: { type: "string" },
            }
          : { "dry-run": { type: "boolean" } },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (error) {
    io.err((error as Error).message);
    io.err(INSTALL_USAGE);
    return 2;
  }
  const platform = deps.platform ?? process.platform;
  const launchAgentsDir = deps.launchAgentsDir ?? join(homedir(), "Library", "LaunchAgents");
  const dryRun = values["dry-run"] === true;
  const would = dryRun ? "would " : "";

  if (command === "uninstall") {
    const r = uninstallJobs({
      home: istackHome(io.env ?? process.env),
      platform,
      launchAgentsDir,
      dryRun,
      ...(deps.beforeRemove ? { beforeRemove: deps.beforeRemove } : {}),
      ...(deps.beforeRecord ? { beforeRecord: deps.beforeRecord } : {}),
    });
    if (!r.ok) return fail(io, r.reason);
    if (r.platform === "darwin") {
      for (const f of r.removed) {
        io.out(f.existed ? `${would}remove ${f.path}` : `${f.path} is not installed`);
      }
      io.out("if the job is loaded, unload it (not done here):");
    } else io.out("to remove the systemd user units (not done here):");
    for (const c of r.commands) io.out(`  ${c}`);
    return 0;
  }

  const istack =
    typeof values.istack === "string" ? resolve(io.cwd, values.istack) : bundledIstack();
  if (!istack)
    return fail(io, "cannot find the istack CLI next to this module; pass --istack <path>");
  const node = typeof values.node === "string" ? resolve(io.cwd, values.node) : process.execPath;
  const r = installJobs({
    home: istackHome(io.env ?? process.env),
    node,
    istack,
    platform,
    launchAgentsDir,
    dryRun,
    force: values.force === true,
    ...(deps.beforePublish ? { beforePublish: deps.beforePublish } : {}),
  });
  if (!r.ok) return fail(io, r.reason);
  if (r.platform === "darwin") {
    for (const p of r.plists) {
      if (p.status === "unchanged") io.out(`${p.path} is unchanged`);
      else io.out(`${would}${p.status === "created" ? "write" : "replace"} ${p.path}:`);
      if (dryRun) io.out(p.content);
    }
  } else {
    io.out("systemd is not installed here; the units for this machine are:");
    for (const u of r.units) io.out(`--- ${u.file}\n${u.content}`);
  }
  io.out(
    r.config.status === "present"
      ? `${r.config.path} already exists; left as is`
      : `${would}write ${r.config.path} with commented defaults`,
  );
  if (r.commands.length > 0) {
    io.out(
      "not loaded here: loading is a rollout step. To load a job that is not loaded yet, run:",
    );
    for (const c of r.commands) io.out(`  ${c}`);
  }
  return 0;
}

function fail(io: CliIo, reason: string): number {
  io.err(reason);
  return 1;
}
