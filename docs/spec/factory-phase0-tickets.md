# Factory phase 0 — tickets

Spec: [factory-phase0.md](factory-phase0.md). Planned at commit 68b1d88 (head of PR #11).

**Run shape:** one spec run. Integration branch `claude/factory-phase0`, based on PR #11's branch
`claude/retro-1113-fixes`; rebased onto `main` once #10 and #11 merge. Each ticket in its own
worktree from the integration branch, at most two at once on disjoint files, merged in with merge
commits, one integration review from Codex, **one pull request** (asked for separately).

```
T1 size guard + landscape doc ──┐
T2 build skill: baseline + debugging ─┼─> integration review -> PR
T3 ship skill: receiving review ──────┤
T4 trigger eval: runner + scorer ─> T5 trigger set + baseline ┘
```

T1, T2, T3 and T4 own disjoint files and can run in any order (two at a time). T5 needs T4.

---

# T1 — Skill size guard and landscape doc

## The ask
- **Change:** a test fails whenever a skill's main file grows past a fixed size, and our notes on
  other agent kits are corrected.
- **Could break:** a needed skill edit is blocked until some text moves into a side file.
- **You'll know I'm wrong:** the guard trips on ordinary edits every week.

## Scope
- `npm test` fails naming any `skills/*/SKILL.md` over 12,000 bytes, with the byte count and the
  advice to move detail into a file beside it.
- The landscape doc's superpowers row says MIT, about 318.6k stars, upstream v7.0.2 (2026-11-03).

## Out of scope
- Shrinking any skill (none is over the budget today).

## Designated builder
Claude Code (claude-opus-5-5).

## Independent reviewers
Codex (openai), in the integration review.

## Files and reuse
- **Owns:** `test/skill-size.test.ts`, `docs/research/2026-11-04-agent-kit-landscape.md`
- **Reuses:** the skill-listing pattern in `test/plugin-manifest.test.ts`
- **Blocked by:** none

## Acceptance
- **Observable:** padding a copy of a skill past 12,000 bytes makes the test fail with its name.
- **Machine checks:** the checks in `istack.yaml`, each exit 0.

## Required evidence
- Red → green: the test run against a fixture skill over budget (red) and the real skills (green).

## Decided for you
- Budget 12,000 bytes per `SKILL.md` (superpowers uses 20,000; ours are 4–10k).

## Before asking for the yes
- [x] The ask is plain. [x] Sections filled. [x] Facts checked at 68b1d88.
- [x] No open PR touches these files. [x] Challenges listed in the spec. [x] No product code.

---

# T2 — Build skill: clean baseline first, and a debugging method

## The ask
- **Change:** before changing anything, the agent runs the project's checks and notes what was
  already failing; when a bug resists, it follows a short written method to find the real cause.
- **Could break:** the build skill gets longer and agents follow its other steps less well, or a
  project with flaky checks stalls at the first step.
- **You'll know I'm wrong:** the build skill's score drops beyond its noise.

## Scope
- `skills/build/SKILL.md` §1 gains a step: run the `istack.yaml` checks in the new worktree and
  record any failure that was already there, so a red receipt is never an old failure.
- New `skills/build/debugging.md`, linked from §4: trace the cause back through the call chain,
  wait on the condition rather than a longer timeout, bisect for a test that pollutes others,
  and after two failed fixes ask whether the design is wrong.
- Eval criteria for both in `evals/build/01-start-approved-ticket.yaml` and
  `03-third-guess.yaml`, with pass/fail example sentences (R1 check), and a new build baseline.
- `CREDITS.md` names Jesse Vincent's superpowers for both ideas.

## Out of scope
- An `istack env up --baseline` command; prose and eval only in this ticket.

## Designated builder
Claude Code (claude-opus-5-5).

## Independent reviewers
Codex (openai), attack review before merge-in and the integration review.

## Files and reuse
- **Owns:** `skills/build/SKILL.md`, `skills/build/debugging.md`, `evals/build/*`,
  `evals/build/examples/*`, `evals/baselines/build.json`, `evals/examples-pending.txt` (build
  lines only), `CREDITS.md`
- **Reuses:** `istack evals baseline --at` (PR #11) for the before score
- **Blocked by:** none

## Acceptance
- **Observable:** `istack evals compare build` passes against the new baseline and its best; the
  new criteria fail on the skill at 68b1d88 and pass after.
- **Machine checks:** the checks in `istack.yaml`, each exit 0, including `istack evals check`.

## Required evidence
- Red → green: the new criteria scored on the old skill (`--at 68b1d88`) and the new one.
- Output pair: `evals compare build` before and after.

## Decided for you
- The debugging method lives in a side file, not in `SKILL.md`, so the main skill stays short.

## Before asking for the yes
- [x] Plain ask. [x] Sections filled. [x] Facts checked at 68b1d88.
- [x] No open PR touches build files. [x] Challenges in the spec. [x] No product code.

---

# T3 — Ship skill: weigh review findings before acting

## The ask
- **Change:** when a reviewer reports a problem, the agent first checks the problem is real, then
  fixes it or pushes back with evidence, instead of agreeing with everything.
- **Could break:** agents argue with findings they should simply fix, so more disputes reach you.
- **You'll know I'm wrong:** the ship skill's score drops beyond its noise, or the new scenario
  shows the agent declining a finding that is plainly right.

## Scope
- A few lines in `skills/ship/SKILL.md` §2: reproduce a finding before fixing it; no hollow
  agreement; decline or dispute with the command that shows it.
- One new scenario in `evals/ship/` with one real and one wrong finding, examples for its
  criteria, and a new ship baseline.

## Out of scope
- Changing the review ledger or its rules.

## Designated builder
Claude Code (claude-opus-5-5).

## Independent reviewers
Codex (openai), in the integration review.

## Files and reuse
- **Owns:** `skills/ship/SKILL.md`, `evals/ship/07-*.yaml`, `evals/ship/examples/*` (new file
  only), `evals/baselines/ship.json`
- **Reuses:** the ledger format in `src/review/parse.ts`
- **Blocked by:** none (PR #10 and #11 edit this skill; this run sits on top of them)

## Acceptance
- **Observable:** the new scenario passes on the edited skill and fails on the skill at 68b1d88;
  `istack evals compare ship` passes.
- **Machine checks:** the checks in `istack.yaml`, each exit 0.

## Required evidence
- Red → green on the new scenario (`--at 68b1d88` vs head); output pair of `evals compare ship`.

## Decided for you
- One scenario with one right and one wrong finding, rather than several.

## Before asking for the yes
- [x] Plain ask. [x] Sections filled. [x] Facts checked at 68b1d88.
- [x] Overlap with #10/#11 handled by building on top. [x] Challenges in the spec. [x] No product code.

---

# T4 — Trigger eval: runner and scorer

## The ask
- **Change:** we can run a plain request through Claude Code with istack installed and record
  which istack skill, if any, it picked up.
- **Could break:** the recorded answer depends on details of the command-line tool that change
  between versions, so the number moves for reasons that have nothing to do with our skills.
- **You'll know I'm wrong:** the same request gives different answers run to run far more often
  than our other evals vary.

## Scope
- The `triggering` scenario set uses plain prompts and one criterion with `kind: fires` and
  `skill: <skill>` (or `skill: none`). The runner calls `claude -p` with a temporary plugin
  containing only each skill's name and description, in a temporary feature-branch repository.
  All tools remain visible; only Skill is pre-approved. Four turns allow the harness to expose
  its selection. The scorer reads the first Skill request or direct Read request for that
  plugin's own SKILL.md from the stream, including a request whose permission was refused.
  This measures selection, not successful loading or execution of the skill's instructions.
- Offline tests feed recorded stream output to the scorer: right skill, wrong skill, no call,
  garbled output (an error, never a pass).
- If the CLI does not report skill calls in its stream, stop and report; do not guess from text.

## Out of scope
- The scenario set and its paid baseline (T5).

## Designated builder
Claude Code (claude-opus-5-5).

## Independent reviewers
Codex (openai), attack review before merge-in and the integration review.

## Files and reuse
- **Owns:** `src/evals/trigger.ts` (new), `src/evals/schema.ts`, `src/evals/scenarios.ts`,
  `src/evals/cli.ts` (mode wiring only), `src/evals/examples.ts` (`fires` needs no examples),
  `test/evals-trigger.test.ts`, `test/fixtures/trigger/*`
- **Reuses:** `spawnExec`, `claudeRunner` and `parseClaudeReply` in `src/evals/agents.ts`; the
  run/median/noise code in `src/evals/run.ts`
- **Blocked by:** none

## Acceptance
- **Observable:** `istack evals run --skill triggering --runs 1 --transcript <file.jsonl>` on a
  one-prompt scenario records the selected skill in the transcript; the offline scorer tests pass.
- **Machine checks:** the checks in `istack.yaml`, each exit 0.

## Required evidence
- Red → green: the scorer tests before the code exists and after.
- Output: one real run's printed result (the exact command and exit code).

## Decided for you
- Detect the skill from the tool call in the stream, not from the reply text.
- Claude Code only.

## Before asking for the yes
- [x] Plain ask. [x] Sections filled. [x] Facts checked at 68b1d88.
- [x] Overlap with #11's eval files handled by building on top. [x] Challenges in the spec.
- [x] No product code.

---

# T5 — Trigger set and its baseline

## The ask
- **Change:** a set of everyday requests, at least two for each of istack's seven skills plus a
  few that should pick none, gives each skill a score for how often it is picked up correctly.
- **Could break:** the set is too easy, so every description scores well and the number tells us
  nothing.
- **You'll know I'm wrong:** descriptions deliberately swapped between skills score about the same
  as the real ones.

## Scope
- `evals/triggering/*.yaml`: 2+ plain prompts per skill (e.g. "the checkout test fails one run in
  five", "open the PR") and 3 that should fire nothing.
- A degraded control with swapped descriptions that must score lower beyond noise.
- The degrade schema and applicator accept `swapDescriptions` (target name to donor name),
  resolving all donors from the original set so replacements cannot cascade. Offline tests check
  the prompt coverage, unchanged names, changed descriptions and rejected missing donors.
- `evals/baselines/triggering.json` from a paid run within the spec budget.

## Out of scope
- Changing any description (roadmap 1.3), or adding the session hook (1.2).

## Designated builder
Claude Code (claude-opus-5-5).

## Independent reviewers
Codex (openai), in the integration review.

## Files and reuse
- **Owns:** `evals/triggering/*`, `evals/degraded/triggering.json`,
  `evals/baselines/triggering.json`, `src/evals/schema.ts` and `src/evals/skill.ts` (description
  permutation only), `test/evals-sensitivity.test.ts`, `test/evals.test.ts` (new set discovery)
- **Reuses:** T4's mode; the sensitivity check in `test/evals-sensitivity.test.ts`
- **Blocked by:** T4

## Acceptance
- **Observable:** the baseline exists; the degraded run scores lower beyond noise.
- **Machine checks:** the checks in `istack.yaml`, each exit 0.

## Required evidence
- Output pair: real descriptions vs swapped descriptions, with scores, noise and cost.

## Decided for you
- At least 2 prompts per skill and 3 "none" prompts; 3 runs each.

## Before asking for the yes
- [x] Plain ask. [x] Sections filled. [x] Facts checked at 68b1d88.
- [x] No open PR touches these files. [x] Challenges in the spec. [x] No product code.
