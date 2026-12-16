# Security

## Reporting a vulnerability

Please report it privately, through GitHub's private vulnerability reporting: on the
repository's **Security** tab, choose
[**Report a vulnerability**](https://github.com/skill-hub-xyz/autopilot-oss/security/advisories/new). Do not open a public
issue or pull request for it.

Say what is affected, how to reproduce it, and what an attacker could do with it. You will
get an answer through the same advisory, and credit in it once it is fixed, if you want it.

## What is in scope

The code in this repository: the control function (`apps/api`), the worker and its image
(`apps/worker`), the web app (`apps/web`) and the shared packages. Of most interest are ways
for a ticket, a repository or a pull request to make the agent act outside its rules, reach a
credential, or push where it should not. [docs/how-it-works.md](docs/how-it-works.md) lists
what a run is meant to keep to.

Problems in Claude Code, Codex, GitHub, Linear or AWS themselves belong with those projects.
