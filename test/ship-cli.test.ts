import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { extractReceipts } from "../src/receipts/extract.js";
import { runShipCli, type ShipDeps } from "../src/ship/cli.js";

async function run(args: string[], cwd: string, env: Record<string, string> = {}, deps?: ShipDeps) {
  const out: string[] = [];
  const err: string[] = [];
  const io = { cwd, env, out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
  const code = await runShipCli(args, io, deps);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function dirWith(files: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "ms-ship-"));
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
  }
  return dir;
}

const timeoutReview = {
  reviewer: "codex exec (openai)",
  rounds: [{ reply: { kind: "timeout", seconds: 600 } }],
};

const body = {
  problem: "Save lost the last edit.",
  summary: "one-line fix",
  evidence: "see receipts",
  notTested: "Nothing left out.",
  mergeDanger: { door: "two-way", blastRadius: "the save button" },
  tryItYourself: ["`npm test -- save`"],
  reviews: [timeoutReview],
  risks: [],
  receipts: { head: "abc1234", claims: [], noVisibleChange: "logic only" },
};

describe("istack ship", () => {
  it("review: a timed-out reviewer prints not approved and exits 1", async () => {
    const dir = dirWith({ "review.json": timeoutReview });
    const result = await run(["review", "--from", "review.json"], dir);
    expect(result.code).toBe(1);
    expect(result.out).toContain("**not approved**");
    expect(result.out).toContain("## Open disputes");
  });

  it("review: --format json prints the ledger", async () => {
    const dir = dirWith({ "review.json": timeoutReview });
    const result = await run(["review", "--from", "review.json", "--format", "json"], dir);
    expect(JSON.parse(result.out)).toMatchObject({ verdict: "not-approved", state: "done" });
  });

  it("review: rejects a malformed input file with the field path", async () => {
    const dir = dirWith({
      "review.json": { reviewer: "x", rounds: [{ reply: { kind: "maybe" } }] },
    });
    const result = await run(["review", "--from", "review.json"], dir);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/rounds\.0\.reply/);
  });

  it("body: renders a PR body with a valid receipts block", async () => {
    const dir = dirWith({ "body.json": body });
    const result = await run(["body", "--from", "body.json"], dir);
    expect(result.code).toBe(0);
    expect(extractReceipts(result.out).ok).toBe(true);
    expect(result.out).toContain("**not approved**");
  });

  it("body: warns, without refusing, when the visible body is over 2,500 characters", async () => {
    const short = await run(["body", "--from", "body.json"], dirWith({ "body.json": body }));
    expect(short.code).toBe(0);
    expect(short.err).toBe("");
    const long = { ...body, evidence: "x".repeat(2600) };
    const result = await run(["body", "--from", "body.json"], dirWith({ "body.json": long }));
    expect(result.code).toBe(0);
    expect(result.err).toMatch(/warning: .*visible.* \d[\d,]* characters.*2,500/);
    expect(extractReceipts(result.out).ok).toBe(true);
  });

  it("body: refuses without the problem, naming the field", async () => {
    const { problem: _p, ...noProblem } = body;
    const result = await run(["body", "--from", "body.json"], dirWith({ "body.json": noProblem }));
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/problem/);
  });

  it("body: refuses without a door, naming the field", async () => {
    const dir = dirWith({ "body.json": { ...body, mergeDanger: { blastRadius: "x" } } });
    const result = await run(["body", "--from", "body.json"], dir);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/mergeDanger\.door/);
  });

  describe("body: before/after pictures", () => {
    const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
    const visual = (overrides: Record<string, unknown> = {}) => ({
      id: "C1",
      kind: "visual",
      statement: "Save is blue | and [bold]",
      surface: "/settings",
      before: { sha256: sha256("old"), file: "before.png" },
      after: { sha256: sha256("new"), file: "shots/after.png" },
      ...overrides,
    });
    const withClaims = (claims: unknown[], head = "abc1234", evidence = "It is blue now.") => ({
      ...body,
      evidence,
      receipts: { head, claims },
    });
    function pictureDir(input: unknown) {
      const dir = dirWith({ "body.json": input, "before.png": "old" });
      mkdirSync(join(dir, "shots"));
      writeFileSync(join(dir, "shots", "after.png"), "new");
      return dir;
    }

    it("puts the pair in Evidence by itself and prints the flags that upload it", async () => {
      const result = await run(["body", "--from", "body.json"], pictureDir(withClaims([visual()])));
      expect(result.err).toContain("--attach ./before.png --attach ./shots/after.png");
      expect(result.code).toBe(0);
      const evidence = result.out.split("## Evidence")[1]?.split("## Not tested")[0];
      expect(evidence).toContain(
        "| ![C1 before: Save is blue and bold](./before.png) | ![C1 after: Save is blue and bold](./shots/after.png) |",
      );
      const receipts = extractReceipts(result.out);
      expect(receipts.ok && receipts.receipts.claims[0]).toMatchObject({
        before: { sha256: sha256("old") },
      });
      expect(result.out).not.toContain('"file"');
    });

    it("does not repeat an uploaded pair the evidence already shows", async () => {
      const [b, a] = ["b", "a"].map((n) => `https://github.com/user-attachments/assets/${n}`);
      const claim = visual({
        before: { sha256: sha256("old"), url: b },
        after: { sha256: sha256("new"), url: a },
      });
      const dir = pictureDir(withClaims([claim], undefined, `![old](${b}) ![new](${a})`));
      const { out } = await run(["body", "--from", "body.json"], dir);
      expect(out.match(/!\[/g)).toHaveLength(2);
    });

    it("keeps the row whole when the claim id has a pipe", async () => {
      const dir = pictureDir(withClaims([visual({ id: "save|mobile" })]));
      const { code, out } = await run(["body", "--from", "body.json"], dir);
      expect(code).toBe(0);
      expect(out).toMatch(/^\| !\[save mobile before: [^|]+ \| !\[save mobile after: [^|]+ \|$/m);
    });

    it("shows a claim whose id Markdown would style", async () => {
      const dir = pictureDir(withClaims([visual({ id: "_mobile_" })]));
      expect((await run(["body", "--from", "body.json"], dir)).code).toBe(0);
    });

    it("adds the Markdown pair when the evidence only has a local <img>", async () => {
      const html =
        '<img alt="C1 before" src="./before.png"><img alt="C1 after" src="./shots/after.png">';
      const dir = pictureDir(withClaims([visual()], undefined, html));
      const { out } = await run(["body", "--from", "body.json"], dir);
      expect(out).toContain("](./shots/after.png)");
    });

    it("shows a committed picture whose path has parentheses", async () => {
      const url = "https://github.com/acme/app/blob/abc1234/app/(settings)/after.png?raw=true";
      const claim = visual({ before: "absent", after: { sha256: sha256("new"), url } });
      const { code, out } = await run(
        ["body", "--from", "body.json"],
        pictureDir(withClaims([claim])),
      );
      expect(code).toBe(0);
      expect(out).toContain(`](<${url}>)`);
    });

    it("says a brand-new screen has no before", async () => {
      const dir = pictureDir(withClaims([visual({ before: "absent" })]));
      const { out } = await run(["body", "--from", "body.json"], dir);
      expect(out).toContain("| New screen | ![C1 after");
    });

    it.each([
      [
        "a file that is no picture",
        { after: { sha256: sha256("new"), file: "body.json" } },
        /not a picture/,
      ],
      [
        "the same picture twice",
        { before: { sha256: sha256("new"), file: "shots/after.png" } },
        /same image/,
      ],
      ["a missing file", { after: { sha256: sha256("new"), file: "gone.png" } }, /no picture at/],
      ["the wrong file", { before: { sha256: sha256("other"), file: "before.png" } }, /hashes to/],
      ["no file or url", { after: { sha256: sha256("new") } }, /name the picture once/],
      [
        "an absolute path",
        { after: { sha256: sha256("new"), file: "/tmp/a.png" } },
        /relative path/,
      ],
      ["a flag as a path", { after: { sha256: sha256("new"), file: "--x.png" } }, /relative path/],
      ["shell in a path", { after: { sha256: sha256("new"), file: "a.png; ls" } }, /relative path/],
    ])("refuses %s and prints no body", async (_name, overrides, reason) => {
      const dir = pictureDir(withClaims([visual(overrides)]));
      const result = await run(["body", "--from", "body.json"], dir);
      expect(result).toMatchObject({ code: 1, out: "" });
      expect(result.err).toMatch(reason);
    });

    it("refuses when the evidence leaves a fold open that would hide the pair", async () => {
      const dir = pictureDir(withClaims([visual()], undefined, "<details><summary>x</summary>"));
      const result = await run(["body", "--from", "body.json"], dir);
      expect(result.code).toBe(1);
      expect(result.err).toMatch(/not shown/);
    });

    describe("in a repository", { timeout: 20_000 }, () => {
      function repo(changed: string, claims: unknown[], extra: Record<string, unknown> = {}) {
        const dir = pictureDir({});
        const git = (...args: string[]) =>
          execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.t", ...args], {
            cwd: dir,
            encoding: "utf8",
          }).trim();
        git("init", "-q", "-b", "main");
        writeFileSync(join(dir, "README.md"), "x");
        git("add", "README.md");
        git("commit", "-qm", "base");
        git("checkout", "-qb", "task");
        writeFileSync(join(dir, changed), "changed");
        git("add", changed);
        git("commit", "-qm", "change");
        const input = withClaims(claims, git("rev-parse", "HEAD"));
        writeFileSync(
          join(dir, "body.json"),
          JSON.stringify({ ...input, receipts: { ...input.receipts, ...extra } }),
        );
        return dir;
      }
      const render = (dir: string, ...flags: string[]) =>
        run(["body", "--from", "body.json", ...flags], dir);

      it("refuses a visible change with no pictures, and takes a pair or a reason", async () => {
        const refused = await render(repo("Save.tsx", []), "--base", "main");
        expect(refused).toMatchObject({ code: 1, out: "" });
        expect(refused.err).toMatch(/visible change in Save\.tsx/);
        expect((await render(repo("Save.tsx", [visual()]), "--base", "main")).code).toBe(0);
        const reason = { noVisibleChange: "a renamed prop" };
        expect((await render(repo("Save.tsx", [], reason), "--base", "main")).code).toBe(0);
        expect((await render(repo("save.ts", []), "--base", "main")).code).toBe(0);
      });

      it("refuses proof made on an older commit than the branch", async () => {
        const dir = repo("Save.tsx", []);
        const input = JSON.parse(readFileSync(join(dir, "body.json"), "utf8"));
        input.receipts.head = execFileSync("git", ["rev-parse", "main"], {
          cwd: dir,
          encoding: "utf8",
        }).trim();
        writeFileSync(join(dir, "body.json"), JSON.stringify(input));
        const result = await render(dir, "--base", "main");
        expect(result.code).toBe(1);
        expect(result.err).toMatch(/re-prove at the head/);
      });

      it("sees visible files outside the folder it runs in", async () => {
        const dir = repo("Save.tsx", []);
        execFileSync("git", ["config", "diff.relative", "true"], { cwd: dir });
        const result = await run(
          ["body", "--from", "../body.json", "--base", "main"],
          join(dir, "shots"),
        );
        expect(result.err).toMatch(/visible change in Save\.tsx/);
      });

      it("never skips the comparison quietly", async () => {
        const noBase = await render(repo("Save.tsx", []));
        expect(noBase.code).toBe(1);
        expect(noBase.err).toMatch(/pass --base/);
      });
    });
  });

  it("reviewer: finds codex on PATH for a non-openai builder, executing nothing", async () => {
    const bin = mkdtempSync(join(tmpdir(), "ms-bin-"));
    const marker = join(bin, "ran");
    writeFileSync(join(bin, "codex"), `#!/bin/sh\necho ran > ${marker}\n`);
    chmodSync(join(bin, "codex"), 0o755);
    const result = await run(["reviewer", "--builder", "anthropic"], bin, { PATH: bin });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ kind: "cross-provider", via: "codex exec" });
    expect(() => readFileSync(marker)).toThrow();
  });

  it("reviewer: takes delegate_task providers from the harness", async () => {
    const result = await run(
      ["reviewer", "--builder", "anthropic", "--delegate-task", "anthropic,openai"],
      tmpdir(),
      { PATH: "" },
    );
    expect(JSON.parse(result.out)).toMatchObject({ via: "delegate_task", provider: "openai" });
  });

  it("watch: prints the verdict and actions; exit codes 0 ready / 1 blocked / 3 waiting", async () => {
    const fixture = readFileSync(
      new URL("./fixtures/watch/pr-graphql.json", import.meta.url),
      "utf8",
    );
    const exec: ShipDeps["exec"] = async () => ({ code: 0, stdout: fixture, stderr: "" });
    const result = await run(["watch", "--repo", "acme/app", "--pr", "7"], tmpdir(), {}, { exec });
    expect(result.code).toBe(1);
    expect(result.out).toMatch(/^blocked/);
    expect(result.out).toContain("answer thread by review-bot");
  });

  it("watch: exits 2 when gh fails", async () => {
    const exec: ShipDeps["exec"] = async () => ({ code: 1, stdout: "", stderr: "no auth" });
    const result = await run(["watch", "--repo", "acme/app", "--pr", "7"], tmpdir(), {}, { exec });
    expect(result.code).toBe(2);
    expect(result.err).toMatch(/no auth/);
  });

  it("prints usage for an unknown command", async () => {
    const result = await run(["nope"], tmpdir());
    expect(result.code).toBe(2);
    expect(result.err).toMatch(/usage: istack ship/);
  });
});
