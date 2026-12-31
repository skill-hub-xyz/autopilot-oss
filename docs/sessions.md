# Sessions: Claude Code you can talk to

A coding run is a live session. Claude Code works on the ticket in its worker. When it
needs the person, it asks on the page, and the session waits there. The person's answer
goes back into the same session, and Claude carries on from where it was. Everything
Claude does is streamed as run events, so the page looks the same whether or not anyone
was watching.

The shapes are in `packages/core/src/ask.ts`, and the new event kinds (`ask`, `answer`,
`message`) are in `packages/core/src/events.ts`.

## What was checked before building (Claude Code 2.1.337, 2026-12-09)

- With `--permission-prompts none` Claude Code has no AskUserQuestion. A tool of
  Autopilot's own, served by the worker's MCP gate, is how it asks.
- An MCP tool call may wait for minutes, if `MCP_TOOL_TIMEOUT` is raised, or if the server
  answers as an event stream and sends `notifications/progress` while it waits. Without
  either, the call ends after 60 s with "The operation timed out". The worker does both.
- With `--input-format stream-json`, a user message written to stdin while a tool runs
  reaches Claude when that tool returns, within the same turn. `--json-schema` still
  gives the final report.
- With `--setting-sources user`, skills in `$HOME/.claude/skills` load. The repository's
  own settings, hooks and MCP servers stay off.

## The round trip

1. The worker copies the repository's `.claude/skills` into the agent's
   `~/.claude/skills`, and beside them Autopilot's own skills from the image's library
   (`/opt/autopilot/skills`: placeholders filled, those switched off for the repository left
   out, never into the repository's tree; a repository's skill named `ap-…` is left out with a
   line in the log), and allows the Skill tool. Which skill the run uses is decided by
   `chooseSkill` (docs/design/README.md, "Which skill a run uses") and said on a phase 0
   `run` event with `skillLine`, which the page shows under the title. Without a pick, Claude
   picks the repository's skill that fits, such as team-task, or else the default library skill. The stream's Skill call becomes a `run` event with `skill` set, which the
   page shows in its header.
   - A person may pick the skill on the Send sheet instead. The pick is kept with the
     model and effort (`config/claude/<key>.json`, `skill`) and reaches the worker as
     `AUTOPILOT_CLAUDE_SKILL`. When the run gave Claude that skill, the prompt tells it to
     load the skill before anything else, and a `run` event says so. When it did not (gone
     from the commit, or left out), a `run` event says the skill is not available and
     Claude decides, as with no pick.
   - The skills are read from the runner's own clone, which the agent cannot write to, as
     regular files only: no links, plain names, at most 200 files and 1 MB in all, from the
     first 200 folders (by name) that hold a SKILL.md. The Send sheet and Settings → Skills
     read every SKILL.md of those same folders, so a name they find free is free in a run. A
     SKILL.md keeps only the `name` and `description` of its frontmatter: tools allowed
     without asking, hooks and a model are not the repository's to set. The agent copies
     them into its home itself.
   - Claude may read the skills' own files (a skill's `references/`, `templates/`,
     `agents/`) with Read, Grep and Glob without asking: the folder is given with
     `--add-dir`, which Claude Code reads like the folder it starts in, and an
     `Edit(//<home>/.claude/skills/**)` deny rule keeps every tool that changes a file out
     of it. Before, each such read was refused in "don't ask" mode, and a skill half worked.
     Only a real run proves Claude Code's side of it; the tests check the flags.
   - Claude's instructions start with a page of facts about its container, made by the
     worker afresh for each run in under a second (`apps/worker/src/facts.ts`): the tools
     it has, with versions, and the common ones it does not have, each checked by running
     it as the agent; the test database that is already running, how the tests reach it,
     and `autopilot-scratch-db`, which prints the address of a fresh copy (it reaches only
     the run's own server on 127.0.0.1); how the repository is tested, from Autopilot's
     registry, or that Autopilot has no entry for it; and what will not work here (no
     Docker, no simulator, no sign-in, nothing kept for the next run, the limits on a
     command). Claude writes none of it, and nothing of it is kept.
2. Claude calls `mcp__autopilot__ask` with 1 to 4 questions, or `mcp__autopilot__plan`
   with a summary, steps and done-when. Before it asks how something outside its repository
   behaves, it looks the ticket up with `mcp__autopilot__ticket` and reads the code with
   `mcp__autopilot__repository`, the session's two other tools, which answer at once and never
   wait on the person ([how-it-works.md](how-it-works.md#what-a-run-can-look-up-and-read)).
   The ticket's own pictures and files are in a read-only folder before it starts; another
   ticket's come with `mcp__autopilot__ticket` and `files: true`
   ([how-it-works.md](how-it-works.md#a-tickets-pictures-and-files)).
   - A plan goes to Codex first. Codex's concerns go back to Claude as the tool's
     result, at most twice. Then the plan goes to the person with Codex's verdict. When
     Codex does not run or gives no verdict, the plan goes without one. Codex's reading
     counts as working time.
   - Claude's input is checked with `checkQuestions` or `checkPlan`. A plan from Claude
     may not carry a review: `withReview` adds Codex's.
   - Every limit those checks refuse for (a question's 300 characters, a step's 300, and
     the rest of `ASK_LIMITS`) is said beforehand in the tool's own description and schema,
     from the same constants, so Claude writes to fit the first time. The limits are not
     raised.
   - The checks also cap the whole ask in bytes (`inputBytes`; `bytes` once the review is
     in), so its event always fits a line.
   - Before an ask is emitted or stored, the worker cleans every text in it, as it does
     an event's title and note, so a credential that turns up in a question goes no
     further.
3. The worker gives the ask an id (`a` + 12 hex), sends it to `POST /runs/ask`, and emits
   an `ask` event. The control function keeps it as the run's pending ask.
   - One ask at a time. When Claude's call is cut off and it asks the same again, the
     second call joins the open ask. When it asks something else instead, the old ask is
     withdrawn first. If the person's answer was taken before the withdrawal, that answer
     goes to Claude instead, and nothing new is asked. If the withdrawal cannot be made,
     nothing new is asked either, and Claude is told to try again.
   - The gate answers a waiting call as an event stream, with progress every 15 s, and
     `MCP_TOOL_TIMEOUT` is the whole wait plus 15 minutes. That limit holds for every MCP
     server of a coding run.
4. The session page shows the pending ask as a card with controls. Home's Needs you shows
   a `session` gate for it.
5. The person answers: `POST /api/runs/:id/answer`. The first answer wins. The answer
   and the worker's withdrawal of the ask are each one conditional write over the open
   ask, so only one of them wins (see Storage). An answer that was taken always reaches
   Claude, unless Claude Code has already finished: then the run says the answer came too
   late to be used.
6. The worker polls `GET /runs/answer?ask=<id>` every few seconds. When the answer comes,
   it emits an `answer` event (`askId`, `by`, and the answer in a few words as `note`). It
   returns the answer to Claude as the tool's result (`answerForClaude`). Before it does,
   it brings in the default branch's newest commits, and the result says what came in
   after the answer: see The newest code, below.
7. Messages: `POST /api/runs/:id/messages` stores a message. The worker polls
   `GET /runs/messages?after=<seq>`, writes each message to Claude's stdin as a user turn,
   and emits a `message` event. Once Claude Code has given its result, stdin is closed: a
   message written after that (while the run waits on CI or the code review) is kept but
   not passed on.

Phases: the run is in Clarify from "Started Claude Code", moves to Plan review when the
plan goes to Codex, and to Implement when the plan is approved or Claude first changes a
file. An ask after that stays in the phase the run is in.

## Answered by Autopilot

Two switches in Settings, Runs (the card "Automatic") let Autopilot answer an ask by itself.
Both are off by default: a person answers every question and approves every plan. A third,
Merge automatically, lets the tick merge a ticket that is ready by a strict rule, only for
approvals Codex gives after it was turned on; it is off by default too, and
`docs/how-it-works.md` (Merging by itself) says what it does. A save that changes nothing keeps
a switch's who and when.
They are kept in one document in the bucket, `config/run-auto.json`,
`{ v: 1, approvePlans: { on, by, at }, takeRecommended: { on, by, at }, autoMerge: { on, by, at } }`,
written by an admin with `POST /api/settings/run-auto` (one switch at a time, a conditional
write over the version read). A document missing, broken or of another version is all off;
a switch is on only when it says exactly `true`, and one an older document leaves out is off;
switches that cannot be read are all off, and the recent notes say why.

- **Recommended answers.** The `ask` tool takes `recommended: true` on an option: at most one
  on a question where one option is picked, any number where several may be.
  `checkQuestions` holds the rule; the tool's description and the session's prompt say when
  to mark (when the code, the ticket or good practice gives a clear answer; never for a
  decision only the person can make) and never to write "(Recommended)" into a label, which
  is never read. A mark changes neither an ask's labels nor what an answer may pick, so an
  ask answered in an earlier run is still known again (`sameOptions`). Pages show the mark
  as "Recommended" whatever the switches say.
- **When it answers.** Only as an ask is first kept, in `POST /runs/ask` (`openPending` in
  `apps/api/src/web/runs/sessions.ts`), with the switches read afresh, by `autoAnswerOf`
  (core `ask.ts`):
  - **Approve plans automatically:** a plan whose Codex review was made (it says approved,
    or still asks for changes) is approved. A plan with no review (Codex did not run, or
    gave no verdict) waits for a person; so would one a review called blocked, which no
    worker sends today (its plan reviews say approved, changes or nothing).
  - **Take Claude's recommended answers:** an ask in which every question has a
    recommendation is answered with exactly the recommended options, and no words of its
    own. One question without one leaves the whole ask for a person. The repository check's
    question has no recommendation to give, and is put to the person as before.
  - It is decided once, before anything is kept: the ask is kept either waiting for a
    person or already answered by Autopilot, in one conditional write of `pending.json`.
    No reader (Needs you, the frame, the run's page, alerts, push) ever finds an ask
    Autopilot answers waiting. Then come its record in `answers/<askId>.json`, the ticket's
    history, the run's record and Home's kept copy dropped, each safe to make twice.
  - A worker's call made again for the same ask (its reply was lost) decides nothing anew:
    one kept waiting stays a person's whatever the switches say now, and is alerted once as
    before; one answered or withdrawn sends no alert and is not answered again. When it
    finds Autopilot's answer kept, it finishes what follows it, should the first call have
    died midway. A call held up until its ask was answered and a later ask took its place is
    told the answer in `answers/<askId>.json` and writes nothing over what came after. An
    ask waiting when a switch is turned on, or left for later, stays a
    person's. A switch turned off holds from the next ask kept: an ask being kept in that
    same moment may still be answered.
- **How it is marked.** The record is `{ v, askId, answer, by: "Autopilot", at, auto: true }`.
  Every reader tells it from a person's by `auto`, never by `by`: the worker's `answer` event
  (`auto: true`, titled "Autopilot approved the plan, once Codex had reviewed it" or
  "Autopilot took Claude's recommended answers"), the run's record (`answers[].auto`, so
  Insights counts no person's approval and no person's wait), and the ticket's history
  (`entries[].auto`, so a later run is told the answer was Autopilot's). Nothing is put in
  Needs you, nobody is alerted, and nothing is posted to Linear: a live answer never is.
- **What Claude is told.** An approval says Autopilot approved the plan by itself, without a
  person, and to implement it now; when Codex's last look still asked for changes, its notes
  follow, worded as notes to build by and not a refusal. Taken recommendations say nobody was
  asked and that the options Claude recommended were picked.
- **Older parts.** A worker from before the switches (24ce2ca8) reads the record as a
  person's: `by` is a login by its rule, and it never reads `auto`, so it is told "Autopilot
  approved the plan. Implement it now." without Codex's notes. Its questions carry no marks,
  so only its plans are ever answered. A control function from before the switches drops the
  marks as it keeps the ask, which then waits for a person.

## Waiting

- A run has no time limit (since 2026-12-10). It goes on until its work is done, Claude
  needs the person, or the person stops it. What stops a stuck one: Claude Code that prints
  nothing for 30 minutes is stopped, its work and session kept (`stop: "quiet"`), and trying
  again carries on with a word about the hung command. Waiting on the person does not count
  towards those 30 minutes.
- No step of a run has a clock of its own either (since 2026-12-12). Every step where an
  agent works after the session (Claude Code fixing the tests or the checks, answering the
  code review, resolving a merge, looking again at its change, explaining the fix, and Codex
  reviewing the plan or the change) goes on until it is done, the person's Stop, or silence:
  30 minutes in which it prints nothing. Codex says what it does on standard error as it goes
  and gives its answer at the end, so both of its outputs count. While Codex reads a plan,
  Claude Code's clocks stop, as they do while it waits on the person. Only a task with a
  clock of its own (an explanation or a review asked for on its own, a conflict fix, a draft)
  bounds these: "out of time" and "still working after N minutes" come only from such a
  clock. The counts stay: at most two fixes of the tests or the checks, two rounds of
  answers to the review. A round of answers to the review that ends unanswered (Stop, silence, the
  plan's limit) pushes nothing: the session kept at the pull request's commit has the round's
  conversation, but not the files it had changed and not committed.
- All waits together are capped at 2 hours. A coding or planning run's token lives 14 days,
  far longer than a run goes on in one container. The screens tell a run that still goes from
  one whose worker went without a word by ECS, not by its age: under way while its task is
  starting or running (`apps/api/src/live.ts`).
- When the cap passes with no answer, the run pauses: it does not end the conversation.
  - The worker leaves the ask for later (`POST /runs/ask/close` with `park`): the ask
    stays open, with the time it was left (`parkedAt`). If the person's answer was taken
    first, the call says so, with the answer, and Claude gets the answer after all. If that
    answer cannot be read (an older control function does not send it, and the reads fail),
    the run never tells Claude nobody answered: it says on the page that it is reading the
    answer, and reads it again every few seconds until it has it, or the run is stopped.
  - Otherwise it tells Claude to finish with `needs_clarification` and its questions. A
    Claude Code that goes on working instead is stopped 15 minutes later
    (`LATE_GRACE_MS`), and the run pauses all the same: the worker is never held.
  - It saves Claude's work so far to the ticket's branch, as one commit, "Work in
    progress: …", pushed without force. No pull request is opened. A run that adds to an
    open pull request keeps its work as a patch instead (below), so the pull request gets
    no half-done commit.
  - The run ends as a run that stopped to ask, with its last note "**Autopilot** paused for
    your answers." and the commit its work was saved to. The worker is freed.
  - The question stays on the run's page, and on Home's Needs you, as long as nobody
    answers it: an hour or a week later is the same. Its answer starts the ticket's next
    run (as Answer on the feature page does), which picks the session back up with it:
    see below. Answering on the feature page, or in the ticket, still works too.
  - The answer is kept before the next run is asked for. When that start is refused or fails
    (Autopilot was paused in between, Linear failed), the reply says why, and the run's page
    and the ticket's page still show the question, with the kept answer and Start the run
    (`kept` on the page's ask, read by `readShownPending`). Start the run sends to the same
    route, which starts the run with the kept answer, under the same post key: never a second
    run. A start that was accepted is marked on the kept answer (`started`, best effort: a mark
    that cannot be written is noted, and the card then stays, its Start the same send again), so
    no page offers it while the next run is on its way. The card goes for good once the
    ticket's next run shows, as the pages then show that run.
- A run whose Claude finished with its questions by itself saves its work the same way; it
  has no open ask to leave.
- A person's Stop is a cancel, not a pause: that run's session is not picked up.

## Picking a session back up

A run that stops with Claude's questions keeps its session, and the ticket's next run goes
on with it: the same Claude Code conversation, on the same files, with the answers. So does
a run that stopped at the time limit runs had until 2026-12-10, or because Claude Code ended
before it finished (an error, no report, or 30 minutes of silence, as when a command hangs):
Claude's work so far is saved to the branch and its session kept, and
Try again, on the feature page or the run's page, carries on from there (2026-12-10). A
person's Stop keeps nothing: it is a cancel. The shapes are in `packages/core/src/resume.ts`.

- Every coding run is a Claude Code session with an id of its own (`--session-id`), and
  Claude Code keeps the session's file under the agent's home, in a folder named after the
  working folder. Other runs keep none (`--no-session-persistence`).
- When the run stops with Claude's questions (the wait ran out, or Claude finished with
  them), its worker keeps, before it reports:
  - Claude Code's session file, byte for byte: Claude Code takes back what it wrote;
  - the files Claude had changed: in the commit it saved to the branch (see Waiting), which
    is then the session's base. When the work could not be saved there, or the run adds to
    a pull request, as a patch against the run's base commit instead, made as for the pull
    request (set-aside files left out), at most 1 MB;
  - the run's folder's name: the session's paths name it;
  - the skills it went by (`RunInput.skills`): the run that picks the session up goes by the
    same, and its Claude Code by the same author, unless the ticket was picked for since.

  It sends what it keeps to `POST /runs/resume`, which stores the record and signs an upload
  for each file, for exactly its size. Both files are read as the agent, and neither leaves
  the container when it holds one of the worker's credentials. A run that cannot keep its
  session ends as before. The record is written before the files are uploaded, so it counts as
  kept only while both files are in the bucket at the sizes it says: what the ticket is told as
  the run ends, and what the next run is given, go by that, and a record without its files is
  as none (the next run looks on the shared disk). Only a definite answer makes it none: when
  the bucket cannot be asked as the run ends, the record is read again a moment later, and a
  record whose files cannot be looked at is taken at its word (a next run that finds a file
  missing looks on the shared disk, or starts afresh and says so).
- A run out of time, or that could not finish, keeps the same, before it reports, and its
  record says why (`stop`: `time_limit`, `ended` or `quiet`). Its result note says where the work
  was saved, and, when the bucket has the record, that the session is kept (`KEPT_LINE`):
  Autopilot's own lines, never quoted, which the next run reads.
- The ticket's next coding run picks it up when the ticket's newest run is that one: it
  stopped with Claude's questions, or out of time or unable to finish with its session
  kept, on the same repository and branch, and nobody stopped it. The new run's token
  names that run (`resumes`), and its start note says so. Its input
  gives the record, with an address to download each file for 30 minutes, when the record
  is the ticket's, the repository's and the branch's, and at most 28 days old (the bucket
  empties the folder after 30).
- A branch that holds saved work is not in the way of the next run, as an existing branch
  otherwise is: the launch reads the commit from the newest note of a run on that
  repository and branch that says so, with no pull request opened since, and the run's
  token names it (`saved`). The run clones that branch and builds on its tip, and pushes
  on top of it, fast-forward only: a commit a person added meanwhile stays.
- The answer given on the run's page comes with the record (`answered`: the ask and its
  answer), and the first message gives it to Claude. When the question was answered in
  the ticket instead, the ask left open is withdrawn as the run starts, so no page asks for
  it any more.
- Its worker first downloads both files, each checked against its size and SHA-256. Then it
  works in a folder of that name (each task has a container of its own), goes back to the
  kept base commit, fetching it when the default branch has moved on, puts the session file
  back and applies the patch, both as the agent. Then it brings in the default branch's
  newest commits, with the session's files carried onto them (The newest code, below), and
  starts Claude Code with `--resume`. The
  first message says why the session stopped (its questions waited, the old time limit,
  Claude Code ended early, or it went quiet), gives the answer taken
  on the run's page, what came in from the default branch, and the ticket as it is now:
  answers given in Autopilot are at the end
  of its description, and a run that adds to a pull request is told the changes people
  asked for on it. A resumed
  Claude Code prints only what is new, so the page does not show the earlier run's steps
  again.
- When any of that fails, the run starts afresh, as every run did before, and its page says
  why. A download that fails comes first, so that run starts where any run starts: in its
  own folder, from the default branch as it is now. So does a run that adds to a pull
  request whose branch has moved on since. A run on a branch with saved work starts afresh
  on that branch when it has moved on since the work was saved, and is told to build on
  the saved work. One move is not that: a merge of the default branch's newest commits whose
  first parent is the session's commit, as a run pushes it (steps/newest.ts). A run lost
  right after such a push, before it saved again, is picked up on the merge: Claude's files
  are carried onto it by git's three-way merge in the runner's clone (`carryOnto`), and only
  where they meet the merge on the same lines does the run start afresh. A run on a branch
  also saves its work to the shared disk right before each such push.
- Checked with Claude Code 2.1.337 on 2026-12-09: a session file moved to another working
  folder's place is picked up there, with `--input-format stream-json` and `--json-schema`;
  the folder's name is the working folder with every character but letters and digits
  turned into `-`.

## Every new run goes on from the last one (2026-12-11)

A new container for the same ticket used to start from zero: it read everything again and asked
what an earlier run had asked and had been answered. Now every coding run keeps its session as
it ends, and the ticket's next run (Try again, the ticket sent again, a request for changes)
continues it, with the machinery above. Its page says "Picked up the session of run …" and
"Continues run …, which …, from where it was on <when>".

A ticket a person started over (its page's **Start over**, docs/how-it-works.md, "What it
keeps") is the one exception: its next run picks up no session, builds on no saved work, and is
handed none of the earlier runs' answers, notes or endings, whatever they kept. It reads the
ticket's notes only from that note on, and works on the next free branch. A question an earlier
run left for later is withdrawn when the ticket is started over, and answering it is refused as
for a ticket that ran again (`ASK_SUPERSEDED`).

- **What is kept, by how the run ended** (`KeptStop`): Claude's questions and the cut-off runs as
  above; `cannot_do` (Claude Code said it could not do the ticket) and `no_changes` (nothing to
  change) keep the session with Claude's files as a patch, nothing pushed; `failed` (Claude Code
  had finished and a later step failed: the tests, the change's checks, the push) the same;
  `pull_request` keeps it at the commit the pull request ends on, after the checks' fixes, with no
  patch. The ticket's note then carries `KEPT_LINE`, whatever its first line says. When the
  bucket could not keep it but the save made as the run stopped is on the shared disk, and the
  run's work is not done (it asked, ran out of time, or failed), or it is done (a pull request,
  nothing to change) but the bucket did not take the session (an upload failed), the worker's
  result says so (`sharedKept`), its own folder is then not archived and removed as done, and the
  note carries `SHARED_KEPT_LINE` instead ("kept on the shared disk"):
  the next run goes on from that save, as from a lost worker's. So does a run that added to a
  pull request and could not push, whose work is then in no commit.
- **Picked up** when the ticket's newest run kept one (its note says so), or lost its worker, or
  was stopped by AWS (its saves on the shared disk), on the same repository and branch. A session
  that ended in a pull request is picked up only by a run that adds to that pull request (a
  request for changes): the branch was archived from the shared disk when the run ended, but the
  bucket keeps the session, and its base is the branch's tip, so the run goes on from it as from
  any session. When someone pushed to the branch since (the conflict fixer's merge), it starts
  afresh, as before.
- **Not picked up, and why** (`RunInput.afresh`, shown as "Started afresh"): a person stopped it
  ("it was stopped from Autopilot", or in AWS), it kept no session (it failed before Claude Code
  started), another repository or branch, a pull request this run does not add to, or what was
  kept is more than 28 days old, another's, or cannot be read. After a plan, or a worker that never
  started, nothing is said. A run that ended because the pull request it added to was merged or
  closed (`pull_over`) keeps no session and is never picked up; a run on the ticket's next-round
  branch (`roundBranch`) says "its pull request was merged or closed, so this run works on a new
  branch". Both still get the history, the ended run's notes included. Explanation runs are tasks
  of their own: they keep no session and write nothing to the history.
- **On which model.** A new run goes on from a session on the model the ticket's pick, the run
  before or the repository's binding says, at the effort kept with it. One that names a model
  no longer offered (Opus 5.5, Sonnet 5.5) means the one that took its place (Opus 5.6, Sonnet
  5.6): the session is picked up with `--resume` on that model (core's `claude.ts`). One added
  in Settings, Models and since removed means the default, at the effort kept. A run already
  started, on a later pass or a restart of the same run, keeps the model it started with.
- **In the prompt:** the page of facts about this run's own container comes first (a picked-up
  session gets this run's, not the old one's), then the ticket, then its history and the rules
  for using it: the history speaks of the ticket, and reads after it.

## What a run is told of the runs before it

Every coding run, continued or fresh, is handed the ticket's history (`RunInput.history`, core's
`history.ts`), newest first, at most 16,000 characters of JSON with the oldest pieces left out
first and counted (`left`). The prompt puts it between tags with its mark, as data, under "The
ticket's history", with these rules: do not ask again what was answered; build on the approved
plan and do not plan again, unless the ticket's text changed since (then say what changed and
send a plan for it); read the earlier notes before exploring. The page shows "Read the ticket's
history".

One source for each piece:

- **The person's answers, and the plan they approved:** the ticket's ledger in the bucket,
  `config/tickets/<ticket>/history.json` (not under `transcripts/`, so it outlives the 28-day
  session and the 30-day transcripts). The control function appends each answer, with what was
  asked, as it takes it (`answerPending`), on the run's page or after the run (left for later).
  Conditional writes; the newest 60 entries are kept.
- **The ticket's text as each run read it:** the same ledger, written as the run reads its input,
  only when it differs from the last kept. The approved plan's run's text is compared with the
  ticket now, the answers the web app adds to the description left out; when it differs, the run
  is given the text as it was (`changedFrom`) and the page says "The ticket changed since its plan
  was approved".
- **Notes for the next run:** Claude's report has a `notes` field. The worker sends it with the
  result (`RunResult.notes`, cleaned as the log is), and the control function appends it to the
  ledger, whatever the run ended with. It is never posted on the ticket.
- **How each earlier run ended, and why:** Autopilot's notes on the ticket, from its own record of
  them (how-it-works.md, "What it keeps"), read at input time: the first line and the run's quoted
  account (600 characters). Not copied.

Nothing secret goes in: the control function cleans each entry as `redact` does, the run's own
token too for notes, and the worker cleans the whole handover with its log's known secrets before
it reaches a prompt or the page.

**A question asked again** is not put to the person: when Claude's ask names a question answered
in the history, the gate answers
it from there ("The person answered this in an earlier run of this ticket…"; when every answer
reused was Autopilot's own, "Autopilot took your recommended answer to this…"; when some were,
"This was answered in an earlier run…", each answer saying whose it was), and the page shows
"Answered from the ticket's history". When only some of an ask's questions were answered, the
call is refused with those answers, and Claude asks only the rest. It is the same question only
when its words and the set of option labels offered both match (case, spacing, end punctuation and
order aside), and the earlier answer picked something or said something; otherwise the person is
asked as normal, and nothing is said about the history.

## Saved as it goes

Since 2026-12-10 every worker mounts one EFS, the shared disk, at `/mnt/autopilot`
(`AUTOPILOT_SHARED_DIR`; without it the worker saves nothing there). A coding run saves its
work there while Claude Code works (`apps/worker/src/steps/shared.ts`), so a worker that is
lost (AWS takes its machine, or it runs out of memory) loses at most a minute of Claude's work.

- Each ticket has a folder, `tickets/<ticket>/runs/<run id>/`, with `save.json` (what the last
  save holds: the kept session's fields, the repository and branch, the settings and the
  author the run went by, and the files' names, lengths and SHA-256), `session-<n>.jsonl` and
  `changes-<sha>.patch`. A run that goes on from a save goes by its settings and author when
  its input's are not that run's (`RunInput.settingsOf`: the bucket could not say), unless the
  ticket's own pick chose the model.
- Every 5 seconds the runner copies what Claude Code added to its session file: whole lines,
  appended to the copy. Every minute it saves the files Claude changed, as a patch against
  the run's base, made as for the pull request, staged in an index of its own so that
  Claude's index is untouched. As the run stops, before it keeps its session in the bucket,
  it saves both once more, whole, with why it stopped (`final`, `stop`).
- A save has 5 minutes (`SAVE_DEADLINE_MS`); it takes seconds. One still going then is a shared
  disk that stopped answering: the run saves nothing more to it and goes on by its last good
  save, never waiting on the disk. Reading a save as a run starts has the same deadline.
- `save.json` is written after the files it names and replaced in one rename, and it gives
  the session's length as of the save, so a copy cut off halfway leaves the save before it
  whole. Until the files Claude changed are saved, no save is written: a session is never
  picked up without its files. A session the copy no longer matches (Claude Code wrote it
  anew) is copied again into a file of its own.
- Only Claude Code's session file and the files Claude changed in its own repository are
  saved: the read-only copies of other repositories (`<work>/others`, beside the agent's
  folder) never are, and a run that picks the session up makes them again when Claude asks.
- Only the runner, as root, touches the disk: `tickets` is root's alone (0700). Claude Code
  and every command it starts run as the agent, which can read no ticket's saves, its own
  included. Nothing that holds one of the worker's credentials is saved, and a run whose
  session comes to hold one has its folder removed.
- Picking up: when the bucket keeps nothing of the run the new run picks up, or there is no
  bucket, or it cannot be read just then, its input says to look on the shared disk
  (`resumeShared`). That is so for a run whose worker was lost:
  the control function said so on the ticket ("stopped without reporting a result"), and
  the next run, the one started again by itself or any later one, picks up its last save,
  unless a person stopped its task. The first message tells Claude its files can be up to a
  minute behind the conversation. With a kept session to download, the worker takes it from
  the disk instead when the run's last save holds just what the bucket keeps, and goes on
  from the disk's last save when the download fails. A run whose session is not gone on from
  (too old, another branch) has its question left for later withdrawn, so no page asks it.
- A save is picked up at most 28 days after it was made, as a kept session is.
- Tidied as each coding run ends, before its result (after it, the run's token opens nothing):
  only a ticket's newest run is ever picked up, so the folders of its earlier runs go, and the
  run's own once its work is done (a pull request, or nothing to change) and the bucket keeps its
  session. Each is packed and
  uploaded to the bucket first (`transcripts/archive/<ticket>/<run>.tar.gz`, through
  `POST /runs/archive`, kept 30 days as every transcript is), then removed; one that cannot be
  uploaded stays. The run's own folder is removed only once its result is reported: a run
  whose result never reaches the ticket is started again, and picks its work up from there. That
  removal has a minute: a disk that does not answer by then leaves the folder for a later run's
  tidy, and the task ends all the same. Any ticket's run folder last saved more than 28 days ago is removed. The
  tidying holds a result up a minute at most, and none after a Stop.

## The plan's usage limit

Runs have no time limit, so what can stop one halfway is the Claude plan the worker's token
belongs to, when its 5-hour or weekly usage runs out (`apps/worker/src/limits.ts`).

- Claude Code says so in its stream-json output: each answer brings the plan's state in a
  `rate_limit_event` (`rate_limit_info.status` is `rejected` once requests are refused, and
  `resetsAt` is in epoch seconds), and the turn then ends with an error result ("You've hit
  your usage limit"). Read from Claude Code 2.1.341's own description of the event
  (2026-12-10). Its own words count too, for a version that sends no such event.
- A session does not end there. Its clocks stop, as while it waits on the person, so
  neither the silence check nor anything else stops it. The run page says "Waiting for the
  Claude plan's usage limit to reset" and until when. A minute after the reset the worker
  brings in the default branch's newest commits (The newest code, below) and tells Claude
  Code to carry on, in the same conversation, with what came in. Without a reset time it tries
  again after 5 minutes, doubling up to an hour. Claude's work goes on being saved to the
  shared disk meanwhile, and a person's Stop still stops it.
- In a terminal, Claude Code offers the same itself ("Wait here, then continue
  automatically"). Headless, it does not.
- The steps of a coding run after the session wait too, since 2026-12-12
  (`apps/worker/src/steps/plan-limit.ts`): fixing the failed tests, fixing the failed checks,
  answering the code review, resolving a merge with the newest code, looking at the change
  again, and explaining the fix. Their Claude Code ends at the limit, so the step waits with
  nothing running, the run page saying the session's own words, and a minute after the reset
  it asks Claude Code again. A step that runs in the run's own conversation (`--resume`: the
  review's answer, the second look, the explanation) is told to carry on there; one that
  started afresh is asked afresh, told that what it changed before the limit is still in its
  copy. While it waits, nothing of the agent's goes on running, except where a session is alive
  beside it (a merge resolved while the session waits): that is left alone. The person's Stop
  ends the wait at once. A run with a finite time limit (tests give
  one) does not start a wait that would reach it, and does not carry on after a wait that
  ended past it: the step ends as before. The wait is not
  counted as Claude Code's time; what it used on both sides of the wait is. These steps do
  not bring in the newest code before they carry on: the run's own checks follow each of them.
- The planning run waits the same way. After the reset it is asked again, told only that the
  limit has reset: it changes no files, so there is nothing of its own to look at.
- Not waiting: the tasks of their own, each with a clock of its own (drafts, reviews and
  explanations asked for on their own, conflict fixes, scans). Those end with "Claude Code
  reached the Claude plan's usage limit".

## The newest code, every time a run gets going

A run's clone is as new as the moment it was made, and the default branch moves fast. A run
waits hours for an answer or for the plan's usage limit, a session picked up later goes
back to the commit it worked from, and meanwhile the ticket it builds on is merged. Claude's
copy has no remote and no credential, on purpose, so Claude cannot fetch: only the runner
can bring new code in. Since 2026-12-11 it does, each time a run gets going
(`apps/worker/src/steps/newest.ts`).

When:

1. **A first start** clones the default branch, so it has the newest commit. Nothing more
   is fetched before Claude starts.
2. **A start on a branch that holds earlier work** (an open pull request's: Try again, or a
   request for changes; or one with work a pause saved), before Claude starts.
3. **A start that picks a session up** (an answer given later, Try again), once the session's
   files are back in place and before Claude Code is resumed.
4. **An answer in the container that asked**, a plan's OK included: after the `answer` event
   and before Claude gets the answer. Claude Code's clocks stay stopped meanwhile, as in the
   wait, and the time counts as waiting.
5. **The usage limit's reset**, before Claude is told to carry on.
6. **Once Claude is done**, before Autopilot's tests and the push. When commits came in, the
   run's own session looks at its change again with them (`--resume`, its coding tools):
   it resolves what conflicts, takes out what the default branch now has, runs its checks
   again, and reports again, and that report is the run's. A session that cannot be picked
   up is followed once by a Claude Code that starts afresh. Then the runner looks once
   more: two rounds at most, each with no clock of its own (Waiting, above). A report with questions ends the run as any
   does, its work saved on the new commit.

What happens, each time:

- **Fetch.** The runner fetches the default branch's newest commit into its own clone, with
  the run's token while that has five minutes left, then a fresh one. Three tries, 3 and 10
  seconds apart. A shallow clone that holds no commit of both gets the default branch's
  whole history once.
- **Nothing new:** the page says "Already on the newest main" and the commit, and a Claude
  that had worked before is told so in the message that gets it going.
- **A run with no commits of its own** (a new branch, not pushed yet) moves on to the newest
  commit.
- **A run on a branch that is on GitHub** gets a merge commit, "Merge main into <branch>",
  made by the runner in the name the run's commits carry, and pushed at once, on top of the
  branch as the run found it. A merge, never a rebase: nothing pushed is rewritten, and
  nothing is pushed with force. So the commit a run works from is always one GitHub has,
  and a session kept after it is picked up as any other. The merge itself is
  `apps/worker/src/base-merge.ts`'s, as the conflict fixer's is, and so is the one in
  Claude's copy: one way of merging, with the same markers.
- **Where the branch's commits and the default branch changed the same lines,** a separate
  Claude Code resolves the merge first (`mergeWithClaude`): in a copy of its own that holds
  the merge as git left it, conflict markers and all, with no remote, and no clock of its
  own. Its work is collected and checked as any change is (`steps/commit.ts`), must leave
  no marker in the files that had them, and becomes the merge commit. The page says "main
  and the branch changed the same lines", then "Merged main into the branch". A file one
  side deleted or renamed has no markers: Claude is told which, and decides whether it
  stays. A conflict in a symbolic link or a submodule needs a person, and the run goes on
  behind.
- **Claude's copy** gets the commits as a bundle, a file the runner writes and the agent's
  git reads: still no remote, no token. As the agent, git commits Claude's uncommitted files
  as they are, merges the new commit in, and puts the branch on it with the merged files
  left uncommitted on top. What Claude changed stays changed, and what it added stays
  untracked. Hooks are off for these commands.
- **Where Claude's uncommitted changes and the new commits changed the same lines,** the
  file keeps git's conflict markers, with what both started from between them. Claude is
  told which files, to resolve them first, and where its own version from before is
  (`git show <commit>:<file>`). Such a file may not reach GitHub with a marker in it: the
  run's commit is refused then ("The change still has conflict markers …"), and nothing is
  pushed. A file the repository sets aside takes the new commit's version.
- **Markers an earlier run left.** A run can stop before Claude has resolved them, and its
  work is kept or saved as it is. The run that goes on from it looks for them as it starts
  (git, as the agent, for the line a conflict ends with as the runner's merge writes it; a
  file that holds the same on the default branch is the repository's own). The page says
  "An earlier run left conflict markers", Claude is told to resolve those files first, and
  the same rule holds: none reaches GitHub with a marker.
- **Claude is told** in the message that gets it going (the first message, the answer's
  tool result, the carry-on message, or the look before the push): how many commits came
  in, the commit its copy is on now, the files they change (the first 30 by name), that
  what it read in those files before may be out of date and is to be read again, that the
  code there is to be used rather than a copy of its own, and `git diff <old> <new>` to see
  what came in.
- **The page** shows "Brought in 2 new commits from main", "now on 1a2b3c4", and the files.
- **The rest of the run follows.** Saves to the shared disk wait while commits come in, and
  the next save is against the new commit. A session kept afterwards names the new commit as
  its base. Claude Code's test database is made anew when the commits touch the suite's
  migrations.

When the newest code cannot be had (GitHub does not answer in three tries, the push of the
merge is refused, git cannot merge, the merge's conflicts are not resolved, the histories
share no commit, or the pull request the run adds to was merged or closed meanwhile, whose
branch takes no more commits), the run is put back exactly as it was and goes on. It does not go on in
silence: the page shows a red step, "Could not bring in the newest main", "still on
1a2b3c4", why, and how many commits behind the run is when that is known. Claude is told
the same, and that code the ticket builds on is not to be written again when its copy
lacks it: it says what is missing instead. A copy that could not be put back ends the run
as failed, with nothing pushed.

What it does not do:

- Only the default branch is brought in. A run's own branch that someone else pushed to
  while it worked still ends that run at its push (`steps/branch.ts`).
- A message in the reply box does not bring anything in: Claude is working then, and its
  files cannot be merged under it. The look before the push covers it.
- Nothing is fetched after Autopilot's own tests have started, or in the rounds that fix
  tests and checks. A pull request that falls behind in those minutes, or afterwards, is
  for Merge on the pull request (the conflict fixer).

## The fix, explained, before the pull request

The session that made the change explains it, as the run's last step before the pull
request (`apps/worker/src/steps/explain.ts`). The ticket's page shows the explanation in
its card The fix, explained, without anyone asking for it.

1. The change is committed in the runner's clone (tests' fixes included).
2. The run's session is picked up for one more turn: `--resume <session id>`, with
   `--tools Read,Grep,Glob --restricted` and the explanation's `--json-schema`. No command,
   nothing written, no MCP server. It is told its work is committed, what was done to its
   copy since it finished (a fix for the tests), and is shown the pull request's diff as the
   runner committed it. It answers in the shape of the explain task, in plain words for a
   person who runs the product: one line, before, what it does now, how it flows, what to
   check before merging, and each file (`apps/worker/src/explained.ts`). It has no clock of
   its own: it ends when it is done, at the person's Stop, or after 30 minutes of silence.
   An answer past its caps (words, sentences, lines, code names) is sent once to a Claude
   Code that starts afresh, with what to shorten; one still long after that is kept.
3. The branch is pushed (with the App's token), and the pull request opened or added to. A
   new one is opened by the control function (`POST /runs/pull`), in the name of the run's
   person where it can, else in the App's (docs/how-it-works.md, "Merges, Update branch and
   pull requests in a person's name"); a control function from before that leaves the run to
   open it itself, as before.
4. The pull request has its number now: the run hands the explanation to the control
   function with it and the commit it pushed (`POST /runs/explanation`), which keeps it
   where the card reads it, `config/explanations/<owner>/<name>/<number>.json`.
5. After a fix for failed checks, which another Claude Code makes, the fix is pushed first,
   so that the checks run, and then the session writes the explanation again for the new
   commit.

That order is the one that keeps both rules: the explanation is written before the pull
request, and it is kept under the pull request's number, which exists only afterwards. In
between it is held in the worker, for the seconds the push takes.

- **Nothing here costs the pull request.** A session that cannot be picked up, or ends
  early, is followed once by a Claude Code that starts afresh and reads the change from the
  ticket and the diff. With no explanation after that (out of time, no usable answer, the
  plan's usage limit), the run pushes and opens the pull request all the same, and tells
  the control function why: the card shows that, with its button. A control function that
  does not take it changes nothing either.
- **Nothing is asked of GitHub's API.** The diff and the list of files come from the
  runner's own clone. A branch that held work before the run is measured from where it left
  the default branch: git finds that after fetching the default branch's newest commits, as
  the clone was fetched. When it cannot, the run's own change is explained, and the
  explanation says the earlier commits are left out.
- **The files it may name** are the ones the runner's git says the pull request changes.
  Every text is cleaned of credentials and cut to its limit in the worker, and again in the
  control function.
- **Checked** on 2026-12-11 with Claude Code 2.1.341 on a Mac: a session started as the
  worker starts one (`--session-id`, stream-json input, Bash, Edit and Write) was picked up
  with `--resume`, the three read tools, `--restricted`, another `--json-schema` and its
  prompt on standard input. It kept its id, knew its earlier work, read a file, answered in
  the new shape, and wrote nothing. Not tried with 2.1.336, the image's pin at the time (it is 2.1.355 now); the
  Claude Code that starts afresh covers a session that will not be picked up.

## The tests and checks after Claude

- **Old failures, once per commit.** When the full suite fails, the failing files or
  packages run again on the base commit to tell old failures from new. The runner keeps
  what that showed (each unit, the tests it ran there, those that failed) through
  `POST /runs/base-failures`, at `transcripts/base-failures/<owner>/<name>/<commit>.json`.
  The next run on the same commit of the default branch takes a unit from it when the
  record answers for every failure of that unit, and runs only the rest on the base. A
  failure on the base is kept only once it failed there twice: before a failing unit is
  written, it runs on the base once more, and one that passed then (a test that failed by
  chance) is not kept, so a later run asks the base itself. The run that sees it goes by
  the first word, as before; with no time left for the second run, nothing failing is kept. A
  run on a branch that holds earlier work never reads or writes one.
- **Why a record can be trusted.** Only the runner writes it, with the run token, which the
  agent never holds; the repository is the token's, never the body's; the commit is exact.
  The base runs in a clean copy of the commit, with a home folder and a temporary folder
  of its own, so nothing Claude left in the agent's (Go's caches and settings, npm's,
  Jest's cache) can sway what the base says. A record only ever moves a failure to
  "already failing" when the base showed that very test failing; a test it did not see is
  run on the base as before. Whether a test is flaky is a fact about the change, so it is
  decided by every run, and not kept.
- **No checks to wait for.** A repository with no workflow for pull requests, whose five
  newest other pull requests had no check or status from anywhere, is given a short
  settling time (15 s) and then the run goes on: "this repository runs no checks on pull
  requests". With fewer pull requests to go by, or a check on any of them, it is looked at
  for 90 s as before. A repository with a workflow is waited for as always.

## Long answers (2026-12-12)

A person may paste a specification as an answer. Until 2026-12-12 the answer box cut a paste at
1,000 characters without a word (a browser's `maxLength` does that), and the run asked for the
answer again in pieces. Now nothing a person sends is cut on its way, and no box drops a paste.

- **The limits** (`ASK_LIMITS`): an answer in the person's own words, 50,000 characters for each
  question (`own`); the changes asked of a plan, 50,000 (`feedback`); a message, 50,000
  (`message`); a whole answer at most 700,000 bytes as UTF-8 JSON (`answerBytes`), so
  `pending.json`, which holds the answer and the ask, stays under the 1 MB the bucket's reader
  takes. What Claude may ask is unchanged. Control characters other than a tab and line breaks
  are dropped from what a person writes, and half a character pair is made whole: neither has a
  use there, and JSON writes each as six bytes.
- **What the waiting worker reads**: a worker checks an answer by its own build's limits. It says
  them on each ask it opens (`reads`, core's `OWN_READS`), and an answer is held to the smaller of
  those and the control function's while that worker waits on it (`readsFor`); the run's page
  counts against the same. An ask that says nothing is read as the limits of 2026-12-12
  (`UNSAID_READS`, written as numbers). Past them the refusal says the most this run can read,
  and that the answer can be shorter, or sent once the run has paused with its question: an ask
  left for later is answered into a new run, on the current build, and its limits hold.
  Messages carry no such word: a worker reads a message with `checkMessage`, and one longer than
  its build takes is passed over without a word. A later rise of the message limit
  would reach a worker started before it that way; raise it only when no older worker runs.
- **The boxes** (the web app's `CountedText`): a box keeps everything pasted or typed. From 80%
  of its limit it counts ("9,200 of 10,000"); past it, it says how many characters to take out,
  and Send is refused with the text still there. "From a file", or a text file dropped on the
  box, puts the file's text in the box, read in the browser; a file that is not text, or larger
  than the limit, is refused with a line that says why. Every box that had `maxLength` has it,
  but the search box, a GitHub App's id and an MCP server's name, where a cut loses nothing.
- **To the worker**: a worker that waits reads the answer from `GET /runs/answer` (the record
  whole); one started again by an answer to a question left for later is given it in its input
  (`resume.answered`, from `GET /runs/input`): nothing of it rides in the task's overrides.
  Messages come whole from `GET /runs/messages`.
- **To Claude** (`apps/worker/src/long-text.ts`): a text of up to 6,000 characters goes in place,
  as before. A longer one is written whole to a file in the run's answers folder,
  `<run folder>/answers/`, the runner's, beside the agent's copy of the repository and never in
  it, which Claude reads without asking and cannot change (`--add-dir` and an Edit deny rule).
  Claude is told where the file is, how long it is, its first lines, and to read all of it
  without asking for it again or in pieces (and to read a line longer than 2,000 characters with
  `cat`, as Read cuts such lines). The same for a message, the changes asked of a plan, an
  answer given before a session was picked up, and an answer from the ticket's history. The ask
  tool says answers may be long and come whole.
- **On the pages**: an `answer` or `message` event carries the start of the person's words (its
  note, 1,500 characters, each question's line its share), and `whole`, how many characters there
  are in all; a message event names its number (`msg`). The run's page shows the start with
  Show all, which reads the whole from `GET /api/runs/:id/said`, in a box that scrolls. An answer
  sent from the page shows its start the same way. A post in the ticket's thread longer than
  1,500 characters shows its start, with Show all.
- **To Linear**: an answer to a question left for later goes into the ticket as before, within
  4,000 characters; a longer one ends with a line that says it was shortened and that the whole
  is on the run's page. The run it starts is given the whole.
- **To a later run**: the ticket's ledger keeps at most 1,000 characters of each answer's words,
  marked `cut`; the whole is kept beside it, `config/tickets/<ticket>/answers/<ask>.json`, cleaned
  as the ledger is. A run is handed the start in its history, and the whole of the newest cut
  answers besides (`TicketHistory.whole`, 200,000 characters in all), each written to a file the
  history names; past that, the history says the whole was too long to hand. A question asked
  again is answered with the whole.
- **Secrets**: as before. The ledger and the kept whole are cleaned as `redact` does; the worker
  cleans the history it is handed, the whole answers included, and every event's note.

## Routes

The control routes use the run token of a coding run: a planning run's or a task's token
is refused. The web routes need a signed-in user, as Stop does, and a run that ECS lists
as a ticket's coding run that is not over.

The polls and `POST /runs/ask/close` do not ask Linear whether the run has ended, as the
run's other calls do: every 3 s is more than Linear would take. They read only the run's
own records, until its token runs out. `POST /runs/ask` asks Linear, as every other call.

- `POST /runs/base-failures`: `{ commit }` → `{ units }` (null when none is kept), or
  `{ commit, units }` to add a run's verdicts. 409 without a bucket. See above.
- `POST /runs/ask`: `{ askId, kind, questions | plan, waitUntil, reads? }`. Keeps the pending ask.
  One at a time: 409 while another ask of the run is open. The same ask sent again is
  taken as done, as it was kept. When Settings, Runs lets it, the ask is kept answered by
  Autopilot in the same one write, and nobody is alerted (see Answered by Autopilot). An earlier ask's answer it writes over is kept in `answers/<askId>.json`
  first, if it is not there yet; when that cannot be written, the call fails (502) and the
  worker makes it again.
- `POST /runs/ask/close`: `{ askId, park? }` → `{ ok, closed, answer? }`. Withdraws an ask that was
  not answered, or with `park` leaves it open for later. `closed` is true when the ask is
  withdrawn or left (by this call or an earlier one), so this run takes no answer for it,
  and false when the person's answer was taken first. Then `answer` is that answer
  (`AnswerRecord`), the same each time the call is made, so the worker needs no other read
  to learn it. An older worker reads `closed` alone, and a newer worker reads the answer
  apart when an older function leaves `answer` out.
- `POST /runs/archive`: `{ runId, bytes }` → `{ url, contentType }`. An upload address for one
  packed run folder of the token's own ticket, for exactly `bytes` (at most 200 MB), good for
  five minutes. Asks Linear, as every call but the polls: refused once the run is over.
- `POST /runs/explanation`: `RunExplained` → `{ ok }`. The run's own explanation of its
  pull request, or why it wrote none: the pull request's number, the commit pushed, and
  the explanation. Kept for the ticket's page in place of whatever was kept for that pull
  request. Asks Linear whether the run has ended, as every call but the polls, and nothing
  of GitHub. 400 when it cannot be used (the page is then told so), 403 for another run's
  or another ticket's pull request, 409 without a bucket.
- `POST /runs/ticket`: `{ key }` → `{ card }`, another ticket's card as text, or `{ refused }`, in
  words Claude can act on: not the team's ticket, the run's own, one its person could not open
  in the web app, or one that could not be read just now. Asks Linear whether the run has ended,
  as every call but the polls.
- `POST /runs/repository`: `{ name, why, pull? }` → `{ name, owner, repo, cloneUrl, ref, token,
  expiresAt }`, a token that reads that one repository, given once the read is kept with the
  run's record; or `{ refused }`: not in Settings, the run's own, the GitHub App not on it, a
  pull request Autopilot does not hold for a ticket, a read that could not be kept. The worker's
  runner alone holds the token. Asks Linear whether the run has ended, as every call but the polls.
- `GET /runs/answer?ask=<askId>`: `{ answer: AnswerRecord | null }`.
- `GET /runs/messages?after=<seq>`: `{ messages: SessionMessage[] }`, each whole, as many as fit
  2 MB (always the first); the worker reads the rest a few seconds later.
- `POST /api/runs/:id/answer`: `AnswerAskRequest` → `AnswerAskResult`. Takes up to
  1,000,000 bytes: four answers of 50,000 characters each in a script of three bytes a
  character, with JSON's escapes besides (see Long answers).
  - Once the run is over, an ask it left for later is still answered: the answer is
    taken, then the ticket's next run is started with it, and the result says `resumes`.
    When that start fails (Autopilot is paused, a run is going), the answer is kept, the
    reply says why, and sending again only starts the run. When the ticket has run again
    since that run, the ask is closed instead, nothing is taken, and the 409 says the
    ticket ran again: an answer to it could only meet the newer run's questions. The ticket's
    next run closes it before its task starts (`launch.ts`), once the run that left it has
    ended, so an answer sent before the new run's start is on the ticket is refused the same
    way. An answer taken first stays, and the new run picks it up as before. A close that
    cannot be written never stops the start: the check above stands behind it. When that
    start then starts nothing (ECS refuses or fails the task), the ask is put back as it
    was, open and answerable, written only over that very close.
  - 400: the answer does not fit the ask.
  - 409: no such pending ask, it was answered already, the session stopped waiting for
    it and has not left it for later yet, or the run is over and left no ask.
- `POST /api/runs/:id/messages`: `SessionMessageRequest` → `SessionMessageResult`. Takes up to
  301,000 bytes: a message of 50,000 characters, each escaped at worst to six bytes.
  - 400: the message is empty or too long, or the session has its 200 messages (or a list
    the bucket's reader would not take, which the limits below never make).
  - 409: the run is over.
- `GET /api/runs/:id/said?ask=<askId>` or `?message=<seq>`: `SessionSaid`, the whole of an
  answer or a message the page shows shortened. A read of the run's own records: no task is
  asked about. 404 when there is none.
- `GET /api/runs/:id/events`: the page gains `pending`, the ask the session waits on, or
  null. A page that is done says null, unless the run left its ask for later; without a
  bucket, a page leaves it out.
- Home's Needs you: a `session` gate for each live coding run whose ask waits, and for each
  ask a paused run left open, in place of its ticket's questions card. It links to the
  run's page.

## Storage

These records live in the control bucket, under `transcripts/sessions/<runId>/`, with
conditional writes. The transcripts folder already has what they need: the control
function's role reads and writes there, and the folder is emptied after 30 days. So
sessions need no change to the role or the bucket. A transcript is
`transcripts/<runId>.jsonl`, outside any subfolder, and a run id is 12 hex digits, so a
transcript and a session record can never share a key.

- `pending.json`: the pending ask (`PendingAsk`), and where it ends. The person's answer
  is taken by overwriting it with `{ v, answered, record, nonce }`, the answer record
  included, and the ask too (`parked`) when it was left for later. The worker withdraws it
  by overwriting it with `{ v, withdrawn, at }` (with `parkedAt` when it had been left for
  later and was closed as the ticket ran again), or leaves it for later by writing it again
  with `parkedAt`. Each
  write is made over the version of the open ask that was read, so the answer and the
  withdrawal cannot both land: whichever is second finds the ask gone, and says so.
  Nothing is deleted: the control function's role may not delete, and a delete cannot
  wait for a version. A reader takes anything that is not a pending ask as none.
- `answers/<askId>.json`: the answer again (`AnswerRecord`, with `auto: true` when Autopilot gave it), written once it was taken,
  for when a later ask has taken `pending.json`'s place. `GET /runs/answer` reads
  `pending.json` first and this record after.
- `messages.json`: the messages so far (`SessionMessage[]`), each appended over the
  version that was read. A message longer than 1,500 characters, or than 4,500 bytes as JSON
  writes it, keeps its start there (within both), with `whole` and `chars`, and its whole text
  in `messages/<whole>.json`, written first, and only once the list has room for it: 200
  messages stay under the 1 MB the bucket's reader takes, and a list that would not is never
  written.
- `resume.json`, `session.jsonl` and `changes.patch`: what a run that stopped with Claude's
  questions kept, for the next run to pick up (see Picking a session back up).

