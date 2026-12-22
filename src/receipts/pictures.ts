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
const TAG = /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][a-z0-9]*)((?:"[^"]*"|'[^']*'|[^'"<>])*)>/gi;

/**
 * The images a reader sees in a PR body. A real Markdown parser decides what is a picture and what
 * is code or plain text; the walk over its HTML then skips comments and closed <details> folds.
 */
export function shownImages(body: string): ShownImage[] {
  const images: ShownImage[] = [];
  const folds: boolean[] = [];
  for (const [, slash, name, attributes = ""] of markdown.render(body).matchAll(TAG)) {
    const tag = name?.toLowerCase();
    if (tag === "details") {
      if (slash) folds.pop();
      else folds.push(!/(?:^|\s)open(?:[\s=]|$)/i.test(attributes));
    } else if (tag === "img" && !slash && !folds.includes(true)) {
      const src = attribute(attributes, "src");
      if (src) images.push({ alt: attribute(attributes, "alt"), src });
    }
  }
  return images;
}

/** Text that is safe inside a picture's alt text and a table cell. */
export function plainText(text: string): string {
  return text.replace(/[[\]`|<>\\\s]+/g, " ").trim();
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
  return alt === name || (alt.startsWith(name) && /^[\s:,.–—-]/.test(alt.slice(name.length)));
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
  const images = shownImages(body).filter((i) => !uploaded || /^https?:\/\//i.test(i.src));
  return receipts.claims.flatMap((claim) => {
    if (claim.kind !== "visual") return [];
    const sides = claimSides(claim).map(({ side, url }) => ({
      side,
      src: images.find((image) => isPictureOf(image, claim.id, side, url))?.src,
    }));
    const missing = sides.filter((s) => s.src === undefined).map((s) => s.side);
    if (missing.length > 0) {
      const what =
        missing.length > 1 ? "before and after pictures are" : `${missing[0]} picture is`;
      return [
        `claim ${claim.id}: the ${what} not shown in the PR body; upload with gh --attach and keep the picture outside folds and code, with alt text starting "${pictureAlt(claim.id, missing[0] as Side)}"`,
      ];
    }
    if (sides.length > 1 && sides[0]?.src === sides[1]?.src) {
      return [`claim ${claim.id}: the PR body shows the same picture for before and after`];
    }
    return [];
  });
}

function claimSides(claim: VisualClaim): Array<{ side: Side; url?: string }> {
  const after = { side: "after" as const, url: claim.after.url };
  return claim.before === "absent" ? [after] : [{ side: "before", url: claim.before.url }, after];
}

function attribute(attributes: string, name: string): string {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(
    attributes,
  );
  return markdown.utils.unescapeAll(match?.[1] ?? match?.[2] ?? match?.[3] ?? "");
}
