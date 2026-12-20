# Launch post — Harness² loops (LOCKED L3, 10x line softened at L4, held-back line reworded at P2)

**istack now learns from its own runs, and has to prove every lesson.**

Two new loops, borrowed from Google's Harness² and fixed where it's weakest.
`istack evolve plan` reads the skill's failed test runs and has agents propose edits. It tries each
edit, combines the ones that helped, and keeps the result only if it beats today's score by more than the noise **and doesn't get worse on
test scenarios it never saw**. You get one PR with the decision log.
After every real run, istack may write **at most one lesson** to a waiting pile: "when X, do Y,
because of this line in the log". The ones you accept are read by the next run, and each one
**expires** unless later runs keep confirming it.
Other agents' memory fills up with junk. Here, a lesson has to keep earning its place.

Fine print: the tests are single replies, not whole runs, so `evolve` improves what a skill makes
the agent do first. Turning a repeated real mistake straight into a test and a fix comes next.

**For whom:** one owner running agents across several repos.
**10x axis (this release):** the share of remembered lessons that are true. Unmeasured; the lesson
eval (B7) is how it gets measured. The "repeat mistake → proven fix in one command" claim belongs
to the next release (X1).
**Budget:** 6 items.
