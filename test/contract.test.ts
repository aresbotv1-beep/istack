import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import vitestConfig from "../vitest.config.js";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

describe("agent copies of the repo are never checked as if they were the repo", () => {
  it("vitest skips .claude/ (agent worktrees live in .claude/worktrees)", () => {
    expect(vitestConfig.test?.exclude).toContain(".claude/**");
  });

  it("biome skips .claude/, so a nested biome.json there cannot stop lint", () => {
    const biome = JSON.parse(read("biome.json"));
    expect(biome.files.includes).toContain("!.claude");
  });
});

describe("AGENTS.md", () => {
  it("counts a check only by its exit code", () => {
    expect(read("AGENTS.md")).toMatch(
      /A check passes only when its exit code is 0, shown with the run\. Blank output is not a pass\./,
    );
  });
});

describe("shared machines (MG-5): heavy work queues, demo servers carry an expiry", () => {
  it("AGENTS.md has the law: machine check, heavy, serve with an expiry, production build, stop, outside the sandbox", () => {
    const agents = read("AGENTS.md");
    const law = agents.slice(agents.indexOf("## Laws")).replace(/\s+/g, " ");
    expect(law).toMatch(/`istack machine check`/);
    expect(law).toMatch(/`istack heavy`/);
    expect(law).toMatch(/`istack serve`[^.]*expiry/);
    expect(law).toMatch(/production build/);
    expect(law).toMatch(/[Ss]top (your|the) server/);
    expect(law).toMatch(/outside the agent sandbox/);
  });

  for (const skill of ["build", "prove"]) {
    it(`skills/${skill} shows the exact commands, a production demo with a TTL, and the sandbox rule`, () => {
      const text = read(`skills/${skill}/SKILL.md`).replace(/[ \t]*\n[ \t]*/g, " ");
      expect(text).toMatch(/istack machine check/);
      expect(text).toMatch(/istack heavy -- npm/);
      expect(text).toMatch(/istack serve --lease web --ttl \d+[mhd] --name \S+ -- npm run start/);
      expect(text).toMatch(/istack heavy -- npm run build/);
      expect(text).toMatch(/istack serve stop/);
      expect(text).toMatch(/never `next dev`/);
      expect(text).toMatch(/outside the agent sandbox/);
      expect(text).toMatch(/\b75\b/);
    });
  }

  it("prove keeps heavy outside prove run, so the receipt's command is one CI can replay", () => {
    for (const skill of ["build", "prove"]) {
      expect(read(`skills/${skill}/SKILL.md`)).not.toMatch(/prove run -- istack heavy/);
    }
    expect(read("skills/prove/SKILL.md")).toMatch(/istack heavy -- istack prove run -- npm test/);
  });

  it("prove passes an orphaned stop on instead of killing by hand", () => {
    expect(read("skills/prove/SKILL.md")).toMatch(/orphaned[^\n]*never kill it by hand/);
  });

  it("prove checks the machine before it captures pictures", () => {
    const prove = read("skills/prove/SKILL.md");
    const pictures = prove.slice(prove.indexOf("## 2. Pictures"), prove.indexOf("## 3."));
    expect(pictures.indexOf("istack machine check")).toBeGreaterThan(-1);
    expect(pictures.indexOf("istack machine check")).toBeLessThan(
      pictures.indexOf("istack prove capture"),
    );
  });

  it("prove captures the port the lease gave, through istack heavy", () => {
    const prove = read("skills/prove/SKILL.md");
    const pictures = prove.slice(prove.indexOf("## 2. Pictures"), prove.indexOf("## 3."));
    expect(pictures).not.toMatch(/localhost:3000/);
    expect(pictures).toMatch(/istack serve list --json/);
    expect(pictures).toMatch(
      /istack heavy -- istack prove capture --url "http:\/\/localhost:\$PORT\//,
    );
    expect(pictures).not.toMatch(/^istack prove capture/m);
  });

  it("README has a Shared machines section with the commands and the per-machine config", () => {
    const readme = read("README.md");
    expect(readme).toMatch(/^## Shared machines$/m);
    const section = readme.slice(readme.indexOf("## Shared machines"));
    for (const word of [
      "istack machine check",
      "istack heavy",
      "istack serve",
      "~/.istack/machine.yaml",
    ])
      expect(section).toContain(word);
  });
});

describe("build skill, spec runs", () => {
  it("has each ticket attacked by a reviewer before it merges into the integration branch", () => {
    const build = read("skills/build/SKILL.md");
    expect(build).toMatch(/\*\*Attack each ticket before it merges in\.\*\*/);
    expect(build).toMatch(/hostile input/);
  });
});

describe("npm test runs inside a sandbox that cannot launch a browser", () => {
  it("leaves the Chromium tests to npm run test:browser", async () => {
    expect(vitestConfig.test?.exclude).toContain("test/browser/**");
    const pkg = JSON.parse(read("package.json"));
    expect(pkg.scripts["test:browser"]).toBe("vitest run --config vitest.browser.config.ts");
    const browser = (await import("../vitest.browser.config.js")).default;
    expect(browser.test?.include).toEqual(["test/browser/**/*.test.ts"]);
  });

  it("never collects test files from .artifacts/ (evidence copies live there)", () => {
    expect(vitestConfig.test?.exclude).toContain(".artifacts/**");
  });
});

describe("groundbreak hunt", () => {
  it("verifies a claim about a tool against the version installed here", () => {
    const hunt = read("skills/groundbreak/hunt.md");
    expect(hunt).toMatch(/checked against the version installed here/);
    expect(hunt).toMatch(/--version/);
  });
});
