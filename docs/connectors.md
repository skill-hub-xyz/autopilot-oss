# Connect the services

Where each value Autopilot runs on comes from, and where it goes. One short section per
service: what to press on the service's own pages, and what to paste where in Autopilot.

- **Where values go.** Every value is typed by its owner into Autopilot's Settings, its
  first-run setup page, or the service's own page. The GitHub App's values are never typed:
  Autopilot creates the App at first start and saves them itself. Never paste one into a chat
  with an agent, and never commit one. Autopilot keeps them encrypted, on its own data volume,
  and shows only their last four characters.
- **Where in Autopilot.** Settings, **Connectors** has a card for Linear, GitHub, Claude and
  Codex, each with **Edit** for its fields, and one for where runs run, **Docker** or
  **Kubernetes**. Settings, **Agent tools** has Figma and any other MCP server. Settings, **Your
  account** has each person's own Claude token. Every tab but Your account is for admins only.
- **Autopilot's address**, the one people open (`AUTOPILOT_URL` with Docker Compose, the
  chart's `url` or ingress host on Kubernetes; `http://localhost:8080` by default). Two
  addresses follow from it:

  | Address | Used for |
  |---|---|
  | `<address>/auth/callback` | The GitHub App's **Callback URL**: first-run setup fills it in |
  | `<address>/webhooks/linear` | Linear's webhook, optional: only where Linear can reach the address over https |

## GitHub App

Autopilot works on your repositories, and people sign in, as a GitHub App of your
organization. **Autopilot creates it for you at first start**: nothing to make by hand on
GitHub's settings pages.

1. When Autopilot starts for the first time, with no GitHub App saved, it prints one line in
   its log: `Open <address>/setup and enter <code>`. The code is for this setup only.
2. Open that address. The setup page asks for the code first.
3. **Address**: filled in from the browser. It is what GitHub sends people back to; change it
   only if people open Autopilot at another address.
4. **Create the GitHub App**: under **Who owns the App**, keep **An organization** and type the
   organization whose repositories Autopilot works on (you need to be one of its owners or App
   managers there). Choose **My own account** only when the repositories are your own account's:
   the App is private, so GitHub lets it be installed only on the account it is made under. Then
   press the button. GitHub shows the App Autopilot asks for, named `Autopilot` and a short
   suffix, with the permissions below; press **Create GitHub App** there. GitHub sends you back,
   and Autopilot saves the App's id, private key, client secret and webhook secret itself:
   nobody sees or copies them.
5. **Install the App on your repositories**: the link opens GitHub's install page. Pick the
   repositories Autopilot works on. The setup page counts them (**Check again**).
6. **Sign in with GitHub**. Whoever signs in with the setup code is Autopilot's first admin;
   after them, the organization's members come in as Settings, **Team** says.
7. Linear, Claude and Codex follow on the same page (the sections below), then **Finish setup**.
   The code stops working, and Autopilot opens on Home.

The App asks for exactly these permissions, and no events. Its webhook is on only where GitHub
can reach Autopilot's address over https.

   | Permission | Access |
   |---|---|
   | Repository: Actions | Read and write |
   | Repository: Checks | Read-only |
   | Repository: Commit statuses | Read-only |
   | Repository: Contents | Read and write |
   | Repository: Metadata | Read-only |
   | Repository: Pull requests | Read and write |
   | Repository: Dependabot alerts | Read-only, optional (GitHub's alerts in Security) |
   | Repository: Workflows | No access, on purpose |
   | Organization: Members | Read-only (who may sign in, who is an admin, and who is in a team asked to review) |
   | Account: Email addresses | Read-only (matches each person to their Linear account) |

   GitHub does not let an App made at setup ask for Email addresses, an account permission. Setup
   links to the App's permissions page, where you can add it by hand. Without it, people are still
   matched to Linear by name and public email.

Why each one is needed:

- **Contents** clones the repository and pushes the run's branch; **Pull requests** opens,
  updates and merges them; **Actions** reads a failed job's log to fix it, and re-runs jobs
  from Runners; **Checks** and **Commit statuses** wait for a pull request's checks;
  **Metadata** GitHub requires.
- **Dependabot alerts** is a source in Security. **Workflows** is left at no access, so GitHub
  refuses any push that changes a CI workflow.
- **Members** says who may sign in: the accounts named at install (`WEB_ADMIN_IDS`) always
  come in, as admins, and so does every member of the organization the App belongs to, when
  setup made it (an App set up by hand: the owner of the first repository in Settings,
  Repositories): its owners as admins, everyone else as members.
  Someone removed from the organization is shut out within a couple of minutes.
- **Email addresses** matches each person to their Linear account by their verified email, the
  surest match. Autopilot keeps only keyed hashes of the emails.
- **GitHub's merge rules** need nothing more. The rules of a branch (rulesets) are read with
  **Metadata**; what a pull request still needs (GitHub's verdict, its reviews and who is asked,
  its conversations, its checks and which are required, the merge methods, a merge queue) with a
  short-lived token that reads **Pull requests**, **Checks** and **Commit statuses** only.
  Nothing is written. More in [How it works](how-it-works.md#merging-and-githubs-merge-rules).

Signing in also gives Autopilot each person's own GitHub permission, so that reviews, merges and
pull requests they make from Autopilot are theirs on GitHub. It is the App's, limited to what
the person may do, and needs no permission beyond the table. Autopilot keeps it in the person's
own secret under the people's prefix, drops it on sign-out, Disconnect, leaving the organization
or 30 days without a sign-in, and shows it in Settings, **Your account**
([How it works](how-it-works.md#acting-as-each-person-on-github) says more). A merge or Update
branch from Autopilot is made with it, never with the App's token, so the person who presses
needs write access to the repository; a run's pull request is opened with its person's, else in
the App's name. Pushing a run's branch stays the App's.

To replace a value later, by hand:

| From the App's page on GitHub | In Autopilot: Settings, Connectors, GitHub, Edit |
|---|---|
| App ID and a new private key | **App id and private key**, saved together. Paste the key, or choose its `.pem` file |
| A new client secret | **Client secret for signing in** |
| Client ID | Nothing: Autopilot reads it from the App |

Delete a downloaded `.pem` file once it is stored. Check: the GitHub card says **Connected**,
with the App's name and how many repositories it is installed on; Settings, **Team** lists the
organization's members.

An App made before the Members and Email addresses permissions: the install guide's
[Later](install.md#later) says how to add them, and how an owner of the organization accepts
them.

## Where runs run

Nothing to type. Each run's worker is a container on the machine's Docker, or a Job in
Autopilot's namespace on Kubernetes, and the card in Settings, Connectors is named for it:
**Docker** or **Kubernetes**, with where the workers run. **Runners**, **Test the runner**
starts one worker and shows each step: it started, reached Autopilot, its saves, its files and
its tools, and it ended.

## Linear

In Linear:

1. In the team's settings, **Labels**: a label named `autopilot`. Adding it to a ticket starts
   a run.
2. **Settings**, **Security & access**, **Personal API keys**: a key that can read and write,
   named `autopilot`. Autopilot comments and labels as the key's owner.
3. Optional, only where Linear can reach Autopilot's address over https: **Settings**, **API**,
   **Webhooks**, **New webhook**. **Label**: Autopilot. **URL**: `<address>/webhooks/linear`.
   **Team**: the team. **Data change events**: Issues. Create it, then copy its **signing
   secret**. Without a webhook, Autopilot looks for newly labelled tickets each minute.

| From Linear | In Autopilot: Settings, Connectors, Linear, Edit |
|---|---|
| The personal API key (`lin_api_…`) | **API key** |
| The webhook's signing secret (`lin_wh_…`) | **Webhook signing secret** |
| The team's key, the letters before its ticket numbers (such as `ENG`) | **Team** |

Linear is asked whose the key is, and that the team exists, before either is saved. Check: the
Linear card says **Connected**, with the team, and "webhook on" once a webhook is set up.

## Claude

Claude Code signs in one of two ways, told apart by how the value starts:

- **A subscription token** (`sk-ant-oat…`), on a Claude plan that includes Claude Code. In your
  own terminal, signed in to that plan: `claude setup-token`. It prints the token once, and it
  lasts a year. Runs count against the plan, and Usage shows the plan's limits.
- **An Anthropic API key** (`sk-ant-api…`), from the Claude Console's **API keys** page. Runs
  are paid by the token, and Usage shows their cost. The same field takes it, and runs use it
  as a key: the worker's relay sends it to the Claude API the way a key is sent. **Test** signs
  in the same way a run does, and says which kind it found ("Claude answered with the API key
  this worker was given.").

Autopilot's default model is Opus 5.6. On a Claude Enterprise plan an admin turns the 5.6 models
on first, and an organization with zero data retention checks Anthropic's data retention
requirements for Opus 5.6. **Test**, below, tries that model.

A model a lab releases after this version of Autopilot is added in Settings, **Models**, with no
new release: **+**, its id as the lab gives it (`claude-opus-5-7`, or a cloud's id such as
`us.anthropic.claude-opus-5-7-v1:0`) and a name. Autopilot then checks it: one worker asks
Claude for one word on that model, through the same sign-in the runs use. When Claude answers,
the model is added and offered on the Send sheet; when not, the lab's own reason shows and
nothing is added. The same page makes any model on the list the default for new tickets (at
max effort), and removes an added one: a ticket that kept it starts on the default from then on.

Where they go:

- **The shared token**: Settings, Connectors, **Claude**, Edit, **Token or API key**. Save,
  then, under **Test in a worker**, **Test**: one worker asks Claude and Codex for one word
  each, Claude on the model runs start on (Opus 5.6) at low effort, and within a minute or two
  the token says **Proven in a worker**, or what failed, in the API's own words.
  The runs of the person who saved it use it, and so does work that is nobody's: scheduled
  scans, unassigned tickets, runs from before teams.
- **Each person's own**: Settings, **Your account**, **Add your Claude token**, then **Your
  Claude token**, **Save** and **Test**. That person's runs then use their own plan. A person
  with no token of their own has their runs wait until they add one, unless the shared token
  is theirs.

## Codex (OpenAI)

Codex reviews every plan and pull request with an OpenAI API key.

1. On platform.openai.com, in the project Autopilot should use, **API keys**, **Create new
   secret key**. The project must be allowed the Codex models.
2. Settings, Connectors, **Codex**, Edit, **API key** (`sk-…`). OpenAI is asked that it takes
   the key before it is saved. Then **Test** under **Test in a worker**, as for Claude.

Optional, for what OpenAI really charged: an admin key of the OpenAI organization, from the
organization's **Admin keys** page, in **OpenAI admin key** (`sk-admin-…`) on the same card.
OpenAI is asked to read one day's costs with it before it is saved, and Usage then shows
Codex's charge. If none of the organization's keys matches Autopilot's, the card lists them
to choose from.

## Figma

Runs on tickets that link a Figma design read the design through Figma's API, with a token of
yours.

1. In Figma, **Settings**, **Security**, **Personal access tokens**, **Generate new token**,
   with **File content** read-only.
2. In Autopilot, Settings, **Agent tools**: on the **Figma** card, **Connect**. The name and
   server URL (`https://api.figma.com/`) are filled in, and so are the repositories that hold an
   app.
3. Paste the token in **Token**, keep **Access** at **Read-only**, and press **Save and test in
   a worker**.

## Other MCP servers

Settings, **Agent tools**, **Add MCP server**: a **Name**, the remote server's **Server URL**,
its **Token** if it needs one, the **Repos that may use it**, and **Access** (read-only unless
you choose otherwise). **Save and test in a worker** tries it from a real worker.
