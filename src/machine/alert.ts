import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { AlertSettings } from "./check.js";
import { machineDir, machineDirProblem } from "./machine-dir.js";
import { type Lock, type Locker, platformLocker } from "./slots.js";

/**
 * The monitor's alerts: which level the machine is at, whether that is worth a message, and the
 * message itself. A message holds numbers and the owner's label only: no path, project, process,
 * command or host name can reach it, because nothing but numbers and fixed words is ever put in.
 */

/** `unknown`: a reading that decides ok could not be read, and nothing known is over a line. */
export type Level = "ok" | "warn" | "alarm" | "unknown";
export type AlertKind = "warn" | "alarm" | "recovery";

/** The figures an alert decision and an alert body use. Null means not known. */
export interface Figures {
  swapUsedGb: number | null;
  swapFreeGb: number | null;
  diskFreeGb: number | null;
  load: number | null;
  /** When it was sampled (ms); the sustained warn needs it. */
  atMs?: number;
  /**
   * Metrics with a part that could not be read (one disk of two, say). The figure above is then a
   * bound from the parts that were read: enough to prove a line was crossed, never that it was not.
   */
  unknown?: string[];
}

const RANK: Record<Exclude<Level, "unknown">, number> = { ok: 0, warn: 1, alarm: 2 };

/** A message that could not be delivered is tried again after this long, not every minute. */
export const RETRY_MS = 5 * 60_000;

/** The sampler's cadence, which the sustained warn measures time in. */
const CADENCE_MS = 60_000;
/** launchd can run a job a little early or late; the sustained span allows this much. */
const SLACK_MS = 30_000;

/** How many sent alerts alert-state.json remembers (for `machine status`). */
const HISTORY = 500;

const known = (n: number | null | undefined): n is number =>
  typeof n === "number" && Number.isFinite(n);

/**
 * The machine's level now. `previous` are the samples just before this one (newest last), already
 * limited to the recent window by the caller.
 * - alarm is immediate, on any known figure over its line;
 * - the swap warn needs `warnForSamples` samples in a row over the line, spanning at least
 *   (warnForSamples - 1) sample intervals (less a little slack), so a burst of calls is not time;
 * - ok needs every reading that decides it to be known, every part of it. A reading that could
 *   not be read, wholly or in part, is never taken as normal: then the level is `unknown`.
 */
export function levelFor(
  current: Figures,
  previous: Figures[],
  s: AlertSettings,
): { level: Level; reasons: string[] } {
  const alarm: string[] = [];
  const warn: string[] = [];
  const { swapUsedGb: used, swapFreeGb: free, diskFreeGb: disk } = current;
  if (known(used) && used > s.alarmSwapUsedGb) alarm.push(`swap used over ${s.alarmSwapUsedGb} GB`);
  if (s.alarmSwapFreeGb !== null && known(used) && used > 0 && known(free)) {
    if (free < s.alarmSwapFreeGb) alarm.push(`swap free under ${s.alarmSwapFreeGb} GB`);
  }
  if (known(disk) && disk < s.alarmDiskFreeGb)
    alarm.push(`free disk under ${s.alarmDiskFreeGb} GB`);
  if (alarm.length > 0) return { level: "alarm", reasons: alarm };

  const over = (f: Figures) => known(f.swapUsedGb) && f.swapUsedGb > s.warnSwapUsedGb;
  const need = s.warnForSamples - 1;
  const before = need > 0 ? previous.slice(-need) : [];
  const first = before[0];
  const spans =
    need === 0 ||
    (known(current.atMs) &&
      known(first?.atMs) &&
      current.atMs - (first?.atMs as number) >= need * CADENCE_MS - SLACK_MS);
  if (over(current) && before.length === need && before.every(over) && spans) {
    warn.push(`swap used over ${s.warnSwapUsedGb} GB for ${s.warnForSamples} samples`);
  }
  if (known(disk) && disk < s.warnDiskFreeGb) warn.push(`free disk under ${s.warnDiskFreeGb} GB`);
  if (warn.length > 0) return { level: "warn", reasons: warn };

  const deciding = [used, disk, ...(s.alarmSwapFreeGb !== null ? [free] : [])];
  const partial = current.unknown ?? [];
  if (!deciding.every(known) || partial.includes("swap") || partial.includes("disk")) {
    return { level: "unknown", reasons: ["a reading could not be read"] };
  }
  return { level: "ok", reasons: [] };
}

// ---------------------------------------------------------------- state

const Iso = z.string().refine((t) => Number.isFinite(Date.parse(t)));
const Kind = z.enum(["warn", "alarm", "recovery"]);
const AttemptSchema = z.object({ at: Iso, delivered: z.boolean().nullable() });
/** Only these fields are kept: no free text from the file ever reaches status. */
const EntrySchema = z.object({ at: Iso, kind: Kind, delivered: z.boolean().nullable() });

/** One message: when it was tried, and whether it arrived (null while it is being sent). */
export type Attempt = z.infer<typeof AttemptSchema>;

export interface AlertState {
  version: 1;
  /** The level at the last sample whose level was known. */
  level: Exclude<Level, "unknown">;
  /** A warn or alarm was DELIVERED and no recovery since, so the next ok sample sends one. */
  open: boolean;
  last: Partial<Record<AlertKind, Attempt>>;
  history: z.infer<typeof EntrySchema>[];
}

const fresh = (): AlertState => ({ version: 1, level: "ok", open: false, last: {}, history: [] });

/**
 * Whether this sample sends a message, and the state after it. Never cries wolf:
 * - a level going up sends it, unless that level went out within `repeatMinutes`;
 * - a level held sends a reminder only once every `repeatMinutes`;
 * - a level going down (alarm to warn) sends nothing;
 * - back to ok sends one recovery, only after a warn or alarm was delivered;
 * - an unknown level sends nothing and changes nothing;
 * - a message that failed is tried again after RETRY_MS, not every minute;
 * - a last-sent time in the future (the clock moved back) is an expired cooldown.
 * The returned state records the attempt (delivered: null); `recordDelivery` fills in how it went.
 */
export function planAlert(
  state: AlertState | null,
  level: Level,
  nowMs: number,
  s: AlertSettings,
): { send: AlertKind | null; state: AlertState } {
  const st: AlertState = structuredClone(state ?? fresh());
  if (level === "unknown") return { send: null, state: st };
  const quiet = (kind: AlertKind) => {
    const a = st.last[kind];
    if (!a) return false;
    const at = Date.parse(a.at);
    if (at > nowMs) return false;
    const window = a.delivered === false ? RETRY_MS : s.repeatMinutes * 60_000;
    return nowMs - at < window;
  };
  let send: AlertKind | null = null;
  if (level === "ok") {
    const failed = st.last.recovery?.delivered === false && quiet("recovery");
    if (st.open && !failed) send = "recovery";
  } else if (RANK[level] > RANK[st.level]) {
    if (!quiet(level)) send = level;
  } else {
    const atOrAbove: AlertKind[] = level === "warn" ? ["warn", "alarm"] : ["alarm"];
    if (atOrAbove.every((k) => !quiet(k))) send = level;
  }
  st.level = level;
  if (send) {
    const at = new Date(nowMs).toISOString();
    st.last[send] = { at, delivered: null };
    st.history = [...st.history, { at, kind: send, delivered: null }].slice(-HISTORY);
    if (send === "recovery") st.open = false;
  }
  return { send, state: st };
}

/**
 * Records how the message tried at `at` went. Only a delivered warn or alarm opens an incident
 * (and so earns a recovery later); a recovery that failed is owed again.
 */
export function recordDelivery(
  state: AlertState,
  kind: AlertKind,
  at: string,
  delivered: boolean,
): AlertState {
  const st: AlertState = structuredClone(state);
  const last = st.last[kind];
  if (last && last.at === at) last.delivered = delivered;
  const entry = st.history.findLast((h) => h.kind === kind && h.at === at);
  if (entry) entry.delivered = delivered;
  if (kind === "recovery") st.open = !delivered;
  else if (delivered) st.open = true;
  return st;
}

export const alertStatePath = (home: string) => join(home, "machine", "alert-state.json");

/**
 * The saved state, checked field by field: an entry that does not fit is dropped, and a file that
 * cannot be used at all is null (then the caller rebuilds it from the samples).
 */
export function readAlertState(home: string): AlertState | null {
  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(readFileSync(alertStatePath(home), "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    parsed = raw as Record<string, unknown>;
  } catch {
    return null;
  }
  const level = z.enum(["ok", "warn", "alarm"]).safeParse(parsed.level);
  if (!level.success) return null;
  const last: AlertState["last"] = {};
  const rawLast = (parsed.last && typeof parsed.last === "object" ? parsed.last : {}) as Record<
    string,
    unknown
  >;
  for (const kind of Kind.options) {
    const a = AttemptSchema.safeParse(rawLast[kind]);
    if (a.success) last[kind] = a.data;
  }
  const history = (Array.isArray(parsed.history) ? parsed.history : []).flatMap((h) => {
    const e = EntrySchema.safeParse(h);
    return e.success ? [e.data] : [];
  });
  return { version: 1, level: level.data, open: parsed.open === true, last, history };
}

export function writeAlertState(home: string, state: AlertState): void {
  const path = alertStatePath(home);
  machineDir(home);
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** What a sample line says about alerts, for rebuilding a lost state. */
export interface PastSample {
  time: string;
  level: Level;
  alert: AlertKind | null;
}

/**
 * A state rebuilt from the samples' `alert` fields after alert-state.json was lost or torn, so
 * the cooldown is not reset. Conservative: each alert found counts as delivered (its cooldown
 * holds) but none opens an incident, so a lost state never produces a recovery.
 */
export function rebuildState(samples: PastSample[], nowMs: number): AlertState {
  const st = fresh();
  for (const l of [...samples].sort((a, b) => Date.parse(a.time) - Date.parse(b.time))) {
    if (Date.parse(l.time) > nowMs) continue;
    if (l.level === "ok" || l.level === "warn" || l.level === "alarm") st.level = l.level;
    if (l.alert === "warn" || l.alert === "alarm" || l.alert === "recovery") {
      st.last[l.alert] = { at: l.time, delivered: true };
      st.history.push({ at: l.time, kind: l.alert, delivered: true });
    }
  }
  return st;
}

// ---------------------------------------------------------------- one alert, under a lock

export interface AlertRun {
  home: string;
  level: Level;
  figures: Figures;
  nowMs: number;
  settings: AlertSettings & { url: string };
  /** Recent samples (at least the last `repeatMinutes`), for rebuilding a lost state. */
  history: () => PastSample[];
  timeoutMs: number;
  fetch?: typeof fetch;
  locker?: Locker;
  lockWaitMs?: number;
}

export interface AlertOutcome {
  sent: { kind: AlertKind; delivered: boolean; reason?: string } | null;
  problems: string[];
  notes: string[];
}

async function acquire(
  home: string,
  path: string,
  locker: Locker,
  waitMs: number,
): Promise<Lock | string> {
  const bad = machineDirProblem(home);
  if (bad) return bad;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const t = await locker(path);
    if (t.status === "held") return t.lock;
    if (t.status === "error") return t.reason;
    if (Date.now() >= deadline) {
      return `timed out after ${waitMs / 1000}s waiting for the alert lock ${path}`;
    }
    await new Promise((ok) => setTimeout(ok, 25));
  }
}

/**
 * Decides, sends and records one alert while holding <home>/machine/alert.lock (heavy's flock
 * helper), so two samples never both send. No state written means no dedupe, so no send: when the
 * attempt cannot be recorded first, nothing goes out and the reason is returned instead.
 */
export async function runAlert(run: AlertRun): Promise<AlertOutcome> {
  const out: AlertOutcome = { sent: null, problems: [], notes: [] };
  const lockPath = join(run.home, "machine", "alert.lock");
  const lock = await acquire(
    run.home,
    lockPath,
    run.locker ?? platformLocker(),
    run.lockWaitMs ?? 15_000,
  );
  if (typeof lock === "string") {
    out.problems.push(`could not take the alert lock; no alert sent: ${lock}`);
    return out;
  }
  try {
    let state = readAlertState(run.home);
    if (!state) {
      const existed = existsSync(alertStatePath(run.home));
      let past: PastSample[] = [];
      try {
        past = run.history();
      } catch {
        // no history to rebuild from: start afresh
      }
      const alerts = past.filter((p) => p.alert !== null).length;
      if (existed || alerts > 0) {
        state = rebuildState(past, run.nowMs);
        out.notes.push(
          `the alert state was ${existed ? "unreadable" : "missing"}; rebuilt from samples.jsonl (${alerts} alert${alerts === 1 ? "" : "s"} in the last ${run.settings.repeatMinutes} min)`,
        );
      }
    }
    const plan = planAlert(state, run.level, run.nowMs, run.settings);
    try {
      writeAlertState(run.home, plan.state);
    } catch (error) {
      const why = (error as Error).message;
      out.problems.push(
        plan.send
          ? `could not save the alert state; no alert sent (without it a repeat cannot be held back): ${why}`
          : `could not save the alert state: ${why}`,
      );
      return out;
    }
    if (!plan.send) return out;
    const kind = plan.send;
    const at = new Date(run.nowMs).toISOString();
    const post = await postAlert(
      run.settings.url,
      alertBody(kind, run.figures, run.settings.label),
      alertHeaders(kind, run.settings.label),
      { timeoutMs: run.timeoutMs, ...(run.fetch ? { fetch: run.fetch } : {}) },
    );
    out.sent = { kind, delivered: post.ok, ...(post.ok ? {} : { reason: post.reason }) };
    try {
      writeAlertState(run.home, recordDelivery(plan.state, kind, at, post.ok));
    } catch (error) {
      out.problems.push(
        `could not save the alert state after sending: ${(error as Error).message}`,
      );
    }
    return out;
  } finally {
    await lock.release();
  }
}

// ---------------------------------------------------------------- message

const swapText = (gb: number | null) =>
  known(gb) ? `swap ${gb.toFixed(1)} GB used` : "swap unknown";
/** Free disk rounds down: never shown as more than there is (19.5 GB reads "19", under 20). */
const diskText = (gb: number | null) =>
  known(gb) ? `disk ${Math.floor(gb)} GB free` : "disk unknown";
const loadText = (n: number | null) =>
  known(n) ? `load ${n >= 10 ? Math.round(n) : n.toFixed(1)}` : "load unknown";

/** e.g. "mini: swap 14.2 GB used, disk 41 GB free, load 87 (alarm)". Numbers and the label only. */
export function alertBody(kind: AlertKind, f: Figures, label: string): string {
  const figures = `${swapText(f.swapUsedGb)}, ${diskText(f.diskFreeGb)}, ${loadText(f.load)}`;
  return kind === "recovery"
    ? `${label}: back to normal. ${figures}`
    : `${label}: ${figures} (${kind})`;
}

/** ntfy's publish headers: a title and a priority (5 urgent, 4 high, 3 default). */
export function alertHeaders(kind: AlertKind, label: string): Record<string, string> {
  return {
    "Content-Type": "text/plain; charset=utf-8",
    Title: kind === "recovery" ? `${label} back to normal` : `${label} ${kind}`,
    Priority: kind === "alarm" ? "5" : kind === "warn" ? "4" : "3",
  };
}

export type Post = { ok: true } | { ok: false; reason: string };

/**
 * POSTs the message (ntfy: the body is the message). Never throws and never takes longer than
 * `timeoutMs`. The reason never repeats the URL: the topic in it is the only secret here.
 */
export async function postAlert(
  url: string,
  body: string,
  headers: Record<string, string>,
  opts: { timeoutMs: number; fetch?: typeof fetch },
): Promise<Post> {
  const f = opts.fetch ?? fetch;
  try {
    const res = await f(url, {
      method: "POST",
      body,
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    await res.body?.cancel().catch(() => undefined);
    return res.ok ? { ok: true } : { ok: false, reason: `HTTP ${res.status}` };
  } catch (error) {
    const e = error as Error & { cause?: { code?: string } };
    if (e.name === "TimeoutError" || e.name === "AbortError") {
      return { ok: false, reason: `timed out after ${opts.timeoutMs} ms` };
    }
    return { ok: false, reason: `could not send (${e.cause?.code ?? e.name})` };
  }
}
