# Alerts: on the computer when Claude asks, a run stops, or a ticket is ready to merge

When Claude asks a question, or has a plan waiting for an OK, when a run stops and needs a
person, when a ticket is ready to merge, and when a review is asked or given, Autopilot alerts
the people who turned alerts on. The button is in the top bar ("Alerts on" / "Alerts off" / "Alerts blocked").
It opens a panel that says how alerts reach this browser, turns them on or off, and sends a
test alert. Alerts are kept per browser.

## Two ways an alert arrives

- **Pushed (Web Push).** In a browser that has push (Chrome, Edge, Firefox, and Safari 16 or
  later on macOS), turning alerts on subscribes the browser. Autopilot then pushes each new
  ask to it, and the computer shows it whether Autopilot is open or not. The browser has to be
  running.
- **The page's own.** In a browser without push, or when subscribing fails, the open Autopilot
  tab makes the alert itself, as before. It does so only while a tab is open.

A browser gets one or the other. One that is pushed to makes an alert of its own only for an
ask whose push did not go out (below).

## Who gets an alert

Only people who may use Autopilot: the GitHub accounts in `WEB_ADMIN_IDS` and the
organization's members as last read, at the moment the alert is sent, checked by account
number, as every call from the web app is. While GitHub has not given the members for over an
hour, a member's browsers are sent nothing, and kept. Each
browser is kept with the number of the account that turned alerts on in it. Every alert goes
through the one send, whatever sends it, and the check is there.

- **An account taken off the list, or out of the organization,** gets nothing more, and its browsers are forgotten at the
  next alert.
- **A browser kept before 2026-12-11** has only its owner's login, and a login can change
  hands (a person renames their account, another account takes the name). Such a browser is
  sent nothing, and its owner is never looked up by login. It gets its owner only from itself:
  the next visit to Autopilot from that browser, signed in as that login, asks where its alerts
  stand, and the account number of that session is kept. One still without an owner 30 days
  after it was saved is forgotten.
- **An alert of a ticket** goes to the browsers of the ticket's person, or of everyone allowed
  while the ticket is nobody's (docs/how-it-works.md, "Whose tickets each person sees"). While
  whose it is cannot be read (Linear, who sent it, or the people's links with no copy kept), it
  goes to nobody, as its words hold a line of the ticket, and counts as not given: it is tried
  again each minute (below), Claude's question or plan as a stop is.
- **Without the list** (the web app off, or set wrong) nothing is sent, and nothing forgotten. An alert's tag is the ask's id, so the same ask never
shows twice. A click opens Autopilot on the ticket's page (`/features/ENG-1`), whatever asks. The ticket's page takes every answer, a session's question too, which it shows at its
top. The run's page is the live view.

## The computer has the last word

The browser hands each alert to the computer, and the computer decides whether to show it. A
web page cannot see that decision: the browser says the alert was shown either way. So an
alert can pass every step in Autopilot and still never appear.

- **macOS.** System Settings, Notifications, the browser's own row: "Allow notifications" must
  be on. A Focus hides alerts too, and so does sharing or mirroring the screen unless
  notifications are allowed for that.
- **Windows.** Settings, System, Notifications: the browser must be on, and Do not disturb off.

The panel says this, for the computer it runs on, once a test alert has reached the browser.

## Seeing whether alerts go out

An alert passes four hands: Autopilot, the browser's push service, the browser, the computer.
The panel shows the first three, so the fourth is what is left.

- **The last alert.** Autopilot keeps what each browser's push service said to the last alert
  it sent there. The panel shows it: "The last alert went out 5 min ago, and the browser's push
  service took it", or that it did not go out and why.
- **Send a test alert.** Autopilot pushes one alert to this browser alone. The panel says each
  step it sees: the push service took it ("The test alert went out"), then the browser got it
  ("This browser got the test alert and passed it to the computer"). The service worker tells
  the open page when it shows an alert, which is how the page knows. After 10 seconds without
  that, the panel says the browser has not got it. In a browser without push the tab makes the
  test alert itself. Each test has an id of its own, so a second one shows again.
- **The first alert.** Turning alerts on sends one at once: Autopilot's first alert to a
  browser new to it, or a test to one it knows. It is shown as a test is.

The browser got it and nothing showed: the computer is hiding the browser's alerts (above).

## A page does not take pushed alerts on trust

A browser that is pushed to makes no alerts of its own. So it checks that pushes do come.

- **Each visit, and each time the panel opens**, the page asks Autopilot whether it still
  pushes here. Autopilot forgets a browser whose push service says it is gone, and the browser
  is not always told. Such a browser subscribes anew, and tells Autopilot.
- **Each new ask an open page sees**, it asks whether Autopilot's push for that ask went out,
  all the asks it saw at once in one call. Autopilot keeps what came of the last 20 alerts to
  each browser, so two asks between the page's looks are each answered. When the push did not
  go out, or Autopilot no longer pushes here, the page makes the alert itself. When Autopilot
  knows of no push for the ask (it may still be going out, or the browser was not sent it), the
  page asks again 6 seconds on, and then makes the alert itself, unless the service worker
  showed it meanwhile. Each ask is alerted of once; asks already there when the page opened
  (a reload) are not. A push that timed out and arrived after all then shows beside the page's
  own: two alerts, not none.
- A test alert to a browser Autopilot does not push to subscribes it anew first.

## What is pushed

- **A session asks** (`POST /runs/ask` from the worker, `session:<run>:<ask>`): "Claude asks on
  ENG-1" with the first question, or "Claude has a plan for your OK on ENG-1" with the plan's
  summary. The same ask sent again (its answer lost) is not alerted again.
- **A run stops to ask** (`POST /runs/result`, blocked, with questions, `<ticket>:<run>`):
  "Claude asks on ENG-1" with the first question. A session that paused with its question open
  is not pushed again: that alert went out when Claude asked.

- **A scan finds critical findings** (after a merge of what a look found): one alert per merge,
  "3 new critical findings in owner/name", for findings that are critical, or high and known to
  be exploited, and wait on a decision. One finding opens its page; several open Security cut
  to that repository. An alert names a leaked secret only as one: no rule, file or line.

The rule for what else alerts: whatever newly puts a ticket under "Needs you" with nobody at
the screen alerts once.

- **A run stops and needs a person, without having asked** (`stop:<run>`): "A run stopped on
  ENG-1", and why in a few words ("The run could not finish. Open the ticket to see why and try
  again."). It is sent where the run's ending is written on the ticket: the worker's last call
  (`POST /runs/result`), or whoever finds its task stopped without a word (the watcher, Home,
  the tick). Not sent:
  - when the run opened a pull request (that alerts when it is ready to merge), or made a plan;
  - while Autopilot starts the run again by itself (the note says so): only once that will not
    happen, as when a run already started again stops a second time. When a promised restart
    does not come (the label is gone, the ticket is closed, or it could not be handed over in
    15 minutes), the ticket gets a note that it could not start, alerted as `start:<new run>`
    (docs/restarts.md);
  - when Claude asked (that went out as an ask);
  - for the kinds of stop in `QUIET_STOPS` (`apps/api/src/web/alerts/moments.ts`): so far
    `stopped`, a person's Stop, and `pull_over`, a run Autopilot stopped because its pull
    request was merged or closed on GitHub. A task a person stopped in AWS is quiet too. Add a kind there to
    keep it quiet.
- **A run finishes without changing anything** (`stop:<run>`): "Nothing changed on ENG-1",
  "The run on ENG-1 finished without changing anything." Not when the ticket goes on: a part of
  its plan comes next, the run was adding to a pull request, or the ticket has one already.
- **A start is refused, or cannot be made** (`start:<run>`): "ENG-1 did not start", with the
  reason as the ticket's note gives it ("5 runs are in progress and the limit is 2."). Sent
  where the note is written (`start.ts`, `next.ts`, and the launch both share). Not for "already
  working on this ticket", nor for a plan whose pull requests wait on a merge, nor when a person
  took the label off. A press in the web app starts a run by adding the label in Linear, as a
  person in Linear does, and the start cannot tell the two apart: so a refusal alerts in both
  cases, though after a press it is on that person's screen already.
- **A ticket is ready to merge** (`merge:<ticket>:<commits>`): "ENG-1 is ready to merge", with
  the ticket's title, and "A check failed: look before you merge." when the page shows one
  that failed. Ready means the ticket's page offers "Merge feature": every open pull request of
  the ticket may be merged now. With Settings, Runs' Merge automatically on, a ticket the page
  says Autopilot merges by itself within a minute is not alerted (nobody needs to merge it); one
  the switch holds back is alerted as before. A ticket that spans repositories is one alert, once the whole of
  it is ready. A new commit that becomes ready is alerted again. Nothing calls Autopilot when
  checks end on GitHub, so the tick looks each minute (`watchReady`), while any browser takes
  alerts and the copy of the function has read the team set in Settings. It reads Home's cards
  that wait on a merge, and the repositories' lists of open pull requests that Home reads anyway
  (their commits, checks and drafts). A card's page, the heaviest read Autopilot has, is read:
  - at once when its list changed;
  - not ready yet: each minute in its first half hour, every five minutes until two hours,
    then every half hour;
  - offered to merge already: only when its list shows a change (a new commit); while its list
    cannot be read, every five minutes until two hours, then every half hour.

  At most three pages in one tick, none started after ten seconds: those never read first, then
  those read longest ago. When each was read is kept in `config/alerted.json`, so a copy that
  just started goes on from there. For ten tickets waiting a weekend, that is about 120 page
  reads an hour before this rule and none after, unless a list cannot be read (then 20).

- **Reviews** (docs/how-it-works.md, "Reviewers"), each to one person's browsers only, by
  account number:
  - **A review asked** (`review-asked:<pull>:<login>:<commit>`): "Review asked: ENG-1", to the
    person asked, by name or as a member of an asked team (the first 30 of a team), with the
    ticket's title and the pull request.
  - **A review given** (`review:<pull>:<login>:<state>:<commit>`): "qa-tester approved ENG-1",
    "backend-dev asked for changes on ENG-1" or "backend-dev commented on ENG-1", to the ticket's
    person (not when they reviewed it themselves). A review made in Autopilot alerts at once, with the
    same id. A reviewer's Request changes says the agent is making the changes, which the person
    can stop from the ticket's page, when it started; else "The agent did not start on them. Open
    the ticket to decide." (from someone GitHub does not let write to the repository, it never
    starts).
  - **An approval that no longer counts** (`review-stale:<pull>:<login>:<commit>`): "qa-tester's
    approval no longer counts on ENG-1", to the ticket's person, when GitHub dismissed it after
    a new commit.

  Asked and given on GitHub or in Autopilot alike, found by the tick from the open pull
  requests' lists Home reads anyway (`watchReviews` in `apps/api/src/web/reviews/watch.ts`),
  each minute while any browser takes alerts and the copy has read the team, at most ten a tick.
  What the lists said at the last look is kept in `config/review-watch.json`; its first look,
  and one after ten minutes without one, alerts nothing: nothing for what already stood.

All but the scan open `/features/ENG-1`.

**Once each.** Every alert of a ticket (Claude's question or plan, a stop, a start not made, a
ready commit, a review) is claimed before it is sent, with a write over the version read of
`config/alerted.json` (the last 300 alerts), so two copies of the function, or a worker that
reports or asks twice, send one alert. A claim that cannot be written is noted, and the call it
rides on goes on. A claim holds for a minute. The alert counts as given
once a push service took it for at least one browser, or when there was nobody to send it to.
One that no push service took (a time-out, a key or list that could not be read, or whose
ticket's person could not be read, below) is let go,
and the tick tries it again (an alert is claimed even when the list of browsers could not be read
as it is sent, so it is kept for these tries; only a list that names no browser ends it there) each minute, for ten minutes after the first try (none more once a
tick's tries have taken ten seconds: the rest wait for the next minute); after that it is
given up, and said in the self-check's recent notes. **Not for what already waited.** The tick keeps when
it last looked. Its first look, and one after ten minutes without one (alerts just went live, or
no browser took alerts meanwhile), alerts nothing: it notes what is ready then, and alerts only
what becomes ready after.

A browser that is not pushed to (the page's own alerts, while a tab is open) is alerted only of
what Claude asks.

Each message is encrypted for the one browser (RFC 8291, `aes128gcm`). It is signed with
Autopilot's own key (VAPID, RFC 8292), so the push service only delivers what Autopilot sent.
A send waits at most 4 seconds and never fails the call it rides on. A push service that says
a browser is gone (404 or 410) makes Autopilot forget that browser.

## Routes

| Route | What it does |
| --- | --- |
| `GET /api/alerts/push` | Autopilot's public key, made the first time it is asked for. |
| `POST /api/alerts/push` | Keeps a browser's subscription (`PushSubscription.toJSON()`), with who turned alerts on (login and account number). A browser new to Autopilot is sent a first alert, and the answer says what its push service said (`first`). |
| `POST /api/alerts/push/off` | Forgets a browser (`{ "endpoint": ... }`). |
| `POST /api/alerts/push/state` | Says whether Autopilot pushes to a browser (`listed`) and what became of the last alert sent there (`last`: which alert, when, taken or not, the push service's status; 0 when it was not reached in time). With `ids` (at most 20 asks), also what became of the alert for each of those it knows (`results`). |
| `POST /api/alerts/push/test` | Sends that browser a test alert, and answers as `state` does. |

Autopilot sends only to the push services of Chrome (`fcm.googleapis.com`), Firefox
(`updates.push.services.mozilla.com`), Safari (`*.push.apple.com`) and Edge
(`*.notify.windows.com`), over https. It sends nowhere else, whatever a browser says.

## Storage

All live in the bucket's `config/` folder, which the control function may already read and
write. No infrastructure changed.

- `config/push-key.json`: Autopilot's P-256 key pair. It is made once, on first use, and the
  private half never leaves the control function.
- `config/review-watch.json`: what each open pull request of a ticket said at the tick's last
  look for reviews: its head commit, who was asked, and each person's newest review.
- `config/alerted.json`: Claude's asks, the stops, refused starts, ready commits and reviews alerted of, the last 300;
  those claimed and not given yet (`pending`: the alert, since when it is tried, and until when
  the copy sending it holds it);
  when the tick last looked for tickets ready to merge; and when it last read each waiting
  ticket's page, with what its list said then. Written only over the version read.
- `config/push.json`: the browsers that take alerts, at most 40, newest last, each with who
  turned alerts on in it (`login`, and `accountId`, GitHub's number for the account) and what its
  push service said to the last 20 alerts (`results`: each alert's id, when, and the status; a
  list from before kept only the last, as `last`). It is written only over the version read, so
  two browsers turned on at once both stay.

The browser keeps where its alerts are pushed (`autopilot.alerts-pushed` in localStorage). Each
visit checks the subscription, tells Autopilot again once a day or when the address changed,
and asks whether Autopilot still pushes here.

The service worker is `apps/web/public/alerts-sw.js`. It shows what is pushed, tells
Autopilot's open pages which alert it showed, and opens Autopilot's own pages on a click. It
fetches nothing and keeps nothing. The page's policy allows it with `worker-src 'self'`.
