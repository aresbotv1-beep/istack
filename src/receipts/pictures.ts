/**
 * Pictures on the PR itself. A receipt can hash a before/after pair nobody can see, so the check
 * also asks that a reader finds both pictures in the PR body without opening a fold or a link.
 */
import MarkdownIt from "markdown-it";
import type { Receipts } from "./schema.js";

type VisualClaim = Extract<Receipts["claims"][number], { kind: "visual" }>;
export type Side = "before" | "after";

export interface ShownImage {
  alt: string;
  src: string;
}

const markdown = new MarkdownIt({ html: true });
const TAG =
  /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][a-z0-9]*)(?=[\s/>])((?:"[^"]*"|'[^']*'|[^'"<>])*)>/gi;

/**
 * The images a reader sees in a PR body. A real Markdown parser decides what is a picture and what
 * is code or plain text; the walk over its HTML then skips comments and closed <details> folds
 * (a fold's <summary> line always shows).
 */
export function shownImages(body: string): ShownImage[] {
  const images: ShownImage[] = [];
  const folds: Array<{ open: boolean; inSummary: boolean; summaries: number }> = [];
  for (const [, slash, name, text = ""] of markdown.render(body).matchAll(TAG)) {
    const tag = name?.toLowerCase();
    const fold = folds.at(-1);
    if (tag === "details") {
      if (slash) folds.pop();
      else folds.push({ open: attributes(text).has("open"), inSummary: false, summaries: 0 });
    } else if (tag === "summary" && fold) {
      // Only a fold's first <summary> shows while it is closed.
      if (!slash) fold.summaries += 1;
      fold.inSummary = !slash && fold.summaries === 1;
    } else if (tag === "img" && !slash && folds.every((f) => f.open || f.inSummary)) {
      const found = attributes(text);
      const src = found.get("src");
      if (src) images.push({ alt: found.get("alt") ?? "", src });
    }
  }
  return images;
}

function attributes(text: string): Map<string, string> {
  const found = new Map<string, string>();
  const pattern = /([^\s=>"'/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  for (const [, name = "", double, single, bare] of text.matchAll(pattern)) {
    const key = name.toLowerCase();
    const value = markdown.utils.unescapeAll(double ?? single ?? bare ?? "");
    if (!found.has(key)) found.set(key, value);
  }
  return found;
}

/** A web address others can load: not a local file, and not a server on the author's machine. */
export function isOnline(src: string): boolean {
  if (!/^https?:\/\/[^\s<>]+$/i.test(src) || !URL.canParse(src)) return false;
  return !/^(?:(?:.+\.)?localhost|127\..*|0\.0\.0\.0|\[.*)$/i.test(new URL(src).hostname);
}

/** Text that is safe inside a picture's alt text and a table cell. */
export function plainText(text: string): string {
  return text.replace(/[[\]`|<>\\*_~&\s]+/g, " ").trim();
}

/** The alt text that ties a picture to its claim; `gh --attach` keeps alt text as written. */
export function pictureAlt(claimId: string, side: Side): string {
  return `${plainText(claimId)} ${side}`;
}

/** Whether `image` is that side of the claim: by its alt text, or by the URL in the receipt. */
export function isPictureOf(image: ShownImage, claimId: string, side: Side, url?: string): boolean {
  if (url !== undefined && sameUrl(image.src, url)) return true;
  const name = pictureAlt(claimId, side).toLowerCase();
  const alt = plainText(image.alt).toLowerCase();
  return alt === name || alt.startsWith(`${name}:`);
}

/** The parser percent-encodes what it renders, so compare parsed URLs, not their text. */
function sameUrl(a: string, b: string): boolean {
  if (a === b) return true;
  return URL.canParse(a) && URL.canParse(b) && new URL(a).href === new URL(b).href;
}

/**
 * One line per visual claim whose pictures a reader of `body` cannot see. Empty: all are shown.
 * A picture that still points at a local file does not count, unless `uploaded` is false (a body
 * that is not on GitHub yet).
 */
export function unshownPictures(
  receipts: Receipts,
  body: string,
  { uploaded = true }: { uploaded?: boolean } = {},
): string[] {
  const images = shownImages(body).filter((i) => !uploaded || isOnline(i.src));
  const named = new Map<string, string>();
  return receipts.claims.flatMap((claim) => {
    if (claim.kind !== "visual") return [];
    const name = plainText(claim.id).toLowerCase();
    const twin = named.get(name);
    if (twin !== undefined || name === "") {
      return [
        `claim ${claim.id}: its pictures need a name of their own; use an id unlike "${twin ?? ""}"`,
      ];
    }
    named.set(name, claim.id);
    const sides = claimSides(claim).map(({ side, url }) => ({
      side,
      sources: images.filter((i) => isPictureOf(i, claim.id, side, url)).map((i) => i.src),
    }));
    const missing = sides.filter((s) => s.sources.length === 0).map((s) => s.side);
    if (missing.length > 0) {
      const what =
        missing.length > 1 ? "before and after pictures are" : `${missing[0]} picture is`;
      return [
        `claim ${claim.id}: the ${what} not shown in the PR body; upload with gh --attach and keep the picture outside folds and code, with alt text starting "${pictureAlt(claim.id, missing[0] as Side)}:"`,
      ];
    }
    if (sides.length > 1 && new Set(sides.flatMap((s) => s.sources)).size === 1) {
      return [`claim ${claim.id}: the PR body shows the same picture for before and after`];
    }
    return [];
  });
}

function claimSides(claim: VisualClaim): Array<{ side: Side; url?: string }> {
  const after = { side: "after" as const, url: claim.after.url };
  return claim.before === "absent" ? [after] : [{ side: "before", url: claim.before.url }, after];
}
