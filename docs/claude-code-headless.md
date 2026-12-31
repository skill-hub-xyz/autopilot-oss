# Claude Code in the worker: sign-in, bare mode, flags, pinned version

Checked on 2026-12-03 against the public docs and the installed CLI (version 2.1.336).

## What the worker relies on

- It signs in with the Claude subscription, through the one-year token that
  `claude setup-token` prints, or with an Anthropic API key, paid by the token. The worker
  receives either as `CLAUDE_CODE_OAUTH_TOKEN` (the secret's name, whatever it holds) and tells
  them apart by shape (`sk-ant-oat…` a plan's token, `sk-ant-api…` a key), as Settings and Usage do.
- Claude Code never holds the real one: through the relay it is given a made-up token as a plan's
  token, and the relay sends the real one on as its kind needs (see "The relay" below).
  `ANTHROPIC_API_KEY` stays unset then. If both are present, the API key wins.
- It runs in normal headless mode (`claude -p`), never bare mode.

## The claim: bare mode does not accept a subscription token

The short form is "bare mode will reject subscription tokens". The precise statement is
that bare mode never reads the token, so a bare run that has only the token has no
credentials. The docs also say bare mode will become the default for headless runs.

### Sources

**1. Claude Code docs, "Run Claude Code programmatically", section "Start faster with bare
mode"**
<https://code.claude.com/docs/en/headless.md>, fetched 2026-12-03.

> In bare mode, Claude Code never reads OAuth credentials or the system keychain. For the
> Anthropic API, set `ANTHROPIC_API_KEY` in the environment, with a key created in the
> Claude Console, or supply an `apiKeyHelper` in the `--settings` JSON.

> Set `ANTHROPIC_API_KEY` before running it, because bare mode doesn't use your
> subscription login

> `--bare` is the recommended mode for scripted and SDK calls that don't need hooks, and
> will become the default for `-p` in a future release.

**2. Claude Code docs, "Authentication", section "Generate a long-lived token"**
<https://code.claude.com/docs/en/authentication.md>, fetched 2026-12-03.

> Bare mode does not read `CLAUDE_CODE_OAUTH_TOKEN`. If your script passes `--bare`,
> authenticate with `ANTHROPIC_API_KEY` or an `apiKeyHelper` instead.

> For CI pipelines, scripts, or other environments where interactive browser login isn't
> available, generate a one-year OAuth token with `claude setup-token`

From the same page, section "Authentication precedence": `ANTHROPIC_API_KEY` is third in the
order and `CLAUDE_CODE_OAUTH_TOKEN` is fifth, and

> In non-interactive mode (`-p`), the key is always used when present.

**3. The installed CLI, `claude --help`, version 2.1.336, read 2026-12-03**

> --bare  Minimal mode: [...] Anthropic auth is strictly ANTHROPIC_API_KEY or apiKeyHelper
> via --settings (OAuth and keychain are never read).

### What the sources do not say

- No release or date is given for bare mode becoming the default.
- They do not say whether a flag will exist to turn bare mode off once it is the default.
- How a usage-limit hit shows up in headless output is not documented. M0 has to observe it.

## What we do about it

- **Pin the version.** The worker image installs one exact Claude Code version, with
  auto-update turned off. It started at 2.1.336 (the version whose flags were checked), was
  2.1.346 from 2026-12-12 (its changelog from 2.1.337 on was read against how the worker
  starts it, and 2.1.346 is the version whose limit readings were seen: each plan window's
  share in its `rate_limit_event`), and is 2.1.355 since 2026-12-22 (Opus 5.6 and Sonnet 5.6
  came with 2.1.354; 2.1.355 is fixes). Since 2.1.341 `claude -p` may stop
  before continuing a session another sign-in started; a run only continues its own, so the
  worker sets `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`.
- **What was read for 2.1.355** (2026-12-22): the changelog from 2.1.347 to 2.1.355, against
  the worker's arguments (`claudeArgs`, the relay's check), its environment (`claudeEnv`), the
  managed settings, the relay, how a session is resumed, the result and usage it reads, and
  Autopilot's own skill. No live run was made with it, and its `claude --help` was not read:
  CI's image build and the first real runs prove it. What bears on the worker:
  - Every call on Opus or Sonnet passes `--model` and `--effort`, so the 5.6 models' new
    starting effort (medium) never applies: runs, the repository check, a conflict fix, an
    explanation, a draft, and the Test of Claude in Settings, which asks on the model runs
    start on (Opus 5.6) at low effort. On Enterprise, Claude Code's own default stays Opus 5.5
    until an admin turns the 5.6 models on; asking on Opus 5.6, the Test fails there with the
    API's own reason rather than passing while runs are refused. The relay's check and the
    read of the plan's limits run on Haiku 5.5, one word each.
  - A full model id is passed, never `opus` or `sonnet`: the 5.5 models still run by their
    ids, and a 5.5 pick saved to an account (moved to 5.6 by 2.1.354) is not read.
  - A run that goes on from a session started on Opus 5.5 or Sonnet 5.5 resumes it with
    `--resume` and the 5.6 model in `--model` (docs/sessions.md). The effort is passed again, so
    the kept one holds. The prompt cache is the old model's, so its first turn reads the whole
    session again at the new model's price. Thinking from the earlier model stays in the
    session; whether Claude Code drops or keeps it is not said.
  - The default Opus now requires data retention, unless the organization is confirmed for zero
    data retention with it (2.1.354), and Anthropic's models page asks an organization with
    zero data retention to check the requirements before it chooses Opus 5.6. Runs start on
    Opus 5.6 by default, so the README and the install guide say so; the Test asks on it.
  - Sonnet 5.6 refuses `CLAUDE_CODE_EXTRA_BODY` that turns thinking off: the worker never
    sets it, and `claudeEnv` builds Claude Code's environment from nothing.
  - `claude -p` stops before a plan's session continues on a Console API key (2.1.348). Through
    the relay Claude Code always holds a made-up token given as a plan's, so it never sees the
    switch. Only a run the old way (the relay's check failed) with an API key, going on from a
    session that started on a plan, would stop; neither `--fork-session` nor
    `--allow-account-switch` is passed.
  - `!` lines in skills that take piped arguments are left to Claude (2.1.348): Autopilot's
    skill has none, and the worker passes no arguments to a skill.
  - Git reads ask first unless the folder Claude Code trusts is the repository's top (2.1.349):
    a coding run starts in its copy's top folder, and the repository check in the folder that
    holds the copies, so neither is the case that asks.
  - A sandboxed command that sets a variable is refused in `claude -p` when the shell reads a
    startup file for every command (2.1.349): the sandbox is off (the scrub is off) and the
    shell is `/bin/bash` without `BASH_ENV`. A variable set early in a session no longer asks
    or is refused (fixed in 2.1.352, a regression from 2.1.333 that 2.1.346 had).
  - What `claude -p` returns: `earlier_results` is added to `--output-format json`, which the
    worker does not read (it reads the last line of `stream-json`, and the relay's check reads
    no output). Fixed: results holding only the last part of the answer (2.1.352), an empty
    result after a switch to a fallback model and `structured_output` missing when a later turn
    started (2.1.353), and an exit with "No messages returned from query" when a usage-limit
    update came after the result (2.1.354), which the readings of the plan's limits come in.
  - Some model requests of a plan's session with custom certificate settings now go to paths
    under `/v1/messages/` (2.1.352), and from January 2027 every paid plan's "behind a proxy or
    custom CA", and the changelog asks a proxy to match the `/v1/messages` prefix. The worker
    sets no certificate setting, and whether Claude Code counts the relay as a proxy is not
    said, so the relay passes the whole prefix but the batches (see "The relay" below).
- **Never pass `--bare`** in the worker while it signs in with the subscription token.
- **Upgrade on purpose.** Change the pin in a pull request. Before merging, run the worker
  container with only the token set and confirm a headless run still signs in. Re-read the
  two pages above at each bump.
- **Fallback.** If bare mode becomes the default with no way to turn it off, switch the
  worker to an API key. The product doc already allows that as a one-setting change.

## How the worker starts it

Checked against `claude --help` for 2.1.336 and the docs pages listed at the end.

| Flag or setting | Why |
|---|---|
| `-p`, prompt on standard input, `--output-format stream-json --verbose` | Headless. One JSON message per line as Claude Code works, which the live run screen shows step by step. The last line is the result, the same object `json` prints, `structured_output` included (tried with 2.1.337 on 2026-12-05). `stream-json` needs `--verbose` with `-p` |
| `--json-schema` | Claude Code must hand back a report: outcome, summary, checks, questions. Without a valid report nothing is pushed |
| `--permission-mode dontAsk` and `--permission-prompts none` | Anything that would need approval is refused. Nobody is there to ask |
| `--allowedTools Bash,Edit,Write` | It may run commands, edit files and create them. What contains it is where it runs, not this list. Without `Write`, `dontAsk` refuses every new file (ENG-630, 2.1.336) |
| `--disallowedTools WebFetch,WebSearch` | Those two tools are not offered at all |
| `--setting-sources user` | The repository's own Claude settings are not loaded, so its hooks do not run |
| `--strict-mcp-config` | No MCP server from the repository is started |
| `--no-session-persistence` | Nothing of the session is kept |
| `--model <full name>` and `--effort <level>` | The model and effort the person picked when sending the ticket, kept per ticket (`config/claude/<key>.json`) and passed by the control function as `AUTOPILOT_CLAUDE_MODEL` and `AUTOPILOT_CLAUDE_EFFORT`. Nobody picked: `claude-opus-5-6` at `max`. A new start goes by the models in `packages/core/src/claude.ts` and those an admin added in Settings, Models (`config/models.json`): a run already started on an earlier model there (`claude-opus-5-5`, `claude-sonnet-5-5`) goes on with it, a new run of a ticket kept with one starts on the model that took its place, and one kept with an added model since removed starts on the default. The worker passes on any id of a model's shape (core's `isModelId`), whether or not its own build knows it; anything else is the default. Before this, no model was named, and the subscription's default (Sonnet 5.5, at its default effort) ran every ticket. `--effort` takes `low`, `medium`, `high`, `xhigh` and `max` (`claude --help`, 2.1.337). A skill picked with them (`AUTOPILOT_CLAUDE_SKILL`) is not a flag: the prompt tells Claude to load it first |
| `--add-dir /work/agent/screenshots`, in a web run only | Read may open the screenshots the agent takes, which are kept outside its copy. Every other folder outside the copy is still refused: see "A web run's browser" below |
| `--add-dir /home/agent/.claude/skills` and `Edit(//home/agent/.claude/skills/**)` in `--disallowedTools`, when the repository has skills | Read, Grep and Glob may open a skill's own files, which its SKILL.md tells Claude to read, without asking; nothing may change them. The permissions page: files in an added directory "become readable without prompts", and an `Edit` rule covers every tool that edits a file. Before, fifteen such reads in twenty-six runs were refused in "don't ask" mode. Not yet tried in the image: the first real run with a skill shows it |
| Never `--bare` | See above |
| `ANTHROPIC_API_KEY` unset | It would win over the token. Set only the old way (below) when the real credential is an API key, and then alone |
| `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>`, `CLAUDE_CODE_OAUTH_TOKEN=<made up>` | The relay: the real token stays with the runner (see "The relay" below) |
| `DISABLE_AUTOUPDATER=1`, `DISABLE_UPDATES=1` | The version changes only through a pull request |

`--max-turns` is not in this version's help, so it is not passed. A coding or planning run has
no time limit: Claude Code that prints nothing for 30 minutes (`QUIET_MS` in
`apps/worker/src/claude.ts`) is stopped as stuck, with its work kept, and the run starts
again by itself once (docs/restarts.md). At the Claude plan's usage limit a session waits
for the reset instead (docs/sessions.md).

The image also carries managed settings at `/etc/claude-code/managed-settings.json`, which
no repository and no user setting can override: hooks only from managed settings, MCP
servers only at `http://127.0.0.1:7841/*`, no bypass mode, and the same two denied tools.

A coding run whose input names MCP servers (Settings, Agent tools) also gets
`--mcp-config` with one entry per server and `--allowedTools mcp__<id>__*`. Each entry is
a path at `http://127.0.0.1:7841`, served by the worker's own process, which adds the
server's token on the way out, takes it out of what comes back, and holds a read-only server
to the methods that read and the tools it marks `readOnlyHint`. Claude Code is given no
token: not in its configuration, its arguments or its environment. So the allowlist admits that one local address, no other port and never a
remote server, and stdio servers stay blocked. Checked with the CLI's own `serverUrl`
matcher from 2.1.336 and 2.1.337. A command the agent runs can reach the gate too, and do
there what Claude's MCP tools can; it cannot read a token. See `apps/worker/src/mcp.ts`.

Figma is the one server the gate answers for itself. Figma's own MCP server
(`mcp.figma.com`) takes no token: only a sign-in in a browser, from the apps Figma lists
(checked December 2026). So Settings sets Figma up at its REST API, `https://api.figma.com/`,
with a personal access token that has File content read-only. The gate serves one read-only
tool there, `figma_frame`: for a figma.com link it gives a picture of the frame and its
layers as JSON (sizes, auto layout, colours, fonts, text). The token goes only to
`api.figma.com`, in `X-Figma-Token`; the picture is fetched without it. The tool test tries
the token on a design an open ticket links. See `apps/worker/src/figma.ts`. A server saved
at `mcp.figma.com` moves to the API on its next save or test, and its token goes along: the
one time Settings takes a token to another host, from one of Figma's to the other.

## What real runs showed

Three runs of 2.1.336 on a Mac, in a throwaway repository that had a `CLAUDE.md` and a
hook in `.claude/settings.json`, with the worker's flags. One run in the worker image with
a token that is not valid.

- Every flag is accepted. The output is one object with `result`, `structured_output`,
  `is_error`, `subtype`, `num_turns` and `permission_denials`.
- The repository's hook did not run.
- The repository's `CLAUDE.md` was not loaded by itself. So the worker's prompt tells
  Claude Code to read it first, as a file, and then the root `AGENTS.md` when there is one.
  That is how a repository's conventions still apply. Its `.claude/skills` are copied into the
  run (apps/worker/src/skills.ts); its `.claude/commands` are not used by runs: they are for
  people to call.
- Claude Code wrote nothing into the repository's `.claude` folder.
- A denied tool is simply not there: Claude Code reported WebSearch as unavailable.
- A rejected token: exit status 1, and a result with `is_error` true, `subtype` "success",
  `api_error_status` 401 and the text "Failed to authenticate. API Error: 401 Invalid
  bearer token". The worker reads the status and tells the ticket what to do.

## A planning run, tried for real

On 2026-12-04, with Claude Code 2.1.337 on a Mac (the image pins 2.1.336). The worker's own
planning code ran from the point where the copies are in place: the same flags, schema and
prompt, and the same reading of the answer. The three repositories were throwaway ones with
made-up code, named like the real ones. Four made-up tickets, 9 to 43 seconds each.

| Ticket | What came back |
|---|---|
| Needs the backend and the web app | A plan of two parts, backend first. Both parts state the contract in the same words. The mobile app is left out, with the reason |
| Needs the web app only | A plan of one part |
| Too vague to plan | Questions, each with options to pick from |
| Needs an S3 bucket next to the code | Once a plan of two parts and six lines of what Autopilot does not do. Once questions, because the made-up code has no sign-in to tell an admin by |

- Every flag is accepted with only Bash approved. The plan arrives as `structured_output`
  and passes the plan's own checks.
- Nothing was written. All three copies were unchanged afterwards.
- Claude Code holds its answer to the sizes in the schema (`maxLength`, `maxItems`): asked
  for more than fits, it returned what fits.

Not shown by this: the real repositories against the 20 minutes, and the same in the worker
image. The first real ticket without a prefix shows both.

## The credential scrub, and why it is off

`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` removes credentials from the environment of the
commands Claude Code runs. The worker does not set it.

- On Linux the scrub does more than that. The sandboxing page: "A Linux session with
  `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` set: every command runs sandboxed". Claude Code's own
  message, in 2.1.336: "bubblewrap is required for subprocess env scrubbing and isolation".
- Bubblewrap must create user namespaces. In the worker image under Docker's default
  limits it answers "No permissions to create new namespace". Fargate does not let a task
  lift those limits.
- So with the scrub on, the agent could run no command: no install, no test, no build.
- With the scrub set, Claude Code also prints "Permission mode forced to default" and
  ignores `dontAsk`. `--permission-prompts none` keeps the refusal either way.

What replaces it is the relay, below, with what is still true. The worker sets the variable
to `0`, the documented way to opt out. Setting `AUTOPILOT_CLAUDE_ENV_SCRUB=1` in the image
turns the scrub on, for a host that allows namespaces; the image would then need bubblewrap
and socat.

## The relay: the token stays with the runner

Every Claude Code call takes its environment from `claudeEnv`, and its sign-in from the task's
`ClaudeAccess` (`apps/worker/src/claude-access.ts`): `CLAUDE_CODE_OAUTH_TOKEN` is a token made up
for the task and `ANTHROPIC_BASE_URL` the relay's address on `127.0.0.1`. The relay
(`claude-relay.ts`) runs in the runner's process as root, swaps in the real token, and sends the
request to `https://api.anthropic.com`. Found against a stand-in for the API with 2.1.346
(a made-up token, an empty settings folder, behind a proxy that records every other host):

- A session, a Bash tool call, a sub-agent (Task), `/compact`, a resume in a second task with
  a different made-up token, and the one-word check all send only
  `POST /v1/messages?beta=true`, with `Authorization: Bearer <the token given>`. No other path,
  and with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` no other host.
- The plan's limits still come through: the relay passes every response header, and Claude Code
  prints its `rate_limit_event` from the `anthropic-ratelimit-unified-*` ones.
- Since `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`, a resume with a different token is not stopped.

**What the relay passes on.** Only `POST`, only to the Claude API's host, and only the Messages
API: `/v1/messages`, or `/v1/messages/` and one to four segments of letters, digits, `_` and `-`
(`count_tokens` among them), with any query string (`isRelayedPath`). Never a path whose first
segment there is `batches`, in any case of its letters: their work outlives the task, and Claude Code does not use them.
Nothing with a dot, a `%`, an empty segment or a slash at the end, so no path climbs out of the
prefix. Every other path and method is answered 404 and counted in the run's log. The prefix
passes whole because Claude Code's changelog asks a proxy to match it, so a request a newer
version sends under it is not cut off by the relay.

**An API key behind the relay.** Claude Code is given the same made-up token, as a plan's token,
and sends what it sends for a plan: `Authorization: Bearer <made up>`, and `oauth-2025-04-20`
among its `anthropic-beta` values. The relay still takes a request only with that made-up token.
What it sends on depends on the real credential's shape: a plan's token goes as
`Authorization: Bearer`, as before; an API key goes as `x-api-key`, the only way the Messages
API takes one, with no `Authorization`, and with the OAuth beta value taken out of
`anthropic-beta` (the others kept, in their order; the header left out when none is left).
Every other header and the body pass as they came. Claude Code's `system` `init` then says
`apiKeySource: "none"`, which only says it used the token it was given, so the worker reports the
real credential's kind for Usage (`signedInAs` in `apps/worker/src/claude.ts`). The old way, an
API key goes into `ANTHROPIC_API_KEY` alone, and a plan's token into `CLAUDE_CODE_OAUTH_TOKEN`.
Settings' **Test** signs in the same way, through the relay, so a Test that passes on an API key
proves a run signs in with it; its words say which kind it found. Codex is not affected.

Still true: while the task runs, a command the agent runs can reach the relay and use the
sign-in through it (with the made-up token in its environment), as Claude Code does. It cannot
read the real token, and nothing it learns works after the task ends.

Before a task that runs Claude Code does anything else, the runner checks the relay with one
word (`claudeCheck`: Claude Code's own system prompt, no tools, `claude-haiku-5-5`,
`--max-turns 1`, which 2.1.346 takes though its help does not list it). Against the stand-in
that request is 12.6 KB, roughly 3,000 input tokens of Haiku (an estimate at four characters a token). The check is stopped once the relay has seen its answer, so what it used is in no run's usage figures. A 2xx or 429 keeps the relay; any other
4xx, no network or nothing sent means the old way, said on the run; a 5xx alone keeps the relay.

Only a task that runs Claude Code needs a Claude token. Codex's review, Security's scan and its
data, a tool's test and the read of a skill sign in to nothing and start without one, so a fresh
install runs them before its token is saved. A run, a draft, an explanation, a fix of conflicts or
a read of the plan with no token ends saying it is not saved yet; the test of Claude and Codex
says so on its result, checks no sign-in, and still tries Codex.

`--restricted` also exists in this version. It removes the command tools unless they are
named, and confines the file tools to the working folder. Coding and planning runs need
commands, so they do not use it. A ticket draft does: see the next section.

## A ticket draft reads, and runs nothing

A draft is given `--tools Read,Grep,Glob` with `--restricted`, and `Read(//proc/**)` added to
`--disallowedTools`. It gets no `--allowedTools`: an allow rule for Read would approve a read
anywhere. A read inside the folder needs no approval, and with `--permission-mode dontAsk` and
`--permission-prompts none` anything that would need one is refused. Claude Code holds the
Claude token in its environment to sign in. A command could print it, and so could a read of
`/proc/self/environ`. So a draft has no command tool at all, and its file tools stay in the
folder of copies.

Tried on 2026-12-06 with the 2.1.336 binary itself, against a stand-in for the Messages API
on 127.0.0.1 that asked for one tool call after another. No request reached Anthropic. First
on macOS, then in the worker image (linux/amd64, as the `agent` user, `--network none`), with
the arguments `claudeArgs` gives a draft and a dummy token in the environment:

| Call, in the worker image | Started in the folder of copies | Started in `/`: only the deny is left |
|---|---|---|
| Read a file in the folder | Read | Read (`/etc/hostname`) |
| Read `/proc/self/environ` | Refused: "denied by your permission settings" | Refused, the same |
| Read a link in the folder to `/proc/self/environ` | Refused: "Permission to read … has been denied" | Refused, the same |
| Grep `/proc/self/environ` | Refused: "names a device or process file that this tool does not read" | Refused, the same |
| Glob `/proc/self` | Refused: "Permission to read /proc/self has been denied" | Refused, the same |
| Grep the folder, link included | No matches: the link is not followed | No matches |
| Read a file outside the folder | Refused: "--restricted confines the file tools to the working directory" | (inside) |
| Bash, Write, Agent, Task, ToolSearch, Skill, WebFetch | "No such tool available" | |

No answer showed the token. On macOS, without `--restricted` and with `Read` allowed, the same
reads outside the folder went through; a deny rule alone (`Read(//<folder>/**)`) refused Read,
Grep and Glob under that folder, through links too. The managed settings widen nothing here:
they hold no allow rule.

## A web run's browser, tried in the image

A coding run in the web app's repository has a headless Chromium: Playwright's own build, its
headless shell, pinned with the library (`PLAYWRIGHT_VERSION` in the Dockerfile). The agent runs
`autopilot-browser <address>`, which saves full-page PNGs at 375, 768 and 1440 px (or the
widths it is given) in the run's screenshots folder, and prints the page's console errors and
failed requests. The folder is `/work/agent/screenshots`, beside the agent's copy, so nothing
in it becomes part of the change. Claude Code gets it with `--add-dir`, the one flag the web
run adds, and the commands it runs get `AUTOPILOT_SCREENSHOTS`, `PLAYWRIGHT_BROWSERS_PATH` and
`NODE_PATH`. No MCP server, no change to the managed settings.

Tried on 2026-12-09 in the worker image (linux/amd64, Docker Desktop), Playwright 1.65.2,
Chromium 159.0.8154.6:

- **Chromium starts as the agent** (uid 1001), and the image build fails if it does not.
- **Its sandbox does not.** With `chromiumSandbox: true` it stops: "No usable sandbox!", from
  the zygote host, because it may not create user namespaces: the refusal bubblewrap meets
  (see the scrub, above). Fargate does not lift it. So it runs with `--no-sandbox`, Playwright's
  default. A renderer runs as the agent, who can run any command anyway.
- **autopilot-browser** saved three PNGs of a local page (375 × 1444, 768 × 1024, 1440 × 900,
  21 to 23 KB each), waited for a server that came up 4 seconds late, and listed the page's
  three console errors and its failed requests.

Then Claude Code 2.1.336 itself, as the agent, with the arguments `claudeArgs` and `withTools`
give a web run (`--add-dir /work/agent/screenshots` included, the gate's MCP config with nothing
listening), the environment `claudeEnv` gives it, a dummy token, and the prompt as the first
stream-json line. The model was a stand-in for the Messages API on 127.0.0.1 that asked for one
tool call after another; no request reached Anthropic.

| Call | What Claude Code answered |
|---|---|
| Bash: start a server in the background with `&`, output to a file | Done. The server was still up after the run |
| Bash: `autopilot-browser http://localhost:3000/j/abc123 --name invite-landing` | Three PNGs and the console errors, as above |
| Read `/work/agent/screenshots/invite-landing-375.png` | The picture itself: an `image/png` block |
| Read a PNG path in another folder, outside the copy and the screenshots folder | Refused before the file is looked for: "Permission to use Read has been denied because Claude Code is running in don't ask mode" |
| Bash: `node -e 'require("playwright")…'` from `/tmp`, a screenshot at 390 px | Saved: `NODE_PATH` finds the image's Playwright |
| The report | `structured_output` as asked; `permission_denials` names the one refused read |

The same run without `--add-dir`: Read of the screenshot was refused in the same words, and a
Read of the same picture inside the copy gave the picture. So `--add-dir` is what lets Claude
Code look at its screenshots, and it opens that one folder only.

### The web app's own page

The web app's invite landing page (`/j/:token`), in a copy of the repository (nothing pushed),
as the agent, with its environment, 2 CPUs and 8 GB like the task. Times are under emulation:
amd64 on an Apple Silicon Mac. Fargate runs x86_64 natively.

- **Install first.** The repository tracks a `node_modules` that is not whole: `npm start`
  stopped at once ("Cannot find module 'chalk'"). `npm ci` from its lockfile: 1444 packages,
  17 seconds, 617 MB.
- **The server.** `BROWSER=none npm start` in the background, port 3000: "Compiled
  successfully!" after 40 seconds, at 1.9 GB. `autopilot-browser`, run straight after the
  start, waited for it and had its three pictures 51 seconds after the start, within its
  default minute.
- **Without settings, a blank page.** The app sets up Firebase as it loads and throws without
  its key ("Firebase: Error (auth/invalid-api-key)"), before React renders anything.
  autopilot-browser printed the error and now says when a page shows no text. The pictures
  are white.
- **With placeholder settings,** given on the command line (`REACT_APP_FIREBASE_API_KEY=placeholder`
  and three more, no real key, no file), the page renders: header, footer and the invite
  card. With no backend to ask, the card says "Failed to load invite" with Retry, and `/j`
  without a token says "This invite is no longer active".
- **With made-up data,** a Playwright script in `/tmp` answering `invites/abc123` through
  `page.route`, the card is whole at all three widths: "octo-cat invited you to join the
  Payments team", the join code and Copy.

The prompt says those two things: placeholder settings on the command line when the app
lacks them, and `page.route` for data from a service the container cannot reach, said in
checks.

## At each version bump

1. Change the pin in the worker's Dockerfile, in a pull request.
2. Read `claude --help` again for the flags in the table above.
3. Re-read the pages below for bare mode and for the scrub.
4. CI builds the image and runs the worker's tests inside it. Then label one small ticket.

Playwright is bumped the same way: change `PLAYWRIGHT_VERSION`. The image build starts Chromium
as the agent, and the tests inside the image take real screenshots with it.

## Pages read

Fetched 2026-12-03 from `https://code.claude.com/docs/en/`: `headless`, `authentication`,
`cli-reference`, `permissions`, `permission-modes`, `settings`, `settings-reference`,
`managed-settings`, `env-vars`, `sandboxing`, `sandbox-environments`, `hooks`, `mcp`.
