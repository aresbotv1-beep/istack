import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = new URL("..", import.meta.url);
const read = (path: string) =>
  existsSync(new URL(path, root)) ? readFileSync(new URL(path, root), "utf8") : "";

function frontmatter(text: string): Record<string, unknown> {
  const match = text.match(/^---\n([\s\S]*?)\n---\n/);
  expect(match, "frontmatter block").not.toBeNull();
  return parse(match?.[1] ?? "") as Record<string, unknown>;
}

function expectInOrder(text: string, needles: string[]) {
  let from = -1;
  for (const needle of needles) {
    const at = text.indexOf(needle, from + 1);
    expect(at, `"${needle}" after position ${from}`).toBeGreaterThan(from);
    from = at;
  }
}

describe("skills/catch-up/SKILL.md", () => {
  const skill = read("skills/catch-up/SKILL.md");

  it("loads as a lean skill with trigger-only frontmatter both harnesses accept", () => {
    expect(skill).not.toBe("");
    const fm = frontmatter(skill);
    expect(Object.keys(fm).sort()).toEqual(["description", "name"]);
    expect(fm.name).toBe("catch-up");
    const description = fm.description as string;
    expect(typeof description).toBe("string");
    expect(description.length).toBeGreaterThan(40);
    expect(description.length).toBeLessThanOrEqual(260);
    expect(description).toMatch(/catch up/i);
    expect(description).not.toMatch(/[<>]/);
    expect(skill.split("\n").length).toBeLessThanOrEqual(130);
    for (const [, target] of skill.matchAll(/\]\(([^)#]+\.md)\)/g)) {
      expect(existsSync(new URL(`skills/catch-up/${target}`, root)), target).toBe(true);
    }
  });

  it("verifies live GitHub and origin before choosing DROP or CONTINUE", () => {
    expectInOrder(skill, [
      "## 1. Check if the work is still needed",
      "origin",
      "DROP",
      "CONTINUE",
      "## 2A. DROP",
      "## 2B. CONTINUE",
    ]);
    expect(skill).toMatch(/borderline/i);
    expect(skill).toMatch(/Never merge/i);
    expect(skill).toMatch(/never merge or close a teammate's PR/i);
  });

  it("on DROP: closes own PR, notifies teammate with agent header, cleans up strictly by handle, and settles last", () => {
    const drop = skill.slice(skill.indexOf("## 2A. DROP"), skill.indexOf("## 2B. CONTINUE"));
    for (const needle of [
      "one-line reason",
      "> **agent:",
      "istack serve stop",
      "istack env down",
      "never by port, process name, or pattern",
      "unwatch_pull_request",
      "t3_thread_organize",
      "settle",
      "leave the thread unsettled",
    ]) {
      expect(drop, needle).toContain(needle);
    }
  });

  it("on CONTINUE: checks conceptual conflicts, rebases and re-proves in order, and gives a 15-second ELI5", () => {
    const cont = skill.slice(skill.indexOf("## 2B. CONTINUE"));
    expectInOrder(cont, [
      "conceptual conflicts",
      "git worktree add --detach",
      "git range-diff",
      "istack heavy",
      "istack prove run",
      "only in a repository the owner or team trusts",
      "the sandbox without `istack`",
      "auto-merge is off",
      "merge queue",
      "HEAD:<branch>",
      "--force-with-lease",
      "re-prove receipts at the new head",
      "wrappers in an untrusted repository",
      "istack ship watch",
      "Remove that disposable worktree",
      "15 seconds",
      "**What this is:**",
      "**Where it's at:**",
      "**What's left:**",
      "**Next step:**",
      "recommendation",
    ]);
  });
});

describe("tstack lessons adopted across istack skills", () => {
  it("ship covers WIP on pushback and silent no-action watch wakes", () => {
    const ship = read("skills/ship/SKILL.md");
    expect(ship).toContain("### WIP on pushback");
    for (const needle of [
      "gh pr ready --undo",
      "WIP:",
      "gh pr ready",
      "watch_pull_request",
      "unwatch_pull_request",
      "still waiting",
    ]) {
      expect(ship, needle).toContain(needle);
    }
  });

  it("build and prove separate fix proof from permanent CI tests", () => {
    const build = read("skills/build/SKILL.md");
    const prove = read("skills/prove/SKILL.md");
    expect(build).toMatch(/throwaway repro/i);
    expect(build).toMatch(/permanent/i);
    expect(prove).toMatch(/throwaway repro/i);
    expect(prove).toMatch(/CI bar/i);
  });

  it("every skill keeps a crisp trigger description without disable-model-invocation", () => {
    const dirs = readdirSync(new URL("skills", root)).sort();
    expect(dirs).toContain("catch-up");
    for (const name of dirs) {
      const text = read(`skills/${name}/SKILL.md`);
      const fm = frontmatter(text);
      expect(Object.keys(fm).sort(), name).toEqual(["description", "name"]);
      expect(fm.name, name).toBe(name);
      const description = fm.description as string;
      expect(description.length, name).toBeGreaterThan(40);
      expect(description.length, name).toBeLessThanOrEqual(260);
      expect(description, name).toMatch(/\b(Trigger|Use)\b/);
    }
    const plugin = JSON.parse(read(".claude-plugin/plugin.json")) as { description: string };
    const market = JSON.parse(read(".claude-plugin/marketplace.json")) as {
      plugins: Array<{ description: string }>;
    };
    for (const name of dirs) {
      expect(plugin.description, `plugin.json lists ${name}`).toContain(name);
      expect(market.plugins[0]?.description, `marketplace.json lists ${name}`).toContain(name);
    }
  });
});
