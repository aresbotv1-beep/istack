import { randomBytes } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** One run's hold on its log. */
export interface Claim {
  /** From here on an interrupt no longer ends the run, so a win and its receipts can't part. */
  finish(): void;
  release(): void;
}

/**
 * Takes `lock` so two runs can't mix their files. A lock that is there is never taken over, as in
 * src/lessons/file.ts: only a person can tell that its run is gone. An interrupt frees it.
 */
export function claim(lock: string): Claim {
  const token = `${process.pid} ${randomBytes(6).toString("hex")}\n`;
  try {
    writeFileSync(lock, token, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error(
      `another run is writing this log; wait for it, or give this one its own --log. If none is running, delete ${lock}`,
    );
  }
  let finishing = false;
  const release = () => {
    for (const signal of SIGNALS) process.off(signal, interrupted);
    try {
      if (readFileSync(lock, "utf8") === token) unlinkSync(lock);
    } catch {
      // Already gone.
    }
  };
  const interrupted = (signal: NodeJS.Signals) => {
    if (finishing) return;
    release();
    process.kill(process.pid, signal);
  };
  for (const signal of SIGNALS) process.on(signal, interrupted);
  return {
    finish: () => {
      finishing = true;
    },
    release,
  };
}
