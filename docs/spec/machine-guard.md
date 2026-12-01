# Spec: iStack machine guard (server leases, reaper, heavy-job gate, monitor)

Status: draft for gate 1, 2026-11-30. Repo: `aresbotv1-beep/istack` (public); facts checked at `origin/main` 087f13a.
Uncommitted in the T3 istack checkout. At build start it is committed on the integration branch
`isaac/machine-guard` (never on main).

Research and evidence: a capacity study of the shared Mac mini (2026-11-30), kept in the owner's project repo
(measured inventory, sources, ranked proposal).

## The ask

- **Change:** every agent that starts a demo server or a heavy job on a shared machine does it through
  iStack. Servers get an owner and an expiry and are stopped when they lapse. Heavy jobs wait their turn
  when memory is low. A once-a-minute record warns before the machine gets bad.
- **Could break:** a demo link Isaac is still using gets stopped at expiry, or a needed job sits queued
  behind a busy machine.
- **You'll know I'm wrong:** a link you opened today stops working without a warning, or the mini still
  fills its swap with servers nobody owns.

## North star and budget

- **North star:** the shared Mac never runs out of memory because of work an agent started and forgot.
  Measured on the mini, at the monitor's daily summary, starting one week after rollout:
  - **swap used stays under 4 GB** (2026-11-30: 37.5 of 37.9 GB used). This is a target, not the
    gate: by owner ruling (2026-12-01), `machine check` waits by default only above RAM size;
  - **no agent-started server older than its lease** (2026-11-30: 12 dev servers, 2–14 days old, ~42 GB).
- **Budget:** 5 tickets, each finishable and provable in one builder session. $0 new spend: no paid
  service, no new hardware. At most two implementers at once.

## Decisions (from the research; not re-asked)

- Memory, not CPU, is the bottleneck. Control **how many** heavy things start, not how big each gets:
  macOS has no working per-user memory cap (research F4).
- The supervisor owns servers, not the agent's shell (research §9 pattern 3, item 2 of the proposal).
- Gate on **swap used and swap-out rate**, not the pressure integer. Sources disagree on its scale
  (research §6). The swap-used limit defaults to the machine's RAM size (owner ruling
  2026-12-01); a swap-free floor is optional and off by default.
- Heavy jobs run at background priority (`taskpolicy -c background` on macOS, `nice` on Linux), so
  demos stay responsive (F5).
- Never touch processes iStack did not start. Servers nobody registered are reported, never stopped.
- iStack is public, so nothing machine-specific (hostnames, alert URLs, thresholds for one box) goes in
  the repo. That lives in a per-machine config, `~/.istack/machine.yaml`, with safe defaults.

## Test seams (agree these before slicing)

1. **`istack serve` CLI output plus the real process.** Start a small fixture HTTP server through iStack,
   see it answer on its leased port, see it in `istack serve list --json` with owner, port, cwd and
   expiry, and see it stop with `istack serve stop`.
2. **`istack reap --json` against a fixture registry and an injected clock.** Expired leased servers
   are stopped. Live ones are left alone. An unregistered listener is listed as `unleased`, never
   stopped. A `--keep` lease survives.
3. **`istack machine check --json` with injected readings** (swap used, swap-out rate, load, disk) gives
   `ok` or `wait` with a reason. On the real Mac it reads real values (verified against
   `sysctl vm.swapusage` / `vm_stat`).
4. **`istack heavy -- <cmd>`:** with 2 slots, a third `sleep` job waits until one finishes. The job runs
   at background priority (visible in `ps -o pri` / `taskpolicy`).
5. **`istack machine sample`:** appends one JSON line (time, load, swap, disk, top 5 by footprint,
   server count). When a threshold trips it POSTs to the configured alert URL. Tested against a local
   HTTP listener; no external call in tests.

## Out of scope (each lives elsewhere)

- One-off cleanup on the mini today: stopping the forgotten servers, the Tailscale daemon fix, the dead
  serve rules. These are ops actions with their own yes (research §8, items 1 and 7b).
- Caching a slow drawing-comparison page and serving one project's mocks from a production build: a ticket in that project
  (research item 3).
- The transcription batch (not ours) and the Docker diet (research items 6 and 7).
- Cloud offload of heavy agent work (research §9 pattern 1): a separate decision.
- Installing the new iStack on the mini and loading its launchd jobs: a rollout step after merge, with
  its own yes.
- Hard per-process memory caps (`taskpolicy -m`): unproven (F4).

## Open decisions (challenges, asked at gate 1)

See "Challenges" in the ticket graph.

## Self-review: known flaws

- The thresholds (swap used up to RAM size, 2 heavy slots, 24 h lease) are first guesses from one day's
  measurements. They are config, but the defaults may need a week of monitor data to settle.
- `istack serve` only helps if agents use it. Codex and Claude sessions that skip the skills will still
  start bare `next dev`. The reaper's `unleased` report makes that visible but does not stop it. A
  contract law plus the report is the lever.
- `machine check` adds a few hundred ms per heavy start. Acceptable, not measured yet.
- A leased server killed at expiry while Isaac is on the page is the main user-visible risk. Mitigated by
  `--keep`, `serve extend`, and a warning in `serve list` an hour before expiry. Still a behavior change.
- macOS and Linux paths differ (sysctl vs /proc). Tests inject readings, so only the reader adapters are
  platform code, and only the macOS one gets a real-machine receipt.
