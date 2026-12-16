# Web app

The Autopilot console. A single-page app in React, built with Vite.

This first slice has the app shell, the sign-in screen and Home. The other five
destinations are in the sidebar and say "Not built yet".

## Run it

```
pnpm --filter @autopilot/web dev
```

Without an API to talk to, use made-up data:

```
VITE_SAMPLE_DATA=1 pnpm --filter @autopilot/web dev
```

The sample data is in `src/sample/server.ts`. Every ticket and person in it is invented.
Add `?sample=empty`, `?sample=error`, `?sample=slow` or `?sample=paused` to the address to
see those states. A build without the flag does not contain the sample file.

## Settings

Both are read when the app is built or served by Vite.

| Variable | Meaning |
| --- | --- |
| `VITE_API_BASE` | The API's address: scheme and host, no path. Unset, the app calls the host it is served from. |
| `VITE_SAMPLE_DATA` | `1` answers every call from `src/sample` and sends nothing to the API. |

## Checks

From the repository root:

```
pnpm typecheck
pnpm test
pnpm build
```

The build goes to `apps/web/dist`. The tests are in `apps/web/test` and run in jsdom.

## How it is put together

- `src/api/client.ts` is the only file that calls the server, and the only one that keeps
  anything in the browser. It holds the token.
- `src/api/fragment.ts` reads what sign-in leaves in the address bar.
- `src/api/types.ts` is the contract with the API. It is written in `packages/core`, where
  the server uses the same types, and only the types are taken from there.
- `csp.ts` is the content security policy that the build writes into the page.
- `src/styles/tokens.css` holds every colour and size. No other file has a hex value or a
  pixel size, but for 1px borders. The values come from a design system made for phone and
  tablet screens, so the frame of this app (sidebar, top bar, tables) is its own, built from
  that system's parts: its pill buttons, tags, cards and empty states.
- The mark is SkillHub's: Autopilot is developed by SkillHub. `src/components/icons.tsx` draws
  it with the paths SkillHub's own drawing has, and `public/favicon.ico` is SkillHub's own icon,
  copied from SkillHub's web app. Do not draw either here. The sidebar and the sign-in screen
  end with "Developed by SkillHub", a link to SkillHub's homepage (`src/components/Credit.tsx`).
  The sign-in screen shows the mark and the name, and no pictures.
- `src/components` are the shared parts. `src/shell` is the sidebar and the top bar.
  `src/screens` are the pages.
- `src/lib/router.tsx` is the router. There is no router library.
- `test/node/rules.test.ts` checks these rules against the source files.

## Signing in

The API is on another host, so the app's calls carry no cookies.

1. "Sign in with GitHub" makes a secret, keeps it in `localStorage`, and sends the browser
   to `/auth/start` on the API with a form that holds the secret's hash. It is a form
   because a browser tells the server which page sent a form, and the API begins a sign-in
   only for this page. The button takes one press: for the next ten seconds another press
   does nothing. A second form could replace the first one's cookie while the browser
   still leaves with the first. A browser that has still not left after ten seconds can be
   sent again, and then that can happen: the person is told to try again.
2. The API sends the browser back to the app's root with `#handoff=<token>`. That token
   says who signed in. It is not a session.
3. The app takes the fragment out of the address bar before it draws anything, and calls
   `POST /auth/session` with the hand-off and its secret. The answer is the session token,
   or a 403 for an account that is not on Autopilot's list.
4. The app keeps the token in `localStorage` and sends it on every call as a bearer
   header. A 401 on any call drops the token and shows the sign-in screen. A 403 shows
   "No access".

The token is a secret. It is never logged, never shown and never put in an address. A
hand-off with no secret waiting for it is ignored and nothing is sent: an address that
somebody else made cannot sign anyone in.

Being signed in belongs to the browser, not to one tab. The token is the same for every
tab, and a tab is told when another one signs in or out. A page that Back or Forward brings
back as it was left looks again at what is kept.

Do not move the token or the secret to `sessionStorage`. Chrome does not keep it the same
for every page of a tab: a page that comes back from another site can get an old copy. With
it, a second sign-in failed and a signed-in tab asked for sign-in again (Chrome 158).

## Hosting

The build is static files. It is meant for AWS Amplify.

- Pages are paths, such as `/runners`. The host has to serve `index.html` for a path it has
  no file for.
- The API has to allow the app's origin, and the `Authorization` and `Content-Type`
  headers, in its CORS answers.
- The built page carries a content security policy: its own files, calls and forms to the
  API, and people's pictures from GitHub's avatar host. A build with another
  `VITE_API_BASE` carries that address instead. The host should add
  `X-Frame-Options: DENY`, which a page cannot say for itself.
- The page sets its referrer policy to `strict-origin`. Sign-in depends on it: under
  `no-referrer` or `same-origin` a browser does not say which page sent the sign-in form,
  and the API turns it away. Keep the line in `index.html`, and give the host's
  `Referrer-Policy` header the same value.

## Text from the server

Everything the API returns is shown as text, never as markup. An address from it becomes a
link or a picture only when it starts with `https://`.
