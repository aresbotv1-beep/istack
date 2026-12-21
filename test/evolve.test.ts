import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { loadScenarios } from "../src/evals/scenarios.js";
import { runEvolveCli } from "../src/evolve/cli.js";
import {
  BETTER,
  contextLine,
  decisions,
  evolve,
  evolveRepo,
  git,
  NARROW,
  NOTES_MD,
  PATTERNS,
  promptLine,
  proposal,
  SKILL_MD,
  treeState,
  WORSE,
} from "./fixtures/evolve/repo.js";

const better = proposal({ "SKILL.md": BETTER });

describe("istack evolve refuses before a proposer is paid for", () => {
  it("with fewer than 3 scenarios in a split, before any agent call", async () => {
    const dir = evolveRepo((files) => {
      delete files["evals/demo/holdout-3.yaml"];
    });
    const before = treeState(dir);
    const r = await evolve(dir, { propose: [better] });
    expect(r.code).toBe(1);
    expect(r.calls).toHaveLength(0);
    expect(decisions(dir)).toMatchObject([
      { decision: "refuse", reason: expect.stringMatching(/holdout has 2.*needs 3/) },
    ]);
    expect(r.last).toMatch(/refused.*holdout has 2/);
    expect(treeState(dir)).toEqual(before);
  });

  it.each([
    ["no degrade spec", undefined, /no degrade spec for demo/],
    ["a stale degrade spec", { removeSections: ["## Gone"] }, /does not apply.*## Gone/],
    ["a degrade spec that changes nothing", { removeLines: ["zebra"] }, /changes nothing/],
  ])("with %s, before any agent call", async (_name, spec, reason) => {
    const dir = evolveRepo((files) => {
      delete files["evals/degraded/demo-no-greeting.json"];
      if (spec)
        files["evals/degraded/demo.json"] = JSON.stringify({
          skill: "demo",
          description: "d",
          ...spec,
        });
    });
    const r = await evolve(dir, { propose: [better] });
    expect(r.code).toBe(1);
    expect(r.calls).toHaveLength(0);
    expect(decisions(dir)).toMatchObject([
      { decision: "refuse", reason: expect.stringMatching(reason) },
    ]);
  });

  it("when the degraded skill does not drop the keep score past the noise", async () => {
    const dir = evolveRepo((files) => {
      files["evals/degraded/demo-no-greeting.json"] = JSON.stringify({
        skill: "demo",
        description: "removes a line no test looks at",
        removeLines: ["Follow these rules"],
      });
    });
    const r = await evolve(dir, { propose: [better] });
    expect(r.code).toBe(1);
    expect(r.proposerInputs()).toHaveLength(0);
    expect(decisions(dir)).toMatchObject([
      { decision: "refuse", reason: expect.stringMatching(/cannot tell worse from better/) },
    ]);
  });

  it("when the keep score has no room above it", async () => {
    const dir = evolveRepo((files) => {
      files["skills/demo/SKILL.md"] = BETTER;
    });
    const r = await evolve(dir, { propose: [proposal({ "SKILL.md": SKILL_MD })] });
    expect(r.code).toBe(1);
    expect(r.proposerInputs()).toHaveLength(0);
    expect(decisions(dir)).toMatchObject([
      { baseline: "100", decision: "refuse", reason: expect.stringMatching(/no room/) },
    ]);
  });
});

describe("istack evolve decides on the candidate", () => {
  it("keeps a better one as exactly one commit of the skill's files", async () => {
    const dir = evolveRepo();
    const start = git(dir, "rev-parse", "HEAD").trim();
    const r = await evolve(dir, { propose: [better] });
    expect(r.code, r.text).toBe(0);
    expect(git(dir, "log", "--format=%s", `${start}..HEAD`).trim()).toBe(
      "evolve: keep demo (median 50 -> 100)",
    );
    expect(git(dir, "diff", "--name-only", start, "HEAD").trim()).toBe("skills/demo/SKILL.md");
    expect(treeState(dir)).toMatchObject({ status: "", files: { "SKILL.md": BETTER } });
    expect(decisions(dir).map((d) => d.decision)).toEqual(["revert", "keep"]);
    expect(r.last).toMatch(/kept.*median 50 -> 100/);
    // 9 base, 9 degraded, 3 pick, 9 candidate, 18 held-back, 9 confirm: nothing is paid twice.
    expect(r.evalCalls()).toBe(57);
    expect(r.text).toContain("spend: $0.62 of $5.00");
  });

  it.each([
    ["a worse one", WORSE, /no gain beyond noise/],
    ["one that wins on keep and drops on holdout", NARROW, /held-back.*0 .*base.*50/],
  ])("reverts %s with the tree identical", async (_name, text, reason) => {
    const dir = evolveRepo();
    const before = treeState(dir);
    const r = await evolve(dir, { propose: [proposal({ "SKILL.md": text })] });
    expect(r.code).toBe(1);
    expect(treeState(dir)).toEqual(before);
    expect(decisions(dir).at(-1)).toMatchObject({
      decision: "revert",
      reason: expect.stringMatching(reason),
    });
    expect(r.last).toMatch(/nothing kept/);
  });

  it("logs KEEP_BASE when the proposer has nothing better", async () => {
    const dir = evolveRepo();
    const before = treeState(dir);
    const r = await evolve(dir, { propose: ["KEEP_BASE\nThe skill is fine."] });
    expect(r.code).toBe(1);
    expect(r.proposerInputs()).toHaveLength(1);
    expect(decisions(dir)).toMatchObject([
      { decision: "revert" },
      { decision: "revert", reason: expect.stringMatching(/^KEEP_BASE/) },
    ]);
    expect(treeState(dir)).toEqual(before);
  });

  it("never keeps on a measurement with a failed agent call", async () => {
    const dir = evolveRepo();
    const before = treeState(dir);
    const r = await evolve(dir, {
      propose: [better],
      onCall: (_request, n) => (n === 30 ? { kind: "error", message: "signed out" } : undefined),
    });
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(30);
    expect(r.last).toMatch(/could not finish.*signed out/);
    expect(decisions(dir).at(-1)).toMatchObject({ candidate: "-", decision: "revert" });
    expect(treeState(dir)).toEqual(before);
  });
});

describe("istack evolve --budget", () => {
  it.each([
    ["while measuring the current skill", 0.08],
    ["before the proposer", 0.26],
    ["while measuring the candidate", 0.45],
  ])("stops %s with the tree identical", async (_name, budget) => {
    const dir = evolveRepo();
    const before = treeState(dir);
    const r = await evolve(dir, { propose: [better] }, ["--budget", String(budget)]);
    expect(r.code).toBe(1);
    expect(r.last).toMatch(/stopped at the budget/);
    const last = decisions(dir).at(-1);
    expect(last?.reason).toMatch(/^budget: /);
    expect(last?.reason).not.toMatch(/incomplete/);
    expect(r.evalCalls() * 0.01 + r.proposerInputs().length * 0.05).toBeLessThanOrEqual(budget);
    expect(treeState(dir)).toEqual(before);
  });

  it("reserves what calls really cost, not the flat guess", async () => {
    // The whole run costs $0.62. A flat $0.06 reserved per call would stop it five calls early.
    const r = await evolve(evolveRepo(), { propose: [better] }, ["--budget", "0.62"]);
    expect(r.code, r.text).toBe(0);
  });

  it("reserves the proposer from measured prices too", async () => {
    // $0.058 in all; the flat $0.06 for the proposer alone would stop it at $0.021.
    const script = { propose: [better], evalCost: 0.001, proposerCost: 0.001 };
    const r = await evolve(evolveRepo(), script, ["--budget", "0.07"]);
    expect(r.code, r.text).toBe(0);
  });
});

describe("istack evolve checks the proposal", () => {
  const renamed = proposal({ "SKILL.md": BETTER.replace("name: demo", "name: other") });

  it("retries an invalid one once with the error, then counts it as KEEP_BASE", async () => {
    const dir = evolveRepo();
    const before = treeState(dir);
    const r = await evolve(dir, { propose: [renamed] });
    expect(r.code).toBe(1);
    expect(r.proposerInputs()).toHaveLength(2);
    expect(r.proposerInputs()[0]).not.toMatch(/frontmatter name changed/);
    expect(r.proposerInputs()[1]).toMatch(/frontmatter name changed/);
    expect(decisions(dir).at(-1)).toMatchObject({
      decision: "revert",
      reason: expect.stringMatching(/^KEEP_BASE.*frontmatter name changed/),
    });
    expect(treeState(dir)).toEqual(before);
  });

  it("uses a valid retry", async () => {
    const r = await evolve(evolveRepo(), { propose: [renamed, better] });
    expect(r.code, r.text).toBe(0);
  });

  it("shows the proposer no pattern and nothing from keep or holdout, retry included", async () => {
    // The first reply copies a keep line, so the retry's error is about text the proposer must
    // not be shown.
    const leaky = proposal({ "SKILL.md": `${SKILL_MD}- ${promptLine("keep-2")}\n` });
    const r = await evolve(evolveRepo(), { propose: [leaky, better] });
    const inputs = r.proposerInputs();
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toMatch(/turned down: it copies a line/);
    for (const input of inputs) {
      for (const pattern of PATTERNS) expect(input).not.toContain(pattern);
      expect(input).not.toMatch(/none found|missing \//);
      for (const split of ["keep", "holdout"])
        for (const n of [1, 2, 3]) {
          const id = `${split}-${n}`;
          for (const text of [id, promptLine(id), contextLine(id)])
            expect(input).not.toContain(text);
        }
      // What it does get: the skill, the pick scenarios, replies, scores and failed criteria.
      expect(input).toContain("Always sign the reply.");
      expect(input).toContain(promptLine("pick-1"));
      expect(input).toContain(contextLine("pick-3"));
      expect(input).toContain("The crane is fixed on Tuesday.");
      expect(input).toMatch(/dates: The reply says when it was written\./);
      expect(input).not.toMatch(/greets: /);
    }
  });
});

it("the real plan tests give the proposer no hidden test line through a criterion's why", () => {
  const all = loadScenarios(process.cwd(), "plan").scenarios;
  const hidden = all
    .filter((s) => s.split !== "pick")
    .flatMap((s) => [s.prompt, ...s.context.map((f) => f.text)])
    .flatMap((text) => text.split("\n").map((line) => line.trim()))
    .filter((line) => line.length >= 20);
  const whys = all.filter((s) => s.split === "pick").flatMap((s) => s.criteria.map((c) => c.why));
  expect(whys.length).toBeGreaterThan(0);
  expect(hidden.length).toBeGreaterThan(0);
  expect(whys.filter((why) => hidden.some((line) => why.includes(line)))).toEqual([]);
  // A regex in a why would hand over a pattern; plain words are what a why is for.
  expect(whys.filter((why) => /\\[bdswBDSW]|\(\?|\[\^/.test(why))).toEqual([]);
});

describe("istack evolve writes only at the keep", () => {
  /** Git runs this one hook for every ref update, however the commit was made. */
  const onRefUpdate = (dir: string, state: string, script: string) => {
    const hook = join(dir, ".git/hooks/reference-transaction");
    writeFileSync(hook, `#!/bin/sh\n[ "$1" = ${state} ] || exit 0\n${script}\n`);
    chmodSync(hook, 0o755);
  };

  it("changes nothing when git refuses the commit, and logs no keep", async () => {
    const dir = evolveRepo();
    onRefUpdate(dir, "prepared", "echo 'hook says no' >&2\nexit 1");
    const before = treeState(dir);
    const r = await evolve(dir, { propose: [better] });
    expect(r.code).toBe(2);
    expect(r.last).toMatch(/not committed.*hook says no/);
    expect(treeState(dir)).toEqual(before);
    expect(decisions(dir).map((d) => d.decision)).toEqual(["revert", "revert"]);
  });

  it("commits exactly what was measured, whatever commit hooks or filters would change", async () => {
    const dir = evolveRepo((files) => {
      files[".gitattributes"] = "skills/demo/SKILL.md filter=swap\n";
    });
    git(dir, "config", "filter.swap.clean", "sed 's/add the date/add the calendar/'");
    for (const name of ["pre-commit", "commit-msg", "prepare-commit-msg"]) {
      const hook = join(dir, ".git/hooks", name);
      writeFileSync(hook, "#!/bin/sh\necho extra > extra.txt\ngit add extra.txt\nexit 1\n");
      chmodSync(hook, 0o755);
    }
    const start = treeState(dir).head;
    const r = await evolve(dir, { propose: [better] });
    expect(r.code, r.text).toBe(0);
    expect(git(dir, "show", "HEAD:skills/demo/SKILL.md")).toBe(BETTER);
    expect(git(dir, "diff", "--name-only", start, "HEAD").trim()).toBe("skills/demo/SKILL.md");
    expect(existsSync(join(dir, "extra.txt"))).toBe(false);
    expect(r.text).toMatch(/hooks did not run/);
  });

  it("finishes the keep when Ctrl-C lands during the commit", async () => {
    const dir = evolveRepo();
    onRefUpdate(dir, "committed", `kill -INT ${process.pid}`);
    const r = await evolve(dir, { propose: [better] });
    expect(r.code, r.text).toBe(0);
    expect(treeState(dir)).toMatchObject({ status: "", files: { "SKILL.md": BETTER } });
  });

  it("leaves an edit saved during the commit, and says so", async () => {
    const dir = evolveRepo();
    onRefUpdate(dir, "committed", "echo '- mine' >> skills/demo/SKILL.md");
    const r = await evolve(dir, { propose: [better] });
    expect(r.code, r.text).toBe(0);
    expect(git(dir, "show", "HEAD:skills/demo/SKILL.md")).toBe(BETTER);
    expect(readFileSync(join(dir, "skills/demo/SKILL.md"), "utf8")).toBe(`${SKILL_MD}- mine\n`);
    expect(r.text).toMatch(/SKILL\.md was edited.*left as it is/);
  });

  it.each([
    [
      "HEAD moved",
      (dir: string) => git(dir, "commit", "-q", "--allow-empty", "-m", "someone else"),
      /HEAD moved/,
    ],
    [
      "the branch was switched",
      (dir: string) => git(dir, "switch", "-q", "-c", "other-task"),
      /branch was switched/,
    ],
    [
      "the skill was edited",
      (dir: string) => appendFileSync(join(dir, "skills/demo/notes.md"), "- a new rule\n"),
      /notes\.md changed/,
    ],
    [
      "a rule was staged",
      (dir: string) => {
        appendFileSync(join(dir, "skills/demo/notes.md"), "- a staged rule\n");
        git(dir, "add", "skills/demo/notes.md");
        writeFileSync(join(dir, "skills/demo/notes.md"), NOTES_MD);
      },
      /notes\.md changed/,
    ],
    [
      "a test was edited",
      (dir: string) => appendFileSync(join(dir, "evals/demo/keep-1.yaml"), "# edited\n"),
      /keep-1\.yaml changed/,
    ],
  ])("refuses to write when %s during the run", async (_name, meddle, reason) => {
    const dir = evolveRepo();
    const r = await evolve(dir, {
      propose: [better],
      onCall: (_request, n) => {
        if (n === 58) meddle(dir);
        return undefined;
      },
    });
    expect(r.code).toBe(2);
    expect(r.last).toMatch(reason);
    expect(readFileSync(join(dir, "skills/demo/SKILL.md"), "utf8")).toBe(SKILL_MD);
    expect(git(dir, "log", "--all", "--format=%s")).not.toMatch(/evolve:/);
  });

  it("stops when a test is edited during the very first measurement", async () => {
    const dir = evolveRepo();
    const r = await evolve(dir, {
      propose: [better],
      onCall: (_request, n) => {
        if (n === 1) appendFileSync(join(dir, "evals/demo/keep-1.yaml"), "# edited\n");
        return undefined;
      },
    });
    expect(r.code).toBe(2);
    expect(r.last).toMatch(/keep-1\.yaml changed/);
    expect(git(dir, "log", "--format=%s")).not.toMatch(/evolve:/);
    expect(readFileSync(join(dir, "evals/demo/keep-1.yaml"), "utf8")).toMatch(/# edited/);
  });

  it("keeps through someone's staged edit elsewhere, and leaves that edit staged", async () => {
    const dir = evolveRepo();
    const r = await evolve(dir, {
      propose: [better],
      onCall: (_request, n) => {
        if (n === 58) {
          appendFileSync(join(dir, "README.md"), "mine\n");
          git(dir, "add", "README.md");
        }
        return undefined;
      },
    });
    expect(r.code, r.text).toBe(0);
    expect(git(dir, "show", "--name-only", "--format=", "HEAD").trim()).toBe(
      "skills/demo/SKILL.md",
    );
    expect(git(dir, "diff", "--cached", "--name-only").trim()).toBe("README.md");
  });

  it("says the win was kept when only the log can't be written", async () => {
    const dir = evolveRepo();
    const log = join(dir, ".artifacts/evolve/demo/decision.tsv");
    const r = await evolve(dir, {
      propose: [better],
      onCall: (_request, n) => {
        if (n === 58) {
          renameSync(log, `${log}.old`);
          mkdirSync(log);
        }
        return undefined;
      },
    });
    expect(r.code).toBe(0);
    expect(r.last).toMatch(/kept in .*median 50 -> 100.*row in the log could not be written/);
  });
});

describe("istack evolve arguments", () => {
  it.each([
    [[], /usage: istack evolve/],
    [["../demo"], /skill name/],
    [["nope"], /no skill at/],
    [["demo", "--runs", "2"], /--runs/],
    [["demo", "--budget", "0"], /--budget/],
    [["demo", "--runner", "gemini"], /--runner/],
    [["demo", "--log", "decision.tsv"], /not git-ignored/],
  ])("exits 2 on %j without calling an agent", async (args, message) => {
    const dir = evolveRepo();
    const lines: string[] = [];
    const io = { cwd: dir, out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
    const runner = () => {
      throw new Error("no runner should be built");
    };
    expect(await runEvolveCli(args, io, { runner })).toBe(2);
    expect(lines.join("\n")).toMatch(message);
    expect(existsSync(join(dir, "decision.tsv"))).toBe(false);
  });

  it.each([
    ["a link to a tracked file", "README.md", ".artifacts/link.tsv"],
    ["a path below a file", "README.md", "README.md/decision.tsv"],
    ["a folder that is a link into the repo", "skills", ".artifacts/link.tsv/decision.tsv"],
  ])("refuses to log through %s", async (_name, target, log) => {
    const dir = evolveRepo();
    mkdirSync(join(dir, ".artifacts"));
    symlinkSync(join(dir, target), join(dir, ".artifacts/link.tsv"));
    const before = treeState(dir);
    const r = await evolve(dir, { propose: [better] }, ["--log", log]);
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(0);
    expect(treeState(dir)).toEqual(before);
  });

  it("needs a clean tree", async () => {
    const dir = evolveRepo();
    writeFileSync(join(dir, "stray.txt"), "x");
    const r = await evolve(dir, { propose: [better] });
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(0);
    expect(r.last).toMatch(/clean tree/);
  });

  it("asks for the model the skill's baseline was made with", async () => {
    const plan = JSON.parse(readFileSync("evals/baselines/plan.json", "utf8"));
    const dir = evolveRepo((files) => {
      files["evals/baselines/demo.json"] = JSON.stringify({ ...plan, skill: "demo" });
    });
    const asked: unknown[] = [];
    const io = { cwd: dir, out: () => {}, err: () => {} };
    await runEvolveCli(["demo"], io, {
      runner: (spec) => {
        asked.push(spec);
        throw new Error("stop here");
      },
    });
    expect(asked).toEqual([{ runner: "claude", model: plan.producedBy.model }]);
  });

  it("is routed by the istack command", async () => {
    const err: string[] = [];
    const io = { cwd: evolveRepo(), out: () => {}, err: (l: string) => err.push(l) };
    expect(await runCli(["evolve"], io)).toBe(2);
    expect(err.join("\n")).toMatch(/^usage: istack evolve/m);
    err.length = 0;
    await runCli([], io);
    expect(err.join("\n")).toContain("istack evolve <skill>");
  });
});
