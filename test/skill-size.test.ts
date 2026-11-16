import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const KIT = new URL("..", import.meta.url).pathname;

/** A skill's main file stays short so the agent reads all of it; detail goes in a file beside it. */
const SKILL_BUDGET_BYTES = 12_000;

describe("skill size guard (research 2026-11-16, roadmap 0.4)", () => {
  it(`every skills/*/SKILL.md fits in ${SKILL_BUDGET_BYTES} bytes`, () => {
    const over = readdirSync(join(KIT, "skills"))
      .map((dir) => ({ dir, bytes: statSync(join(KIT, "skills", dir, "SKILL.md")).size }))
      .filter((s) => s.bytes > SKILL_BUDGET_BYTES)
      .map(
        (s) =>
          `skills/${s.dir}/SKILL.md is ${s.bytes} bytes, over ${SKILL_BUDGET_BYTES}: move detail into a file beside it and link it`,
      );
    expect(over).toEqual([]);
  });
});
