# Debugging a bug that resists

Read this when a fix did not hold, a test fails only sometimes, or the cause is not obvious.
Adapted from Jesse Vincent's superpowers (systematic debugging), in our own words.

## 1. Reproduce it on demand

Make the failure happen before you touch anything. A flaky failure is reproduced by running
it in a loop until it fails, and counting: "fails 1 run in 5" is the baseline every fix is
judged against. No repro, no fix: a fix you cannot show failing first is a guess.

## 2. Read what you already have

The error, the log, the stack trace. They often name the cause outright ("element is disabled",
"connection refused"). Read them to the end before forming a theory.

## 3. Trace the symptom back to its cause

Start where it fails and walk back through the call chain: what produced this value, what set
this state, what enables or disables this element, and what that depends on. Stop at the first
point where the behaviour is wrong, not where it shows. Fix it there.

## 4. Wait on the condition, never on the clock

A longer timeout, a sleep or a retry hides a race; it does not fix one. Wait for the condition
the code needs: the total has loaded, the button is enabled, the request has returned. If the
code gives no signal to wait on, that missing signal is the bug.

## 5. One test breaks only alongside others

The failing test passes alone: another test leaves state behind. Bisect the test list (run
the first half with the failing test, then the half that still fails) until one polluter is
left. Fix the leak, not the order.

## 6. Two failed fixes

Two fixes on the same point that did not hold mean the diagnosis is wrong. Before a new
diagnosis, ask whether the design is the problem: a component fighting its framework, two
sources of truth, a timer patching over missing state. Say so in the report instead of guessing
a third time.

## 7. Keep the proof

The repro is the red receipt; the same check passing is the green one. Add one focused test
that fails for this bug, so it cannot come back unnoticed.
