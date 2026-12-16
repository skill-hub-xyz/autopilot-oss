/**
 * What sign-in leaves in the address bar.
 * The server sends the browser back to the app's root with `#handoff=<token>`. The token says
 * who signed in. It is not a session: the server gives one for it only together with the
 * secret the app made before sign-in began. The fragment is still taken out of the address
 * bar, and with it out of history, as soon as it is read.
 */

const HANDOFF_PREFIX = "#handoff=";

const TOKEN = /^[A-Za-z0-9._~-]{20,2000}$/;

export type Fragment = { kind: "handoff"; token: string } | { kind: "none" };

/** The shape of everything the server signs for the app: a hand-off, and a session. */
export function isToken(value: string): boolean {
  return TOKEN.test(value);
}

/** Anything that is not exactly the one form reads as "none". */
export function readFragment(hash: string): Fragment {
  if (!hash.startsWith(HANDOFF_PREFIX)) return { kind: "none" };
  const token = hash.slice(HANDOFF_PREFIX.length);
  return isToken(token) ? { kind: "handoff", token } : { kind: "none" };
}

/**
 * Reads the fragment and removes it from the address bar.
 * A malformed `handoff` fragment is removed as well. Any other fragment is left alone.
 */
export function takeFragment(): Fragment {
  const { hash, pathname, search } = window.location;
  if (!hash.startsWith(HANDOFF_PREFIX)) return { kind: "none" };
  window.history.replaceState(window.history.state, "", pathname + search);
  return readFragment(hash);
}
