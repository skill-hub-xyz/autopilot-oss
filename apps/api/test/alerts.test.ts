import { createECDH, createPublicKey, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signRunToken, signSession, type RunClaims } from "@autopilot/core";
import {
  PUSH_KEY_KEY,
  PUSH_LIST_KEY,
  encryptFor,
  isPushEndpoint,
  PUSH_RESULTS_KEPT,
  makePushKey,
  pushKey,
  questionsAlert,
  sendAlert,
  vapidHeader,
  type PushRequest,
} from "../src/web/alerts/push";
import { PUSH_ENDPOINT, browserKeys, decrypt, pushing } from "./push-support";
import { BRANCH, ISSUE_ID, NOW, REPO, RUN_KEY, http, httpEvent, noted, setup, taggedObjects, type World } from "./world";

/**
 * Alerts on a person's computer, with Autopilot open or not: Autopilot's push key, the browsers
 * that take alerts, and what is pushed to them when a run stops to ask.
 */

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const RUN = "0123456789ab";

const asApp = (method: string, path: string, body = "") =>
  httpEvent(method, path, body, {
    origin: ORIGIN,
    authorization: `Bearer ${signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600 }, RUN_KEY)}`,
    ...(body ? { "content-type": "application/json" } : {}),
  });

const claims = (change: Partial<RunClaims> = {}): RunClaims => ({
  v: 1,
  runId: RUN,
  issueId: ISSUE_ID,
  issueKey: "ENG-42",
  repo: REPO,
  branch: BRANCH,
  exp: NOW / 1000 + 600,
  ...change,
});

const asWorker = (path: string, body: unknown) =>
  httpEvent("POST", path, JSON.stringify(body), {
    authorization: `Bearer ${signRunToken(claims(), RUN_KEY)}`,
    "content-type": "application/json",
  });

const bodyOf = <T>(response: { body: string }) => JSON.parse(response.body) as T;
const b64u = (text: string) => Buffer.from(text, "base64url");

/** What a worker reports when its run stopped to ask. */
const asked = {
  status: "blocked",
  summary: "Claude Code needs answers before it can write the export.",
  details: ["Which format should the export use?", "Should it include archived rows?"],
};

/** Alerts with a bucket and nobody in it yet. */
function emptyAlerts(deps: ReturnType<typeof setup>["deps"]) {
  const objects = taggedObjects();
  deps.ui.alerts = { ...deps.ui.alerts, objects, send: async () => 201 };
  return objects;
}

describe("a pushed message", () => {
  // RFC 8291, Appendix A: the standard's own example, with its keys and salt.
  it("is encrypted for the browser as RFC 8291 says, byte for byte", () => {
    const sender = createECDH("prime256v1");
    sender.setPrivateKey(b64u("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"));
    expect(sender.getPublicKey("base64url")).toBe(
      "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
    );
    const body = encryptFor(
      Buffer.from("When I grow up, I want to be a watermelon"),
      {
        p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        auth: "BTBZMqHH6r4Tts7J_aSIgg",
      },
      b64u("DGv6ra1nlYgDCS1FRnbzlw"),
      sender,
    );
    expect(body.toString("base64url")).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("is signed with Autopilot's key, for the push service's origin, for 12 hours, with its address", () => {
    const key = makePushKey();
    const header = vapidHeader("https://fcm.googleapis.com/fcm/send/abc", key, "https://autopilot.test", NOW);
    const [, token, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header) ?? [];
    expect(k).toBe(key.publicKey);
    const [head, body, signature] = token!.split(".");
    expect(JSON.parse(b64u(head!).toString())).toEqual({ typ: "JWT", alg: "ES256" });
    expect(JSON.parse(b64u(body!).toString())).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: NOW / 1000 + 12 * 60 * 60,
      sub: "https://autopilot.test",
    });
    const pub = b64u(key.publicKey);
    const publicKey = createPublicKey({
      key: { kty: "EC", crv: "P-256", x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33).toString("base64url") },
      format: "jwk",
    });
    expect(verify("sha256", Buffer.from(`${head}.${body}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, b64u(signature!))).toBe(true);
  });

  it("keeps a private key whose first byte is zero whole, and reads back one saved without it", async () => {
    // Node gives such a key in 31 bytes: one new key in 256 is one.
    const text = (bytes: Buffer) => bytes.toString("base64url");
    const ecdh = createECDH("prime256v1");
    const scalar = Buffer.alloc(32, 7);
    scalar[0] = 0;
    ecdh.setPrivateKey(scalar);
    expect(ecdh.getPrivateKey()).toHaveLength(31);
    const short = { v: 1, publicKey: text(ecdh.getPublicKey()), privateKey: text(ecdh.getPrivateKey()) };
    const read = await pushKey(taggedObjects(new Map<string, unknown>([[PUSH_KEY_KEY, short]])), false);
    expect(read).toEqual({ ...short, privateKey: text(scalar) });
    // It signs as the key it is.
    const header = vapidHeader("https://fcm.googleapis.com/fcm/send/abc", read!, "https://autopilot.test", NOW);
    const [, token] = /^vapid t=([^,]+), k=(.+)$/.exec(header) ?? [];
    const [head, body, signature] = token!.split(".");
    const pub = ecdh.getPublicKey();
    const publicKey = createPublicKey({
      key: { kty: "EC", crv: "P-256", x: text(pub.subarray(1, 33)), y: text(pub.subarray(33)) },
      format: "jwk",
    });
    expect(verify("sha256", Buffer.from(`${head}.${body}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, b64u(signature!))).toBe(true);
    // Every key made has all 32 bytes.
    for (let i = 0; i < 600; i++) expect(b64u(makePushKey().privateKey)).toHaveLength(32);
  });

  it("goes only to the push services of Chrome, Firefox, Safari and Edge, over https", () => {
    for (const ok of [
      "https://fcm.googleapis.com/fcm/send/abc",
      "https://updates.push.services.mozilla.com/wpush/v2/abc",
      "https://web.push.apple.com/abc",
      "https://wns2-bl2p.notify.windows.com/w/?token=abc",
    ]) {
      expect(isPushEndpoint(ok)).toBe(true);
    }
    for (const no of [
      "http://fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com:8443/fcm/send/abc",
      "https://user@fcm.googleapis.com/abc",
      "https://fcm.googleapis.com.example.com/abc",
      "https://169.254.169.254/latest/meta-data",
      "https://example.com/push",
      "not a url",
      42,
    ]) {
      expect(isPushEndpoint(no)).toBe(false);
    }
  });
});

describe("turning alerts on in a browser", () => {
  it("gives Autopilot's public key, made once and kept", async () => {
    const { deps } = setup({ web: WEB_ON });
    const objects = emptyAlerts(deps);
    const first = await http(asApp("GET", "/api/alerts/push"), deps);
    expect(first.statusCode).toBe(200);
    const { key } = bodyOf<{ key: string }>(first);
    expect(b64u(key)).toHaveLength(65);
    expect(objects.saved.get(PUSH_KEY_KEY)).toMatchObject({ v: 1, publicKey: key });
    const again = await http(asApp("GET", "/api/alerts/push"), deps);
    expect(bodyOf<{ key: string }>(again).key).toBe(key);
    // Only the public half leaves Autopilot.
    expect(first.body).not.toContain((objects.saved.get(PUSH_KEY_KEY) as { privateKey: string }).privateKey);
  });

  it("keeps the browser, once, with who turned them on, and sends it one alert at once so they see it", async () => {
    const { deps } = setup({ web: WEB_ON });
    const objects = emptyAlerts(deps);
    const sent: PushRequest[] = [];
    deps.ui.alerts.send = async (request) => {
      sent.push(request);
      return 201;
    };
    const { subscription, ua, auth } = browserKeys();
    // The page asks for the key before it subscribes.
    expect((await http(asApp("GET", "/api/alerts/push"), deps)).statusCode).toBe(200);
    const at = new Date(NOW).toISOString();
    const answers: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      const on = await http(asApp("POST", "/api/alerts/push", JSON.stringify(subscription)), deps);
      expect(on.statusCode).toBe(200);
      answers.push(bodyOf(on));
    }
    // The answer says what the push service said to that first alert; told again, there is none.
    expect(answers).toEqual([{ ok: true, first: { id: "autopilot:alerts-on", at, ok: true, status: 201 } }, { ok: true }]);
    // What the push service said is kept with the browser, and stays when it is told again.
    expect(objects.saved.get(PUSH_LIST_KEY)).toEqual({
      v: 1,
      browsers: [
        {
          endpoint: PUSH_ENDPOINT,
          ...subscription.keys,
          login: "octo-cat",
          accountId: 4242,
          at,
          results: [{ id: "autopilot:alerts-on", at, status: 201 }],
        },
      ],
    });
    expect(noted(deps)).toContain("POST /api/alerts/push | octo-cat turned alerts on in a browser");
    // Told again on a later visit: no second alert.
    expect(sent.map((request) => request.endpoint)).toEqual([PUSH_ENDPOINT]);
    expect(JSON.parse(decrypt(sent[0]!.body, ua, auth))).toEqual({
      v: 1,
      id: "autopilot:alerts-on",
      title: "Autopilot alerts are on",
      body: "When Claude asks, an alert like this one comes to this computer, with Autopilot open or not.",
      path: "/",
    });
  });

  it("refuses an address that is not a push service's, and keys that are not a browser's", async () => {
    const { deps } = setup({ web: WEB_ON });
    const objects = emptyAlerts(deps);
    const { subscription } = browserKeys();
    for (const body of [
      { ...subscription, endpoint: "https://example.com/push" },
      { ...subscription, keys: { ...subscription.keys, p256dh: "short" } },
      { ...subscription, keys: { ...subscription.keys, auth: "" } },
      { endpoint: PUSH_ENDPOINT },
    ]) {
      const refused = await http(asApp("POST", "/api/alerts/push", JSON.stringify(body)), deps);
      expect(refused.statusCode).toBe(400);
    }
    expect(objects.saved.size).toBe(0);
  });

  it("forgets the browser when they are turned off", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps);
    const off = await http(asApp("POST", "/api/alerts/push/off", JSON.stringify({ endpoint: PUSH_ENDPOINT })), deps);
    expect(off.statusCode).toBe(200);
    expect(push.objects.saved.get(PUSH_LIST_KEY)).toEqual({ v: 1, browsers: [] });
  });

  it("says so when there is no bucket to keep them in", async () => {
    const { deps } = setup({ web: WEB_ON });
    const refused = await http(asApp("GET", "/api/alerts/push"), deps);
    expect(refused.statusCode).toBe(409);
  });
});

describe("seeing whether alerts go out", () => {
  const at = new Date(NOW).toISOString();
  const about = (endpoint = PUSH_ENDPOINT) => JSON.stringify({ endpoint });
  const browsersOf = (objects: { saved: Map<string, unknown> }) =>
    (objects.saved.get(PUSH_LIST_KEY) as { browsers: { endpoint: string; results?: unknown }[] }).browsers;
  /** The alert for the run that stopped to ask: its id is the questions card's, as the frame's ask has it. */
  const ASK = `ENG-42:${RUN}`;
  const TEST = `autopilot:test:${NOW}`;

  it("keeps what each browser's push service said to each alert, taken or not", async () => {
    const taken = setup({ web: WEB_ON });
    const push = pushing(taken.deps);
    await http(asWorker("/runs/result", asked), taken.deps);
    // With which alert it was, so that an open page that sees the ask can tell whether its alert went out.
    expect(browsersOf(push.objects)).toMatchObject([{ endpoint: PUSH_ENDPOINT, login: "octo-cat", results: [{ id: ASK, at, status: 201 }] }]);

    const refused = setup({ web: WEB_ON });
    const no = pushing(refused.deps, 403);
    await http(asWorker("/runs/result", asked), refused.deps);
    expect(browsersOf(no.objects)).toMatchObject([{ endpoint: PUSH_ENDPOINT, results: [{ id: ASK, at, status: 403 }] }]);
    expect(noted(refused.deps)).toContain(`push | ENG-42:${RUN}: 0 sent, 1 failed (403)`);

    const down = setup({ web: WEB_ON });
    const out = pushing(down.deps, () => {
      throw new Error("timed out");
    });
    await http(asWorker("/runs/result", asked), down.deps);
    expect(browsersOf(out.objects)).toMatchObject([{ endpoint: PUSH_ENDPOINT, results: [{ id: ASK, at, status: 0 }] }]);
  });

  it("says where a browser's alerts stand: whether Autopilot pushes to it, and what became of the last one", async () => {
    const { deps } = setup({ web: WEB_ON });
    pushing(deps);
    const state = () => http(asApp("POST", "/api/alerts/push/state", about()), deps);
    // On the list, and nothing sent yet.
    expect(bodyOf(await state())).toEqual({ listed: true, last: null });
    await http(asWorker("/runs/result", asked), deps);
    expect(bodyOf(await state())).toEqual({ listed: true, last: { id: ASK, at, ok: true, status: 201 } });
    // A browser Autopilot does not push to.
    const other = await http(asApp("POST", "/api/alerts/push/state", about("https://fcm.googleapis.com/fcm/send/another")), deps);
    expect(bodyOf(other)).toEqual({ listed: false, last: null });
    // It says so of nothing but a push service's address, and not without a bucket.
    expect((await http(asApp("POST", "/api/alerts/push/state", about("https://example.com/push")), deps)).statusCode).toBe(400);
    expect((await http(asApp("POST", "/api/alerts/push/state", about()), setup({ web: WEB_ON }).deps)).statusCode).toBe(409);
  });

  it("sends the browser that asks a test alert, and says what its push service said", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps);
    const second = browserKeys("https://fcm.googleapis.com/fcm/send/browser-two");
    const list = push.objects.saved.get(PUSH_LIST_KEY) as { v: 1; browsers: unknown[] };
    list.browsers.push({ endpoint: second.subscription.endpoint, ...second.subscription.keys, login: "hubot", at });

    const tested = await http(asApp("POST", "/api/alerts/push/test", about()), deps);
    expect(tested.statusCode).toBe(200);
    expect(bodyOf(tested)).toEqual({ listed: true, last: { id: TEST, at, ok: true, status: 201 } });
    // To that browser alone, and each test under an id of its own, so a second one shows again.
    expect(push.sent.map((request) => request.endpoint)).toEqual([PUSH_ENDPOINT]);
    expect(push.read(0)).toEqual({
      v: 1,
      id: TEST,
      title: "Autopilot test alert",
      body: "Alerts reach this computer. When Claude asks, one like this comes, with Autopilot open or not.",
      path: "/",
    });
    expect(noted(deps)).toContain("POST /api/alerts/push/test | octo-cat sent a browser a test alert");
    // Kept with that browser, and not with the other.
    expect(browsersOf(push.objects)).toMatchObject([{ endpoint: PUSH_ENDPOINT, results: [{ id: TEST, at, status: 201 }] }, { login: "hubot" }]);
    expect(browsersOf(push.objects)[1]).not.toHaveProperty("results");
  });

  it("says when the push service did not take the test, and forgets a browser it says is gone", async () => {
    const refused = setup({ web: WEB_ON });
    pushing(refused.deps, 403);
    const no = await http(asApp("POST", "/api/alerts/push/test", about()), refused.deps);
    expect(bodyOf(no)).toEqual({ listed: true, last: { id: TEST, at, ok: false, status: 403 } });

    const gone = setup({ web: WEB_ON });
    const push = pushing(gone.deps, 410);
    const left = await http(asApp("POST", "/api/alerts/push/test", about()), gone.deps);
    expect(bodyOf(left)).toEqual({ listed: false, last: null });
    expect(push.objects.saved.get(PUSH_LIST_KEY)).toEqual({ v: 1, browsers: [] });
  });

  it("sends no test to a browser Autopilot does not push to, nor to an address that is not a push service's", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps);
    const other = await http(asApp("POST", "/api/alerts/push/test", about("https://fcm.googleapis.com/fcm/send/another")), deps);
    expect(bodyOf(other)).toEqual({ listed: false, last: null });
    expect((await http(asApp("POST", "/api/alerts/push/test", about("https://example.com/push")), deps)).statusCode).toBe(400);
    expect(push.sent).toHaveLength(0);
    // Signed out, nothing answers.
    expect((await http(httpEvent("POST", "/api/alerts/push/test", about(), { origin: ORIGIN, "content-type": "application/json" }), deps)).statusCode).toBe(401);
    expect(push.sent).toHaveLength(0);
  });

  it("reads a list from before results were kept, and one whose result it cannot read", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps);
    const list = push.objects.saved.get(PUSH_LIST_KEY) as { browsers: Record<string, unknown>[] };
    const state = async () => bodyOf(await http(asApp("POST", "/api/alerts/push/state", about()), deps));
    expect(await state()).toEqual({ listed: true, last: null });
    for (const last of [{ id: ASK, at: 7, status: "ok" }, { at, status: 201 }, { id: ASK, at, status: 201.5 }, "taken"]) {
      list.browsers[0]!.last = last;
      expect(await state()).toEqual({ listed: true, last: null });
    }
    // The browser is still pushed to, and what its push service says next takes the place of what could not be read.
    await http(asWorker("/runs/result", asked), deps);
    expect(push.sent).toHaveLength(1);
    expect(await state()).toEqual({ listed: true, last: { id: ASK, at, ok: true, status: 201 } });
  });
});

describe("a run that stops to ask", () => {

  it("is pushed to every browser that takes alerts, to be answered on the ticket's page", async () => {
    const { deps, comments } = setup({ web: WEB_ON });
    const push = pushing(deps);
    const response = await http(asWorker("/runs/result", asked), deps);
    expect(response.statusCode).toBe(200);
    expect(comments).toHaveLength(1);
    expect(push.sent).toHaveLength(1);
    expect(push.sent[0]!.endpoint).toBe(PUSH_ENDPOINT);
    expect(push.sent[0]!.headers).toMatchObject({ "Content-Encoding": "aes128gcm", TTL: "86400", Urgency: "high" });
    expect(push.sent[0]!.headers.Authorization).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
    expect(push.read(0)).toEqual({
      v: 1,
      id: `ENG-42:${RUN}`,
      title: "Claude asks on ENG-42",
      body: "Which format should the export use?",
      path: "/features/ENG-42",
    });
  });

  it("is not pushed again when its session paused with the question open: that went out when Claude asked", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps);
    await http(asWorker("/runs/result", { ...asked, paused: true }), deps);
    expect(push.sent).toHaveLength(0);
  });

  it("says a long question in a few lines: an alert shows no more, and a push service takes no more", () => {
    const alert = questionsAlert(RUN, "ENG-42", [`Which ${"very ".repeat(200)}long name?`]);
    expect(alert.body).toHaveLength(300);
    expect(alert.body.endsWith("…")).toBe(true);
  });

  it("pushes no question for a run that ended for another reason: that is a stop (moments.test.ts)", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps);
    await http(asWorker("/runs/result", { status: "failed", summary: "The tests did not pass." }), deps);
    expect(push.sent.map((_, n) => push.read(n).id)).toEqual([`stop:${RUN}`]);
  });

  it("forgets a browser its push service says is gone, and keeps its result whatever the push does", async () => {
    const gone = setup({ web: WEB_ON });
    const push = pushing(gone.deps, 410);
    expect((await http(asWorker("/runs/result", asked), gone.deps)).statusCode).toBe(200);
    expect(push.objects.saved.get(PUSH_LIST_KEY)).toEqual({ v: 1, browsers: [] });
    expect(noted(gone.deps)).toContain(`push | ENG-42:${RUN}: 0 sent, 1 gone`);

    const down = setup({ web: WEB_ON });
    pushing(down.deps, () => {
      throw new Error("timed out");
    });
    expect((await http(asWorker("/runs/result", asked), down.deps)).statusCode).toBe(200);
    expect(noted(down.deps)).toContain(`push | ENG-42:${RUN}: 0 sent, 1 failed (0)`);
  });
});

describe("who an alert goes to", () => {
  const at = new Date(NOW).toISOString();
  const OTHER = "https://fcm.googleapis.com/fcm/send/browser-two";
  const listOf = (objects: { saved: Map<string, unknown> }) =>
    (objects.saved.get(PUSH_LIST_KEY) as { browsers: { endpoint: string; login: string; accountId?: number; at: string; results?: unknown[] }[] }).browsers;
  const DAY = 24 * 60 * 60_000;
  /** When the first browser was saved. */
  const savedAt = (objects: { saved: Map<string, unknown> }, ms: number) => {
    listOf(objects)[0]!.at = new Date(ms).toISOString();
  };
  /** A second browser, kept as `pushing` keeps its own. */
  const another = (objects: { saved: Map<string, unknown> }, owner: { login: string; accountId?: number }) => {
    const { subscription } = browserKeys(OTHER);
    listOf(objects).push({ endpoint: OTHER, ...subscription.keys, ...owner, at: "2026-12-01T00:00:00.000Z" } as never);
  };

  it("goes only to the browsers of the allowed accounts, and forgets those of an account taken off the list", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps);
    // Alice turned alerts on, and has since been taken off the list.
    another(push.objects, { login: "alice", accountId: 777 });
    await http(asWorker("/runs/result", asked), deps);
    expect(push.sent.map((request) => request.endpoint)).toEqual([PUSH_ENDPOINT]);
    expect(listOf(push.objects).map((browser) => browser.endpoint)).toEqual([PUSH_ENDPOINT]);
    expect(noted(deps)).toContain(`push | ENG-42:${RUN}: 1 sent, 1 forgotten: not one of the allowed accounts`);
    // Nothing of the browser is said: not its address.
    expect(noted(deps).join("\n")).not.toContain(OTHER);
  });

  it("checks the owner whoever sends: a test or first alert to one browser too", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps, 201, { login: "alice", accountId: 777 });
    const sent = await sendAlert(deps, questionsAlert(RUN, "ENG-42", ["Which?"]), ORIGIN, PUSH_ENDPOINT);
    expect(sent).toEqual([]);
    expect(push.sent).toHaveLength(0);
    expect(listOf(push.objects)).toEqual([]);
  });

  it("sends nothing to a browser kept with only a login, and never asks GitHub whose that login is now", async () => {
    // The login may have changed hands: another account that may use Autopilot could hold it now.
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps, 201, { accountId: undefined });
    savedAt(push.objects, NOW - DAY);
    const before = structuredClone(push.objects.saved.get(PUSH_LIST_KEY));
    await http(asWorker("/runs/result", asked), deps);
    expect(push.sent).toHaveLength(0);
    // Kept as it was, for its owner to sign in from it again.
    expect(push.objects.saved.get(PUSH_LIST_KEY)).toEqual(before);
    expect(noted(deps)).toContain(`push | ENG-42:${RUN}: 0 sent, 1 held back: not signed in there since owners are kept by account`);
  });

  it("forgets a browser kept with only a login 30 days after it was saved", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps, 201, { accountId: undefined });
    savedAt(push.objects, NOW - 30 * DAY + 1);
    await sendAlert(deps, questionsAlert(RUN, "ENG-42", ["Which?"]), ORIGIN);
    expect(listOf(push.objects)).toHaveLength(1);
    savedAt(push.objects, NOW - 30 * DAY);
    await sendAlert(deps, questionsAlert("0123456789ac", "ENG-42", ["Which?"]), ORIGIN);
    expect(push.sent).toHaveLength(0);
    expect(listOf(push.objects)).toEqual([]);
  });

  it("sends to a browser kept with only a login once its owner signed in from it", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps, 201, { accountId: undefined });
    savedAt(push.objects, NOW - DAY);
    await http(asApp("POST", "/api/alerts/push/state", JSON.stringify({ endpoint: PUSH_ENDPOINT })), deps);
    await sendAlert(deps, questionsAlert(RUN, "ENG-42", ["Which?"]), ORIGIN);
    expect(push.sent).toHaveLength(1);
  });

  it("keeps whose a browser is when its owner asks where its alerts stand, without asking GitHub", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps, 201, { accountId: undefined });
    const state = await http(asApp("POST", "/api/alerts/push/state", JSON.stringify({ endpoint: PUSH_ENDPOINT })), deps);
    expect(bodyOf(state)).toEqual({ listed: true, last: null });
    expect(listOf(push.objects)[0]!.accountId).toBe(4242);
    // Another person's browser is left as it is.
    const other = setup({ web: WEB_ON });
    const theirs = pushing(other.deps, 201, { login: "hubot", accountId: undefined });
    await http(asApp("POST", "/api/alerts/push/state", JSON.stringify({ endpoint: PUSH_ENDPOINT })), other.deps);
    expect(listOf(theirs.objects)[0]).not.toHaveProperty("accountId");
  });

  it("sends nothing, and forgets nothing, while the web app's list of accounts is not set", async () => {
    const { deps } = setup();
    const push = pushing(deps);
    await http(asWorker("/runs/result", asked), deps);
    expect(push.sent).toHaveLength(0);
    expect(listOf(push.objects)).toHaveLength(1);
    expect(noted(deps)).toContain(`push | ENG-42:${RUN} not sent: the web app's list of accounts is not set`);
  });
});

describe("what an open page asks of each ask's alert", () => {
  const at = new Date(NOW).toISOString();
  const FIRST = questionsAlert("aaaaaaaaaaaa", "ENG-42", ["Which?"]);
  const SECOND = questionsAlert("bbbbbbbbbbbb", "ENG-43", ["Which?"]);
  const stateOf = async (deps: ReturnType<typeof setup>["deps"], ids?: unknown) =>
    http(asApp("POST", "/api/alerts/push/state", JSON.stringify({ endpoint: PUSH_ENDPOINT, ...(ids === undefined ? {} : { ids }) })), deps);

  it("says what became of each, when the first did not go out and the second did", async () => {
    const { deps } = setup({ web: WEB_ON });
    const statuses = [500, 201];
    pushing(deps, () => statuses.shift()!);
    await sendAlert(deps, FIRST, ORIGIN);
    await sendAlert(deps, SECOND, ORIGIN);
    const answer = await stateOf(deps, [FIRST.id, SECOND.id, "ENG-99:never-sent"]);
    expect(bodyOf(answer)).toEqual({
      listed: true,
      last: { id: SECOND.id, at, ok: true, status: 201 },
      results: [
        { id: FIRST.id, at, ok: false, status: 500 },
        { id: SECOND.id, at, ok: true, status: 201 },
      ],
    });
  });

  it("keeps the last few, and reads what a list from before kept: the last alert alone", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps);
    const list = push.objects.saved.get(PUSH_LIST_KEY) as { browsers: Record<string, unknown>[] };
    list.browsers[0]!.last = { id: FIRST.id, at, status: 201 };
    expect(bodyOf(await stateOf(deps, [FIRST.id]))).toEqual({
      listed: true,
      last: { id: FIRST.id, at, ok: true, status: 201 },
      results: [{ id: FIRST.id, at, ok: true, status: 201 }],
    });
    for (let i = 0; i < PUSH_RESULTS_KEPT + 5; i++) await sendAlert(deps, questionsAlert(`run${String(i).padStart(9, "0")}`, "ENG-42", ["Which?"]), ORIGIN);
    const kept = (push.objects.saved.get(PUSH_LIST_KEY) as { browsers: { results: { id: string }[] }[] }).browsers[0]!.results;
    expect(kept).toHaveLength(PUSH_RESULTS_KEPT);
    expect(kept.at(-1)!.id).toBe(`ENG-42:run${String(PUSH_RESULTS_KEPT + 4).padStart(9, "0")}`);
  });

  it("refuses a list of asks that is not one", async () => {
    const { deps } = setup({ web: WEB_ON });
    pushing(deps);
    for (const ids of ["ENG-42", [42], [""], Array.from({ length: 21 }, (_, i) => `a${i}`)]) {
      expect((await stateOf(deps, ids)).statusCode).toBe(400);
    }
  });
});
