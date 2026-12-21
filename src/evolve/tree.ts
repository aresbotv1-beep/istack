import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { SkillText } from "../evals/skill.js";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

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

/**
 * The skill's files on disk, as they were when the run started. Candidates are measured from
 * memory; `keep` is the only code that writes, so nothing that happens before it can leave the
 * skill edited.
 */
export class SkillTree {
  private constructor(
    private readonly cwd: string,
    private readonly dir: string,
    private readonly head: string,
    /** The branch checked out at the start, as a full ref; "HEAD" when detached. */
    private readonly ref: string,
    private readonly bytes: ReadonlyMap<string, Buffer>,
  ) {}

  /** Throws unless every file the skill is read from is a regular file git tracks. */
  static open(cwd: string, skill: SkillText): SkillTree {
    const dir = join("skills", skill.name);
    const head = must(cwd, ["rev-parse", "--verify", "HEAD"]).trim();
    const tracked = new Set(
      must(cwd, ["ls-files", "-s", "-z", "--", dir])
        .split("\0")
        .filter((entry) => entry.startsWith("100"))
        .map((entry) => entry.slice(entry.indexOf("\t") + 1)),
    );
    const bytes = new Map<string, Buffer>();
    for (const f of skill.files) {
      const path = join(dir, f.path);
      if (!tracked.has(path)) throw new Error(`${path} is not a regular file tracked by git`);
      bytes.set(path, readFileSync(join(cwd, path)));
    }
    for (const [path, old] of bytes)
      if (must(cwd, ["show", `HEAD:./${path}`]) !== old.toString("utf8"))
        throw new Error(
          `git stores ${path} differently from the file on disk (line endings or a filter), so a commit would not be what was measured`,
        );
    return new SkillTree(cwd, dir, head, refOf(cwd), bytes);
  }

  /** What changed since the start, in plain words; undefined when nothing did. */
  drift(): string | undefined {
    if (refOf(this.cwd) !== this.ref) return "the branch was switched while evolve was running";
    if (git(this.cwd, ["rev-parse", "HEAD"]).stdout.trim() !== this.head)
      return "HEAD moved while evolve was running";
    for (const [path, old] of this.bytes) {
      const stat = lstatSync(join(this.cwd, path), { throwIfNoEntry: false });
      if (!stat?.isFile() || !readFileSync(join(this.cwd, path)).equals(old))
        return `${path} changed while evolve was running`;
    }
    // Staged edits to the skill, and any edit to its tests. Work elsewhere in the repo is fine.
    const tests = [join("evals", basename(this.dir)), join("evals", "degraded")];
    const edits = must(this.cwd, ["status", "--porcelain", "--", this.dir, ...tests]);
    return edits === ""
      ? undefined
      : `${edits.split("\n")[0]?.slice(3)} changed while evolve was running`;
  }

  /**
   * Commits exactly the measured text, then brings the skill's files up to it. The commit is built
   * beside the checkout and the branch moves to it in one step, only if it is still where the run
   * started, so there is never anything to undo: an error means nothing changed. Building it this
   * way runs no commit hook and no filter, which could change what was measured.
   *
   * Returns the commit, and a note for every file that could not be brought up to it. With the
   * listeners on, a Ctrl-C stops git but not this function.
   */
  keep(
    skill: SkillText,
    changed: readonly string[],
    message: string,
  ): { commit: string; notes: string[] } {
    const drift = this.drift();
    if (drift) throw new Error(`${drift}; nothing was written`);
    const files = skill.files
      .filter((f) => changed.includes(f.path))
      .map((f) => ({ path: join(this.dir, f.path), text: f.text }));
    const hold = () => {};
    for (const signal of SIGNALS) process.on(signal, hold);
    try {
      const commit = this.build(files, message);
      const moved = git(this.cwd, ["update-ref", "-m", message, this.ref, commit, this.head]);
      // Judge by the branch, not the exit code: a Ctrl-C can stop git just after it moved it.
      if (git(this.cwd, ["rev-parse", this.ref]).stdout.trim() !== commit)
        throw new Error(`git update-ref exited ${moved.code}: ${moved.stderr}`);
      return { commit, notes: files.flatMap((f) => this.checkOut(f) ?? []) };
    } finally {
      for (const signal of SIGNALS) process.off(signal, hold);
    }
  }

  /** A commit on the starting HEAD with only these files changed. No ref points at it yet. */
  private build(files: readonly { path: string; text: string }[], message: string): string {
    const temp = mkdtempSync(join(tmpdir(), "istack-evolve-index-"));
    try {
      const index = join(temp, "index");
      const prefix = must(this.cwd, ["rev-parse", "--show-prefix"]).trim();
      must(this.cwd, ["read-tree", this.head], { index });
      for (const { path, text } of files) {
        const args = ["--literal-pathspecs", "ls-tree", this.head, "--", path];
        const mode = must(this.cwd, args).split(" ")[0];
        const blob = must(this.cwd, ["hash-object", "-w", "--stdin", "--no-filters"], {
          input: text,
        }).trim();
        const entry = `${mode},${blob},${prefix}${path}`;
        must(this.cwd, ["update-index", "--cacheinfo", entry], { index });
      }
      const tree = must(this.cwd, ["write-tree"], { index }).trim();
      return must(this.cwd, ["commit-tree", tree, "-p", this.head, "-m", message]).trim();
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  /** Never overwrites an edit saved since the last check; returns what was left undone. */
  private checkOut({ path, text }: { path: string; text: string }): string | undefined {
    const full = join(this.cwd, path);
    try {
      must(this.cwd, ["--literal-pathspecs", "reset", "-q", "--", path]);
      if (!readFileSync(full).equals(this.bytes.get(path) as Buffer))
        return `${path} was edited during the commit; your copy is left as it is`;
      writeFileSync(full, text);
      return undefined;
    } catch (error) {
      return `${path} on disk may still be the old version: ${(error as Error).message}`;
    }
  }
}

function refOf(cwd: string): string {
  return git(cwd, ["symbolic-ref", "-q", "HEAD"]).stdout.trim() || "HEAD";
}
