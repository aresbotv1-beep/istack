# Board audit and wall, round 1 — Harness² loops — 2026-12-18 (round run 2026-12-20)

Judged against the locked launch post (L3). Release budget: 6 items.

## Board audit of the current state

Seated: Musk, Thiel, Feynman + Karpathy (the whole subject is a feedback loop over evals),
Munger (an optimizer's incentives work against its own scorer), Taleb (a self-editing kit's bad
day lands on every repo that installs it).

### Ranked findings

1. **[Feynman] The scorer can be read, so it can be learned.** Criteria are regexes and keywords,
   e.g. retro `owner-sorts` passes when a reply contains "accepted", "rejected" and "backlog"
   (`evals/retro/02-run-retro.yaml`). A proposer that sees these patterns will write skills that say
   the words. → The proposer must never see criterion patterns or scenario files; only transcripts,
   per-scenario scores and each failed criterion's plain `why`. (Harness² ANSWER_FREE; DGM marker
   removal.)
2. **[Feynman / Karpathy] Nothing to climb, and nothing to hold out.** Seven of eight skills score
   93–100; only `plan` (77) can show a gain past the 5-point noise floor. There are 37 scenarios,
   2–6 per skill (`plan` has 2), too few to split into "pick" and "check" sets. → Harder scenarios
   and a held-out split come before any optimizer.
3. **[Feynman] An eval is one reply, not a run.** `src/evals/agents.ts` hands the agent the skill
   and one turn, with every tool off. Loop A will improve what a skill makes the agent *say* first,
   not what it *does* over a real run. → Say so in the launch post's fine print. Real-run evidence
   reaches loop A only through loop B.
4. **[Karpathy] Loop B has no feedback loop at all.** Nothing measures whether a lesson changes a
   later run. → A with/without-lesson scenario before any lesson library ships.
5. **[Musk 1] "Expires unless later runs confirm it" has no owner.** Who or what confirms? → A
   mechanical rule: a dated expiry plus a renewal event the CLI can see, or it goes.
6. **[Musk 2] A second sorting ritual.** retro already has Accepted / Rejected / Backlog. A
   separate lesson-sorting step duplicates it. → Delete one: lessons join retro's sort.
7. **[Munger] The author of a lesson is the agent that just failed.** Its incentive is to excuse
   the failure. → A fresh-context reader writes the candidate lesson from the log.
8. **[Taleb] An evolved skill can pass its evals and break real runs** in every repo that installs
   istack. Downside: the owner's real repos. → The PR gate stays. Every kept edit is one commit,
   revertible alone (climb already does this).
9. **[Thiel] The secret holds.** Everyone is adding agent memory; few agree that memory should be
   scarce and re-earn its place. Owners of several repos running Claude and Codex are a small
   first market; Claude's auto-memory can't copy this next quarter without a receipts-and-evals
   layer. No change.

### Fights

- **F1 Who decides "better"** (research fight 1). Feynman and Karpathy: the scored keep rule.
  Harness²: contrastive judgment. → Phase 6: separation proposed below (A4).
- **F2 Budget vs groundwork.** Karpathy: harder scenarios and a holdout first (finding 2). Budget: 6
  items, and groundwork eats them. → Owner picks (this round's question).

## The wall

Rungs: **P** Polish · **R** Rethink · **L** Landscape (must claim 10x on a named axis).

### Loop A: skills improve themselves

| id | rung | idea | steal |
|---|---|---|---|
| A1 | R | **Honest test set.** Per skill, tag scenarios `pick` (the proposer may see their transcripts), `keep` (the keep rule scores here) and `holdout` (a final check nobody tunes on). Write harder scenarios until every skill has at least 3 per tag and a baseline at or under about 85. | plant breeding → multi-environment trials → a winning edit must also win on scenarios not used to pick it |
| A2 | R | **`istack evolve <skill>`** = Propose (k "how it works" + k "what it must know" proposers) → Probe (each candidate on the `pick` set) → Compose (k composers see the whole pool) → Keep (climb's rule on `keep`, then a `holdout` confirm). Built on climb's engine and decision log. | Harness² Propose–Probe–Compose |
| A3 | P | **Answer-free proposer.** It sees transcripts, scores and each failed criterion's `why`, never patterns or scenario files. A tripwire fails the run if a candidate skill contains a criterion pattern. | Harness² ANSWER_FREE + grader-marker tripwire |
| A4 | P | **The score keeps; judgment only proposes.** Harness²'s LLM selection step is deleted. Contrastive reading of transcripts feeds proposers and composers; only the keep rule decides. (Resolves F1 by separation in role.) | — |
| A5 | P | **Rejected edits are evidence.** Every reverted candidate, its diff and its reason go to the next proposer. | SkillOpt negative feedback |
| A6 | P | **Every edit names its moment.** A proposed edit cites the transcript line that justifies it; "keep the skill as is" is a valid answer. | Harness² prompts.py:860-862 |
| A7 | P | **Spend ledger.** R = 4k rollouts, P = 3k sessions, asserted, plus a hard `--budget` in dollars. | Harness² ledger.py |
| A8 | R | **A second provider proposes.** Codex proposes, Claude is scored (or the reverse), so one model's blind spot can't approve itself. | Harness² App. F (shared model bias) |

### Loop B: lessons from runs

| id | rung | idea | steal |
|---|---|---|---|
| B1 | R | **One candidate lesson per run, from a fresh reader.** At the end of `ship`, a fresh-context agent reads the run log and writes at most one `cue / lesson / evidence` (evidence = the log line), or `NO_ENTRY`. It lands in a pending pile in the repo. | military AAR → "always recorded", promotion separate; Harness² NO_ENTRY |
| B2 | P | **Lessons join retro's sort.** Pending lessons are sorted with retro findings: Accepted (read by later runs), Rejected (with reason), Backlog. No second ritual. | aviation ASRS → screened before it becomes an alert |
| B3 | R | **Lessons expire.** Each accepted lesson carries an expiry date. A run whose log shows the cue firing and the lesson followed renews it; nothing renews it, it lapses. | law → sunset clauses; software → flag expiry |
| B4 | P | **Library check in CI.** Fails when the library has an expired lesson, more than N lessons, or a lesson with no evidence line. | Google flaky-test quarantine; practitioners: checks over prose |
| B5 | R | **A lesson is a waiting room for a check.** A lesson accepted twice, or marked serious, must become a check or a skill edit (loop A), then leaves the library. | nuclear INPO → required action on serious reports |
| B6 | P | **Lessons scoped by path.** A lesson names the files it applies to; `build` reads only matching ones. | practitioners: route by path, keep root files short |
| B7 | P | **Lesson eval.** A scenario run with and without a given lesson; proves a lesson changes behavior. | Karpathy finding 4 |

### Across both

| id | rung | idea |
|---|---|---|
| X1 | L | **Every repeated mistake becomes a test, then a fix.** An accepted lesson that recurs becomes a failing eval scenario for the skill at fault; `istack evolve` then fixes the skill against it, and the lesson retires. **10x axis:** time from "the agent made the same mistake again" to a proven skill fix: about an hour by hand today → one command and a review. NEEDS-SHAPING: turning a real-run log line into a single-turn scenario is unproven. |

### Discard pile

- Nightly or scheduled evolution — owner chose "as written", not "Bigger" (L3).
- Lessons that apply without the owner's yes — owner ruled (L3).
- LLM-judge selection of the winner — per-edit judges near chance (held-out study); replaced by A4.
- Vector or embedding memory — the complaints are about junk, not recall; a short file suffices.
- Running Harness²'s Python code as a dependency — Linux, Vertex AI, sandbox-off Codex.
- Cross-domain library transfer — +0.5 to +2.9 in the paper; not worth the machinery at this size.

### Recommended six (budget)

1. A1 honest test set · 2. A2 `istack evolve` (with A3, A4, A5, A6, A7 as its rules, not separate
items) · 3. B1 one candidate lesson per run · 4. B2 lessons join retro's sort · 5. B3 + B4
expiry and the library check · 6. B7 lesson eval.

**Pushed out:** X1 (the Landscape item; NEEDS-SHAPING), A8 second-provider proposer, B5 lesson →
check, B6 path scoping. Each can come back by pushing one of the six out.

### Weak points of this round

- A1 is real work: roughly 2–4 new scenarios for each of 8 skills, and writing hard-but-fair
  scenarios is a judgment call the owner may want to review.
- The eval is single-turn (finding 3), so loop A can't fix behavior that only shows over a long
  run. Only X1 bridges that, and it's out of the six.
- The B3 renewal rule ("cue fired and lesson followed, seen in the log") needs a log format istack
  doesn't fully have yet.

## Phase 6 — Break it (the six, after L4)

### Deletion (Musk's rule on each)

| item | requirement questioned | proposed cut |
|---|---|---|
| A1 honest test set | "every skill gets ≥3 scenarios per tag and a baseline ≤ ~85" has no owner; the 85 is invented | **D1** Split and harden only the skill being evolved. `evolve` refuses to start (like climb's `insensitive`) unless that skill has ≥3 scenarios per tag and room above its baseline larger than the noise. This release does it for `plan` only (it already scores 77). |
| A2 evolve | parallel and sequential modes, k composers | **D2** Ship parallel mode only, default k=1 (most of Harness²'s gain is the first step). Sequential mode and k>1 come later. |
| B3 expiry | "a run's log shows the cue fired and the lesson was followed" needs a log format istack lacks | **D3** The same fresh reader from B1, reading the same log, also marks any accepted lesson that applied: "confirmed <date>, <log line>". No new log format. |
| B1, B2, B4, B7 | owners: ship (B1), retro (B2), CI (B4), evals (B7) | nothing to cut |

### Fights resolved by separation

- **F1 Who decides "better"**: separated by role. Contrastive reading proposes and composes; only
  the keep rule (plus the holdout) decides. Built into A2 as rule A4.
- **Compose or not** (research fight 3): separated by role. The composition is itself the candidate
  the keep rule measures, so a composition that hurts is reverted.
- **Retro's "never edits a steering file" vs accepted lessons being read**: separated by place.
  Lessons live in their own library file, not in AGENTS.md or a skill. The one write retro gains is
  "add the accepted lessons to the library", made at the owner's sort. This follows from L3. It
  needs an AGENTS.md and retro wording change, named in the ticket.
- **Pending lessons pile up if no retro is ever run**: separated in time. ship already offers the
  retro in one line, and the offer adds "N lessons waiting". Pending lessons also expire.

### Shape-check

No Landscape item is in the six. X1 stays **NEEDS-SHAPING**. First contact: a real log line must
become a single-turn scenario that fails for the right reason. At scale: one bad lesson-to-scenario
conversion could teach a skill the wrong thing. Depends on: A1 and A2 existing first.

### Pre-mortem: a year on, this shipped and it's embarrassing. Why?

1. **Skills full of magic words.** evolve kept edits that game keyword criteria, and real runs got
   no better. Guards: answer-free proposer, holdout confirm, and the owner reads the diff in the PR.
2. **Nobody could run it.** evolve refused on every skill for lack of room, and no one wrote the
   scenarios. Guard: D1 ships `plan`'s split with the first ticket and proves evolve on `plan`.
3. **The lesson pile turned into noise.** Trivial lessons came in, the owner stopped sorting, and
   the retro offer got ignored. Guards: at most one per run, `NO_ENTRY`, a cap, and pending
   lessons expire too.
4. **Surprise bill.** Guards: a hard `--budget` in dollars, default k=1, and the asserted ledger.
5. **Single-turn tests didn't move real work.** Guard: the launch post says so plainly, and X1 is
   next.

## Phase 7 — Assembled re-screen (L1–L4 plus D1–D3 if accepted)

- **[Musk]** After D1–D3, every remaining step has an owner. Nothing left to delete that I can see.
- **[Thiel]** With X1 deferred, this release is groundwork. Its own 10x is not shown, only the
  next release's. Honest framing: "the first kit whose memory has to re-earn its place", 10x on the
  share of remembered lessons that are true. That's unmeasured, and B7 is how it gets measured.
- **[Feynman]** Each claim now has a test: evolve on `plan` with a holdout, lessons via B7, and the
  library via B4. The weakest claim is still "real runs improve".
- **[Karpathy]** Two feedback loops, both measured, both cheap ($0.12–$0.30 per skill baseline).
- **[Taleb]** Worst case: an evolved `plan` misleads planning in every repo, or one bad lesson is
  read in one repo. Both are reverted by one commit, both caps hold, and the PR gate stays.
- **Coherence:** loops A and B don't touch in this release. That's fine as two tickets in one spec,
  and X1 is what joins them later.
