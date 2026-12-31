# When a run's task stops halfway

What happens when Autopilot is restarted, its pod or container, while a run is working on a
ticket? Is there a guardrail?

## A deploy does not touch a run

Each run is an ECS task of its own, started for its ticket. There is no long-lived worker
to restart. A deploy pushes a new worker image (the tag `live`), new code to the control
function, and new files for the web app. A task that is running keeps the image it started
with and finishes on it. The control function changes between two calls, and a call that is
under way finishes on the old code. Nothing waits for runs to end, because nothing needs to.

## What can still stop a run halfway

| What | ECS stop code | What Autopilot does |
|---|---|---|
| AWS retires the machine for maintenance, or loses it | `TerminationNotice`, `InfrastructureHealth`, `ServiceSchedulerInitiated`, `SpotInterruption` | Says AWS stopped it, and starts the run again by itself, once |
| The worker runs out of memory, or breaks, without a result | `EssentialContainerExited` (not exit 124) | Says the worker stopped, and starts the run again by itself, once |
| Claude Code prints nothing for 30 minutes (stuck) | none: the worker stops Claude Code and reports | Keeps the session, and starts the run again by itself, once |
| Stop run in the web app, or a person in AWS | `UserInitiated` | A stop: never undone |
| The container's own 175-minute limit (gone since 2026-12-10) | none, or exit 124 | Left as it ended |
| The task never started | `TaskFailedToStart` | Says it did not start, as before |

A run that opened its pull request before it was stopped keeps it, and is not started again.

## A self-hosted install that stops and starts again

On Docker Compose, the API stops the runs going itself whenever Compose stops it: `docker compose
down`, `stop`, and the recreation of an upgrade alike (the compose file's `pre_stop` hook, so that
no worker is left on the install's network or mounting the saves). A worker Docker did not stop
when asked is asked again, up to three times in all; the hook's last line says how many it could
not stop, if any. That is Autopilot's own stop,
not a person's: each worker is marked so, with the stop code `InstallStopped` in ECS's place,
unless a person had pressed Stop on it already. Its run's note says "**Autopilot**'s worker was
stopped before it finished, when Autopilot was stopped or upgraded.", and the run starts again by
itself once the API is back, from its saves, however often that happens: such a stop is not the
run's doing, and does not count as its one restart. While the install stops, the API keeps what it
is handed (the restart's start, a ticket labelled at that moment) on its data volume rather than
start a worker, and does it after its next start. On Kubernetes, nothing stops a run's Job when
the API's pod is replaced.

## How the stop is found

- **The worker reports it.** ECS sends SIGTERM and gives the task 30 seconds. The worker stops
  Claude Code and reports that it was told to stop. It does not know who told it. The control
  function asks ECS about the run's task (its id is on the ticket's start note) and reads the
  stop code. AWS's stop gets its own note: "**Autopilot**'s worker was stopped by AWS before it
  finished." A person's stop keeps the old note.
- **Nobody reports it.** The watcher looks at a new task for its first six minutes. After that,
  the one-minute tick looks (`apps/api/src/tick.ts`, EventBridge's
  `autopilot-tick`), and so does Home each time it is built, while anyone has Autopilot
  open. A run with no ending whose task ECS has as stopped is said on its ticket
  then, and started again. The tick asks ECS first; it reads Linear only while a stopped task
  is not done with. A stopped run's ticket older than Home's board is read by itself: four at
  a time, ten a minute at most, and none started after 20 seconds, the ones read longest ago
  first, and among those the minute decides where in the list to begin (a copy of the function
  that has just started remembers none of them), so that dozens of them (an outage) are all settled within a few minutes instead of
  taking every tick's whole minute. The new run calls back where the function was last called, or else where
  the lost run's task was told to (`AUTOPILOT_CONTROL_URL`), so a copy of the function that
  has served no request still knows.

There is no watcher for a run's whole length. The control function may run five copies at
once, and the web app and the workers need them. A watcher per run would take them.

## Starting again

The run starts again as if its label had just been added: the start job reads the ticket
again and decides, as it does for a person. It picks up where the stopped run was: Claude's
kept session, or else its last save on the shared disk (docs/sessions.md, "Saved as it goes").
A run stuck for 30 minutes gets this one nudge; stuck again, it waits for a person, who tries
again from the run's page. A plan carries on from its part, and a ticket with
an open pull request adds to it. Autopilot paused, too many runs, or the label taken off: the
start job says so on the ticket and starts nothing.

- **Once.** The new run's id comes from the stopped run's id. A run that was itself started
  again is not started a third time: its note says to try again by hand.
- **One new run, however many ask.** The start job's delivery is named after the stopped run,
  so the same stopped run always asks for the same new run, and the start job starts it once.
- **A promise is kept, or taken back.** The note says the run starts again before the start
  job is handed the ticket. When that hand-over fails (Linear or Lambda could not be reached),
  the tick, and Home, hand it over again each minute, while ECS still has the stopped task,
  until the start job has taken it. Not before the note is 90 seconds old: until then the first
  start job may still be at work (the function's limit is 60 seconds), and two at once could
  both write on the ticket. Any note of the new run on the ticket shows it was taken. Asked
  again, the start job still starts one run (above). When the ticket will not start again (the
  label was taken off, or it is closed in Linear), or the hand-over still fails 15 minutes after
  the note, Autopilot writes a note of the new run that says it could not start, and why, and
  the person is alerted as for any start not made. The start job and that note never both
  act: each first claims the new run in the bucket (`config/restarts/<new run>.promise.json`,
  given up by the clock after two minutes, as below), the start job before it reads the ticket's
  notes. Whoever does not get it does nothing, and the next minute looks again. Only a
  restart's start job claims it: any other delivery has no minute after it to try again.
- **One note.** Before writing a stopped run's ending, the watcher and Home claim it in the
  bucket (`config/restarts/<run>.json`, written only if absent). A claim older than two
  minutes was given up, and is taken over.
- **Not on a ticket that is over in Linear.** Cancelled or a duplicate, a person dropped it.
  Done, with its repository named in the title, its one pull request was merged (in Autopilot
  or on GitHub, while the run was still on it) or a person closed the ticket by hand. The run
  stays stopped, and its note says how to try again instead of promising a start. Linear is
  asked before the note is written. A planned ticket that is done still starts again: Linear
  marks it done when its first pull request merges, while other parts may be left to do.

- **Not a run whose pull request was merged or closed on GitHub.** The tick stops it and writes
  a `pull_over` note (see `docs/how-it-works.md`); that note is an ending, so nothing restarts
  it.

## Not covered

- A task ECS no longer remembers (about an hour after it stopped) whose ending nobody wrote:
  why it stopped can no longer be read. The screens call the run over, since ECS lists no
  task of it that runs (`apps/api/src/live.ts`).
- A worker that hangs with its task still running: runs have no time limit. Claude Code
  that prints nothing for 30 minutes is stopped with its work kept, and started again once; a
  runner stuck anywhere else goes on until someone presses Stop.

The code: `apps/api/src/restart.ts`, `sayItStopped` and `settleStopped` in
`apps/api/src/watch.ts`, `apps/api/src/tick.ts`, and the result route in `apps/api/src/runs.ts`.
