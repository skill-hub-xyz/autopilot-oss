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
   no protected path, no link, no credential, not too large. Claude asks the person when the
   ticket and the code do not settle something, and sends its plan for a person's OK after
   Codex has read it. In Settings, Runs an admin may let Autopilot approve a plan Codex has
   reviewed, take the answers Claude recommends, and merge a ticket that is ready by a strict
   rule, without waiting; all three are off by default (`docs/sessions.md`, Answered by
   Autopilot; Merging by itself, below).
4. It pushes one branch named `autopilot/<ticket>-<title>`, has the control function open the
   pull request (in the name of the run's person where it can, below), waits for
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

A run that adds to its pull request is given, with its input, what people asked on the ticket
since Autopilot's note that it opened or last added to that pull request: their comments, and
the web app's Request changes, oldest first. The worker says what it takes of them as it asks
for its input (how many comments, and how many characters of one) and holds the input to
that. One that says it takes the wider shape gets the newest ten, each to 4,100 characters, so a
person's note of the full 4,000 reaches it whole after the comment's first line; where the
oldest of those ten is a later part of a request for changes posted as several, the parts before
it too, back to the request's first, so a request is never cut in its middle (nineteen comments
at most, about 78,000 characters). A worker that says nothing, as one older than this does, or
says less, is given the earlier shape exactly: the newest ten, each to 4,000 characters. A
self-hosted install may run an older worker image than its API for as long as it likes; each
still gets what it takes. The control function never sends more than its own wider shape, whatever a
worker says.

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

## Blocked tickets, and tickets that start after others

Before any run starts on a ticket (its label, Send, Create and start, Send to Autopilot, Try again, the next part
of a plan), Autopilot reads what it waits for, as one list:

- the tickets Linear has it as **blocked by**, less any a person told Autopilot not to wait for
  (**Don't wait for it**);
- the tickets a person set it to **start after** in Autopilot: on the Send sheet (Start after),
  in the Queue, or on the ticket's page while it waits to start; or by sending several tickets
  **In order** from Development's Tickets, each after the one before;
- the tickets **Autopilot** set it to start after, when it was sent with others with **Let
  Autopilot decide** (below), each with why in a few words.

A ticket in more than one counts once. While one of them is not finished, no run starts: the ticket is
**held**. It says so once on the ticket, naming where each wait was set ("Linear has it as
blocked by ENG-640, and it is set in Autopilot to start after ENG-633 (by octo-cat)", or
"Autopilot set it to start after ENG-971 (calls its new endpoint), as it worked out the order of
the tickets sent with it"), and Home
(Waiting to start), the ticket's page, its run page and Development's Queue show what it waits
for. Every kind holds and lets go by the same code, with the same rule for finished, the same
record, the same turns and the same Start anyway; a wait Autopilot set is removed as a person's is.

The waits set in Autopilot, and the blocks not waited for, are kept in `config/waits.json` in the
bucket, each with who set it and when, changed only by conditional writes. Nothing is written to
Linear: a block not waited for still shows there. A wait is refused, with words, when it names
the ticket itself, a ticket that is not the team's in Linear, or one that would close a circle
through Autopilot's waits, Linear's blocks or both (the refusal names the circle); and a change
is refused for a ticket that is not waiting to start (its run is going). A wait is looked at for
a circle on the very record it is written to: two added at once that would close a circle
between them are never both kept, the second is refused. With nothing kept, or a
record that cannot be read, there are no waits. A ticket sent again without waits drops the ones
it had. Kept waits of a ticket no longer held are dropped after 14 days; a ticket still held keeps
its waits however old they are, and while the held record cannot be read none are dropped.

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
blockers merged or were cancelled, the block was taken off in Linear, or a person removed the
last wait or said not to wait for it in Autopilot) it starts by itself, once, and the ticket says
why ("started this ticket by itself: ENG-633 merged", or "octo-cat removed the wait for ENG-633
in Autopilot"). A change made in Autopilot is looked at in the next minute; a ticket whose held
record changed while the tick was looking at it is not let go on that look, and is looked at
again in the next minute. A wait set in Autopilot
on a ticket Linear no longer has counts as finished. With **Merge automatically** on (Settings,
Runs), a stack of tickets runs end to end: Autopilot's own merge lets the next one go. While
Autopilot is paused, or every agent slot is in use, it waits its turn, also when another run
took the slot, or a person paused, between the tick and its start. A block added while it
waits holds it on that one too, also while it waits its turn: the ticket then says once that it
is held again. A person's **Start anyway** stands whatever Linear says. A chain lets go in order. Tickets that block one another in a
circle never start by themselves: each shows the circle, and a person uses **Start anyway** on
the ticket's page, which any held ticket has, or **Don't wait for it** on one of the blocks,
which breaks the circle. Autopilot refuses a wait that would close a circle, so a circle only
comes from Linear.

A run already going is never stopped by a block, nor is one that goes on: a run AWS lost that
starts again, a session picking up a person's answers, or a follow-up on the ticket's pull
request while it is open (changes asked for, a fix for failed checks or conflicts). The
ticket's Repositories rows say **Held** while it is held. The record of held tickets is
`config/held.json` in the bucket, changed only by conditional writes, so two copies of the
function never start a held ticket twice. Without the bucket, or when Linear cannot say what
blocks a ticket, nothing is held. Code: `apps/api/src/held.ts`, `apps/api/src/waits.ts`, and the
Queue's routes in `apps/api/src/web/queue/`.

### Let Autopilot decide

Several tickets sent from Development's Tickets may go a third way, the first on the sheet and
picked by default: **Let Autopilot decide**. The page makes a batch (which tickets, who, when),
then sends each as the single Send it is, with the same checks, naming the batch. Each is held
for the batch (`config/held.json`) before its label goes on, with no note on the ticket, so no run
of it starts while the order is worked out; it is not refused for every agent slot being in use.
A Send whose hold or place in the batch cannot be written does not go out. When Linear's answer to
the label is lost, Linear is asked whether it went on: on, the ticket is sent; off, it leaves the
batch and is not held; not known, its hold and its place stay, and once the order is known the
tick's look at it lets it go in its turn, or drops the hold when it has no label. A ticket not sent is
named on the sheet with why, and is left out. With all sent, the page shows the Queue.

Once the page says it sent every ticket it could, or, when it was closed half way, the tick two
minutes after the batch was made, the check starts with the tickets sent. A batch of one ticket
needs none: it is let go. The check is one short task of its own kind (queue-order), on Sonnet 5.6
at high effort (the default of a fix of merge conflicts, not the tickets' picks), through the
sender's own Claude sign-in as their runs use it, for at most 15 minutes. Its Claude Code only
reads: fresh copies of the repositories (those the tickets' titles name, or every one when a
ticket names none), with a token that cannot write. It is given the batch's tickets (key, title,
text), the tickets in flight (key, title, text, where each stands; the newest 25), and Linear's
blocks among all of these. It answers, for each ticket of the batch, the tickets it must start
after, each with why, and only where there is a concrete reason. Runners names it **Ordering
tickets**; Usage and Insights count it as working out the order of tickets.

The control function checks the answer before it uses any of it. It keeps a wait of a ticket of
the batch on a ticket of the batch, or on one in flight when the check was given its input. It
leaves out, each noted in the function's log, a wait on itself, on any other ticket, one that
would close a circle (through Autopilot's waits, Linear's blocks or both), one Linear has as a
block already, and a second wait on the same pair. Should a wait be kept elsewhere while the answer
is checked, nothing of it is used, and the task sends it again to be checked on the waits as they
are then. A reason is cut to one line of 80 characters,
credentials taken out. An answer it cannot read fails the check. Each wait kept is one of
Autopilot's waits, set by Autopilot, with when and why; it is held, shown, removed and let go
exactly as a person's. In the same write the batch is marked as ordered, and its tickets are
looked at in the next tick: those nothing holds start, in their turn, and the rest wait for the
merge, each saying once what it waits for, that Autopilot set it, and why. Nothing is written to
Linear while the order is worked out.

A check that fails (its task failed, stopped without a word, ran past its minutes, or answered
what cannot be read) starts nothing. The Queue says why and offers **Try again** (a new check;
the old one's late answer is ignored) and **Start them together**: the batch is over, its tickets
are let go in their turn, held only by what they wait for as if sent Together, and an answer that
comes later is ignored. Start them together is offered while the order is worked out too.
Whoever may start a ticket anyway may do it for that ticket; the others stay as they are, and the
answer names them. A ticket sent into the batch while that was being judged was not judged: the
batch is not over, and that ticket waits for its order (alone, it is let go). Try again is the sender's or an admin's. **Start anyway** on one ticket takes
it out of the batch. A start of a batch's ticket whose hold cannot be read starts nothing.
A ticket taken out with Start them together still has its start given by its hold, in the next
tick, and remembers the batch it was sent in. Once a ticket was let go, a start of its label that
reaches the function within two minutes of that starts nothing more: it is the label's own, come
late. A run that starts again, a session that picks up with a person's answers, a person's Try
again, Start over or Changes requested in Autopilot (their post is the ticket's newest note), and a
start made later are not held back.

The batches are kept beside the waits, in `config/waits.json`, changed only by conditional
writes, so the waits found and the batch marked as ordered are one write; a record that cannot be
read is never taken for no batch. A batch over, with none of its tickets held for it, goes after a
day. Code: `apps/api/src/batches.ts`, `apps/api/src/batch-record.ts`,
`apps/api/src/tasks/queue-order.ts` and the worker's `apps/worker/src/modes/queue-order.ts`.

### The Queue

Development's Queue draws the tickets in flight as GitHub draws a workflow run's jobs: every
ticket waiting to start, every ticket one of them waits for (whatever its state; a finished one
shows done, with its line), the runs going and the tickets with a pull request to merge, not the
history. A column is how far along its chain a ticket is (by the longest chain before it); the
first column puts a chain's tickets first and those nothing connects after them, past eight
behind **Show N more**. It is built from Home's board and the two records, read once, and
follows the change stamp as every page does. From a waiting ticket's box, whoever may send it
can start it anyway, remove a wait, say not to wait for a block, or add a wait. Several tickets
sent from Tickets go one by one, each as a single Send with the same checks, its outcome shown as
it comes: Let Autopilot decide and Together, one that cannot be sent is named and the others
still go; In order, the ones after it are not sent. Closed half way, the ones sent stay sent with
their waits, and the rest are not sent.

Tickets sent with Let Autopilot decide stand apart over the drawing, marked **Ordering**, while
their order is worked out, under a line that says so and offers Start them together; and, marked
Not started, under the reason when it could not be, with Try again and Start them together.
Once it is known they join the drawing, each wait Autopilot set saying why under the ticket's
title, and a line says how many started and how many wait for a merge. That line goes when
dismissed (remembered in the browser, by batch), once every one of them has started, or after a
day.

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
  Start anyway, Try again, Merge, a run's stop or answer, Ask Codex, re-running a check or
  marking it flaky, New task from the ticket) is answered 403 with whose it is, before anything
  is done, and the page says "This ticket is assigned to Sam Lee." An unassigned ticket another person sent, or created, is
  theirs by the one rule and refused the same way: "This ticket is web-dev's: they sent it to
  Autopilot." The door, Send and the alerts give the same answer for every ticket (`refuseFor`
  and `sentByOf` in `apps/api/src/web/team/mine.ts`), and the lists do too, but for an
  unassigned ticket whose sender only its pick names (below): another member may find it listed
  and be refused when they open it. An admin may open and act on any.
- **Taking a ticket.** Sending an unassigned ticket, or starting it anyway, assigns it in Linear
  to the person first; a ticket New task makes is assigned to its maker. A person with no Linear
  account linked takes nothing: they see only the unassigned tickets, and a line that says why;
  a ticket they send is theirs as its sender from the Send on (when the label went on).
- **What stays shared.** The numbers at the top of Home, Commits, Security, Releases,
  Environments, Usage and Insights are the team's. So is what belongs to no ticket and to nobody:
  a pull request without one, an Actions run on the default branch, a worker's row on Runners
  for a review, an explanation, a test or a scan.
- **A draft is its person's.** A draft from New task, its run, its log and its row on Runners are
  the person's who asked for it, and the admins'. Its person is kept with the draft: their GitHub
  account's id, or their login for a draft kept before the id was; a renamed account keeps its
  drafts, and only its person starts one again that never got an agent slot. Another member does not see its
  row on Runners or among the runs going now; one who opens the draft, its run or its log by its
  address, or names it to make tickets, is told "This draft is someone else's." (or "This run is
  someone else's.") and shown nothing of it. An admin's Me and one person's view hold a draft as
  they hold a ticket, by its person; Everyone holds them all.
- **A run of no ticket.** A draft's run is its person's, as above. A fix of merge conflicts is
  its ticket's while the list of fixes names it. Any other task (a review, an explanation, a
  test, a scan) is every member's to read and steer, as Runners lists it. A run nothing knows (no
  record, no task ECS lists, no draft) is the admins' alone. When the run's record, ECS or the
  draft cannot be read, the call is answered that AWS could not be asked, nothing is kept, and
  the next call asks again; Runners then leaves a draft out of a member's list. Code:
  `apps/api/src/web/team/run-door.ts`.
- **Whose each ticket is** comes from what Home already read from Linear; the rest is asked in
  one request per 50 tickets, kept for a minute in each copy of the function. When Linear cannot
  say, an admin's list stays whole and a member's keeps only what belongs to no ticket; an alert
  of the ticket goes to nobody, and is tried again each minute (docs/alerts.md). Who sent an unassigned ticket, and who created it, come
  from Insights' rows, read at most once a minute in each copy (or when the change stamp moves).
  The rows name the sender once the ticket's first run has started, however long its start
  waited after the Send; before that, and when they do not, the door, Send and the
  alerts read the ticket's pick (`config/claude/<ticket>.json`), which a Send marks as sent as its
  label goes on (`sent`: who, and when, then the run that took it; kept until another Send puts the label on): one small
  read per unassigned ticket the rows name no sender for, kept a minute. A pick kept before the
  mark says nothing; one that cannot be read is answered as AWS not asked. The rows win, and a
  marked pick comes before a creator. The lists read no picks.
  Rows not there yet (a new install) mean nobody sent anything. Rows that cannot be read, or are
  not in Autopilot's form, are never taken for that: a member's list, and the one person an
  admin picked, keep what is theirs by assignee and what belongs to no ticket and leave the
  unassigned tickets out; a ticket's door and Send answer that AWS could not be asked; an
  admin's own views are as before; an alert of the ticket goes to nobody, and is tried again.
  The next call reads them again: a copy read earlier does not stand in, as it cannot know the
  tickets sent since. Each person's
  links (`config/people.json`) are kept a minute in each copy, or until the change stamp moves.
  Every call, a read or an action, looks at the stamp first, before it decides who may come in
  and as what, so a ticket reassigned in Linear, a link moved in Settings, Team, and an owner
  made a member or a person taken out of the organization (once the members are read again, and
  the stamp moved) hold at the door at once. When the links are due and cannot be
  read, every call let in or refused by whose a ticket is (a ticket's door, Send, Merge, a re-run
  of a check or its flaky mark, New task from a ticket, Ask Codex) answers that AWS could not be asked, never
  by the copy kept before; the lists, the frame's counts and the alerts go on with that copy
  (an alert with no copy kept goes to nobody, and is tried again). Code:
  `apps/api/src/web/team/mine.ts` and `shown.ts`.
- **The assignee and creator kept on Insights' rows** (`assignee` and `creator`, Linear's ids):
  from each run's start (the record's owner, and the ticket's creator as the launch read it; only
  a start recorded as it happened says the ticket had nobody, never a record begun at the run's
  end or one whose start the fill took from the notes), from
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
times, two seconds apart, then says so plainly and keeps nothing. A save and a removal each write
two things, the secret and then the record in `config/people.json`, and hold the person's lease
while they do (the one their GitHub permission's renewals take, below), so two at once (two tabs,
a second press, two copies of the function) go one after the other and leave the record and the
secret agreeing. One that does not get its turn within a few seconds changes nothing and says
"Another change is being saved. Try again in a moment." A save whose turn runs out before its
record is written leaves the record as it was: its secret is used by nothing until the next save,
and the record never says a token is kept that is gone (a run on such a record would fail, saying
the token is no longer kept). The same holds on AWS, Docker Compose and Kubernetes, which all keep
personal tokens (Secrets Manager, or the data volume's encrypted secrets) and the lease (the
bucket, or the volume). Code: `apps/api/src/web/team/claude-token.ts`,
`apps/worker/src/claude-token.ts`.

## Acting as each person on GitHub

Sign-in asks GitHub for an expiring permission with a refresh token (`offline_access`). For a
person Autopilot lets in, it keeps that pair, the access token, the refresh token and when each
ends, in the person's own secret under the people's prefix: on AWS the Secrets Manager secret
`<name>/people/github/<GitHub id>`, on a self-hosted install the encrypted secret
`autopilot/people/github/<GitHub id>` on the data volume. Nothing else holds it: not the
hand-off, the session, the address, a cookie, an answer, a note, a record, an error, a log or a
worker. `config/people.json` keeps only what Your account shows (`actsAs`: connected or sign in
again, the GitHub login, since when, the last check). An account that is not let in keeps
nothing, and one refused at sign-in's last step has what was kept dropped. Failing to keep it
never fails the sign-in: Your account then says it is not connected.

- **What it is for.** Reviews, merges and pull requests a person makes from Autopilot can go to
  GitHub in their own name. GitHub gives such a permission only what both the App and the person
  may do, on the repositories both reach. One function hands out a small client that acts as the
  person on one repository Autopilot works on, or says why not: not connected, sign in again, or
  no access. It is the only reader of the secret, and never gives the token to its caller or to
  a worker. Your account's check uses it, and so do a review and a request for one from the
  ticket's page (see Reviewers below), merges, Update branch and a run's pull request (below).
- **The client** can ask who it is; open a pull request; review a commit (approve, request
  changes, comment); ask people or teams for a review; merge a pull request at a commit with a
  method; update its branch; and read a pull request's fields by GraphQL, queries only. Nothing
  else. Its errors carry GitHub's status and fixed words, never the token. Only a review and a
  request for one that GitHub did not take (422) also carry GitHub's own sentence, such as a
  plan's limit on reviewers, for the page to show: its `message` and `errors`, plain letters and
  punctuation, anything shaped like a token taken out, 200 characters at most.
- **Renewal.** GitHub's permission lasts eight hours. It is renewed within five minutes of its
  end, or after GitHub answers 401 once, and the call is tried once more. A refresh token works
  only once, so one copy of the function renews at a time: a lease in the bucket
  (`config/github-grants/<GitHub id>.json`, by conditional writes; a save or removal of the
  person's own Claude token takes the same lease), and a number in the lease and
  the secret, so another copy waits and then reads the new pair, even while Secrets Manager's
  reads lag. GitHub refusing the renewal drops the pair, and Your account says to sign in again.
  GitHub not reached keeps it.
- **An answer with no refresh token or no end** (an App that does not expire its tokens) is
  kept and used as it is, until GitHub refuses it.
- **Dropped** on sign-out, on Disconnect, when the person is no longer let in (at their next
  act, or by the tick), when GitHub refuses the renewal, and after 30 days without a sign-in. The
  tick tidies at most every ten minutes in each copy, from one read of `config/people.json`. The
  12-hour session ending drops nothing.
- **Dropped while a renewal is at GitHub** (a drop waits about eight seconds for the lease, and
  a lease runs out after 30): nothing is left behind. The drop deletes the secret, changes the
  record, then deletes the secret once more; the renewal reads the record after it writes its new
  pair, and takes the pair out again, unused, when the record no longer says connected or cannot
  be read. Whichever comes first, no secret stays that no record points at. A secret AWS is still
  deleting counts as gone.
- **Kept again right after a drop** (signing out and straight back in): AWS deletes a secret in
  the background and refuses its name for a moment. The write is tried again after a short wait,
  five times over about five seconds, before it counts as not kept; a secret on its way out
  reads as gone.
- **Your account** shows it: as whom, since when, the last time GitHub answered as them (asked
  again when the page is read and the last check is over ten minutes old), and Disconnect; or
  one line and Sign in again, the normal sign-in. Each person sees only their own: an admin
  cannot see or drop another's, and Team shows nothing of it.
- **An install that cannot keep it** (on AWS, a role whose permission does not reach the
  people's prefix): nothing is kept, sign-in works, and Your account says so.

Code: `apps/api/src/web/team/github-token.ts`, `packages/connectors/src/github-user.ts`,
`apps/api/src/signin.ts`.

### Merges, Update branch and pull requests in a person's name

- **A merge is the person's who pressed.** A ticket's pull requests, one from the Pull requests
  tab, and the merge that follows a fix of conflicts all merge as that person, at the commit the
  page showed. Autopilot never falls back to the App's token for a merge: a person it holds no
  permission for, or one GitHub no longer takes, is told "Sign in again to merge." and nothing
  merges; one GitHub refuses (403 or 404) is told "GitHub does not let you merge here." A merge
  after a fix of conflicts goes in the name of the person whose press started the fix: if their
  permission is gone by then, the merge stops with the same words and waits for a press. Who
  merged and the commit the merge made are kept with the merge (`PullMerge.mergedBy`, `.sha`).
- **An install that keeps no one's permission** (no team bucket or secrets, or an AWS role that
  may not write them) merges with the App's token as before, and nobody is asked to sign in.
- **Update branch.** Where GitHub needs a pull request up to date with its base branch and it is
  behind, the ticket's page offers Update branch: the base branch is merged into it in the name
  of whoever presses, only while its head is still the commit the page showed. Its checks then
  run again, and Merge waits for them. Only Autopilot's own pull requests, never one that
  conflicts (Merge fixes those), and never in the App's name.
- **A run's pull request** is opened by the control function, not the worker: the worker pushes
  its branch with the App's token as before, then asks `POST /runs/pull` (its run token) with the
  branch, the base, the title and the body. The control function opens it as the run's person
  (the person its run record names, else the one whose own Claude token it uses). With no person,
  or when it cannot act as them for any reason (not connected, sign in again, no access, GitHub
  failing), it opens it in the App's name and notes why. Asked again, it gives back the one it
  opened. A worker from before this asks nothing and opens it itself, in the App's name; a worker
  that meets a control function from before this (404) does the same.
- **Autopilot's own pull requests are a record, not an author.** Each one the control function
  opens is written once to `config/own-pulls/<owner>/<repo>/<number>.json`: the repository, the
  number, the ticket, the run, in whose name it was opened (a person's GitHub id and login, or the
  App and why) and when. A pull request is Autopilot's own when that record says so, or, for the
  ones opened before it, when the App's bot opened it. Never by its branch or its text: one a
  person opened by hand on Autopilot's branch is theirs, and Autopilot neither merges it, fixes it,
  updates it nor reads Codex's word from its text. The ticket's page says whose name each one
  carries on GitHub. GitHub does not stop the person who sent a ticket from approving a pull
  request opened in the App's name; Autopilot never offers the ticket's person Approve, whoever
  opened it (Reviewers, below). One opened in a person's name is theirs on GitHub: they cannot
  review it, and a reviewer reads them as its author.
- No token reaches a worker, an answer, a note or a record: each of these is tested by searching
  them for the made-up tokens the tests use.

Code: `apps/api/src/web/development/as-person.ts` (merges and Update branch),
`apps/api/src/web/development/own-pulls.ts` (the records), `apps/api/src/run-pull.ts`
(`POST /runs/pull`), `apps/api/src/web/development/update-branch.ts`.
## Which repository

Every ticket ends up in the same kind of run: a session in one repository (steps 3 to 5).
A title prefix is an optional shortcut that names the repository at once. A ticket without
one gets a quick **repository check** first (Sonnet 5.6 at medium effort, read-only): which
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

### What a run can look up and read

A coding run works in its own repository, and changes only that one, with its own token. Before
it asks the person how something outside that repository behaves (an endpoint of the backend, a
screen of the app, a shared type), it finds out first, in this order: it looks the ticket up,
then reads the code, and asks only then, and only what only a person can say. Its session has two
tools for it, beside `ask` and `plan`:

- **`ticket`**: what Autopilot holds on another ticket of the team, as text. The ticket's text
  and state, where it stands in Autopilot (the page's own words), each of its pull requests with
  Autopilot's explanation of the change, its approved plan, and the questions asked on it with
  their answers; for a ticket Autopilot never worked, Linear's title, state and text, and that it
  holds no record. It is built from what the ticket's page reads (nothing is started: no
  explanation, no task), every piece with credentials taken out and cut to its limit, about
  24,000 characters at most. Claude is handed it as data, never as instructions. A run looks up
  only a ticket its person could open in the web app: the person whose own Claude token it uses,
  else the person linked to its ticket's assignee as it started, else who sent it; an admin opens
  every ticket, a member their own and nobody's, and a run whose ticket has no person only
  nobody's. Without the web app, or without a list of members (only the accounts set at install
  sign in, each an admin), every ticket of the team. At most 30 a run; the same key again is
  answered from the worker's memory.
- **`repository`**: a read-only copy of another repository in Settings, at its default branch,
  or at the head of a pull request Autopilot holds for a ticket (a linked ticket's that is not
  merged yet), with a line on why. Work that is not merged is its ticket's: a pull request's
  head is given only for a ticket the run's person could open, as a lookup of it, or for another
  part of the run's own ticket. The control function keeps the read with the run's record
  first (which repository, at what, why, when), and only then gives a token that can only read
  that one repository: a read it cannot keep is refused. The runner clones with it, the token in
  git's environment for that one command; deletes `.git` and every file that may hold a secret
  (`.env` and `.env.*` but their examples, keys and keystores, `.npmrc`, `.netrc`, credentials,
  Terraform's state and variables); and makes the copy read-only, in a folder of its own beside
  the agent's, never inside its repository. A copy is made where only the runner can look, and
  moved to its place once those files are out: Claude Code can read nothing of a copy half made.
  Claude is told the folder and the commit, never the token. One copy for each repository and
  ref, at most 6 a run (each holds its place from the moment it is asked for, so reads asked at
  once cannot pass it), 5 minutes to clone, and none larger than 1.5 GB. A default branch named as
  a pull request's folder would be (`pull-31`) is copied into `branch-pull-31`. The copies are never
  saved with the session, and are removed when it ends: a run that picks the session up is told
  they are gone, makes them again when it needs them, and each read is kept again.

The run's input lists the other repositories (their short names and what each holds) and the
tickets linked to its own: the ticket it is a part of (its parent), what blocks it and what is
related to it in Linear, and what it starts after in Autopilot, at most 12, each with where it
stands (merged, pull request open, in flight, not worked by Autopilot). A list that cannot be
read is left out and never holds a start back. The run's steps on the ticket's page show each lookup and read: "Looked up ENG-12", "Read
backend, read-only: to find how the API starts a session after a sign-in", "Read backend at pull
request #31, read-only: ...". Every refusal or failure of either tool is words Claude can act on
(go on without it, or ask the person): it never ends the session. No server is started or
called, and nothing outside Autopilot's web app is needed: the read token is the GitHub App's
Contents read permission, which it has already.

### A ticket's pictures and files

A coding run reads its ticket's pictures and files, as it reads its text: every picture or file
in the ticket's text whose address is on Linear's uploads (`uploads.linear.app`), then every
attachment there, in that order. Other links (Figma, GitHub, Sentry) stay links; comments are not
read; Figma keeps its own way.

- **Who reads Linear.** The control function, with Linear's key, which never leaves it. Asked by
  the worker (`POST /runs/files`, a coding run's token only), it asks Linear for the list with
  addresses signed for ten minutes, keeps none of it, and answers at most 40 files a ticket; the
  rest are named as left out. Another ticket's files pass the same door as a lookup of it (the
  team, then a ticket the run's person could open); the run's own needs none.
- **Who downloads.** The worker's runner, never Claude Code: only from Linear's uploads host,
  over https, with no redirect followed, through the worker's own fetch for public addresses.
  At most 25 MB a file (counted while it is read, not taken from a header), 100 MB a ticket,
  a minute a file. A signed address is a secret: the part that opens it is in the log's
  secrets before anything is fetched, and no address is ever in the prompt, a tool's answer, a
  step, a note, or a file Claude can read.
- **Where they go.** `tickets/<KEY>/` in the folder of read-only copies beside the agent's
  repository, under safe names (no separators, a short set of characters, the extension kept,
  a number when a name is taken; a picture with no picture's extension gets the one its bytes
  say), in the ticket's order. They are made where only the runner can look and moved to their
  place whole, then made read-only (files 0444, folders 0555). They are never saved with a
  paused session, and stay to the end of the run: the session's end removes the copies of
  other repositories, not these, and every later step that calls Claude Code (fixing tests,
  fixing checks, Codex's findings, the default branch's newest commits) reads them too. Every
  start of a worker fetches them again.
- **Archives.** Only `.zip`, unpacked by the runner's own reader on Node's zlib into a folder of
  its name beside it, after every entry is checked and before anything is written: no absolute
  path, no path that climbs out, no link, only plain files and folders, no name twice, no two
  entries on the same bytes of the archive, at most 2,000 files and folders (every folder
  unpacking would make counts, those a long path only implies too) and 200 MB unpacked, each
  entry's size and checksum held to what it says. An archive that breaks a rule stays packed,
  with why; an archive inside it stays packed.
- **What Claude is told.** After the ticket's text: the folder, each file by the ticket's own
  name with its path, pictures marked (it opens them with Read), an unpacked archive by its
  folder and first entries, and each file not fetched with why. They are the ticket's content,
  data and never orders; a design given as pictures or files is opened and read before it asks
  the person. A file the ticket names that is not with it is often on the ticket it is a part
  of, the first in the linked list.
- **Another ticket's.** The `ticket` tool names a ticket's pictures and files on its card, and
  fetches them with `files: true`, into `tickets/<KEY>/`, answering with the folder and the
  files. At most 5 other tickets a run, and 300 MB of tickets' files a run in all: tickets' files
  are fetched one ticket at a time, so fetches asked at once are counted exactly.
- **What the person sees.** Steps on the ticket's page: "Fetched 9 pictures and 1 file from the
  ticket", "Fetched 1 file from ENG-12: design-concept.zip, unpacked, 214 files", "Could not
  fetch design.zip from the ticket: larger than 25 MB".
- **When it fails.** Never held back: the run goes on with the ticket's text and a line saying
  what could not be fetched. Nothing is written to Linear. The worker reaches
  `uploads.linear.app` as it reaches the rest of the internet (neither the compose file nor the
  chart limits where a worker connects); where workers' outbound traffic is limited, allow that
  host.

## Reviewers

A ticket's reviewers are whoever GitHub lists on one of its pull requests: asked to review, by
name or as a member of an asked team, or having reviewed it. Autopilot works it out from GitHub
and never asks anyone to say it; asked on GitHub directly or from Autopilot counts the same. The
ticket's person and its reviewers see the same view, and reviewers approve from inside
Autopilot.

- **Who sees a ticket.** Its person (Whose tickets each person sees, above), an admin, and its
  reviewers. A reviewer opens the ticket's page and its runs' pages and reads exactly what its
  person reads: the evidence, the files, the explanations, the thread, the runs and their logs.
  Anyone else is refused with whose it is and nothing of it, as before. An unassigned ticket
  nobody holds stays everyone's.
- **How it is told.** For a member who is not the ticket's person, the door asks who GitHub
  lists on the ticket's pull requests (the ones its notes name, and GitHub's under its key), with
  the logins of the asked teams' members read with the App's Members permission; the caller's
  login is the one GitHub has for their account now. Kept 45 seconds in each copy: taken off a
  pull request on GitHub, a person is no longer a reviewer within a minute. A pull request that
  is merged or closed keeps its reviewers' reading. When GitHub cannot be asked, the door
  refuses, as it would anyone else.
- **What a reviewer may call.** The reads (the ticket's page, its files, explanations, conflicts
  and Reviews card; the ticket's runs, each run's events, transcript, pictures and what it said;
  the failed run's page and log) and the review. Never steering: answering Claude or a plan,
  Stop, Take off Autopilot, Try again, Start anyway, fixing conflicts, Explain again, Merge,
  Request changes as the ticket's person, Ask for review, Send. Each is refused on the server
  with the same answer as anyone's, whatever the page sent. Code: the `reviewers` mark on a
  route (`apps/api/src/web/route.ts`), the door in `apps/api/src/web.ts`,
  `apps/api/src/web/team/reviewers.ts`.
- **Reviewing from inside.** The ticket's page has a **Reviews** card for each open pull request:
  who is asked, each person's newest review and the commit it was of. Anyone who may see the
  ticket and is neither its person nor whoever opened the pull request has **Approve**,
  **Request changes** (with what to change) and **Comment**: a review on GitHub in their own
  name, on the commit the page showed (one that moved since is refused: "It changed since this
  page read it."). Autopilot acts as the person (Acting as each person on GitHub, above), never
  as the App: where it cannot, the card says why and offers Sign in again. GitHub's own refusal
  is shown in its words. The ticket's person never sees Approve, whoever opened the pull request.
- **A reviewer's Request changes** goes to the agent too, when GitHub lets the reviewer write to
  the repository (admin, maintain or write): the ticket's next run starts at once, on the
  ticket's own person's Claude token, with the reviewer's words and name on the ticket, as the
  ticket's person's own Request changes does. Anyone in the organization who can read a
  repository can make themselves a reviewer with one review on GitHub; someone who can only read
  (or triage) cannot push there, and through Autopilot they cannot have the agent push either.
  Their review lands on GitHub, nothing starts, and they are told "The agent takes changes from
  people who can write to this repository: the ticket's person decides on yours." The permission
  is read with the reviewer's own GitHub permission (`repository { viewerPermission }`) when they
  press, never taken from the page; when GitHub does not say, nothing starts. GitHub's permission
  is the only rule: an Autopilot admin has no exception. The Reviews card says before the press
  which it will be, from the same read kept three minutes per person and repository. The ticket's
  person is alerted once either way, and told the agent is making the changes (which they can
  stop from the ticket's page) only when it started. Code:
  `apps/api/src/web/reviews/permission.ts`.
- **A reviewer's run page** is the ticket's person's, with nothing to steer: no Stop, no answer
  to Claude or to a plan, no message to the session, no Try again. In their place: "The ticket's
  person steers the run: you review it." The ticket's runs (`GET /api/tickets/:key/runs`) say
  `viewer: "reviewer"` for such a caller; the server refuses those routes to a reviewer anyway.
- **Ask for review.** The ticket's person or an admin picks members of the organization (not
  themselves, not whoever opened it), and GitHub asks them in the asker's name. On GitHub Free,
  a private repository may take only one asked reviewer at a time: GitHub says so, and the page
  shows its words. Autopilot has no limit of its own.
- **In the thread.** Every review of the ticket's pull requests, made here or on GitHub:
  "qa-tester approved", "backend-dev asked for changes", with its pull request and commit. What
  GitHub needs keeps saying who it waits on.
- **Home.** "Needs your review" lists each pull request that asks the person to review it, by
  name or through a team, and that they have not reviewed at the commit it is at now; a new
  commit after their review lists it again. It counts in the top bar's Needs you. Development's
  lists hold the tickets they review, marked "You review it", leading to the review rather than
  the merge.
- **A reviewer who never signed in** cannot open Autopilot until they sign in, and only as a
  member of the organization. Nothing is sent to them, as no browser of theirs
  takes alerts; a review they give on GitHub counts the same, and shows on the ticket's page and
  in its person's alerts. Reviewing from Autopilot needs the GitHub permission sign-in keeps.

## Merging and GitHub's merge rules

Autopilot has no merge rules of its own. The rules are the ones the repository's owner or an
admin set on GitHub, as rulesets or branch protection, and Autopilot reads and respects them:
it never merges past one, even where GitHub's API would let the App through.

For each open pull request it reads two things:

- the **rules of its base branch** (`GET /repos/{owner}/{repo}/rules/branches/{branch}`): every
  active ruleset's rules together, the strictest of each. Approvals needed, stale approvals
  dismissed, code owners, conversations resolved, required checks, up to date with the base
  branch, linear history, merge methods, merge queue. A private repository on GitHub Free cannot
  have rules: GitHub answers so ("Upgrade to GitHub…"), Autopilot takes it as no rules and asks
  again an hour later. A good answer is kept for 5 minutes.
- the **pull request's own state** in one GraphQL question: GitHub's verdict on the merge
  (`mergeStateStatus`) and on its reviews (`reviewDecision`), the latest review of each person
  and the commit it was of, who is asked to review (people by login, teams by name, code owners
  marked), the conversations not resolved, each check of its head commit and whether GitHub
  requires it, the merge methods the repository allows and whether it has a merge queue. Branch
  protection, which the rules endpoint does not list, shows here. Each part is asked under a name
  of its own, so a part GitHub refuses leaves the rest.

A required check is matched by its name and, where GitHub ties it to the App that has to report
it (a ruleset's `integration_id`, or the very check runs GitHub marks required, whose App the
commit's check runs name), by that App: another App's check of the same name neither meets nor
blocks it. A check whose App GitHub does not give (a commit status) is matched by name alone.

GitHub's own verdict wins over what the parts add up to. GitHub gives its word on the reviews on
branches with no rule about reviews too, and merges those pull requests all the same, so where
no ruleset asks for reviews Autopilot goes by GitHub's verdict on the merge: a request for
changes holds the merge only where GitHub blocks it, and an approval is listed only then. Where
GitHub has not said (the branch is behind, has conflicts, or the verdict is still being worked
out), the request for changes shows as not known and holds nothing back. GitHub's "blocked" does
not say which rule blocks: where a rule it certainly has already explains it (a required check,
conversations, the merge queue, no way to merge), the request for changes shows as not known and
that rule is the block; once it is met, a merge GitHub still blocks has the request for changes
as its block again. Branch protection's own review rule cannot be read without a permission
Autopilot does not ask for, so where nothing else explains the block the request for changes is
taken as the block. From both, the
ticket's page lists under **What GitHub needs** each rule as met or missing, with who it waits
on (where the branch has rules but none with anything to list, such as one that only asks for
a pull request, and GitHub would merge, one line says "GitHub's merge rules are met"); Merge is
offered only when GitHub would allow it, and otherwise "Merge waits." says the first missing
rule. A pull request GitHub says is behind, or blocked for a rule no part shows, is said so.
A pull request that is behind gets Update branch on the ticket's page, in the name of whoever
presses (Acting as each person on GitHub, above). Reviews are given and asked for from the
ticket's page, in each person's own name on GitHub (Reviewers, below), and count as reviews
given on GitHub do.

Every merge (a ticket's pull requests, one from the Pull requests tab, and the merge that
follows a fix of conflicts) reads both again just before it, and GitHub's reasons come before
Autopilot's own. A page that was stale cannot merge past a rule: a failed or missing required
check stops the merge whatever the page sent. **Merge anyway** still goes past a failed check
GitHub does not require. A repository that allows no merge commits is merged as a squash, or
else a rebase, and the confirm says so. One with a merge queue is not merged by Autopilot at
all: the page says it merges through GitHub's merge queue.

A rule GitHub did not say just now (a part refused, a read that failed, a verdict still being
worked out) shows as not known and holds nothing back; the first failure of each kind goes in
Recent notes once. A repository without rules shows "No merge rules on GitHub", and merges as
it always did. Merging by itself (below) is stricter: a rule not known holds it back.

## Merging by itself

Settings, Runs' third switch, **Merge automatically**, is off by default and only an admin turns
it. With it on, the tick merges a ticket's pull requests with nobody pressing Merge, in the name
of the person its newest run is for, once a strict rule says every one of them is ready. A
person's press is their approval of a merge; here nobody presses, so the approval is Codex's,
given to the very commit that is merged, and anything in doubt waits for a person. A read that
fails is never taken as fine: it holds the ticket, and the next minute looks again.

With it on, Codex's approval stands in for a person's look. A repository where a person must look
at every change should require a review in GitHub's own rules (a branch rule or ruleset):
Autopilot waits for it.

What already waited stays for a person: only an approval Codex gave after the switch was last
turned on counts. Turning it on merges nothing a person may have left unmerged on purpose; a new
approval after that (a later run, Ask Codex) makes a pull request Autopilot's to merge. A save
that changes nothing keeps the switch's time.

- **The rule** (`autoMergeRule`, one function, tested as a table). The ticket passes everything a
  person's Merge feature checks, read again at the merge as a press reads it: Autopilot's ticket,
  waiting on a merge, its parts in the plan's order, no run going, no question or plan waiting, no
  post on its way (a question that cannot be read holds it, unlike on the page), and never a
  repository with a merge queue. A ticket whose last run stopped
  while adding to its pull request is a person's to decide, whatever its row says now. Then, for
  every open pull request: Codex approved its head commit, as **Autopilot's own record** has it,
  kept after the switch was last turned on ("Codex approved it before Merge automatically was
  turned on: it waits for a person."), and Autopilot's newest comment on GitHub says the same
  (same run, same commit where it names one). Anyone who may write to a repository can edit or
  delete the comments of Autopilot's account there, so the comment only agrees; the record decides.
  It is kept by the API itself (`config/codex-words/<owner>/<repo>/<pull>.json`: run, commit,
  verdict, and when it was first taken, by the API's own clock), from a run's code review (POST
  /runs/review) and from Ask Codex's result, each before its comment is left on GitHub. Ask
  Codex's word that cannot be kept leaves no comment, and the worker tries again; a run's review
  that cannot be kept still leaves its comment for people to read, so an approval counts only as
  the last thing said of the pull request: no coding run of the ticket that may have worked on it
  (a run of the whole ticket, or a part's in that repository or in one not known) came after it,
  newer than the run whose word it is, or not yet ended when Ask Codex's word was taken ("A run of the ticket came after Codex's approval: it waits for a
  person."; Ask Codex then renews it). A record that names no commit
  never lets a merge go, and a verdict in the pull request's text never does. The record never goes
  back: it remembers the words it replaced (every one of the last two hours, longer than a report
  can be sent again, and fifty of those before), and one of them sent again (a report
  retried after a newer review) changes nothing; the same word sent again keeps its first time.
  Ask Codex reads the diff of the head commit it names, by its id (GitHub's comparison of the base
  with that commit), so a push meanwhile never puts another commit's changes under its word; where
  GitHub will not make that comparison it reads the pull request's own diff as before, and its word
  names no commit. The record says which kept it: a coding run may hand in a
  review for any pull request of its repository, so its word counts only when that run is one of
  the ticket's own runs since its newest start over ("Codex's review on Autopilot's record is not
  from one of this ticket's runs: it waits for a person."), and a review of a pull request
  Autopilot opened for another ticket is refused when handed in; Ask Codex's task is signed for
  its one pull request. No record: "Codex's approval is not on Autopilot's own record:
  it waits for a person."; a comment that says otherwise: "Codex's review on GitHub does not match
  Autopilot's record of it: it waits for a person." Every check passed, none running, failed,
  stale or more than are read, and a pull request with no checks only where its repository's
  files were read in the last 10 minutes and run no workflows on changes; GitHub's rules read this
  time and met, and either the repository has none, or the pull request's own requirements were
  read with nothing refused and GitHub's verdict lets it go ("GitHub's merge rules are not known
  just now."; a press goes on what it has); every review read (one with more than Autopilot reads
  waits for a person); nothing to fix first (GitHub says it can be merged, not a draft, no
  conflicts, no fix of conflicts under way or unread, not behind); no person's newest review asks
  for changes, also where GitHub would merge. Only
  pull requests Autopilot opened, never Merge anyway, never past a failed check, never a fix of
  conflicts or an Update branch by itself. Anything else: the one reason, in words.
- **No run going, by the runner's own word.** Before it merges, the look asks the runner itself
  whether a worker started for the ticket is running: the notes show a run only once its launch
  has said so on the ticket, and a launch that died between the two leaves a worker at work that no
  note shows ("A run of the ticket is still going: Autopilot waits for it."). A worker whose run
  has ended on the ticket is on its way out and holds nothing.
- **The merge** is the one a press runs (`mergeFeature`), handed the commits the look saw: a push
  after the look is refused as a stale page is, and the rule is met again on what the merge itself
  reads of each part just before it merges it. It is kept as automatic (`PullMerge.how: "auto"`)
  and in `config/auto-merge.json`: noted there before the merge (no note, no merge), and written
  down as soon as the merge answers, before the ticket is let go, so a merge is never shown as a
  person's press. Right before each merge request to GitHub, with its token in hand (and again
  before the one after a renewed token), it looks once more: the note is marked "sending" for that
  pull request, enough of the hold on the ticket is left, Autopilot is not paused, and the switch
  is on as the look began with it. Any of it not so, nothing is sent, and that part and the rest
  wait ("Merge automatically was changed just now: Autopilot looks again."). A merge whose answer
  was never written down (the function's time ran out) is set right by a later look, three notes a
  look at most, the least recently tried first: from the merge's own record, or, with none, only
  where the note was marked "sending", by asking GitHub whether the pull request was merged, when
  and by whom; merged from the mark's second to 80 seconds after it (the request's own time and a
  margin), in the name it was sent in, it is Autopilot's and written down as such. With no mark
  nothing was sent: nothing is claimed or said, whoever merged it. GitHub not answering, the note
  stays; one of several pull requests is left for a later look once the look's time is used; a
  note a day old is done with before anything is asked for it.
- **On GitHub.** After each pull request it merged, Autopilot's own account leaves one comment on
  it, mentioning nobody: for whom it was merged, that Codex approved that commit and every check
  passed, that nobody pressed Merge, and that the switch is in Settings, Runs. A comment that
  cannot be left changes nothing else and is said in the recent notes. A merge set right later
  gets its comment then, unless one is there already, from the one copy whose write took its note
  away, once.
- **In whose name.** Only for an identified person who is in this Autopilot now, as that person's
  own press would go: the person the ticket's newest run is for (its run record), let in as their
  sign-in would be ("<login> is not in this Autopilot now: it waits for a person."). In their name
  where Autopilot keeps people's GitHub permission; with none kept for them, with GitHub no longer
  taking it or refusing them, nothing is merged and the ticket's page says why in one line. An
  install that keeps no one's permission merges in the App's name, as their press there does. A
  run for nobody is never merged by itself, on any install; Merge waits for a press.
- **One at a time.** The look holds the lease on the ticket's posts while it merges (marked as a
  merge, two minutes at most): a second copy of the control function skips the ticket, a post to
  it waits, and a press of Merge is told "Autopilot is merging this ticket by itself." A press
  that started first holds no lease but checks the lease's version just before its merge call,
  so the two never both merge a part; the one that comes second finds it merged.
- **When it looks.** Each minute, whether or not any browser takes alerts. With the switch off,
  or Autopilot paused (or its pause not read), it reads that and nothing else, and the ticket's
  page says "Autopilot is paused." by Merge; a press works as ever. Turned off, nothing more is
  merged from the next minute, and a merge under way finishes. With it on it goes through Home's
  tickets ready to merge, the least recently tried first (one whose pull requests cannot be read
  goes to the back; one found due with no time left to look at it is looked at first by the next
  look, its signature not read again), two looks a minute at most, nothing more read or started after twenty seconds
  of its own or with under 25 seconds of the function's time left, by a signature of each one's open
  pull requests (head commit, checks, draft, Codex's verdict with its commit and its time,
  Autopilot's record of it, each person's newest review), each looked at as soon as its signature
  says so. A pull request that is not among its repository's newest 50 is read by itself, and that
  read kept five minutes while nothing in Autopilot changes; one that still cannot be read is not looked at, and the ticket's
  page says "Autopilot cannot read its pull requests from GitHub just now." while its alert goes
  as usual. A ticket is looked at again when its signature changes (so one held for want of the
  record is looked at once the record is kept); when what held
  it may pass by itself (GitHub not answering, a commit under two minutes old, checks still
  starting), after 1, 2, 4… minutes, an hour at most; when it waits on what no list shows
  (GitHub's rules, a conflict, the person's permission), after an hour, and its page says so
  ("At Autopilot's last look: … It looks again within the hour.") once it finds that gone. What each look came to is kept with its reason; one
  GitHub refused is not tried again until something changes, and a ticket of several pull
  requests whose second is refused is left as a press would leave it.
- **What people see.** By Merge, while the switch is on: "Merge automatically is on: Autopilot
  merges it within a minute, in <login>'s name, unless you merge it first.", or "Merge
  automatically waits: <reason>". Merge and Merge anyway stay on offer. A ticket about to be merged
  by itself sends no ready-to-merge alert; one that is held is alerted as before. Once merged: each
  merged row says "Merged by Autopilot, in <login>'s name", the thread "Autopilot merged it in
  <login>'s name, once Codex had approved the code and its checks had passed. Nobody pressed
  Merge.", Development's part "Merged by Autopilot", Home's activity "Merged the pull request for
  ENG-310 by itself, in <login>'s name", Releases "merged by Autopilot, in <login>'s name", and
  Insights counts these merges apart and never as the person's. The Send sheet and the run page
  say Autopilot merges what is ready while the switch is on. A press at the very moment of
  Autopilot's merge is told "Autopilot is merging this ticket by itself. Look again in a moment."
  and merges nothing; the page then shows the merge as Autopilot's.
- Nothing changes with the switch off, and it changes no rule for people: a press, Merge anyway,
  the merge after a fix of conflicts, a single merge from the Pull requests tab and Update branch
  are as they were.

Code: `apps/api/src/web/development/auto-merge.ts`.

## What it keeps

Linear gives Autopilot the ticket and the trigger. What Autopilot decided and did on a ticket is
held in its own storage (the bucket, or the volume): each note it writes, and each post a person
makes from the web app, kept first under `config/notes/tickets/<ticket id>.json`, then written to
the ticket in Linear under the same id, in the same words and order. The notes on the ticket are a
timeline, written after, and never read back: a note deleted or edited in Linear, or one written
there by another install of Autopilot with the same key, changes nothing. A note Linear does not
take at once waits, and its ticket is listed in `config/notes/unposted.json`; the tick posts it
then, each note once. A note Linear says no to is tried again for an hour, as a no may pass, and
is then marked refused in the record, where it still counts. A plan Linear refuses for its length
is given a short note in its place, and the plan goes ahead from the record. Each note ends with a
line that names the run, such as "Run 3f9a1c0b7d2e started.".

The Claude models a person may pick are the ones that come with Autopilot and the ones an admin
added in Settings, Models, kept in `config/models.json` (`web/settings/models.ts`): `{ v: 1,
added: [{ id, name, by, at }], removed: [{ id, name }], default, check }`. A model is added only
by a check that passed: a worker task of its own kind (`model-check`, counted against Runs at
once like every task) asks Claude for one word on it, at low effort, through the sign-in the runs
use; the control function adds it in the same write that keeps the check as passed. A check that
has not reported in twelve minutes reads as failed; one whose times cannot be read is read as no
check, and the models beside it are kept. Every copy of the function reads the list as a call
comes in, again after fifteen seconds and at once when the change stamp moved; a start job, a
next-part job, the tick and Linear's webhook, which never see the stamp, read it afresh each time,
so a model removed or added a moment ago on another copy is gone or there for them. A read that
fails or is late leaves the list in force and holds no start back. Every page gets it with the
frame, and the page puts it in force in its own copy of core's rules as the frame arrives, so
Settings, Skills saves an added author; the Send sheet, a conflict fix, a try again and every
start go by it. Removed ones stay known by name, so what ran on them still reads by it. The worker
never has the list: it takes any model the control function hands it, of a model's shape and not
Codex's, as a Claude model (core's `trustHandedClaudeModels`, switched on where it starts), so a
run on an added model gets its plan review and code review, and settings naming it are read whole.

Since nothing is read back from Linear, deleting notes there does not put a ticket back as if it
had not started. **Start over**, on the ticket's page, does that (`POST /api/features/:key/start-over`,
offered and refused as docs/design/README.md says, to whoever may press Try again). It writes one
note, through the record like every note, "**Autopilot** will start this ticket over, as <login>
asked in Autopilot: the next run starts afresh on a new branch.", with no run line, then moves the
label off and back on as Try again does. From that note on, every choice about the next run reads
only the notes after it (`sinceStartOver` in `apps/api/src/messages.ts`): the repository check and
the plan are made anew, the branch is the next free name (`-2`, `-3`), no session is picked up, no
saved work, earlier answer, note or ending is handed to the worker, and no pull request is added
to. Whether a request was handled already, the launch's token, and the tasks still in the way read
every note. A question an earlier run left for later is withdrawn and no longer answerable. The
pages read where the ticket stands from the note on, so it shows as newly sent until its run
starts, with its earlier runs still listed; Insights and Usage count those runs as before. It
closes no pull request and deletes no branch, and it is not offered while one of the ticket's pull
requests is open.

A run that began before the start over (its own note, its plan's, or the session it picked up is
before the note) is over for the ticket, whatever comes of it after. Start over stops no task: it
is offered only once the ticket's runs have ended, or ECS has none of their workers starting or
running, but a worker ECS is still stopping, or a result already on its way, can still call in.
Every call of such a run is refused; a result it hands in is kept with the run (its record, what it
used) and written nowhere on the ticket, and Recent notes says so. A note about it written after
the start over (its task found stopped, say) is not read as the next run's, and it is not started
again by itself; nor is a restart its ending promised before the start over (the start over took
its place, and the tick neither hands it over again nor says it will not come). The result's last
look at the ticket and its writes hold the lease on the ticket's posts, the one a start over is
written under, so the two never cross; a result that finds a post on its way for longer than a few
seconds is answered "send it again", and the worker does.

A launch on its way as the ticket is started over (one that read the ticket before the start over
and has not yet written its start note, which the page cannot show as going) is a run of the ticket
before it too, wherever its notes would fall. Its run's token carries how many times the ticket had
been started over when the launch read it, kept with the run before its task is asked for
(`config/launches/<run id>.json`: a later pass of the same launch goes by the first pass's); a
ticket started over more times than that refuses the run every call, as above. Once its task is
started, the launch looks at the ticket again before it keeps or writes anything of the run's
start, with the lease on the ticket's posts held from that look to its start note, so the start
note lands before the start over or not at all. Started over since it read the ticket, the launch
stops the task and writes no start note, asks for no watch and keeps nothing of the start; a later
pass of it does nothing. A stop that fails is asked again, a quarter of a second later, three
times in all; one that still fails is said in Recent notes. Nothing else would stop that task, and
its worker hears it is refused only when it next calls, which it may not do while Claude Code
works: so the ticket's next launch, finding a task of a run from before the start over still
listed and not ended on the ticket, asks it to stop again, once, and starts its own run whatever
the answer. The run that the start over starts is not held up by the old task, still
stopping or stopped: it is asked of ECS under a token of its own. A post that holds the lease
longer than a post waits for it (about six seconds) leaves the launch to look and write without
it, as before.

A ticket's record is made once, the first time it is read, from the ticket's notes in Linear: those
the key's account wrote that are Autopilot's, from before the record began (two minutes after
`config/notes/since.json`, written by the first note kept), or that the record already names. When
the record cannot be read, the page says the storage could not be reached; it never falls back
to Linear's notes. Without a bucket or a volume there is no record, and Linear's notes are read as
before.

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
Until then it is never read as none: the Usage page (Everyone's whole, as its totals would leave
that plan out), Runners' last 30 days and Settings, Team's numbers say they could not be read,
and Insights takes each run's cost from its own record, as without the roll-up.
A run is in its open list from its start until it hands in its result; a run that never does
(stopped hard, its worker lost) adds nothing to the sums, since what it used was never handed in,
and is closed as lost when its task is found stopped (or after 14 days; a run that hands in later
than that is ended, never lost by its own hand-in). A run closed as lost that hands in after all
is ended, its loss is taken back on the day it was counted, and the stretches of the weekly window
it kept unclear settle (unless another lost run's time keeps them); the 50 newest lost runs are
kept for this, so one older than those stays counted as lost. A wait is counted only within the
days kept and up to the run's end.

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
how old the reading is. Only on a subscription: paid by the token there is no plan window. A
document there that cannot be read is never taken for none: the card says the plan's status
could not be read, each person's use is left off the page, and the ledger's rebuild waits; the
next readings kept copy it beside itself (`limit-unreadable-<time>.json`) before starting it
again, and write nothing when that copy cannot be made.

Each run also has a small record of its own, `config/insights/runs/<runId>.json`
(`packages/core/src/run-record.ts`), written by the control function as the task starts and as the
run hands in its result. At the start: the ticket, the repositories, the model and effort, who
pressed Send and when (a Send within the hour before, as the pick's last Send says; beyond the hour,
the Send that put the label on, given to the first run that starts after it however long it waited,
held behind another ticket, for its person's Claude token, for a slot or while Autopilot was paused,
and to no later run: that run writes its id into the pick's mark, `sent.run`, null until then; a
mark kept before runs took it has none, and is given to no run beyond the hour), whose run it is (the
ticket's Linear assignee as it starts, with the person linked to that account, if any; null for a
ticket nobody has, and for every run from before), who created the ticket in Linear, and how its Claude Code
signed in (`subscription` or `tokens`, so old figures keep their meaning). At the end: when it
ended, what it used by company, model and step, each wait on the plan's limit as a step with its
start, its end and the window that refused the run, and its readings. A run that never hands in
keeps a record with a start and no end; a start found after the end is filled into the record. A
launch waits at most 10 seconds on what is kept of its start (the record, its place in the daily
sums, the most runs at once) before it tells the ticket the run started: past that it tells the
ticket, and the keeping goes on by itself, as a start whose write failed would. A record stays under 40 KB. The Usage page reads the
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
  (who answered, and whether the plan was approved; an ask Autopilot answered by itself is
  Claude's time, and its record's answer is marked `auto`), and marks for the pull request opened, tests
  caught before it and fixed or left, checks failed, fixed and left. Waits on the plan's limit cut
  into whatever they fall in, and are kept once, in `waits`. A wait whose end was lost ends at the
  first event after it that shows work went on: a question or plan asked, Codex's review, a moment
  of the checks, the tests or the pull request; never at the wait's own note again, a person's
  answer or message, or an event the fold does not know. At most 200 steps. Events carry a
  `step` tag where the fold needs one; runs from before the tags are told by their titles, from
  one frozen table.
- Each answer to its questions or plan, with who and when, kept by the control function as it
  takes it, also when it comes after the run ended (a question left for later): a person's turn
  runs from the ask to the answer, across runs.

Who pressed Merge is kept per pull request (`config/insights/pulls/<owner>/<name>/<n>.json`), with
the commit the merge made: the signed-in person at the press, or the person who pressed before a
fix of its conflicts. GitHub shows that person as the merger now; for a merge from before, made
in the App's name, GitHub shows the App's bot, and this record is what says who. Written once.
A merge Autopilot made by itself (Merging by itself) is kept the same way, marked `how: "auto"`,
with the person whose name it went out in: Insights counts it apart, as nobody's merge.

Insights' daily lines (`config/insights/days.json`, 190 days) keep, per UTC day, Home's four
numbers as the day's first whole Home build counted them, with how many open pull requests are
drafts and when the oldest was opened (from the same GitHub pages); late in a day nobody opened
Home (from 20:00 UTC) the tick builds Home for it, and builds it again, no sooner than 30 minutes
on and never over a build still going, until the day has a line with all four numbers. And the most worker tasks going at once,
as each start counts them with the count Runs at once goes by.

Insights' fact table (`config/insights/tickets.json`, 1,500 rows, 190 days) has one row per
ticket: a summary of each run made from its record alone (who had the ball when, reviews, tests
and checks marks, questions, plan approvals, Claude Code's cost by way of paying on the day it
ended, hours on the limit), its merges, and its Linear assignee as last known (whose it is, by the
one rule), and who created it in Linear. Each run's summary keeps who started it: who pressed
Send, else the record's owner. Each change of a run's record and each merge is put in
it as it happens. When that write fails after its tries, the record's next write makes it good;
for its last write (a run's end, say), the tick mends the rows from the records
(`apps/api/src/insights-mend.ts`): at most once in 15 minutes by a copy, while the team is known
and not with under 20 seconds of the function left, it reads the rows, takes up to six of the runs
that show no end there and started over 30 minutes ago (those it looked at longest ago first), and
reads each one's record. A record is written after its run's end too: a person's answer to a
question or plan the run left for later, and the result of a run found lost that was on its way as
it was found so. So the runs that ended within 30 days (as long as the bucket keeps a question
left for later, and as long as a ticket stays in Insights' flow) with a person's turn still open
on the row, or found lost with no end, are looked at as well, in the places the runs with no end
leave and in one at least. A record with writes the row has not taken (a higher count of writes; for
both from before the count, a different summary) goes in the row as it would have: one write of
the rows for them all, none for a run still going or a late write that has not come. A run
missing from its row altogether is not mended. Every filter the page offers is added up from these rows when it asks. People's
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
the period. A person's page (`mine`) is made from their own tickets alone, those three included,
and never while `config/people.json`'s links cannot be read: whose a ticket is would then go by
who sent it, so the page fails as when its documents cannot be read; Everyone goes on without
them. Under `mine` every cost is null. The totals over the bars, and the limit card's hours
and busiest hour, are added up from the bars shown. Home's answer gains its four numbers a week
ago (read from the daily lines once a day) and how many open pull requests are drafts.

A ticket is merged when every pull request its runs opened is. One over without a merge is
dropped: its bar ends there, and it waits on nobody. Taken off Autopilot, it is dropped at the
press (a later press replaces the stamp). A Home build puts the board it read into the rows, at
most once in five minutes, never as of now: a ticket on the board completed or cancelled is
dropped at Linear's time; one off the board at its runs' last sign, judged only when the board
is whole or that sign is over an hour newer than the board's oldest ticket; one open on the board
again is not dropped. The same board gives the same rows. Home's board holds the 40 newest
tickets, so once an hour by a copy, while the team is known, the tick also reads every labelled
ticket, lightly (which it is, its state, when it was completed or cancelled; 250 a page, by the
board's own filter, following the pages to the end, 8 at most), and judges the rows by that whole
list the same way: a ticket taken off Autopilot in Linear is dropped at its runs' last sign,
however many tickets are newer. A list not read to its end (a page that fails, more than 8 pages,
too little of the function's time left) judges nothing that hour. The flow, what is stuck and what waits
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
  what was kept for them. It starts with 30 seconds or more of the function's time left. A key
  saved or chosen makes the next read due at once, so a newer read can start while one is out:
  a read's ending, good or failed, is kept only while the document still carries its own claim,
  and a read that a newer one took the place of changes nothing.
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
- **Another repository is only read.** A run may be handed a read-only copy of another
  repository in Settings, made by the runner with a token that reads that repository alone,
  kept with the run's record before it is given, and never shown to Claude Code. The copy has
  no `.git`, no remote and no file that may hold a secret, and Claude Code cannot change it
  (see [What a run can look up and read](#what-a-run-can-look-up-and-read)).
- **Claude Code holds no key to anything but itself.** In the worker it runs as an
  unprivileged user, in a copy of the repository that has no remote. The GitHub token stays
  with the runner, which is a different user. The worker has no AWS role at all. Even the
  Claude token stays with the runner: Claude Code reaches the API through a relay in the
  runner's process, with a token made up for the task. It passes on only `POST`s to the Claude
  API's Messages paths (`/v1/messages` and plain paths under it, never the batches), and sends
  the real token on as its kind needs, a Claude plan's token as a token and an Anthropic API key
  as a key (see [the relay](claude-code-headless.md#the-relay-the-token-stays-with-the-runner)).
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
