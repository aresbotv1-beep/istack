import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { capture } from "../../src/capture/capture.js";

const fixture = (name: string) =>
  pathToFileURL(new URL(`../fixtures/capture/${name}`, import.meta.url).pathname).href;
const outDir = () => mkdtempSync(join(tmpdir(), "ms-capture-"));

describe("capture (headless, deterministic)", { timeout: 60_000 }, () => {
  it("an unchanged page with a running animation and a live clock hashes the same twice", async () => {
    const dir = outDir();
    const first = await capture({ url: fixture("page.html"), out: join(dir, "a.png") });
    const second = await capture({ url: fixture("page.html"), out: join(dir, "b.png") });
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(second.sha256).toBe(first.sha256);
  });

  it("a deliberately changed page hashes differently", async () => {
    const dir = outDir();
    const before = await capture({ url: fixture("page.html"), out: join(dir, "before.png") });
    const after = await capture({ url: fixture("page-changed.html"), out: join(dir, "after.png") });
    expect(before.ok && after.ok).toBe(true);
    if (!before.ok || !after.ok) return;
    expect(after.sha256).not.toBe(before.sha256);
  });

  it("writes the PNG it hashed", async () => {
    const out = join(outDir(), "nested", "shot.png");
    const result = await capture({ html: "<h1>hello</h1>", out });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const bytes = readFileSync(out);
    expect(bytes.subarray(1, 4).toString()).toBe("PNG");
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(result.sha256);
    expect(result.path).toBe(out);
  });

  it("freezes the clock to the requested time", async () => {
    const html = `<p id="t"></p><script>document.getElementById("t").textContent = new Date().toISOString()</script>`;
    const dir = outDir();
    const a = await capture({ html, out: join(dir, "a.png"), clock: "2030-05-05T05:05:05Z" });
    const b = await capture({ html, out: join(dir, "b.png"), clock: "2030-05-05T05:05:05Z" });
    const c = await capture({ html, out: join(dir, "c.png"), clock: "2031-05-05T05:05:05Z" });
    expect(a.ok && b.ok && c.ok).toBe(true);
    if (!a.ok || !b.ok || !c.ok) return;
    expect(b.sha256).toBe(a.sha256);
    expect(c.sha256).not.toBe(a.sha256);
  });

  it("masks a region that changes on every load", async () => {
    const html = `<h1>stable</h1><p id="rand"></p><script>document.getElementById("rand").textContent = Math.random()</script>`;
    const dir = outDir();
    const a = await capture({ html, out: join(dir, "a.png"), masks: ["#rand"] });
    const b = await capture({ html, out: join(dir, "b.png"), masks: ["#rand"] });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(b.sha256).toBe(a.sha256);
  });

  it("uses the viewport it was given", async () => {
    const result = await capture({
      html: "<p>x</p>",
      out: join(outDir(), "v.png"),
      viewport: { width: 320, height: 200 },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const png = readFileSync(result.path);
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([320, 200]);
  });

  it("refuses bad input with a reason instead of throwing", async () => {
    const out = join(outDir(), "x.png");
    expect(await capture({ out } as never)).toMatchObject({ ok: false });
    expect(await capture({ url: "x", html: "y", out } as never)).toMatchObject({ ok: false });
    expect(await capture({ html: "x", out, viewport: { width: 0, height: 10 } })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/viewport/),
    });
    expect(await capture({ html: "x", out: "shot.jpg" })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/\.png/),
    });
    expect(await capture({ html: "x", out, clock: "not a date" })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/clock/),
    });
  });

  it("reports an unreachable page as a failure", async () => {
    const result = await capture({
      url: pathToFileURL(join(outDir(), "missing.html")).href,
      out: join(outDir(), "m.png"),
    });
    expect(result).toMatchObject({ ok: false });
  });

  it("captures auth-gated routes when given cookies or storageState", async () => {
    const server: Server = createServer((req, res) => {
      const cookies = req.headers.cookie ?? "";
      if (req.url === "/login") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<h1>Please log in</h1>");
        return;
      }
      if (req.url === "/dashboard") {
        if (!cookies.includes("session=valid-token")) {
          res.writeHead(302, { location: "/login" });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        res.end(
          `<h1>Protected Dashboard</h1><p id="ls"></p><script>document.getElementById("ls").textContent = localStorage.getItem("role") ?? "none"</script>`,
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const dir = outDir();
      const loginShot = await capture({ url: `${baseUrl}/login`, out: join(dir, "login.png") });
      const unauthShot = await capture({
        url: `${baseUrl}/dashboard`,
        out: join(dir, "unauth.png"),
      });
      const cookieShot = await capture({
        url: `${baseUrl}/dashboard`,
        out: join(dir, "cookie.png"),
        cookies: [{ name: "session", value: "valid-token" }],
      });
      const statePath = join(dir, "state.json");
      writeFileSync(
        statePath,
        JSON.stringify({
          cookies: [
            {
              name: "session",
              value: "valid-token",
              domain: "127.0.0.1",
              path: "/",
              expires: -1,
              httpOnly: false,
              secure: false,
              sameSite: "Lax",
            },
          ],
          origins: [
            {
              origin: baseUrl,
              localStorage: [{ name: "role", value: "admin" }],
            },
          ],
        }),
      );
      const storageShot = await capture({
        url: `${baseUrl}/dashboard`,
        out: join(dir, "storage.png"),
        storageState: statePath,
      });

      expect(loginShot.ok && unauthShot.ok && cookieShot.ok && storageShot.ok).toBe(true);
      if (!loginShot.ok || !unauthShot.ok || !cookieShot.ok || !storageShot.ok) return;
      // Unauthenticated request redirects to /login, matching /login pixel-for-pixel.
      expect(unauthShot.sha256).toBe(loginShot.sha256);
      // Cookie auth reaches /dashboard instead of /login.
      expect(cookieShot.sha256).not.toBe(loginShot.sha256);
      // Storage state injects both cookies and localStorage, differing from both login and cookie-only.
      expect(storageShot.sha256).not.toBe(loginShot.sha256);
      expect(storageShot.sha256).not.toBe(cookieShot.sha256);
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  });
});
