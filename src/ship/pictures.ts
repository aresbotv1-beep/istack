/**
 * The pictures a PR body opens with. In body.json a visual claim names its PNG with `file`; the
 * body shows it as `![C1 before: …](./before.png)`, which `gh --attach` swaps for the uploaded URL.
 */
import {
  isOnline,
  isPictureOf,
  pictureAlt,
  plainText,
  type Side,
  shownImages,
} from "../receipts/pictures.js";
import type { FieldError } from "../result.js";

export interface AttachedPicture {
  path: string;
  sha256: string;
  /** Where the picture was named, for error messages (e.g. receipts.claims.0.before). */
  field: string;
}

export interface PreparedPictures {
  /** Markdown for every claim, unless the author's evidence already shows its uploaded pictures. */
  markdown: string;
  attach: AttachedPicture[];
  errors: FieldError[];
}

type Fields = Record<string, unknown>;
const isRecord = (v: unknown): v is Fields =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function preparePictures(claims: unknown[], evidence: string): PreparedPictures {
  const shown = shownImages(evidence);
  const attach: AttachedPicture[] = [];
  const errors: FieldError[] = [];
  const tables: string[] = [];

  for (const [index, claim] of claims.entries()) {
    if (!isRecord(claim) || claim.kind !== "visual") continue;
    // The receipts schema reports a claim without these; there is nothing to name a picture by.
    if (typeof claim.id !== "string" || typeof claim.statement !== "string") continue;
    const { id } = claim;
    const statement = plainText(claim.statement);
    const pictures: Partial<Record<Side, string>> = {};
    let alreadyShown = true;
    for (const side of ["before", "after"] as const) {
      const image = claim[side];
      if (!isRecord(image)) continue;
      const field = `receipts.claims.${index}.${side}`;
      const src = pictureSource(image.file, image.url);
      if (!src.ok) {
        errors.push({ path: field, message: src.reason });
        continue;
      }
      if (src.path)
        attach.push({
          path: src.path,
          sha256: typeof image.sha256 === "string" ? image.sha256 : "",
          field,
        });
      pictures[side] =
        `![${pictureAlt(id, side)}: ${statement}](${/[()]/.test(src.src) ? `<${src.src}>` : src.src})`;
      // A local picture always goes in here, in the one form gh --attach is sure to upload.
      if (src.path) alreadyShown = false;
      alreadyShown &&= shown.some((i) => i.src === src.src && isPictureOf(i, id, side, src.url));
    }
    if (pictures.after && !alreadyShown) {
      const before = pictures.before ?? "New screen";
      tables.push(
        `**${statement}**\n\n| Before | After |\n|---|---|\n| ${before} | ${pictures.after} |`,
      );
    }
  }
  return { markdown: tables.join("\n\n"), attach, errors };
}

type Source =
  | { ok: true; src: string; path?: string; url?: string }
  | { ok: false; reason: string };

function pictureSource(file: unknown, url: unknown): Source {
  if (file === undefined && typeof url === "string") {
    if (isOnline(url)) return { ok: true, src: url, url };
    return {
      ok: false,
      reason: `"${url}" is not a web address others can open; name a local picture with "file"`,
    };
  }
  if (typeof file !== "string" || url !== undefined) {
    return {
      ok: false,
      reason:
        'name the picture once: "file" for a PNG to upload, or "url" when it is already on GitHub',
    };
  }
  // The path becomes a Markdown target and a shell argument, so keep it plain and relative.
  if (
    !/^[\w.-]+(\/[\w.-]+)*$/.test(file.replace(/^\.\//, "")) ||
    file.replace(/^\.\//, "").startsWith("-")
  ) {
    return {
      ok: false,
      reason: `"${file}" must be a relative path of letters, digits, ".", "_" and "-"`,
    };
  }
  if (!/\.(png|jpe?g|gif|webp)$/i.test(file))
    return { ok: false, reason: `"${file}" is not a picture` };
  const path = `./${file.replace(/^\.\//, "")}`;
  return { ok: true, src: path, path };
}
