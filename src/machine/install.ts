import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { withRegistryLock } from "../serve/registry.js";
import { DEFAULT_ALERT, DEFAULT_THRESHOLDS, type MachineThresholds } from "./check.js";
import { machineDir, machineDirProblem } from "./machine-dir.js";

/**
 * Installs iStack's per-machine background jobs: one user LaunchAgent plist per job on macOS, or
 * the equivalent systemd user units printed on Linux. It writes files only; loading a job is a
 * rollout step the owner runs, so this never calls launchctl or systemctl. Every input is explicit
 * (paths, platform, LaunchAgents directory) so tests never touch the real ~/Library.
 */

export interface Job {
  id: string;
  label: string;
  /** Words after `<node> <istack>`. */
  args: string[];
  intervalSeconds: number;
  description: string;
}

/** The jobs `machine install` manages. One plist per job, so adding one never edits another. */
export const JOBS: Job[] = [
  {
    id: "reap",
    label: "dev.istack.machine.reap",
    args: ["reap", "--quiet"],
    intervalSeconds: 600,
    description: "istack reap: stop expired demo servers, list unleased listeners",
  },
  {
    id: "sample",
    label: "dev.istack.machine.sample",
    args: ["machine", "sample", "--quiet"],
    intervalSeconds: 60,
    description: "istack machine sample: one health line a minute, alerts when it crosses a line",
  },
];

export interface InstallInput {
  home: string;
  node: string;
  istack: string;
  platform: NodeJS.Platform;
  launchAgentsDir: string;
  dryRun: boolean;
  force: boolean;
  /** Test seam: runs after a plist's temp file is written, right before it is published. */
  beforePublish?: (path: string) => void;
}

export type FileStatus = "created" | "updated" | "unchanged";

export type InstallResult =
  | {
      ok: true;
      platform: "darwin";
      dryRun: boolean;
      plists: { job: Job; path: string; status: FileStatus; content: string }[];
      config: { path: string; status: "created" | "present" };
      /** Commands for the owner to run; nothing here runs them. */
      commands: string[];
    }
  | {
      ok: true;
      platform: "linux";
      dryRun: boolean;
      units: { file: string; content: string }[];
      config: { path: string; status: "created" | "present" };
      commands: string[];
    }
  | { ok: false; reason: string };

export type UninstallResult =
  | {
      ok: true;
      platform: "darwin";
      dryRun: boolean;
      removed: { path: string; existed: boolean }[];
      commands: string[];
    }
  | { ok: true; platform: "linux"; commands: string[] }
  | { ok: false; reason: string };

/** The PATH a job sees. launchd's default PATH has neither /usr/sbin (lsof) nor Homebrew. */
export function jobPath(node: string): string {
  const dirs = [
    dirname(node),
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  return [...new Set(dirs)].join(":");
}

const xml = (text: string) =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

function logPaths(home: string, job: Job): { out: string; err: string } {
  const logs = join(home, "machine", "logs");
  return { out: join(logs, `${job.id}.out.log`), err: join(logs, `${job.id}.err.log`) };
}

export function renderPlist(
  job: Job,
  opts: { home: string; node: string; istack: string },
): string {
  const s = (v: string) => `<string>${xml(v)}</string>`;
  const logs = logPaths(opts.home, job);
  const argv = [opts.node, opts.istack, ...job.args].map((a) => `    ${s(a)}`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${s(job.label)}
  <key>ProgramArguments</key>
  <array>
${argv}
  </array>
  <key>StartInterval</key>
  <integer>${job.intervalSeconds}</integer>
  <key>RunAtLoad</key>
  <false/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>LowPriorityIO</key>
  <true/>
  <key>Nice</key>
  <integer>5</integer>
  <key>WorkingDirectory</key>
  ${s(opts.home)}
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    ${s(jobPath(opts.node))}
    <key>ISTACK_HOME</key>
    ${s(opts.home)}
  </dict>
  <key>StandardOutPath</key>
  ${s(logs.out)}
  <key>StandardErrorPath</key>
  ${s(logs.err)}
</dict>
</plist>
`;
}

/** One word for a systemd command line: quoted, with \ " and % escaped. */
const unitWord = (w: string) =>
  `"${w.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
const unitValue = (v: string) => v.replace(/%/g, "%%");

export function renderSystemdUnits(
  job: Job,
  opts: { home: string; node: string; istack: string },
): { file: string; content: string }[] {
  const name = `istack-machine-${job.id}`;
  const logs = logPaths(opts.home, job);
  const service = `[Unit]
Description=${job.description}

[Service]
Type=oneshot
ExecStart=${[opts.node, opts.istack, ...job.args].map(unitWord).join(" ")}
WorkingDirectory=${unitValue(opts.home)}
Environment=${unitWord(`ISTACK_HOME=${opts.home}`)}
Environment=${unitWord(`PATH=${jobPath(opts.node)}`)}
Nice=5
IOSchedulingClass=idle
StandardOutput=append:${unitValue(logs.out)}
StandardError=append:${unitValue(logs.err)}
`;
  const timer = `[Unit]
Description=Run ${name} every ${job.intervalSeconds} s

[Timer]
OnBootSec=${job.intervalSeconds}
OnUnitActiveSec=${job.intervalSeconds}

[Install]
WantedBy=timers.target
`;
  return [
    { file: `${name}.service`, content: service },
    { file: `${name}.timer`, content: timer },
  ];
}

// ---------------------------------------------------------------- machine.yaml

/** One line of plain words per machine.yaml key, shown above its commented default. */
const KEY_NOTES: Record<keyof MachineThresholds, string> = {
  swapUsedMaxGb:
    "Heavy jobs wait while more swap than this is in use (GB). Default: this machine's RAM size.",
  swapFreeMinGb: "Optional floor on swap free (GB); null is off. macOS grows swap on demand.",
  swapOutMaxMBps: "Heavy jobs wait while the machine writes more than this to swap (MB/s).",
  diskFreeMinGb: "Heavy jobs wait while free disk is under this (GB).",
  slots: "Heavy jobs allowed at once.",
};

/** machine.yaml with every key commented out at its default, so it loads as the defaults. */
export function defaultMachineYaml(): string {
  const lines = [
    "# iStack settings for this machine only. Never commit these values to a repo.",
    "# Every key is optional; a commented key uses the default shown. Uncomment to change it.",
    "",
  ];
  for (const [key, value] of Object.entries(DEFAULT_THRESHOLDS)) {
    lines.push(`# ${KEY_NOTES[key as keyof MachineThresholds]}`, `# ${key}: ${value}`, "");
  }
  lines.push(
    "# Alerts from `istack machine sample` (numbers only). No URL means no alerts.",
    "# alert:",
    "#   url: https://ntfy.sh/<your-private-topic>",
    "#   label: mac",
  );
  for (const [key, value] of Object.entries(DEFAULT_ALERT)) {
    if (key !== "url" && key !== "label") lines.push(`#   ${key}: ${value}`);
  }
  lines.push("");
  return lines.join("\n");
}

// ---------------------------------------------------------------- ownership

/**
 * A plist is ours only when its bytes are exactly the bytes this machine's install wrote: their
 * sha256 is recorded per path in <home>/machine/installed.json. A file with no record, or whose
 * bytes changed since, is never replaced or removed; the person moves it by hand.
 */
interface InstallRecord {
  version: 1;
  plists: Record<string, string>;
}

const recordPath = (home: string) => join(home, "machine", "installed.json");
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function readRecord(home: string): InstallRecord {
  try {
    const parsed = JSON.parse(readFileSync(recordPath(home), "utf8")) as Partial<InstallRecord>;
    const plists =
      parsed && typeof parsed.plists === "object" && parsed.plists ? parsed.plists : {};
    return { version: 1, plists: { ...plists } };
  } catch {
    return { version: 1, plists: {} };
  }
}

function writeRecord(home: string, record: InstallRecord): void {
  const path = recordPath(home);
  machineDir(home);
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o644 });
  renameSync(tmp, path);
}

/** sha256 of a regular file's bytes, never through a symlink (O_NOFOLLOW); null otherwise. */
function hashOf(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    return fstatSync(fd).isFile() ? sha256(readFileSync(fd)) : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** What is at `path`, without following a symlink. */
function entryAt(path: string): "none" | "file" | "symlink" | "other" {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return "none";
  return st.isSymbolicLink() ? "symlink" : st.isFile() ? "file" : "other";
}

const notAFile = (path: string) =>
  `${path} is a symlink or not a regular file; istack never follows, replaces or removes one. It was left alone; move it by hand to let istack manage this job.`;

const unadopted = (path: string) =>
  `${path} is already present but not installed by this istack home (no matching record in installed.json); it was left alone. To let istack manage it, move it by hand and run install again.`;

const isOurs = (path: string, record: InstallRecord) => {
  const recorded = record.plists[path];
  return recorded !== undefined && hashOf(path) === recorded;
};

const notOurs = (path: string) =>
  `${path} is not an istack plist this machine installed (its bytes do not match a hash recorded in installed.json); it was left alone. To let istack manage this job, move it by hand.`;

const sidecarOf = (path: string) =>
  `${path}.istack-${process.pid}-${randomBytes(4).toString("hex")}.aside`;

/**
 * Puts what was set aside back at `path`, never over something new: a regular file by link(),
 * a symlink by re-creating the same link (link() would follow it). Both fail with EEXIST if
 * anything appeared at `path`; then both are left and the sidecar is named. A problem is returned.
 */
function restore(side: string, path: string): string | null {
  const kept = `; it was kept at ${side} because it could not be put back at ${path} without replacing what is there now`;
  try {
    const entry = entryAt(side);
    if (entry === "symlink") symlinkSync(readlinkSync(side), path);
    else if (entry === "file") linkSync(side, path);
    else return kept;
    rmSync(side, { force: true });
    return null;
  } catch {
    return kept;
  }
}

/**
 * Moves `path` aside atomically (rename in the same directory), then hashes what was moved. Only
 * bytes matching `recorded` are handed to `ours`; anything else is put back and refused. So a
 * file swapped in at the last moment is hashed itself, never replaced or deleted unseen.
 */
function takeAside(
  path: string,
  recorded: string | undefined,
  ours: (side: string) => string | null,
): string | null {
  const side = sidecarOf(path);
  try {
    renameSync(path, side);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return `${path} disappeared meanwhile`;
    throw error;
  }
  // The thing moved aside is judged itself: a symlink or other non-file is never ours.
  let result: string | null;
  if (entryAt(side) !== "file") result = notAFile(path);
  else if (recorded === undefined || hashOf(side) !== recorded) result = notOurs(path);
  else {
    try {
      result = ours(side);
    } catch (error) {
      result = `${(error as Error).message}`;
    }
  }
  if (result === null) return null;
  // Any failure: the sidecar goes back to the plist path, never over something new.
  if (entryAt(side) === "none") return result;
  return result + (restore(side, path) ?? `; ${path} was put back as it was`);
}

/**
 * Publishes `content` at `path`:
 * - nothing there at the preflight (`recorded` undefined): the temp file is hard-linked into
 *   place, which fails with EEXIST if anything appeared meanwhile;
 * - our recorded plist there (`--force`): it is moved aside and hashed; only if it is still
 *   exactly ours is the new file linked in and the old one deleted.
 * Returns a refusal, or null once published. The temp file never outlives the call.
 */
function publish(
  path: string,
  content: string,
  replace: { recorded: string } | undefined,
  beforePublish?: (path: string) => void,
): string | null {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, content, { mode: 0o644 });
  const linkIn = (): string | null => {
    try {
      linkSync(tmp, path);
      return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        return `${path} appeared while installing; it was left alone and nothing was replaced`;
      }
      throw error;
    }
  };
  try {
    beforePublish?.(path);
    if (!replace) return linkIn();
    return takeAside(path, replace.recorded, (side) => {
      const refused = linkIn(); // throws on any error but EEXIST; takeAside then restores
      if (refused) return refused;
      rmSync(side, { force: true }); // ours, now replaced
      return null;
    });
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Writes <home>/machine.yaml with commented defaults when absent; never overwrites. */
function ensureConfig(
  home: string,
  dryRun: boolean,
): { path: string; status: "created" | "present" } {
  const path = join(home, "machine.yaml");
  if (existsSync(path)) return { path, status: "present" };
  if (!dryRun) {
    mkdirSync(home, { recursive: true });
    // wx: a file that appeared since the check is left alone.
    try {
      // 0600: alert.url, a secret topic, goes in this file.
      writeFileSync(path, defaultMachineYaml(), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return { path, status: "present" };
      throw error;
    }
  }
  return { path, status: "created" };
}

function checkFile(label: string, path: string): string | undefined {
  try {
    if (statSync(path).isFile()) return undefined;
    return `${label} ${path} is not a file`;
  } catch {
    return `${label} ${path} does not exist; pass --${label} <absolute path>`;
  }
}

/** One shell word: as is when it is plain, otherwise single-quoted. */
export function shellQuote(word: string): string {
  return /^[A-Za-z0-9_/.@%+=:,-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

const bootstrap = (path: string) => `launchctl bootstrap gui/$(id -u) ${shellQuote(path)}`;
const bootout = (label: string) => `launchctl bootout gui/$(id -u)/${shellQuote(label)}`;

export function installJobs(input: InstallInput): InstallResult {
  for (const problem of [checkFile("node", input.node), checkFile("istack", input.istack)]) {
    if (problem) return { ok: false, reason: problem };
  }
  const opts = { home: input.home, node: input.node, istack: input.istack };

  if (input.platform === "linux") {
    const units = JOBS.flatMap((job) => renderSystemdUnits(job, opts));
    const config = ensureConfig(input.home, input.dryRun);
    if (!input.dryRun) {
      const bad = machineDirProblem(input.home, ["logs"]);
      if (bad) return { ok: false, reason: bad };
    }
    const timers = JOBS.map((j) => `istack-machine-${j.id}.timer`).join(" ");
    return {
      ok: true,
      platform: "linux",
      dryRun: input.dryRun,
      units,
      config,
      commands: [
        `save each unit above in ~/.config/systemd/user/, then:`,
        `systemctl --user daemon-reload && systemctl --user enable --now ${timers}`,
      ],
    };
  }
  if (input.platform !== "darwin") {
    return { ok: false, reason: `machine install supports macOS and Linux, not ${input.platform}` };
  }

  if (input.dryRun) return installDarwin(input, opts);
  return underInstallLock(input.home, () => installDarwin(input, opts));
}

/**
 * Every installed.json read-modify-write and the plist operation it describes run under one OS
 * lock (<home>/machine/install.lock, the same flock helper as the server registry), so two
 * installs or an install and an uninstall never interleave and lose the ownership record.
 */
function underInstallLock<T extends { ok: boolean }>(
  home: string,
  fn: () => T | { ok: false; reason: string },
  sub: string[] = ["logs"],
): T | { ok: false; reason: string } {
  const lock = join(home, "machine", "install.lock");
  try {
    // Install writes plists that log into machine/logs, so it checks that folder too. Uninstall
    // touches no logs, so a replaced logs folder must not stop it (MG-I09).
    machineDir(home, sub);
    return withRegistryLock(lock, fn, undefined, "install lock");
  } catch (error) {
    const message = (error as Error).message;
    return {
      ok: false,
      reason: message.startsWith("timed out")
        ? `timed out waiting for the install lock ${lock}; another istack install or uninstall is running. Nothing was changed.`
        : message,
    };
  }
}

function installDarwin(
  input: InstallInput,
  opts: { home: string; node: string; istack: string },
): InstallResult {
  const record = readRecord(input.home);
  const plists = JOBS.map((job) => {
    const path = join(input.launchAgentsDir, `${job.label}.plist`);
    const content = renderPlist(job, opts);
    return { job, path, content, entry: entryAt(path), hash: hashOf(path) };
  });
  // Every conflict is found before anything is written. Only our recorded bytes are replaced,
  // and a file is recorded only when this install wrote it.
  for (const p of plists) {
    if (p.entry === "symlink" || p.entry === "other")
      return { ok: false, reason: notAFile(p.path) };
    if (p.entry === "file" && p.hash === sha256(p.content) && !isOurs(p.path, record)) {
      return { ok: false, reason: unadopted(p.path) };
    }
    if (p.entry === "file" && p.hash !== sha256(p.content) && !isOurs(p.path, record)) {
      return { ok: false, reason: notOurs(p.path) };
    }
  }
  const withStatus = plists.map((p) => ({
    ...p,
    status: (p.entry === "none"
      ? "created"
      : p.hash === sha256(p.content)
        ? "unchanged"
        : "updated") as FileStatus,
  }));
  const conflicts = withStatus.filter((p) => p.status === "updated");
  if (conflicts.length > 0 && !input.force) {
    return {
      ok: false,
      reason: `${conflicts.map((p) => p.path).join(", ")} is an older istack plist; nothing was written. Re-run with --force to replace it.`,
    };
  }
  const config = ensureConfig(input.home, input.dryRun);
  if (!input.dryRun) {
    machineDir(input.home, ["logs"]);
    for (const p of withStatus) {
      if (p.status === "unchanged") continue;
      const replace =
        p.status === "updated" ? { recorded: record.plists[p.path] as string } : undefined;
      const refused = publish(p.path, p.content, replace, input.beforePublish);
      if (refused) return { ok: false, reason: refused };
      // Written by this install just now: exactly these bytes.
      record.plists[p.path] = sha256(p.content);
      writeRecord(input.home, record);
    }
  }
  // Every plist here is ours (anything else returned above), so its load command is always
  // printed, changed or not: a second install is how the owner finds the command again.
  const commands: string[] = [];
  for (const p of withStatus) {
    if (p.status === "updated") commands.push(bootout(p.job.label));
    commands.push(bootstrap(p.path));
  }
  return {
    ok: true,
    platform: "darwin",
    dryRun: input.dryRun,
    plists: withStatus.map(({ job, path, status, content }) => ({ job, path, status, content })),
    config,
    commands,
  };
}

export function uninstallJobs(input: {
  home: string;
  platform: NodeJS.Platform;
  launchAgentsDir: string;
  dryRun: boolean;
  /** Test seam: runs right before a plist is moved aside to be removed. */
  beforeRemove?: (path: string) => void;
  /** Test seam: runs after a plist was removed, right before the record is written. */
  beforeRecord?: () => void;
}): UninstallResult {
  if (input.platform === "linux") {
    const timers = JOBS.map((j) => `istack-machine-${j.id}.timer`).join(" ");
    const files = JOBS.flatMap((j) => [
      `~/.config/systemd/user/istack-machine-${j.id}.service`,
      `~/.config/systemd/user/istack-machine-${j.id}.timer`,
    ]);
    return {
      ok: true,
      platform: "linux",
      commands: [
        `systemctl --user disable --now ${timers}`,
        `rm ${files.join(" ")}`,
        "systemctl --user daemon-reload",
      ],
    };
  }
  if (input.platform !== "darwin") {
    return {
      ok: false,
      reason: `machine uninstall supports macOS and Linux, not ${input.platform}`,
    };
  }
  const run = (): UninstallResult => {
    const record = readRecord(input.home);
    const found = JOBS.map((job) => {
      const path = join(input.launchAgentsDir, `${job.label}.plist`);
      return { path, entry: entryAt(path) };
    });
    // Every file is checked before any is removed; only our recorded bytes are ever removed.
    for (const f of found) {
      if (f.entry === "symlink" || f.entry === "other")
        return { ok: false, reason: notAFile(f.path) };
      if (f.entry === "file" && !isOurs(f.path, record))
        return { ok: false, reason: notOurs(f.path) };
    }
    const removed: { path: string; existed: boolean }[] = [];
    for (const { path, entry } of found) {
      const existed = entry !== "none";
      if (existed && !input.dryRun) {
        input.beforeRemove?.(path);
        const refused = takeAside(path, record.plists[path], (side) => {
          rmSync(side);
          return null;
        });
        if (refused) return { ok: false, reason: refused };
        delete record.plists[path];
        input.beforeRecord?.();
        writeRecord(input.home, record);
      }
      removed.push({ path, existed });
    }
    return {
      ok: true,
      platform: "darwin",
      dryRun: input.dryRun,
      removed,
      commands: JOBS.map((j) => bootout(j.label)),
    };
  };
  return input.dryRun ? run() : underInstallLock(input.home, run, []);
}
