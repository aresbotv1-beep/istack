import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runServeCli } from "../../src/serve/cli.js";

export const FIXTURE = fileURLToPath(new URL("./fixtures/server-with-child.mjs", import.meta.url));

/** A fresh ISTACK_HOME per test. Tests never touch the real ~/.istack. */
export function tempHome(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "istack-serve-home-")));
}

export function tempDir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "istack-serve-cwd-")));
}

/** Runs `istack serve ...` in-process with ISTACK_HOME pointed at `home`. */
export async function serve(
  home: string,
  cwd: string,
  args: string[],
  extraEnv: Record<string, string> = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const io = {
    cwd,
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    env: { ...process.env, ...extraEnv, ISTACK_HOME: home },
  };
  const code = await runServeCli(args, io);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A port nothing listens on right now. */
export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const address = s.address();
      const port = typeof address === "object" && address ? address.port : 0;
      s.close(() => resolve(port));
    });
  });
}

export function httpStatus(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/", timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

export function refuses(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(true));
  });
}

/** True while `pid` is a running (non-zombie) process. */
export function running(pid: number): boolean {
  const r = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  const stat = r.stdout.trim();
  return stat !== "" && !stat.startsWith("Z");
}

/** Non-zombie processes whose process group is `pgid`. */
export function groupMembers(pgid: number): number[] {
  const table = execFileSync("ps", ["-A", "-o", "pid=,pgid=,stat="], { encoding: "utf8" });
  return table
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((f) => f.length >= 3 && Number(f[1]) === pgid && !f[2]?.startsWith("Z"))
    .map((f) => Number(f[0]));
}

export async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return check();
}
