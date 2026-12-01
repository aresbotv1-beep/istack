import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, join } from "node:path";
import { realExec } from "../env/git.js";
import { processTable, realOps } from "../serve/process.js";
import { machinePaths, readRegistry, withRegistryLock } from "../serve/registry.js";
import { leaseState } from "../serve/service.js";
import {
  type AlertKind,
  type AlertOutcome,
  type Figures,
  type Level,
  levelFor,
  runAlert,
} from "./alert.js";
import { type AlertSettings, DEFAULT_ALERT, loadAlertSettings } from "./check.js";
import { machineDir } from "./machine-dir.js";
import type { ReadResult } from "./readings.js";
import type { Locker } from "./slots.js";

/**
 * `istack machine sample`: one look at the machine, appended as one JSON line to
 * <home>/machine/samples.jsonl (rotated daily, 7 days kept), then an alert when it crosses a
 * line and alert.url is set. The local file may name processes; alerts never do (see alert.ts).
 */

const GB = 2 ** 30;
const MB = 2 ** 20;
const DAY_MS = 24 * 3_600_000;
/** Days of samples kept, the current file included. */
const KEEP_DAYS = 7;
/** Swap-out rate sampled over this many seconds: cheap enough to run every minute. */
export const SAMPLE_INTERVAL_S = 2;
export const ALERT_TIMEOUT_MS = 3_000;

export interface TopProc {
  pid: number;
  name: string;
  mb: number;
}

export interface LeaseCounts {
  total: number;
  /** Running and not expired. */
  live: number;
  /** Past their expiry and still registered (the reaper stops these). */
  expired: number;
  /** Leader gone but its group or port still busy. */
  orphaned: number;
  /** Registered, but the server has already exited. */
  gone: number;
}

export interface SampleLine {
  v: 1;
  time: string;
  load: { one: number; five: number; fifteen: number } | null;
  swap: { totalGb: number; usedGb: number; freeGb: number } | null;
  swapOutMBps: number | null;
  /** The volume with the least free space among those measured. */
  disk: { freeGb: number; path: string } | null;
  pressure: number | null;
  top: TopProc[] | null;
  leases: LeaseCounts | null;
  /** Listeners no lease owns, as of the reaper's last run (it scans every 10 minutes). */
  unleased: { count: number; asOf: string } | null;
  level: Level;
  /** The alert this sample sent (or tried to), if any. */
  alert: AlertKind | null;
  /** What could not be read this time. */
  unknown: string[];
}

export interface SampleDeps {
  home: string;
  read: (intervalSeconds: number) => Promise<ReadResult>;
  top: () => TopProc[] | null;
  leases: () => LeaseCounts | null;
  unleased: () => { count: number; asOf: string } | null;
  now: () => Date;
  intervalSeconds?: number;
  fetch?: typeof fetch;
  alertTimeoutMs?: number;
  /** The alert lock's locker (heavy's flock helper when absent). */
  locker?: Locker;
}

export type SampleResult =
  | {
      ok: true;
      line: SampleLine;
      alert: { kind: AlertKind; delivered: boolean; reason?: string } | null;
      /**
       * Things that went wrong without stopping the sample (config, the file, the alert state).
       * An alert that was not delivered is in `alert`, not here: it never fails the sample.
       */
      problems: string[];
      /** Things worth a line in the log that were handled (a lost alert state rebuilt). */
      notes: string[];
    }
  | { ok: false; reason: string };

const gb2 = (bytes: number) => Math.round((bytes / GB) * 100) / 100;
const r2 = (n: number) => Math.round(n * 100) / 100;

export const samplesPath = (home: string) => join(machinePaths(home).dir, "samples.jsonl");

export function figuresOf(
  line: Pick<SampleLine, "swap" | "disk" | "load" | "time"> & Partial<Pick<SampleLine, "unknown">>,
): Figures {
  return {
    swapUsedGb: line.swap?.usedGb ?? null,
    swapFreeGb: line.swap?.freeGb ?? null,
    diskFreeGb: line.disk?.freeGb ?? null,
    load: line.load?.one ?? null,
    atMs: Date.parse(line.time),
    unknown: Array.isArray(line.unknown) ? line.unknown : [],
  };
}

function attempt<T>(fn: () => T | null): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

export async function takeSample(deps: SampleDeps): Promise<SampleResult> {
  const problems: string[] = [];
  const settings = loadAlertSettings(deps.home);
  // A broken machine.yaml must not stop the record: sample with the default lines, send nothing.
  const alert: AlertSettings = settings.ok ? settings.alert : DEFAULT_ALERT;
  if (!settings.ok) problems.push(`${settings.reason}; no alert was sent`);

  const read = await deps.read(deps.intervalSeconds ?? SAMPLE_INTERVAL_S);
  if (!read.ok) return { ok: false, reason: `machine sample could not run: ${read.reason}` };
  const r = read.readings;
  const top = attempt(deps.top);
  const leases = attempt(deps.leases);
  const unleased = attempt(deps.unleased);
  const smallest = [...r.disks].sort((a, b) => a.freeBytes - b.freeBytes)[0];
  const unknown = [...new Set(r.unknown.map((u) => u.metric as string))];
  if (top === null) unknown.push("top");
  if (leases === null) unknown.push("leases");

  const base: Omit<SampleLine, "level" | "alert"> = {
    v: 1,
    time: deps.now().toISOString(),
    load: r.load,
    swap: r.swap
      ? {
          totalGb: gb2(r.swap.totalBytes),
          usedGb: gb2(r.swap.usedBytes),
          freeGb: gb2(r.swap.freeBytes),
        }
      : null,
    swapOutMBps: r.swapOut ? r2(r.swapOut.bytesPerSec / MB) : null,
    disk: smallest ? { freeGb: gb2(smallest.freeBytes), path: smallest.path } : null,
    pressure: r.memoryPressure?.value ?? null,
    top,
    leases,
    unleased,
    unknown,
  };

  const dir = machinePaths(deps.home).dir;
  const nowMs = Date.parse(base.time);
  const lockPath = join(dir, "sample.lock");
  let level: Level;
  try {
    // 1. The level, from this reading and the ones just before it. Never through a symlink.
    machineDir(deps.home);
    level = withRegistryLock(
      lockPath,
      () => {
        try {
          rotate(dir, new Date(nowMs));
        } catch (error) {
          problems.push(`could not rotate the samples file: ${(error as Error).message}`);
        }
        const window = alert.warnForSamples * 2 * 60_000;
        const before = readSamples(deps.home, nowMs - window, nowMs - 1).map(figuresOf);
        return levelFor(figuresOf(base), before, alert).level;
      },
      undefined,
      "sample lock",
    );
  } catch (error) {
    return { ok: false, reason: `machine sample could not record: ${(error as Error).message}` };
  }

  // 2. The alert: decided, sent and recorded under its own lock (see runAlert).
  const { url } = alert;
  let outcome: AlertOutcome = { sent: null, problems: [], notes: [] };
  if (url) {
    outcome = await runAlert({
      home: deps.home,
      level,
      figures: figuresOf(base),
      nowMs,
      settings: { ...alert, url },
      history: () => readSamples(deps.home, nowMs - (alert.repeatMinutes + 1) * 60_000, nowMs),
      timeoutMs: deps.alertTimeoutMs ?? ALERT_TIMEOUT_MS,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.locker ? { locker: deps.locker } : {}),
    });
    problems.push(...outcome.problems);
  }

  // 3. The line, with the alert it tried.
  const line: SampleLine = { ...base, level, alert: outcome.sent?.kind ?? null };
  try {
    withRegistryLock(
      lockPath,
      () => appendLine(samplesPath(deps.home), JSON.stringify(line)),
      undefined,
      "sample lock",
    );
  } catch (error) {
    problems.push(`could not write ${samplesPath(deps.home)}: ${(error as Error).message}`);
  }
  return { ok: true, line, alert: outcome.sent, problems, notes: outcome.notes };
}

/** Appends one line; a torn last line (no newline) is closed first, so it never swallows this one. */
function appendLine(path: string, text: string): void {
  let lead = "";
  if (existsSync(path)) {
    const size = statSync(path).size;
    if (size > 0) {
      const fd = openSync(path, "r");
      try {
        const last = Buffer.alloc(1);
        readSync(fd, last, 0, 1, size - 1);
        if (last[0] !== 0x0a) lead = "\n";
      } finally {
        closeSync(fd);
      }
    }
  }
  appendFileSync(path, `${lead}${text}\n`, { mode: 0o600 });
}

// ---------------------------------------------------------------- the samples file

/** The UTC day of the file's first sample, read from its first few KB. */
function firstDay(path: string): string | null {
  if (!existsSync(path)) return null;
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const m = /"time":"(\d{4}-\d{2}-\d{2})T/.exec(buf.subarray(0, n).toString("utf8"));
    return m ? (m[1] as string) : statSync(path).birthtime.toISOString().slice(0, 10);
  } finally {
    closeSync(fd);
  }
}

const ROTATED = /^samples-(\d{4}-\d{2}-\d{2})\.jsonl$/;

/** Moves a file from an earlier day aside as samples-<day>.jsonl and drops days past the 7th. */
function rotate(dir: string, now: Date): void {
  const path = join(dir, "samples.jsonl");
  const today = now.toISOString().slice(0, 10);
  const day = firstDay(path);
  if (day && day !== today) {
    const target = join(dir, `samples-${day}.jsonl`);
    if (existsSync(target)) {
      appendFileSync(target, readFileSync(path));
      rmSync(path);
    } else renameSync(path, target);
  }
  const oldest = new Date(now.getTime() - (KEEP_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
  for (const f of readdirSync(dir)) {
    const m = ROTATED.exec(f);
    if (m && (m[1] as string) < oldest) rmSync(join(dir, f), { force: true });
  }
}

function parseLines(path: string): SampleLine[] {
  if (!existsSync(path)) return [];
  const out: SampleLine[] = [];
  for (const text of readFileSync(path, "utf8").split("\n")) {
    if (!text.trim()) continue;
    try {
      const line = JSON.parse(text) as SampleLine;
      if (line && typeof line.time === "string") out.push(line);
    } catch {
      // a torn or foreign line is skipped, never fatal
    }
  }
  return out;
}

/** Samples with fromMs < time <= toMs, oldest first, from the current file and earlier days. */
export function readSamples(home: string, fromMs: number, toMs: number): SampleLine[] {
  const dir = machinePaths(home).dir;
  const fromDay = new Date(fromMs).toISOString().slice(0, 10);
  const rotated = existsSync(dir)
    ? readdirSync(dir)
        .map((f) => ROTATED.exec(f)?.[1])
        .filter((d): d is string => d !== undefined && d >= fromDay)
        .sort()
    : [];
  const lines = [
    ...rotated.flatMap((d) => parseLines(join(dir, `samples-${d}.jsonl`))),
    ...parseLines(samplesPath(home)),
  ];
  // Ordered by time, not by file order: a clock that moved back writes lines out of order.
  return lines
    .filter((l) => {
      const t = Date.parse(l.time);
      return t > fromMs && t <= toMs;
    })
    .sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
}

// ---------------------------------------------------------------- real readers

const UNIT_MB: Record<string, number> = {
  "": 1 / MB,
  B: 1 / MB,
  K: 1 / 1024,
  M: 1,
  G: 1024,
  T: 1024 * 1024,
};
const mb1 = (n: number) => Math.round(n * 10) / 10;

/** `top -l 1 -o mem -stats pid,mem,command`: the five biggest by footprint (MEM), biggest first. */
export function parseTop(text: string): TopProc[] | null {
  const lines = text.split("\n");
  const header = lines.findIndex((l) => /^\s*PID\s+MEM\s+COMMAND\s*$/.test(l));
  if (header < 0) return null;
  const rows: TopProc[] = [];
  for (const l of lines.slice(header + 1)) {
    const m = /^\s*(\d+)\s+(\d+(?:\.\d+)?)([BKMGT]?)[+-]?\s+(.*?)\s*$/.exec(l);
    if (!m) continue;
    rows.push({
      pid: Number(m[1]),
      name: m[4] as string,
      mb: mb1(Number(m[2]) * (UNIT_MB[m[3] as string] as number)),
    });
  }
  return rows.sort((a, b) => b.mb - a.mb).slice(0, 5);
}

/** `ps -eo pid=,rss=,comm=` (rss in KB): the five biggest by resident size, biggest first. */
export function parsePsTop(text: string): TopProc[] | null {
  const rows: TopProc[] = [];
  for (const l of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(l);
    if (m)
      rows.push({
        pid: Number(m[1]),
        name: basename(m[3] as string),
        mb: mb1(Number(m[2]) / 1024),
      });
  }
  return rows.length > 0 ? rows.sort((a, b) => b.mb - a.mb).slice(0, 5) : null;
}

/**
 * The five biggest processes. macOS: top's MEM (the footprint, which counts compressed and
 * swapped pages; resident size would miss most of a swapping machine). Linux: ps rss.
 */
export function realTop(platform: NodeJS.Platform = process.platform): TopProc[] | null {
  const run = (cmd: string, args: string[]) => {
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 15_000 });
    return r.status === 0 && !r.error ? r.stdout : null;
  };
  if (platform === "darwin") {
    const text = run("top", ["-l", "1", "-n", "5", "-o", "mem", "-stats", "pid,mem,command"]);
    return text === null ? null : parseTop(text);
  }
  const text = run("ps", ["-eo", "pid=,rss=,comm=", "--sort=-rss"]);
  return text === null ? null : parsePsTop(text);
}

/**
 * Lease counts from MG-1's registry, read-only (no lock: the registry is replaced by rename).
 * Each lease is classified by serve's own `leaseState`, so these counts match `serve list` and
 * `reap`. Any lease whose state can't be read makes the counts unknown (null), never a guess.
 */
export function realLeaseCounts(home: string, now: Date): LeaseCounts | null {
  const leases = readRegistry(machinePaths(home).registry).servers;
  const c: LeaseCounts = { total: leases.length, live: 0, expired: 0, orphaned: 0, gone: 0 };
  if (leases.length === 0) return c;
  const table = processTable(realOps);
  for (const lease of leases) {
    const state = leaseState(lease, realOps, realExec, table);
    if (state === "unknown") return null;
    const expired =
      !lease.keep && lease.expiresAt !== null && Date.parse(lease.expiresAt) <= now.getTime();
    if (state === "orphaned") c.orphaned++;
    else if (expired) c.expired++;
    else if (state === "alive") c.live++;
    else c.gone++;
  }
  return c;
}

/** The unleased count from the reaper's last run (reap-state.json), with when that was. */
export function realUnleased(home: string): { count: number; asOf: string } | null {
  const path = join(machinePaths(home).dir, "reap-state.json");
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { unleased?: unknown };
  if (!Array.isArray(parsed.unleased)) return null;
  return { count: parsed.unleased.length, asOf: statSync(path).mtime.toISOString() };
}
