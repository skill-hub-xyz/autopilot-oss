// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  SIGN_IN_PROVIDER,
  SignedOutError,
  arrive,
  beginSignIn,
  browser,
  getSession,
  SIGN_IN_LEAVING_MS,
  hasSession,
  isLeavingToSignIn,
  onChangedElsewhere,
  onLeavingToSignIn,
  onNoAccess,
  onSignedOut,
  sendTicket,
  signOut,
} from "../src/api/client";
import type { Arrival, SessionAnswer } from "../src/api/client";
// A getter the app uses, through the request layer every screen's calls go through.
import { getHomeScreen } from "../src/screens/home/api";
import type { HomeData } from "../src/api/types";
import {
  CHALLENGE,
  HANDOFF,
  SECRET,
  SECRET_KEY,
  SESSION,
  TOKEN,
  TOKEN_KEY,
  awaySigningIn,
  challengeFor,
  elsewhere,
  held,
  homeData,
  resetBrowser,
  serve,
  shownAgainAsLeft,
  signedIn,
} from "./support";
import type { Reply } from "./support";

// Ways to stop listening, so that one test's listener does not hear the next test.
const stops: (() => void)[] = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  resetBrowser();
});

const OTHER_TOKEN = "another-token_9876543210.zyxwvutsrq";

/** The server giving a session for a hand-off. */
const OPENED: Reply = { status: 200, body: { token: TOKEN, session: SESSION } };

/** Lands on an address the way the redirect from sign-in does, and takes its fragment. */
function land(address: string) {
  window.history.replaceState(null, "", address);
  return arrive();
}

/** What the call that an arrival made came to. "none" when it made no call. */
async function answerOf(arrival: Arrival): Promise<SessionAnswer | "none"> {
  return arrival.kind === "sign_in" ? arrival.answer : "none";
}

function stored(): string | null {
  return window.localStorage.getItem(TOKEN_KEY);
}

function waitingSecret(): string | null {
  return window.localStorage.getItem(SECRET_KEY);
}

function address(): string {
  return window.location.href.slice(window.location.origin.length);
}

/** Counts how often the app is sent to the sign-in screen. */
function watchSignIn() {
  const shown = vi.fn();
  stops.push(onSignedOut(shown));
  return shown;
}

/** Watches where the browser is sent, and keeps it where it is. */
function watchLeaving(from: Pick<typeof browser, "leaveFor"> = browser) {
  return vi.spyOn(from, "leaveFor").mockImplementation(() => {});
}

/** Watches the form the browser is sent off with, and keeps it where it is. */
function watchPosting(from: Pick<typeof browser, "post"> = browser) {
  return vi.spyOn(from, "post").mockImplementation(() => {});
}

describe("beginning a sign-in", () => {
  it("keeps a new secret in the browser and sends it to the server with the hash only", async () => {
    const posted = watchPosting();
    const left = watchLeaving();
    const calls = serve({});
    await beginSignIn();

    const secret = waitingSecret() ?? "";
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The hash the server will work out for itself when the secret is shown to it.
    expect(await challengeFor(SECRET)).toBe(CHALLENGE);
    // By a form: the browser then tells the server which page began this.
    expect(posted.mock.calls).toEqual([["/auth/start", { challenge: await challengeFor(secret) }]]);
    expect(JSON.stringify(posted.mock.calls)).not.toContain(secret);
    // Not by a link, which anybody could have made, and not by a call.
    expect(left).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);

    // Every sign-in has a secret of its own.
    shownAgainAsLeft();
    await beginSignIn();
    expect(waitingSecret()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(waitingSecret()).not.toBe(secret);
    expect(posted.mock.calls[1]).toEqual([
      "/auth/start",
      { challenge: await challengeFor(waitingSecret() ?? "") },
    ]);
  });

  it("sends one form when a sign-in is begun twice in a row: the second call does nothing", async () => {
    // What was kept at the moment the form went.
    const kept: string[] = [];
    const posted = vi.spyOn(browser, "post").mockImplementation(() => {
      kept.push(waitingSecret() ?? "");
    });
    expect(isLeavingToSignIn()).toBe(false);
    await Promise.all([beginSignIn(), beginSignIn()]);
    await beginSignIn();
    expect(posted).toHaveBeenCalledTimes(1);
    expect(isLeavingToSignIn()).toBe(true);
    // The secret that waits is the one whose hash went with the form, kept in the same step.
    expect(posted.mock.calls[0]?.[1]).toEqual({ challenge: await challengeFor(kept[0] ?? "") });
    expect(waitingSecret()).toBe(kept[0]);
  });

  it("lets a sign-in be begun again ten seconds after one that is still on this page", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const posted = watchPosting();
    const told = vi.fn();
    stops.push(onLeavingToSignIn(told));
    await beginSignIn();
    expect(told).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(SIGN_IN_LEAVING_MS - 1);
    await beginSignIn();
    expect(posted).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(isLeavingToSignIn()).toBe(false);
    expect(told).toHaveBeenCalledTimes(2);
    await beginSignIn();
    expect(posted).toHaveBeenCalledTimes(2);
  });

  it("takes a press again on a page that Back or Forward brought back as it was left", async () => {
    const posted = watchPosting();
    await beginSignIn();
    // A page shown for the first time has not been anywhere. A press on it stands.
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
    await beginSignIn();
    expect(posted).toHaveBeenCalledTimes(1);
    shownAgainAsLeft();
    expect(isLeavingToSignIn()).toBe(false);
    await beginSignIn();
    expect(posted).toHaveBeenCalledTimes(2);
  });

  it("takes a press again once the browser is back from signing in", async () => {
    const posted = watchPosting();
    serve({ "POST /auth/session": { status: 401, body: { error: "sign in" } } });
    await beginSignIn();
    window.history.replaceState(null, "", `/#handoff=${HANDOFF}`);
    const arrival = arrive();
    expect(isLeavingToSignIn()).toBe(false);
    if (arrival.kind === "sign_in") await arrival.answer;
    await beginSignIn();
    expect(posted).toHaveBeenCalledTimes(2);
  });

  it("says so, and stays, when the browser keeps nothing for the page", async () => {
    const posted = watchPosting();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    });
    await expect(beginSignIn()).rejects.toThrow(ApiError);
    // Nothing left the page, so the next press counts, and says the same.
    expect(isLeavingToSignIn()).toBe(false);
    await expect(beginSignIn()).rejects.toThrow(/keeps nothing for this page/);
    expect(posted).not.toHaveBeenCalled();
  });

  it("sends its form by post, with its fields, and leaves nothing of it in the page", () => {
    const sent: unknown[] = [];
    vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(function (this: HTMLFormElement) {
      sent.push({
        method: this.method,
        action: this.getAttribute("action"),
        fields: [...this.querySelectorAll("input")].map((field) => [field.type, field.name, field.value]),
        inThePage: this.isConnected,
      });
    });
    browser.post("https://api.example.com/auth/start", { challenge: CHALLENGE });
    expect(sent).toEqual([
      {
        method: "post",
        action: "https://api.example.com/auth/start",
        fields: [["hidden", "challenge", CHALLENGE]],
        inThePage: true,
      },
    ]);
    expect(document.querySelector("form")).toBeNull();
  });
});

describe("arriving from sign-in", () => {
  it("trades the hand-off and the waiting secret for a session, and keeps the token", async () => {
    awaySigningIn();
    const calls = serve({ "POST /auth/session": OPENED });
    const entries = window.history.length;
    const arrival = land(`/#handoff=${HANDOFF}`);

    // The address is clean before any answer has arrived.
    expect(address()).toBe("/");
    expect(window.location.hash).toBe("");
    expect(window.history.length).toBe(entries);

    expect(await answerOf(arrival)).toEqual({ kind: "signed_in", session: SESSION });
    expect(stored()).toBe(TOKEN);
    expect(hasSession()).toBe(true);
    // The token is all that is kept, and it is kept where every page of the browser reads
    // the same: a tab's own storage is not that.
    expect(Object.keys(window.localStorage)).toEqual([TOKEN_KEY]);
    expect(window.sessionStorage).toHaveLength(0);
    expect(calls).toEqual([
      {
        method: "POST",
        url: "/auth/session",
        authorization: null,
        credentials: "omit",
        storedToken: null,
        body: JSON.stringify({ handoff: HANDOFF, secret: SECRET }),
      },
    ]);
    expect(waitingSecret()).toBeNull();
  });

  it("keeps the path and the query when it takes the fragment out", async () => {
    awaySigningIn();
    serve({ "POST /auth/session": OPENED });
    await answerOf(land(`/runners?sample=empty#handoff=${HANDOFF}`));
    expect(address()).toBe("/runners?sample=empty");
    expect(stored()).toBe(TOKEN);
  });

  it("sends nothing for a hand-off this browser did not begin, and keeps the session it has", async () => {
    // A link somebody made, or an address copied from another browser: no secret waits for it.
    const calls = serve({ "POST /auth/session": OPENED });
    expect(land(`/#handoff=${HANDOFF}`)).toEqual({ kind: "none" });
    expect(address()).toBe("/");
    expect(hasSession()).toBe(false);

    signedIn(OTHER_TOKEN);
    expect(land(`/#handoff=${HANDOFF}`)).toEqual({ kind: "none" });
    expect(stored()).toBe(OTHER_TOKEN);
    expect(calls).toHaveLength(0);
  });

  it("uses a secret for one sign-in", async () => {
    awaySigningIn();
    const calls = serve({ "POST /auth/session": OPENED });
    await answerOf(land(`/#handoff=${HANDOFF}`));
    expect(land(`/#handoff=${HANDOFF}`)).toEqual({ kind: "none" });
    expect(calls).toHaveLength(1);
  });

  it("takes the new session in place of one the browser still had", async () => {
    signedIn(OTHER_TOKEN);
    awaySigningIn();
    serve({ "POST /auth/session": OPENED });
    await answerOf(land(`/#handoff=${HANDOFF}`));
    expect(stored()).toBe(TOKEN);
  });

  it("reads a refusal as no access, with the login the server names, and keeps no token", async () => {
    serve({
      "POST /auth/session": [
        { status: 403, body: { error: "no access", login: "sample-person" } },
        { status: 403 },
      ],
    });
    awaySigningIn();
    expect(await answerOf(land(`/#handoff=${HANDOFF}`))).toEqual({
      kind: "no_access",
      login: "sample-person",
    });
    awaySigningIn();
    expect(await answerOf(land(`/#handoff=${HANDOFF}`))).toEqual({ kind: "no_access", login: null });
    expect(stored()).toBeNull();
  });

  it.each([400, 401])("asks for another sign-in when the server answers %i", async (status) => {
    awaySigningIn();
    serve({ "POST /auth/session": { status, body: { error: "sign in" } } });
    const shown = watchSignIn();
    expect(await answerOf(land(`/#handoff=${HANDOFF}`))).toEqual({
      kind: "signed_out",
      incomplete: true,
    });
    expect(stored()).toBeNull();
    // Whoever asked gets the answer. Nobody else is told.
    expect(shown).not.toHaveBeenCalled();
  });

  it.each<[string, Reply, string]>([
    ["cannot be reached", "unreachable", "The server could not be reached."],
    ["answers with an error", { status: 500 }, "The server answered with an error (500)."],
    ["sends no session", { status: 200, body: { token: TOKEN } }, "The server's answer could not be read."],
    ["sends no token", { status: 200, body: { session: SESSION } }, "The server's answer could not be read."],
    [
      "sends a token of another shape",
      { status: 200, body: { token: "short", session: SESSION } },
      "The server's answer could not be read.",
    ],
    ["sends nothing", { status: 200 }, "The server's answer could not be read."],
  ])("says so, and keeps no token, when the server %s", async (_what, reply, words) => {
    awaySigningIn();
    serve({ "POST /auth/session": reply });
    await expect(answerOf(land(`/#handoff=${HANDOFF}`))).rejects.toThrow(words);
    expect(stored()).toBeNull();
    expect(waitingSecret()).toBeNull();
  });

  it.each([
    "/#handoff=too-short",
    `/#handoff=${"a".repeat(2001)}`,
    `/#handoff=${HANDOFF}&next=/settings`,
    `/#handoff=${HANDOFF}<script>`,
    "/#handoff=",
  ])("ignores the malformed fragment of %s, and still takes it out", (malformed) => {
    awaySigningIn();
    const calls = serve({ "POST /auth/session": OPENED });
    expect(land(malformed)).toEqual({ kind: "none" });
    expect(calls).toHaveLength(0);
    expect(hasSession()).toBe(false);
    expect(address()).toBe("/");
    // The secret still waits for the hand-off it was made for.
    expect(waitingSecret()).toBe(SECRET);
  });

  // A token is never taken from an address, whatever the address calls it.
  it.each(["/#main", `/#token=${TOKEN}`, `/#session=${TOKEN}`, `/?handoff=${HANDOFF}`, "/"])(
    "leaves the address %s alone",
    (other) => {
      awaySigningIn();
      const calls = serve({ "POST /auth/session": OPENED });
      expect(land(other)).toEqual({ kind: "none" });
      expect(stored()).toBeNull();
      expect(address()).toBe(other);
      expect(calls).toHaveLength(0);
    },
  );
});

describe("calls to the server", () => {
  it("sends the token as a bearer header, without cookies, and never in the address", async () => {
    signedIn();
    const calls = serve({
      "GET /api/session": { status: 200, body: SESSION },
      "GET /api/home": { status: 200, body: homeData() },
    });
    expect(await getSession()).toEqual({ kind: "signed_in", session: SESSION });
    expect((await getHomeScreen()).tickets).toHaveLength(5);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "GET /api/session",
      "GET /api/home",
    ]);
    for (const call of calls) {
      expect(call.authorization).toBe(`Bearer ${TOKEN}`);
      expect(call.credentials).toBe("omit");
      expect(call.url).not.toContain(TOKEN);
      expect(call.body).toBeNull();
    }
  });

  it("makes no call when there is no token", async () => {
    const calls = serve({});
    const shown = watchSignIn();
    expect(await getSession()).toEqual({ kind: "signed_out" });
    await expect(getHomeScreen()).rejects.toBeInstanceOf(SignedOutError);
    expect(calls).toHaveLength(0);
    expect(shown).toHaveBeenCalledTimes(1);
  });

  it("does not take a stored value of another shape for a token", async () => {
    signedIn("short");
    const calls = serve({});
    expect(hasSession()).toBe(false);
    expect(await getSession()).toEqual({ kind: "signed_out" });
    expect(calls).toHaveLength(0);
  });

  it("drops the token and shows sign-in when the session check answers 401", async () => {
    signedIn();
    serve({ "GET /api/session": { status: 401 } });
    const shown = watchSignIn();
    expect(await getSession()).toEqual({ kind: "signed_out" });
    expect(stored()).toBeNull();
    expect(hasSession()).toBe(false);
    expect(shown).toHaveBeenCalledTimes(1);
  });

  it("drops the token and shows sign-in when any other call answers 401", async () => {
    signedIn();
    serve({ "GET /api/home": { status: 401, body: { error: "expired" } } });
    const shown = watchSignIn();
    await expect(getHomeScreen()).rejects.toBeInstanceOf(SignedOutError);
    expect(stored()).toBeNull();
    expect(shown).toHaveBeenCalledTimes(1);
  });

  it("leaves a newer token alone when a call made with the old one answers 401", async () => {
    signedIn();
    let answer: (response: Response) => void = () => {};
    const waiting = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    vi.stubGlobal("fetch", vi.fn(() => waiting));
    const shown = watchSignIn();
    const refused = expect(getHomeScreen()).rejects.toBeInstanceOf(SignedOutError);
    signedIn(OTHER_TOKEN);
    answer(new Response(null, { status: 401 }));
    await refused;
    expect(stored()).toBe(OTHER_TOKEN);
    expect(shown).not.toHaveBeenCalled();
  });

  it("reads a 403 on the session check as no access, with the login the server names", async () => {
    signedIn();
    serve({
      "GET /api/session": [
        { status: 403, body: { login: "sample-person" } },
        { status: 403 },
        { status: 403, body: { login: 42 } },
      ],
    });
    const shown = watchSignIn();
    expect(await getSession()).toEqual({ kind: "no_access", login: "sample-person" });
    expect(await getSession()).toEqual({ kind: "no_access", login: null });
    expect(await getSession()).toEqual({ kind: "no_access", login: null });
    // The token stays, so that signing out can still tell the server which session to end.
    expect(stored()).toBe(TOKEN);
    expect(shown).not.toHaveBeenCalled();
  });

  it("shows No access when a later call answers 403: the account left the list", async () => {
    signedIn();
    serve({ "GET /api/home": { status: 403, body: { error: "no access", login: "sample-person" } } });
    const shown = watchSignIn();
    const refused = vi.fn();
    stops.push(onNoAccess(refused));
    await expect(getHomeScreen()).rejects.toBeInstanceOf(SignedOutError);
    expect(refused.mock.calls).toEqual([[{ login: "sample-person" }]]);
    expect(shown).not.toHaveBeenCalled();
    expect(stored()).toBe(TOKEN);
  });

  it("fills in what a session may leave out", async () => {
    signedIn();
    const body = { login: "sample-member", role: "member" };
    serve({ "GET /api/session": { status: 200, body } });
    expect(await getSession()).toEqual({
      kind: "signed_in",
      session: { login: "sample-member", name: null, avatarUrl: null, role: "member" },
    });
  });

  it("says so when the server cannot be reached", async () => {
    signedIn();
    serve({ "GET /api/session": "unreachable", "GET /api/home": "unreachable" });
    await expect(getSession()).rejects.toThrow(ApiError);
    await expect(getHomeScreen()).rejects.toThrow("The server could not be reached.");
    expect(stored()).toBe(TOKEN);
  });

  it("says so when the server answers with an error", async () => {
    signedIn();
    serve({ "GET /api/session": { status: 500 }, "GET /api/home": { status: 503 } });
    await expect(getSession()).rejects.toThrow("The server answered with an error (500).");
    await expect(getHomeScreen()).rejects.toThrow("The server answered with an error (503).");
    expect(stored()).toBe(TOKEN);
  });

  it("names the service that the server could not ask, when it names one in plain words", async () => {
    signedIn();
    serve({
      "GET /api/home": [
        { status: 502, body: { error: "upstream", connector: "Linear" } },
        { status: 502, body: { error: "upstream", connector: "<b>Linear</b>" } },
        { status: 502, body: { error: "upstream", connector: 7 } },
        { status: 502, body: { error: "upstream" } },
        { status: 502 },
      ],
    });
    await expect(getHomeScreen()).rejects.toThrow("Linear could not be reached.");
    for (let attempt = 0; attempt < 4; attempt++) {
      await expect(getHomeScreen()).rejects.toThrow("The server answered with an error (502).");
    }
  });

  it("does not take an answer of the wrong shape", async () => {
    signedIn();
    serve({
      "GET /api/session": [
        { status: 200, body: { login: "sample-person" } },
        { status: 200, body: { login: "sample-person", role: "owner" } },
        { status: 200 },
      ],
      "GET /api/home": [
        { status: 200, body: {} },
        { status: 200, body: { ...homeData(), tickets: "none" } },
        { status: 200, body: [] },
      ],
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(getSession()).rejects.toThrow("The server's answer could not be read.");
      await expect(getHomeScreen()).rejects.toThrow("The server's answer could not be read.");
    }
  });

  it("lets a call be dropped without calling that a failure of the server", async () => {
    signedIn();
    serve({ "GET /api/home": "pending" });
    const abort = new AbortController();
    const dropped = getHomeScreen(abort.signal).catch((cause: unknown) => cause);
    abort.abort();
    const cause = await dropped;
    expect(cause).not.toBeInstanceOf(ApiError);
    expect(cause).toMatchObject({ name: "AbortError" });
  });
});

describe("sending a ticket", () => {
  it("posts its id with the token, and says whether it had the label", async () => {
    signedIn();
    const calls = serve({
      "POST /api/send": [
        { status: 200, body: { ok: true } },
        { status: 200, body: { ok: true, already: true } },
      ],
    });
    expect(await sendTicket("ENG-921")).toEqual({ already: false });
    expect(await sendTicket("ENG-921")).toEqual({ already: true });
    expect(calls[0]).toMatchObject({
      method: "POST",
      url: "/api/send",
      authorization: `Bearer ${TOKEN}`,
      credentials: "omit",
      body: '{"ticket":"ENG-921"}',
    });
  });

  it.each([
    [409, { error: "the ticket is closed" }, "The ticket is closed in Linear."],
    [404, { error: "no such ticket" }, "Linear has no such ticket."],
    [409, { error: "the team has no autopilot label" }, "The team has no autopilot label in Linear."],
    [502, { error: "upstream", connector: "Linear" }, "Linear could not be reached."],
    [500, { error: "boom" }, "The server answered with an error (500)."],
  ])("says why it was refused: %i %j", async (status, body, words) => {
    signedIn();
    serve({ "POST /api/send": { status, body } });
    const refused = sendTicket("ENG-921");
    await expect(refused).rejects.toBeInstanceOf(ApiError);
    await expect(refused).rejects.toMatchObject({ message: words });
  });

  it("shows No access on 403, and sign-in on 401", async () => {
    signedIn();
    serve({
      "POST /api/send": [
        { status: 403, body: { error: "no access", login: "sample-person" } },
        { status: 401 },
      ],
    });
    const refused = vi.fn();
    stops.push(onNoAccess(refused));
    const shown = watchSignIn();
    await expect(sendTicket("ENG-921")).rejects.toBeInstanceOf(SignedOutError);
    expect(refused.mock.calls).toEqual([[{ login: "sample-person" }]]);
    await expect(sendTicket("ENG-921")).rejects.toBeInstanceOf(SignedOutError);
    expect(shown).toHaveBeenCalledTimes(1);
    expect(stored()).toBeNull();
  });
});

describe("signing out", () => {
  it("drops the token first, then tells the server, then shows sign-in", async () => {
    signedIn();
    const order: string[] = [];
    const calls = serve({ "POST /auth/sign-out": { status: 204 } });
    stops.push(onSignedOut(() => order.push(`sign-in shown after ${calls.length} call`)));
    await signOut();
    expect(calls).toEqual([
      {
        method: "POST",
        url: "/auth/sign-out",
        authorization: `Bearer ${TOKEN}`,
        credentials: "omit",
        storedToken: null,
        body: null,
      },
    ]);
    expect(order).toEqual(["sign-in shown after 1 call"]);
    expect(stored()).toBeNull();
    expect(hasSession()).toBe(false);
  });

  it.each([
    ["cannot be reached", "unreachable" as const],
    ["answers with an error", { status: 500 }],
    ["answers 401", { status: 401 }],
  ])("shows sign-in all the same when the server %s", async (_what, reply) => {
    signedIn();
    const calls = serve({ "POST /auth/sign-out": reply });
    const shown = watchSignIn();
    await signOut();
    expect(calls).toHaveLength(1);
    expect(stored()).toBeNull();
    expect(shown).toHaveBeenCalledTimes(1);
  });

  it("does not put the sign-in screen over a session that another tab opened meanwhile", async () => {
    signedIn();
    const answer = held();
    const calls = serve({ "POST /auth/sign-out": answer.reply });
    const shown = watchSignIn();
    const done = signOut();
    expect(calls).toHaveLength(1);
    // While the server is being told, another tab signs in.
    elsewhere(OTHER_TOKEN, { tell: false });
    answer.give({ status: 204 });
    await done;
    expect(shown).not.toHaveBeenCalled();
    expect(stored()).toBe(OTHER_TOKEN);
  });

  it("leaves nothing behind in what the page keeps", async () => {
    signedIn();
    awaySigningIn();
    serve({ "POST /auth/sign-out": { status: 204 } });
    await signOut();
    expect(window.localStorage).toHaveLength(0);
    expect(window.sessionStorage).toHaveLength(0);
  });

  it("works for somebody who has no token, such as an account that was refused", async () => {
    // A sign-in that was begun and never finished is forgotten with it.
    awaySigningIn();
    const calls = serve({ "POST /auth/sign-out": { status: 204 } });
    const shown = watchSignIn();
    await signOut();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.authorization).toBeNull();
    expect(shown).toHaveBeenCalledTimes(1);
    expect(waitingSecret()).toBeNull();
  });
});

describe("another tab of the same browser", () => {
  function watchElsewhere() {
    const told = vi.fn();
    stops.push(onChangedElsewhere(told));
    return told;
  }

  it("is heard when it signs in or out, and when the browser's storage is emptied", () => {
    const told = watchElsewhere();
    elsewhere(TOKEN);
    expect(told).toHaveBeenCalledTimes(1);
    expect(hasSession()).toBe(true);
    elsewhere(null);
    expect(told).toHaveBeenCalledTimes(2);
    expect(hasSession()).toBe(false);
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(told).toHaveBeenCalledTimes(3);
  });

  it("is not heard for anything else that is kept", () => {
    const told = watchElsewhere();
    window.dispatchEvent(new StorageEvent("storage", { key: SECRET_KEY, newValue: SECRET }));
    window.dispatchEvent(new StorageEvent("storage", { key: "something-else", newValue: "x" }));
    expect(told).not.toHaveBeenCalled();
  });

  it("shares its session: a call from here goes out with the token it stored", async () => {
    const calls = serve({ "GET /api/home": { status: 200, body: homeData() } });
    elsewhere(TOKEN, { tell: false });
    await getHomeScreen();
    expect(calls[0]?.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("ends the session here by signing out: nothing more is sent, even untold", async () => {
    // A page the browser put away and shows again as it was left is told nothing meanwhile.
    signedIn();
    const calls = serve({ "GET /api/home": { status: 200, body: homeData() } });
    const shown = watchSignIn();
    elsewhere(null, { tell: false });
    expect(hasSession()).toBe(false);
    expect(await getSession()).toEqual({ kind: "signed_out" });
    await expect(getHomeScreen()).rejects.toBeInstanceOf(SignedOutError);
    expect(shown).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });
});

describe("when the browser refuses to keep anything", () => {
  it("has no session, takes no hand-off, and calls nobody", async () => {
    const refuse = () => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(refuse);
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(refuse);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(refuse);
    const calls = serve({ "POST /auth/session": OPENED });

    expect(hasSession()).toBe(false);
    expect(await getSession()).toEqual({ kind: "signed_out" });
    expect(land(`/#handoff=${HANDOFF}`)).toEqual({ kind: "none" });
    expect(address()).toBe("/");
    await signOut();
    expect(calls.map((call) => call.url)).toEqual(["/auth/sign-out"]);
  });

  it("says so when a session arrives and cannot be kept", async () => {
    awaySigningIn();
    serve({ "POST /auth/session": OPENED });
    const arrival = land(`/#handoff=${HANDOFF}`);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    });
    await expect(answerOf(arrival)).rejects.toThrow(/keeps nothing for this page/);
    expect(hasSession()).toBe(false);
  });
});

describe("the API's address", () => {
  it("is the app's own host when VITE_API_BASE is not set", async () => {
    expect(SIGN_IN_PROVIDER).toBe("GitHub");
    const posted = watchPosting();
    await beginSignIn();
    expect(posted.mock.calls[0]?.[0]).toBe("/auth/start");
  });

  it("goes in front of every path when VITE_API_BASE is set", async () => {
    vi.stubEnv("VITE_API_BASE", "https://api.example.com/");
    vi.resetModules();
    const client = await import("../src/api/client");
    expect(client.API_BASE).toBe("https://api.example.com");

    const posted = watchPosting(client.browser);
    await client.beginSignIn();
    expect(posted.mock.calls).toEqual([
      ["https://api.example.com/auth/start", { challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) }],
    ]);

    const calls = serve({
      "POST https://api.example.com/auth/session": OPENED,
      "GET https://api.example.com/api/session": { status: 200, body: SESSION },
      "POST https://api.example.com/auth/sign-out": { status: 204 },
    });
    window.history.replaceState(null, "", `/#handoff=${HANDOFF}`);
    const arrival = client.arrive();
    expect(arrival.kind === "sign_in" && (await arrival.answer)).toEqual({
      kind: "signed_in",
      session: SESSION,
    });
    expect(await client.getSession()).toEqual({ kind: "signed_in", session: SESSION });
    await client.signOut();
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://api.example.com/auth/session",
      "GET https://api.example.com/api/session",
      "POST https://api.example.com/auth/sign-out",
    ]);
  });
});

describe("sample data", () => {
  it("answers from src/sample, through the same calls, without touching the network", async () => {
    vi.stubEnv("VITE_SAMPLE_DATA", "1");
    vi.resetModules();
    const client = await import("../src/api/client");
    const { getHomeScreen } = await import("../src/screens/home/api");
    expect(client.SAMPLE_DATA).toBe(true);

    const calls = serve({});
    expect(await client.getSession()).toEqual({ kind: "signed_out" });

    // Signing in goes straight to the way back from sign-in: a fragment on the app's own
    // address. From there on everything runs as it does with a server.
    const left = watchLeaving(client.browser);
    const posted = watchPosting(client.browser);
    await client.beginSignIn();
    expect(posted).not.toHaveBeenCalled();
    const where = String(left.mock.calls[0]?.[0]);
    expect(where).toMatch(/^#handoff=[a-z-]+$/);
    window.history.replaceState(null, "", `/${where}`);
    const arrival = client.arrive();
    expect(arrival.kind === "sign_in" && (await arrival.answer).kind).toBe("signed_in");
    expect(window.location.hash).toBe("");

    const session = await client.getSession();
    expect(session.kind).toBe("signed_in");
    const home: HomeData = await getHomeScreen();
    await client.signOut();
    expect(calls).toHaveLength(0);
    expect(client.hasSession()).toBe(false);

    // Made-up data only: invented ticket ids, and every address on example.com.
    expect(home.tickets.length).toBeGreaterThan(0);
    expect(home.gates.length).toBeGreaterThan(3);
    expect(home.activity).toHaveLength(10);
    for (const ticket of home.tickets) expect(ticket.key).toMatch(/^ENG-[89]\d\d$/);
    const addresses = [
      ...home.tickets.flatMap((ticket) => [ticket.url, ticket.pull?.url]),
      ...home.gates.flatMap((gate) => [gate.ticketUrl, gate.action.href]),
      ...home.activity.map((event) => event.url),
    ].filter((url) => url !== null && url !== undefined);
    for (const url of addresses) expect(url).toMatch(/^https:\/\/example\.com\//);
    for (const { status, count } of home.pipeline) {
      expect(home.tickets.filter((ticket) => ticket.status === status)).toHaveLength(count);
    }
  });

  it("judges a backlog, and a sent ticket leaves it for the queue", async () => {
    vi.stubEnv("VITE_SAMPLE_DATA", "1");
    vi.resetModules();
    const client = await import("../src/api/client");
    const { getHomeScreen } = await import("../src/screens/home/api");
    signedIn();
    const calls = serve({});

    // Everyone's: the numbers at the top are the team's, whoever's tickets the list shows.
    const before = await getHomeScreen(undefined, true);
    const backlog = before.backlog ?? [];
    expect(backlog.map((row) => row.readiness)).toContain("ready");
    expect(backlog.map((row) => row.readiness)).toContain("needs_input");
    expect(backlog.map((row) => row.readiness)).toContain("not_suitable");
    for (const row of backlog) expect(row.url).toMatch(/^https:\/\/example\.com\//);
    expect(before.summary?.ready).toBe(backlog.filter((row) => row.readiness === "ready").length);
    const suggested = before.suggested ?? "";
    expect(backlog.find((row) => row.key === suggested)?.readiness).toBe("ready");

    expect(await client.sendTicket(suggested)).toEqual({ already: false });
    expect(await client.sendTicket(suggested)).toEqual({ already: true });
    const after = await getHomeScreen(undefined, true);
    expect(after.backlog?.some((row) => row.key === suggested)).toBe(false);
    expect(after.tickets.find((ticket) => ticket.key === suggested)?.status).toBe("queued");
    expect(after.suggested).not.toBe(suggested);
    await expect(client.sendTicket("ENG-1")).rejects.toMatchObject({
      message: "Linear has no such ticket.",
    });
    expect(calls).toHaveLength(0);
  });

  it("serves a sample ticket's explanations with its page, starting the missing ones as the server does", async () => {
    vi.stubEnv("VITE_SAMPLE_DATA", "1");
    vi.resetModules();
    await import("../src/api/client");
    const { explainFix, getFeature } = await import("../src/screens/development/api");
    signedIn();
    const calls = serve({});
    const stands = async (key: string) =>
      (await getFeature(key)).explanations!.pulls.map((entry) => [entry.pull.number, entry.pull.state, entry.state, entry.waits ?? null]);

    // ENG-911's web half is open and nobody explained it: the page's read starts it.
    expect(await stands("ENG-911")).toEqual([
      [35, "merged", "ready", null],
      [14, "open", "explaining", null],
    ]);
    // One waits for a slot, one could not be written, one is of an older commit: a press starts each.
    expect(await stands("ENG-896")).toEqual([[29, "merged", "none", "Every agent slot is in use. Claude writes it when one is free."]]);
    for (const [key, repo, number, state] of [
      ["ENG-896", "example-org/backend", 29, "none"],
      ["ENG-902", "example-org/backend", 31, "failed"],
      ["ENG-901", "example-org/web", 12, "ready"],
    ] as const) {
      expect((await stands(key))[0]![2], key).toBe(state);
      expect((await explainFix(key, repo, number)).state, key).toBe("explaining");
    }
    expect(calls).toHaveLength(0);
  });

  it("starts from day 0 with ?sample=empty: a backlog, and nothing with Autopilot", async () => {
    vi.stubEnv("VITE_SAMPLE_DATA", "1");
    vi.resetModules();
    const { getHomeScreen } = await import("../src/screens/home/api");
    signedIn();
    window.history.replaceState(null, "", "/?sample=empty");
    const home = await getHomeScreen();
    expect(home.tickets).toEqual([]);
    expect(home.gates).toEqual([]);
    expect(home.backlog?.length).toBeGreaterThan(0);
    expect(home.setup?.find((item) => item.key === "claude")?.state).toBe("unchecked");
  });
});
