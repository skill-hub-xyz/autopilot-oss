import { createDecipheriv, createECDH, createHmac, randomBytes, type ECDH } from "node:crypto";
import type { PushAlert } from "@autopilot/core";
import type { Deps } from "../src/ports";
import { PUSH_KEY_KEY, PUSH_LIST_KEY, makePushKey, type PushBrowser, type PushKey, type PushRequest } from "../src/web/alerts/push";
import { taggedObjects } from "./world";

/** Push messages for tests: a browser's own keys, and reading what Autopilot sent it. */

export const PUSH_ENDPOINT = "https://fcm.googleapis.com/fcm/send/browser-one";

const hmac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();

/** A browser's side of push: its key pair and secret, and the subscription it gives. */
export function browserKeys(endpoint = PUSH_ENDPOINT) {
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  const auth = randomBytes(16);
  return {
    ua,
    auth,
    subscription: { endpoint, keys: { p256dh: ua.getPublicKey("base64url"), auth: auth.toString("base64url") } },
  };
}

/** What a browser reads from a message, as RFC 8291 says it decrypts one. */
export function decrypt(body: Buffer, ua: ECDH, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const idLength = body.readUInt8(20);
  const theirs = body.subarray(21, 21 + idLength);
  const secret = ua.computeSecret(theirs);
  const one = Buffer.from([1]);
  const ikm = hmac(hmac(auth, secret), Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), theirs, one]));
  const prk = hmac(salt, ikm);
  const key = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), one])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), one])).subarray(0, 12);
  const sealed = body.subarray(21 + idLength);
  const decipher = createDecipheriv("aes-128-gcm", key, nonce);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
  if (plain[plain.length - 1] !== 2) throw new Error("not the last record");
  return plain.subarray(0, plain.length - 1).toString("utf8");
}

/** The account that turned alerts on in the browser `pushing` keeps: one of the allowed accounts in the tests. */
export const PUSH_OWNER = { id: 4242, login: "octo-cat" };

/**
 * Alerts set up with one browser that takes them, as a person leaves them after turning alerts
 * on: Autopilot's key and the browser are in the bucket. The push service answers `status`.
 * The browser is PUSH_OWNER's, unless `owner` says another; `accountId: undefined` is a browser
 * kept before owners were kept by number.
 */
export function pushing(
  deps: Deps,
  status: number | (() => number) = 201,
  owner: { login?: string; accountId?: number | undefined } = {},
) {
  const browser = browserKeys();
  const key: PushKey = makePushKey();
  const accountId = "accountId" in owner ? owner.accountId : PUSH_OWNER.id;
  const saved: PushBrowser = {
    ...browser.subscription.keys,
    endpoint: PUSH_ENDPOINT,
    login: owner.login ?? PUSH_OWNER.login,
    ...(accountId !== undefined ? { accountId } : {}),
    at: "2026-12-01T00:00:00.000Z",
  };
  const objects = taggedObjects(
    new Map<string, unknown>([
      [PUSH_KEY_KEY, key],
      [PUSH_LIST_KEY, { v: 1, browsers: [saved] }],
    ]),
  );
  const sent: PushRequest[] = [];
  deps.ui.alerts = {
    objects,
    send: async (request) => {
      sent.push(request);
      return typeof status === "function" ? status() : status;
    },
  };
  return {
    key,
    objects,
    sent,
    /** The alert in the nth message, as the browser reads it. */
    read: (n: number) => JSON.parse(decrypt(sent[n]!.body, browser.ua, browser.auth)) as PushAlert,
  };
}
