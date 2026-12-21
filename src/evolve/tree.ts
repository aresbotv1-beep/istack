import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SkillText } from "../evals/skill.js";

interface GitExtras {
  /** Written to git's stdin. */
  input?: string;
  /** A private index, so the owner's is not touched. */
  index?: string;
}

export function git(
  cwd: string,
  args: string[],
  extras: GitExtras = {},
): { code: number; stdout: string; stderr: string } {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    input: extras.input,
    env: extras.index ? { ...process.env, GIT_INDEX_FILE: extras.index } : process.env,
  });
  return {
    code: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: (r.stderr || r.error?.message || "").trim(),
  };
}

function must(cwd: string, args: string[], extras?: GitExtras): string {
  const r = git(cwd, args, extras);
  if (r.code !== 0)
    throw new Error(`git ${args.find((a) => !a.startsWith("-"))} exited ${r.code}: ${r.stderr}`);
  return r.stdout;
}

/** `edit` against `base` as a unified diff, made in a temporary folder. */
export function diffOf(base: SkillText, edit: SkillText): string {
  const temp = mkdtempSync(join(tmpdir(), "istack-evolve-diff-"));
  try {
    for (const [side, skill] of Object.entries({ base, edit }))
      for (const f of skill.files) {
        const path = join(temp, side, f.path);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, f.text);
      }
    const args = ["diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv"];
    const r = git(temp, [...args, "--no-prefix", "base", "edit"]);
    // Exit 1 means they differ.
    if (r.code > 1) throw new Error(`git diff exited ${r.code}: ${r.stderr}`);
    return r.stdout;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/**
 * The commit a run started from. A win becomes one commit on it, on a new branch of its own. The
 * owner's branch, index and files are never touched, so a run can't disturb work going on in the
 * checkout, that work can't end up in the win, and there is never anything to undo.
 */
export class StartingCommit {
  private constructor(
    private readonly cwd: string,
    private readonly dir: string,
    readonly head: string,
    /** Mode of each skill file, by its path under `cwd`. */
    private readonly modes: ReadonlyMap<string, string>,
  ) {}

  /** Throws unless every file the skill is read from is a regular file in the starting commit. */
  static open(cwd: string, skill: SkillText): StartingCommit {
    const dir = join("skills", skill.name);
    const head = must(cwd, ["rev-parse", "--verify", "HEAD"]).trim();
    const modes = new Map<string, string>();
    for (const f of skill.files) {
      const path = join(dir, f.path);
      const mode = must(cwd, ["--literal-pathspecs", "ls-tree", head, "--", path]).split(" ")[0];
      if (!mode?.startsWith("100")) throw new Error(`${path} is not a regular file tracked by git`);
      modes.set(path, mode);
    }
    return new StartingCommit(cwd, dir, head, modes);
  }

  /**
   * Commits exactly the measured text and returns the new branch. Building the commit this way runs
   * no commit hook and no filter, which could change what was measured.
   */
  keep(skill: SkillText, changed: readonly string[], message: string): string {
    const commit = this.build(skill, changed, message);
    const base = `evolve-${skill.name}-${this.head.slice(0, 7)}`;
    const taken = (name: string) =>
      git(this.cwd, ["show-ref", "--verify", "-q", `refs/heads/${name}`]).code === 0;
    let branch = base;
    for (let n = 2; taken(branch); n += 1) branch = `${base}-${n}`;
    // The empty old value makes git refuse if the branch appeared in the meantime.
    const made = git(this.cwd, ["update-ref", "-m", message, `refs/heads/${branch}`, commit, ""]);
    if (made.code !== 0)
      throw new Error(
        `git could not create the branch: ${made.stderr}; to keep the win, run: git branch ${branch} ${commit}`,
      );
    return branch;
  }

  /** A commit on the starting one with only these files changed. No ref points at it yet. */
  private build(skill: SkillText, changed: readonly string[], message: string): string {
    const temp = mkdtempSync(join(tmpdir(), "istack-evolve-index-"));
    try {
      const index = join(temp, "index");
      const prefix = must(this.cwd, ["rev-parse", "--show-prefix"]).trim();
      must(this.cwd, ["read-tree", this.head], { index });
      for (const f of skill.files.filter(({ path }) => changed.includes(path))) {
        const path = join(this.dir, f.path);
        const blob = must(this.cwd, ["hash-object", "-w", "--stdin", "--no-filters"], {
          input: f.text,
        }).trim();
        const entry = `${this.modes.get(path)},${blob},${prefix}${path}`;
        must(this.cwd, ["update-index", "--cacheinfo", entry], { index });
      }
      const tree = must(this.cwd, ["write-tree"], { index }).trim();
      return must(this.cwd, ["commit-tree", tree, "-p", this.head, "-m", message]).trim();
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
}
