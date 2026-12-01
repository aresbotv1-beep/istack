import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { CliIo } from "../cli.js";
import { ProcessReadError } from "./process.js";
import { istackHome, RegistryError } from "./registry.js";
import {
  checkTtl,
  DEFAULT_WAIT_MS,
  extendServer,
  leasedPort,
  listServers,
  parseDuration,
  type ServerStatus,
  startServer,
  stopServer,
} from "./service.js";

const USAGE = [
  "usage: istack serve [--name n] [--ttl 24h | --keep] (--port N | --lease <env port name>)",
  "                    [--owner label] [--wait 60s] [--json] -- <command> [args...]",
  "       istack serve list [--json]",
  "       istack serve stop <name> [--json]",
  "       istack serve extend <name> (--ttl <duration> | --keep) [--json]",
  "Registry and logs live in $ISTACK_HOME/machine (default ~/.istack/machine).",
].join("\n");

/**
 * `args` are the words after `serve`. Exit 0 ok, 1 refused or failed, 2 bad usage.
 */
export async function runServeCli(args: string[], io: CliIo): Promise<number> {
  const env = io.env ?? process.env;
  const home = istackHome(env);
  const [first, ...rest] = args;
  try {
    if (first === "list") return await list(rest, home, io);
    if (first === "stop") return await stop(rest, home, io);
    if (first === "extend") return extend(rest, home, io);
    return await start(args, home, env, io);
  } catch (error) {
    if ((error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) {
      return usage(io, (error as Error).message);
    }
    if (error instanceof RegistryError || error instanceof ProcessReadError) {
      return fail(io, error.message);
    }
    // Never a stack trace for the person at the terminal; the message is enough to act on.
    return fail(io, `istack serve failed: ${(error as Error).message}`);
  }
}

async function start(
  args: string[],
  home: string,
  env: Record<string, string | undefined>,
  io: CliIo,
): Promise<number> {
  const dash = args.indexOf("--");
  if (dash === -1) return usage(io, "give the server command after --");
  const command = args.slice(dash + 1);
  if (command.length === 0) return usage(io, "give the server command after --");
  const { values, positionals } = parseArgs({
    args: args.slice(0, dash),
    options: {
      name: { type: "string" },
      ttl: { type: "string" },
      keep: { type: "boolean" },
      port: { type: "string" },
      lease: { type: "string" },
      owner: { type: "string" },
      wait: { type: "string" },
      json: { type: "boolean" },
    },
    strict: true,
    allowPositionals: true,
  });
  if (positionals.length > 0) return usage(io, `unexpected argument ${positionals[0]}`);
  if (values.keep && values.ttl) return usage(io, "--keep and --ttl are exclusive");
  if ((values.port === undefined) === (values.lease === undefined)) {
    return usage(io, "give exactly one of --port N or --lease <env port name>");
  }
  const ttlMs = values.ttl === undefined ? undefined : parseDuration(values.ttl);
  if (ttlMs === null) return usage(io, `--ttl ${values.ttl} is not a duration like 30m, 24h, 2d`);
  const ttlProblem = checkTtl(ttlMs);
  if (ttlProblem) return usage(io, `--ttl ${values.ttl}: ${ttlProblem}`);
  const waitMs = values.wait === undefined ? DEFAULT_WAIT_MS : parseDuration(values.wait);
  if (waitMs === null) return usage(io, `--wait ${values.wait} is not a duration like 30s, 2m`);

  let port: number;
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return usage(io, `--port ${values.port} is not a port number`);
    }
  } else {
    const leased = leasedPort({ cwd: io.cwd, name: values.lease as string });
    if (!leased.ok) return fail(io, leased.reason);
    port = leased.port;
  }

  const result = await startServer({
    home,
    cwd: resolve(io.cwd),
    command,
    port,
    owner: values.owner ?? env.ISTACK_OWNER ?? env.USER ?? "unknown",
    ...(values.name === undefined ? {} : { name: values.name }),
    ...(ttlMs === undefined ? {} : { ttlMs }),
    keep: values.keep ?? false,
    waitMs,
    env,
  });
  if (!result.ok) {
    io.err(result.reason);
    return 1;
  }
  const { lease } = result;
  if (values.json) io.out(JSON.stringify(lease, null, 2));
  else {
    io.out(
      `serving ${lease.name} on port ${lease.port} (pid ${lease.pid}), ${expiry(lease.expiresAt)}`,
    );
    io.out(`log: ${lease.log}`);
    io.out(`stop with: istack serve stop ${lease.name}`);
  }
  return 0;
}

async function list(args: string[], home: string, io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { json: { type: "boolean" } },
    strict: true,
    allowPositionals: true,
  });
  if (positionals.length > 0) return usage(io, `unexpected argument ${positionals[0]}`);
  const { servers } = await listServers({ home });
  if (values.json) {
    io.out(JSON.stringify({ servers }, null, 2));
    return 0;
  }
  if (servers.length === 0) {
    io.out("no servers leased");
    return 0;
  }
  for (const s of servers) io.out(describe(s));
  return 0;
}

function describe(s: ServerStatus): string {
  const flag = s.expired ? " EXPIRED" : s.expiringSoon ? " EXPIRES WITHIN 1H" : "";
  return `${s.name}  ${s.state}  port ${s.port}  pid ${s.pid}  owner ${s.owner}  ${expiry(s.expiresAt)}${flag}  ${s.cwd}`;
}

function expiry(expiresAt: string | null): string {
  return expiresAt === null ? "kept (no expiry)" : `expires ${expiresAt}`;
}

async function stop(args: string[], home: string, io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { json: { type: "boolean" } },
    strict: true,
    allowPositionals: true,
  });
  if (positionals.length !== 1) return usage(io, "stop needs one server name");
  const result = await stopServer({ home, name: positionals[0] as string });
  if (!result.ok) {
    if (values.json && result.kind === "orphaned") io.out(JSON.stringify(result, null, 2));
    return fail(io, result.reason);
  }
  if (values.json) io.out(JSON.stringify(result, null, 2));
  else if (result.outcome === "gone") {
    io.out(
      result.recycled
        ? `${result.name} was already gone; its pid now belongs to another process, which was not signalled. Lease removed.`
        : `${result.name} was already gone; lease removed.`,
    );
  } else {
    const how = result.outcome === "killed" ? "TERM, then KILL" : "TERM";
    io.out(`stopped ${result.name} (${how}; ${result.signalled.length} process(es))`);
  }
  return 0;
}

function extend(args: string[], home: string, io: CliIo): number {
  const { values, positionals } = parseArgs({
    args,
    options: { ttl: { type: "string" }, keep: { type: "boolean" }, json: { type: "boolean" } },
    strict: true,
    allowPositionals: true,
  });
  if (positionals.length !== 1) return usage(io, "extend needs one server name");
  if ((values.ttl === undefined) === !values.keep) {
    return usage(io, "extend needs exactly one of --ttl <duration> or --keep");
  }
  const ttlMs = values.ttl === undefined ? undefined : parseDuration(values.ttl);
  if (ttlMs === null) return usage(io, `--ttl ${values.ttl} is not a duration like 30m, 24h, 2d`);
  const ttlProblem = checkTtl(ttlMs);
  if (ttlProblem) return usage(io, `--ttl ${values.ttl}: ${ttlProblem}`);
  const result = extendServer({
    home,
    name: positionals[0] as string,
    ...(ttlMs === undefined ? {} : { ttlMs }),
    keep: values.keep ?? false,
  });
  if (!result.ok) return fail(io, result.reason);
  if (values.json) io.out(JSON.stringify(result.lease, null, 2));
  else io.out(`${result.lease.name}: ${expiry(result.lease.expiresAt)}`);
  return 0;
}

function fail(io: CliIo, reason: string): number {
  io.err(reason);
  return 1;
}

function usage(io: CliIo, reason?: string): number {
  if (reason) io.err(reason);
  io.err(USAGE);
  return 2;
}
