import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Where per-machine iStack state lives: $ISTACK_HOME, else ~/.istack. Never inside a repo. */
export function istackHome(env: Record<string, string | undefined>): string {
  const set = env.ISTACK_HOME?.trim();
  return set ? resolve(set) : join(homedir(), ".istack");
}
