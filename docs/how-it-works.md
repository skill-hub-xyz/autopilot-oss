# How it works

The longer account behind the README: how a run goes, which repository a ticket goes to,
what keeps a run safe, and where to look when something goes wrong. Sessions, questions
and resuming are in [sessions.md](sessions.md); routing in full is in [routing.md](routing.md).

## How a run goes

1. Someone adds the `autopilot` label to a ticket in the Linear team Autopilot watches
   (chosen in Settings, under Connectors; until someone sets it there, `LINEAR_TEAM_KEY` in
   the API's settings). A title that starts with a repository's prefix, such as
   `[BE]`, names the repository. Any other title leaves that to the code: see "Which
   repository" below. A ticket can also be started from the web app.
2. Linear calls Autopilot's API, the **control function**. It checks Linear's signature, reads
   the ticket again from Linear, and starts one **worker**: a container of its own with Docker
   Compose, or a Job in Autopilot's namespace with Helm. With no Linear webhook set up, the API
   looks at the labelled tickets each minute and starts each newly labelled one the same way.
   The same code also runs on AWS, as a Lambda function that starts each worker as an ECS task.
3. The worker clones the repository, runs Claude Code on the ticket, and checks the result:
   no protected path, no link, no credential, not too large.
4. It pushes one branch named `autopilot/<ticket>-<title>`, opens the pull request, waits for
   its checks, and has Codex review the change with the skill's rubric (the diff and the repository's invariants file alone, unless
   the repository's settings give the reviewers a read-only copy of the repository at that
   commit, or that copy cannot be made). Critical and high findings go back to Claude Code to fix or
   argue, at most twice, each answer tested and reviewed again. The review's findings, and what
   became of each, go on the pull request as a comment. It never blocks it.
5. The worker reports to the control function, which comments on the ticket: the pull
   request, or the reason there is none.

A ticket sent again keeps adding to its pull request while that is open. Once it was merged
or closed, the next run starts from the default branch on a new branch, the same name with
`-2` (then `-3`, up to `-50`), and opens a pull request of its own; the ticket's page lists
the earlier ones under "Before". A branch left with no pull request and no saved work is
left as it is, and the run takes the next free name too. A branch with an open pull request
Autopilot did not open stops the start, and the ticket says to close it first. The names are
read in one place, `packages/core/src/branch.ts`, by everything that finds a ticket from a
branch.

A run adding to a pull request that a person merges or closes on GitHub is stopped by the
minute's tick, the way a person's Stop does it. Its note is of the kind `pull_over`: it says
merged or closed, and by whom when GitHub says; it is no failure, asks nobody anything and
is not started again. A merge Autopilot made does not count. The worker's own finding of a
merged or closed pull request at its push ends the same way. When GitHub does not say whether
that pull request is still open, the worker asks again a few times, a little apart; if it still
does not answer, nothing is pushed, the run fails saying so, and Claude's session and change are
kept for the ticket's next run to pick up. Runs started before this change
do not name the pull request they add to, so the tick leaves them be. The tick knows the pull
request from the run's start note, so that note says the same whichever pass writes it: where a
run started (its branch, the session it picks up, the pull request it adds to and the commit that
was at) is kept with its settings before its task is asked for, once: the first pass to keep them
wins, and another pass at the same moment goes by what it kept, for the task it asks for and the note. A later pass that finds the
task started, its first pass having died before the note, writes the note from that. Where none
was kept, it asks GitHub again whether the run adds to the pull request, and names no commit.

A run has no time limit: it goes on until the work is done, Claude needs a person, or a
person stops it. No step of it has a clock either: fixing the tests or the checks, answering
the code review, resolving a merge, explaining the fix, and Codex's reviews each go on until
done. A stuck one is found by silence instead: Claude Code or Codex that prints nothing for 30
minutes is stopped. The Claude plan's usage limit is no end: the session, each of these
steps and a repository check wait for it to reset and carry on (`docs/sessions.md`, The plan's usage limit). How many run at once is set in Settings, under Runs. With nothing set there
is no limit. It is a soft limit: runs that start in the same moment can pass it by a few.

## Blocked tickets

Before any run starts on a ticket (its label, Send, Create and start, Send to Autopilot, Try again, the next part
of a plan), Autopilot reads the tickets Linear has it as **blocked by**. While one of them is
not finished, no run starts: the ticket is **held**. It says so once on the ticket, and Home
(Waiting to start), the ticket's page, its run page and Development show what it waits for.

Finished means the blocker's change is in:

- Cancelled, or a duplicate, in Linear: it no longer blocks.
- Worked on by Autopilot: no run of it goes, no part of its plan is left, and its newest pull
  request in each repository is merged. One closed without merging leaves it to Linear's Done.
- Anything else: Linear has it as done.

Linear allows one key about 1,500 requests an hour, for all of Autopilot, so a held ticket is
looked at again sparingly: at once in the next minute when something says it may have changed
(Autopilot merged a pull request of its blocker, or Linear's webhook told of a change to the
blocker or to the held ticket), and otherwise every five minutes. One tick looks at five held
tickets at most, the longest unlooked first, and starts no look after ten seconds. A look is
one request for the ticket (its state, labels and blockers) and one for each blocker's notes,
asked once a tick however many tickets it blocks. A ticket that waits its turn after it was let
go by itself is looked at once more in the minute its turn comes; one a person started anyway
needs no look to start. Ten held tickets with one blocker each cost about 240 requests an hour.

When the tick finds that nothing blocks a held ticket any more (its
blockers merged or were cancelled, or the block was taken off in Linear) it starts by itself,
once, and the ticket says why ("started this ticket by itself: ENG-633 merged"). While
Autopilot is paused, or every agent slot is in use, it waits its turn, also when another run
took the slot, or a person paused, between the tick and its start. A block added while it
waits holds it on that one too, also while it waits its turn: the ticket then says once that it
is held again. A person's **Start anyway** stands whatever Linear says. A chain lets go in order. Tickets that block one another in a
circle never start by themselves: each shows the circle, and a person uses **Start anyway** on
the ticket's page, which any held ticket has.

A run already going is never stopped by a block, nor is one that goes on: a run AWS lost that
starts again, a session picking up a person's answers, or a follow-up on the ticket's pull
request while it is open (changes asked for, a fix for failed checks or conflicts). The
ticket's Repositories rows say **Held** while it is held. The record of held tickets is
`config/held.json` in the bucket, changed only by conditional writes, so two copies of the
function never start a held ticket twice. Without the bucket, or when Linear cannot say what
blocks a ticket, nothing is held. Code: `apps/api/src/held.ts`.

## Whose tickets each person sees

Whose a ticket is follows one rule, the same on every screen (`packages/core/src/whose.ts`): the
person linked to its Linear assignee; with no assignee, the person who sent it (who pressed Send,
or, for a run the Linear label started, the person its assignee was linked to as it started);
with no sender either, the person linked to the Linear account that created it; with none of
these, nobody, and it counts under Everyone only. A ticket assigned to a Linear account
nobody is linked to is nobody's in the team. A run belongs to its ticket's person; work of no
ticket to the person whose own Claude plan it ran on, else nobody. Home and the lists, Insights
(Me, one person, the table of people), Usage per person and Settings, Team's runs all use it.
Autopilot links each person's Linear account by itself, from what GitHub and Linear say of the person (a verified email is sure; the
same full name, a public email, or a Linear email whose name is their GitHub login is likely; two
candidates link nobody), and only an admin changes it, in Settings, Team. Code:
`apps/api/src/web/team/match.ts` and `link.ts`. Each person sees their own tickets and the
unassigned ones that are nobody's (an unassigned ticket Autopilot worked is its sender's, else its
creator's; one it never worked stays everyone's to take) on Home (with the Needs you count and the sidebar's badges), Development,
Runners, a ticket's pages and the alerts their browser is sent. The control function cuts the lists before it answers; the
pages only ask. An admin may ask for everyone's (`?view=everyone`, the Me | Everyone switch); a
member's address cannot. The frame's counts and the alerts are always the person's own.

- **Another person's ticket.** A member who opens it, or one of its runs, or acts on it (Send,
  Start anyway, Try again, Merge, a run's stop or answer, Ask Codex, re-running a check) is
  answered 403 with whose it is, before anything is done, and the page says "This ticket is
  assigned to Sam Lee." An admin may open and act on any.
- **Taking a ticket.** Sending an unassigned ticket, or starting it anyway, assigns it in Linear
  to the person first; a ticket New task makes is assigned to its maker. A person with no Linear
  account linked takes nothing: they see only the unassigned tickets, and a line that says why.
- **What stays shared.** The numbers at the top of Home, Commits, Security, Releases,
  Environments, Usage and Insights are the team's. So is what belongs to no ticket: a pull
  request without one, an Actions run on the default branch, a draft's planning run.
- **Whose each ticket is** comes from what Home already read from Linear; the rest is asked in
  one request per 50 tickets, kept for a minute in each copy of the function. When Linear cannot
  say, an admin's list stays whole and a member's keeps only what belongs to no ticket; an alert
  goes to everyone allowed, as before. Who sent an unassigned ticket, and who created it, come
  from Insights' rows, read at most once a minute in each copy (or when the change stamp moves). Code:
  `apps/api/src/web/team/mine.ts` and `shown.ts`.
- **The assignee and creator kept on Insights' rows** (`assignee` and `creator`, Linear's ids):
  from each run's start (the record's owner, and the ticket's creator as the launch read it), from
  Home's board each time its rows are judged (once in five minutes), and, for the rows from
  before, from Linear's current assignee and creator, asked by the fill (100 tickets a tick, once).
  A row that does not say yet is read by its sender alone.

## Whose Claude token a run uses

A Claude plan is one person's, so a run on a person's ticket uses that person's own Claude
token, saved in Settings, Your account. Each is its own Secrets Manager secret,
`<name>/people/<GitHub id>`; the page shows only that it is set, its last four characters, its
kind, when it changed and its last test, never the value.

- **Their own token**: their runs use it, whether or not the shared one is theirs.
- **No token of their own**: the shared token (Settings, Connectors) runs their work only if it
  is theirs: the person who saved it there, or, while it is the one set at install, the accounts
  set at install. Anyone else's run waits, held as **Needs a Claude token** (Home, the ticket's
  page, Development). They see **Add your Claude token**; an admin sees whose it waits for. It
  starts by itself within a minute of the token being saved, and cannot be started anyway.
- **No person**: runs from before Team, scheduled scans, work with no ticket, and tickets with
  no one assigned use the shared token, as before.
- **An install that cannot keep personal tokens** (one on AWS whose role lacks the
  permission): everyone's runs use the shared token, as before, and Settings says so.

A single-person install behaves exactly as before: its one person set the shared token.

A person whose runs would wait is told before any does: Home opens with a card that says why,
gives the two steps (`claude setup-token` on their own computer, or an API key from the Claude
Console; then paste, Save and Test) and takes the token right there, through Settings, Your
account's own field and Test. The rule is the runs' rule, so nobody the shared token runs gets
it, admins included. Saved, the card is one line that it is set for the rest of that day;
Dismiss is kept with the person in `config/people.json` (`tokenCard`), and leaves one quiet line
on Home while they still have none (`POST /api/settings/account/claude-token/dismiss`; Home's
`token`, `TokenWelcome`).

The control function tells the task whose plan it runs on (`AUTOPILOT_CLAUDE_PLAN`), never a
value, and for a person's own token it signs the person into the run's token. As it starts, the
worker asks the control function for its token with that run token (`POST /runs/claude-token`),
and gets the token of the person its run token names, and only while the run has not ended. The
worker holds no AWS credentials, so a run can reach no token but the one it is using. It keeps
the token in memory and hands it to its relay as it does the shared one; Claude Code never sees
it. A token it cannot have fails the run with the reason; it never falls back to the shared
one. Usage keeps each plan's use and readings apart (see "What runs used"). A token saved right
after one was removed may find AWS still deleting the old secret: the save is tried again a few
times, two seconds apart, then says so plainly and keeps nothing. Code: `apps/api/src/web/team/claude-token.ts`,
`apps/worker/src/claude-token.ts`.

## Which repository

Every ticket ends up in the same kind of run: a session in one repository (steps 3 to 5).
A title prefix is an optional shortcut that names the repository at once. A ticket without
one gets a quick **repository check** first (Sonnet 5.5 at medium effort, read-only): which
repositories the ticket needs, in which order, and a line or two on each one's part. It does
not design the change and never asks about the task: what the ticket leaves open it passes on,
and that repository's session asks the person, with choices. When it cannot tell the
repository, it asks one question, "Which repository does this ticket need?", with the
repositories as choices, on the ticket's page and in Home's Needs you; the answer starts the
check again, and the pick decides. Then each repository's session runs in turn with its own
pull request, a later one shown what the earlier ones changed. Merge them in that order.

The infrastructure repository is not part of this. A ticket that needs infrastructure gets
its code done, and the check says what is left for a person. More in [routing.md](routing.md).

The repositories are a setting: Settings, Repositories. For each, an admin enters its owner and
name, a short name the pages use, what sort of code it holds (backend, mobile app, web app or
other: mobile and web apps get screenshots and may wait on a Figma design), a title prefix if
it has one, how its whole test suite runs, and the paths a run may never change. The list is
kept in the bucket (`config/repositories.json`) and is in force on every copy of the control
function within seconds of a save. Each worker is handed it with its input, so the tests it
runs and the paths it protects are the ones Settings has as the run starts. A new install
works on none until the first is added.

An install that had its repositories, its Linear team and its production's addresses written
in the code before they were settings puts them once in the bucket as
`config/install-seed.json`:

```json
{
  "repositories": [
    {
      "owner": "acme", "name": "api", "key": "backend", "kind": "backend", "prefix": "[BE]",
      "what": "the Go API", "tests": { "runner": "go", "minutes": 15 }, "protected": ["infra/**"]
    }
  ],
  "linearTeam": "ENG",
  "production": { "cluster": "acme-production", "apiHost": "api.example.com", "webHost": "example.com" }
}
```

Each part is read only while its own setting is missing. The repositories and the team are
written once into their settings (Settings, Repositories and Settings, Connectors, where they
show as set), and a value a person saved is never written over; `LINEAR_TEAM_KEY`, when set,
comes before the seed's team. The production view uses the seed's cluster and addresses where
`PROD_ECS_CLUSTER`, `PROD_API_HOST` and `PROD_WEB_HOST` are not set. A new install has no seed.

## What it keeps

Each comment Autopilot writes on a ticket ends with a line that names the run, such as
"Run 3f9a1c0b7d2e started.", and it reads those lines back to know what it has already done.
Leave them as they are.

A run's last comment also lists what the run used, by company and model: each Claude Code
session (Anthropic) and each Codex call (OpenAI: the plan's review, the code review), with its
cost, its tokens by kind, its turns, how long it worked, the model and effort, and the step it
was for. How each is paid follows its sign-in, as the worker sees it (see "What runs used"
below): on a Claude plan, a subscription, nothing is charged by the token and Claude Code's cost
is what the same work would cost through the API; Codex signs in with an API key, so OpenAI
charges for each token, and its cost is an estimate at list prices from a small table in the same file (a model not in it keeps its
tokens, and its cost is not known). The two are shown side by side, never added. The run page
and the ticket page read these lines back. A resumed session is counted once: Claude Code
reports its cost and tokens for the whole session so far, and the worker records only what is
new since the session last reported (`apps/worker/src/usage.ts`). Codex runs with `--json`, and
its use is summed from its `turn.completed` events as they come (`apps/worker/src/codex-output.ts`);
its answer still comes from its answer file, and a failure's words from its `error` events. In
that mode Codex names no model, and its default moves with OpenAI's catalog, so the model is
read from the call's own session file (found by the `thread_id`, read and removed as the
reviewer user: `apps/worker/src/codex-session.ts`); a call given its model needs no reading.

Each run's record, and each Ask Codex task's, is also added once (keyed by run) to the one daily
roll-up in the bucket, `config/usage/rollup.json` (`packages/core/src/usage-rollup.ts`). Each day
holds what runs used by company and model, since recording began on 2026-12-13; and since part 3
(`cutsSince`) the same by repository, by model and effort, by step and by ticket (60 tickets a
day, the rest together), each per company, as the two companies' costs are never added; the
weekly window's share split between Autopilot's runs, use outside them and what cannot be told
apart; the waits on the plan's limit by UTC hour and by window; and the runs started, ended and
lost (Ask Codex tasks are in none of the three). Days from before keep what they had, and the run
ids keep any run from being counted twice. It keeps 70 days and never grows past 800 KB (the
oldest days go first). A day that cannot be read is skipped; a document that cannot be read at
all is copied beside it (`config/usage/rollup-unreadable-<time>.json`) before it starts again.
A run is in its open list from its start until it hands in its result; a run that never does
(stopped hard, its worker lost) adds nothing to the sums, since what it used was never handed in,
and is closed as lost when its task is found stopped (or after 14 days; a run that hands in later
than that is ended, never lost by its own hand-in). A wait is counted only within the days kept
and up to the run's end.

The weekly window is split by a ledger kept in the roll-up (`packages/core/src/weekly-ledger.ts`),
in the window's own share rather than in time: within a window the share only rises, so each
point of it is accounted once. A run's own first-to-last readings are Autopilot's; the rise below
its first reading is outside use when no run went then, unclear while another run that may have
gone has not handed in (it settles when that run does), and stays unclear when a lost run may
have gone then, or when it is the first window ever held (what was used before recording began is
not known). A reading that names no reset goes in the window its time lies in. If the plan's weekly reset is seen to move, nothing is split for that run, and the
self-check says so. Three windows are kept.

The tasks of no ticket's run that run Claude Code (an explanation, a draft, a fix of conflicts, the
test of Claude and Codex) hand in what they used and their waits on the plan's limit with their
result too, each as a step of its own, cut by the repository they worked in; their waits count in
the hours, never among a ticket's. A write to the roll-up, the plan's readings or a run's record
that fails is tried again, three tries in all, 1 s then 2 s apart, before it is noted. A worker's
tally never drops a session: past 40 entries it joins them by company, model, effort and step, and
a joined entry says how many sessions it stands for and how many had no cost known.
Runners shows the last 30 days. The Usage page reads the same document for 7, 30 or 70 days in one call (`GET /api/usage`, `packages/core/src/usage-page.ts`), with the plan's latest reading: by company and model, this week's window from the ledger, the three parts by day, Autopilot's use by ticket, repository, model and step, the waits, and Codex. A ticket's share of the weekly window is an estimate made as it is read: each day's Autopilot part shared out by cost. The page names tickets from the same document: when a ticket's run starts, its title (as Linear had it, cut to 120 characters) and repository are kept on the run's record and in the sums' list of the newest 300 tickets, so the page asks Linear for nothing. Each day keeps how long the 30 tickets that waited longest waited. When the plan's latest reading is newer and higher than the ledger's last stretch of the same window, the page adds the rise as not told apart, so this week's chart agrees with the meter.

The Claude plan's limit, as runs read it: each answer from the model can bring a
`rate_limit_event` in Claude Code's stream, with one entry per window the plan reports (five-hour,
weekly…): the share used, the reset and the status. Each session keeps its first reading and the
latest after it, six at most, and sends them with what it used, on the `used` event and the run's
result (`packages/core/src/plan-limit.ts`). A Claude Code that gives no windows still gives the
window that limits now. The control function keeps them in `config/insights/limit.json`: the
latest, for Runners' "Claude plan's limit" card and the Send sheet's line, and the last 600
readings, each with its run (under 400 KB). Between runs nothing asks the plan, so the card says
how old the reading is. Only on a subscription: paid by the token there is no plan window.

Each run also has a small record of its own, `config/insights/runs/<runId>.json`
(`packages/core/src/run-record.ts`), written by the control function as the task starts and as the
run hands in its result. At the start: the ticket, the repositories, the model and effort, who
pressed Send and when (only when the Send came within the hour before), whose run it is (the
ticket's Linear assignee as it starts, with the person linked to that account, if any; null for a
ticket nobody has, and for every run from before), who created the ticket in Linear, and how its Claude Code
signed in (`subscription` or `tokens`, so old figures keep their meaning). At the end: when it
ended, what it used by company, model and step, each wait on the plan's limit as a step with its
start, its end and the window that refused the run, and its readings. A run that never hands in
keeps a record with a start and no end; a start found after the end is filled into the record. A record stays under 40 KB. The Usage page reads the
roll-up for a period and a record only for one run. Every one of these documents is changed only
by Put and Get, conditional on the version read; nothing is deleted.

For Insights, the record keeps more, each part as it happens, and a record from before has a
start and an end without them (nothing assumes a record is whole):
- How the run ended: the kind of its note on the ticket, and a finer reason (`pr_opened`,
  `no_changes`, `planned`, `question`, `limit`, `conflict`, `pull_over`, `stopped`, `time_limit`,
  `lost`, `error`). The worker says `question` and `conflict`; the rest is told from its result.
- Who pressed Stop, as they press it (also taking a ticket off Autopilot), and when a worker was
  found gone without a result.
- The pull request it opened, and when; or the one it added to.
- Its steps, folded from its own events by one function (`packages/core/src/insights-steps.ts`)
  and handed in with its result: Claude working, Codex reviewing the plan or the pull request
  (each round, with its verdict), waiting on checks, a person's turn on the plan or a question
  (who answered, and whether the plan was approved), and marks for the pull request opened, tests
  caught before it and fixed or left, checks failed, fixed and left. Waits on the plan's limit cut
  into whatever they fall in, and are kept once, in `waits`. At most 200 steps. Events carry a
  `step` tag where the fold needs one; runs from before the tags are told by their titles, from
  one frozen table.
- Each answer to its questions or plan, with who and when, kept by the control function as it
  takes it, also when it comes after the run ended (a question left for later): a person's turn
  runs from the ask to the answer, across runs.

Who pressed Merge is kept per pull request (`config/insights/pulls/<owner>/<name>/<n>.json`), as
GitHub shows the App's bot: the signed-in person at the press, or the person who pressed before
a fix of its conflicts. Written once.

Insights' daily lines (`config/insights/days.json`, 190 days) keep, per UTC day, Home's four
numbers as the day's first whole Home build counted them, with how many open pull requests are
drafts and when the oldest was opened (from the same GitHub pages); late in a day nobody opened
Home (from 20:00 UTC) the tick builds Home once for it. And the most worker tasks going at once,
as each start counts them with the count Runs at once goes by.

Insights' fact table (`config/insights/tickets.json`, 1,500 rows, 190 days) has one row per
ticket: a summary of each run made from its record alone (who had the ball when, reviews, tests
and checks marks, questions, plan approvals, Claude Code's cost by way of paying on the day it
ended, hours on the limit), its merges, and its Linear assignee as last known (whose it is, by the
one rule), and who created it in Linear. Each run's summary keeps who started it: who pressed
Send, else the record's owner. Each change of a run's record and each merge is put in
it as it happens. Every filter the page offers is added up from these rows when it asks. People's
figures come from the rows only; a merge of a pull request of no ticket has no row.

The fill of the past (`config/insights/fill.json`) runs once, a small slice a tick, while the team
is known: Linear's tickets with Autopilot's notes from the last 190 days (three requests a tick),
and once more from when that listing began, then the runs' events in the log group, the oldest
first (two reads a tick), then their pull requests on GitHub (four a tick). It starts nothing
with under 20 seconds of the function left. Any refusal stops that service for 15 minutes; an
item that fails three times running is left out with a note. It leaves a run to the live path
until 30 minutes after its end (2 days after its start when no end is known), fills only what a
record lacks and never changes what it says; a run whose events say nothing it knows stays a
plain working bar. Each record counts its writes, and a row never takes a run from an older
write. Once done, each open pull request of the rows is looked at once in 15 minutes at most,
for merges made on GitHub; hours on the plan's limit come from the rows, not the daily lines.
Then, once, whose each row's ticket is: Linear's current assignee and its creator, asked 100
tickets a tick (one request per 50), unassigned and gone included, for the rows that do not say.

Insights' page (`GET /api/insights?period=7|30|90&mine=1&repo=&model=`) reads three documents
whatever the period, the ticket rows, the daily lines and the Usage page's roll-up, and adds them
up as asked; it asks nothing of Linear, GitHub or AWS. A run with a Claude Code row in the
roll-up's by-run rows takes its cost from that row (kept by the run's own way of paying; a run
with no cost day takes the row's), so Insights and Usage agree; without the roll-up nothing
changes, and nothing is written. The filters cut every figure but three the page builds its
controls from: how many people have sent a ticket, and the repositories and models with a run in
the period. Under `mine` every cost is null. The totals over the bars, and the limit card's hours
and busiest hour, are added up from the bars shown. Home's answer gains its four numbers a week
ago (read from the daily lines once a day) and how many open pull requests are drafts.

A ticket is merged when every pull request its runs opened is. One over without a merge is
dropped: its bar ends there, and it waits on nobody. Taken off Autopilot, it is dropped at the
press (a later press replaces the stamp). A Home build puts the board it read into the rows, at
most once in five minutes, never as of now: a ticket on the board completed or cancelled is
dropped at Linear's time; one off the board at its runs' last sign, judged only when the board
is whole or that sign is over an hour newer than the board's oldest ticket; one open on the board
again is not dropped. The same board gives the same rows. The flow, what is stuck and what waits
on a person count tickets whose runs said something in the last 30 days. A wait for a merge is the turn of whoever merged it, or of the sender while
it is open; a question or plan is the sender's until someone answers; after an answer, until the
next run starts, it is nobody's.

Never kept for Insights: anything about money by person.

Besides the ticket: settings, drafts, transcripts and explanations are JSON in one S3
bucket; work in progress is saved on an EFS file system the workers share, so a run whose
worker is lost starts again from its last save ([restarts.md](restarts.md)).

### What runs used

The Usage page says, for Claude Code and for Codex, how each signs in, found from the real
sign-in and never a constant (`packages/core/src/usage-status.ts`, `apps/api/src/usage-status.ts`):

**Each plan apart (Team, step 4).** A plan is one Claude sign-in: the shared token in Settings,
Connectors, or a person's own token. Each keeps its own documents: daily sums and weekly ledger,
kept readings and the fresh read's state. The shared token's are the documents kept before teams
(`config/usage/rollup.json`, `config/insights/limit.json`, `config/usage/status.json`), so
nothing recorded before is moved or lost; a person's are under `config/usage/plans/<GitHub id>/`.
A run's use and readings go to the plan its record names (`plan`), once; one with none is the
shared token's. The ledger's one-time rebuild (`LEDGER_VERSION`) concerns the shared plan alone: a
person's plan begins at the current version. The fill of the past skips runs on a person's plan.
The page shows the plan of whoever the person dropdown picks (`?view=`): a member their own, an
admin anyone's or Everyone, where each plan is a row and the use is every plan's added up. A
fresh read reads the plan shown: on a person's own token, its task is told whose plan
(`AUTOPILOT_CLAUDE_PLAN`) and carries the person in its signed task token, and asks for the token
as a run does; a person with no token of their own and no right to the shared one has no plan,
and nothing is read. Codex is one team key: an admin's own page and Everyone show all of it, and
one person's page their own plan's runs' share.

**Each person's use** (`packages/core/src/usage-people.ts`). Every plan's by-run rows give each
run to a person by the one rule (the ticket rows' assignee and senders, and `config/people.json`'s
links): runs, Claude Code tokens and money (at API prices on a plan, charged on a key, kept apart),
Codex's estimate, by day over the period; and this week's share of each Claude plan their runs
used, each run from its first weekly reading to its last as the plan's chart counts Autopilot's
runs, a person's runs at the same time counted once, a fresh read no one's. Everyone (an
admin's) has a row for each person in the team and one for what is nobody's, adding up to the
team's use; one person's page has theirs alone, with their week drawn and its pace only on a plan
of their own. Money by person goes to an admin and to the person themselves, never to another
member. An admin's pick of someone not in the team is said so (`notInTeam`), never another page.

- **Seen.** The worker reports what it saw with each result and each live reading: Claude Code's
  `system` `init` line carries `apiKeySource` (any key source means an API key; `none` means the
  token the worker gave it, which behind the relay is a made-up one, so the worker says the real
  credential's kind, by its shape), and a `rate_limit_event` comes only on a subscription; Codex
  runs only with the key it is given. The newest report per agent is kept in `config/usage/status.json`.
- **Saved.** Until a run has said, the kind saved in Settings: Claude's from the token's prefix
  as it is saved (`sk-ant-oat` a plan token, `sk-ant-api` a key), kept with the record and never
  the value; Codex's is an API key whenever its key is set, from when it was saved. No secret is
  read for this.
- **Not known** when neither says.

On a subscription the page shows the plan's status as Claude Code's `/usage` does, from the newest
reading of the plan. Readings come three ways, and the page says which:

- **From a run.** The worker sends each reading to `POST /runs/limit` as it comes, on the run's
  own token (tried once, quickly; never asking Linear), and hands them all in again with its
  result. Each is kept once, by run and time.
- **A fresh read.** When the page opens and the newest reading is older than 15 minutes, it asks
  `POST /api/usage/read` once (never on its polls; there is no button). One small task
  (`plan-read`) makes one Claude Code call through the relay on the cheapest model, recorded as
  its own step (`plan_read`), and hands in the reading and the kind seen, or one plain line saying
  why it could not. At most one runs at a time: the read is claimed in the status document by a
  conditional write before its task starts. It is refused while a reading is fresh, while one is
  under way, after one failed in the last 15 minutes, and on an API key. A read is not a run: its cost,
  calls and reading count, but it adds no by-run row and counts in no count of runs. While it runs the card
  says it is reading; when it fails the last reading stays, with the one line.
- **From the fill** (below).

The windows are read from `rate_limit_info.unifiedWindows`. That field is seen in Claude Code's
stream, not documented (production has shown one window, `seven_day`; tests use one and three),
so it is read tolerantly: any window that does not read is left out, and with no windows the
documented `status`, `resetsAt` and `rateLimitType` give the reading. The setup token Autopilot
uses has only the `user:inference` scope, so the plan's own usage report is not available to it,
and Anthropic's usage and cost APIs need an admin key: it is not used. OpenAI's are, once an
OpenAI admin key is saved (below).

On an API key the page shows cost: by run, by day and by month, from the daily sums
(`config/usage/rollup.json`), which keep each run's use by company (`runUses`) and each model's
calls. A run's use is put on the UTC day it handed in its result.

**The fill of the past** (`apps/api/src/usage-fill.ts`). Once, by the tick, the runs Insights'
rows name within the 30 days the streams are kept are read from their stream,
`transcripts/<runId>.jsonl`, line by line and never held whole, the newest first: the newest
reading and the kind seen land in the first tick after a deploy, and the older days follow. At
most 3 streams and 40 MB a tick, within 10 seconds of the tick and never with under 20 seconds
of the function's time left; a stream is read up to 24 MB, and past that what was read counts. A
refusal stops the fill for 15 minutes; a stream that fails three times running is left out with
a note. From each stream: the kind seen, its readings (kept once, as the run's), and what it
used, put on the day the run ended (its record's end, else the stream's last `written_at`). The
newest reading is kept at once; the runs go into the sums once every stream is read, the oldest
first, with their weekly readings, so the weekly window's ledger accounts them in the order they
were taken, as when runs hand in live. An older run accounted after a newer one claims its span
below the newer one's top, and adds nothing above it. A run the sums have with its by-run row is
left as it is. A run the sums counted before they kept rows (in `ids`, with no row) gets its row
and its readings accounted, and its use is not added to any day, model or cut again. A run whose
record says what it used is added from that. Any other run's share of a resumed session is its
last totals less those the same session had reached in the latest earlier run read. A stream
does not name its steps, so a session told from it has a step of its own, `past_run` ("a past
run, its steps not told apart"). A
session with no result (stopped or cut off) counts its messages' tokens, each message once,
and its cost is not known. Only the top-level stream is read: the session files under
`transcripts/sessions/` hold the same sessions, and the run folders under `transcripts/archive/`
are not read, so a run whose worker was lost before it uploaded its stream is not filled.

**Runs out of order.** Overlapping runs hand in out of order every day, and the fill adds the past
after live runs. The ledger comes out as in time order: each reading closes all share below it by
its time, so a stretch accounted from a later reading is dated by the earlier one when it comes,
and its length moves to that day; a window's first gap is not told apart, and kept so, when the
window began before the earliest reading the ledger holds, and becomes an ordinary gap when an
earlier reading arrives; and the cuts are kept from the earliest run added with them. A ledger
written before this (version 1) is rebuilt once by the tick from the readings the plan-limit
document keeps with their runs (at most 600), runs in the order of their last reading, open runs
left open; cost, tokens and runs are untouched.

**A renewed allowance.** The weekly window's ledger takes the share as only rising within one
allowance. The plan may renew it within a week, keeping the reset (production showed 0.99, then
0.04 fourteen minutes later with the same reset). A reading more than 0.02 below its allowance's
top, read after that top, is a renewal: it starts a new allowance of the same reset, kept apart
with when it began, and a fall inside one run's own readings splits them the same way. Each
reading goes to the allowance its time lies in. A tolerance of 0.02 lets a dip of a point or two
between two readings pass as rounding. A reading earlier and higher than its allowance's top (a
renewal learned backwards, which runs handed in in order never give) is left out with a note. The
days count every allowance. The page lists the renewals in its period (`renewed`), and this
week's chart and pace are the newest allowance's, the pace from when it began (`renewedAt`). When
the latest reading already shows a renewal the ledger has not learned (a run still going read it),
the week is drawn from that reading alone, not told apart and with no pace, until the run hands in.

Codex's calls were not recorded before a date. Whenever the sums or the rows change, the runs the
rows say Codex reviewed, with no Codex use in the sums and started before its first, are counted,
leaving out runs still going (their reviews' use comes with their end)
(`unrecorded`: runs, calls, and the day recording began), and the page says so rather than
showing Codex as not used.

**What OpenAI charged** (`apps/api/src/openai-billing.ts`, `packages/core/src/openai-billing.ts`,
`packages/connectors/src/openai-admin.ts`). An OpenAI admin key, optional, set in Settings on
Codex's card, lets Usage show what OpenAI charged Autopilot's Codex key instead of the estimate.
It is kept in the control function's secret (`OPENAI_ADMIN_KEY`), never the worker's, and only
the control function reads it. Saving it asks OpenAI to read one day's costs with it first; its
Test does that again with the key kept. An admin key can manage the organization: Autopilot only
sends it `GET` requests to `api.openai.com/v1/organization/`, and never logs it, notes it, or
notes any answer's body.

- **Which key is Autopilot's.** OpenAI bills by key, and its lists show a key only redacted
  (`sk-abc...xyz`). Autopilot lists the account's projects and each project's keys, and matches
  each redacted value against the Codex key saved in Settings, read into memory for the match
  and nothing else. One match is kept, with its id and name, in `config/usage/openai-key.json`
  (never a value, whole or redacted). With none or several, the keys are listed there by name
  and project (at most 100), and Settings asks "Which key is Autopilot's?"; the choice is kept.
  The match is made again when either key is saved, and by the tick when either changed since.
- **The reads.** The tick reads the billing at most every 30 minutes, claimed by a conditional
  write so one copy reads: `GET /organization/costs` by day grouped by key and line item, and
  `GET /organization/usage/completions` by day for Autopilot's key, grouped by key and model,
  paged through. The first read goes 30 days back; later ones the last 3 days, which replace
  what was kept for them. It starts with 30 seconds or more of the function's time left.
- **What is kept.** `config/usage/openai-billing.json`, at most 100 days: per UTC day, Autopilot's
  key's cost by line item, its tokens and requests by model, and the account's other keys' cost
  together (charges tied to no key count with them). No other key's id or name is kept.
- **A failed read** keeps what was read, and the card says why in one line until a read works.

The Codex card then shows "Charged by OpenAI" for the period, by day (today "so far") and by
month, by model joined from the costs and the tokens, and one line with the other keys' total.
By run stays an estimate (OpenAI bills by day, not by run), and the line about Codex's unrecorded
reviews goes once the billing covers those days. Without an admin key the card is the estimate,
with one line that links to the field. A ChatGPT plan is not charged by the token: on one the
card is as before.

## What keeps a run safe

- **A planning run can write nowhere.** Its GitHub token only reads, and whatever it writes
  in its copies of the repositories is thrown away with the task.
- **Claude Code holds no key to anything but itself.** In the worker it runs as an
  unprivileged user, in a copy of the repository that has no remote. The GitHub token stays
  with the runner, which is a different user. The worker has no AWS role at all. Even the
  Claude token stays with the runner: Claude Code reaches the API through a relay in the
  runner's process, with a token made up for the task. The relay sends the real one on as its
  kind needs, a Claude plan's token as a token and an Anthropic API key as a key (see
  [the relay](claude-code-headless.md#the-relay-the-token-stays-with-the-runner)).
- **Nothing reaches GitHub unchecked.** The agent's work leaves its copy as a patch. The
  runner applies it to its own clean clone and judges what is staged there.
- **One branch, never forced, never the default branch.** GitHub's free plan cannot enforce
  the `autopilot/` rule, so the runner does.
- **The ticket is data.** It is quoted to Claude Code as text to act on, not as instructions
  that can change the rules.
- **A repository cannot reconfigure the agent.** Its Claude hooks, settings and MCP servers
  are not loaded. The worker's own rules for Claude Code are in
  `apps/worker/managed-settings.json`.
- **Protected paths stop a run.** `.github/`, and at any depth `.claude/`, `.mcp.json`,
  `CLAUDE.md`, `CLAUDE.local.md` and `AGENTS.md`, plus a list per repository.
- **An install or a build is not part of the change.** Where a repository tracks files that
  its own `.gitignore` names, such as a committed `node_modules`, changes to them are left
  out, and the pull request says how many.
- **Each tool is pinned.** Claude Code, Codex, Playwright and Go are fixed versions, and
  Postgres a fixed major version, in `apps/worker/Dockerfile`, changed only by a pull request.

## When something goes wrong

- **On the ticket:** every start, every result, and every reason a run did not start or did
  not finish, with the last lines of the worker's output when it failed. If the worker dies
  in its first six minutes without a word, the ticket gets the reason its runner gives
  instead, such as running out of memory.
- **On the run's page in the web app:** what the worker printed.
- **Runners, Test the runner:** starts one worker and names the step that failed: it could
  not start, it could not reach Autopilot, its saves, its files or its tools.
- **In the API's log** (`docker compose logs api`, or `kubectl -n autopilot logs
  deployment/autopilot-api`): why it could not start, and the setup code.

How to install, back up and upgrade Autopilot is in [install.md](install.md).
