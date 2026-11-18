# Factory phase 0 — cheap discipline, then measure whether skills fire

Source: [research report, 2026-11-16](../../.artifacts/research/reports/Potato%20pstack%20software%20factory.md)
(local, git-ignored), roadmap items 0.1–0.5 and 1.1. The owner said "go ahead" to Phase 0 plus
the trigger evals as one spec run.

## The ask

- **Change:** agents using istack check that the project is healthy before they start, follow a
  written method when a bug resists, weigh review findings before acting on them, and we can
  finally measure whether each skill is picked up when it should be.
- **Could break:** the skills get longer and the agent follows them less well, or the new
  measurement costs money and still cannot tell a good skill description from a bad one.
- **You'll know I'm wrong:** the existing skill scores drop beyond their noise, or the new
  measurement gives a deliberately broken description the same score as the real one.

## North star and budget

- **North star:** more verified change per owner action. This run adds no owner touches.
- **Budget:** paid eval spend for the whole run at most **$15** (new baselines for build, ship and
  the trigger set, plus the sensitivity check). Each skill text stays under the size guard.

## Decisions

From the report's roadmap: copy superpowers' mechanisms (clean baseline, debugging method,
receiving review, size limit, trigger tests), not its tone or its two-reviewer flow. Credit
Jesse Vincent. Gate 2 and the per-PR yes are unchanged.

## Test seams (agree these first)

1. **`npm test`** — the size guard, the trigger scorer on recorded replies, and the eval-example
   check (`istack evals check`) all run offline with no tokens.
2. **`istack evals compare <skill>`** for `build` and `ship` — the score after the edit, judged
   against the baseline and its best with the measured noise.
3. **`istack evals run --skill triggering --transcript <file.jsonl>`** — prints the score and
   records the skill selected for each plain prompt. Add
   `--degrade evals/degraded/triggering.json` to run the same set with swapped descriptions.

## Out of scope

- The session-start bootstrap hook (1.2), rewriting descriptions (1.3), pressure scenarios (1.4).
  They wait for the trigger evals to give a number to beat.
- Trigger evals for Codex or Cursor; this run measures Claude Code only.
- Updating the superpowers plugin installed on this Mac (owner's environment).

## Open decisions (challenges, asked at gate 1)

1. **Base.** Open PRs #10 and #11 touch the same files (ship skill, eval code, baselines). This
   run builds on top of #11's branch and its PR goes up only after #10 and #11 merge.
2. **Cost.** Up to $15 of paid eval runs, mostly the trigger set, which runs the real CLI with
   the plugin loaded.

## Self-review

- The trigger eval depends on `claude -p --plugin-dir` reporting skill calls in its stream
  output; if it does not, ticket T4 stops and reports rather than faking a signal.
- Any skill edit changes its hash and stales its baseline, so T2 and T3 each pay for a re-baseline.
- "Weigh findings before acting" could make agents argue more; T3 measures that on a scenario.
- The size budget (12,000 bytes) is a taste call from today's largest skill (ship, 9,840 bytes).
