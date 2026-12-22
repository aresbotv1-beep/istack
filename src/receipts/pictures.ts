/**
 * Pictures on the PR itself. A receipt can hash a before/after pair nobody can see, so the check
 * also asks that a reader finds both pictures in the PR body without opening a fold or a link.
 */
import type { Receipts } from "./schema.js";

type VisualClaim = Extract<Receipts["claims"][number], { kind: "visual" }>;
export type Side = "before" | "after";

export interface ShownImage {
  alt: string;
  src: string;
}

/** The images a reader sees in a PR body: not in code, comments or a <details> fold. */
export function shownImages(body: string): ShownImage[] {
  const text = visibleText(body);
  const found: Array<ShownImage & { at: number }> = [];
  for (const m of text.matchAll(/!\[([^\]]*)\]\(\s*<?([^\s)>]+)>?(?:\s+["'][^)]*)?\s*\)/g)) {
    found.push({ at: m.index, alt: m[1] ?? "", src: m[2] ?? "" });
  }
  for (const m of text.matchAll(/<img\b[^>]*>/gi)) {
    const src = attribute(m[0], "src");
    if (src) found.push({ at: m.index, alt: attribute(m[0], "alt"), src });
  }
  return found.sort((a, b) => a.at - b.at).map(({ alt, src }) => ({ alt, src }));
}

/** The alt text that ties a picture to its claim; `gh --attach` keeps alt text as written. */
export function pictureAlt(claimId: string, side: Side): string {
  return `${claimId} ${side}`;
}

/** Whether `image` is that side of the claim: by its alt text, or by the URL in the receipt. */
export function isPictureOf(image: ShownImage, claimId: string, side: Side, url?: string): boolean {
  if (url !== undefined && image.src === url) return true;
  const name = pictureAlt(claimId, side).toLowerCase();
  const alt = image.alt.trim().toLowerCase();
  return alt === name || (alt.startsWith(name) && /^[\s:,.–—-]/.test(alt.slice(name.length)));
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

function attribute(tag: string, name: string): string {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
}

function visibleText(body: string): string {
  let text = body
    .replace(/\r\n?/g, "\n")
    // Fenced code, closed by a fence at least as long, or running to the end of the body.
    .replace(
      /^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?)??(?:\n {0,3}\1[`~]*[ \t]*$|(?![\s\S]))/gm,
      "",
    )
    .replace(/<!--[\s\S]*?(?:-->|$(?![\s\S]))/g, "")
    .replace(/(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g, "");
  // Innermost first, so nested folds go too; then a fold that is never closed.
  for (let last = ""; last !== text; ) {
    last = text;
    text = text.replace(/<details\b[^>]*>(?:(?!<details\b)[\s\S])*?<\/details\s*>/gi, "");
  }
  return text.replace(/<details\b[^>]*>[\s\S]*$/i, "");
}
