# Notes for coding agents

Autopilot takes a Linear ticket, has Claude Code do the work in a container of its own, opens
the pull request, has Codex review it, explains the change, and lets a person merge from one web
app. It runs with Docker Compose or Helm. The [README](README.md) says more.

## Installing Autopilot for a new organization

Follow [docs/install.md](docs/install.md), with the owner, from its "Rules for the agent" on.
In short: it installs with `docker compose up -d` from the published compose file, or `helm
install` from the published chart; ask for every input it lists before step 1; stop at each step
marked Owner and wait; check each step before the next; never ask for, print or read a secret
(the owner reads the setup code and types every key into Autopilot's setup page or Settings);
delete no volume, volume claim or key without the owner's yes. Where each service's keys come
from, and where in Settings they go, is in [docs/connectors.md](docs/connectors.md).

## Developing

Node 22.12 or newer and pnpm 10. Run the three checks from the repository root; all three must
pass before a change is done:

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

The tests need no network and no accounts. To see the web app on made-up data:
`cd apps/web && VITE_SAMPLE_DATA=1 pnpm dev`.

| Path | What it is |
|---|---|
| `apps/api` | The API: Linear's webhook, the tick, the web app's API, and the runner that starts workers |
| `apps/worker` | The container that works a ticket: its runner, its image, its rules for Claude Code |
| `apps/web` | The web app (React). Sample data in `src/sample` |
| `packages/core`, `packages/connectors` | Shared rules; the Linear and GitHub clients, and the Docker, Kubernetes and AWS runners |
| `skills` | Autopilot's own skills |
| `docs` | How it works, sessions, routing, the install guide; `docs/design/README.md` rules the screens and their words |
| `docker-compose.yml`, `deploy/helm/autopilot` | The two ways to run it. Their default version is the release's, kept equal in both |
| `.github/workflows/release.yml` | A release: the images (amd64 and arm64) and the chart, to GitHub's container registry |

- Keep the code generic: nothing about one team's repositories, people or addresses, and no
  real names, emails, tokens or account ids in code, tests, sample data or pictures.
- Anything a change needs outside Autopilot's own web app (a setting of the compose file or the
  chart, a GitHub App permission, a step in Linear) goes, in the same change, into the README's
  Prerequisites and `docs/install.md`.
- [CONTRIBUTING.md](CONTRIBUTING.md) has the rest: code style, words on screen, how a change
  gets in.
