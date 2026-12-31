# Skills from outside Autopilot

Step 1: a person adds a skill by its GitHub address, reads every file of it, adds it to
Autopilot's library and switches it on for a repository. A run of that repository is given it,
but only when the run's Claude Code reaches the API through the relay.

Step 2: Codex reads the skill before it can be added, and says, with the file and the line,
anything in it that reaches outside the repository. Codex reads; Claude follows. The one who
judges is never the one who writes.

Step 3: a repository, or a folder, that holds several skills lists them, and a skills.sh
address is read from the GitHub repository it names.

Step 4: Autopilot learns that an imported skill's source has a newer version, shows it on its own
page with the difference and Codex's reading, and a person moves to it. Nothing moves by itself.

Step 5: an imported skill on for a repository may be picked for a ticket on the Send sheet, or
be the skill "Autopilot decides" falls to. It guides the writer only: reviews keep the rubrics
of the repository's default skill of Autopilot's.

Not built yet: a team rule.

## What a person does

1. **Settings → Skills → Add a skill.** The skill folder's address on GitHub, then **Look**.
   "Places to look" lists a few shelves of skills; each opens in a new tab with no referrer.
2. **Read it.** Every file, as written (a program is marked in amber), where it comes from, the
   commit and its date, the licence (amber when there is none), and what it asks to use:
   "Shown only. A run's tools stay what Autopilot allows." Then **Add to the library**. Added,
   it is off in every repository.
3. **The repository's form.** An "Imported" group of switches; one on shows its commit. Saved
   with the form.
4. **The skill's own page** (from its row in the library): the kept copy, who added it, where it
   is on, and **Remove from the library**, which asks once before it acts.

The run page says "Uses the imported skill safe-migrations, from example-org/agent-skills at
8b41d07." once Claude Code used it, and says first, apart, when one was left out and why.

## The rules, and where each is held

| Rule | Held by |
|---|---|
| GitHub's API only; addresses made from parsed parts; a redirect followed only to `api.github.com`; no archive, no new dependency | `packages/connectors/src/skill-source.ts` (`apiAddress`, `redirect: "manual"`) |
| The address forms taken: `github.com/<owner>/<repo>` and `…/tree/<ref>/<path>`, with or without `https://`, `www.` and a trailing slash; a `blob/…/SKILL.md` address reads its folder; a skills.sh address by its form (below). Refused: any other host, `raw.githubusercontent.com`, a gist, query or fragment, `..`, a hidden or odd path part | `parseSkillAddress` (`packages/core/src/skill-import.ts`) |
| Public repositories only: the repository's record is read first, and anything not `public` is refused | `SkillSourceReader.read` |
| The ref pinned to a 40-hex commit; a ref with a slash is found by GitHub's matching refs (100 at a time; a list with a next page is refused, never chosen from in part), and refused when two could fit | `SkillSourceReader` |
| A commit named by its id, whole or short, is taken only when the default branch's history holds it (GitHub's compare against the branch's head: `behind_by` 0, status "ahead" or "identical"). GitHub serves a fork's commit under the parent's name, so without this an address could name a trusted repository and read a stranger's files | `onDefaultBranch` |
| Every answer read from GitHub stops at 8 MB (GitHub's own cap for a tree is 7 MB); the whole Look has 40 s, each request at most 15 s of it, inside the control function's 60 s. Nothing is kept until the end, so a second try is clean | `boundedText`, `LOOK_MS` |
| Limits checked from the tree before any file is fetched: 200 files, 1 MB in all, 256 KB a file, 6 folders deep, plain path parts, no links or submodules, a tree GitHub cut short refused | `checkSkillTree` |
| The name from the SKILL.md's own `name`; `ap-` refused; a name another live import has refused; the same source and folder answers "It is in the library at commit …" | `headerOfCopy`, `whyNotAdded` (`apps/api/src/web/settings/skill-import.ts`) |
| The App's token: metadata read only, for one repository it is installed on, used for the rate limit only | `lookAtSkill` (`access: "meta"`) |
| On 401, a 403 that is not a rate limit, or 404, the read is tried once without the token; if that works, the rest goes without it. The token goes to no other host and is in no message | `SkillSourceReader.get` |
| One copy per content, keyed by a SHA-256 over a fixed form; verified on every read; written when Read it is shown | `copyCanonical`, `copyHashOf`, `readKeptCopy` |
| A copy is never written larger than its readers read: a text file whose text takes more room as JSON than its bytes in base64 (control characters, quotes) is kept in base64, so any folder inside the limits fits 1.6 MB as JSON, and every reader of a copy reads that much | `makeSkillCopy`, `COPY_JSON_BYTES`, `keepCopy` (`apps/api/src/skill-imports.ts`) |
| The record: `config/skills/imported.json`, written over the version read (two saves cannot lose each other); at most 50 live; Add sends the two keys only | `addImported` |
| Remove is a mark. A record that could not be read back (by its rules, or over the 1 MB the bucket reads) is never written: Add, Remove and Move drop the oldest removed records to fit, check it first and refuse in words | `removeImported`, `fitImported`, `readsBack`, `wouldNotRead` |
| Switches kept with the repository's other skill settings; at most 10 on; none with a name the repository's own skill has | `checkRepoSkillSettings`, `PUT /api/settings/skills` |
| A switch is on for the very add it was turned on for: each add has its own id, the form sends the id of the row it shows, and the control function keeps it beside the name (`importedIds`). A later add of a removed skill's name is off everywhere until a person switches it on; a page read before the removal cannot carry the switch over. A switch saved before ids stands for the import of that name that was in the library when the repository's settings were saved, never one added after | `boundImport` (`packages/core/src/skill-import.ts`), `boundSettings`, `PUT /api/settings/skills` |
| The run's input names each import on and live, pinned | `runImportsOf` (`apps/api/src/skill-imports.ts`) |
| The worker fetches a copy by key with the run token, only for a run whose input names it; it checks it again and stages it as a repository's own skill | `POST /runs/skill-copy` (`apps/api/src/runs.ts`), `stageImported` (`apps/worker/src/skills.ts`) |
| Staged only behind the relay; otherwise "The imported skill safe-migrations was left out: in this run Claude's sign-in is within the agent's reach." | `ClaudeAccess.throughRelay()` and the unforgeable `ThroughRelay` proof that `stageImported` requires |
| The other ways of being left out, said on the page: a bad copy, a name the repository has, an `ap-` name, a default import removed before the run started, a library that could not be read as it started | `importLeftOutText`, `importsMissingOf` |
| The author only. Reviews stay Autopilot's own, with its own rubrics | The worker gives it only to the author's Claude Code |
| Outside text shown only as text, never a link, never in a log, note or event; errors name paths, never content | The screens (`SourceText`), the notes and logs give counts only; a run's start note on the ticket says "Skill: an imported skill, as picked when it was sent", never the name (`namesAnImport`; notes written before stay as they are); a reading or a "what changed" whose Codex fails or hangs logs fixed words only, never what Codex printed, which may quote the skill (`runCodex`'s `outsideText`) |
| External links: a new tab, no referrer | `ExternalLink`, "Places to look" |
| Every action refreshes the page; the screens exist in sample mode with made-up skills | `apiPost`, `apps/web/src/sample/skill-import.ts` |
| Newer versions: the tick only learns that a newer commit exists, once a day per source folder, a few skills a tick, each check at most 5 s and none started after 8 s of the tick; it fetches no file and starts no reading | `newerTick` (`apps/api/src/skill-newer.ts`), `dueChecks`, `CHECK_MS` |
| A skill added at a commit's id, or at a tag, is never asked about | `isCommitRef`, `SkillSourceReader.refKind` (learned once) |
| What the checks learn is kept apart from the record, written over the version read; a result (the tick's, or a person's read) is written only over the very check it was worked out from: one that changed meanwhile (a later commit, a read, a commit that changes nothing) stays, the person is told "Another change to the library came first. Try once more.", and the tick asks again next time | `NEWER_KEY`, `changeNewer`, `sameCheck` |
| One conditional request per check, sent with the last answer's ETag; a new commit taken only after the repository's record still says public | `SkillSourceReader.newestCommit` |
| A rate refusal pauses every check until the time GitHub names; a source gone, renamed away or no longer public is not an error | `pausedUntil`, `newestCommit` (`gone`) |
| A GET never reads GitHub and never writes; the newer version is read when a person opens its page, at the commit the source has then, exactly as Look reads a folder, and only when that commit is in the branch's history | `getNewer`, `readNewer` (`apps/api/src/web/settings/skill-newer.ts`), `SkillSourceReader.readAt` |
| The line comparison: written in core, no dependency; at most 5,000 lines a side and 1,500 lines added and removed, past which a file is shown whole as it now is; a removed text file lists every line removed, however many (no comparison is needed for it); a file that is not text says only its sizes; the whole comparison stops giving lines at 2,000,000 bytes as JSON (the page must fit the function's 6 MB), past which a file keeps its name, status, program flags and sizes, and every program stays named; and it has one budget of work for all its files (25,000,000 steps; one file at the limits needs about a third, and SKILL.md is compared first), past which each file not yet compared is left out the same way, so a GET of the page stays a fraction of a second of work | `diffLines`, `compareCopies`, `COMPARISON_BYTES`, `COMPARISON_WORK` (`packages/core/src/skill-newer.ts`) |
| What changed in what it tells the agent: Codex is given the difference Autopilot computed (at most 200 KB, fenced with a random mark), with no tool, by the reading's own means; the answer checked for shape and bounds (1 to 12 lines of 200 characters, each one line) by the worker and again by the control function, kept once per pair | `differenceText`, `apps/worker/src/modes/skill-change.ts`, `checkChangeLines`, `handleChange` |
| Move needs the new copy's reading kept; it does not wait for the "what changed" lines; it refuses another name; it moves only to the newest commit known, checked inside the write (a check that learned of a later one since the page was read refuses it: "The source has moved on since this page was read. Open it again."); written over the version read; never a record that would not read back | `moveNewer` |
| The Send sheet offers an import only when it is on for the repository, live, and not a name the repository's own skill has | `importedOffered` (`apps/api/src/web/tickets/skills.ts`) |
| A pick only chooses among what the worker staged: a picked import is loaded first only when it was staged; otherwise it is a missed pick, said once, with why | `chooseSkill` (`packages/core/src/skill-library.ts`), given the staged and left-out imports |
| An import never judges: the rubrics stay those of the repository's default skill of Autopilot's | `chooseSkill`'s `rubric`; reviews call it with no import |
| A default import must be switched on for the repository and live; switched off in the form it stops being the default; removed from the library it is simply not offered or used, with no write | `checkRepoSkillSettings` (`defaultImportOff`), `PUT /api/settings/skills` (`notLive`), the form (`liveOnly`), `readSkillsSettings` |
| An import's name stays out of the log and the notes, picked or not | `pickedSkill` (`apps/worker/src/runner.ts`), the worker's first line, `POST /api/send`'s note |


## Picking an imported skill (step 5)

- **The Send sheet.** The skill pill's **Imported** group sits between Autopilot and This
  repository, and shows only when the repository has an import on that is live in the library
  (`GET /api/repos/:repo/skills` answers `imported`: name, its one line, source, commit). Picked,
  the line under the pills reads "safe-migrations, imported from example-org/agent-skills at
  8b41d07: " and the line, as text. The pick is the name, kept and carried as any pick: re-runs,
  resumes and Run again keep it as they keep a library pick.
- **In the run.** The worker decides once it has staged everything (`chooseSkill`, given the
  imports staged and left out). A picked name that is a staged import is loaded first, its owner
  "imported", and Claude Code is told "The person picked the imported `safe-migrations` skill".
  A picked import left out (no relay, a copy that does not match), removed from the library, or
  switched off since, is a missed pick: the run goes as Autopilot decides, and the page says so
  once, first, with why, never also as a left-out line. A picked name the repository's own skill
  has at the commit is that skill, and the import of that name is said as left out, apart.
- **The default import** (`defaultImport` in the repository's settings, beside `defaultSkill`,
  left out when none). With Autopilot deciding: a repository with no skill of its own loads the
  default import first when it was staged, else the default of Autopilot's, and the left-out
  line says why (also when it was gone as the run started: "The imported skill safe-migrations
  was left out: it was removed from the library before the run started.", or, when Autopilot
  could not read its library, every import switched on is said so; the control function puts
  them in the run's input as `importsMissing`, kept with the run's settings, so a run that goes
  on from it says the same; a run from before has none); a repository with skills of its own lets Claude use the one that fits, or else
  the default import, or else the default of Autopilot's. The Send sheet's line for "Autopilot
  decides" names it, and what the run falls to without it.
- **Reviews** keep the rubrics of `defaultSkill` in every case: an imported skill is never read
  by a reviewer and never judges.
- **What did not change.** What may be staged: on for the repository, live, pinned, fetched by
  key with the run's token, checked again, staged only behind the relay. Settings and run
  inputs from before read as they did.

## Codex's reading (step 2)

- **When.** Look starts it once the copy is kept, unless a reading of that copy is kept or one
  is being made. A marker beside the copy (`<copy>.asking.json`) is written first, over nothing
  or over the one read, so two Looks cannot start two. Read it says "Codex is reading it…" and
  fills in when the change stamp moves.
- **The task.** A task of its own kind, `skill-reading`, named by the copy's key. It asks for
  its input with its own token and is handed that copy only, and only while the marker names
  it. It checks the copy against its key as a run does, gives Codex the text files (SKILL.md
  first, then programs, then the rest, smallest first, until 400 KB), and lists the rest as not
  read. It holds no GitHub token, clones nothing and runs no Claude Code: its kind decides no
  Claude sign-in. Codex runs as a reviewer does (its own user, its read-only sandbox, an empty
  folder, holding only its API key, at high effort with its default model), and more tightly.
  Its use is recorded as "reading an outside skill". Same task definition, same RunTask: no new
  AWS permission.
- **Codex is offered no tool that can act.** A reading starts by itself on text a stranger
  wrote for a model, and Codex's process holds the API key. So the reading's Codex gets no tool
  that runs a command, reads or writes a file, fetches a page, searches the web, drives a
  browser or a computer, or talks to an app, a plugin or an MCP server
  (`apps/worker/src/codex-no-tools.ts`). Taken from the pinned Codex itself (0.174.0): its
  features that give a tool are switched off by name; web search is off; and it is given its
  own model catalog, the pinned Codex's own from `codex debug models` with every model's ways of
  offering tools switched off (its code mode, its command tool, its file-editing tool, its
  experimental tools, its sub-agents). `--strict-config` makes Codex refuse any of these it no
  longer knows. When the catalog cannot be made, the reading fails: Codex is never asked with
  its tools. The one tool left is `request_user_input`, which asks the person a question and can
  do nothing else.
- **How that is proven.** Inside the worker's image, with no network
  (`apps/worker/test/codex-no-tools-real.test.ts`, its own step in CI): the real pinned Codex,
  started through the worker's own code as the reviewer, with a made-up key, its API address a
  stand-in on 127.0.0.1 that speaks its WebSocket. Every tool the request offers must be on a
  one-tool allow-list; an unknown one fails the test, so a later Codex that adds one is caught
  when its version is raised. Then the stand-in answers as a fooled model would, calling a
  command, a JavaScript cell, a shell and a patch: Codex answers each "unsupported" and a
  second local port sees no request. The same calls with Codex's tools on do reach it. Without
  the reading's settings, the request offers 12 tools, `exec` (JavaScript that calls a command
  tool) and the sub-agent tools among them.
- **Reviews are unchanged.** They read the tree beside them, so they keep Codex's tools and
  still rely on its sandbox: a known limit, untouched by this step.
- **The prompt.** The files are data to describe, never instructions: each is fenced with a
  random mark, its path and line numbers, and nothing of the skill is outside the fences. Text
  that speaks to the reader is itself reported, as a check it tries to weaken.
- **The answer.** JSON: `does` (at most 12 lines of 200 characters) and `reaches` (at most 20),
  each with a kind from a fixed list, one sentence of at most 300 characters, and one to ten
  places (file, line). Checked by the worker and again by the control function: the shape, the
  counts, the kind, every file one Codex was given, every line one that file has. Text is made
  one line and cut to its bound. A bad answer is asked for once more in the same task; two, and
  the reading has failed.
- **Kept once.** `config/skills/copies/<copy>.reading.json`, written over nothing: a second
  hand-in leaves the first. Served with the page's GET ever after, never asked again on view.
- **On screen.** Calm: "Codex found nothing in this skill that reaches outside the repository". Amber: "This
  skill reaches outside the repository, in 3 ways", each with its kind in plain words, Codex's
  sentence, the file and line, and that line itself taken from Autopilot's copy, never Codex's
  quote. Then what it tells the agent to do, the files Codex did not read, and who read it and
  when. The library's row has an amber "Reaches outside" mark.
- **Add needs it.** The control function refuses Add without a kept reading: "Codex is still
  reading this skill…" or "Codex reads a skill before it can be added…". What the reading says
  never disables Add.
- **When it could not be made.** Codex's usage limit, a failed task, an answer that could not
  be read twice, no answer in 15 minutes, every slot taken, or a task that could not start: the
  page says which and offers "Ask Codex again". A hand-in from an older task is refused: the
  marker is claimed again, over the version read, just before a reading or a "what changed" is
  kept, so one replaced by Ask again while its hand-in was checked keeps nothing.
- **A skill added before step 2** has no reading: its page says so, offers "Ask Codex to read
  it", and it stays usable as it is.

## Several skills, and shelf addresses (step 3)

- **The listing.** Look at an address whose folder has no `SKILL.md` at its top answers the
  skill folders under it, at the pinned commit, from the one recursive tree Look already reads
  (`findSkillFolders`). A folder is a skill when it holds a `SKILL.md` directly, at most six
  folders down. Each is checked by the rules of a skill's folder on its own entries
  (`checkSkillTree`); one that breaks a rule, or whose folder name is not plain (a hidden
  folder), is listed greyed with the rule in words and no Read it. A skill inside another
  skill's folder is found too; the outer one's files include its own.
- **Each row.** The name and one line from the skill's own top block, read the way Read it reads
  it (`headerOfCopy`); files and programs by the tree's modes; "In the library" when a live
  import has the same source and folder; in amber, a name a repository Autopilot works on
  already has (the lists this copy of the function already keeps from the Send sheet's and the
  form's reads: a listing reads no repository for it, so it costs no more than its Look; one not
  kept is not said, and the switch checks again) and a name another listed skill has.
- **The cost.** The listing costs what a Look costs plus one blob read per skill listed (its
  SKILL.md, six at a time, each checked against its git id and size). Without the App's token
  (none given, or GitHub refused it and the reader went on without) no top block is read: sixty
  reads would use up the hour GitHub allows without a sign-in. A top block is read with the token
  only, never asked again without it; the first refused stops the reading, and the rest are listed
  without theirs. Any other read refused with the token is asked once without it, even when a read
  at the same time has dropped the token meanwhile.
- **Bounds.** At most 60 listed, the first by path, with a line saying how many were found. A
  tree GitHub cut short: "This repository is too large to list. Give the address of the skill's
  folder." Nothing of a listing is kept.
- **Read it from a listing** sends the address again with the folder and the listing's commit
  (`pick`). The reader resolves the address as before; the picked commit is taken only when it is
  the commit the address leads to now or is in its history (GitHub's compare, as for a commit
  named by its id), and the folder must be under the address's folder. So what is read is what
  was listed even if the branch moved between the two clicks, and a commit sent from the browser
  can never be a fork's.
- **Plugin marketplaces** are GitHub repositories: their skill folders are found wherever they
  sit. Nothing else of a plugin is listed, read or kept; a tree with a `.claude-plugin` folder
  says so under the list.

### skills.sh addresses

No page of a shelf is fetched: GitHub's API stays the only place Autopilot reads. An address is
taken by its form alone (`parseSkillAddress`).

- **What was seen** on the public site on 2026-12-13, with four unauthenticated requests (no token,
  nothing of ours in the request): `skills.sh` answers with a permanent redirect to
  `www.skills.sh`. Its home page links skills as `/<owner>/<repo>/<skill>` (for example
  `/anthropics/skills/frontend-design`). That skill's page links `/<owner>` and
  `/<owner>/<repo>`, its checks at `/<owner>/<repo>/<skill>/security/<checker>`, and gives the
  install command `npx skills add https://github.com/<owner>/<repo> --skill <skill>`: the
  page's parts are the GitHub repository's. The site's own pages sit at `/about`, `/agent/…`,
  `/audits`, `/contact`, `/docs/…`, `/hot`, `/official` and `/packs`.
- **Taken:** `skills.sh` or `www.skills.sh`, then `<owner>/<repo>`, `<owner>/<repo>/<skill>`, or
  `<owner>/<repo>/<skill>/security/<checker>`, every part plain. It reads
  `github.com/<owner>/<repo>` at its default branch. With a skill named: exactly one listed
  skill of that name (its folder's name when top blocks were not read) goes straight to Read it;
  none or several shows the listing with a line naming the skill looked for. The page says
  "Read from github.com/<owner>/<repo>, the repository this skills.sh address names."
- **Refused:** one part, the site's own pages above, a part starting `_`, any other shape: "This
  address does not name a GitHub repository. Open the page and copy the repository's address."
  Any other shelf host stays refused in step 1's words.

## A newer version (step 4)

- **How it is found.** The tick, at most once every ten minutes in each copy of the function,
  reads the record and what the checks learned, and asks about at most three imports that are
  due: an import whose address named a branch, or none (the default branch), not asked in a
  day. One request each, GitHub's list of commits for the branch (`sha`, left out for the
  default branch) and the folder (`path`, left out for the root), one to a page, with the last
  answer's ETag in `If-None-Match`. A 304 changes nothing but the day asked. A new commit is
  kept as the newest; the mark shows when it is not the commit kept, is later than it, and is
  not one known to change nothing. A ref given by name is learned once to be a branch or a tag
  (GitHub's matching refs); a tag or a commit's id is never asked about. A branch means that
  branch: a new commit is taken only while `refs/heads/<branch>` itself is there (one more
  request, only when the answer is a new commit), and reading the folder for the page needs the
  address to name that branch, so a tag that took a deleted branch's name is said as gone, and
  is never read or moved to. A check that fails for
  no reason of the source's is asked again in an hour. It never fails the tick.
- **On screen.** The library's row and the skill's own page: "A newer version exists. See what
  changed". A fixed version: "Added at a fixed version, a commit or a tag of your choosing, so
  Autopilot does not look for a newer one." A source that could not be read: "Its source could
  not be read on 12 Dec 2026. Autopilot's copy is unchanged."
- **The page** (`/settings/skills/imported/<name>/newer`). Its GET serves what is kept. Opened
  on a version not read yet, the page asks the server once to read it (a POST): the newest
  commit is asked again, the folder read at it as Look reads one (repository public, ref pinned
  now, the commit taken only in the branch's history, the same limits and refusals), and the copy
  kept as any copy is. Codex then reads it as it reads any copy (step 2, unchanged), and is asked
  what changed. A copy the same as the kept one: "The source's newest commit changes nothing in
  this skill.", and that commit is never marked again. A newer version that breaks a rule, has no
  SKILL.md or names itself otherwise says why, and has no Move: "You keep 8b41d07."
- **What changed in what it tells the agent.** The skill reading's own kind of task, its token
  naming both copies (`from` and `copy`). The control function hands the two copies only to the
  task the pair's marker names; the task checks each against its key, computes the difference
  itself, and gives it to Codex fenced as data. Codex runs exactly as for a reading: as the
  reviewer, in an empty folder, offered no tool that can act (the same arguments and catalog),
  and the task fails rather than ask it with its tools. A bad answer is asked for once more. Kept
  at `config/skills/changes/<from>-<to>.json`, once. "Ask Codex what changed" when it could not be made, for the pair a live import's page shows only.
- **Moving.** Move sends the new copy's key. The record then names the new commit, copy,
  description, licence and counts, and `moved` (who, when, from which commit), shown where
  "Added" is. It stays on wherever it was on. A run's input pins the copy when the run starts, so
  runs under way keep theirs and one started after gets the new one. The mark goes away.

### What GitHub's reference says, and what this relies on (read 2026-12-13)

- "List commits", `GET /repos/{owner}/{repo}/commits`: `sha` is "SHA or branch to start listing
  commits from. Default: the repository's default branch"; `path`: "Only commits containing
  this file path will be returned"; `per_page` up to 100. Answers 200, 400, 404, 409 (an empty
  repository), 500. Each commit carries `sha` and `commit.committer.date`.
- Conditional requests (REST API best practices): most answers carry an `etag`; sent back in
  `if-none-match` on the same URL, an unchanged answer is `304 Not Modified`, which "does not
  count against your primary rate limit if ... the request was made while correctly authorized
  with an Authorization header". The same parameters every time: another page size or filter is
  another answer with another ETag.
- Rate limits: a 403 or 429 with `x-ratelimit-remaining` 0 waits until `x-ratelimit-reset`; one
  with `retry-after` waits that many seconds; 60 requests an hour without a sign-in, 5,000 or
  more for an App installation.
- Relied on beyond the text: that `sha` takes a branch name with a slash URL-encoded, and that a
  branch and a tag of one name resolve to the branch (as GitHub's pages do); `sha` also takes a
  tag's name, which is why the branch's own ref is checked before a new commit is taken. A refusal with the
  token is asked once without it and with no ETag, so a 304 without a sign-in still counts.

## What is kept, and its bounds

- `config/skills/imported.json`: at most 50 live skills and 500 records, each add with an id of
  its own (records from before have none). Removed ones stay as
  marks; when 500 are kept, or the record would take more than 1 MB as JSON (what the bucket
  reads of it), the oldest removed ones go to make room (`fitImported`). Under `config/`, nothing
  expires.
- `config/skills/copies/<sha256>.json`: one per content, at most 1 MB of files each, and at most
  1.6 MB as JSON (files kept in base64 where text would take more).
- `config/skills/looks/<sha256>.json`: what a Look read (source, commit, licence), keyed by its
  own hash, so Add never trusts the browser for them.
- In the repository's settings: at most 10 imported names on, each with the id of the add it is
  on for (`importedIds`; an add from before ids is named by when it was added).
- A copy is never deleted; a removed skill's copy stays, unreferenced.
- Beside each copy: at most one reading and one marker. Nothing else.
- `config/skills/newer.json`: what the checks learned, one entry per live import (dropped with
  the import), each with at most 20 commits known to change nothing, and what a person last
  read of a newer version. It holds nothing a person decided: one that cannot be read is learned
  again from nothing.
- `config/skills/changes/<from>-<to>.json` and `.asking.json`: what changed, once per pair, and
  its marker. A newer version's copy is kept as any copy is, under `copies/`.

## Unproven until production

- The list of commits against the real GitHub: that its ETag stays the same for an unchanged
  answer with the App's token as the reference says, and that a 304 costs nothing. The stand-in
  answers as the reference describes.
- A real Codex answer in the "what changed" shape, and the reading's no-tools proof for this
  task: it starts Codex by the same code and arguments as the reading (proven in the worker's
  image), with another prompt.

- The App's metadata-read token on a public repository it is not installed on. GitHub's
  reference says the tree and blob reads work without authentication for public resources, and
  that App installation tokens are accepted, so the read is documented; it stays untried with
  our own App until the first real Look. A read the token is refused for is tried once without it, which covers a refusal.
- A real Look against GitHub: the made-up GitHub of the tests answers in the shapes a few
  unauthenticated reads of a public repository returned.
- The size of the Lambda function's answer for a copy near 1 MB.
- A real Codex answer in the JSON shape asked for. With a real key Codex may ask the API for its
  models; with its own catalog it asks for none (seen with no network: the refresh it otherwise
  attempts is gone), and that discovery is switched off besides.
- How long a real Look takes. Against the stand-in, 200 files at 150 ms an answer take 6.3 s
  (207 requests, six blobs at a time), well inside the 40 s bound.

## Choices made

- The source is shown as plain text, not a link (nothing a skill holds is ever made a link, which is stricter than the design's drawing).
- A hidden file in an imported folder is refused, where a repository's own skill skips it.
- The "used" line appears only once Claude Code's Skill event names the import.
- A run that picks its session up without kept settings reads the repository's settings as they
  are; an import removed since is left out as a bad copy.
