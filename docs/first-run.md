# Home before the first run

Home has something to show from the first sign-in, before any ticket carries the label. It
needs no new access and no AI: everything below is read with what Autopilot already holds,
and judged by fixed rules.

## What Home shows

| Region | What it is |
|---|---|
| Setup | One line, "Setup: N of 6 connected". Opened, each connection with its state and what it unlocks. Gone once all six are connected |
| Needs you | As before: the decisions that wait on a person |
| Three numbers | Open tickets of team `ENG`, how many are ready for Autopilot, open pull requests across the repositories in Settings |
| Start here | The best ready ticket, with Send. With none ready, the gap most tickets share |
| With Autopilot | The tickets that carry the label, with the pipeline strip. Shown once one is in flight |
| Backlog | Every open ticket without the label: its readiness, the reason, and Send for a ready one |
| Repo readiness | Four checks per repository, each with what was found |
| Activity | Autopilot's runs and the pull requests people merged, with the count of the last 30 days |

The header says how old the data is: that of its oldest source. Home asks again every
minute while the page is in view, and at once when a tab that sat in the background for a
minute is looked at. A failed refresh keeps the last answer on screen and says so.

## Readiness

Each open ticket gets one of three marks. The rules run in this order; the first that
matches gives the mark and the reason.

| Mark | Reason | When |
|---|---|---|
| Not suitable | In progress in Linear | Its state is a started one |
| Not suitable | Split into N tickets | It has sub-tickets |
| Not suitable | Infrastructure work | Its title names infrastructure: IaC, Terraform, IAM, VPC, WAF, load balancer, DNS, CloudFront, TLS, RDS, S3 bucket, secrets, redeploy |
| Needs input | No description | The description is empty |
| Needs input | Asks a question | The title is a question, or starts with investigate, explore, research, spike, decide, figure out, look into, evaluate or discuss |
| Needs input | Too short to act on | Under 150 characters |
| Needs input | Too long for one run | Over 6,000 characters |
| Needs input | Many tasks: split it | More than 15 list items or table rows |
| Needs input | No acceptance criteria | Nothing says when it is done: no "acceptance criteria", "done when", "definition of done", "expected result" or "success criteria", and no checkbox list |
| Ready | Has acceptance criteria | None of the above |

Start here picks among the ready ones by Linear's priority: urgent first, no priority last,
and the most recently changed on a tie.

IaC stays out of Autopilot, so infrastructure tickets are never ready.

## Send

Send puts the `autopilot` label on the ticket, as a person would in Linear. That starts a
run at once, the same way. It takes two presses: Send opens the ticket's live run screen,
whose Send sheet says what the run will do, and Start run there sends it.

- The team's own `autopilot` label is used, or the workspace's when the team has none.
- The label is added with Autopilot's Linear key, so Linear shows the key's owner as the
  one who added it.
- A ticket that has the label already is left as it is, and Home says so.
- Refused: a ticket of another team, one that does not exist, one that is closed
  (completed, cancelled or a duplicate), and a team with no label at all. Home says which.
- Only admins can sign in, so only admins can send.

## Repo readiness

Read from each repository's file list and its workflow files, with a token that can only
read contents. Reused for 10 minutes; a repository that could not be read is tried again
after a minute and keeps its last checks meanwhile.

| Check | Passes when |
|---|---|
| PR checks | A workflow's trigger (`on:`) names `pull_request` or `pull_request_target` |
| Tests | Test files are found |
| Deploy | A workflow named for deploy, release or publish, an `amplify.yml` or a `codemagic.yaml` |
| Agent notes | `CLAUDE.md` or `AGENTS.md` is at the root |

A check shows a dash, "not known", where it found nothing in a repository too big for
GitHub to list whole, and the PR check does where a repository has more than 30 workflows
and none of the first 30 runs on pull requests.

A gap is shown, never fixed: Autopilot opens no pull request about it.

## Setup

| Connection | Connected when |
|---|---|
| Linear | Home could read the team's tickets |
| GitHub | Pull requests have been read at least once |
| Claude | A run planned or changed something |
| Codex | The last pull request Autopilot opened was reviewed. "Not set up" says why it did not run |
| Figma | Its server in Settings (Figma's API, with a personal access token) passed its test |
| Docker, Kubernetes or AWS, named for where workers run | Docker or Kubernetes answered, or on AWS, ECS answered whether workers run. Asked at most once a minute |

Claude and Codex show "Not checked yet" until the first run and the first pull request.

## Where the numbers come from

- Open tickets: the 100 most recently changed open tickets of team `ENG`. With more, the
  numbers read "100+" and "N+ ready", and the backlog says it lists the most recently
  changed.
- When Linear cannot list them, Home still shows Autopilot's own tickets, with the last
  list of open tickets and its age in the header, and asks Linear again a minute later.
  Before a first list there is no backlog.
- Open PRs and merges: each repository's open pull requests, and those merged in the last
  30 days, read 100 to a page up to 1,000. Past that a number shows a plus. Reused for a
  minute. When GitHub cannot be read, the last answer is shown with its age, or a dash when
  there never was one, and GitHub is asked again a minute later.
- A merge names its ticket when the branch or the title contains the ticket's id. A pull
  request Autopilot opened is listed once.

## Limits

- The rules read words, not meaning. A ticket can be marked ready and still be unclear,
  or held back for a word in its title. The reason is shown so a person can judge.
- The backlog shows the 100 most recently changed open tickets, no more.
- Repo checks look for files. A workflow that exists but fails still passes.
