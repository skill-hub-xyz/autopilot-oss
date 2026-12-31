# <img src="docs/skillhub-mark.svg" alt="" width="36" height="34"> Autopilot

Autopilot turns a Linear ticket into a reviewed pull request. Claude Code does the work in a
container of its own, Codex reviews it, Autopilot explains the change in plain words, and a
person merges from one web app. It runs on one machine with Docker Compose, or in a Kubernetes
cluster with Helm, for one person or a whole GitHub organization.

https://github.com/user-attachments/assets/51a3e8c8-6647-45b0-8355-8e82fe9857bb

The launch video, under two minutes: a ticket goes to production without leaving Autopilot, then
what it cost, for the team and for each person, and what the security scans found. It is filmed
on the app's sample data by [`scripts/launch-video`](scripts/launch-video/README.md).
Voice generated with AI. The file is in the repository too: [docs/media/launch.mp4](docs/media/launch.mp4).

[Run it](#run-it) ·
[Try it on sample data](#try-the-web-app-in-a-minute) ·
[How it works](#how-it-works) ·
[Prerequisites](#prerequisites)

![Home: what needs a person, and the run in flight](docs/screenshots/home.png)

## Run it

**With Docker Compose**, on one machine:

```sh
mkdir autopilot && cd autopilot
curl -fsSLO https://raw.githubusercontent.com/skill-hub-xyz/autopilot-oss/main/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/skill-hub-xyz/autopilot-oss/main/.env.example -o .env
docker compose up -d
docker compose logs api | grep setup
```

Open <http://localhost:8080> and enter the setup code from that last line.

**With Helm**, in a Kubernetes cluster:

```sh
helm install autopilot oci://ghcr.io/skill-hub-xyz/charts/autopilot -n autopilot --create-namespace
kubectl -n autopilot port-forward service/autopilot-web 8080:8080
kubectl -n autopilot logs deployment/autopilot-api | grep setup
```

Open <http://localhost:8080>, or set `ingress.enabled=true` and `ingress.host` for an address of
its own, and enter the setup code.

The setup page then creates the GitHub App, signs you in as the first admin, and takes the
Linear key, the Claude token and, if you want reviews, an OpenAI key. **Runners, Test the
runner** checks that a run's worker starts and reaches Autopilot. The images
(`ghcr.io/skill-hub-xyz/autopilot-web`, `ghcr.io/skill-hub-xyz/autopilot-api` and
`ghcr.io/skill-hub-xyz/autopilot-worker`) are built for amd64 and arm64.

The [install guide](docs/install.md) has each step with its check, the settings, backups and
upgrades, and is written for a coding agent too. To have Claude Code or Codex install it with
you, start one in a clone of this repository:

```sh
git clone https://github.com/skill-hub-xyz/autopilot-oss.git autopilot
cd autopilot
claude      # or: codex --sandbox workspace-write --ask-for-approval on-request
```

and give it this:

```text
Install Autopilot by following docs/install.md in this repository.

- Before step 1, ask me for every input the guide lists, and say back the values you will use.
- Stop at every step marked Owner: tell me what I will see and what to press, then wait for me.
- Check each step as the guide says before the next. If a check fails, stop and tell me in
  plain words what failed and what it needs.
- Never ask me to paste a secret into this chat, and never print or read one. I type secret
  values myself, in Autopilot's setup page and Settings.
```

Both agents also read [AGENTS.md](AGENTS.md), which sends them to the same guide (Claude Code
reads it through `CLAUDE.md`).

## What it does

- **Starts from a ticket.** Label a ticket in Linear, or write a task in the web app and let
  Autopilot draft the ticket. A ticket that names no repository gets a quick repository
  check first, then the same session as any other; when it cannot tell, it asks you to pick. A ticket Linear has as blocked by
  another is held, and starts by itself once its blocker is merged.
- **Queues tickets.** Set a ticket to start after others when you send it, or send several at
  once: let Autopilot work out which must wait for another by reading them and the code, or send
  them together, or in order, each after the one before has merged. Development's Queue draws
  what is in flight and what waits for what, as GitHub draws a workflow run, and a wait can be
  added, removed or a Linear block set aside there, without changing Linear.
- **Runs Claude Code in a container of its own.** Each run is a fresh container. Watch it
  live, answer its questions, approve its plan, send it a message or stop it. A person
  approves each plan by default; in Settings, Runs an admin may let Autopilot approve a plan
  once Codex has reviewed it, and take the answers Claude recommends. A person merges, unless
  an admin also turns on Merge automatically (below). A run has no time limit; one that
  reaches the Claude plan's usage limit waits for the reset and carries on. A ticket's next
  run picks up its last session.
- **Finds out before it asks.** A run changes only its own repository, but before it asks you
  how something elsewhere behaves it looks up the ticket that covers it (what Autopilot holds:
  the ticket, its pull requests explained, its plan and answers) and reads a read-only copy of
  the other repository in Settings, at its default branch or at that ticket's open pull request.
  It asks only what neither settles, and says what it found. It looks up only tickets you could
  open in the web app, each read is kept with the run, and the copy's token never reaches Claude.
  The ticket's pictures and files (a `.zip` unpacked once its entries are checked) are in a
  read-only folder before it starts, and it can fetch another ticket's, such as the design on
  the ticket it is a part of.
- **Opens the pull request, and has Codex review it.** The pull request carries the name of the
  person whose ticket it is. Codex reads every plan and every pull request. Its verdict goes on
  the pull request and never blocks it.
- **Explains the fix.** Each pull request gets a short account in plain words: what was
  wrong, what it does now, what to check. It is written once and kept.
- **Leaves the merge to a person.** One page per ticket shows each repository's pull request,
  its checks, Codex's verdict and the explanation, with Merge beside them. A merge goes out in
  the name of the person who presses. On a pull request with conflicts, Merge has Claude fix
  them first, then merges, showing each step. An admin may turn on Merge automatically (off by
  default): a pull request Codex approves from then on, as Autopilot's own record of the review
  has it, is merged with nobody pressing once every check has passed and GitHub's rules are met,
  for the person the run is for while they are in this Autopilot, as their own press would go, and
  Autopilot says so on it; anything else, anything in doubt and anything already waiting stays
  for a person.
- **Reviewers review inside it.** Whoever GitHub lists as a reviewer of a ticket's pull request
  opens the same ticket page as its person, and approves, asks for changes or comments there, in
  their own name on GitHub; their changes go to the agent too. The ticket's person asks for
  reviews from the same page, and Home lists the reviews waiting on each person. Who approves
  is GitHub's to say: its merge rules, and who it lists.
- **Works for a team.** People sign in with GitHub, as members of your organization: its
  owners are Autopilot's admins and everyone else a member, and roles change only in GitHub.
  Each person sees their own tickets and the unassigned ones; an admin can switch to Everyone
  or to one person. Autopilot links each person to their Linear account by matching their
  email and name on both sides, never by asking, and only an admin changes a link. Each person
  can save their own Claude token, so their runs use their own plan. Sign-in lets Autopilot act
  as each person on GitHub, kept in their own secret; Disconnect drops it. Settings, Team shows
  admins each person's plan, cost, open tickets and runs. The organization's settings and the
  skills are changed by admins only.
- **Shows where the time goes.** Insights has how many tickets shipped, the time from Send to
  merged, how often Codex approved the first time, the flow of tickets through each step, and
  who had the ball while a ticket waited. Home's numbers link to it. Admins also see a table by
  person.
- **Shows what it used.** On a Claude subscription, Usage shows the plan the way Claude Code's
  `/usage` does: the limits, how much is used and when it resets, and what used it. On an API
  key it shows cost. Codex shows what OpenAI charged once an admin adds an OpenAI admin key.
  Each person sees their own plan; admins see every plan, and each person's cost.
- **Works by skills, and the judge is never the author.** A skill says how a ticket is
  planned, written, tested and reviewed. Autopilot has a library of its own and also follows
  a repository's own skills. By default Codex reviews what Claude writes, and Autopilot never
  lets a model judge its own work. Settings, Skills sets the skills and reviewers per
  repository.
- **Takes skills from outside, read first.** A skill is added by its GitHub or skills.sh
  address. Before it can be added, Codex reads it, with no tool that can act, and says what in
  it reaches outside the repository. A newer version is shown with what changed; nothing moves
  by itself.
- **Finds security problems, and fixes them.** Scanners in the worker (Gitleaks, Trivy,
  Opengrep, zizmor) read each repository on a schedule or when asked, and its packages are
  matched against open vulnerability data (OSV, NVD, CISA's list of exploited vulnerabilities,
  EPSS). One press makes a ticket for a finding and has Autopilot fix it; it reads Fixed once
  a later scan no longer sees it. Findings can be filtered by state, and those sent to
  Autopilot leave the default list.
- **Alerts you in the browser** when Claude asks, when a run stops, when a ticket is ready to
  merge, when a review is asked of you or given on your ticket, and when a scan finds something
  critical.
- **Installs without changing its code.** Repositories, the Linear team and your production's
  addresses are settings, and it runs from the published images: `docker compose up` or
  `helm install`.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/run.png" alt="A run watched live: Claude Code's steps, and a question it asks"></td>
    <td width="50%"><img src="docs/screenshots/ticket.png" alt="A ticket's page: its pull requests, checks, Codex's verdict and the fix explained"></td>
  </tr>
  <tr>
    <td>A run, live. Claude Code asks before it plans.</td>
    <td>A ticket: pull requests, checks, Codex, and the fix explained.</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/development.png" alt="Development: every ticket and where each repository's part stands"></td>
    <td><img src="docs/screenshots/queue.png" alt="Development, Queue: each ticket a card, with a line from a ticket to each one that starts after it has merged"></td>
  </tr>
  <tr>
    <td>Development: every ticket, per repository.</td>
    <td>The Queue: what waits for what, drawn as a workflow.</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/home-people.png" alt="Home for an admin, with the person dropdown open: Me, Everyone, then each person"></td>
    <td><img src="docs/screenshots/team.png" alt="Settings, Team: each person's role, Linear account with Link or Change, plan, cost, open tickets and runs"></td>
  </tr>
  <tr>
    <td>For an admin: Me, Everyone, or one person.</td>
    <td>Settings, Team: roles from GitHub, Linear links, each person's numbers.</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/usage.png" alt="Usage: the Claude plan's weekly limit, the pace, and what used it"></td>
    <td><img src="docs/screenshots/usage-plans.png" alt="Usage on Everyone: one row per plan, the shared token and each person's own"></td>
  </tr>
  <tr>
    <td>Usage: the plan's limit, as Claude Code's /usage reads it.</td>
    <td>Usage for everyone: each plan in a row, with its cost.</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/security.png" alt="Security: open findings by severity, the trend, and each finding with its CVE"></td>
    <td><img src="docs/screenshots/finding.png" alt="A finding's page: where its fix stands, why it matters, the evidence and its details"></td>
  </tr>
  <tr>
    <td>Security: every repository's findings, most urgent first.</td>
    <td>A finding: its ticket and pull request, the evidence, the CVE's facts.</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/skills.png" alt="Settings, Skills: Autopilot's own skills, and skills imported from outside, one marked as reaching outside the repository and two with a newer version"></td>
    <td><img src="docs/screenshots/settings.png" alt="Settings, Connectors: the connections Autopilot runs on, each with Edit"></td>
  </tr>
  <tr>
    <td>Skills: Autopilot's own, and those from outside, read first.</td>
    <td>Settings: each connection's keys, entered here and kept encrypted.</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/insights.png" alt="Insights: tickets shipped, time from Send to merged, and who had the ball while tickets waited"></td>
    <td></td>
  </tr>
  <tr>
    <td>Insights: what shipped, and where the time went.</td>
    <td></td>
  </tr>
</table>

## How it works

```mermaid
flowchart LR
  T[Linear ticket] --> W[A container of its own<br/>runs Claude Code]
  W --> P[Pull request<br/>in the person's name]
  P --> R[Codex review]
  R --> E[Ticket page<br/>checks, verdict,<br/>the fix explained]
  E --> M[A person merges<br/>in their own name]
```

When a ticket gets the `autopilot` label, Linear calls Autopilot's API, or, with no webhook set
up, the API finds it within a minute. The API reads the ticket again from Linear and starts a
worker: a container of its own on Docker, or a Job on Kubernetes. The worker clones the
repository and runs Claude Code on the ticket as an unprivileged user with no keys to anything
else; on a person's ticket, with that person's Claude plan. It runs the
tests, telling new failures from those already on the default branch, has Claude explain the
fix, and pushes its branch; the API opens the pull request in the name of the ticket's person.
Codex reviews it, and the ticket's page puts
all of it in front of whoever merges. What Autopilot decided and did is kept in its own storage;
its notes on the ticket are a timeline for people, never read back. The longer account, with what
keeps a run safe, is in [docs/how-it-works.md](docs/how-it-works.md).

## Try the web app in a minute

The web app runs on made-up sample data, with no install and no keys:

```sh
pnpm install
cd apps/web
VITE_SAMPLE_DATA=1 pnpm dev
```

Open the address Vite prints and press **Sign in with GitHub**: with sample data that signs
you in as a sample admin, and nothing leaves the page. The live run of ticket ENG-918 asks
questions and waits for your answers. Add `?sample=member` to the address to see it as a
member instead.

## Prerequisites

Everything Autopilot needs outside its own web app. The [install guide](docs/install.md) goes
through it in order, and [Connect the services](docs/connectors.md) says, service by service,
what to press and where each value goes.

- **Somewhere to run it.** Docker with Compose 2.30 or newer and about 10 GB of disk for the
  images, or a Kubernetes cluster (1.27 or newer) with Helm 3.8 or newer, a default storage
  class, and room for a worker pod per run (1 CPU and 4 GB by default). The images are for
  amd64 and arm64.
- **A GitHub organization** to create the App in, the one that owns the repositories (an App
  made under a person's own account can be installed only on that account's repositories).
  Autopilot's setup page creates it
  ([Connect the services](docs/connectors.md#github-app) lists its permissions and why); you
  only press **Create GitHub App** and install it on the repositories Autopilot works on. That
  needs an account that may create GitHub Apps there (an owner, or an App manager).
- **A Linear API key**, and a team with a label `autopilot`. A Linear webhook is optional:
  without one, Autopilot looks for newly labelled tickets each minute.
- **A Claude token or an Anthropic API key**: `claude setup-token` on a Claude plan that
  includes Claude Code, or a key from the Claude Console. Autopilot's default model is Opus 5.6.
  On a Claude Enterprise plan an admin turns the 5.6 models on first, and an organization with
  zero data retention checks Anthropic's data retention requirements for Opus 5.6. **Test** in
  Settings, Connectors, tries that model. A model a lab releases later needs no new release of
  Autopilot: an admin adds it by its id in Settings, **Models**, after a quick check.
- **An OpenAI API key, optional**, for Codex's reviews of plans and pull requests.
- **HTTPS in front** for any address but `localhost`: browsers allow signing in and alerts on a
  secure address only. A reverse proxy, or the chart's ingress with TLS.
- **Merge rules, if you want any, on GitHub.** Autopilot has none of its own: it reads the rules
  set on GitHub (rulesets, read in full, and branch protection, through each pull request's
  state) and never merges past one. A private repository on GitHub Free cannot have rules.
  Nothing to set in Autopilot, and the App needs no more permissions for it.
- **Reviewers are whoever GitHub lists on the pull request**, asked or having reviewed. Nothing
  to set in Autopilot: a reviewer signs in as a member of the organization, and needs access to
  the repository on GitHub to review it. On GitHub Free a private repository may take only one
  asked reviewer at a time; when GitHub says so, Autopilot shows GitHub's words.

Nothing to set for people's sign-in: Autopilot keeps each person's GitHub permission from
sign-in in their own secret, under the people's secrets (encrypted on the data volume, or in
Secrets Manager on AWS), so that what they do from Autopilot is theirs on GitHub. After an
upgrade from 0.1.0, which kept none, each person signs in once more: until then Merge, Update
branch, a review and Ask for review offer **Sign in again** in their place, and their runs' pull
requests carry the App's name.

- **Write access to merge.** A merge or Update branch from Autopilot goes out in the name of the
  person who presses, so they need write access to the repository on GitHub; without it,
  Autopilot says GitHub does not let them merge there. With Merge automatically on, a merge goes
  out in the name of the person the run is for, only while they are in this Autopilot, and they
  need the same access; a run for nobody is never merged by itself. Where a person must
  look at every change, require a review in the repository's rules on GitHub. The pull requests a
  run opens carry the name of the person whose ticket it is. An install that cannot keep
  people's permission merges and opens pull requests in the App's name, as before.

Everything else is set later in Autopilot's Settings, by an admin, with no terminal:

- **Connectors**: replace any key, each checked with its service first, with Test and a way
  back; the Linear team; an optional OpenAI admin key, for what OpenAI charged.
- **Repositories**: the repositories Autopilot works on, up to 20. For each: its owner and
  name, a short name the pages use, what sort of code it holds, a title prefix that picks it
  at once if you want one (optional: without it a quick check finds the repository), its tests as Autopilot runs them before each pull request, and the paths a
  run may never change. A new install has none until you add them.
- **Agent tools**: MCP servers and their tokens, Figma's among them.
- **Models**: the Claude models a ticket can be sent with. An admin adds one by its id;
  Autopilot checks it in a worker, then offers it in the pickers.
- **Runs**: how many may go at once, with no limit by default; and the card Automatic, with three
  switches, all off by default: Approve plans automatically, Take Claude's recommended answers,
  and Merge automatically.
- **Skills**: each repository's skills and reviewers, and skills from outside.
- **Security**: when scans run, tickets made by themselves, and the sources.
- **Team**: who has signed in, their role as GitHub has it, and the Linear account each is
  linked to. Admins change a link here; roles change only in GitHub.
- **Your account**: each person's own Claude token, and whether Autopilot acts as them on
  GitHub (Disconnect). Every person may set their own.

## Status

Autopilot is used by one small team, on its backend, mobile and web repositories. Another
team can install it with the guide and change no code: the repositories are a setting.

Solid today: the run itself (sessions with questions and plan approval, resume after a lost
worker or a usage limit), the guardrails, the review, skills, Security, Usage, Insights and the
web app. The newest parts are the Queue and Let Autopilot decide, the three Automatic switches,
Models, a run's lookups and reads beyond its repository, and a ticket's pictures and files: they
have tests, and have seen little real use yet. Environments and Releases know an ECS service,
Amplify and an iOS delivery workflow, the shapes the first team uses.

## Working on it

Needs Node 22.12 or newer (`.nvmrc` says 24) and pnpm 10.

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

`pnpm test` runs whole worker runs against a git remote on disk, with small scripts standing
in for Claude Code and Codex. CI runs the worker's tests again inside the worker image, where
the agent and the reviewer are separate users.

| Path | What it is |
|---|---|
| `apps/api` | The API: Linear's webhook, the tick, the web app's API, the runner |
| `apps/worker` | The worker: its runner, its image, its rules for Claude Code |
| `apps/web` | The web app (React). Sample data in `src/sample` |
| `packages/core` | Rules both sides share: signatures, run tokens, branch names, protected paths |
| `packages/connectors` | Linear and GitHub clients, and the runners: Docker, Kubernetes, AWS |
| `skills` | Autopilot's own skills, with their reviewers' rubrics |
| `docs` | How it works, sessions, routing, alerts, the web app's design brief, the install guide, connecting the services |
| `docker-compose.yml`, `deploy/helm/autopilot` | The two ways to run it: Docker Compose, and the Helm chart |
| `.github/workflows/release.yml` | A release: the images and the chart, published to GitHub's container registry |

Start with [docs/how-it-works.md](docs/how-it-works.md), [docs/sessions.md](docs/sessions.md)
and [docs/routing.md](docs/routing.md). The web app's rules for layout and words are in
[docs/design/README.md](docs/design/README.md). A coding agent working on the code starts from
[AGENTS.md](AGENTS.md).

## Contributing

[Issues](https://github.com/skill-hub-xyz/autopilot-oss/issues) and pull requests are welcome.
[CONTRIBUTING.md](CONTRIBUTING.md) says how to set up, what the checks are and how a change gets
in. Everyone taking part follows the
[code of conduct](CODE_OF_CONDUCT.md).

## Security

Please report a vulnerability privately, as [SECURITY.md](SECURITY.md) describes, and not in
a public issue.

## Licence

The code is MIT: see [LICENSE](LICENSE). The SkillHub name and logo are SkillHub's and are not
covered by the licence.

---

Developed by [SkillHub](https://skill-hub.xyz/?utm_source=github&utm_medium=readme). Transforming how the world learns.
