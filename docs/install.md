# Installing Autopilot

This guide installs Autopilot from nothing to a first pull request, in one of two ways:

- **Docker Compose**, on one machine: the web app, the API, and each run in a container of its
  own, started through the Docker socket.
- **Helm**, into one namespace of a Kubernetes cluster: the web app, the API, a volume claim for
  its data, and each run as a Job the API makes there.

Both run the images and the chart each release publishes to GitHub's container registry. It is
written for a coding agent working with the person installing it, the owner, and reads the same
for a person doing it by hand. What each part needs is in the README's
[Prerequisites](../README.md#prerequisites); where each key comes from, in
[Connect the services](connectors.md).

## With a coding agent

Start Claude Code or Codex CLI in a fresh clone of this repository:

```sh
git clone https://github.com/skill-hub-xyz/autopilot-oss.git autopilot
cd autopilot
claude                                                          # Claude Code
codex --sandbox workspace-write --ask-for-approval on-request   # or Codex CLI
```

Claude Code asks before it runs a command or changes a file. Codex, started so, changes files
and runs commands inside the clone, and asks first for anything that needs the network or
writes outside it. Keep both that way for the install. Then give the agent this, the same
prompt as the README's:

```text
Install Autopilot by following docs/install.md in this repository.

- Before step 1, ask me for every input the guide lists, and say back the values you will use.
- Stop at every step marked Owner: tell me what I will see and what to press, then wait for me.
- Check each step as the guide says before the next. If a check fails, stop and tell me in
  plain words what failed and what it needs.
- Never ask me to paste a secret into this chat, and never print or read one. I type secret
  values myself, in Autopilot's setup page and Settings.
```

Both agents read [AGENTS.md](../AGENTS.md) too (Claude Code through `CLAUDE.md`), which sends
them here.

## Rules for the agent

- **Ask for every input below before step 1**, and say back the values you will use.
- **Never see a secret.** Do not print one, write one to a file, put one on a command line, or
  ask the owner to paste one into the chat. Every key is typed by the owner into Autopilot's
  setup page or Settings, in their browser. The setup code is the owner's too: they read it from
  the API's log in their own terminal. Never read the install's key: `.env`'s
  `AUTOPILOT_SECRET_KEY`, the file `.secret-key` on the data volume, or the Secret
  `autopilot-key`. Leave any `.pem` or `.env` file alone once it is written.
- **Touch only what is Autopilot's.** On a machine with other containers, or a cluster with
  other namespaces, change nothing this guide does not name. Install nothing on the machine
  without the owner's yes.
- **Nothing that deletes data without the owner's yes**: `docker compose down -v`,
  `helm uninstall`, deleting a volume, a volume claim or the key.
- **Check each step** as it says before going on. When a check fails, stop and say in plain
  words what failed and what it needs.
- **Steps marked Owner** need the owner's own accounts or browser. Tell them what they will see
  and what to press, then wait for them.

## What to ask the owner first

| Input | For example | Notes |
|---|---|---|
| Where it runs | This machine, with Docker | Or a Kubernetes cluster and a namespace, such as `autopilot` |
| The address people open | `http://localhost:8080` | Or a name of its own, such as `https://autopilot.example.com`, with HTTPS in front: a reverse proxy, or the chart's ingress with TLS. Sign-in works on `localhost` or HTTPS only |
| The version | The newest release | The compose file and the chart each name the version they were published with |
| GitHub organization | `acme` | The one that owns the repositories: setup creates the App there. The owner needs to be allowed to create GitHub Apps there (an owner, or an App manager). Only when the repositories are a person's own is the App made under that account: it can then be installed on nothing else |
| The repositories Autopilot works on | `acme/api`, `acme/app`, `acme/site` | Up to 20. The App is installed on them at setup; the owner describes each in Settings, Repositories (step 6) |
| Who may sign in first, optional | GitHub account numbers | `WEB_ADMIN_IDS`: always admins. Without it, whoever finishes setup is the first admin. `gh api users/LOGIN --jq .id` gives a number |
| Linear team | `ENG` | The letters in front of the team's ticket numbers |
| On Kubernetes | | A storage class for the data's claim if the cluster has no default one; an ingress class and a TLS Secret for an address of its own; a ReadWriteMany storage class if run saves are wanted ([Run saves on Kubernetes](#run-saves-on-kubernetes)) |

The owner also needs, ready to type at setup: a Linear API key, a Claude token (`claude
setup-token`) or an Anthropic API key, and, for Codex's reviews, an OpenAI API key. Autopilot's
default model is Opus 5.6. Tell the owner: on a Claude Enterprise plan an admin turns the 5.6
models on first, and an organization with zero data retention checks Anthropic's data retention
requirements for Opus 5.6. **Test** in Settings, Connectors, tries that model. A newer model is
added later by an admin in Settings, Models, after a quick check: nothing to install or deploy.
[Connect the services](connectors.md) says where each comes from.

On this machine: Docker with Compose 2.30 or newer and `curl`; or, for a cluster, `kubectl`
signed in to it and Helm 3.8 or newer. Nothing else: the images are pulled, not built.

Where workers' outbound traffic is limited, allow `uploads.linear.app` over HTTPS, from which a
coding run's worker downloads its ticket's pictures and files; when it cannot be reached, the run
goes on with the ticket's text and says what it could not fetch.

## Steps with Docker Compose

### 1. Check Docker

```sh
docker compose version
docker info --format '{{.OSType}}/{{.Architecture}}'
```

**Check:** Compose says 2.30 or newer, and the machine is `linux/x86_64` or `linux/aarch64`
(Docker Desktop on a Mac or Windows answers `linux` too). About 10 GB of disk is free for the
images.

### 2. Fetch the compose file and the settings

In a folder of its own:

```sh
mkdir autopilot && cd autopilot
curl -fsSLO https://raw.githubusercontent.com/skill-hub-xyz/autopilot-oss/main/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/skill-hub-xyz/autopilot-oss/main/.env.example -o .env
```

For a release other than the newest, put its tag in place of `main`, such as `v0.1.0`. Then set,
in `.env`, what the inputs changed; every setting is listed there with its default:

- `AUTOPILOT_URL`: the address people open, when it is not `http://localhost:8080`.
- `AUTOPILOT_PORT`: the port on this machine, when it is not 8080.
- `WEB_ADMIN_IDS` and `LINEAR_TEAM_KEY`, optional.
- `DOCKER_SOCKET`, for rootless Docker or a socket elsewhere.

`AUTOPILOT_SECRET_KEY` stays empty: Autopilot makes its key at the first start and keeps it on
its data volume ([Where data and secrets live](#where-data-and-secrets-live)).

**Check:** `docker compose config --quiet` prints nothing.

### 3. Start it

```sh
docker compose up -d
```

The first start pulls the three images; the worker's is the large one. The `worker` service
only pulls it, and exits.

**Check:** `docker compose ps` shows `api` and `web` running and healthy, and

```sh
curl -s http://localhost:8080/health
```

answers `{"ok":true,...}` (with `AUTOPILOT_PORT`'s port, if set).

Then go on with [Set it up](#set-it-up). The setup code is read with:

```sh
docker compose logs api | grep "Autopilot is not set up yet"
```

### The Docker socket

The `api` service is given the Docker socket (`/var/run/docker.sock`, or `DOCKER_SOCKET`).
Through it, it starts each run's worker as a container on the install's network, stops it when
asked, reads its log, and removes it when it ends. Whatever holds the socket can start any
container on the machine, so it is as good as root there. Only `api` has it, and nothing
reaches `api` from outside but through the web app's own paths. The workers have no socket.

## Steps with Helm

### 1. Check the cluster

```sh
kubectl version
helm version
kubectl auth can-i create deployments -n autopilot
kubectl auth can-i create roles -n autopilot
kubectl auth can-i patch jobs -n autopilot
kubectl auth can-i create secrets -n autopilot
kubectl get storageclass
```

**Check:** Kubernetes is 1.27 or newer and Helm 3.8 or newer; every `can-i` says yes; a storage
class is marked `(default)`, or the owner named one. The nodes may be amd64 or arm64. The last
two are rights the chart's Role gives the API, and Kubernetes lets someone grant only rights they
hold.

### 2. Settings, in a values file

Every setting, with its default, is in the chart's `values.yaml`
([in this repository](../deploy/helm/autopilot/values.yaml), or `helm show values
oci://ghcr.io/skill-hub-xyz/charts/autopilot`). Only what the inputs change goes in a file of
the owner's, such as `autopilot-values.yaml`. None of it is a secret. For example, with an
address of its own:

```yaml
ingress:
  enabled: true
  className: nginx
  host: autopilot.example.com
  tls:
    enabled: true
api:
  extraEnv:
    - name: LINEAR_TEAM_KEY
      value: ENG
    - name: WEB_ADMIN_IDS
      value: "1234567"
```

`url` sets the address outright, when something else than the chart's ingress is in front.

### 3. Install it

```sh
helm install autopilot oci://ghcr.io/skill-hub-xyz/charts/autopilot \
  -n autopilot --create-namespace -f autopilot-values.yaml
```

(`--version 0.1.0` installs a given release; leave out `-f` when no setting changed.)

**Check:** this ends, and both pods are ready:

```sh
kubectl -n autopilot rollout status deployment/autopilot-api deployment/autopilot-web
```

### 4. Open it

Without an ingress, forward the web app's port, and open <http://localhost:8080>:

```sh
kubectl -n autopilot port-forward service/autopilot-web 8080:8080
```

With the ingress, open its address. Then go on with [Set it up](#set-it-up). The setup code is
read with:

```sh
kubectl -n autopilot logs deployment/autopilot-api | grep "Autopilot is not set up yet"
```

### Run saves on Kubernetes

Run saves are **off by default**: most clusters have no volume that several pods can write at
once. With them off, everything works, and a run whose worker is lost (its node gone, out of
memory) starts its work again. With them on, each run saves its work as it goes on a shared
volume, and a run whose worker is lost goes on from where it was, on any node.

To turn them on, the cluster needs a storage class that offers ReadWriteMany (Amazon EFS, Google
Filestore, Azure Files, NFS, CephFS, Longhorn and the like). Add it to the values file, then
upgrade as in [Upgrading](#upgrading):

```yaml
saves:
  enabled: true
  storageClass: CLASS
```

**Check:** **Runners, Test the runner** shows **Saves disk** done: "Writable at
/mnt/autopilot".

## Set it up

### 5. Owner: first-run setup

1. The API prints one line when it starts with no GitHub App: `Autopilot is not set up yet. Open
   <address>/setup and enter <code>`. The owner reads it in their own terminal, not through the
   agent, with the command of step 3 (Compose) or step 4 (Helm).
2. The owner opens the address: it shows the setup page. They enter the code, then go down its
   list ([Connect the services](connectors.md#github-app) has each step): the address, **Create
   the GitHub App** (under **Who owns the App**, **An organization** with the organization's
   name from the inputs; GitHub shows the App; **Create GitHub App** there), **Install the App on
   your repositories** (GitHub's install page lists only the account the App was made under), **Sign in with GitHub** (the owner becomes the first admin), Linear,
   Claude, Codex (optional), and **Finish setup**. Home opens. "No access" means another
   account signed in; the page says which. An App made under the wrong account cannot be
   moved: the owner deletes it on GitHub, and Autopilot is removed with its data ([Stopping and
   removing](#stopping-and-removing), only with the owner's yes) and installed again.
3. The App comes without two things, which GitHub does not allow in an App made this way:
   - **Its webhook** is on only when the address is public and https; elsewhere Autopilot needs
     none from GitHub.
   - **The Email addresses permission**, which matches people to their Linear account by their
     verified email. Setup links to the App's permissions page: **Account permissions**, Email
     addresses, Read-only, **Save changes**. Without it, people are matched by name and public
     email.
4. In **Settings**, **Connectors**: Linear and GitHub say they are connected, and the card
   **Docker** or **Kubernetes** says where workers run. On **Claude**, and on **Codex** if set,
   the owner presses **Test**: each says **Proven in a worker** within a minute or two, or what
   failed.
5. In **Settings**, **Team**: the owner, and the organization's members with their roles. An
   amber line there means the App cannot read the members yet, and says what to press in
   GitHub.

**Check:** the owner says what they see.

### 6. Owner: test the runner, and the repositories

1. **Runners**, **Test the runner**. One worker starts, and each step turns green: it reached
   Autopilot, its saves (or a note that they are off), Autopilot's files, its tools, and it
   ended and was removed. Claude's token shows as a note until it is saved.
2. Finishing setup lists, in **Settings**, **Repositories**, each repository the App is
   installed on, as "other", with a short name from its own. There the owner edits each, and
   presses **Add repository** for any other Autopilot works on (the App must be installed on
   it):
   - **Repository**: `owner/name`, and a **Short name** the pages call it by, such as `api`.
   - **What it holds**: backend, mobile app, web app or other. Mobile and web apps get
     screenshots of what changed, and their tickets can wait on a Figma design.
   - **Title prefix**, optional: a ticket whose title begins with it, such as `[BE]`, goes to
     this repository alone. Without one, a planning run reads the code and picks.
   - **Its tests**: none, an npm command and its install (Jest), or Go's flags; the minutes
     they may take; the folder of a database's migrations, if the tests need Postgres.
   - **Protected paths**: one to a line, the files a run must never change, such as deploy and
     infrastructure files. Autopilot's own list (CI workflows, secrets, lockfiles) applies to
     every repository besides.

**Check:** the runner test passed, the list shows each repository, and Home's GitHub line says
"N repositories".

### 7. The first run

1. The owner writes a small ticket in the team: a clear title, a description, and what done
   means ("Done when …"), for example a typo to fix in a README.
2. On Home, under **Backlog**, presses **Send** on it, then **Start run**. Adding the
   `autopilot` label in Linear does the same, within a minute.

**Check:** within a minute the ticket in Linear says "Autopilot started on this ticket", and its
page in Autopilot shows Claude's steps. Some minutes later the ticket's page has a pull request,
Codex's verdict and the fix explained. The owner merges it there, or closes it.

Autopilot is installed. The Settings that are left are the owner's, in the web app: agent tools,
skills, security, Models (an admin adds a Claude model by its id; Autopilot checks it in a
worker, then offers it in the pickers) and Runs (how many go at once, and the card Automatic:
Approve plans automatically, Take Claude's recommended answers and Merge automatically, all off
by default). Figma, for tickets that link a design, and other MCP servers are in [Connect the
services](connectors.md#figma). Linear's webhook, for an address Linear can reach, is in
[Connect the services](connectors.md#linear).

## Where data and secrets live

- **Docker Compose:** in two volumes. `autopilot-data` holds Autopilot's files (settings,
  explanations, findings, the runs' records, the work handed over and not done yet, such as a
  ticket's start, which a restart takes up again), the workers' logs, its secrets (every key typed at
  setup or in Settings, encrypted with AES-256-GCM), and the key they are encrypted with,
  `.secret-key`, made at the first start unless `AUTOPILOT_SECRET_KEY` is set. `autopilot-saves`
  holds the runs' saves, the work of runs that are going.
- **Kubernetes:** the same files on the volume claim `autopilot-data`, mounted by the API alone,
  and the key in the Secret `autopilot-key`, which the chart makes at install and keeps on every
  upgrade. With saves on, the runs' saves are on the claim `autopilot-saves`. The keys a run
  needs (the Claude token, the Codex key, the MCP servers' tokens, the run's own token) are in a
  Secret of its own, named as its Job, which the Job reads by reference and Kubernetes removes
  with the Job: the Job and its pod hold none of them, so someone who may only view the
  namespace's Jobs and pods cannot read them. The API may create a Secret, never read one.
- **Each person's GitHub permission**, from their sign-in, is one more of those secrets
  (`autopilot/people/github/<GitHub id>`), so that what they do from Autopilot is theirs on
  GitHub. Nothing to set or press for it; it is dropped on sign-out, Disconnect in Settings,
  Your account, or 30 days without a sign-in.
- **Nothing is kept anywhere else.** No service's key goes in `.env` or the chart's values,
  and none is sent back to the browser but its last four characters.

Without the key the secrets cannot be read: keep the key with the data, in every backup.

## Backups

What to keep is the data and the key; the saves are only for runs going. Back up when no run is
going, or accept that a run going finishes after the copy was made.

- **Docker Compose**, while it runs:

  ```sh
  docker compose exec -T api tar cf - -C /data . > autopilot-data-$(date +%F).tar
  ```

  The archive holds the key (`.secret-key`) unless `AUTOPILOT_SECRET_KEY` is set, in which case
  that value is kept apart, by the owner. To put it back on a new machine, before its first
  start: `docker compose run --rm --no-deps -T api tar xf - -C /data < autopilot-data-DATE.tar`,
  then `docker compose up -d`.
- **Kubernetes:** a snapshot of the claim `autopilot-data` where the storage class takes
  them, or:

  ```sh
  kubectl -n autopilot exec deployment/autopilot-api -- tar cf - -C /data . > autopilot-data-$(date +%F).tar
  ```

  **Owner**, in their own terminal: keep a copy of the Secret `autopilot-key` with it (`kubectl
  -n autopilot get secret autopilot-key -o yaml`), somewhere as safe as the keys it protects.

## Upgrading

A run that is going goes on by itself: no run needs to be started again by hand.

- **Docker Compose:** fetch the newer release's `docker-compose.yml` (step 2, with its tag or
  `main`), or set `AUTOPILOT_VERSION` in `.env` to its version, then:

  ```sh
  docker compose pull
  docker compose up -d
  ```

  `.env` and both volumes are kept. Compose stops the API to replace it, and the API stops the
  runs going first, as Autopilot's own stop and not a person's Stop: each starts again by itself
  once the new API is up, from its saves. What was handed to the API and not done yet, such as a
  ticket labelled a moment before, is kept on `autopilot-data` and done after the start.

  From 0.1.0, fetch the newer `docker-compose.yml` first: the runs going then carry on in their
  workers while the API is replaced. With only `AUTOPILOT_VERSION` changed, 0.1.0's own
  `docker-compose.yml` has 0.1.0 stop each run as a person's Stop: those runs stop for good, and
  **Try again** on each ticket starts them anew.
- **Kubernetes**, with the same values file as the install:

  ```sh
  helm upgrade autopilot oci://ghcr.io/skill-hub-xyz/charts/autopilot -n autopilot -f autopilot-values.yaml
  ```

  (`--version` for a given release, such as the one installed, for a change of settings only.)
  The key is kept on every upgrade. Nothing stops a run's Job when the API's pod is replaced: the
  runs going carry on in their workers, with the image they started with.

  From 0.1.0, whoever runs `helm upgrade` needs `patch` on Jobs and `create` on Secrets in the
  namespace (the last two checks of [step 1](#1-check-the-cluster)): the chart's Role gives them
  to the API, and Kubernetes lets someone grant only rights they hold.

From 0.1.0, either way:

- **Each person signs in once more.** 0.1.0 kept no one's GitHub permission; merges, reviews,
  Update branch and Ask for review go out in each person's own name. Until a person who
  signed in before the upgrade signs in again, those buttons offer **Sign in again** in their
  place, and their runs' pull requests carry the App's name.
- **Workers download from `uploads.linear.app`** over HTTPS, a ticket's pictures and files. Where
  workers' outbound traffic is limited, allow that host; when it cannot be reached, a run goes on
  with the ticket's text and says what it could not fetch.

**Check:** `/health` answers with the new version as its `build`, and Runners, Test the runner
passes.

## Stopping and removing

- **Docker Compose:** `docker compose down` (and `docker compose stop`) first stops the runs
  still going, as Autopilot's own stop and not a person's Stop, then stops Autopilot, and keeps
  both volumes; `docker compose up -d` starts it again as it was, and each of those runs starts
  again by itself, from its saves. `docker compose down -v` deletes both volumes too, and the saved secrets with them:
  only with the owner's yes.
- **Kubernetes:** `helm uninstall autopilot -n autopilot` removes everything but the data's
  volume claim and its key, on purpose: installing again under the same name finds everything
  as it was. Runs still going are Jobs the API made, not the release's: stop them first, in the
  web app, or with `kubectl -n autopilot delete jobs -l autopilot.install=autopilot` (each run's
  Secret goes with its Job). To delete
  the data and the key too, only with the owner's yes:

  ```sh
  kubectl -n autopilot delete pvc/autopilot-data secret/autopilot-key
  ```

  (`persistence.keep=false` at install has `helm uninstall` remove them itself.)
- **Owner, outside Autopilot:** delete the GitHub App (on its page, **Advanced**, **Delete
  GitHub App**); in Linear, delete the webhook if one was made, the API key and the label; revoke
  the OpenAI key and the Claude token.

## Later

- **Merge rules** are set on GitHub, by an owner or admin of the repository: rulesets (read in
  full) or branch protection (read through each pull request's state). Autopilot has none of its
  own, reads them before every merge and never merges past one; the ticket's page says what each
  pull request still needs. A private repository on GitHub Free cannot have rules. Nothing to set
  in Autopilot, and no App permission to add.
- **Who may merge**: a merge or Update branch from Autopilot goes out in the name of the person
  who presses, so they need write access to the repository on GitHub, given there. With Settings,
  Runs' Merge automatically on (off by default), a merge Autopilot makes by itself goes out for
  the person the run is for, only while they are in this Autopilot, as their own press would go
  (they need the same access; a run for nobody is never merged by itself), and the App's own
  account says so in a comment on the pull request. Codex's approval then stands in for a
  person's look, taken from Autopilot's own record of the review, never from a comment alone
  (anyone who can write to the repository can edit those); anything in doubt waits for a person.
  Where a person must look at every change, require a review in that repository's rules on
  GitHub. The pull requests a run opens
  carry the name of the person whose ticket it is. Where the install cannot keep people's
  permission, merges and pull requests go in the App's name, as before. No App permission to add.
- **Reviewers** are whoever GitHub lists on a ticket's pull request, asked to review or having
  reviewed; they open the ticket in Autopilot and review it there, in their own name. Nothing to
  set: each signs in as a member of the organization and needs access to the repository on
  GitHub (asked teams are read with the Members permission the App already has). On GitHub Free a
  private repository may take only one asked reviewer at a time; when GitHub says so, Autopilot
  shows GitHub's words.
- **Keys**: Settings, Connectors ([Connect the services](connectors.md) says where each one
  comes from). The Claude token lasts a year: make a new one with `claude setup-token` and
  replace it there. Each person's own token is theirs to replace, in Settings, Your account.
- **Who may sign in**: the organization's members, as GitHub has them: add or remove people
  there, and make admins by making them owners. Autopilot reads it every minute. The accounts
  that always come in, as admins, are `WEB_ADMIN_IDS` (`.env`, or the chart's `api.extraEnv`).
- **An App made before the Members and Email addresses permissions**: on the App's page,
  **Permissions & events**, set **Organization permissions**, Members, to Read-only and
  **Account permissions**, Email addresses, to Read-only, and press **Save changes**. Then an
  owner of the organization opens its **Settings**, **GitHub Apps**, **Configure** beside the
  App, and presses **Review request**, then **Accept new permissions**. Until then only
  `WEB_ADMIN_IDS` sign in. Each person authorizes the email permission at their next sign-in.
- **Each person's Linear account** is linked by Autopilot itself, from what GitHub and Linear say
  of them (verified email, public email, full name, login); nobody picks their own. Whoever it
  cannot match is listed first in Settings, Team, where an admin links them. Give people a full
  name on both GitHub and Linear, or the Email addresses permission, and most need nothing.
