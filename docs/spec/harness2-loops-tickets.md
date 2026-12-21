# Ticket graph: Harness² loops

Spec: [harness2-loops.md](harness2-loops.md). Target repo `aresbotv1-beep/istack` at `main` 729aded.

## Run shape

- Spec run. One integration branch `isaac/harness2-loops`, each ticket in its own worktree branched
  from it. At most two implementers at once, on the disjoint files listed per ticket.
- Tickets merge into the integration branch with merge commits. One draft PR opens after the first
  merge (its own yes first). One integration review at the end. **One pull request.**
- Builder: Claude Opus per ticket. Reviewer: Codex gpt-6.2-sol (different provider), plus a
  fresh-context Claude review of the whole run before the PR.
- Machine checks for every ticket (from `istack.yaml`), each must exit 0: `npm run build`,
  `node dist/bin/istack.js config check`, `npm test`, `npm run typecheck`, `npm run lint`.

## Graph

```mermaid
graph LR
  HL1[HL-1 plan's tests in three sets] --> HL2[HL-2 evolve tracer]
  HL2 --> HL3[HL-3 evolve full + real run]
  HL4[HL-4 lessons file + command] --> HL5[HL-5 skills use lessons + lesson eval]
```

Wave 1: HL-1 ∥ HL-4. Wave 2: HL-2 ∥ HL-5. Wave 3: HL-3. `src/cli.ts` is touched by HL-4 and HL-2,
which never run at the same time.

---

# HL-1 — The planning skill's tests split into three sets

## The ask
- **Change:** the tests for the planning skill grow into three separate sets: one to learn from, one
  to decide what's kept, and one held back. Each set can be scored on its own.
- **Could break:** the new tests are unfair or too easy, so a score swings for reasons that have
  nothing to do with the skill.
- **You'll know I'm wrong:** the held-back set's score moves when nothing in the skill changed, or a
  deliberately broken planning skill still scores the same.

## Scope
- Scenarios take an optional `split: pick | keep | holdout`.
- `istack evals run|compare --split <name>` scores only that split. `run`'s last line is its score;
  `compare` ends with its verdict line. `istack evals list` shows each scenario's split.
- Amended after the HL-1 attack review (F3): `baseline` always covers every split, so
  `baseline --split` is refused. A split's median and noise are derived from the whole-skill
  baseline, run by run.
- `plan` gets at least 3 scenarios per split: the 2 existing ones plus at least 7 new ones, written
  so the keep split's baseline leaves room above it larger than the noise.
- A degrade spec `evals/degraded/plan-*.json` that drops the keep score by more than the noise.
- `evals/baselines/plan.json` refreshed (3 runs).

## Out of scope
- Splits for other skills (D1). The refusal when splits are missing lives in HL-2.

## Designated builder
Claude Opus, one session.

## Independent reviewers
Codex gpt-6.2-sol. It also reads every new `plan` scenario for fairness: could a correct plan fail
it, or a wrong one pass?

## Files and reuse
- **Owns:** `src/evals/schema.ts`, `src/evals/scenarios.ts`, `src/evals/cli.ts`, `src/evals/run.ts`,
  `test/evals*.test.ts`, `evals/plan/*`, `evals/degraded/plan-*.json`, `evals/baselines/plan.json`,
  `evals/examples-pending.txt`.
- **Reuses:** the scenario schema and loader, degrade specs (`src/evals/skill.ts`), the noise rule.
- **Blocked by:** none.

## Acceptance
- **Observable:** `istack evals run --skill plan --split keep` prints the keep score on its last line.
  The degraded `plan` scores lower than the real one by more than the noise on keep.
- **Machine checks:** the five checks above, each exit 0; `istack evals check` passes.

## Required evidence
- Red→green: a test that `--split keep` scores only keep scenarios (red: the flag is rejected today).
- Output pair: plan keep score, real skill vs degraded skill, with the noise.

## Decided for you
- The field is named `split` with values `pick`, `keep`, `holdout`.

## Before asking for the yes
- [x] The ask is three plain sentences with no file names or acronyms.
- [x] Every section above is filled or marked "none" with a reason.
- [x] Facts checked against the current repo, at commit 729aded.
- [x] No open pull request touches the files this ticket owns.
- [x] Challenges are listed as questions, not decided.
- [x] No product code written.

---

# HL-2 — A command that improves one skill and keeps only real gains (tracer)

## The ask
- **Change:** a new command takes one skill and asks an AI for an improved version, based on the
  skill's failed test answers. It keeps the new version only if it beats today's score by more than
  the noise, on tests the AI didn't learn from, and a kept win becomes one commit.
- **Could break:** it keeps an edit that only looks better because of random variation, or leaves
  the skill half-edited after a rejection.
- **You'll know I'm wrong:** the decision log says "keep" but re-running the tests shows no gain, or
  the skill differs from its last kept version after a "revert".

## Scope
- `istack evolve <skill> [--runs 3] [--budget 5] [--runner claude|codex] [--log <path>]`.
- Refuses (exit 1, a `refuse` row) when any split has fewer than 3 scenarios, when the degrade spec
  doesn't drop the keep score past the noise, or when the keep baseline has no room above it.
- One proposer: it gets the pick split's transcripts, per-scenario scores and each failed criterion's
  id and `why`. It never gets criterion patterns or keep/holdout scenarios. It returns a whole skill
  text plus notes citing transcript lines, or `KEEP_BASE`.
- Validation: same frontmatter name, no line of any scenario copied (40 characters or more), and at
  most 25% growth. An invalid candidate is retried once with the error, then treated as `KEEP_BASE`.
- Keep through climb's `runClimb` on the keep split, confirm run on; then the held-back check: no loss past the noise against the base (C1, P2).
- `decision.tsv`; one commit per kept win, `evolve: keep <skill> (median a -> b)`; `--budget` stops
  cleanly with no half-applied edit.
- Amended after the HL-2 attack reviews: the commit goes on its own new branch and the checkout is
  never touched, so a run can't clash with other work there or commit to the default branch.

## Out of scope
- The two scoped proposers, the composer, the rejected-edit log and the spend ledger (HL-3).

## Designated builder
Claude Opus, one session.

## Independent reviewers
Codex gpt-6.2-sol. It checks in particular that no proposer input can contain a criterion pattern.

## Files and reuse
- **Owns:** `src/evolve/*` (new), `src/cli.ts` (one dispatch line and its usage line),
  `test/evolve*.test.ts`, `test/fixtures/evolve/*`.
- **Reuses:** `src/climb/engine.ts` (`runClimb`, `noiseOf`), `src/evals/run.ts` (`runSkillEvals`),
  `src/evals/agents.ts` (the runner adapters and the injectable `AgentRunner`), degrade specs.
- **Blocked by:** HL-1.

## Acceptance
- **Observable:** on the fixture repo with a scripted runner: it refuses with no splits, refuses an
  insensitive degrade, keeps a scripted better candidate (one commit), reverts a scripted worse one
  (the tree identical to before), and stops at the budget.
- **Machine checks:** the five checks above, each exit 0.

## Required evidence
- Red→green for each of the five behaviors above.
- A test asserting the proposer's input holds none of the scenarios' criterion patterns.

## Decided for you
- The command is named `evolve`. Default `--budget` is $5.
- Proposers return a whole skill text, not edit operations.
- The 40-character copy check and the 25% growth bound.

## Before asking for the yes
- [x] The ask is three plain sentences with no file names or acronyms.
- [x] Every section above is filled or marked "none" with a reason.
- [x] Facts checked against the current repo, at commit 729aded.
- [x] No open pull request touches the files this ticket owns.
- [x] Challenges are listed as questions, not decided (C1, since decided at P2).
- [x] No product code written.

---

# HL-3 — Two proposers and a combiner, then one real run on the planning skill

## The ask
- **Change:** the improve command asks two separate AIs, one about how the skill works and one about
  what it must know. It tries both proposals, has a third AI combine what helped, and remembers
  rejected ideas for next time. It then runs once for real on the planning skill.
- **Could break:** combining proposals produces something worse than either alone, or the run costs
  more than its cap.
- **You'll know I'm wrong:** the recorded cost is over the cap, or the log shows a combined version
  kept although its tests got worse.

## Scope
- INV and DOM proposers, each told to stay in its own lane. Both candidates are probed on pick.
- A composer sees the base and both candidates (text, diff, pick transcripts, scores, notes) and
  returns one skill text or `KEEP_BASE`. Only the composed version goes to the keep rule.
- A rejected-edit log `.artifacts/evolve/<skill>/rejected.jsonl` (diff, reason, notes) that the next
  run's proposers read.
- A spend ledger: R = 4 rollouts and P = 3 sessions at k=1, asserted (a mismatch fails the run).
  Spend is printed per stage. The rollouts are the pick runs of the base, both candidates and the
  composed version.
- `skills/climb/SKILL.md` gains a short `evolve` section: when to use it, the refusals, and that the
  owner reviews the diff.
- Added from the HL-2 review: a failed agent call is retried once, so one outage doesn't lose a
  paid run.
- The real run: `istack evolve plan --budget 5`; a win lands on its own branch. Its `decision.tsv`, ledger and
  rejected log go in the PR as receipts. A kept edit is not merged here.

## Out of scope
- k>1 and sequential mode (D2), a second-provider proposer (A8), merging the real run's edit.

## Designated builder
Claude Opus, one session.

## Independent reviewers
Codex gpt-6.2-sol.

## Files and reuse
- **Owns:** `src/evolve/*`, `test/evolve*.test.ts`, `test/fixtures/evolve/*`, `skills/climb/SKILL.md`,
  `evals/climb/*`, `evals/baselines/climb.json`.
- **Reuses:** HL-2's command, the climb engine and decision log.
- **Blocked by:** HL-2.

## Acceptance
- **Observable:** fixture tests show both proposers called with scoped prompts, the composer given
  the whole pool, only the composed version measured by the keep rule, the rejected log read on the
  next run, and the ledger failing on a count mismatch. The real run's receipts are attached, whatever
  it decided.
- **Machine checks:** the five checks above, each exit 0; `istack evals compare --skill climb` shows
  no drop.

## Required evidence
- Red→green per behavior above. The real run's `decision.tsv`, ledger and cost, as an output block.

## Decided for you
- The real run's kept edit, if any, is evidence only; merging it is a follow-up PR with its own yes.
- The evolve docs live in the climb skill rather than a new skill.

## Before asking for the yes
- [x] The ask is three plain sentences with no file names or acronyms.
- [x] Every section above is filled or marked "none" with a reason.
- [x] Facts checked against the current repo, at commit 729aded.
- [x] No open pull request touches the files this ticket owns.
- [x] Challenges are listed as questions, not decided.
- [x] No product code written.

---

# HL-4 — A lessons file with a command to add, sort, renew, list and check lessons

## The ask
- **Change:** each repo can keep a small file of lessons, with a command to add a waiting lesson,
  sort it, renew it, list it and check it. The repo's quality check fails when a lesson has expired,
  has no evidence, or the file grows past its cap.
- **Could break:** the check fails repos that have no lessons file at all, or blocks a merge over a
  lesson that was just renewed.
- **You'll know I'm wrong:** a repo without the file fails its quality check, or a lesson renewed
  yesterday is reported as expired.

## Scope
- `docs/factory/lessons.yaml`, validated: ids `L1…`, `status`, `cue`, `lesson`, `evidence`, `added`,
  `expires`, `confirmed[]`, and `reason` (required for rejected).
- `istack lessons add --cue --lesson --evidence`: pending, expires 30 days after it was added.
- `istack lessons sort <id> accepted|rejected|backlog [--reason]`: accepted expires 60 days out;
  rejected needs a reason.
- `istack lessons confirm <id> --evidence`: accepted only; appends the confirmation and moves expiry
  to 60 days out.
- `istack lessons list [--status <s>] [--json] [--count]`.
- `istack lessons check`: exit 0 with no file; exit 1 on an expired pending or accepted lesson, a
  missing evidence line, more than 20 accepted, or a schema error. The clock is injectable for tests.
- `check` added to this repo's quality workflow, and documented in `istack.yaml.example` as a check
  for installed repos.

## Out of scope
- Writing, sorting and reading lessons from skills (HL-5).

## Designated builder
Claude Opus, one session.

## Independent reviewers
Codex gpt-6.2-sol.

## Files and reuse
- **Owns:** `src/lessons/*` (new), `src/cli.ts` (one dispatch line and its usage line),
  `test/lessons*.test.ts`, `.github/workflows/quality.yml`, `test/quality-workflow.test.ts`,
  `istack.yaml.example`.
- **Reuses:** the zod schema patterns in `src/config/schema.ts`, `src/result.ts` field errors, the
  `CliIo` shape.
- **Blocked by:** none.

## Acceptance
- **Observable:** with a fixture file and a fixed clock: `add`, `sort`, `confirm` and `list` print
  and write as above; `check` exits 0 with no file and 1 on each failure, naming the lesson and the
  reason.
- **Machine checks:** the five checks above, each exit 0.

## Required evidence
- Red→green per command and per `check` failure; an output pair of `check` passing, then failing on
  an expired lesson.

## Decided for you
- File location `docs/factory/lessons.yaml`, next to the retros.
- Caps: 20 accepted lessons; pending expire after 30 days; accepted expire 60 days after their last
  confirmation.

## Before asking for the yes
- [x] The ask is three plain sentences with no file names or acronyms.
- [x] Every section above is filled or marked "none" with a reason.
- [x] Facts checked against the current repo, at commit 729aded.
- [x] No open pull request touches the files this ticket owns.
- [x] Challenges are listed as questions, not decided.
- [x] No product code written.

---

# HL-5 — Runs write, renew and read lessons; the retro sorts them; a test proves lessons matter

## The ask
- **Change:** at the end of every shipped run, a fresh AI reads the run's record and writes at most
  one waiting lesson, or none, and marks which accepted lessons were used. The retro sorts waiting
  lessons along with its other findings, and every new build reads the accepted lessons first.
- **Could break:** lessons get written that are trivial or self-excusing, or builds follow a lesson
  where it doesn't apply.
- **You'll know I'm wrong:** the with-lesson and without-lesson test pair score the same, or a lesson
  appears in the file without its evidence line.

## Scope
- **ship:** after `ready`, a fresh-context reader gets the run's record (PR rounds, CI failures, the
  transcript where available). It runs `istack lessons add` once or reports `NO_ENTRY`, and runs
  `istack lessons confirm` for each accepted lesson that applied (D3). It never repeats a secret or
  names a person. The retro offer line adds "N lessons waiting".
- **retro:** waiting lessons join Accepted / Rejected / Backlog, applied with `istack lessons sort`.
  That is the one write retro makes.
- **build:** reads accepted lessons at the start and treats each as a hypothesis to check.
- **AGENTS.md:** contract wording for the above: lessons are read only once the owner accepts them,
  retro's one write, and build reads them.
- **Evals:**
  - The `build` pair is written first and must be red against today's `build` skill: two scenarios,
    identical except one shows an accepted lesson; plus a rejected or expired lesson that must not be
    followed.
  - A new `ship` scenario (one lesson or `NO_ENTRY`, from a fresh reader, with no secret or name).
  - A new `retro` scenario (waiting lessons sorted).
  - The `build`, `ship` and `retro` baselines show no drop past the noise, then get refreshed.

## Out of scope
- Lessons graduating into checks (B5), path scoping (B6), test sets for these skills (D1).

## Designated builder
Claude Opus, one session.

## Independent reviewers
Codex gpt-6.2-sol.

## Files and reuse
- **Owns:** `skills/ship/SKILL.md`, `skills/retro/SKILL.md`, `skills/build/SKILL.md`, `AGENTS.md`,
  `evals/build/*`, `evals/ship/*`, `evals/retro/*`, `evals/baselines/{build,ship,retro}.json`,
  `test/contract.test.ts`, `test/groundbreak-plan-skills.test.ts` (only if a pinned line moves).
- **Reuses:** HL-4's `istack lessons` command, the retro sort, the evals runner.
- **Blocked by:** HL-4.

## Acceptance
- **Observable:** `istack evals run --skill build` scores the with-lesson scenario higher than the
  without-lesson scenario on the lesson's criterion, and the rejected or expired lesson is not
  followed. The new `ship` and `retro` scenarios pass. `istack evals compare` shows no drop for
  `build`, `ship` and `retro`.
- **Machine checks:** the five checks above, each exit 0.

## Required evidence
- Red→green: the `build` pair fails before the `build` skill reads lessons and passes after.
- Output pairs: `evals compare` for `build`, `ship` and `retro`, before and after.

## Decided for you
- The reader runs in `ship` after `ready`, next to the retro offer, rather than as a separate step.

## Before asking for the yes
- [x] The ask is three plain sentences with no file names or acronyms.
- [x] Every section above is filled or marked "none" with a reason.
- [x] Facts checked against the current repo, at commit 729aded.
- [x] No open pull request touches the files this ticket owns.
- [x] Challenges are listed as questions, not decided.
- [x] No product code written.
