import { parseArgs } from "node:util";
import type { CliIo } from "../cli.js";
import { istackHome } from "../machine/home.js";
import type { ProcessOps } from "../serve/process.js";
import type { ListenerScan } from "./listeners.js";
import { type ReapReport, reap, type Skipped } from "./reap.js";

const USAGE = [
  "usage: istack reap [--json] [--dry-run] [--quiet]",
  "  Stops servers whose `istack serve` lease has expired (never a kept one) and lists",
  "  listening servers nobody leased, without touching them. --quiet prints only what changed",
  "  and listeners not seen on the last run (remembered in $ISTACK_HOME/machine/reap-state.json).",
  "  Each run appends one line to $ISTACK_HOME/machine/logs/reap.log (not with --dry-run).",
].join("\n");

export interface ReapDeps {
  now?: () => Date;
  graceMs?: number;
  scan?: () => ListenerScan;
  /** Test seam: process ops for the stops. */
  ops?: ProcessOps;
}

/** `args` are the words after `reap`. Exit 0 done, 1 when anything went wrong, 2 bad usage. */
export async function runReapCli(args: string[], io: CliIo, deps: ReapDeps = {}): Promise<number> {
  let values: { json?: boolean; "dry-run"?: boolean; quiet?: boolean };
  try {
    values = parseArgs({
      args,
      options: {
        json: { type: "boolean" },
        "dry-run": { type: "boolean" },
        quiet: { type: "boolean" },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (error) {
    io.err((error as Error).message);
    io.err(USAGE);
    return 2;
  }
  const report = await reap({
    home: istackHome(io.env ?? process.env),
    dryRun: values["dry-run"] ?? false,
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.graceMs === undefined ? {} : { graceMs: deps.graceMs }),
    ...(deps.scan ? { scan: deps.scan } : {}),
    ...(deps.ops ? { ops: deps.ops } : {}),
  });
  if (values.json) io.out(JSON.stringify(report, null, 2));
  else print(report, io, values.quiet ?? false);
  return failed(report) ? 1 : 0;
}

/** Exit 1 on any error, or when a server got TERM, was then not stopped, and may still run. */
function failed(r: ReapReport): boolean {
  return r.errors.length > 0 || r.skipped.some((k) => k.sent.length > 0 && k.stillRunning);
}

/** Exactly what was and was not sent to a lease that changed during the reap. */
export function formatSkipped(k: Skipped): string {
  const head = `skipped ${k.name} (port ${k.port}): `;
  if (k.sent.length === 0) return `${head}${k.detail}; nothing was signalled`;
  const sent = k.sent.map((s) => s.replace(/^SIG/, "")).join(", ");
  return `${head}sent ${sent}; KILL withheld: ${k.detail}${k.stillRunning ? "; the server may still be running" : ""}`;
}

function age(seconds: number | null): string {
  if (seconds === null) return "age unknown";
  const d = Math.floor(seconds / 86_400);
  const h = Math.floor((seconds % 86_400) / 3_600);
  const m = Math.floor((seconds % 3_600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function print(r: ReapReport, io: CliIo, quiet: boolean): void {
  const would = r.dryRun ? "would " : "";
  const c = r.counts;
  if (!quiet) {
    io.out(
      `reap${r.dryRun ? " (dry run)" : ""}: stopped ${c.stopped}, dropped ${c.dropped}, kept ${c.kept}, skipped ${c.skipped}, orphaned ${c.orphaned.total} (${c.orphaned.new} new), unleased ${c.unleased} (${c.unleasedNew} new), errors ${c.errors}`,
    );
  }
  for (const s of r.stopped) {
    io.out(`${would}stop ${s.name} (port ${s.port}, owner ${s.owner}, expired ${s.expiresAt})`);
  }
  for (const d of r.dropped) {
    io.out(
      `${would}drop ${d.name} (port ${d.port}): ${d.reason === "recycled" ? "its pid now names another process" : "its server had already exited"}`,
    );
  }
  for (const k of r.skipped) io.out(formatSkipped(k));
  for (const o of r.orphaned) {
    if (quiet && !o.new) continue;
    io.out(`orphaned${o.new ? " (new)" : ""}: ${o.reason}`);
  }
  for (const u of r.unleased) {
    if (quiet && !u.new) continue;
    io.out(
      `unleased${u.new ? " (new)" : ""}: pid ${u.pid} port ${u.port} ${u.command || "?"} ${age(u.ageSeconds)} ${u.cwd} (not touched)`,
    );
  }
  for (const e of r.errors) io.err(`error: ${e.reason}`);
  if (quiet) return;
  for (const k of r.kept) {
    io.out(
      `keep ${k.name} (port ${k.port}, ${k.why === "keep" ? "kept" : `expires ${k.expiresAt}`})`,
    );
  }
  if (r.visibility.scope === "user") {
    io.out("note: without root, only this user's listening processes are visible");
  }
  if (r.visibility.hidden > 0) {
    io.out(
      `note: ${r.visibility.hidden} listening socket(s) belong to processes that could not be seen`,
    );
  }
}
