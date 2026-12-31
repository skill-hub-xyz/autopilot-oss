# Which repository a ticket goes to

As of 2026-12-16. Built and covered by tests. No real ticket has gone through the repository
check yet: see [Not proven yet](#not-proven-yet).

The rule since 2026-12-16: every ticket gets the same run, a session in one repository. A
prefix in the title is an optional shortcut that names the repository at once. Without one, a
quick repository check finds which repositories the ticket needs first. A fresh install needs
no prefixes to work well.

## The rule

| Title | What happens |
|---|---|
| Starts with a repository's prefix, such as `[BE]` | One coding run in that repository, at once. The prefix decides, whatever the ticket says. No check, no extra note, no delay |
| Anything else | A repository check looks over every repository in Settings, Repositories and picks which the ticket needs. Then one coding run for each, in order, each the same session a prefixed ticket gets |

Other tags, such as `[Feature]` or `[Backend]`, pin nothing. They are left out of the
branch name.

**Infrastructure is not part of it.** Your infrastructure code is never read and never
written, and the GitHub App is not installed on its repository. When a ticket needs
infrastructure, the check says so in words, and Autopilot does the code.

## How a checked ticket goes

1. The label starts a **repository check**: a worker like any other, with no time limit, on
   Sonnet 5.6 at medium effort whatever the ticket's own pick (the pick rules the coding
   runs). It gets a copy of the newest commit of each repository and a GitHub token that can
   only read them. Claude Code decides from each repository's guides (README, AGENTS.md,
   CLAUDE.md), its layout and a few searches, not by reading the feature end to end. It hands
   back one of three things: the repositories in order with a line or two each, "nothing here
   has to change", or that it cannot tell the repository.
2. It **never asks about the task.** What the ticket leaves open (a decision nobody made, a
   number nobody gave) goes with that repository's part as "ask the person about", and that
   part's session asks it, with choices, as any session does.
3. The control function writes **what it picked on the ticket**: which repositories, a line
   each, in which order, what each session will ask about, and what the ticket needs that
   Autopilot does not do.
4. **Part 1 starts at once.** It is a coding run like one with a prefix: one repository, one
   branch, one pull request, and a token that writes to that repository only. It is given its
   line, the points to ask about, and the other parts' lines to know what they will do. Like any
   coding run, it may also look up another ticket, and be handed a read-only copy of another
   repository in Settings, to find out how something there behaves before it asks
   ([how-it-works.md](how-it-works.md#what-a-run-can-look-up-and-read)).
5. When part 1 has its pull request, **part 2 starts**. It is also given what part 1's pull
   request changes, so it builds on the route or the field as it was really named.
6. After the last part the ticket holds every pull request. **Merge them in that order.**

A part that does not get its pull request stops there. The later parts do not start, and
the ticket says which part stopped and why. A part that had nothing to change counts as
done.

**When the check cannot tell the repository**, it asks one question, "Which repository does
this ticket need?", with the repositories it may be as choices (2 to 4, each with a line on
why; more than one may be picked). The question is kept the way a session keeps a question
left for later, so the ticket's page shows it in the same card, and Home under Needs you.
The answer starts the check again with the answer in hand, and the pick decides: the check
names only the picked repositories. An answer in the person's own words, with nothing ticked,
decides too: the check goes by the words and its own reading of the code, and is not offered to
ask again; should it still say it cannot tell, the ticket says the repository could not be
picked, with Try again. Nobody is told to edit the description or move the label.
A worker from before the check that asked about the task as text is still read, and answered
on the ticket's page as any run's questions are.

## The plan (what the check picked)

- One to three parts. A repository appears once at most: a ticket has one branch name, so
  it has one pull request in each repository.
- The order of the parts is the order to merge in. A part that others build on comes first,
  normally the backend.
- Each part is a sentence or two written for an agent that sees only that part's repository.
  Where two parts meet, both name it: the route, the field.
- A part may carry up to four points to ask the person about. Its session asks them.

## Adding the label again

| Where the ticket stands | What the label does |
|---|---|
| No plan, or a plan of which nothing was done | Checks again. The ticket may have been rewritten since |
| Some parts have their pull request and one does not | Carries on from that part, with the same plan |
| A pull request of the plan was closed without merging | Checks again. That is how to throw a plan away |
| Every part has its pull request, and one is still open | Nothing. The ticket says they are waiting to be merged |
| Every pull request is merged | Checks again |

A part's branch that is still there stops that part, as it stops any run. Delete the branch
first.

Taking the label off stops a plan between two parts. It does not stop a run that is under
way.

If Linear cannot be reached for a moment, nothing is lost for good. A part's "started" note
that did not reach the ticket is written late, just before the part's result. No ticket is
started while its notes cannot be read: the ticket says so, and the label starts it again.

## What keeps it safe

- **A repository check can write nowhere.** Its GitHub token reads the repositories in Settings
  and nothing else, and the control function gives it no other. Whatever it writes in its
  copies stays in the container.
- **A coding run still writes to one repository.** The other parts reach it as text: the
  plan's words, and a diff the control function fetched with a token that can only read. A
  read-only copy of another repository it asks for is made by the runner, with a token that
  reads that repository alone and that Claude Code never sees; the copy has no remote and
  cannot be changed.
- **The plan is Autopilot's own.** It is kept in Autopilot's comment, once in words for
  people and once as a signed copy that Autopilot reads back. Changing the words changes
  nothing. A copy that was changed, or that came from another ticket, is refused. Comments
  by anybody but the owner of Autopilot's Linear key are not read at all.
- **What the agent wrote steers nothing.** A part's run has an id that can be worked out
  ahead, so a ticket could talk the check into writing "Run … ended." into the
  plan. Autopilot reads a run's state only from the last line of its own comment, never from
  the text inside it.
- **One task for a ticket at a time.** ECS is told the ticket and the run that ended last
  on it with every launch, and starts one task for that. A label added in the moment a plan
  moves on cannot start the same part twice, or a second plan next to it.
- **A ticket is on its newest plan and on no other.** A run or a job of a plan that has been
  replaced is given nothing, and what it reports is not counted for the new plan.
- **The plan is data to the coding agent**, quoted like the ticket, and so are the points to
  ask about. They cannot change the agent's rules.
- **The check's question is Autopilot's own.** The control function builds it from the
  repositories in Settings: a candidate that is not one of them is dropped. Its answer is
  mapped back to those repositories, and the next check may name no other.
- **Credentials are taken out of a plan** before it is kept, by the worker and again by the
  control function.

## Where it shows

**On the ticket**, one comment each: "is finding which repository this ticket needs", what it
picked (or its question), each part's start, each part's result, and whatever stopped it.

**On Home:**

| Home shows | When |
|---|---|
| Agent working | From the start of the check to the last part's result |
| Needs you, "Repository check" | The check asks which repository: the card opens the ticket's page |
| Needs you | Every part is done. The card links the first pull request that is still open, in the plan's order |
| Merged | Every pull request is merged |
| Cancelled | Every pull request was closed without merging |
| Blocked or Failed | A part or the plan stopped, or some pull requests were merged and the rest closed. The card says which and why |

The tickets table lists every repository of a ticket with its pull request, in the order to
merge. A tick stands for a pull request that is merged, a cross for one that was closed
without merging. The card under "Needs you" lists them too, with the words, and its button
opens the one to look at next.

**In the self-check**, the line "planning access" (the check's read-only access): one read-only token for the three
repositories can be issued. It is asked for at every deploy.

## Limits

- **Time.** Neither the check nor a part has a time limit (since 2026-12-10). A run whose
  Claude Code prints nothing for 30 minutes is stopped as stuck, with its work kept.
- **Runs at once.** The check and each part count as runs, toward the limit set in
  Settings, under Runs. By default there is no limit, and nothing holds them back.
- **A part does not wait for a free place.** If a limit is set and every place is taken when
  a part is due, it says so on the ticket. Add the label again later and the plan carries on.
- **The merge order is stated, not enforced.** Nothing stops a person from merging part 2
  first.
- **Size.** A task has 2,400 characters and the summary 1,500. A later part sees at most
  60,000 characters of an earlier part's change.
- **The check sees default branches only.** Work that sits in another ticket's open pull
  request is not there for it.
- **Linear does not say how long a comment may be.** The longest plan comment is about
  27,000 characters. If Linear refuses one, the ticket says so and nothing starts.
- **250 notes.** Autopilot reads the newest 250 of its own comments on a ticket. A plan that
  lies further back is no longer seen: the label checks the ticket again, and Home shows the
  ticket without its plan. "One task at a time" also rests on those notes, so it holds as
  long as the last run's ending is among them.
- **A check can be wrong.** The coding agent is told to do what the ticket needs where the
  check is wrong about its repository, and to say so in the pull request. A wrong split
  across repositories shows on the ticket, before most of the work is done. To force a
  repository, give the title its prefix.

## Not proven yet

Tests cover the control function's side against stand-ins for Linear, GitHub and ECS, and
the worker's side against real git repositories on disk with a script in Claude Code's
place: the check's picks, its question kept as a question left for later, the answer that
starts the check again and decides, and the points passed on to each part's session.

The real Claude Code planned four made-up tickets over three throwaway repositories before
the check replaced planning (see
[claude-code-headless.md](claude-code-headless.md#a-planning-run-tried-for-real)). The check's
own prompt and schema have not met the real Claude Code yet.

The first real ticket without a prefix has to show the rest:

- Sonnet 5.6 at medium effort picks the repository quickly from the guides and the layout,
  and passes open points on rather than stopping for them.
- A ticket that could be one of two repositories gets the question with choices on its page,
  and the answer starts a check that names the picked repository.
- Linear takes the comment of what was picked and hands it back unchanged.
- GitHub gives the diff of a pull request to the App's read-only token.
- The second part starts while the first part's task is still shutting down.

Not shown by one ticket either: that ECS refuses a second launch for a ticket before its
run has ended, and names the task it holds when it refuses. That is what AWS documents for
`RunTask`'s client token, and the tests hold the function to it against a stand-in that
behaves as documented.
