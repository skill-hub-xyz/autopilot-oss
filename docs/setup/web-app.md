# Web app: sign-in

How people sign in to Autopilot's web app, who gets in, and the limits of its sessions. To
install Autopilot, follow [docs/install.md](../install.md).

| | |
|---|---|
| Address | Autopilot's own, such as `http://localhost:8080` or `https://autopilot.example.com`. The web app's server passes `/api`, `/auth`, `/webhooks`, `/runs` and `/files` on to the API |
| Sign-in | GitHub, through Autopilot's own GitHub App, the one its runs use |
| Who gets in | The accounts named in `WEB_ADMIN_IDS` (always admins), and the members of the GitHub organization that owns the repositories (its owners are admins, the rest members) |
| Before the first run | Home shows the backlog judged for readiness, Send, repo checks and setup: see [Home before the first run](../first-run.md) |

## How sign-in works

1. "Sign in with GitHub": the web app makes a secret and keeps it in the browser. It sends
   the secret's hash to `/auth/start` on the function, as a form. The function takes that
   form only from the web app's own page: a browser says which page sent a form, so a link,
   or a form on another site, is turned away. It keeps the attempt in a cookie that only
   the function's own host gets, for ten minutes, and answers with a page that takes the
   browser on to GitHub.
2. GitHub asks the person to authorize the App, the first time only, and sends the browser
   back to `/auth/callback`.
3. The function checks that the same browser came back, asks GitHub who the person is, and
   drops GitHub's token. Autopilot never acts as the person. It sends the browser on to the
   web app with a note of who signed in, good for two minutes.
4. The web app calls the function with that note and its secret. An account in
   `WEB_ADMIN_IDS` gets a session. Any other account is checked with GitHub there and then:
   a member of the organization gets a session, as an admin if it owns the organization.
   Any other account gets a "no access" screen that says why.

The session never travels in an address. The note in step 3 does, and it opens nothing
without the secret. The secret is in no address: only the browser that made it has it, and
that browser sends it to the function alone, in step 4. Nobody else can pick the secret
either, because nobody else's page can begin a sign-in. So a link that somebody else made
signs nobody in, and an address taken from this browser is of no use in any other.

The session is a token the function signs. It lasts 12 hours. The web app keeps it in the
browser and sends it with every call. Being signed in belongs to the browser, not to one
tab:

- Sign in once, and every tab of that browser has the app open.
- Sign out in one tab, and all of them are signed out.
- Closing the tab or the browser does not sign out. Signing out does, or the 12 hours.

Who may come in is checked on every call, and the role is worked out each time, never kept in
the session. An account taken off `WEB_ADMIN_IDS` is out at once. The organization's members
are read by the tick once a minute (with the GitHub App's Members permission) and kept with
Autopilot's files (`config/team-members.json`), so someone removed in GitHub is out within a couple of
minutes, and someone made an owner is an admin as soon. If GitHub does not answer for over an
hour, only the accounts in `WEB_ADMIN_IDS` come in until it does. Without the Members
permission, only they come in, and Settings, Team says what an owner presses in GitHub.

The session is not kept per tab, which would end it with the tab, because Chrome does not
keep a tab's own storage the same for every page in it. A page that comes back from another
site, as every sign-in does, can get an old copy. In Chrome 158 that made a second sign-in
fail, and made a signed-in tab ask for sign-in again.

GitHub's authorize screen says the App may "act on your behalf". That is GitHub's fixed
wording for every App. Autopilot uses the token for one question, who is signing in, and
keeps nothing.

## Where Home's data comes from

- The 40 most recently changed tickets of team `ENG` that carry the `autopilot` label, each
  with its newest 30 notes. A ticket that has more is asked for all of them, up to 250.
- A ticket's state is read from Autopilot's own comments on it. Only comments by the
  account that owns Autopilot's Linear key count, whatever anybody else writes. When that
  account is a person's, a comment they typed in Autopilot's exact wording would count too.
- A pull request's state is read from GitHub with a token that can only read pull requests.
- A ticket that was planned has a pull request for each of its parts. Home lists them all
  in the order they are to be merged, each with where it stands: open, merged (a tick) or
  closed (a cross).
  The ticket's status goes by all of them: "Needs you" while one is open, "Merged" once
  every one is, and "Blocked" when some were merged and the rest closed without merging.
- An answer is reused for ten seconds. Nothing is stored.
- Before the first run, and beside Autopilot's own tickets: the team's open tickets, pull
  request counts, merges, repository checks and setup. See
  [Home before the first run](../first-run.md).

## Known limits

- The session is kept in the browser, where the page's script reads it. A script that got
  into the page could read it too. The page loads no script from anywhere else, renders
  what the server sends as text only, and tells the browser so in its policy: scripts from
  the app's own files only, calls and forms to the function only.
- The session stays in the browser until sign-out, or until its 12 hours are over. On a
  computer that others use, sign out.
- Nothing is stored about a sign-in either. The note from step 3 works again within its
  two minutes, for a caller who has both the note and the secret that began the sign-in.
- Signing out makes the browser forget its session. The function keeps no list of sessions,
  so a copied session would stay valid until its 12 hours are over, or until its account
  leaves the list. Home's one action is Send, which puts the label on a ticket and so starts
  a run; a copied session could do that too. A run opens pull requests and merges nothing.
  Before a screen can decide more, such as a merge, sessions need a list on the server.
- Only a browser is held to "from the web app's own page". A program can claim to be that
  page. It gains nothing: the sign-in it begins is its own, and ends with its own account.
- A browser that is set to keep back which page sent a form cannot sign in. It is told to
  start from Autopilot's own page, and the self-check shows the reason.
- Anyone can call the sign-in addresses, and each completed round makes the function ask
  GitHub once. That is true of every "sign in with" address. Nothing else on these routes
  calls GitHub or Linear without a valid session.
- A browser holds one sign-in at a time. Of two that are under way, as a rule the later
  one finishes and the earlier one is told to try again. Begun in the same instant, both
  can fail. A made-up sign-in address opened in that browser, or a sign-out in another
  tab, ends a sign-in that is under way too. Signing in again works in each case.
- When the web app's address is in the same site as another website, such as
  `autopilot.example.com` beside `example.com`, a cookie that website sets for the whole of
  `example.com` is sent with the web app's requests too. The web app neither sets nor reads a
  cookie of its own: its session is in the browser's storage, and the sign-in cookie is the
  API's, for ten minutes.
- Two roles. An admin changes the organization's settings (every Settings tab but a person's
  own account, Security's settings), pauses Autopilot, and accepts a finding's risk or
  dismisses it. A member does the work on tickets: Send, answers, merges, reviews, tickets
  from findings, flaky runs. A member on an admin's route gets 403 "admins only", which the
  web app shows as "Only an admin can change this.", never as "no access".
- Home can open a ticket or a pull request, and send a ready ticket to Autopilot. Deciding
  anything else, such as merging, still happens in GitHub and Linear.
