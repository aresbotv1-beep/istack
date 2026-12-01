# Ticket graph: iStack machine guard

Spec: [machine-guard.md](machine-guard.md). Target repo `aresbotv1-beep/istack` at `main` 087f13a.

## Run shape

- Spec run. One integration branch `isaac/machine-guard`, each ticket in its own worktree branched from
  it. At most two implementers at once, on the disjoint files listed per ticket.
- Tickets merge into the integration branch with merge commits. One draft PR opens after the first merge.
  One integration review at the end. **One pull request.**
- Builder: Claude (Opus) per ticket. Reviewer: Codex gpt-6.2-sol (different provider). Plus a
  fresh-context Claude review of the whole run before the PR.
- Machine checks for every ticket (from istack's `istack.yaml`), each must exit 0: `npm run build`,
  `node dist/bin/istack.js config check`, `npm test`, `npm run typecheck`, `npm run lint`.

## Graph

```mermaid
graph LR
  MG1[MG-1 serve with a lease] --> MG2[MG-2 reaper + launchd install]
  MG3[MG-3 machine check + heavy queue] --> MG4[MG-4 monitor + alert]
  MG2 --> MG4
  MG1 --> MG5[MG-5 contract + skills]
  MG3 --> MG5
```

MG-1 and MG-3 run in parallel (disjoint files). MG-2 follows MG-1. MG-4 follows MG-2 and MG-3. MG-5 is
last.

---

# MG-1 — Demo servers started through iStack carry an owner and an expiry

## The ask
- **Change:** an agent starts a demo server through iStack. The server is recorded with who started it,
  where, on which port and until when, and it can be listed and stopped by name.
- **Could break:** a server started this way doesn't answer on its port, or a stop leaves a child
  process running.
- **You'll know I'm wrong:** the list shows a server that isn't actually running, or a port still
  answers after it was stopped.

## Scope
- `istack serve [--name] [--ttl 24h] [--keep] [--port <n>|--lease <portname>] -- <cmd>` starts `<cmd>`
  detached in its own process group, with logs to `~/.istack/machine/logs/<name>.log`. It records a lease
  in a machine-wide registry at `~/.istack/machine/servers.json`: name, owner (agent/session label),
  cwd, port, pid, process-group id, process start time, started-at, expires-at, keep.
- It confirms the port answers the started process before reporting success (contract law: a port must
  answer your own process).
- `istack serve list [--json]` shows each lease and whether it is alive (pid plus start time match), and
  flags any lease expiring within 1 h.
- `istack serve stop <name>` sends TERM to the process group, then KILL after 10 s, and removes the
  lease. `istack serve extend <name> --ttl` changes the expiry.
- Port: reuses `env/ports.ts` leasing when `--lease` names an env port; otherwise `--port`.

## Out of scope
- Expiry enforcement (MG-2). Admission checks (MG-3). Choosing dev vs production mode: the caller passes
  the command; MG-5 tells agents to pass a production command.

## Designated builder
Claude Opus, one session.

## Independent reviewers
Codex gpt-6.2-sol.

## Files and reuse
- **Owns:** `src/serve/**`, `test/serve/**`, a `serve` entry in `src/cli.ts`.
- **Reuses:** `src/env/ports.ts` (lease and port check), `src/result.ts`, the existing CLI io pattern in
  `src/env/cli.ts`.
- **Blocked by:** none.

## Acceptance
- **Observable:** start the fixture HTTP server via `istack serve`, `curl` its port (200), see it in
  `serve list --json` with every field, `serve stop`, then `curl` fails and no process in its group remains.
- **Machine checks:** the five istack checks, exit 0.

## Required evidence
- Red→green: a test that a stopped server's child process (fixture spawns a grandchild) is gone. It
  fails on a naive pid-only kill and passes with the process-group stop.
- Output pair: `serve list --json` before and after `stop`.

## Decided for you
- Command name `istack serve`. Default TTL 24 h. Registry in `~/.istack/machine/` (machine-wide, because
  servers from many repos share one Mac). Logs per server name.

## Before asking for the yes
- [x] The ask is three plain sentences with no file names or acronyms.
- [x] Every section is filled.
- [x] Facts checked against istack `main` 087f13a (env/ports.ts exists; no serve command; no TTL).
- [x] No open pull request in istack (0 open, 2026-11-30).
- [x] Challenges listed as questions, below.
- [x] No product code written.

---

# MG-2 — Expired servers are stopped automatically; unowned ones are reported

## The ask
- **Change:** every ten minutes the machine stops demo servers whose time is up and lists any server
  nobody registered, without touching it.
- **Could break:** a server Isaac still has open gets stopped because nobody kept or extended it.
- **You'll know I'm wrong:** a kept server disappears, or a server iStack didn't start gets stopped.

## Scope
- `istack reap [--json] [--dry-run]`: for each lease, if it is expired and not `keep`, stop it (MG-1's
  stop) and log it. Dead leases (pid gone or start time changed) are dropped. It lists listening TCP
  processes that are not in the registry as `unleased` with pid, port, cwd and age. **It never signals
  them.**
- `istack machine install`: writes a user LaunchAgent (`~/Library/LaunchAgents/dev.istack.machine.reap.plist`;
  one plist per job, so MG-4 adds `dev.istack.machine.sample.plist` beside it)
  that runs `istack reap` every 600 s with `ProcessType=Background` and `LowPriorityIO`, plus a log path.
  `istack machine uninstall` removes it. On Linux it prints the equivalent systemd user timer instead of
  installing it.
- Writes `~/.istack/machine.yaml` with defaults if absent (never overwrites).

## Out of scope
- The sampler and alerts (MG-4 adds a second job to the same installer). Loading the agent on the mini
  (rollout yes).

## Designated builder
Claude Opus, one session.

## Independent reviewers
Codex gpt-6.2-sol.

## Files and reuse
- **Owns:** `src/serve/reap.ts`, `src/machine/install.ts`, `src/machine/config.ts`, `test/machine/install*`,
  `test/serve/reap*`, `templates/launchd/**`.
- **Reuses:** MG-1 registry and stop. `src/install/` patterns for writing files the owner can see.
- **Blocked by:** MG-1.

## Acceptance
- **Observable:** with a fixture registry and an injected clock, `reap --json` stops the expired leased
  fixture server, keeps the live and `--keep` ones, and lists an unregistered fixture listener as
  `unleased` while it keeps answering. `machine install --dry-run` prints a plist that `plutil -lint` accepts.
- **Machine checks:** the five istack checks, exit 0.

## Required evidence
- Red→green: a test that an unregistered listener survives `reap`. A port-only reaper would fail it.
- Output pair: `reap --json` with the clock before and after expiry.

## Decided for you
- Every 600 s. `unleased` is report-only. The LaunchAgent label is `dev.istack.machine.reap`: one plist
  per job (changed at build from `dev.istack.machine`, so MG-4's sampler is a second file, not an edit).

## Before asking for the yes
- [x] All boxes as MG-1.

---

# MG-3 — Heavy jobs check the machine first and wait their turn

## The ask
- **Change:** before a heavy job (tests, builds, transcription, browser walks), an agent asks iStack
  whether the machine has room. Heavy jobs go through a small shared queue, so no more than two run at
  once, at low priority.
- **Could break:** a job waits forever because the machine never looks "ready", or the queue lock is
  left behind after a crash and blocks everyone.
- **You'll know I'm wrong:** a third heavy job starts while two are running, or jobs stay queued on an
  idle machine.

## Scope
- `istack machine check [--json] [--interval 5]`: reads swap used/free, swap-out rate over 5 s, load,
  free disk, and memory pressure (informational only). It returns `ok` or `wait` with the reason.
  Defaults: wait when **swap used > the machine's RAM size** (was 4 GB; see the ruling below),
  swap-outs above **1 MB/s**, or disk < 10 GB free on the
  working directory's or `ISTACK_HOME`'s volume (the smaller counts). Exit 0 on `ok`, 75 (temporary
  failure) on `wait`. Limits live in `<home>/machine.yaml`, with bounded ranges.
- Each metric is read on its own. One that cannot be read or does not parse is listed under `unknown`
  in `--json` and never cancels another metric's verdict. Gating metrics fail **open** but loudly:
  `heavy` and `check` print a warning naming the metric (a stuck queue is worse than one unmeasured
  start). Load and memory pressure never gate.
- Readers: macOS (`sysctl vm.swapusage`, `vm_stat`, `sysctl vm.loadavg`, statfs) and Linux
  (`/proc/meminfo`, `/proc/vmstat`, `/proc/loadavg`). Readings can be injected for tests.
- `istack heavy [--slots N] [--wait-max 30m] [--poll 5s] [--interval 5] [--no-background] -- <cmd>`:
  takes one of N slots (default 2, at most 64) under `~/.istack/machine/slots/`. Each slot is a
  regular, singly linked 0600 file opened without following symlinks and guarded by flock. The job
  runs in its own session and process group, gets the locked descriptor as fd 9 (and only stdin,
  stdout and stderr besides), and the slot's note (one line of JSON) records its session. The slot
  stays taken while the file is locked or that session has members started since the note, so it
  lasts as long as the whole job tree, including children of launchers that close inherited fds or
  move to their own process group, and frees when the last of them exits, `kill -9` included. A
  note heavy cannot read counts as busy. Stop signals go to the job's process group. Jobs have no controlling terminal, so
  interactive prompts won't work. It re-runs `machine check` before starting and waits with a printed
  reason that names the slot file and how to find its holders; no job starts on an attempt after
  `--wait-max`. It runs the command at background priority (`taskpolicy -c background` on macOS,
  `nice -n 10` on Linux) and passes the exit code through. A nested `istack heavy` runs straight
  through only when its own session is the outer slot's recorded session and that slot is locked; it
  then runs its command in that same session. A copied `ISTACK_HEAVY_SLOT` gets no pass. Paths in
  printed commands are shell-quoted, and every directory under `ISTACK_HOME` is checked before
  anything is created.

### Why the rule changed from the gate-1 draft (accepted in review, 2026-11-30)
- **Swap used, not swap free.** macOS grows swap on demand, so "free" is usually under 1 GB on a
  healthy Mac and 0 before the first swapfile; a "free < 4 GB" rule would queue jobs forever on an
  idle Mac (the "you'll know I'm wrong" case). Measured during the build: total swap grew from 13312M
  to 14336M while free fell from 1094M to 639M. A Linux box with little or no swap has the same
  problem. Swap used matches the spec's north star ("swap used stays under 4 GB"). The free floor
  remains available as `swapFreeMinGb`, off by default.
- **Swap-used limit = RAM size (owner ruling, Isaac, 2026-12-01, "Size of RAM").** The default
  `swapUsedMaxGb` is the machine's physical RAM in GB (`os.totalmem()`, rounded to the nearest GB);
  an explicit `machine.yaml` value still wins. A 16 GB MacBook sits at about 14 GB of swap used on a
  normal day, so the 4 GB default told agents to wait almost always. The swap-out rate gate stays as
  it is and catches active thrashing.
- **MB/s, not pages/s.** A page is 16 KB on Apple silicon and 4 KB on most Linux, so one pages/s
  threshold would mean four times as much on one machine as on the other.
- **The slot belongs to the job tree, not the wrapper.** A slot freed while its job keeps running
  breaks the cap. The cost, on purpose: a job that leaves a process behind keeps its slot until that
  process exits. A job that deliberately escapes its session (setsid) and closes fd 9 is out of scope.

## Out of scope
- Killing anything. The monitor (MG-4). Per-process memory caps.

## Designated builder
Claude Opus, one session (parallel with MG-1).

## Independent reviewers
Codex gpt-6.2-sol.

## Files and reuse
- **Owns:** `src/machine/readings.ts`, `src/machine/check.ts`, `src/machine/heavy.ts`,
  `test/machine/check*`, `test/machine/heavy*`, a `machine` and `heavy` entry in `src/cli.ts`
  (coordinate the one-line `cli.ts` edit with MG-1 at merge).
- **Reuses:** `src/result.ts`, the CLI io pattern.
- **Blocked by:** none.

## Acceptance
- **Observable:** injected readings flip `check --json` between `ok` and `wait` with the right reason.
  Three `istack heavy -- sleep 3` started together finish in two waves. A slot stays taken while its
  job runs, even if the `heavy` wrapper is killed with `-9`, and frees within one poll once the job
  tree is gone. On this Mac, `check --json` values match `sysctl vm.swapusage` taken the same
  second.
- **Machine checks:** the five istack checks, exit 0.

## Required evidence
- Red→green: the three-sleeps timing test (fails with no queue, passes with 2 slots). The stale-lock
  test (fails with plain lock files, passes with process-held locks).
- Output pair: real `check --json` next to `sysctl vm.swapusage` on macOS.

## Decided for you
- Thresholds: swap used > the machine's RAM size (4 GB at gate 1; RAM size by the 2026-12-01
  ruling), swap-out > 1 MB/s, or disk < 10 GB means `wait` (see "Why the rule changed" above). 2 slots. Exit code 75 for `wait`. Background priority by default
  (`--no-background` to opt out).

## Before asking for the yes
- [x] All boxes as MG-1.

---

# MG-4 — A once-a-minute record of the machine, with a warning before it gets bad

## The ask
- **Change:** the machine writes a one-line health record every minute: how full memory, swap and disk
  are, and which five programs use the most. When it crosses a warning line, it sends a short alert.
- **Could break:** alerts fire constantly and get ignored, or the alert leaks project or client names.
- **You'll know I'm wrong:** you get more than a few alerts a day on a normal day, or an alert shows a
  file path or a project name.

## Scope
- `istack machine sample`: appends one JSON line to `~/.istack/machine/samples.jsonl` (rotated daily,
  7 days kept): time, load, swap used/free, swap-out rate, free disk, pressure, top 5 by footprint (pid,
  command name, MB), live and expired lease counts, unleased count.
- Alerts: if `alert.url` is set in `machine.yaml`, it POSTs a short text with **numbers only** (no paths,
  names or command lines) on crossing *warn* (swap used > 8 GB over 5 samples spanning at least about
  4 minutes, or disk < 20 GB) and *alarm* (swap used > 16 GB, or disk < 10 GB). Repeats are suppressed
  for 60 min per level, and it sends one "back to normal" message, only after a delivered warn or
  alarm and only once the readings are known and back under the line. All lines are keys under
  `alert:` in `machine.yaml`.

### Why the rule changed from the gate-1 draft (at build, 2026-11-30)
- **Swap used, not swap free**, as in MG-3. macOS keeps free swap small on a healthy machine: the
  build Mac measured 0.93 GB free with 14 GB used, so a "swap free < 1 GB" alarm would page on an
  ordinary day. The swap-free alarm stays available as `alert.alarmSwapFreeGb`, off by default.
- Defaults for a 16 GB Mac: warn at twice the north star's 4 GB swap-used target, alarm at a whole
  RAM's worth of swap (the 2026-11-30 incident sat at 37.5 GB). Since the 2026-12-01 ruling sets
  `machine check`'s swap-used limit to RAM size, on a 16 GB Mac the alarm line and the check limit
  coincide at 16 GB: by the time heavy jobs are told to wait on swap, the owner is being paged.
- `istack machine status`: a human summary of the last hour from the samples file.
- `machine install` adds a second LaunchAgent job: `sample` every 60 s.

## Out of scope
- Dashboards, Prometheus, history beyond 7 days. Choosing the alert service (challenge C3).

## Designated builder
Claude Opus, one session.

## Independent reviewers
Codex gpt-6.2-sol.

## Files and reuse
- **Owns:** `src/machine/sample.ts`, `src/machine/alert.ts`, `src/machine/status.ts`, `test/machine/sample*`,
  `test/machine/alert*`; an edit to `src/machine/install.ts` (after MG-2 merges).
- **Reuses:** MG-3 readers, MG-1 registry, MG-2 installer and config.
- **Blocked by:** MG-2, MG-3.

## Acceptance
- **Observable:** with injected readings stepping down, `sample` writes lines and POSTs exactly one warn,
  one alarm and one recovery to a local test listener. The payload contains no `/` and no command names.
  `machine status` summarises the fixture hour.
- **Machine checks:** the five istack checks, exit 0.

## Required evidence
- Red→green: a payload-privacy test (fails if any path or command name appears). A no-repeat test (fails
  if a held condition re-alerts within 60 min).
- Output pair: three sample lines plus the received alert bodies.

## Decided for you
- 60 s cadence. Thresholds above. 7-day retention. Numbers-only alert text.

## Before asking for the yes
- [x] All boxes as MG-1.

---

# MG-5 — The iStack rules and skills tell every agent to use it

## The ask
- **Change:** iStack's contract and its build, prove and ship skills tell every agent (Claude and Codex)
  to check the machine before heavy work, to start demo servers only through iStack, and to show demos
  from a finished build rather than a development server.
- **Could break:** the new rule blocks work on machines where it doesn't apply, or agents treat a
  "wait" as permission to start anyway.
- **You'll know I'm wrong:** an agent following the skills still starts a bare development server for a
  demo, or a build stops on a laptop that has plenty of room.

## Scope
- AGENTS.md law: "Heavy work goes through `istack heavy` after `istack machine check`; demo servers only
  through `istack serve` with an expiry; a demo for the owner runs from a production build; stop your
  server when the task ends."
- `skills/build`, `skills/prove`, `skills/ship`: the exact commands at the steps that start servers, run
  suites or capture pictures.
- Codex mirror (`istack-*` skills) regenerated by the existing install path.
- An eval in `evals/build` (and `evals/prove`): given a task that needs a demo, the skill text leads to
  `istack serve` with a production command and a TTL.
- README section: "Shared machines".

## Out of scope
- Editing the mini's own `~/.claude/CLAUDE.md` / `~/.codex/AGENTS.md` (rollout yes).

## Designated builder
Claude Opus, one session.

## Independent reviewers
Codex gpt-6.2-sol, plus a fresh-context Claude review of the whole run.

## Files and reuse
- **Owns:** `AGENTS.md`, `skills/build/**`, `skills/prove/**`, `skills/ship/**`, `evals/build/**`,
  `evals/prove/**`, `README.md`.
- **Reuses:** the install/kit path for the Codex mirror.
- **Blocked by:** MG-1, MG-3.

## Acceptance
- **Observable:** the new evals pass. `istack install --dry-run` shows the updated skills for both hosts.
- **Machine checks:** the five istack checks, exit 0.

## Required evidence
- Red→green: the demo-server eval fails on current skill text and passes after.
- Output pair: the relevant skill paragraph before and after.

## Decided for you
- Rule wording above. On a machine with no `~/.istack/machine.yaml`, `check` still runs with defaults, so
  the rule is universal and thresholds are per machine.

## Before asking for the yes
- [x] All boxes as MG-1.

---

## Rulings at gate 1 (Isaac, 2026-11-30)

- **Gate 1: "Yes, build it"** for MG-1 to MG-5 as one run on iStack. Opening the pull request still needs its own yes.
- **C1 home:** iStack.
- **C2 reaper reach:** only servers iStack started; the rest are reported.
- **C3 alerts:** phone notification via ntfy, numbers only. The code ships with no URL; the topic goes in the per-machine config at rollout.
- **C4 lease length:** 24 h default, not contested.
- Isaac asked for the plan to live in the iStack repo, so it moved here from the project repo where the research was done.

- **MG-1 stop model (Isaac, 2026-11-30, after a third review round on process ownership): "Simple and safe".** Signals go only while the leader is verified (pid plus start time). If the leader is gone, nothing more is signalled and leftovers or port holders are reported with a manual stop command. Port checks cover every bound address. `serve stop --forget` is a follow-up.

- **Sandbox (Isaac, 2026-12-01, after the final review): "Exempt istack".** Claude Code's agent sandbox blocks the machine readings and the slot and lease files. At rollout, `istack` is added to Claude Code's `sandbox.excludedCommands` on the MacBook and the mini, so these commands run outside the sandbox with no prompt. That settings change is a rollout step with its own yes.
- **Swap wait limit (Isaac, 2026-12-01): "Size of RAM".** On swap, `machine check` waits by default only when swap used is over the machine's RAM, or when it is actively swapping out. Free disk under its limit (10 GB by default) still makes it wait.

- **Trusted repos only (Isaac, 2026-12-01, after the Codex security review on PR #15): "Trusted repos, ship".** Exempting istack from the sandbox also runs the wrapped repo command outside it, so the contract law and README limit `heavy` and `serve` to repositories the owner or team trusts. Follow-up: split istack so only the slot and lease broker runs outside the sandbox and the command itself stays inside.

## Challenges as asked

- **C1. Home: build this into iStack (public repo), or as private scripts on the mini only?**
  Recommend **iStack**. Every Claude and Codex session already follows its skills on every machine, so
  the rule travels with the work. Machine-specific values stay in a per-machine config, never in the repo.
- **C2. Reaper reach: stop only servers iStack started (report the rest), or also stop old unregistered
  dev servers?** Recommend **only its own**. That matches "never touch processes you didn't start". The
  `unleased` list in alerts and status shows the strays, and stopping one stays a person's call.
- **C3. Alert channel:** ntfy.sh (free, external, numbers only), a Slack webhook, or log only. Recommend
  **ntfy with numbers only**. It is still sending data to an outside service, so it's your call; the code
  ships with no URL set.
- **C4. Default lease length: 24 h** (stop the next day unless kept). Recommend **24 h**, with `--keep`
  for links you still use.

## After merge (separate yeses, not part of this run)

1. Install the new iStack on the mini and run `istack machine install` (loads two LaunchAgents).
2. Add the rule pointer to the mini's `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`.
3. Re-measure a week later against the north star.
