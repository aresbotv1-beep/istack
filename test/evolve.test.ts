import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import type { AgentRunner } from "../src/evals/agents.js";
import { loadScenarios } from "../src/evals/scenarios.js";
import { runEvolveCli } from "../src/evolve/cli.js";
import {
  BETTER,
  CRANE,
  contextLine,
  decisions,
  evolve,
  evolveRepo,
  git,
  keptBranch,
  ledger,
  NARROW,
  PATTERNS,
  promptLine,
  proposal,
  rejected,
  type Script,
  SKILL_MD,
  scripted,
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
  it("keeps a better one as exactly one commit on a new branch, the checkout untouched", async () => {
    const dir = evolveRepo();
    const before = treeState(dir);
    const r = await evolve(dir, { propose: [better] });
    expect(r.code, r.text).toBe(0);
    const branch = keptBranch(dir);
    expect(git(dir, "log", "--format=%s", `HEAD..${branch}`).trim()).toBe(
      "evolve: keep demo (median 50 -> 100)",
    );
    expect(git(dir, "diff", "--name-only", "HEAD", branch).trim()).toBe("skills/demo/SKILL.md");
    expect(git(dir, "show", `${branch}:skills/demo/SKILL.md`)).toBe(BETTER);
    expect(git(dir, "ls-tree", branch, "skills/demo/SKILL.md")).toMatch(/^100644 /);
    expect(treeState(dir)).toEqual(before);
    expect(decisions(dir).map((d) => d.decision)).toEqual(["revert", "keep"]);
    expect(r.last).toMatch(/kept on branch evolve-demo-\w+ \(median 50 -> 100\)/);
    // 9 base, 9 degraded, 3 pick each for the base, the candidate and the composed version, then
    // 9 keep, 18 held-back and 9 confirm for the composed one: nothing is paid twice.
    expect(r.evalCalls()).toBe(63);
    expect(r.text).toContain("spend: $0.78 of $5.00");
  });

  describe("tells whether a kept edit breaks the degrade spec the next run needs", () => {
    const renamed = BETTER.replace("## Greeting", "## Opening");
    const onCall = (request: { scenarioId: string; system: string }) =>
      !request.scenarioId.startsWith("(") && request.system.includes("## Opening")
        ? { kind: "text" as const, text: "Hello there. Dated 2026, zone UTC.", costUsd: 0.01 }
        : undefined;

    it("when its heading is gone", async () => {
      const r = await evolve(evolveRepo(), {
        propose: [proposal({ "SKILL.md": renamed })],
        onCall,
      });
      expect(r.code, r.text).toBe(0);
      expect(r.text).toMatch(/evals\/degraded\/\S+\.json does not apply.*## Greeting.*next run/);
    });

    it("when its line pattern finds nothing any more", async () => {
      const dir = evolveRepo((files) => {
        files["evals/degraded/demo-no-greeting.json"] = JSON.stringify({
          skill: "demo",
          description: "removes the greeting rule by its line",
          removeLines: ["Always greet"],
        });
      });
      const text = renamed.replace("Always greet the owner", "Open with a welcome");
      const r = await evolve(dir, { propose: [proposal({ "SKILL.md": text })], onCall });
      expect(r.code, r.text).toBe(0);
      expect(r.text).toMatch(/demo-no-greeting\.json changes nothing in demo.*next run/);
    });

    it("and says nothing when it still works", async () => {
      const r = await evolve(evolveRepo(), { propose: [better] });
      expect(r.code, r.text).toBe(0);
      expect(r.text).not.toMatch(/next run/);
    });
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
    expect(r.proposerInputs()).toHaveLength(2);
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
      // Two in a row: a single failure is tried again.
      onCall: (_request, n) =>
        n === 34 || n === 35 ? { kind: "error", message: "signed out" } : undefined,
    });
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(35);
    expect(r.last).toMatch(/could not finish.*signed out/);
    expect(decisions(dir).at(-1)).toMatchObject({ candidate: "-", decision: "revert" });
    expect(treeState(dir)).toEqual(before);
  });
});

describe("istack evolve and guards, the checks that can only refuse", () => {
  const BOAST = "The finest crane there is.";
  const guarded = () =>
    evolveRepo((files) => {
      for (const [path, text] of Object.entries(files))
        if (path.startsWith("evals/demo/"))
          files[path] =
            `${text}  - { id: no-boast, kind: excludes, guard: true, why: It does not boast., any: ['finest crane'] }\n`;
    });
  /** The replies the composed version would give, plus the boast where `when` says so. */
  const boasting = (
    when: (split: string, nth: number) => boolean,
    dated = true,
  ): Script["onCall"] =>
    (() => {
      const seen: Record<string, number> = {};
      return (request) => {
        const split = request.scenarioId.split("-")[0] as string;
        if (request.system.includes("Always add the date") !== dated) return undefined;
        if (!/^(pick|keep|holdout)-/.test(request.scenarioId)) return undefined;
        if (!request.system.includes("Always greet")) return undefined;
        seen[split] = (seen[split] ?? 0) + 1;
        if (!when(split, seen[split] as number)) return undefined;
        const text = ["Hello there.", BOAST, ...(dated ? ["Dated 2026, zone UTC."] : [])];
        return { kind: "text", text: [...text, "Signed by Demo."].join("\n"), costUsd: 0.01 };
      };
    })();

  it("refuses a better score that fails one more often, before paying for the held-back tests", async () => {
    const dir = guarded();
    const r = await evolve(dir, {
      propose: [better],
      onCall: boasting((s, n) => s === "keep" && n === 1),
    });
    expect(r.code).toBe(1);
    expect(keptBranch(dir)).toBe("");
    expect(decisions(dir).at(-1)).toMatchObject({
      decision: "revert",
      reason: expect.stringMatching(/no-boast failed in 1 of 9 replies, against 0 of 9/),
    });
    expect(r.calls.some((c) => c.scenarioId.startsWith("holdout"))).toBe(false);
  });

  it("refuses one that fails only on the held-back tests", async () => {
    const dir = guarded();
    const r = await evolve(dir, {
      propose: [better],
      onCall: boasting((s, n) => s === "holdout" && n === 9),
    });
    expect(r.code).toBe(1);
    expect(decisions(dir).at(-1)?.reason).toMatch(/no-boast failed in 1 of 9/);
  });

  it("refuses one that fails only in the confirm run", async () => {
    const dir = guarded();
    const r = await evolve(dir, {
      propose: [better],
      onCall: boasting((s, n) => s === "keep" && n === 10),
    });
    expect(r.code).toBe(1);
    expect(keptBranch(dir)).toBe("");
    expect(r.last).toMatch(/no-boast failed in 1 of 9/);
  });

  it.each([
    ["keep", 1],
    ["holdout", 9],
    ["keep", 10],
  ])("never tells the next run's proposers which one failed (%s, reply %i)", async (split, nth) => {
    const dir = guarded();
    await evolve(dir, {
      propose: [better],
      onCall: boasting((s, n) => s === split && n === nth),
    });
    expect(decisions(dir).at(-1)?.reason).toContain("no-boast failed");
    const logged = rejected(dir);
    expect(logged.length).toBeGreaterThan(0);
    expect(JSON.stringify(logged)).not.toMatch(/no-boast|of 9 replies/);
    expect(JSON.stringify(logged)).toContain("a check that can only refuse");
  });

  it("gives an edit no points for a guard only the current skill fails", async () => {
    const dir = guarded();
    const r = await evolve(dir, {
      propose: [proposal({ "SKILL.md": CRANE })],
      onCall: (request, n) =>
        request.system.includes("owns the crane")
          ? undefined
          : boasting((s) => s === "keep", false)?.(request, n),
    });
    expect(r.code).toBe(1);
    expect(decisions(dir).at(-1)).toMatchObject({
      baseline: "50",
      candidate: "50",
      reason: expect.stringMatching(/no gain beyond noise/),
    });
  });

  it("keeps a better one that fails a guard no more often", async () => {
    const r = await evolve(guarded(), { propose: [better] });
    expect(r.code, r.text).toBe(0);
  });
});

describe("istack evolve --budget", () => {
  it.each([
    ["while measuring the current skill", 0.08],
    ["before the proposer", 0.26],
    ["before the composer", 0.45],
    ["while measuring the composed version", 0.5],
    ["on the held-back tests", 0.6],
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

  it("keeps nothing when the very last call passes the budget", async () => {
    const dir = evolveRepo();
    let confirming = 0;
    const r = await evolve(
      dir,
      {
        propose: [better],
        onCall: (request) => {
          const last = request.scenarioId === "keep-3" && request.system.includes("add the date");
          if (!last || ++confirming < 6) return undefined;
          return { kind: "text", text: "Hello there. Dated 2026, zone UTC.", costUsd: 0.5 };
        },
      },
      ["--budget", "0.9"],
    );
    expect(confirming).toBe(6);
    expect(r.code).toBe(1);
    expect(r.last).toMatch(/stopped at the budget, nothing kept: .*last call cost \$0\.50/);
    expect(keptBranch(dir)).toBe("");
    expect(decisions(dir).at(-1)?.decision).toBe("revert");
  });

  it("reserves what calls really cost, not the flat guess", async () => {
    // The whole run costs $0.78. A flat $0.06 reserved per call would stop it four calls early.
    const r = await evolve(evolveRepo(), { propose: [better] }, ["--budget", "0.79"]);
    expect(r.code, r.text).toBe(0);
  });

  it("keeps the flat price for a runner that reports no cost", async () => {
    const agent = scripted({ propose: [better] });
    const runner: AgentRunner = {
      ...agent.runner,
      run: async (request) => ({ ...(await agent.runner.run(request)), costUsd: undefined }),
    };
    const dir = evolveRepo();
    const io = { cwd: dir, out: () => {}, err: () => {} };
    expect(await runEvolveCli(["demo", "--budget", "8"], io, { runner: () => runner })).toBe(0);
    expect(ledger(dir)).toMatchObject({ costSource: "estimated", problem: null });
    expect(ledger(dir).stages.keep.usd).toBeCloseTo(36 * 0.06, 6);
  });

  it("says up front what a runner without prices needs, and refuses a budget no win fits in", async () => {
    const agent = scripted({ propose: [better] });
    const runner: AgentRunner = { ...agent.runner, reportsCost: false };
    const run = async (budget: string) => {
      const lines: string[] = [];
      const io = { cwd: evolveRepo(), out: (l: string) => lines.push(l), err: () => {} };
      const args = ["demo", "--budget", budget];
      return {
        code: await runEvolveCli(args, io, { runner: () => runner }),
        text: lines.join("\n"),
      };
    };
    // A win takes at least 63 eval calls here: 36 on keep, 18 held back, 9 on pick.
    const short = await run("3.77");
    expect(short.code).toBe(1);
    expect(short.text).toMatch(/refused: .*at least 63 eval calls at \$0\.06.*\$3\.78.*--budget/);
    expect(agent.calls).toHaveLength(0);
    expect((await run("8")).text).toMatch(/at least 63 eval calls at \$0\.06/);
  });

  it("reserves the proposer from measured prices too", async () => {
    // $0.066 in all; the flat $0.06 for the proposer alone would stop it at $0.021.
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
    expect(r.inputs("INV")).toHaveLength(2);
    expect(r.inputs("INV")[0]).not.toMatch(/frontmatter name changed/);
    expect(r.inputs("INV")[1]).toMatch(/frontmatter name changed/);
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
    const inputs = r.inputs("INV");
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

describe("istack evolve never touches the checkout", () => {
  /** Git runs this one hook for every ref update, however the commit was made. */
  const onRefUpdate = (dir: string, state: string, script: string) => {
    const hook = join(dir, ".git/hooks/reference-transaction");
    writeFileSync(hook, `#!/bin/sh\n[ "$1" = ${state} ] || exit 0\n${script}\n`);
    chmodSync(hook, 0o755);
  };

  it("logs no keep when git refuses the branch, and names the commit so the win isn't lost", async () => {
    const dir = evolveRepo();
    onRefUpdate(dir, "prepared", "echo 'hook says no' >&2\nexit 1");
    const before = treeState(dir);
    const r = await evolve(dir, { propose: [better] });
    expect(r.code).toBe(2);
    expect(r.last).toMatch(/hook says no/);
    const commit = /git branch \S+ ([0-9a-f]{40})/.exec(r.last)?.[1] as string;
    expect(git(dir, "show", `${commit}:skills/demo/SKILL.md`)).toBe(BETTER);
    expect(treeState(dir)).toEqual(before);
    expect(git(dir, "branch", "--list", "evolve-*")).toBe("");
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
    const before = treeState(dir);
    const r = await evolve(dir, { propose: [better] });
    expect(r.code, r.text).toBe(0);
    expect(git(dir, "show", `${keptBranch(dir)}:skills/demo/SKILL.md`)).toBe(BETTER);
    expect(treeState(dir)).toEqual(before);
    expect(r.text).toMatch(/hooks did not run/);
  });

  it("measures the committed skill, not what a filter makes of it on disk", async () => {
    const notes = "skills/demo/notes.md";
    const dir = evolveRepo((files) => {
      files[".gitattributes"] = `${notes} filter=local\n`;
    });
    git(dir, "config", "filter.local.smudge", "sed 's/on a phone/on a big screen/'");
    git(dir, "config", "filter.local.clean", "sed 's/on a big screen/on a phone/'");
    unlinkSync(join(dir, notes));
    git(dir, "checkout", "--", notes);
    expect(readFileSync(join(dir, notes), "utf8")).toContain("on a big screen");
    const r = await evolve(dir, { propose: [better] });
    expect(r.code, r.text).toBe(0);
    for (const call of r.calls) expect(call.system + call.user).not.toContain("on a big screen");
    expect(git(dir, "show", `${keptBranch(dir)}:${notes}`)).toContain("on a phone");
  });

  it("measures on the committed tests, not what a filter makes of them on disk", async () => {
    const dir = evolveRepo((files) => {
      files[".gitattributes"] = "evals/demo/*.yaml filter=local\n";
    });
    git(dir, "config", "filter.local.smudge", "sed 's/harbour office/town hall/'");
    git(dir, "config", "filter.local.clean", "sed 's/town hall/harbour office/'");
    for (const id of ["pick-1", "keep-1", "holdout-1"])
      unlinkSync(join(dir, `evals/demo/${id}.yaml`));
    git(dir, "checkout", "--", "evals");
    expect(readFileSync(join(dir, "evals/demo/keep-1.yaml"), "utf8")).toContain("town hall");
    const r = await evolve(dir, { propose: [better] });
    expect(r.code, r.text).toBe(0);
    for (const call of r.calls) expect(call.user).not.toContain("town hall");
  });

  it("still commits the win when an interrupt stops git while the commit is made", async () => {
    const dir = evolveRepo();
    const bin = mkdtempSync(join(tmpdir(), "istack-evolve-git-"));
    const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    // As Ctrl-C does: this process and its git are stopped, once.
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nif [ "$1" = commit-tree ] && [ ! -e "${bin}/hit" ]; then touch "${bin}/hit"; kill -INT ${process.pid}; kill -INT $$; fi\nexec "${real}" "$@"\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    const r = await evolve(dir, { propose: [better] });
    await new Promise((resolve) => setImmediate(resolve));
    vi.unstubAllEnvs();
    expect(existsSync(join(bin, "hit"))).toBe(true);
    expect(r.code, r.text).toBe(0);
    expect(git(dir, "show", `${keptBranch(dir)}:skills/demo/SKILL.md`)).toBe(BETTER);
  });

  it("says the win was kept when git is stopped just after it made the branch", async () => {
    const dir = evolveRepo();
    onRefUpdate(dir, "committed", 'kill -TERM "$PPID"');
    const r = await evolve(dir, { propose: [better] });
    expect(r.code, r.text).toBe(0);
    expect(git(dir, "show", `${keptBranch(dir)}:skills/demo/SKILL.md`)).toBe(BETTER);
    expect(decisions(dir).at(-1)?.decision).toBe("keep");
  });

  it.each([
    ["committed", 0, "keep"],
    ["prepared", 2, "revert"],
  ])("finishes its receipts when interrupted with the branch %s", async (state, code, decision) => {
    const dir = evolveRepo();
    // As Ctrl-C does: git and istack both get the signal, while istack waits for git.
    onRefUpdate(dir, state, `kill -INT ${process.pid}\nkill -INT "$PPID"`);
    const r = await evolve(dir, { propose: [better] });
    await new Promise((resolve) => setImmediate(resolve));
    expect(r.code, r.text).toBe(code);
    expect(keptBranch(dir) !== "").toBe(decision === "keep");
    expect(decisions(dir).at(-1)?.decision).toBe(decision);
    expect(ledger(dir).problem).toBeNull();
  });

  it("does not refresh the owner's index", async () => {
    const dir = evolveRepo();
    const file = join(dir, "README.md");
    writeFileSync(file, readFileSync(file));
    utimesSync(file, new Date(2020, 1, 1), new Date(2020, 1, 1));
    const before = readFileSync(join(dir, ".git/index"));
    await evolve(dir, { propose: ["KEEP_BASE"] });
    expect(readFileSync(join(dir, ".git/index")).equals(before)).toBe(true);
  });

  it("keeps on the starting commit while the owner works on in the same checkout", async () => {
    const dir = evolveRepo();
    const start = treeState(dir).head;
    let working: ReturnType<typeof treeState> | undefined;
    const r = await evolve(dir, {
      propose: [better],
      onCall: (_request, n) => {
        if (n === 1) appendFileSync(join(dir, "evals/demo/keep-1.yaml"), "# edited\n");
        if (n === 40) {
          git(dir, "switch", "-q", "-c", "other-task");
          git(dir, "commit", "-q", "-am", "someone else");
          appendFileSync(join(dir, "skills/demo/SKILL.md"), "- staged\n");
          git(dir, "add", "-A");
          appendFileSync(join(dir, "skills/demo/SKILL.md"), "- saved\n");
          working = treeState(dir);
        }
        return undefined;
      },
    });
    expect(r.code, r.text).toBe(0);
    const branch = keptBranch(dir);
    expect(git(dir, "rev-parse", `${branch}^`).trim()).toBe(start);
    expect(git(dir, "diff", "--name-only", start, branch).trim()).toBe("skills/demo/SKILL.md");
    expect(git(dir, "show", `${branch}:skills/demo/SKILL.md`)).toBe(BETTER);
    expect(treeState(dir)).toEqual(working);
    expect(git(dir, "show", ":skills/demo/SKILL.md")).toBe(`${SKILL_MD}- staged\n`);
    expect(git(dir, "branch", "--show-current").trim()).toBe("other-task");
  });

  it("gives a second win from the same commit its own branch", async () => {
    const dir = evolveRepo();
    await evolve(dir, { propose: [better] });
    const first = git(dir, "rev-parse", keptBranch(dir));
    const r = await evolve(dir, { propose: [proposal({ "SKILL.md": `${BETTER}- Be brief.\n` })] });
    expect(r.code, r.text).toBe(0);
    const branches = git(dir, "branch", "--list", "evolve-*", "--format=%(refname:short)");
    expect(branches.trim().split("\n")).toHaveLength(2);
    expect(git(dir, "rev-parse", branches.split("\n")[0] as string)).toBe(first);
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
    expect(r.last).toMatch(
      /kept on branch .*median 50 -> 100.*row in the log could not be written/,
    );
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
    [["demo", "--log", ".artifacts/decision.tsv.lock"], /--log can't end in/],
    [["demo", "--log", ".artifacts/decision.tsv.ledger.json"], /--log can't end in/],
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

  it("lets one run at a time write a log, and frees it afterwards", async () => {
    const dir = evolveRepo();
    const log = ".artifacts/evolve/demo/decision.tsv";
    let second: Awaited<ReturnType<typeof evolve>> | undefined;
    let third: Awaited<ReturnType<typeof evolve>> | undefined;
    const agent = scripted({ propose: [better] });
    const { run } = agent.runner;
    agent.runner.run = async (request) => {
      if (agent.calls.length === 0) {
        second = await evolve(dir, { propose: [better] });
        third = await evolve(dir, { propose: ["KEEP_BASE"] }, ["--log", ".artifacts/other/d.tsv"]);
      }
      return run.call(agent.runner, request);
    };
    const io = { cwd: dir, out: () => {}, err: () => {} };
    expect(await runEvolveCli(["demo"], io, { runner: () => agent.runner })).toBe(0);
    expect(second).toMatchObject({
      code: 2,
      calls: [],
      last: expect.stringMatching(/another.*--log/),
    });
    expect(third?.code).toBe(1);
    expect(decisions(dir).map((d) => d.decision)).toEqual(["revert", "keep"]);
    expect(ledger(dir).calls).toBe(agent.calls.length);
    expect(existsSync(join(dir, `${log}.lock`))).toBe(false);
  });

  it("needs a clean tree", async () => {
    const dir = evolveRepo();
    writeFileSync(join(dir, "stray.txt"), "x");
    const r = await evolve(dir, { propose: [better] });
    expect(r.code).toBe(2);
    expect(r.calls).toHaveLength(0);
    expect(r.last).toMatch(/clean tree/);
  });

  it("asks for the model the skill's committed baseline was made with", async () => {
    const plan = JSON.parse(readFileSync("evals/baselines/plan.json", "utf8"));
    const dir = evolveRepo((files) => {
      files["evals/baselines/demo.json"] = JSON.stringify({ ...plan, skill: "demo" });
    });
    // Hidden from git status, as what a filter changes is.
    const path = "evals/baselines/demo.json";
    git(dir, "update-index", "--assume-unchanged", path);
    writeFileSync(join(dir, path), "{}");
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
