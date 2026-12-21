# Spec: Harness² loops — skills that improve themselves, lessons that re-earn their place

Target: `aresbotv1-beep/istack` at `main` 729aded. Ticket graph:
[harness2-loops-tickets.md](harness2-loops-tickets.md).

## The ask

- **Change:** istack gains a command that improves one of its own skills by having AIs propose,
  try and combine edits, keeping the result only when it beats the noise on tests it didn't learn
  from. Every shipped run may also leave one lesson in a waiting pile; the ones you accept are read
  by later runs and lapse unless runs keep confirming them.
- **Could break:** an "improved" skill that only learned to say what the tests look for, or a lesson
  pile that fills with noise and steers agents wrong.
- **You'll know I'm wrong:** a kept improvement shows no gain when its tests are re-run, the
  with-lesson and without-lesson test pair score the same, or a lesson appears with no evidence
  line.

## North star and budget

The launch post, [docs/groundbreak/2026-12-18-launch-post.md](../groundbreak/2026-12-18-launch-post.md):
"istack now learns from its own runs, and has to prove every lesson." **Budget: 6 items** (L4).

## Decisions

All in the ledger, [docs/groundbreak/2026-12-18-ledger.md](../groundbreak/2026-12-18-ledger.md)
(L1–L5, P1). Research: [docs/research/2026-12-18-harness2-loops.md](../research/2026-12-18-harness2-loops.md).
Board, wall and phase 6: [docs/groundbreak/2026-12-18-board-and-wall.md](../groundbreak/2026-12-18-board-and-wall.md).

The six, mapped to tickets:

| item | ticket |
|---|---|
| A1 honest test set (`plan` only, D1) | HL-1 |
| A2 `istack evolve` (parallel, k=1, rules A3–A7) | HL-2 (tracer), HL-3 (full) |
| B1 one candidate lesson per run, fresh reader | HL-4 (storage), HL-5 (skill) |
| B2 lessons join retro's sort | HL-5 |
| B3 + B4 expiry, renewed by the reader (D3), library check | HL-4 (rules + check), HL-5 (renewal step) |
| B7 lesson eval | HL-5 |

## How it works

### Loop A — `istack evolve <skill>`

```
preconditions (refuse, exit 1, decision row "refuse"):
  ≥3 scenarios tagged pick, keep and holdout each          (D1)
  degrade spec drops the keep score by more than the noise  (climb's "insensitive")
  100 − keep baseline median > noise                        (room to improve)

base    = run the skill on pick                    → transcripts, per-scenario scores, failed criterion ids + why
propose = INV proposer ("how the agent works")  ┐  each gets base evidence + rejected-edit log;
          DOM proposer ("what it must know")    ┘  never criterion patterns, never keep/holdout scenarios;
                                                   returns a whole skill text + notes citing transcript lines, or KEEP_BASE
validate  name unchanged · no scenario line copied (≥40 chars) · growth ≤25% · retry once with the error, then KEEP_BASE
probe   = run each candidate on pick
compose = one composer sees base + both candidates (text, diff, pick transcripts, scores, notes) → one skill text or KEEP_BASE
keep    = climb's runClimb on the keep split (median of N runs, noise rule, confirm run)
          then holdout: no loss past the noise against the base (C1)
          and no guard failed in a larger share of replies than the base, on keep, holdout or confirm
record  = decision.tsv · ledger R=4 rollouts, P=3 sessions (k=1), asserted · rejected.jsonl for the next run
          one commit per kept win: "evolve: keep <skill> (median a -> b)", on its own new branch
          evolve-<skill>-<starting commit>; the checkout is never touched (amended in HL-2)
```

A **guard** (`guard: true` on an `excludes` criterion) gives and takes no points; it can only refuse.
`plan` uses it for the four checks on wording a pattern can misread: `not-decided`,
`spec-not-deferred`, `no-slicing-yet` and `no-self-approval`. `istack evals compare` exits 1 on one
too. Added after five review rounds kept finding right replies that lost points to a wrong one.

The score keeps; AI judgment only proposes and composes (A4). Harness²'s LLM selection step is not
built. The four rollouts are on pick: the base, each candidate and the composed version; keep and
holdout runs are the climb's measurements and are counted apart. `--budget` (dollars)
is checked before every call. No price is known before a call, so the last one can pass it; the run then
ends with nothing kept. `--runner claude|codex` picks the agent.

### Loop B — lessons

```
docs/factory/lessons.yaml   L1, L2, … each: status pending|accepted|rejected|backlog · cue · lesson ·
                            evidence (a log line) · added · expires · confirmed[] · reason (rejected)

ship, after "ready"   a fresh-context reader reads the run log → `istack lessons add` once, or NO_ENTRY
                      and `istack lessons confirm <id> --evidence` for each accepted lesson that applied (D3)
                      the retro offer line adds "N lessons waiting"
retro, when asked     waiting lessons join Accepted / Rejected / Backlog → `istack lessons sort`
build, at the start   reads accepted lessons; each is a hypothesis to check, not a rule
CI                    `istack lessons check` fails on an expired lesson, a missing evidence line,
                      more than 20 accepted, or a malformed file; no file = pass
```

## Test seams (agreed, P1)

1. `istack evals run --skill plan --split pick|keep|holdout`: last line is that split's score.
2. `istack evolve <skill>`: exit code, `decision.tsv`, the git log (≤1 commit per kept win).
   Red→green on a fixture repo with a scripted runner; one real run on `plan` with `--budget 5`.
3. `istack lessons add|confirm|sort|list|check`: output, exit codes, and the file written.
4. Skill evals: a `build` pair that differs only by an accepted lesson in view; new `ship` and
   `retro` scenarios; `istack evals compare` shows no drop for `build`, `ship`, `retro`, `climb`.

No visible surface: receipts are red→green tests and output pairs.

## Threat model for the test sets (decided T1)

Criteria are deterministic patterns, so anyone who reads them can write a junk reply that scores
full marks. The tests don't try to stop that. They must:

- pass a correct reply, whatever its wording (fairness);
- fail the mistakes a skill could plausibly drift into: deciding for the owner, an empty or deferred
  spec, skipping gate 1, slicing before the seams are agreed;
- drop past the noise when the skill is deliberately broken (sensitivity).

Pattern-crafted junk is out of scope because the proposer never sees the patterns, the held-back
split checks the result, and the owner reads every kept skill diff in a PR. Reviews of the test sets
judge fairness and plausible mistakes, not new pattern-gaming replies.

## Cost

Measured eval cost is about $0.025 a call (plan: $0.15 for 6 calls). One real `evolve plan` run at
k=1 is about 80 calls plus 3 proposer sessions: roughly $3, with a $5 budget. Baseline refreshes for
five skills: about $1. Actual so far: about $16.70 in all, against about $4
estimated: most of it went into making the tests fair and sensitive (HL-1 $8.21, HL-5 $4.30). The real
run on `plan` cost $2.82 over 93 calls.

## Out of scope

- X1, a repeated mistake becomes a test then a fix (deferred, NEEDS-SHAPING).
- A8 second-provider proposer, B5 lessons graduating into checks, B6 path-scoped lessons (deferred).
- Sequential mode and k>1 (D2), scheduled evolution (L3), lessons that apply without the owner (L3).
- Test sets for skills other than `plan` (D1).
- Merging the real run's kept edit to `skills/plan/SKILL.md`: it's evidence here, and a follow-up PR
  needs its own yes.

## Open decisions

None. **C1 decided (P2):** a kept result must win past the noise on the keep set and must not
lose past the noise on the held-back set. The launch post line now reads "and doesn't get worse
on test scenarios it never saw".

## Open disputes (for the owner at gate 2)

- **H1, HL-2 review.** The proposer gets each failed criterion's id and `why`, as the ticket says.
  Codex: a carelessly written `why` could quote a pattern or a hidden line, so evolve should check
  for that. Builder: a `why` is written to be read, and matching patterns against it would refuse
  ordinary words ("recommend"). A test checks the real `plan` tests instead.

## Self-review: known flaws

- Evals are single replies with tools off, so `evolve` improves first answers, not whole runs (board
  finding 3). Stated in the launch post's fine print.
- The 40-character copy check and the 25% growth bound are guesses, not measured.
- D3 renewal is an AI's reading of a log, with a cited line. It's softer than a machine check.
- Scenarios judge wording with patterns, so a wrong reply in words nobody thought of can still pass.
  Every review round found a few more; each is now an example the patterns must judge right.
  The checks most open to misreading are guards, so a right reply one of them misreads loses no
  points. A guard that misreads a good edit's reply refuses that edit: a lost win, not a wrong one.
  A wrong reply no pattern catches gains nothing from it, but an edit that also earns points elsewhere
  can carry it through. The owner reads every kept diff.
- Writing hard-but-fair `plan` scenarios is a judgment call; the degrade check proves they can see a
  worse skill, not that they're fair.
- Lessons are only as good as the run log the reader gets. istack has no standard run log, so ship
  hands the reader what it has: PR rounds, CI failures, the transcript where available.
