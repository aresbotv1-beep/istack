import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { parse } from "yaml";
import { toFieldErrors } from "../result.js";
import { type Degrade, degradeSchema } from "./schema.js";

/** A skill as an agent would load it: SKILL.md first, then every other file it can open. */
export interface SkillText {
  name: string;
  files: { path: string; text: string }[];
  /** Every file, each under its own header, SKILL.md first. */
  text: string;
  /** sha256 over the files as scored. */
  hash: string;
}

export function skillFromFiles(name: string, files: { path: string; text: string }[]): SkillText {
  const sorted = [...files].sort((a, b) =>
    a.path === "SKILL.md" ? -1 : b.path === "SKILL.md" ? 1 : a.path.localeCompare(b.path),
  );
  const hash = createHash("sha256");
  for (const f of sorted) hash.update(`${f.path}\n${f.text}\n`);
  const text = sorted.map((f) => `<file path="${f.path}">\n${f.text.trim()}\n</file>`).join("\n\n");
  return { name, files: sorted, text, hash: hash.digest("hex") };
}

/**
 * The pseudo-skill whose evals check which skill fires for a plain request: every skill's name and
 * description, the only text a harness shows before a skill is loaded. A body edit leaves it alone.
 */
export const TRIGGER_SET = "triggering";

/**
 * The name and description a SKILL.md opens with, rebuilt as a two-key frontmatter block. Every
 * other key (hooks, allowed-tools, ...) is dropped so an installed copy can run nothing (attack S2);
 * line endings are normalised so a CRLF file still hashes its description (attack S7).
 */
export function frontmatterOf(text: string): string {
  const m = text.replace(/\r\n?/g, "\n").match(/^---\n([\s\S]*?)\n---(\n|$)/);
  if (!m) return "";
  let data: unknown;
  try {
    data = parse(m[1] as string);
  } catch {
    return "";
  }
  const { name, description } = (data ?? {}) as { name?: unknown; description?: unknown };
  if (typeof name !== "string" || !/^[a-z0-9-]+$/.test(name)) return "";
  if (typeof description !== "string" || description.trim() === "") return "";
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n`;
}

function triggerSet(skills: { name: string; text: string }[]): SkillText {
  if (skills.length === 0) throw new Error("no skills available for trigger eval");
  return skillFromFiles(
    TRIGGER_SET,
    skills.map((s) => {
      const path = `${s.name}/SKILL.md`;
      const text = frontmatterOf(s.text);
      assertTriggerSkill({ path, text });
      return { path, text };
    }),
  );
}

/** The catalog path and the name Claude registers must agree. */
export function assertTriggerSkill(file: { path: string; text: string }): string {
  const name = /^([a-z0-9-]+)\/SKILL\.md$/.exec(file.path)?.[1];
  if (!name || name === "none" || !frontmatterOf(file.text).startsWith(`---\nname: ${name}\n`)) {
    throw new Error(`invalid trigger skill metadata: ${file.path}`);
  }
  return name;
}

/** Reads `skills/<name>/` (text files only). Throws when the skill has no SKILL.md. */
export function loadSkill(root: string, name: string, skillsDir = "skills"): SkillText {
  if (name === TRIGGER_SET) {
    const base = join(root, skillsDir);
    return triggerSet(
      readdirSync(base)
        .filter((n) => existsSync(join(base, n, "SKILL.md")))
        .sort()
        .map((n) => ({ name: n, text: readFileSync(join(base, n, "SKILL.md"), "utf8") })),
    );
  }
  const dir = join(root, skillsDir, name);
  if (!existsSync(join(dir, "SKILL.md"))) throw new Error(`no skill at ${join(dir, "SKILL.md")}`);
  const files: { path: string; text: string }[] = [];
  const walk = (path: string) => {
    for (const entry of readdirSync(path)) {
      const full = join(path, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(md|txt|json|ya?ml)$/i.test(entry)) {
        files.push({ path: relative(dir, full), text: readFileSync(full, "utf8") });
      }
    }
  };
  walk(dir);
  return skillFromFiles(name, files);
}

/**
 * Reads `skills/<name>/` as it was at a git commit, without checking it out: the skill a baseline
 * should describe when a change edits it (retro 2026-11-13 R2). Throws on an unknown ref or skill.
 */
export function loadSkillAt(
  root: string,
  name: string,
  ref: string,
  skillsDir = "skills",
): SkillText {
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
  let commit: string;
  try {
    commit = git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
  } catch {
    throw new Error(`not a commit: ${ref}`);
  }
  // Paths in a tree are from the repo root; `root` may be a subdirectory (or a symlinked path).
  const base = `${git(["rev-parse", "--show-prefix"]).trim()}${skillsDir}`;
  if (name === TRIGGER_SET) {
    const skills = git([
      "ls-tree",
      "-r",
      "-z",
      "--full-tree",
      "--name-only",
      commit,
      "--",
      `${base}/`,
    ])
      .split("\0")
      .map((p) => p.slice(base.length + 1).match(/^([^/]+)\/SKILL\.md$/)?.[1])
      .filter((n): n is string => Boolean(n))
      .sort();
    return triggerSet(
      skills.map((n) => ({ name: n, text: git(["show", `${commit}:${base}/${n}/SKILL.md`]) })),
    );
  }
  const prefix = `${base}/${name}`;
  const paths = git([
    "ls-tree",
    "-r",
    "-z",
    "--full-tree",
    "--name-only",
    commit,
    "--",
    `${prefix}/`,
  ])
    .split("\0")
    .filter(Boolean);
  if (!paths.includes(`${prefix}/SKILL.md`))
    throw new Error(`no skill at ${prefix}/SKILL.md in ${ref}`);
  const files = paths
    .filter((p) => /\.(md|txt|json|ya?ml)$/i.test(p))
    .map((p) => ({ path: p.slice(prefix.length + 1), text: git(["show", `${commit}:${p}`]) }));
  return skillFromFiles(name, files);
}

export function loadDegrade(path: string): Degrade {
  const parsed = degradeSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) {
    const errors = toFieldErrors(parsed.error.issues).map((e) => `${e.path}: ${e.message}`);
    throw new Error(`${path} is not a degrade spec: ${errors.join("; ")}`);
  }
  return parsed.data;
}

/**
 * Delete a markdown section: the heading line through the line before the next heading of the
 * same or a higher level. Throws when the heading is not there, so a stale spec fails loudly.
 */
export function removeSection(text: string, heading: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim() === heading.trim());
  if (start < 0) throw new Error(`heading not found: ${heading}`);
  const level = (heading.match(/^#+/)?.[0].length ?? 0) || 1;
  let end = start + 1;
  while (end < lines.length) {
    const m = (lines[end] as string).match(/^(#+)\s/);
    if (m && (m[1] as string).length <= level) break;
    end += 1;
  }
  return [...lines.slice(0, start), ...lines.slice(end)].join("\n");
}

export function applyDegrade(skill: SkillText, degrade: Degrade): SkillText {
  if (degrade.skill !== skill.name) {
    throw new Error(`degrade spec is for ${degrade.skill}, not ${skill.name}`);
  }
  for (const f of degrade.removeFiles) {
    if (!skill.files.some((s) => s.path === f)) throw new Error(`no file ${f} in ${skill.name}`);
  }
  const lineRes = degrade.removeLines.map((p) => new RegExp(p, "i"));
  const pending = new Set(degrade.removeSections);
  const files = skill.files
    .filter((f) => !degrade.removeFiles.includes(f.path))
    .map((f) => {
      let text = f.text;
      for (const heading of degrade.removeSections) {
        if (text.split("\n").some((l) => l.trim() === heading.trim())) {
          text = removeSection(text, heading);
          pending.delete(heading);
        }
      }
      text = text
        .split("\n")
        .filter((l) => !lineRes.some((r) => r.test(l)))
        .join("\n");
      return { path: f.path, text };
    });
  if (pending.size > 0) throw new Error(`headings not found: ${[...pending].join(", ")}`);
  if (degrade.swapDescriptions) {
    if (skill.name !== TRIGGER_SET) throw new Error("swapDescriptions only applies to triggering");
    // Resolve donors before replacing any text, so A -> B -> C never cascades into all C.
    const descriptions = new Map(
      files.map((file) => [
        file.path,
        frontmatterOf(file.text)
          .split("\n")
          .find((line) => line.startsWith("description:")),
      ]),
    );
    for (const [target, donor] of Object.entries(degrade.swapDescriptions)) {
      if (!descriptions.get(`${target}/SKILL.md`))
        throw new Error(`missing description: ${target}`);
      if (!descriptions.get(`${donor}/SKILL.md`)) throw new Error(`missing description: ${donor}`);
    }
    return skillFromFiles(
      skill.name,
      files.map((file) => {
        const target = file.path.split("/")[0] as string;
        const donor = degrade.swapDescriptions?.[target];
        return donor
          ? {
              path: file.path,
              text: file.text.replace(
                /^description:.*$/m,
                () => descriptions.get(`${donor}/SKILL.md`) as string,
              ),
            }
          : file;
      }),
    );
  }
  return skillFromFiles(skill.name, files);
}
