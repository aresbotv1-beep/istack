<img src="assets/icon.svg" width="64" height="64" alt="">

# istack

**Receipts, not vibes.** An agent workflow for Claude Code, Codex and Cursor where every pull request
carries checked proof: the problem shown failing before the fix, before/after pictures of anything a
person can see, and an honest note on what could break.

> Formerly **mitchstack**. A repo still holding a `mitchstack.yaml`: rename it to `istack.yaml`.
>
> Status: under construction. Built with itself — every PR in this repo carries its own receipts.

## Skills

Pick the row that fits your task. The phrases are examples. To choose a specific skill,
name it directly, for example “Use istack’s `plan` skill” or `/istack:plan` in Claude Code.

| Skill | Say | What it does |
|---|---|---|
| [`groundbreak`](skills/groundbreak/SKILL.md) | “Use istack to grill me on this idea.” | Checks assumptions and settles open questions before planning. |
| [`plan`](skills/plan/SKILL.md) | “Slice this spec into tickets.” | Agrees on what to test and drafts tickets for your approval. |
| [`build`](skills/build/SKILL.md) | “Start the approved ticket.” | Reproduces the problem in an isolated worktree, then implements the change. |
| [`prove`](skills/prove/SKILL.md) | “Prove the fix.” | Shows the failure and the fix, with pictures for visible changes and steps to rerun the check. |
| [`ship`](skills/ship/SKILL.md) | “Ship this change.” | Gets an independent review, asks before opening the PR, then watches checks and feedback. You merge. |
| [`catch-up`](skills/catch-up/SKILL.md) | “Catch me up.” | Checks whether old work still matters, then updates the branch or retires obsolete work. See the warning below. |
| [`climb`](skills/climb/SKILL.md) | “Make this faster until p95 is under 200 ms.” | Tests one change at a time and keeps only gains larger than measurement noise. |
| [`retro`](skills/retro/SKILL.md) | “Run a retro.” | On request, finds friction in the run and files only the follow-ups you approve. |

## How it works

```
groundbreak ─▶ plan ─▶ [you approve the ticket]
build ─▶ prove ─▶ ship (review → your OK to open the PR → watch) ─▶ [you merge]
```

**`catch-up` can make changes.** It can rebase and force-push with a lease, close this thread’s
obsolete PRs and issues, comment on a teammate’s PR, stop task resources and settle the thread.
For status alone, skip this skill and ask for a read-only summary.
See [AGENTS.md](AGENTS.md) for the full contract.

## See it

The proof travels with the pull request, and a check on every pull request reads it. Proof made
on an older version of the change doesn't count:

![The check failing: the proof was made on an older version of the change](assets/demo/receipts-fail.png)

Proof made on the exact change being merged passes:

![The check passing: the proof matches the change being merged](assets/demo/receipts-pass.png)

Both are the real checker's output on two sample pull requests. Rebuild them with
`npm run build && node scripts/demo-pictures.mjs`.

## Install

One line per host:

| Host | Command |
|---|---|
| Claude Code | `/plugin install istack --marketplace aresbotv1-beep/istack` |
| Codex | `npx istack install --host codex` |
| Cursor | `npx istack install --host cursor` |

- **Claude Code** installs it as a plugin, so every skill is namespaced (`/istack:groundbreak`)
  and can never clash with one of yours. On Claude Code older than 2.1.275, use two steps:
  `claude plugin marketplace add aresbotv1-beep/istack` then
  `claude plugin install istack@istack`.
- **Codex** gets the skills in `~/.agents/skills/` and the contract in `~/.codex/AGENTS.md`.
  **Cursor** gets the skills in `~/.cursor/skills/`. Add `--project <repo>` to install into one
  repository instead (skills under `.agents/skills/` or `.cursor/skills/`, the contract in the
  repo's `AGENTS.md`), and `--hooks` to add two git hooks: pre-push runs the checks in
  `istack.yaml`, and post-checkout fails a branch switch in the main checkout, because agents
  build in worktrees. `--host all` does all three; `--dry-run` shows what would change.
- **It never overwrites anything it didn't write.** Skills install unprefixed by default (`build`,
  `catch-up`, `ship`, etc.). If you already have a skill with the same name (for example `plan` or
  `groundbreak`), that one is skipped and reported — add `--prefix` only if you want every istack
  skill installed under `istack-*` instead (`istack-plan`).
  The contract goes between `<!-- istack:begin -->` and `<!-- istack:end -->` markers;
  your text outside them is never touched. An existing git hook, skill file or contract block
  is left alone and never recorded as istack's, even when it is byte-identical. With
  `--prefix`, links between skills (`../ship/council.md`) are rewritten to the prefixed folders.
  Running the install again changes nothing.
- **Uninstall** with `npx istack uninstall --host codex` (same flags). It removes only the
  files it recorded in `.istack/install.json`, and keeps any you edited since. A record that
  names any path outside the host folders (`..`, an absolute path, or out through a symlink) is
  refused whole: exit 2, nothing changed.
- The skills also follow the [`npx skills`](https://github.com/vercel-labs/skills) layout
  (`npx skills add aresbotv1-beep/istack`); the no-overwrite promise above covers
  `istack install` only.

## Configure

Copy [`istack.yaml.example`](istack.yaml.example) to `istack.yaml` and check it:

```sh
npx istack config check
```

For local checks, CI scope and proposed branch protection, see [Developing istack](docs/development.md).

### Configure PR checks

Project installs report missing PR workflow jobs without modifying the workflow files. Set up these
jobs under `.github/workflows/`:

- `istack/quality` runs the project's `istack.yaml` checks on each pull request, including when its
  target branch changes. See the
  [quality workflow](.github/workflows/quality.yml).
- `istack/receipts` checks the PR body against the current head. Use the
  [pinned receipts action](action/receipts/README.md).

Include `opened`, `edited`, `synchronize`, and `reopened` in both jobs' `pull_request` activity
types. The edit trigger covers target branch changes and updated receipt text.

`istack ship watch` requires both jobs and the target branch's required status checks to pass on the
current head before handing off the PR. A skipped or neutral required check blocks the handoff.
Add this as the first configured step of each iStack CI job, including any opt-in receipts job:

```yaml
- name: 'iStack PR #${{ github.event.pull_request.number }} base ${{ github.event.pull_request.base.ref }}'
  run: 'true'
```

GitHub records the evaluated step name on the job. The watcher matches the PR number and base
branch there before comparing runs on the current head. Older workflows need this step and a
fresh run before the watcher can credit their iStack checks.
The watcher waits while a newer job is queued without steps. The
[receipts workflow](.github/workflows/receipts.yml) also records the SHA-256 digest of the body from
the triggering event. The watcher checks that digest against the current description, including
edits made on the same commit.
App-specific requirements need a check run with the configured App ID. GitHub's legacy commit
status response provides no App ID for the watcher to verify. The watcher treats the verifier's
recorded opt-out as a skip and keeps failures from runs that did opt in.
Require the two standard checks in GitHub and protect the workflow files when setting up the
repository's merge rules.

## Answering PR feedback

`istack ship watch` checks draft status, required reviews and GitHub’s merge state alongside CI.
It waits while GitHub computes the result. A request for changes stays open until it is dismissed
or the same reviewer approves the current head. A written reply alone cannot clear that request.

For a top-level comment or review, post a new comment from the PR author’s account. Put one
`Answers:` line per item immediately below the agent header, then explain what changed or why.
Use the exact URL printed by the watcher or the GitHub node ID.

```md
> **agent: example** — posted on the owner's behalf

Answers: https://github.com/acme/app/pull/7#issuecomment-1
Answers: https://github.com/acme/app/pull/7#pullrequestreview-1

Split the example and added the requested screenshot under Evidence.
```

Status updates and earlier replies without a reference leave the item open. If the feedback
changes, post a fresh answer. For inline feedback, reply in that thread with the agent header
and your explanation, or use GitHub’s resolution after addressing it.

## Shared machines

When several agents work on one machine, the skills keep them from filling its memory:

```sh
istack machine check                 # exit 0: ok to start heavy work; 75: wait
istack heavy -- npm test             # waits for a free slot, runs at background priority
istack serve --port 4310 --ttl 24h --name demo -- npm run start
istack serve list                    # every demo server: owner, port, expiry, alive or not
istack serve stop demo
```

- Heavy jobs (suites, builds, browser walks) take one of a few slots and wait while swap or disk
  is past its limit. A job runs with no controlling terminal and gets only stdin, stdout, stderr
  and its slot.
- Demo servers get an owner and an expiry (`--ttl`, default 24 h; `--keep` for none;
  `serve extend` to change it), with `PORT` set for the command. Run demos from a production
  build, not a development server.
- Limits are per machine, in `~/.istack/machine.yaml` (`$ISTACK_HOME/machine.yaml`), never in a
  repo. Without the file the defaults apply. `istack machine install` writes it with every key
  commented out, as below; uncomment a key only to change it (a commented key keeps following
  the default, so `swapUsedMaxGb` keeps tracking this machine's RAM):

```yaml
# swapUsedMaxGb: 16   # wait while more swap is in use; default: this machine's RAM in GB (16 on a 16 GB Mac)
# swapOutMaxMBps: 1   # wait while the machine writes more than this to swap per second
# diskFreeMinGb: 10   # wait while the disk has less free space
# slots: 2            # heavy jobs at once
```

- Agents in a sandbox (Claude Code's agent sandbox, for one) must run these commands outside it:
  inside, the readings show as unknown and slots and leases cannot be written. For Claude Code,
  list `istack` under `sandbox.excludedCommands` in the user settings, so it runs outside the
  sandbox without a permission prompt.
- That exemption also runs the wrapped command (`npm test`, `npm run start`) outside the sandbox.
  Use `istack heavy` and `istack serve` only in repositories you trust; in any other repository,
  run its commands inside the sandbox without them.

## Why

I came to software from construction, where every change on a job site gets a before photo, an
after photo and a sign-off. istack holds agents to the same standard.

## Credits and license

Standing on the work of Matt Pocock, Theo Browne, Lauren Tan, Garry Tan, Michael Shimeles and
others — see [CREDITS.md](CREDITS.md). MIT, see [LICENSE](LICENSE).
