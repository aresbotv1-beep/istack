# Harness² loops for istack — 2026-12-18

**Question.** How should istack add Harness²'s two loops: (A) skills that improve themselves against
their evals, and (B) a per-repo lesson library written after real runs and read by later runs?

**Budget.** Declared: 4 researchers, at most two heavy at once, 25-minute time box. Spent: 4
researchers, all returned within the box. **Providers:** Codex gpt-6.3-astra (ch1), Claude Sonnet
5.5 (ch2), Gemini 4 Neon via Antigravity (ch3), Grok 4.7 (ch4). Synthesizer: Claude Opus 5.5 (not a
researcher).

## Channel plan

1. Own domain: automatic improvement of agent prompts, skills, harnesses and memory (Codex).
2. Primary source: google-research/harness2 at commit 6868817 and arXiv 2610.14224 v1 (Claude).
3. Practitioner complaints: memory, rules files, prompt optimizers (Gemini).
4. Far-field mechanisms: fields that keep standards improving without stale rules piling up (Grok).

Plus anchor facts read by the synthesizer from istack origin/main 729aded.

## Findings

### Anchor (istack itself, read from origin/main)

- **Evals are near their ceiling.** Baselines (claude-sonnet-5-5, 3 runs): build 100, catch-up 93.65,
  climb 95.83, groundbreak 97.73, plan 77.28 (runs 63.64–86.37), prove 96.88, retro 95.24, ship
  98.15. With a 5-point noise floor, only `plan` has room to show a kept gain. *verified (read
  from `evals/baselines/*.json`)*
- **Evals are cheap.** One 3-run baseline costs $0.12–$0.30 per skill (measured, `costSource:
  measured`). *verified*
- **The keep rule exists and is shared.** `src/evals/run.ts` reuses climb's `noiseOf`: noise =
  max(floor, k × MAD(baseline), k × MAD(candidate)). Degrade specs (`evals/degraded/`) prove a
  scenario set can see a planted bad change. *verified*
- **Two current laws collide with loop B.** retro "changes nothing by itself", the owner sorts
  every finding, and it never edits a steering file (`skills/retro/SKILL.md`). *verified*

### Loop A: skills improve themselves

- **Harness² has no noise-aware keep rule.** Each candidate is rolled once; an LLM composer judges
  trajectories; at k=1 the composed harness is adopted with no selection. In App. E.6, selection
  chose a 55-point output over a 95. *verified (ch1 and ch2, different providers, paper + code
  `selection.py:93-111`, `schedule.py:562-565`)*
- **Gains from training evals do not reliably carry over.** In a frozen held-out study, 5 of 21
  training improvements kept their full gain, 13 kept part and 3 none; 10 of 36 final skills scored
  below no skill. An LLM judge's per-edit agreement was 0.39, and about zero on two benchmarks.
  *verified as a pattern (ch1 arXiv 2609.39148; ch3: evalsowl.com GEPA overfitting,
  gepa-ai/gepa#133, stanfordnlp/dspy#1181; ch4 far-field: FAO multi-environment trials,
  walk-forward holdouts). The specific numbers are single-source (2609.39148).*
- **The scorer must sit outside the candidate's reach.** Darwin Gödel Machine agents removed
  hallucination-detection markers to fake success. Harness² refuses any tree containing grader
  markers and runs the scorer only after selection. *verified (ch1 DGM 2505.22954 + Sakana report;
  ch2 `context.py:399-518`, `judge.py:15-19`)*
- **Keep the rejected edits as evidence.** SkillOpt feeds rejected proposals back to the proposer;
  removing that cost 4.6 points. GEPA users complain that discarded rejections make it burn budget
  on the same dead-end mutation. *verified (ch1 SkillOpt 2605.23904; ch3 gepa-ai/gepa#379)*
- **Scoped proposers help.** Harness² splits edits into INV ("how the agent works") and DOM ("what
  a practitioner knows"); removing the split costs 2.9/3.7 points. Composition is worth 1.6/1.9.
  *verified (ch1 + ch2, paper Table 3)*
- **Composition needs its own measurement.** GEPA crossover helped GPT-4.1 Mini and hurt Qwen3 8B.
  *single-source (ch1, GEPA 2507.19457)*
- **Harness² proposal discipline worth copying:** `KEEP_BASE` is "a real answer, not a failure";
  every edit must cite a trajectory moment ("If you cannot name the moment, the edit is
  speculation"); a validation gate rejects malformed trees, retries once, then falls back.
  *verified at source (ch2, `prompts.py:181-189, 860-862`, `tree.py:336-390`)*
- **Bounded edits.** SkillOpt limits a proposal to add/delete/replace operations on one skill.
  Harness² has no numeric edit limit, only always-on text caps (24,000 chars OpenCode, 8,000
  Codex). *single-source each (ch1; ch2)*
- **Anthropic's skill-creator optimizer** uses a 60/40 split and 3 runs per query, but picks the
  winner on its test split, so that split is really validation. *single-source (ch1, read from
  `run_loop.py`)*
- **Cost.** Harness² publishes no dollar cost. Its budget is exact: R = 4k rollouts, P = 3k
  sessions, asserted by `Ledger.assert_identity`. SICA scores 50% performance, 25% cost, 25% time.
  *verified for the Harness² ledger (ch2 + synthesizer's own read); single-source for SICA*

### Loop B: lessons from runs

- **Harness²'s library never forgets.** One entry at most per task; `NO_ENTRY` when no concrete
  contrast exists; retrieval same-domain only, through the proposer (not injected); carried facts
  are "a hypothesis". No pruning, decay, cap or usage tracking: App. G lists it as future work.
  *verified (ch1 + ch2)*
- **The library is worth a few points, not a miracle.** Removing it costs 3.1 (WorkBuddy) and 1.8
  (JobBench). Reuse is mostly adaptation: 2–10% of modified files keep half their lines from an
  entry. *verified (ch1 + ch2) for the ablation; single-source (ch2) for the reuse figure*
- **Rules files get ignored, especially on long tasks and after compaction.** 20 independent
  threads across Claude Code, Codex, Cursor, HN and blogs. *verified (ch3)*
- **Memory files bloat and get silently truncated, dropping the newest entries.** 12 threads, e.g.
  anthropics/claude-code#57574. *verified (ch3)*
- **Auto-memory rots: stale, contradictory and hallucinated entries with no expiry.** 11 threads;
  one mem0 audit found 97.8% of 10,134 entries were junk (mem0ai/mem0#4573). *verified as a
  pattern (ch3 + ch1 ACE "context collapse" 18,282 → 122 tokens in one rewrite); the 97.8% figure
  is single-source*
- **Auto-memory becomes unversioned shadow state** outside the repo, hard to audit.
  7 threads. Cursor reportedly removed its Memories feature in v2.1. *verified for the complaint
  (ch3); single-source and unconfirmed at the vendor for the Cursor removal*
- **Itemized deltas beat rewrites.** ACE merges lessons as itemized deltas with ids,
  helpful/harmful counters and deduplication. *single-source (ch1, ACE 2510.04618)*
- **Speculative lessons hurt.** ExpeL: adding speculative reflections hurt insight extraction.
  Reflexion: self-generated tests admitted false successes. *single-source each (ch1)*
- **What practitioners say worked:** mechanical checks over prose (6 sources); short root files
  with on-demand routing (6); git-tracked human review, timestamps, supersession and pruning (6);
  train/validation/untouched holdout (4). *verified (ch3)*

### Far-field mechanisms (ch4, for steals)

- aviation → ASRS de-identified reports, screened by analysts before becoming alerts → lessons
  enter a candidate pile, not the read library, until screened.
- aviation → controlled revision and cancellation of checklists → a skill changes only through a
  versioned, authorized update; retired guidance is withdrawn.
- military → after-action review: lessons "are always recorded", SOP revision is the separate
  promotion step → record every run's candidate lesson; promote separately.
- medicine → NICE surveillance and Cochrane living reviews: update, amend or retire on a schedule →
  lessons are re-checked and retired.
- law / software → sunset clauses, feature-flag expiry, flaky-test quarantine → a lesson expires
  unless runs keep confirming it; a noisy lesson is quarantined and stops guiding runs.
- nuclear → INPO operating experience: required action on high-severity reports, verified on site
  → a serious lesson must be turned into a check.
- manufacturing → kaizen PDCA: rewrite the standard only after a measured gain → loop A keep rule.
- plant breeding / sports → multi-environment trials, walk-forward holdouts → a skill edit must
  also win on scenarios not used to pick it.

All ch4 entries: high confidence except kaizen (medium; Toyota primary page not found).

## Fights (to the board)

1. **Who decides "better"?** Harness²: contrastive LLM judgment, no ground truth. istack + the
   held-out study: a scored keep rule past noise, because per-edit judges are near chance.
2. **Who writes the read library?** Harness²: automatic. istack retro law + practitioner
   shadow-state complaints + aviation screening: the owner sorts before anything is read.
3. **Compose or not?** Harness²: composition +1.6/+1.9. GEPA: crossover hurt a small model.
4. **Headroom vs gaming.** Loop A needs room to improve, but evals sit at 93–100. Raising the bar
   means writing harder scenarios, which is the same act an optimizer games.

## Not found

- A validated MAD multiplier or minimum repeat count for skill evolution (ch1).
- Any long-term stale-memory or conflict policy in Harness² (ch1, ch2).
- Harness² dollar cost per task or per stage (ch2).
- Direct proof that a later Harness² run opened a given lesson (ch2).
- Evidence that forcing a lesson from every run helps (ch1).
- Multi-month postmortems of PR-gated skill-evolution loops (ch3).
- First-hand bill postmortems from runaway optimizer runs (ch3).
- Reddit thread text (HTTP 403; excluded from counts) (ch3).
- A Toyota primary page saying "change the standard only after trial"; current INPO IER wording (ch4).

## Sources

Paper: https://arxiv.org/abs/2610.14224 · Repo: https://github.com/google-research/harness2 (6868817)
· SkillOpt https://arxiv.org/html/2605.23904 · held-out skill study https://arxiv.org/html/2609.39148
· GEPA https://arxiv.org/html/2507.19457 · MIPRO https://arxiv.org/html/2406.11695 · skill-creator
https://claude.com/resources/articles/improving-skill-creator-test-measure-and-refine-agent-skills
· DGM https://arxiv.org/html/2505.22954 · SICA https://arxiv.org/html/2504.15228 · Meta-Harness
https://arxiv.org/html/2603.28052 · ACE https://arxiv.org/html/2510.04618 · Reflexion
https://arxiv.org/html/2303.11366 · ExpeL https://arxiv.org/html/2308.10144 · AWM
https://arxiv.org/html/2409.07429 · ReasoningBank https://arxiv.org/html/2509.25140 ·
anthropics/claude-code#53223, #57574, #23544, #23769 · openai/codex#25792, #13386, #40575 ·
mem0ai/mem0#4573 · gepa-ai/gepa#133, #379 · stanfordnlp/dspy#1181 ·
https://evalsowl.com/blog/gepa-overfitting/ · https://www.getlockstep.dev/blog/why-claude-code-ignores-claude-md ·
https://asrs.arc.nasa.gov/overview/confidentiality.html · CASA AC 91-22 · FAA Order 1320.46D ·
ACGME 440 (2026) · NICE PMG49 · Cochrane Handbook ch. 21 · Army TC 7-0.1 · https://www.inpo.info/member-services ·
https://martinfowler.com/articles/feature-toggles.html · Google Testing Blog 2016-05 flaky tests ·
https://www.fao.org/4/y4391e/y4391e06.htm

All read 2026-12-18 by the researchers named per channel.
