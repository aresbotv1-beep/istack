import { readFileSync, statfsSync } from "node:fs";
import { dirname } from "node:path";
import { type ExecResult, realExec } from "../env/git.js";

export type Metric = "swap" | "swapOut" | "load" | "disk" | "memoryPressure";

/** A metric that could not be read or did not parse. Never reported as 0 or as healthy. */
export interface Unknown {
  metric: Metric;
  reason: string;
}

export interface Disk {
  path: string;
  freeBytes: number;
  totalBytes: number;
}

/** One look at the machine. Sizes are bytes; rates are per second. Null means not known. */
export interface Readings {
  platform: string;
  sampledAt: string;
  swap: { totalBytes: number; usedBytes: number; freeBytes: number } | null;
  /** Null when not sampled (interval 0) or unknown (then listed in `unknown`). */
  swapOut: { pagesPerSec: number; bytesPerSec: number; overSeconds: number } | null;
  /** Informational. */
  load: { one: number; five: number; fifteen: number } | null;
  /** Free space on each volume that matters (the working directory's and ISTACK_HOME's). */
  disks: Disk[];
  /** Informational only: sources disagree on the scale of macOS's level, so nothing gates on it. */
  memoryPressure: { source: string; value: number } | null;
  unknown: Unknown[];
}

export type ReadResult = { ok: true; readings: Readings } | { ok: false; reason: string };

/** Everything the readers touch, so tests can stand in for the OS. */
export interface ReadDeps {
  platform: NodeJS.Platform;
  /** Paths whose volumes' free space is gated on. */
  diskPaths: string[];
  exec: (cmd: string, args: string[]) => ExecResult;
  readFile: (path: string) => string;
  statfs: (path: string) => { bavail: number; bsize: number; blocks: number };
  sleep: (ms: number) => Promise<void>;
  /** A monotonic clock in milliseconds: times the swap-out samples, since sleep can overrun. */
  monotonic: () => number;
  now: () => Date;
}

export function realReadDeps(diskPaths: string[]): ReadDeps {
  return {
    platform: process.platform,
    diskPaths,
    exec: (cmd, args) => realExec(cmd, args, { cwd: "/" }),
    readFile: (path) => readFileSync(path, "utf8"),
    statfs: (path) => statfsSync(path),
    sleep: (ms) => new Promise((ok) => setTimeout(ok, ms)),
    monotonic: () => performance.now(),
    now: () => new Date(),
  };
}

type Swap = NonNullable<Readings["swap"]>;
type Load = NonNullable<Readings["load"]>;

/** A plain decimal: digits, optionally one dot and more digits. Nothing else counts. */
const DEC = "(\\d+(?:\\.\\d+)?)";
const UNIT: Record<string, number> = { K: 2 ** 10, M: 2 ** 20, G: 2 ** 30, T: 2 ** 40 };

const finite = (n: number) => Number.isFinite(n) && n >= 0;

/** Swap is sane when every part is a finite size and used and free fit in total. */
function saneSwap(s: Swap): Swap | null {
  const { totalBytes, usedBytes, freeBytes } = s;
  if (![totalBytes, usedBytes, freeBytes].every(finite)) return null;
  const slack = 2 ** 20; // sysctl rounds each figure to 0.01 M
  if (usedBytes > totalBytes + slack || freeBytes > totalBytes + slack) return null;
  return s;
}

/** `sysctl -n vm.swapusage`: "total = 13312.00M  used = 12217.69M  free = 1094.31M  (encrypted)". */
export function parseSwapUsage(text: string): Swap | null {
  const field = (name: string) => {
    const m = new RegExp(`(?:^|\\s)${name} = ${DEC}([KMGT])(?=\\s|$)`).exec(text);
    return m ? Math.round(Number(m[1]) * (UNIT[m[2] as string] as number)) : Number.NaN;
  };
  return saneSwap({
    totalBytes: field("total"),
    usedBytes: field("used"),
    freeBytes: field("free"),
  });
}

/** `vm_stat`: the page size from its header and the cumulative Swapouts counter (whole pages). */
export function parseVmStat(text: string): { pageSize: number; swapouts: number } | null {
  const page = /page size of (\d+) bytes\)/.exec(text);
  const out = /^Swapouts:\s+(\d+)\.\s*$/m.exec(text);
  if (!page || !out) return null;
  const pageSize = Number(page[1]);
  const swapouts = Number(out[1]);
  if (!(pageSize > 0) || !Number.isSafeInteger(swapouts)) return null;
  return { pageSize, swapouts };
}

/** macOS `sysctl -n vm.loadavg` ("{ 8.21 10.40 10.85 }") or Linux /proc/loadavg. */
export function parseLoadAvg(text: string): Load | null {
  const m = new RegExp(`^\\s*\\{?\\s*${DEC}\\s+${DEC}\\s+${DEC}(?:\\s|\\}|$)`).exec(text);
  if (!m) return null;
  return { one: Number(m[1]), five: Number(m[2]), fifteen: Number(m[3]) };
}

/** /proc/meminfo SwapTotal and SwapFree (kB). */
export function parseMeminfo(text: string): Swap | null {
  const kb = (name: string) => {
    const m = new RegExp(`^${name}:\\s+(\\d+) kB\\s*$`, "m").exec(text);
    return m ? Number(m[1]) * 1024 : Number.NaN;
  };
  const totalBytes = kb("SwapTotal");
  const freeBytes = kb("SwapFree");
  return saneSwap({ totalBytes, usedBytes: totalBytes - freeBytes, freeBytes });
}

/** /proc/vmstat cumulative pswpout (pages). */
export function parseProcVmstat(text: string): number | null {
  const m = /^pswpout (\d+)\s*$/m.exec(text);
  const n = m ? Number(m[1]) : Number.NaN;
  return Number.isSafeInteger(n) ? n : null;
}

/** /proc/pressure/memory: the "some avg10" percentage. */
export function parseLinuxPressure(text: string): number | null {
  const m = new RegExp(`^some avg10=${DEC}\\s`, "m").exec(text);
  return m ? Number(m[1]) : null;
}

/**
 * Reads the machine. Each metric is read on its own; one that fails or does not parse is listed
 * in `unknown` and never cancels another. When `intervalSeconds` > 0 the swap-out counter is
 * sampled twice that far apart. Fails only on a platform with no reader.
 */
export async function readMachine(deps: ReadDeps, intervalSeconds: number): Promise<ReadResult> {
  if (deps.platform !== "darwin" && deps.platform !== "linux") {
    return { ok: false, reason: `machine check reads macOS and Linux, not ${deps.platform}` };
  }
  const unknown: Unknown[] = [];
  const known = <T>(metric: Metric, value: T | null, why: string): T | null => {
    if (value === null) unknown.push({ metric, reason: why });
    return value;
  };
  const mac = deps.platform === "darwin";
  const sampledAt = deps.now().toISOString();

  const swapText = mac ? run(deps, "sysctl", ["-n", "vm.swapusage"]) : read(deps, "/proc/meminfo");
  const swap = known(
    "swap",
    swapText === null ? null : mac ? parseSwapUsage(swapText) : parseMeminfo(swapText),
    swapText === null
      ? mac
        ? "sysctl vm.swapusage failed"
        : "cannot read /proc/meminfo"
      : `malformed ${mac ? "sysctl vm.swapusage" : "/proc/meminfo"} output: ${clip(swapText)}`,
  );

  const loadText = mac ? run(deps, "sysctl", ["-n", "vm.loadavg"]) : read(deps, "/proc/loadavg");
  const load = known(
    "load",
    loadText === null ? null : parseLoadAvg(loadText),
    loadText === null
      ? "load average could not be read"
      : `malformed load average: ${clip(loadText)}`,
  );

  const disks: Disk[] = [];
  const diskPaths = [...new Set(deps.diskPaths ?? [])];
  if (diskPaths.length === 0) unknown.push({ metric: "disk", reason: "no path to measure" });
  for (const path of diskPaths) {
    const d = disk(deps, path);
    if (typeof d === "string") unknown.push({ metric: "disk", reason: d });
    else disks.push(d);
  }

  let memoryPressure: Readings["memoryPressure"] = null;
  if (mac) {
    const text = run(deps, "sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]);
    const level = text !== null && /^\s*\d+\s*$/.test(text) ? Number(text) : null;
    memoryPressure = known(
      "memoryPressure",
      level === null ? null : { source: "kern.memorystatus_vm_pressure_level", value: level },
      "kern.memorystatus_vm_pressure_level could not be read",
    );
  } else {
    const text = read(deps, "/proc/pressure/memory");
    const psi = text === null ? null : parseLinuxPressure(text);
    memoryPressure = known(
      "memoryPressure",
      psi === null ? null : { source: "psi memory some avg10", value: psi },
      "/proc/pressure/memory could not be read",
    );
  }

  let swapOut: Readings["swapOut"] = null;
  if (intervalSeconds > 0) {
    // Never assume 4 KiB: arm64 Linux often uses 16 or 64 KiB pages. Unknown size, unknown rate.
    const pageText = mac ? null : run(deps, "getconf", ["PAGESIZE"]);
    const pageSize = pageText !== null && /^\s*\d+\s*$/.test(pageText) ? Number(pageText) : 0;
    const sample = (): { pages: number; pageSize: number } | string => {
      if (mac) {
        const text = run(deps, "vm_stat", []);
        if (text === null) return "vm_stat failed";
        const v = parseVmStat(text);
        return v
          ? { pages: v.swapouts, pageSize: v.pageSize }
          : `malformed vm_stat output: ${clip(text)}`;
      }
      const text = read(deps, "/proc/vmstat");
      if (text === null) return "cannot read /proc/vmstat";
      const pages = parseProcVmstat(text);
      if (pages === null) return "no pswpout in /proc/vmstat";
      if (!(pageSize > 0)) return "page size unknown (getconf PAGESIZE failed)";
      return { pages, pageSize };
    };
    const first = sample();
    const startedMs = deps.monotonic();
    let why = typeof first === "string" ? first : "";
    if (typeof first !== "string") {
      await deps.sleep(intervalSeconds * 1000);
      const second = sample();
      // The rate is over the time that really passed: on a loaded machine the timer can fire late,
      // and dividing by the interval asked for would overstate it.
      const overSeconds = (deps.monotonic() - startedMs) / 1000;
      if (typeof second === "string") why = second;
      else if (second.pages < first.pages) why = "the swap-out counter went backwards";
      else if (!(overSeconds > 0)) why = "no time passed between the swap-out samples";
      else {
        const pagesPerSec = (second.pages - first.pages) / overSeconds;
        swapOut = { pagesPerSec, bytesPerSec: pagesPerSec * second.pageSize, overSeconds };
      }
    }
    if (why) unknown.push({ metric: "swapOut", reason: why });
  }

  return {
    ok: true,
    readings: {
      platform: deps.platform,
      sampledAt,
      swap,
      swapOut,
      load,
      disks,
      memoryPressure,
      unknown,
    },
  };
}

function clip(text: string): string {
  const one = text.trim().replace(/\s+/g, " ");
  return one.length > 80 ? `${one.slice(0, 80)}…` : one || "(empty)";
}

function run(deps: ReadDeps, cmd: string, args: string[]): string | null {
  const r = deps.exec(cmd, args);
  return r.code === 0 && !r.error ? r.stdout : null;
}

function read(deps: ReadDeps, path: string): string | null {
  try {
    return deps.readFile(path);
  } catch {
    return null;
  }
}

/** Free space on the volume holding `path`; a path not made yet is measured at its nearest parent. */
function disk(deps: ReadDeps, path: string): Disk | string {
  let at = path;
  for (;;) {
    try {
      const s = deps.statfs(at);
      const freeBytes = s.bavail * s.bsize;
      const totalBytes = s.blocks * s.bsize;
      if (!finite(freeBytes) || !finite(totalBytes))
        return `malformed free-space figures for ${path}`;
      return { path, freeBytes, totalBytes };
    } catch (error) {
      const parent = dirname(at);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === at) {
        return `cannot read free disk for ${path}: ${(error as Error).message}`;
      }
      at = parent;
    }
  }
}
