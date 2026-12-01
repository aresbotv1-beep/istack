import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * The one set of filesystem rules for everything iStack writes under <home>/machine (the server
 * registry, samples, alert state, install record, reaper state, logs, heavy slots):
 *
 * - <home> itself is the user's choice and may be a symlink (like /tmp on macOS);
 * - <home>/machine and every directory below it that a writer uses must be a real directory,
 *   never a symlink: each part is checked before anything is made, so a symlink is refused
 *   without touching its target;
 * - lock files are opened with O_NOFOLLOW and must be regular files with exactly one link (see
 *   `lockFileProblem`).
 */

/** Makes <home>/machine and `sub` below it (each 0700 when made). Throws on a symlink or a non-directory. */
export function machineDir(home: string, sub: string[] = []): string {
  return safeDirs(home, ["machine", ...sub]);
}

/**
 * Makes `base` (followed as given), then each of `parts` below it in turn, each 0700 when made.
 * Throws on a part that is a symlink or not a directory. Returns the last part's path.
 */
export function safeDirs(
  base: string,
  parts: string[],
  mkdir: (path: string, opts: { mode: number }) => unknown = mkdirSync,
): string {
  mkdirSync(base, { recursive: true, mode: 0o700 });
  let part = base;
  for (const next of parts) {
    part = join(part, next);
    let s: ReturnType<typeof lstatSync> | undefined;
    try {
      s = lstatSync(part);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!s) {
      try {
        mkdir(part, { mode: 0o700 });
      } catch (error) {
        // Another istack process made it first; check what is there now.
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      s = lstatSync(part);
    }
    if (s.isSymbolicLink()) throw new Error(`refusing ${part}: it is a symlink`);
    if (!s.isDirectory()) throw new Error(`refusing ${part}: not a directory`);
  }
  return part;
}

/** `machineDir`, as a reason when <home>/machine (or `sub`) can't be used, else null. */
export function machineDirProblem(home: string, sub: string[] = []): string | null {
  try {
    machineDir(home, sub);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

/** Why an open lock file must be refused (not a regular file, or hard-linked); null when fine. */
export function lockFileProblem(st: { isFile(): boolean; nlink: number }): string | null {
  if (!st.isFile()) return "not a regular file";
  if (st.nlink !== 1) return `it has ${st.nlink} hard links`;
  return null;
}
