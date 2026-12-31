# Contributing

Thank you for taking the time. Autopilot is small, and a short, focused pull request is the
easiest to take in.

## Set up

You need Node 22.12 or newer (`.nvmrc` says 24) and pnpm 10.

```sh
pnpm install
```

To see the web app without an install or any keys, on made-up sample data:

```sh
cd apps/web
VITE_SAMPLE_DATA=1 pnpm dev
```

## The checks

Run all three from the repository root before you open a pull request. CI runs the same, and
then runs the worker's tests again inside the worker image.

```sh
pnpm typecheck
pnpm test
pnpm build
```

The tests need no network and no accounts: a whole worker run is tried against a git remote
on disk, with small scripts standing in for Claude Code and Codex. Add or change a test with
every change in behaviour.

## Code

- TypeScript, strict, ES modules. No new dependency without a reason given in the pull
  request.
- A comment says why, in plain sentences, where the code alone does not.
- Nothing secret in code, tests or fixtures. Tests use made-up values, and sample data uses
  made-up names and `example.com` addresses.
- The web app has rules of its own, checked by `apps/web/test/node/rules.test.ts`: colours
  and sizes only in `styles/tokens.css`, one `fetch` in `api/client.ts`, status as a dot plus
  words and never colour alone. The full list is in
  [docs/design/README.md](docs/design/README.md).

## Words on screen

Plain and specific. Say what happened and what the person can do, in short sentences:
"Codex approved", "Waiting for your answer", "The fix was not explained" and why. A value
that cannot be read is said to be unknown; nothing is made up. No jargon a person who
merges code would not use.

## How a change gets in

1. Open an [issue](https://github.com/skill-hub-xyz/autopilot-oss/issues) first for anything larger than a
   fix, so the approach can be agreed.
2. Fork [the repository](https://github.com/skill-hub-xyz/autopilot-oss) on GitHub and clone your fork. Branch
   from `main` (`git switch -c fix/what-it-fixes`), make the change, and run the three checks.
3. Push the branch to your fork and open a pull request against `main` here. Say what
   changed and why, and how you checked it; the template lists the rest. A change to
   a screen includes a screenshot taken on sample data. A change that needs anything outside
   Autopilot's own web app (a setting of the compose file or the chart, a GitHub App permission,
   a step in Linear) adds it, in the same pull request, to the README's Prerequisites and to
   [docs/install.md](docs/install.md).
4. CI runs the three checks on the pull request, and the worker's tests inside its image. It
   needs no secrets and no cloud account, so it runs the same on a fork. It must pass.
5. A maintainer reviews it, and a maintainer merges it once CI is green and the review is
   done.

## Releasing

For maintainers, and for a fork that publishes releases of its own. The Release workflow
(`.github/workflows/release.yml`) makes a release from a pushed tag, once `docker-compose.yml`
and the chart (`deploy/helm/autopilot/Chart.yaml`) already name its version:

```sh
git tag v0.2.0 && git push origin v0.2.0
```

It publishes the images and the chart to GitHub's container registry under the repository's
owner, pulls each of them signed out, as anyone would, and only then makes the GitHub release
with its install commands.

**Once, at a repository's first release (a fork's too):** GitHub makes every new package
private, even when its repository is public, and its API has no call to change that. The
release then stops before the GitHub release, naming each package nobody can pull. For each
of the four, `autopilot-web`, `autopilot-api`, `autopilot-worker` and `charts/autopilot`,
open it in the owner's **Packages**, then **Package settings**, **Danger Zone**, **Change
visibility**, **Public**, and type its name to confirm. A public package cannot be made private
again. Then re-run the release's failed jobs (the workflow run's page, **Re-run jobs**): the
check passes and the GitHub release is made. Later releases add versions to the same packages,
which stay public.

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

Security problems are not for issues or pull requests: see [SECURITY.md](SECURITY.md).
