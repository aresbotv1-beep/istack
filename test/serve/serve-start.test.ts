import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { envUp } from "../../src/env/actions.js";
import { realExec } from "../../src/env/git.js";
import { istackHome, machinePaths, readRegistry } from "../../src/serve/registry.js";
import { extendServer, leasedPort, listServers, parseDuration } from "../../src/serve/service.js";
import { scratchRepo } from "../env-helpers.js";
import { FIXTURE, freePort, running, serve, tempDir, tempHome } from "./helpers.js";

const homes: { home: string; cwd: string }[] = [];
const closers: Server[] = [];

afterEach(async () => {
  for (const { home, cwd } of homes.splice(0)) {
    const listed = await serve(home, cwd, ["list", "--json"]);
    const servers = listed.code === 0 ? JSON.parse(listed.out).servers : [];
    for (const s of servers) await serve(home, cwd, ["stop", s.name]);
  }
  for (const s of closers.splice(0)) s.close();
});

function setup() {
  const home = tempHome();
  const cwd = tempDir();
  homes.push({ home, cwd });
  return { home, cwd };
}

const fixture = (port: number, name: string) => [
  "--name",
  name,
  "--port",
  String(port),
  "--",
  process.execPath,
  FIXTURE,
];

describe("istack serve start", () => {
  // MG-I07: the server's output can hold tokens or client paths, so a failed start names the log
  // file and never echoes its content.
  it("records nothing and exits 1 naming the log when the command dies before answering", async () => {
    const { home, cwd } = setup();
    const port = await freePort();
    const r = await serve(home, cwd, [
      "--name",
      "crash",
      "--port",
      String(port),
      "--",
      process.execPath,
      "-e",
      "console.error('boom on start token=s3cret'); process.exit(3)",
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/exited \(code 3\) before port \d+ answered/);
    expect(r.err).toContain(join(machinePaths(home).logs, "crash.log"));
    expect(`${r.out}\n${r.err}`).not.toContain("s3cret");
    const json = await serve(home, cwd, [
      "--json",
      "--name",
      "crash2",
      "--port",
      String(port),
      "--",
      process.execPath,
      "-e",
      "console.error('boom on start token=s3cret'); process.exit(3)",
    ]);
    expect(json.code).toBe(1);
    expect(`${json.out}\n${json.err}`).not.toContain("s3cret");
    expect(readRegistry(machinePaths(home).registry).servers).toEqual([]);
  }, 20_000);

  it("stops what it started when the port never answers within --wait", async () => {
    const { home, cwd } = setup();
    const port = await freePort();
    const r = await serve(home, cwd, [
      "--name",
      "silent",
      "--port",
      String(port),
      "--wait",
      "1s",
      "--",
      process.execPath,
      "-e",
      "console.log('pid=' + process.pid); setInterval(() => {}, 1000)",
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`port ${port} did not answer within 1s`);
    // MG-I07: the output stays in the log (named in the error), never echoed.
    const log = join(machinePaths(home).logs, "silent.log");
    expect(r.err).toContain(log);
    const pid = Number(/pid=(\d+)/.exec(readFileSync(log, "utf8"))?.[1]);
    expect(pid).toBeGreaterThan(0);
    expect(running(pid)).toBe(false);
    expect(readRegistry(machinePaths(home).registry).servers).toEqual([]);
  }, 20_000);

  it("refuses a port that already answers, without starting anything", async () => {
    const { home, cwd } = setup();
    const port = await freePort();
    const holder = createServer((_q, s) => s.end("x"));
    closers.push(holder);
    await new Promise<void>((resolve) => holder.listen(port, "127.0.0.1", resolve));
    const r = await serve(home, cwd, fixture(port, "taken"));
    expect(r.code).toBe(1);
    expect(r.err).toContain(`port ${port} already answers`);
    expect(readRegistry(machinePaths(home).registry).servers).toEqual([]);
  }, 20_000);

  it("refuses a name that is still running", async () => {
    const { home, cwd } = setup();
    const first = await serve(home, cwd, fixture(await freePort(), "dup"));
    expect(first.code).toBe(0);
    const second = await serve(home, cwd, fixture(await freePort(), "dup"));
    expect(second.code).toBe(1);
    expect(second.err).toContain("a server named dup is already running");
  }, 20_000);

  it("flags expiry within the hour, and extend moves or removes the expiry", async () => {
    const { home, cwd } = setup();
    const r = await serve(home, cwd, ["--ttl", "30m", ...fixture(await freePort(), "short")]);
    expect(r.code).toBe(0);
    const soon = JSON.parse((await serve(home, cwd, ["list", "--json"])).out).servers[0];
    expect(soon).toMatchObject({ expiringSoon: true, expired: false, keep: false });
    expect((await serve(home, cwd, ["list"])).out).toContain("EXPIRES WITHIN 1H");

    const later = await serve(home, cwd, ["extend", "short", "--ttl", "3h", "--json"]);
    expect(later.code).toBe(0);
    const moved = JSON.parse(later.out);
    expect(Date.parse(moved.expiresAt) - Date.now()).toBeGreaterThan(2.9 * 3600_000);
    expect(JSON.parse((await serve(home, cwd, ["list", "--json"])).out).servers[0]).toMatchObject({
      expiringSoon: false,
    });

    const kept = await serve(home, cwd, ["extend", "short", "--keep", "--json"]);
    expect(JSON.parse(kept.out)).toMatchObject({ keep: true, expiresAt: null });

    // An injected clock past a ttl lease's expiry marks it expired; a kept lease never expires.
    extendServer({ home, name: "short", ttlMs: 60_000 });
    const future = () => new Date(Date.now() + 2 * 60_000);
    expect((await listServers({ home, now: future })).servers[0]).toMatchObject({ expired: true });
  }, 20_000);

  it("takes the port from the worktree's env lease with --lease", async () => {
    const { a } = scratchRepo({
      "istack.yaml": [
        "version: 1",
        "owner: Sam",
        "profile: solo",
        "checks:",
        "  - name: test",
        "    run: npm test",
        "env:",
        "  ports:",
        "    from: 47100",
        "    to: 47199",
        "    names: [web, api]",
        "",
      ].join("\n"),
    });
    const home = tempHome();
    homes.push({ home, cwd: a });
    // serve --lease never takes a lease itself; env up does.
    const none = leasedPort({ cwd: a, name: "api" });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.reason).toContain("istack env up");
    expect(envUp({ cwd: a, exec: realExec, install: false, db: false }).ok).toBe(true);
    const r = await serve(home, a, [
      "--name",
      "leased",
      "--lease",
      "api",
      "--json",
      "--",
      process.execPath,
      FIXTURE,
    ]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const lease = JSON.parse(r.out);
    const ports = JSON.parse(
      readFileSync(join(a, "..", "app", ".git", "istack", "ports.json"), "utf8"),
    );
    expect(lease.port).toBe(ports.leases[0].ports.api);
    expect(lease.cwd).toBe(a);
  }, 20_000);

  it("refuses a leased port an ownership gate has since reserved, without touching the lease", () => {
    const config = [
      "version: 1",
      "owner: Sam",
      "profile: solo",
      "checks:",
      "  - name: test",
      "    run: npm test",
      "env:",
      "  ports:",
      "    from: 47200",
      "    to: 47299",
      "    names: [web, api]",
      "",
    ].join("\n");
    const { a } = scratchRepo({ "istack.yaml": config });
    expect(envUp({ cwd: a, exec: realExec, install: false, db: false }).ok).toBe(true);
    const first = leasedPort({ cwd: a, name: "web" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    // The port is gated after it was leased; the next --lease must not use it.
    writeFileSync(
      join(a, "istack.yaml"),
      `${config}ownershipGates:\n  - resource: port ${first.port}\n    owner: Sam\n    rule: the shared dev server\n`,
    );
    const again = leasedPort({ cwd: a, name: "web" });
    // Refused, and the worktree's lease is left as it was, so env files written by `env up`
    // never drift from the lease when a start fails (PR #15 review S2).
    expect(again.ok).toBe(false);
    if (again.ok) return;
    expect(again.reason).toContain(`port ${first.port}`);
    expect(again.reason).toContain("istack env up");
    const still = leasedPort({ cwd: a, name: "web" });
    expect(still.ok).toBe(false);
    // The registry still holds the original lease: nothing was replaced.
    const ports = JSON.parse(
      readFileSync(join(a, "..", "app", ".git", "istack", "ports.json"), "utf8"),
    );
    expect(ports.leases[0].ports.web).toBe(first.port);
  });

  it("refuses a lease when any of its ports is now gated, not only the one asked for", () => {
    const config = [
      "version: 1",
      "owner: Sam",
      "profile: solo",
      "checks:",
      "  - name: test",
      "    run: npm test",
      "env:",
      "  ports:",
      "    from: 47700",
      "    to: 47799",
      "    names: [web, api]",
      "",
    ].join("\n");
    const { a } = scratchRepo({ "istack.yaml": config });
    expect(envUp({ cwd: a, exec: realExec, install: false, db: false }).ok).toBe(true);
    const api = leasedPort({ cwd: a, name: "api" });
    expect(api.ok).toBe(true);
    if (!api.ok) return;
    writeFileSync(
      join(a, "istack.yaml"),
      `${config}ownershipGates:\n  - resource: port ${api.port}\n    owner: Sam\n    rule: shared\n`,
    );
    const web = leasedPort({ cwd: a, name: "web" });
    expect(web.ok).toBe(false);
    if (!web.ok) expect(web.reason).toContain(`port ${api.port}`);
  });

  it("never treats an inherited property name as a leased port", () => {
    const config = [
      "version: 1",
      "owner: Sam",
      "profile: solo",
      "checks:",
      "  - name: test",
      "    run: npm test",
      "env:",
      "  ports:",
      "    from: 47800",
      "    to: 47899",
      "    names: [web, constructor]",
      "",
    ].join("\n");
    const { a } = scratchRepo({ "istack.yaml": config.replace("[web, constructor]", "[web]") });
    expect(envUp({ cwd: a, exec: realExec, install: false, db: false }).ok).toBe(true);
    writeFileSync(join(a, "istack.yaml"), config);
    const r = leasedPort({ cwd: a, name: "constructor" });
    expect(r.ok).toBe(false);
  });

  it("refuses a lease outside a changed port range, without touching it", () => {
    const config = (from: number, to: number) =>
      [
        "version: 1",
        "owner: Sam",
        "profile: solo",
        "checks:",
        "  - name: test",
        "    run: npm test",
        "env:",
        "  ports:",
        `    from: ${from}`,
        `    to: ${to}`,
        "    names: [web]",
        "",
      ].join("\n");
    const { a } = scratchRepo({ "istack.yaml": config(47500, 47599) });
    expect(envUp({ cwd: a, exec: realExec, install: false, db: false }).ok).toBe(true);
    const first = leasedPort({ cwd: a, name: "web" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    writeFileSync(join(a, "istack.yaml"), config(47600, 47699));
    const moved = leasedPort({ cwd: a, name: "web" });
    expect(moved.ok).toBe(false);
    if (!moved.ok) expect(moved.reason).toContain("outside env.ports 47600-47699");
    const ports = JSON.parse(
      readFileSync(join(a, "..", "app", ".git", "istack", "ports.json"), "utf8"),
    );
    expect(ports.leases[0].ports.web).toBe(first.port);
  });

  it("rejects bad usage with exit 2", async () => {
    const { home, cwd } = setup();
    expect((await serve(home, cwd, ["--port", "4000"])).code).toBe(2);
    expect((await serve(home, cwd, ["--port", "4000", "--lease", "web", "--", "x"])).code).toBe(2);
    expect((await serve(home, cwd, ["--ttl", "soon", "--port", "4000", "--", "x"])).code).toBe(2);
    expect((await serve(home, cwd, ["--bogus", "--port", "4000", "--", "x"])).code).toBe(2);
    expect((await serve(home, cwd, ["stop"])).code).toBe(2);
    expect((await serve(home, cwd, ["extend", "x"])).code).toBe(2);
    expect((await serve(home, cwd, ["stop", "nobody"])).code).toBe(1);
  });
});

describe("serve helpers", () => {
  it("parses durations", () => {
    expect(parseDuration("90s")).toBe(90_000);
    expect(parseDuration("30m")).toBe(1_800_000);
    expect(parseDuration("24h")).toBe(86_400_000);
    expect(parseDuration("2d")).toBe(172_800_000);
    expect(parseDuration("1h30m")).toBe(5_400_000);
    for (const bad of ["", "24", "h", "0h", "-1h", "1.5h", "1w"])
      expect(parseDuration(bad)).toBe(null);
  });

  it("puts the machine home at ISTACK_HOME, else ~/.istack", () => {
    expect(istackHome({ ISTACK_HOME: "/tmp/x" })).toBe("/tmp/x");
    expect(istackHome({})).toBe(join(homedir(), ".istack"));
    expect(machinePaths("/h")).toEqual({
      dir: "/h/machine",
      registry: "/h/machine/servers.json",
      logs: "/h/machine/logs",
    });
  });
});
