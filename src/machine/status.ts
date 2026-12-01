import { type AlertKind, type Level, readAlertState } from "./alert.js";
import { readSamples, type SampleLine } from "./sample.js";

/** `istack machine status`: the last hour of samples, in a few lines a person reads at a glance. */

const HOUR_MS = 3_600_000;

export interface Spread {
  min: number;
  avg: number;
  max: number;
}

export interface HourSummary {
  since: string;
  until: string;
  samples: number;
  lastAt: string | null;
  swapUsedGb: Spread | null;
  diskFreeGb: Spread | null;
  load: Spread | null;
  /** The level at the last sample, and since when it has held. */
  level: Level | null;
  levelSince: string | null;
  /** Times, kinds and delivery only: status never prints free text from the state file. */
  alerts: { at: string; kind: AlertKind; delivered: boolean | null }[];
}

const r2 = (n: number) => Math.round(n * 100) / 100;

function spread(values: (number | null | undefined)[]): Spread | null {
  const xs = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (xs.length === 0) return null;
  const sum = xs.reduce((a, b) => a + b, 0);
  return { min: r2(Math.min(...xs)), avg: r2(sum / xs.length), max: r2(Math.max(...xs)) };
}

export function summarizeHour(home: string, now: Date): HourSummary {
  const until = now.getTime();
  const since = until - HOUR_MS;
  const lines: SampleLine[] = readSamples(home, since, until);
  const last = lines.at(-1) ?? null;
  let levelSince: string | null = null;
  if (last) {
    levelSince = last.time;
    for (let i = lines.length - 1; i >= 0 && lines[i]?.level === last.level; i--) {
      levelSince = (lines[i] as SampleLine).time;
    }
  }
  const alerts = (readAlertState(home)?.history ?? [])
    .filter((h) => {
      const t = Date.parse(h.at);
      return t > since && t <= until;
    })
    .map(({ at, kind, delivered }) => ({ at, kind, delivered }));
  return {
    since: new Date(since).toISOString(),
    until: now.toISOString(),
    samples: lines.length,
    lastAt: last?.time ?? null,
    swapUsedGb: spread(lines.map((l) => l.swap?.usedGb)),
    diskFreeGb: spread(lines.map((l) => l.disk?.freeGb)),
    load: spread(lines.map((l) => l.load?.one)),
    level: last?.level ?? null,
    levelSince,
    alerts,
  };
}

const hhmm = (iso: string) => iso.slice(11, 16);
const one = (n: number) => n.toFixed(1);
const whole = (n: number) => String(Math.round(n));
/** Free space rounds down, so it is never shown as more than there is (19.5 is "19", under 20). */
const floor = (n: number) => String(Math.floor(n));
const loadFmt = (n: number) => (n >= 10 ? whole(n) : one(n));

function row(name: string, s: Spread | null, fmt: (n: number) => string, unit = ""): string {
  const tail = unit ? ` ${unit}` : "";
  return s
    ? `  ${name.padEnd(11)} min ${fmt(s.min)}  avg ${fmt(s.avg)}  max ${fmt(s.max)}${tail}`
    : `  ${name.padEnd(11)} unknown`;
}

export function formatSummary(s: HourSummary): string[] {
  if (s.samples === 0 || !s.lastAt) {
    return [
      "machine status: no samples in the last hour. Is the sample job loaded? See `istack machine install`.",
    ];
  }
  const out = [
    `machine status, last hour: ${s.samples} samples, ${hhmm(s.since)} to ${hhmm(s.until)} UTC`,
  ];
  const ageMin = Math.round((Date.parse(s.until) - Date.parse(s.lastAt)) / 60_000);
  const stale = ageMin >= 5 ? `; last sample ${ageMin} min ago` : "";
  out.push(`  level now: ${s.level} (since ${hhmm(s.levelSince ?? s.lastAt)}${stale})`);
  out.push(row("swap used", s.swapUsedGb, one, "GB"));
  out.push(row("free disk", s.diskFreeGb, floor, "GB"));
  out.push(row("load (1m)", s.load, loadFmt));
  const alerts = s.alerts.map((a) => {
    const how =
      a.delivered === false ? " (not delivered)" : a.delivered === null ? " (sending)" : "";
    return `${hhmm(a.at)} ${a.kind}${how}`;
  });
  out.push(`  alerts sent: ${alerts.length > 0 ? alerts.join(", ") : "none"}`);
  return out;
}
