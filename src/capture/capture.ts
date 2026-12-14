import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type Browser, type BrowserContextOptions, chromium, type Page } from "playwright";

export interface Viewport {
  width: number;
  height: number;
}

export interface CaptureCookie {
  name: string;
  value: string;
  /** Defaults to the capture `url` when neither `url` nor `domain` is provided. */
  url?: string;
  domain?: string;
  path?: string;
}

export interface CaptureOptions {
  /** Where to write the PNG. */
  out: string;
  viewport?: Viewport;
  deviceScaleFactor?: number;
  /** CSS selectors painted over with a solid box (dynamic regions: avatars, ads, random ids). */
  masks?: string[];
  /** The frozen `Date.now()` for the page, as an ISO string or epoch ms. */
  clock?: string | number;
  fullPage?: boolean;
  timeoutMs?: number;
  /** Path to a Playwright storageState JSON file (cookies + localStorage) for auth-gated routes. */
  storageState?: string;
  /** Cookies to inject into the browser context before loading the page. */
  cookies?: CaptureCookie[];
}

/** Exactly one source: a URL (http(s) or file://) or an HTML string. */
export type CaptureInput = CaptureOptions & ({ url: string } | { html: string });

export type CaptureResult =
  | { ok: true; path: string; sha256: string }
  | { ok: false; reason: string };

export const DEFAULT_VIEWPORT: Viewport = { width: 1280, height: 800 };
export const DEFAULT_CLOCK = "2026-01-01T00:00:00.000Z";
const MASK_COLOR = "#ff00ff";
const VALID_COOKIE_NAME = /^[^\s;=]+$/;

/** Playwright's storageState object (the parsed file), not a path. */
type StorageState = Exclude<BrowserContextOptions["storageState"], string | undefined>;

type PlannedCookie =
  | { name: string; value: string; url: string }
  | { name: string; value: string; domain: string; path: string; secure?: boolean };

interface Plan {
  source: { url: string } | { html: string };
  out: string;
  viewport: Viewport;
  deviceScaleFactor: number;
  masks: string[];
  clockMs: number;
  fullPage: boolean;
  timeoutMs: number;
  /** The parsed state: read once, so a one-shot source such as /dev/stdin still works. */
  storageState?: StorageState;
  cookies: PlannedCookie[];
}

/** Parse a CLI `--cookie name=value` flag without echoing the secret value on error. */
export function parseCookieFlag(
  raw: string,
): { ok: true; cookie: { name: string; value: string } } | { ok: false; reason: string } {
  const eq = raw.indexOf("=");
  if (eq <= 0) return { ok: false, reason: "--cookie must be name=value with a non-empty name" };
  const name = raw.slice(0, eq).trim();
  const value = raw.slice(eq + 1);
  if (!VALID_COOKIE_NAME.test(name)) {
    return {
      ok: false,
      reason: "--cookie name must not be empty or contain whitespace, ';' or '='",
    };
  }
  return { ok: true, cookie: { name, value } };
}

/**
 * Take one deterministic headless screenshot and hash it. Fixed viewport and scale, CSS animations
 * and transitions stopped, caret hidden, reduced motion, `Date.now()` frozen, fixed locale and
 * timezone, waits for network idle and web fonts. Never throws.
 */
export async function capture(input: CaptureInput): Promise<CaptureResult> {
  const planned = planCapture(input);
  if (!planned.ok) return planned;
  const { plan } = planned;
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ headless: true });
    const png = await shoot(browser, plan);
    mkdirSync(dirname(plan.out), { recursive: true });
    writeFileSync(plan.out, png);
    return { ok: true, path: plan.out, sha256: sha256(png) };
  } catch (error) {
    return { ok: false, reason: `capture failed: ${firstLine(error)}` };
  } finally {
    await browser?.close().catch(() => undefined);
  }
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function planCapture(
  input: CaptureInput,
): { ok: true; plan: Plan } | { ok: false; reason: string } {
  const hasUrl = typeof (input as { url?: unknown }).url === "string";
  const hasHtml = typeof (input as { html?: unknown }).html === "string";
  if (hasUrl === hasHtml) return { ok: false, reason: "give exactly one of url or html" };
  if (!input.out?.endsWith(".png")) return { ok: false, reason: "out must be a .png path" };
  const viewport = input.viewport ?? DEFAULT_VIEWPORT;
  if (!isPositiveInt(viewport.width) || !isPositiveInt(viewport.height)) {
    return { ok: false, reason: "viewport width and height must be positive integers" };
  }
  const deviceScaleFactor = input.deviceScaleFactor ?? 1;
  if (!(deviceScaleFactor > 0)) return { ok: false, reason: "deviceScaleFactor must be > 0" };
  const clockMs = new Date(input.clock ?? DEFAULT_CLOCK).getTime();
  if (Number.isNaN(clockMs)) return { ok: false, reason: "clock must be an ISO date or epoch ms" };
  const source = hasUrl
    ? { url: (input as { url: string }).url }
    : { html: (input as { html: string }).html };

  let storageState: StorageState | undefined;
  if (input.storageState !== undefined) {
    if (!input.storageState || !existsSync(input.storageState)) {
      return {
        ok: false,
        reason: "storageState file not found (its path is not shown, in case it held pasted JSON)",
      };
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(input.storageState, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, reason: "storageState must be a JSON object" };
      }
      storageState = parsed as StorageState;
    } catch {
      return { ok: false, reason: "storageState is not valid JSON" };
    }
  }

  const cookies: PlannedCookie[] = [];
  for (const cookie of input.cookies ?? []) {
    if (!cookie.name || !VALID_COOKIE_NAME.test(cookie.name)) {
      return {
        ok: false,
        reason: "cookie name must not be empty or contain whitespace, ';' or '='",
      };
    }
    if (typeof cookie.value !== "string") {
      return { ok: false, reason: "cookie value must be a string" };
    }
    if (cookie.domain) {
      cookies.push({
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path ?? "/",
      });
      continue;
    }
    const targetUrl = cookie.url ?? ("url" in source ? source.url : undefined);
    if (!targetUrl || !isHttpUrl(targetUrl)) {
      return { ok: false, reason: "cookies require an http(s) url or an explicit cookie domain" };
    }
    if (cookie.path) {
      // An explicit path is kept as given, on the target's host.
      cookies.push({
        name: cookie.name,
        value: cookie.value,
        domain: new URL(targetUrl).hostname,
        path: cookie.path,
        // Playwright marks a url cookie secure on https; keep that for an explicit path too.
        ...(new URL(targetUrl).protocol === "https:" ? { secure: true } : {}),
      });
      continue;
    }
    // Playwright scopes a url cookie to the url's folder; a session cookie must reach the whole host.
    cookies.push({ name: cookie.name, value: cookie.value, url: `${new URL(targetUrl).origin}/` });
  }

  return {
    ok: true,
    plan: {
      source,
      out: input.out,
      viewport,
      deviceScaleFactor,
      masks: input.masks ?? [],
      clockMs,
      fullPage: input.fullPage ?? false,
      timeoutMs: input.timeoutMs ?? 30_000,
      ...(storageState ? { storageState } : {}),
      cookies,
    },
  };
}

async function shoot(browser: Browser, plan: Plan): Promise<Buffer> {
  const context = await browser.newContext({
    viewport: plan.viewport,
    deviceScaleFactor: plan.deviceScaleFactor,
    reducedMotion: "reduce",
    colorScheme: "light",
    locale: "en-US",
    timezoneId: "UTC",
    ...(plan.storageState ? { storageState: plan.storageState } : {}),
  });
  try {
    if (plan.cookies.length > 0) await context.addCookies(plan.cookies);
    const page = await context.newPage();
    page.setDefaultTimeout(plan.timeoutMs);
    // Date.now()/new Date() are pinned; timers keep running so the app still renders.
    await page.clock.setFixedTime(plan.clockMs);
    await load(page, plan.source);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    return await page.screenshot({
      type: "png",
      animations: "disabled",
      caret: "hide",
      scale: "device",
      fullPage: plan.fullPage,
      mask: plan.masks.map((selector) => page.locator(selector)),
      maskColor: MASK_COLOR,
    });
  } finally {
    await context.close();
  }
}

async function load(page: Page, source: Plan["source"]): Promise<void> {
  if ("html" in source) {
    await page.setContent(source.html, { waitUntil: "networkidle" });
    return;
  }
  const response = await page.goto(source.url, { waitUntil: "networkidle" });
  if (response && !response.ok()) throw new Error(`${source.url} answered ${response.status()}`);
}

function isPositiveInt(n: unknown): boolean {
  return Number.isInteger(n) && (n as number) > 0;
}

function isHttpUrl(text: string): boolean {
  try {
    const parsed = new URL(text);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0] ?? message;
}
