---
name: catch-up
description: Trigger when the user says "catch up", "catch me up", or asks where an old thread or stale PR stands. Verifies live GitHub and origin, drops obsolete work and settles the thread, or modernizes it into a 15-second ELI5.
---

# catch-up

Get the owner back into flow on an old thread with minimal cognitive load, or clear it out if the
work is no longer needed.

A "catch up" request authorizes closing this thread's own PRs and obsolete issues, posting a
teammate handoff comment, rebasing with `--force-with-lease`, cleaning up task-started resources
by recorded handle, and settling on **DROP**. **Never merge.** Never merge or close a teammate's PR.
Prefix every GitHub comment with the agent header from [ship](../ship/SKILL.md):

```md
> **agent: <agent name>** — posted on the owner's behalf
```

## 1. Check if the work is still needed

Fetch latest `origin` and verify against live GitHub and the current default branch:

- Was our PR already merged or closed?
- Does the problem still exist on the default branch (not fixed, removed, or obsoleted by newer
  architecture)?
- Is a teammate already further along (merged fix or further-along open PR)?
- Is it still significant enough to deserve the owner's attention?

Choose **DROP** only when the evidence is clear. Choose **CONTINUE** when the work is still needed
or when dropping is a borderline call.

## 2A. DROP — close, notify, clean up, settle

1. **Close:** Close this thread's open PR(s) and obsolete issues it opened, with a one-line reason.
   If closing in favor of a teammate's *open* PR, leave the shared bug or feature issue open for
   their PR to close.
2. **Notify:** If closed in favor of a teammate's open PR, comment on their PR (starting with
   `> **agent: <agent name>** — posted on the owner's behalf`) linking ours as closed in favor of
   theirs and asking them to let the owner know directly if theirs won't merge.
3. **Clean up:** Stop task-started processes and resources strictly by recorded handle —
   `istack serve stop <name>`, `istack env down`, recorded task ID, or verified PID after checking
   its command line — never by port, process name, or pattern. Leave shared data, unhandled items,
   and user-owned dirty worktree files untouched and note them. In T3 Code, call
   `unwatch_pull_request` if watching.
4. **Settle:** If every close and comment succeeded, call `t3_thread_organize` with `settle` as the
   last tool call when in T3 Code, then post a brief receipt. On any failure, report the blocker and
   leave the thread unsettled.

## 2B. CONTINUE — modernize and 15-second ELI5

1. **Modernize:**
   - Check base-branch changes since divergence for conceptual conflicts (changed APIs, invariants,
     or deleted/moved paths) — a clean rebase does not prove the implementation still fits.
   - If the goal still holds but the implementation no longer fits, stop before pushing and propose
     the smallest credible rewrite in the ELI5.
   - Otherwise run in this order:
     1. If the active checkout has uncommitted user edits, create a disposable worktree with
        `git worktree add --detach` at the branch head and run steps 2–5 inside it.
     2. Rebase onto the freshly fetched base, verify intent with `git range-diff`, and run focused
        checks. Use `istack` commands that wrap repo code (`istack heavy`, `istack prove run`)
        only in a repository the owner or team trusts; in any other, run checks directly inside
        the sandbox without `istack`.
     3. Confirm **auto-merge is off** and the PR is **not in a merge queue**
        ([ship](../ship/SKILL.md) §7).
     4. Push (`HEAD:<branch>` from a detached worktree) with `--force-with-lease` against the
        pre-rebase head SHA.
     5. On an open PR, re-prove receipts at the new head inside that checkout (without `istack`
        wrappers in an untrusted repository), update the PR body's `receipts` block so
        `istack/receipts` stays green, and run `istack ship watch` again ([ship](../ship/SKILL.md)
        §6) so the reported CI/review state is live.
     6. Remove that disposable worktree if you created one.
   - With no PR yet, rebase a clean local branch onto the latest base and leave dirty edits
     untouched.
2. **ELI5:** Leave the thread unsettled and summarize in plain English so the owner can scan it in
   15 seconds (no commit logs or diff play-by-play):
   - **What this is:** one sentence on the problem and why it still matters.
   - **Where it's at:** PR/issue link, what's built, rebase/rework status, and live CI/review state.
   - **What's left:** 1–3 bullets on actual blockers or remaining work.
   - **Next step:** one concrete action or single decision, recommendation first.
