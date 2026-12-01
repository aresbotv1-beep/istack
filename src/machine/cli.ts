import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { CliIo } from "../cli.js";
import {
  type CheckReport,
  configModeWarning,
  decide,
  loadMachineConfig,
  MAX_SLOTS,
} from "./check.js";
import { type Gate, runHeavy, SLOT_ENV } from "./heavy.js";
import { istackHome } from "./home.js";
import { INSTALL_USAGE, type InstallDeps, runInstallJobsCli } from "./install-cli.js";
import { type ReadResult, readMachine, realReadDeps } from "./readings.js";
import {
  realLeaseCounts,
  realTop,
  realUnleased,
  SAMPLE_INTERVAL_S,
  type SampleDeps,
  takeSample,
} from "./sample.js";
import { type Locker, platformLocker } from "./slots.js";
import { formatSummary, summarizeHour } from "./status.js";

const MACHINE_USAGE = [
  "usage: istack machine check [--json] [--interval 5]",
  "       istack machine sample [--json] [--quiet] [--interval 2]",
  "       istack machine status [--json]",
  INSTALL_USAGE,
].join("\n");
const HEAVY_USAGE = [
  "usage: istack heavy [--slots N] [--wait-max 30m] [--poll 5s] [--interval 5] [--no-background]",
  "                    -- <cmd...>",
  "  Heavy jobs run in their own session without a controlling terminal; interactive prompts",
  "  won't work. The job gets only stdin, stdout, stderr and its slot on fd 9",
  "  (ISTACK_HEAVY_SLOT_FD); no other descriptor reaches it.",
].join("\n");

/** Exit code for "the machine says wait" (EX_TEMPFAIL), shared with heavy's wait-max timeout. */
const WAIT = 75;

/** The longest --wait-max, --poll or --interval: a day, well inside setTimeout's range. */
const MAX_DURATION_MS = 24 * 3_600_000;

export interface MachineDeps {
  /** Reads the machine, sampling the swap-out rate over `intervalSeconds`. */
  read?: (intervalSeconds: number) => Promise<ReadResult>;
  locker?: Locker;
  install?: InstallDeps;
  /** Physical RAM in bytes, which sets the default swap-used limit (os.totalmem() when absent). */
  totalMemBytes?: number;
  /** Stand-ins for `machine sample` and `machine status` (the clock, top, leases, the alert POST). */
  sample?: Partial<Omit<SampleDeps, "home" | "read">>;
}

/** Reads the machine; disk is measured on the working directory's and ISTACK_HOME's volumes. */
function realRead(io: CliIo, home: string) {
  const deps = realReadDeps([resolve(io.cwd), home]);
  return (intervalSeconds: number) => readMachine(deps, intervalSeconds);
}

/**
 * "30m", "5s", "1h", "250ms", or a bare number of seconds, at most a day. Undefined when it does
 * not parse, is not finite, or is longer than a day.
 */
export function parseDuration(text: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(text.trim());
  if (!m) return undefined;
  const scale = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[(m[2] ?? "s") as "ms"];
  const ms = Number(m[1]) * scale;
  return Number.isFinite(ms) && ms <= MAX_DURATION_MS ? ms : undefined;
}

function parseFlags(
  args: string[],
  options: Record<string, { type: "string" | "boolean" }>,
): Record<string, unknown> | string {
  try {
    return parseArgs({ args, options, strict: true, allowPositionals: false }).values;
  } catch (error) {
    return (error as Error).message;
  }
}

/** `--interval` in seconds (default 5); undefined when it does not parse. */
function intervalSeconds(flag: unknown): number | undefined {
  const ms = parseDuration(String(flag ?? "5"));
  return ms === undefined ? undefined : ms / 1000;
}

/**
 * `args` are the words after `machine`. Exit 0 ok, 75 wait, 2 bad usage or the machine (or
 * machine.yaml) could not be read. Gating metrics that could not be read are warned about on
 * stderr and listed under `unknown`; they do not turn ok into wait.
 */
export async function runMachineCli(
  args: string[],
  io: CliIo,
  deps: MachineDeps = {},
): Promise<number> {
  const [command, ...rest] = args;
  if (command === "install" || command === "uninstall") {
    return runInstallJobsCli(command, rest, io, deps.install);
  }
  if (command === "sample") return runSampleCli(rest, io, deps);
  if (command === "status") return runStatusCli(rest, io, deps);
  if (command !== "check") return usage(io, MACHINE_USAGE);
  const flags = parseFlags(rest, { json: { type: "boolean" }, interval: { type: "string" } });
  if (typeof flags === "string") return usage(io, MACHINE_USAGE, flags);
  const interval = intervalSeconds(flags.interval);
  if (interval === undefined)
    return usage(io, MACHINE_USAGE, "--interval must be seconds, at most 24h, e.g. 5");
  const home = istackHome(io.env ?? process.env);
  const config = loadMachineConfig(home, deps.totalMemBytes);
  if (!config.ok) return fail(io, config.reason);
  const read = await (deps.read ?? realRead(io, home))(interval);
  if (!read.ok) return fail(io, `machine check could not run: ${read.reason}`);
  const report: CheckReport = {
    ...decide(read.readings, config.config),
    unknown: read.readings.unknown,
    readings: read.readings,
    thresholds: config.config,
  };
  for (const w of report.warnings) io.err(`warning: ${w}`);
  const modeWarning = configModeWarning(home);
  if (modeWarning) io.err(`warning: ${modeWarning}`);
  if (flags.json) io.out(JSON.stringify(report, null, 2));
  else printReport(report, io);
  return report.status === "ok" ? 0 : WAIT;
}

const GB = 2 ** 30;
const MB = 2 ** 20;

function printReport(r: CheckReport, io: CliIo): void {
  io.out(`machine: ${r.status}`);
  for (const reason of r.reasons) io.out(`  - ${reason}`);
  const { swap, swapOut, load, disks, memoryPressure } = r.readings;
  const gb = (b: number) => (b / GB).toFixed(1);
  const unknown = (m: string) => r.unknown.some((u) => u.metric === m);
  io.out(
    [
      swap
        ? `swap ${gb(swap.usedBytes)} of ${gb(swap.totalBytes)} GB used (${gb(swap.freeBytes)} GB free)`
        : "swap unknown",
      swapOut
        ? `swap-out ${(swapOut.bytesPerSec / MB).toFixed(1)} MB/s over ${Number(swapOut.overSeconds.toFixed(2))} s`
        : unknown("swapOut")
          ? "swap-out unknown"
          : "swap-out not sampled",
      load
        ? `load ${load.one.toFixed(2)} ${load.five.toFixed(2)} ${load.fifteen.toFixed(2)}`
        : "load unknown",
      ...disks.map((d) => `disk ${gb(d.freeBytes)} GB free at ${d.path}`),
      `pressure ${memoryPressure ? memoryPressure.value : "unknown"}`,
    ].join(" · "),
  );
}

/**
 * `machine sample`: one line appended to <home>/machine/samples.jsonl, and an alert when it
 * crosses a line. Exit 0 recorded (an alert that failed is a warning, never a failure), 1
 * recorded with a problem (machine.yaml, the file), 2 bad usage or nothing could be read.
 */
async function runSampleCli(args: string[], io: CliIo, deps: MachineDeps): Promise<number> {
  const flags = parseFlags(args, {
    json: { type: "boolean" },
    quiet: { type: "boolean" },
    interval: { type: "string" },
  });
  if (typeof flags === "string") return usage(io, MACHINE_USAGE, flags);
  const interval = intervalSeconds(flags.interval ?? String(SAMPLE_INTERVAL_S));
  if (interval === undefined)
    return usage(io, MACHINE_USAGE, "--interval must be seconds, at most 24h, e.g. 2");
  const home = istackHome(io.env ?? process.env);
  // Disk is measured where swap lives (/) and where iStack keeps its state.
  const read = deps.read ?? ((s: number) => readMachine(realReadDeps([home, "/"]), s));
  const now = deps.sample?.now ?? (() => new Date());
  const r = await takeSample({
    home,
    read,
    top: () => realTop(),
    leases: () => realLeaseCounts(home, now()),
    unleased: () => realUnleased(home),
    now,
    intervalSeconds: interval,
    ...deps.sample,
  });
  if (!r.ok) return fail(io, r.reason);
  for (const p of r.problems) io.err(p);
  for (const n of r.notes) io.err(`note: ${n}`);
  if (r.alert && !r.alert.delivered)
    io.err(`warning: the ${r.alert.kind} alert was not delivered: ${r.alert.reason}`);
  if (flags.json) io.out(JSON.stringify(r.line, null, 2));
  else if (!flags.quiet) {
    const l = r.line;
    const sent = r.alert
      ? `; ${r.alert.kind} alert ${r.alert.delivered ? "sent" : "not delivered"}`
      : "";
    io.out(
      `${l.time} ${l.level}: swap ${l.swap ? `${l.swap.usedGb} GB used` : "unknown"}, disk ${l.disk ? `${l.disk.freeGb} GB free` : "unknown"}, load ${l.load?.one ?? "unknown"}${sent}`,
    );
  }
  return r.problems.length === 0 ? 0 : 1;
}

/** `machine status`: the last hour from the samples file. Exit 0, or 2 on bad usage. */
function runStatusCli(args: string[], io: CliIo, deps: MachineDeps): number {
  const flags = parseFlags(args, { json: { type: "boolean" } });
  if (typeof flags === "string") return usage(io, MACHINE_USAGE, flags);
  const home = istackHome(io.env ?? process.env);
  const summary = summarizeHour(home, (deps.sample?.now ?? (() => new Date()))());
  if (flags.json) io.out(JSON.stringify(summary, null, 2));
  else for (const line of formatSummary(summary)) io.out(line);
  return 0;
}

/** `args` are the words after `heavy`. Exit: the command's own code, 75 when the wait ran out, 2 bad usage. */
export async function runHeavyCli(
  args: string[],
  io: CliIo,
  deps: MachineDeps = {},
): Promise<number> {
  const split = args.indexOf("--");
  if (split < 0 || split === args.length - 1)
    return usage(io, HEAVY_USAGE, "heavy needs -- <cmd...>");
  const flags = parseFlags(args.slice(0, split), {
    slots: { type: "string" },
    "wait-max": { type: "string" },
    poll: { type: "string" },
    interval: { type: "string" },
    "no-background": { type: "boolean" },
  });
  if (typeof flags === "string") return usage(io, HEAVY_USAGE, flags);
  const env = io.env ?? process.env;
  const home = istackHome(env);
  const config = loadMachineConfig(home, deps.totalMemBytes);
  if (!config.ok) return fail(io, config.reason);
  const slots = flags.slots === undefined ? config.config.slots : Number(flags.slots);
  if (!Number.isInteger(slots) || slots < 1 || slots > MAX_SLOTS)
    return usage(io, HEAVY_USAGE, `--slots must be a whole number from 1 to ${MAX_SLOTS}`);
  const waitMaxMs = parseDuration(String(flags["wait-max"] ?? "30m"));
  const pollMs = parseDuration(String(flags.poll ?? "5s"));
  const interval = intervalSeconds(flags.interval);
  if (waitMaxMs === undefined)
    return usage(io, HEAVY_USAGE, "--wait-max must look like 30m, 90s or 1h (at most 24h)");
  if (pollMs === undefined || pollMs <= 0)
    return usage(io, HEAVY_USAGE, "--poll must look like 5s or 500ms (at most 24h)");
  if (interval === undefined)
    return usage(io, HEAVY_USAGE, "--interval must be seconds, at most 24h, e.g. 5");
  const read = deps.read ?? realRead(io, home);
  const gate = async (): Promise<Gate> => {
    const r = await read(interval);
    if (!r.ok) return { status: "error", reason: r.reason };
    const verdict = decide(r.readings, config.config);
    return verdict.status === "ok"
      ? { status: "ok", warnings: verdict.warnings }
      : { status: "wait", reason: verdict.reasons.join("; "), warnings: verdict.warnings };
  };
  return runHeavy({
    cmd: args.slice(split + 1),
    slots,
    waitMaxMs,
    pollMs,
    background: flags["no-background"] !== true,
    home,
    locker: deps.locker ?? platformLocker(),
    gate,
    parentSlot: env[SLOT_ENV] || undefined,
    env,
    err: io.err,
  });
}

function fail(io: CliIo, reason: string): number {
  io.err(reason);
  return 2;
}

function usage(io: CliIo, text: string, reason?: string): number {
  if (reason) io.err(reason);
  io.err(text);
  return 2;
}
