---
name: climb
description: Trigger when asked to make something faster, smaller, or score higher on an eval or council until a target is reached. Plans a move ladder first, tests one change at a time against a frozen harness, and reverts anything within noise.
---

# climb

A climb turns "make it better" into a number and keeps only the changes that move it. The rule
that matters most: **the climb never improves by noise.** A change that does not clearly beat
the harness's own wobble is taken back, completely, every time.

## 1. Ladder first

Before measuring anything, list the candidate moves. For each: what it changes, the **expected
gain** (in the harness's units) and the **cost** (any unit, the same for all). Order them lowest
hanging first: highest gain per cost, then the cheaper one.

```sh
istack climb ladder --plan climb.json   # prints the moves in the order the climb will try them
```

A move is one change: one idea, small enough to revert. "Refactor and add a cache" is two moves.

## 2. Fix the target before the first run

Write the **target** and the **minimum attempts** in the plan; both are fixed for the whole climb.
**Never relax the target.** A climb that falls short reports `short` with the number it reached; it
does not lower the bar so it can say `reached`. If the moves run out under the minimum attempts, the
result is `too-few-attempts`: plan more moves before anyone calls the target unreachable.

## 3. Freeze the harness and prove it sensitive

The harness is the command that prints the score (one number on its last line, higher is better; for
a lower-is-better metric, print its negative). List every file it reads under `frozen`. A change that
edits a frozen file is reverted, whatever its score: improving the ruler is not improving the thing.
They are checked after the change is applied and again, last of all, just before it is kept.

Then prove the harness can see a difference. The plan names a **planted bad change** (`sensitivity`)
known to make things worse. The climb measures it first. Unless it drops the score by more than the
noise, the climb **refuses to start** (`insensitive`): a harness that cannot see worse cannot see
better either. One that fails to apply or measure proves nothing.

## 4. The keep rule

Every measurement is **N runs** of the harness (`runs`, at least 3); its score is the median.

```
noise = max(noiseFloor, k × MAD(baseline runs), k × MAD(candidate runs))
keep  only if  median(candidate) − median(baseline) > noise
      and the regression checks are green
      and a fresh confirm measurement also beats the baseline by more than its noise
```

MAD is the median absolute deviation; the wider spread counts, so a change that makes the harness
jumpier must clear a higher bar. The confirm run catches a lucky draw; its runs become the new
baseline, as they didn't pick the winner. A run with no number is an incomplete measurement: revert.

Everything that fails the rule is **fully reverted** (`git reset --hard` plus `git clean -fd` back to
the last kept commit). Git-ignored files survive both, so the climb copies them aside before each
move and puts them back. Only `scratch` paths (default `[".artifacts/"]`; moves must not write there)
are left alone; an ignored nested repository must be listed there or the climb won't start; listing
`node_modules/` skips its copy, at your risk. A tree or ignored files that don't match: `broken`.

## 5. One change per iteration, one commit per win

Try the moves in ladder order. Each kept change becomes **one commit** (`climb: keep <id> (median
a -> b)`), so every win can be reverted on its own. The climb stops when the median hits the target.

## 6. Run it

Start from a clean tree on the task branch. The plan:

```json
{ "target": 9, "minAttempts": 3, "runs": 5, "noiseFloor": 0.25, "k": 2,
  "harness": "node bench.mjs", "frozen": ["bench.mjs", "fixtures/"],
  "regressions": ["npm test"],
  "sensitivity": { "id": "planted-bad", "apply": "git apply climb/bad.patch" },
  "moves": [ { "id": "cache-lookups", "apply": "git apply climb/01.patch",
               "expectedGain": 2, "cost": 1 } ] }
```

```sh
istack climb run --plan climb.json --log .artifacts/climb/decision.tsv
```

Each `apply` is a shell command that makes one change. Keep patch files committed or outside the
repo: the revert cleans untracked files. Exit 0: target reached; 1: short, refused or broken;
2: could not run. The log must be outside the repo or git-ignored (it would dirty the tree).

## 7. decision.tsv

One row per decision, written as it is made:
`iteration · change · baseline_median · candidate_median · noise · decision · reason`.
Row 0 is the sensitivity check. `decision` is `keep`, `revert` or `refuse`. The file is the
climb's receipt: attach it to the PR as is. Never edit it by hand.

## 8. UI climbs: the council is the harness

For a visible change, the score comes from the council (see the `ship` skill's
[council rules](../ship/council.md)). The harness captures the after picture, then:

```sh
istack climb council-score --after after.png --control control.png \
  --log .artifacts/climb/council.json [--budget 25]
```

It prints one number: the median, across judges, of each judge's median score for the after picture.
The **target stays hidden**: judges get the neutral rubric and hash-named files, never the goal or
the number hoped for. A **control** picture is scored on every call; a round whose control drifts out
of the band gives no score: an incomplete measurement. Keep one council log for the whole climb so
bands are learned once. The first round that scores fixes the **judge panel**: a round missing any of
its judges' scores gives none. `--budget` is checked before each call, not a hard cap.

## 9. Report

The final status, start and end medians, the target (unchanged), every kept commit, and the
`decision.tsv`. "We reached 7 of 9" is an honest result. A kept change that does nothing on a
re-run means the rule was broken somewhere: say so and stop.

## 10. `evolve`: a skill climbs its own tests

Skill edits are climbs too: an edit must not lower the skill's eval score. When a skill's tests are
split into `pick`, `keep` and `holdout`, `istack evolve <skill> [--budget 5]` writes the edit itself.
Two proposers learn from `pick` and a composer combines them. Only its version meets the keep rule,
on `keep`, and then it must not lose past the noise on `holdout`. It **refuses** a split with fewer
than 3 scenarios, a degrade spec that doesn't drop the `keep` score past the noise, and a score with
no room above it: fix the tests, don't work around it. A win is one commit on its own new
`evolve-...` branch, never in your checkout. Commit hooks don't run on it, so run the checks there.
**The owner reviews the diff before merging**; then run `istack evals baseline --skill <skill>`.
