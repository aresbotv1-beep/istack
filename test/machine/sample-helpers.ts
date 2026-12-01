import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import type { Readings } from "../../src/machine/readings.js";
import type { SampleDeps, TopProc } from "../../src/machine/sample.js";

const GB = 2 ** 30;

/** Readings with the given figures in GB; everything else healthy. */
export function readingsOf(f: {
  swapUsedGb?: number;
  swapFreeGb?: number;
  diskFreeGb?: number;
  load?: number;
  at?: Date;
}): Readings {
  const used = (f.swapUsedGb ?? 1) * GB;
  const free = (f.swapFreeGb ?? 1) * GB;
  return {
    platform: "darwin",
    sampledAt: (f.at ?? new Date("2026-11-30T12:00:00Z")).toISOString(),
    swap: { totalBytes: used + free, usedBytes: used, freeBytes: free },
    swapOut: { pagesPerSec: 64, bytesPerSec: 64 * 16384, overSeconds: 2 },
    load: { one: f.load ?? 2.5, five: 2, fifteen: 1.5 },
    disks: [
      {
        path: "/home/sam/clients/acme-renovation",
        freeBytes: (f.diskFreeGb ?? 200) * GB,
        totalBytes: 460 * GB,
      },
      { path: "/", freeBytes: ((f.diskFreeGb ?? 200) + 5) * GB, totalBytes: 460 * GB },
    ],
    memoryPressure: { source: "kern.memorystatus_vm_pressure_level", value: 1 },
    unknown: [],
  };
}

/** Process names that must never reach an alert: a path, a project name, a command. */
export const SECRET_TOP: TopProc[] = [
  { pid: 4101, name: "/home/sam/clients/acme-renovation/node_modules/.bin/next", mb: 2016 },
  { pid: 4102, name: "next-server (v15)", mb: 1500 },
  { pid: 4103, name: "Demo App", mb: 900 },
  { pid: 4104, name: "whisper --model large acme.wav", mb: 800 },
  { pid: 4105, name: "postgres", mb: 700 },
];

/** A clock the test moves by hand. */
export function clock(start = "2026-11-30T12:00:00Z") {
  let t = Date.parse(start);
  return {
    now: () => new Date(t),
    advance: (ms: number) => {
      t += ms;
    },
  };
}

/**
 * Deps for takeSample whose readings come from `figures()` each call. The swap-out interval is 0
 * in tests: readings are injected, nothing sleeps.
 */
export function sampleDeps(
  home: string,
  c: ReturnType<typeof clock>,
  figures: () => Parameters<typeof readingsOf>[0],
  extra: Partial<SampleDeps> = {},
): SampleDeps {
  return {
    home,
    now: c.now,
    read: async () => ({ ok: true, readings: readingsOf({ ...figures(), at: c.now() }) }),
    top: () => SECRET_TOP,
    leases: () => ({ total: 3, live: 1, expired: 1, orphaned: 1, gone: 0 }),
    unleased: () => ({ count: 4, asOf: c.now().toISOString() }),
    intervalSeconds: 0,
    alertTimeoutMs: 400,
    ...extra,
  };
}

export interface Received {
  body: string;
  headers: IncomingHttpHeaders;
  method: string;
}

/**
 * A local HTTP listener standing in for ntfy. `mode` decides how it answers and `delayMs` how long
 * it waits first; both can be changed between samples (`l.set({ mode: "500" })`).
 */
export async function listener(mode: "ok" | "hang" | "500" = "ok") {
  const received: Received[] = [];
  const how = { mode, delayMs: 0 };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => {
      body += d;
    });
    req.on("end", () => {
      received.push({ body, headers: req.headers, method: req.method ?? "" });
      const { mode: m, delayMs } = how;
      if (m === "hang") return; // never answers
      setTimeout(() => {
        res.statusCode = m === "500" ? 500 : 200;
        res.end(m === "500" ? "boom" : '{"id":"x"}');
      }, delayMs);
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/istack-test-topic`,
    received,
    set: (change: Partial<typeof how>) => Object.assign(how, change),
    close: () =>
      new Promise<void>((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
}

export const alertYaml = (url: string, more = "") =>
  `alert:\n  url: ${url}\n  label: mini\n${more}`;
