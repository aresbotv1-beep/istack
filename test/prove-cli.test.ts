import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { planCapture } from "../src/capture/capture.js";
import { runProveCli } from "../src/capture/cli.js";
import { extractReceipts } from "../src/receipts/extract.js";
import { receiptsSchema } from "../src/receipts/schema.js";

async function run(args: string[], cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runProveCli(args, { cwd, out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out, err };
}

const fixture = pathToFileURL(
  new URL("./fixtures/capture/page.html", import.meta.url).pathname,
).href;

describe("prove capture (argument handling; the real captures are in test/browser)", () => {
  it("rejects a malformed viewport with usage", async () => {
    const { code, err } = await run(
      ["capture", "--url", fixture, "--out", "x.png", "--viewport", "wide"],
      tmpdir(),
    );
    expect(code).toBe(2);
    expect(err.join("\n")).toMatch(/viewport/);
  });

  it("requires --url and --out", async () => {
    expect((await run(["capture", "--out", "x.png"], tmpdir())).code).toBe(2);
    expect((await run(["capture", "--url", fixture], tmpdir())).code).toBe(2);
  });

  it("rejects malformed --cookie values without echoing the secret", async () => {
    const secret = "super-secret-token";
    const missingEq = await run(
      ["capture", "--url", "http://127.0.0.1:4100/app", "--out", "x.png", "--cookie", secret],
      tmpdir(),
    );
    expect(missingEq.code).toBe(2);
    expect(missingEq.err.join("\n")).toMatch(/cookie/i);
    expect(missingEq.err.join("\n")).not.toContain(secret);

    const emptyName = await run(
      ["capture", "--url", "http://127.0.0.1:4100/app", "--out", "x.png", "--cookie", `=${secret}`],
      tmpdir(),
    );
    expect(emptyName.code).toBe(2);
    expect(emptyName.err.join("\n")).not.toContain(secret);
  });

  it("never echoes the secret when the cookie is joined to the flag with = (review S1)", async () => {
    const secret = "CANARY-secret-token";
    const joined = await run(
      [
        "capture",
        "--url",
        "http://127.0.0.1:4100/app",
        "--out",
        "x.png",
        `--cookie=session=${secret}`,
      ],
      tmpdir(),
    );
    expect(joined.code).toBe(2);
    expect(joined.err.join("\n")).not.toContain(secret);
    expect(joined.err.join("\n")).toContain("--cookie");

    const spaced = await run(
      [
        "capture",
        "--url",
        "http://127.0.0.1:4100/app",
        "--out",
        "x.png",
        "--cookie",
        "session=",
        secret,
      ],
      tmpdir(),
    );
    expect(spaced.code).toBe(2);
    expect(spaced.err.join("\n")).not.toContain(secret);

    const dashed = await run(
      [
        "capture",
        "--url",
        "http://127.0.0.1:4100/app",
        "--out",
        "x.png",
        "--cookie",
        "session=",
        `--${secret}`,
      ],
      tmpdir(),
    );
    expect(dashed.code).toBe(2);
    expect(dashed.err.join("\n")).not.toContain(secret);
  });

  it("accepts a cookie whose name starts with two hyphens (review S6)", async () => {
    const { err } = await run(
      [
        "capture",
        "--url",
        "http://127.0.0.1:4100/app",
        "--out",
        "x.png",
        "--cookie",
        "--session=demo",
        "--storage-state",
        "missing.json",
      ],
      tmpdir(),
    );
    // Parsing gets past the cookie and stops at the missing storage-state file, not at usage.
    expect(err.join("\n")).toMatch(/storageState file not found/);
  });

  it("scopes a CLI cookie to the whole host, not the page's folder (review S3)", () => {
    const planned = planCapture({
      url: "http://127.0.0.1:4100/app/dashboard",
      out: "x.png",
      cookies: [{ name: "session", value: "t" }],
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan.cookies).toEqual([
      { name: "session", value: "t", url: "http://127.0.0.1:4100/" },
    ]);
  });

  it("hands Playwright the storage state it already read, not the path (review S11)", () => {
    const dir = mkdtempSync(join(tmpdir(), "istack-state-"));
    const file = join(dir, "state.json");
    writeFileSync(file, JSON.stringify({ cookies: [], origins: [] }));
    const planned = planCapture({
      url: "http://127.0.0.1:4100/app",
      out: "x.png",
      storageState: file,
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan.storageState).toEqual({ cookies: [], origins: [] });
  });

  it("never echoes the --storage-state argument, which may be pasted JSON (S1)", async () => {
    const json = '{"cookies":[{"name":"session","value":"CANARY"}],"origins":[]}';
    const { code, err } = await run(
      ["capture", "--url", "http://127.0.0.1:4100/app", "--out", "x.png", "--storage-state", json],
      tmpdir(),
    );
    expect(code).toBe(1);
    expect(err.join("\n")).not.toContain("CANARY");
  });

  it("keeps a cookie's explicit path instead of widening it to the host (S3)", () => {
    const planned = planCapture({
      url: "https://example.test/admin/page",
      out: "x.png",
      cookies: [{ name: "session", value: "demo", path: "/admin" }],
    });
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan.cookies).toEqual([
      { name: "session", value: "demo", domain: "example.test", path: "/admin", secure: true },
    ]);
  });

  it("rejects a missing --storage-state file before launching a browser", async () => {
    const { code, err } = await run(
      [
        "capture",
        "--url",
        "http://127.0.0.1:4100/app",
        "--out",
        "x.png",
        "--storage-state",
        "does-not-exist.json",
      ],
      tmpdir(),
    );
    expect(code).toBe(1);
    expect(err.join("\n")).toMatch(/storageState|storage-state/i);
  });
});

describe("prove receipts", () => {
  const claims = {
    head: "abc1234",
    door: { kind: "two-way", blastRadius: "one page" },
    claims: [
      {
        id: "c1",
        kind: "visual",
        statement: "new screen",
        surface: "http://localhost:3000/new",
        before: "absent",
        after: { sha256: "c".repeat(64), url: "https://example.com/after.png" },
      },
    ],
  };

  it("prints a fenced block that round-trips through extractReceipts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-prove-"));
    writeFileSync(join(dir, "claims.json"), JSON.stringify(claims));
    const { code, out } = await run(["receipts", "--from", "claims.json"], dir);
    expect(code).toBe(0);
    const back = extractReceipts(out.join("\n"));
    expect(back.ok).toBe(true);
  });

  it("names the bad field and exits 1 on invalid claims", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-prove-"));
    writeFileSync(join(dir, "claims.json"), JSON.stringify({ ...claims, head: "nope" }));
    const { code, err } = await run(["receipts", "--from", "claims.json"], dir);
    expect(code).toBe(1);
    expect(err.join("\n")).toMatch(/head: must be a git commit SHA/);
  });

  it("exits 1 on a missing or non-JSON file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-prove-"));
    writeFileSync(join(dir, "bad.json"), "{nope");
    expect((await run(["receipts", "--from", "missing.json"], dir)).code).toBe(1);
    expect((await run(["receipts", "--from", "bad.json"], dir)).code).toBe(1);
  });

  it("prints usage and exits 2 on an unknown command", async () => {
    expect((await run(["frobnicate"], tmpdir())).code).toBe(2);
    expect((await run([], tmpdir())).code).toBe(2);
  });
});

describe("prove run", () => {
  function repo(): { dir: string; sha: string } {
    const dir = mkdtempSync(join(tmpdir(), "ms-prove-run-"));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x");
    return { dir, sha: git("rev-parse", "HEAD") };
  }

  it("records a failing command's real exit code and exits with it", async () => {
    const { dir, sha } = repo();
    const { code, out } = await run(["run", "--", "sh", "-c", "exit 3"], dir);
    expect(code).toBe(3);
    expect(JSON.parse(out.join("\n"))).toEqual({
      command: "sh -c 'exit 3'",
      run: { sha, exitCode: 3 },
    });
  });

  it("refuses to record a command carrying --cookie, whose secret would land in the receipt (S2)", async () => {
    const { dir } = repo();
    for (const words of [
      ["sh", "-c", "true", "--cookie", "session=CANARY"],
      ["sh", "-c", "true", "--cookie=session=CANARY"],
      ["sh", "-c", "true --cookie session=CANARY"],
      ["sh", "-c", "true", "--storage-state", '{"cookies":[{"name":"s","value":"CANARY"}]}'],
      [
        "sh",
        "-c",
        "true",
        "--storage-state",
        '{"origins":[{"origin":"http://x","localStorage":[{"name":"s","value":"CANARY"}]}]}',
      ],
    ]) {
      const { code, out, err } = await run(["run", "--", ...words], dir);
      expect(code).toBe(2);
      expect(out).toEqual([]);
      expect(err.join("\n")).toMatch(/--storage-state/);
      expect(err.join("\n")).not.toContain("CANARY");
    }
  });

  it("still records a command whose flag only starts with --cookie, such as --cookie-jar (S14)", async () => {
    const { dir } = repo();
    const { code, out } = await run(
      ["run", "--", "sh", "-c", "true", "--cookie-jar", "/dev/null"],
      dir,
    );
    expect(code).toBe(0);
    expect(JSON.parse(out.join("\n")).run.exitCode).toBe(0);
  });

  it("still records unrelated JSON that only has an origins key (S15)", async () => {
    const { dir } = repo();
    const { code } = await run(
      ["run", "--", "sh", "-c", "true", '{"origins":["https://example.org"]}'],
      dir,
    );
    expect(code).toBe(0);
  });

  it("records 0 and the HEAD sha for a passing command", async () => {
    const { dir, sha } = repo();
    const { code, out } = await run(["run", "--", "true"], dir);
    expect(code).toBe(0);
    expect(JSON.parse(out.join("\n"))).toEqual({ command: "true", run: { sha, exitCode: 0 } });
  });

  it("exits 127 when the program does not exist", async () => {
    const { dir } = repo();
    const { code, out } = await run(["run", "--", "no-such-program-istack"], dir);
    expect(code).toBe(127);
    expect(JSON.parse(out.join("\n")).run.exitCode).toBe(127);
  });

  it("prints `run` exactly as the receipt's red / green entry, so it pastes in as is", async () => {
    const { dir } = repo();
    const claim = receiptsSchema.shape.claims.element.options[1].shape;
    const red = JSON.parse((await run(["run", "--", "sh", "-c", "exit 3"], dir)).out.join("\n"));
    const green = JSON.parse((await run(["run", "--", "true"], dir)).out.join("\n"));
    expect(claim.red.safeParse(red.run).success).toBe(true);
    expect(claim.green.safeParse(green.run).success).toBe(true);
    expect(claim.command.safeParse(red.command).success).toBe(true);
  });

  it("records the subdirectory, so replaying the command from the repo root runs the same check", async () => {
    const { dir } = repo();
    mkdirSync(join(dir, "my pkg"));
    writeFileSync(join(dir, "my pkg", "check.js"), "process.exit(0)");
    const { code, out } = await run(["run", "--", "node", "check.js"], join(dir, "my pkg"));
    expect(code).toBe(0);
    const { command } = JSON.parse(out.join("\n"));
    expect(command).toBe("cd 'my pkg/' && node check.js");
    expect(spawnSync("sh", ["-c", command], { cwd: dir }).status).toBe(0);
  });

  it("warns on stderr when the tree has uncommitted changes", async () => {
    const { dir } = repo();
    writeFileSync(join(dir, "dirty.txt"), "x");
    const { err } = await run(["run", "--", "true"], dir);
    expect(err.join("\n")).toMatch(/uncommitted/);
  });

  it("needs a command after --, and a git checkout", async () => {
    const { dir } = repo();
    expect((await run(["run"], dir)).code).toBe(2);
    expect((await run(["run", "--"], dir)).code).toBe(2);
    expect((await run(["run", "--", ""], dir)).code).toBe(2);
    expect((await run(["run", "--", "true"], mkdtempSync(join(tmpdir(), "ms-nogit-")))).code).toBe(
      2,
    );
  });
});
