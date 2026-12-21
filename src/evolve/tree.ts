import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { SkillText } from "../evals/skill.js";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export function git(cwd: string, args: string[]): { code: number; stdout: string; stderr: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return {
    code: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: (r.stderr || r.error?.message || "").trim(),
  };
}

function must(cwd: string, args: string[]): string {
  const r = git(cwd, args);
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
    return new SkillTree(cwd, dir, head, bytes);
  }

  /** What changed since the start, in plain words; undefined when nothing did. */
  drift(): string | undefined {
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
   * Writes the changed files and commits exactly them. On any failure the files, the index and HEAD
   * are put back and the error says why. Everything here is synchronous, and with the listeners on,
   * a Ctrl-C stops git but not this function, so it always gets to put the files back.
   */
  keep(skill: SkillText, changed: readonly string[], message: string): string {
    const drift = this.drift();
    if (drift) throw new Error(`${drift}; nothing was written`);
    const files = skill.files
      .filter((f) => changed.includes(f.path))
      .map((f) => ({ path: join(this.dir, f.path), text: f.text }));
    const paths = files.map((f) => f.path);
    const hold = () => {};
    for (const signal of SIGNALS) process.on(signal, hold);
    try {
      for (const f of files) writeFileSync(join(this.cwd, f.path), f.text);
      must(this.cwd, ["--literal-pathspecs", "commit", "-q", "-m", message, "--", ...paths]);
      this.checkCommit(files);
      return must(this.cwd, ["rev-parse", "HEAD"]).trim();
    } catch (error) {
      this.putBack(paths, message);
      throw error;
    } finally {
      for (const signal of SIGNALS) process.off(signal, hold);
    }
  }

  /** A commit hook can add files or reformat them; then the commit is not what was measured. */
  private checkCommit(files: { path: string; text: string }[]): void {
    const prefix = must(this.cwd, ["rev-parse", "--show-prefix"]).trim();
    const committed = must(this.cwd, ["diff", "--name-only", "-z", this.head, "HEAD"])
      .split("\0")
      .filter(Boolean)
      .sort();
    const wanted = files.map((f) => prefix + f.path).sort();
    const same =
      must(this.cwd, ["rev-parse", "HEAD^"]).trim() === this.head &&
      committed.join("\0") === wanted.join("\0") &&
      files.every((f) => readFileSync(join(this.cwd, f.path), "utf8") === f.text) &&
      files.every((f) => must(this.cwd, ["show", `HEAD:./${f.path}`]) === f.text) &&
      must(this.cwd, ["status", "--porcelain", "--", this.dir]).trim() === "";
    if (!same)
      throw new Error("a commit hook changed the commit: it is not exactly the measured files");
  }

  /**
   * Undoes our own commit and nobody else's: it sits right on the starting HEAD and carries our
   * message, and git moves the branch only if it is still there. Only the files that commit held
   * are unstaged, and only the skill's files are written.
   */
  private putBack(paths: readonly string[], message: string): void {
    const [ours, parent, body] = git(this.cwd, ["log", "-1", "--format=%H%n%P%n%B"]).stdout.split(
      "\n",
    );
    if (ours && parent === this.head && body === message) {
      const held = must(this.cwd, ["diff", "--name-only", "-z", "--relative", this.head, ours]);
      must(this.cwd, ["update-ref", "-m", "evolve: undo", "HEAD", this.head, ours]);
      const files = held.split("\0").filter(Boolean);
      if (files.length > 0) git(this.cwd, ["--literal-pathspecs", "reset", "-q", "--", ...files]);
    }
    for (const path of paths) writeFileSync(join(this.cwd, path), this.bytes.get(path) as Buffer);
    git(this.cwd, ["--literal-pathspecs", "reset", "-q", "--", ...paths]);
  }
}
