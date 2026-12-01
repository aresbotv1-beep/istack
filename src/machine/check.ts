import { existsSync, readFileSync, statSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { type Document, isMap, isScalar, LineCounter, parseDocument } from "yaml";
import { z } from "zod";
import type { Readings } from "./readings.js";

const GB = 2 ** 30;
const MB = 2 ** 20;

/** The most heavy slots a machine may have. */
export const MAX_SLOTS = 64;

/**
 * Per-machine limits from <home>/machine.yaml (never in a repo: iStack is public and these are
 * one box's numbers). GB and MB are binary (2^30, 2^20 bytes), the units sysctl reports.
 */
const MachineConfig = z
  .object({
    /**
     * Wait while more swap than this is in use. Default: this machine's physical RAM in GB (owner
     * ruling 2026-12-01, "Size of RAM"): a 16 GB Mac routinely carries ~14 GB of swap, and the
     * swap-out rate below is what catches active thrashing.
     */
    swapUsedMaxGb: z.number().min(0).max(1024).optional(),
    /**
     * Optional floor on swap free. Off by default: macOS grows swap on demand, so "free" is
     * usually under a GB on a healthy Mac and 0 before the first swapfile exists.
     */
    swapFreeMinGb: z.number().min(0).max(1024).nullable().default(null),
    /**
     * Wait while the machine writes more than this to swap per second. MB/s, not pages/s: a page
     * is 16 KB on Apple silicon and 4 KB on most Linux, so one pages/s number would mean 4x more.
     */
    swapOutMaxMBps: z.number().min(0).max(10_000).default(1),
    /** Wait while the working directory's or ISTACK_HOME's volume has less free space. */
    diskFreeMinGb: z.number().min(0).max(100_000).default(10),
    /** Heavy jobs allowed at once (`istack heavy --slots` overrides). */
    slots: z.number().int().min(1).max(MAX_SLOTS).default(2),
  })
  .strict();

/** Loopback hosts an alert may reach over plain http (a local relay, or a test listener). */
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

function alertUrlOk(text: string): boolean {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
}

/**
 * The monitor's alerts (`istack machine sample`). The code ships with no URL: the owner sets the
 * topic per machine. GB are binary, like the rest of this file. The swap lines are swap USED, for
 * the reason above: macOS keeps swap free small on purpose.
 */
const AlertConfig = z
  .object({
    /** Where alerts are POSTed (an ntfy topic URL). https, or http only to this machine. */
    url: z
      .string()
      .max(2048)
      .refine(alertUrlOk, "must be an https URL (plain http only to 127.0.0.1, ::1 or localhost)")
      .nullable()
      .default(null),
    /** The only words an alert carries besides numbers, so it can never hold a path or a name. */
    label: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,15}$/, "must be 1-16 letters, digits, spaces, _ . or -")
      .default("mac"),
    /** Warn when swap used stays over this for `warnForSamples` samples in a row. */
    warnSwapUsedGb: z.number().min(0).max(1024).default(8),
    warnForSamples: z.number().int().min(1).max(60).default(5),
    /** Warn at once when the smallest free disk is under this. */
    warnDiskFreeGb: z.number().min(0).max(100_000).default(20),
    /** Alarm at once when swap used is over this. */
    alarmSwapUsedGb: z.number().min(0).max(1024).default(16),
    /** Optional: alarm when swap free is under this while swap is in use. Off by default. */
    alarmSwapFreeGb: z.number().min(0).max(1024).nullable().default(null),
    /** Alarm at once when the smallest free disk is under this. */
    alarmDiskFreeGb: z.number().min(0).max(100_000).default(10),
    /** At most one alert per level in this many minutes. */
    repeatMinutes: z.number().int().min(1).max(1440).default(60),
  })
  .strict();

export type AlertSettings = z.infer<typeof AlertConfig>;

export const DEFAULT_ALERT: AlertSettings = AlertConfig.parse({});

/** machine.yaml as a whole: the heavy-job limits plus the monitor's `alert` block. */
const MachineFile = MachineConfig.extend({ alert: AlertConfig.optional() }).strict();

export type MachineThresholds = Omit<z.infer<typeof MachineConfig>, "swapUsedMaxGb"> & {
  swapUsedMaxGb: number;
};

/** Physical RAM in whole GB (nearest), at least 1 and at most the key's 1024 ceiling. */
export function ramGb(totalMemBytes: number): number {
  return Math.min(1024, Math.max(1, Math.round(totalMemBytes / GB)));
}

/** The limits with no machine.yaml, for a machine with `totalMemBytes` of RAM. */
export function defaultThresholds(totalMemBytes: number = totalmem()): MachineThresholds {
  return withDefaults(MachineConfig.parse({}), totalMemBytes);
}

function withDefaults(
  config: z.infer<typeof MachineConfig>,
  totalMemBytes: number,
): MachineThresholds {
  return { ...config, swapUsedMaxGb: config.swapUsedMaxGb ?? ramGb(totalMemBytes) };
}

/** This machine's defaults. */
export const DEFAULT_THRESHOLDS: MachineThresholds = defaultThresholds();

export type ConfigResult = { ok: true; config: MachineThresholds } | { ok: false; reason: string };

type FileResult = { ok: true; data: z.infer<typeof MachineFile> } | { ok: false; reason: string };

function loadMachineFile(home: string): FileResult {
  const path = join(home, "machine.yaml");
  if (!existsSync(path)) return { ok: true, data: MachineFile.parse({}) };
  // Every problem is told as "line N: <key path>: <problem>" built from the line number, the
  // schema's own key names and fixed words. Never a value or the parser's excerpt: the alert URL
  // is a secret topic, and these reasons reach stderr and the scheduled job's log.
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    // A directory, no permission, an IO error: the code only, never a stack or the contents.
    const code = (error as NodeJS.ErrnoException).code ?? "read error";
    return { ok: false, reason: `${path} could not be read (${code})` };
  }
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines });
  const bad = (line: number, keys: (string | number)[], problem: string) => {
    const where = keys.length > 0 ? `${keys.join(".")}: ` : "";
    return { ok: false as const, reason: `${path} is invalid: line ${line}: ${where}${problem}` };
  };
  const yamlError = doc.errors[0];
  if (yamlError) {
    const line = yamlError.linePos?.[0]?.line ?? 1;
    const keys = keyPathAt(doc, yamlError.pos[0]);
    return yamlError.code === "DUPLICATE_KEY"
      ? bad(line, keys, "duplicate key")
      : bad(line, [], `not valid YAML (${yamlError.code.toLowerCase().replace(/_/g, " ")})`);
  }
  const result = MachineFile.safeParse(doc.toJS() ?? {});
  if (result.success) return { ok: true, data: result.data };
  const issue = result.error.issues[0] as z.core.$ZodIssue;
  const keys = issue.path.filter((k): k is string | number => typeof k !== "symbol");
  const lineOf = (offset: number | undefined) =>
    offset === undefined ? 1 : lines.linePos(offset).line;
  if (issue.code === "unrecognized_keys") {
    const key = issue.keys[0] ?? "";
    const at = keyNode(doc, keys, key)?.range?.[0];
    const named = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) ? ` ${key}` : "";
    return bad(lineOf(at), keys, `an unknown key${named}`);
  }
  const node = doc.getIn(keys, true) as { range?: [number, number, number] } | undefined;
  return bad(
    lineOf(node?.range?.[0] ?? keyNode(doc, keys.slice(0, -1), String(keys.at(-1)))?.range?.[0]),
    keys,
    problemOf(issue),
  );
}

/** A schema problem in fixed words: never the value that failed. */
function problemOf(issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case "invalid_type":
      return `expected ${issue.expected}`;
    case "too_big":
      return `must be at most ${issue.maximum}`;
    case "too_small":
      return `must be at least ${issue.minimum}`;
    case "custom":
    case "invalid_format":
      return issue.message; // this file's own messages, or zod's naming only the pattern
    default:
      return "not an allowed value";
  }
}

/** The key node named `key` in the mapping at `keys`, if there is one. */
function keyNode(doc: Document, keys: (string | number)[], key: string) {
  const map = keys.length === 0 ? doc.contents : doc.getIn(keys, true);
  if (!isMap(map)) return undefined;
  const pair = map.items.find((p) => isScalar(p.key) && String(p.key.value) === key);
  return pair && isScalar(pair.key) ? pair.key : undefined;
}

/** The path of schema keys down to the key at `offset` (only names that are plain words). */
function keyPathAt(doc: Document, offset: number): string[] {
  const path: string[] = [];
  let node: unknown = doc.contents;
  for (;;) {
    if (!isMap(node)) return path;
    let next: unknown;
    for (const pair of node.items) {
      if (!isScalar(pair.key)) continue;
      const name = String(pair.key.value);
      const plain = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name);
      const [kStart, kEnd] = pair.key.range ?? [-1, -1];
      if (offset >= kStart && offset < kEnd) return plain ? [...path, name] : path;
      const range = (pair.value as { range?: [number, number, number] } | null)?.range;
      if (range && offset >= range[0] && offset < range[2] && plain) {
        path.push(name);
        next = pair.value;
        break;
      }
    }
    if (next === undefined) return path;
    node = next;
  }
}

/**
 * Reads <home>/machine.yaml; a missing file means the defaults. The `alert` block is validated
 * here too but never returned: its URL is a secret topic and `check --json` prints the thresholds.
 */
export function loadMachineConfig(home: string, totalMemBytes: number = totalmem()): ConfigResult {
  const file = loadMachineFile(home);
  if (!file.ok) return file;
  const { alert: _alert, ...config } = file.data;
  return { ok: true, config: withDefaults(config, totalMemBytes) };
}

/** The monitor's alert settings from <home>/machine.yaml (defaults, with no URL, when absent). */
export function loadAlertSettings(
  home: string,
): { ok: true; alert: AlertSettings } | { ok: false; reason: string } {
  const file = loadMachineFile(home);
  if (!file.ok) return file;
  return { ok: true, alert: file.data.alert ?? DEFAULT_ALERT };
}

/**
 * A warning when <home>/machine.yaml sets alert.url (a secret topic) and its group or others can
 * read it; null otherwise. Names the path and mode, never the URL.
 */
export function configModeWarning(home: string): string | null {
  const path = join(home, "machine.yaml");
  const settings = loadAlertSettings(home);
  if (!settings.ok || !settings.alert.url) return null;
  let mode: number;
  try {
    mode = statSync(path).mode & 0o777;
  } catch {
    return null;
  }
  // Only read bits matter: the topic leaks to whoever can read the file (MG-I10).
  if ((mode & 0o044) === 0) return null;
  return `${path} holds alert.url and is readable by others (mode ${mode.toString(8).padStart(4, "0")}); run: chmod 600 ${path}`;
}

/**
 * `warnings` name gating metrics that could not be read. Every gating metric fails open when it
 * is unknown (a stuck queue is worse than one unmeasured start), but never silently: heavy prints
 * each warning and `check --json` lists it under `unknown`.
 */
export type Verdict = { status: "ok" | "wait"; reasons: string[]; warnings: string[] };

const gb = (bytes: number) => `${(bytes / GB).toFixed(1)} GB`;

/** Gating metrics, in the words used in warnings. Load and memory pressure never gate. */
const GATING: Record<string, string> = {
  swap: "swap use",
  swapOut: "swap-out rate",
  disk: "free disk",
};

/** ok, or wait with every reason that tripped. Only known gating metrics decide. */
export function decide(readings: Readings, limits: MachineThresholds): Verdict {
  const reasons: string[] = [];
  const { swap, swapOut, disks } = readings;
  if (swap && swap.usedBytes > limits.swapUsedMaxGb * GB) {
    reasons.push(`swap used ${gb(swap.usedBytes)} is over the ${limits.swapUsedMaxGb} GB limit`);
  }
  if (swap && limits.swapFreeMinGb !== null && swap.freeBytes < limits.swapFreeMinGb * GB) {
    reasons.push(`swap free ${gb(swap.freeBytes)} is under ${limits.swapFreeMinGb} GB`);
  }
  if (swapOut && swapOut.bytesPerSec > limits.swapOutMaxMBps * MB) {
    reasons.push(
      `swapping out ${(swapOut.bytesPerSec / MB).toFixed(1)} MB/s over ${Number(swapOut.overSeconds.toFixed(2))} s (limit ${limits.swapOutMaxMBps} MB/s)`,
    );
  }
  const smallest = [...disks].sort((a, b) => a.freeBytes - b.freeBytes)[0];
  if (smallest && smallest.freeBytes < limits.diskFreeMinGb * GB) {
    reasons.push(
      `disk free ${gb(smallest.freeBytes)} on ${smallest.path} is under ${limits.diskFreeMinGb} GB`,
    );
  }
  const warnings = readings.unknown
    .filter((u) => u.metric in GATING)
    .map((u) => `${GATING[u.metric]} could not be read (${u.reason}); not gated on it`);
  return { status: reasons.length > 0 ? "wait" : "ok", reasons, warnings };
}

export interface CheckReport extends Verdict {
  /** Metrics that could not be read or did not parse, gating or not. */
  unknown: Readings["unknown"];
  readings: Readings;
  thresholds: MachineThresholds;
}
