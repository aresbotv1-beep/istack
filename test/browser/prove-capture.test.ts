import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { runProveCli } from "../../src/capture/cli.js";

async function run(args: string[], cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runProveCli(args, { cwd, out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out, err };
}

const fixture = pathToFileURL(
  new URL("../fixtures/capture/page.html", import.meta.url).pathname,
).href;

describe("prove capture (real Chromium)", { timeout: 60_000 }, () => {
  it("captures a page, writes the PNG relative to cwd and prints its sha256", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-prove-"));
    const args = ["capture", "--url", fixture, "--out", "shot.png", "--viewport", "640x400"];
    const first = await run(args, dir);
    const second = await run([...args.slice(0, 4), "again.png", "--viewport", "640x400"], dir);
    expect(first.code).toBe(0);
    expect(first.out[0]).toMatch(new RegExp(`^[0-9a-f]{64}  ${join(dir, "shot.png")}$`));
    expect(second.out[0]?.slice(0, 64)).toBe(first.out[0]?.slice(0, 64));
  });

  it("accepts repeated --mask selectors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-prove-"));
    const { code } = await run(
      ["capture", "--url", fixture, "--out", "m.png", "--mask", "#clock", "--mask", ".bar"],
      dir,
    );
    expect(code).toBe(0);
  });

  it("captures an auth-gated route with --storage-state", async () => {
    const server: Server = createServer((req, res) => {
      const cookies = req.headers.cookie ?? "";
      if (req.url === "/login") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<h1>Sign in</h1>");
        return;
      }
      // /open shows the signed-in page to anyone: the reference picture.
      if (req.url !== "/open" && !cookies.includes("auth=ok=1")) {
        res.writeHead(302, { location: "/login" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<h1>Authenticated App</h1>");
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}/dashboard`;
    try {
      const dir = mkdtempSync(join(tmpdir(), "ms-prove-auth-"));
      const unauth = await run(["capture", "--url", url, "--out", "unauth.png"], dir);
      const reference = await run(
        ["capture", "--url", `http://127.0.0.1:${port}/open`, "--out", "reference.png"],
        dir,
      );
      writeFileSync(
        join(dir, "state.json"),
        JSON.stringify({
          cookies: [
            {
              name: "auth",
              value: "ok=1",
              domain: "127.0.0.1",
              path: "/",
              expires: -1,
              httpOnly: false,
              secure: false,
              sameSite: "Lax",
            },
          ],
          origins: [],
        }),
      );
      const withStorage = await run(
        ["capture", "--url", url, "--out", "storage.png", "--storage-state", "state.json"],
        dir,
      );
      expect(unauth.code).toBe(0);
      expect(reference.code).toBe(0);
      expect(withStorage.code).toBe(0);
      const unauthHash = unauth.out[0]?.slice(0, 64);
      const referenceHash = reference.out[0]?.slice(0, 64);
      const storageHash = withStorage.out[0]?.slice(0, 64);
      expect(referenceHash).not.toBe(unauthHash);
      expect(storageHash).toBe(referenceHash);
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  });
});
