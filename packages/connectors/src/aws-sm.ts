import {
  CreateSecretCommand,
  DeleteSecretCommand,
  DescribeSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";

/**
 * Secrets Manager, as the web app's Settings use it: when a secret last changed, and the MCP
 * servers' tokens. The other secret reads are in aws.ts.
 */

type SecretsLike = Pick<SecretsManagerClient, "send">;

/** Secrets Manager keeps at most 65,536 bytes in a value. A token secret stays well under. */
export const MAX_TOKEN_SECRET_BYTES = 60_000;

export interface SecretDates {
  /** ISO 8601. Null when Secrets Manager does not say. */
  createdAt: string | null;
  changedAt: string | null;
}

const isoOf = (date: Date | undefined): string | null =>
  date instanceof Date && !Number.isNaN(date.getTime()) ? date.toISOString() : null;

/** When a secret was made and when its value last changed. Never the value itself. */
export async function secretDates(
  secretId: string,
  client: SecretsLike = new SecretsManagerClient({}),
): Promise<SecretDates> {
  const result = await client.send(new DescribeSecretCommand({ SecretId: secretId }));
  return { createdAt: isoOf(result.CreatedDate), changedAt: isoOf(result.LastChangedDate) };
}

/**
 * One version of the token secret: Secrets Manager's id for it, and when the version it was
 * written over was made, as AWS dated it (`after`, ISO 8601; null when it was written over no
 * value). PutSecretValue gives back no date, but a version AWS dated later than `after` came
 * after that one: it is this version or a later one (or one made by hand in the instant between
 * the read and the write). Only AWS's dates are set against each other, never the control
 * function's clock, which may be minutes apart from AWS's. `after` is left out for a version
 * noted before versions carried it: only that version itself is known to hold its changes.
 */
export interface SecretVersion {
  id: string;
  after?: string | null;
}

/** How a change reads the token secret. */
export interface TokenRead {
  /**
   * The version to start from: the last one written. Secrets Manager's reads are eventually
   * consistent, so the version it calls current may for a while be an older one. Null or
   * left out: the current one.
   */
  from?: SecretVersion | null;
  /** Stops every request to Secrets Manager. */
  signal?: AbortSignal;
}

/** What a change wrote: the new version, and the keys that have a token now. */
export interface TokenWrite {
  version: SecretVersion;
  keys: string[];
}

/** How many times, and how far apart, a version just written is asked for before it can be read. */
const VERSION_TRIES = 8;
const VERSION_WAIT_MS = 250;

const MISSING = Symbol("missing");

/** One version as read: its value, which version it is, and when AWS made it (NaN when AWS did not say). */
interface SecretRead {
  text: string;
  versionId: string | null;
  createdAt: number;
}

/**
 * A version read holds every change up to `from` when it is that version, or AWS dated it later
 * than the version `from` was written over (any version, when that was no value; none but
 * `from` itself, when that is not known).
 */
const isAsNew = (read: SecretRead, from: SecretVersion) =>
  read.versionId === from.id ||
  from.after === null ||
  (from.after !== undefined && read.createdAt > Date.parse(from.after));

/** The value read, and when AWS made the version it came from: null when the secret had no value. */
interface Value {
  all: Record<string, unknown>;
  madeAt: number | null;
  /** The version read. Null when the secret had no value, or AWS did not say. */
  versionId: string | null;
}

const valueOf = (read: SecretRead | typeof MISSING): Value =>
  read === MISSING
    ? { all: {}, madeAt: null, versionId: null }
    : { all: parsed(read.text), madeAt: read.createdAt, versionId: read.versionId };

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

/**
 * A secret whose value is one JSON object, read as of the version the last change wrote and
 * written whole: see TokenSecret and KeyedSecret.
 */
class JsonSecret {
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(
    protected readonly secretId: string,
    protected readonly client: SecretsLike = new SecretsManagerClient({}),
    options: { sleep?: (ms: number, signal?: AbortSignal) => Promise<void> } = {},
  ) {
    this.sleep = options.sleep ?? wait;
  }

  /**
   * The whole value, as of `from` when given. Keys that are not tokens are kept as they are,
   * and written back so.
   *
   * The current version is read first. It is used when it is the version `from` names, or AWS
   * dated it later than the version `from` was written over: then it holds every change since,
   * also one made by hand (a token removed in the console stays removed). Otherwise it may be
   * older than `from`, as Secrets Manager's reads lag, and `from` itself is read, asked for
   * again briefly while it cannot be read yet. If it still cannot be read, the current version
   * is read once more, and nothing is read unless it is now as new: a change made over an older
   * version could lose a token, or bring back one that was removed. A secret with no value at
   * all, whose version `from` is gone (it was made again), reads as empty: unless `from` was
   * written over no value, as the secret's first. Then no value may only be a read that lags
   * behind that first write, and reading it as empty would lose its token, so nothing is read.
   * (Should such a secret be made again with no value, a value put in by hand, even {}, lets
   * changes go on.) A version noted before versions carried a date is read by its id; when it
   * cannot be, it was noted long before and is gone, and the current version is the latest.
   */
  protected async read({ from, signal }: TokenRead): Promise<Value> {
    const current = await this.get(undefined, signal);
    // A secret made without a value has none to read yet. A secret that is not there at all
    // says so again when the first token is written.
    if (!from) return valueOf(current);
    if (current !== MISSING && isAsNew(current, from)) return valueOf(current);
    for (let attempt = 0; attempt < VERSION_TRIES; attempt++) {
      if (attempt > 0) await this.sleep(VERSION_WAIT_MS, signal);
      const noted = await this.get(from.id, signal);
      if (noted !== MISSING) return valueOf(noted);
    }
    const last = await this.get(undefined, signal);
    if (last !== MISSING && isAsNew(last, from)) return valueOf(last);
    if (from.after === undefined) return valueOf(last);
    if (last === MISSING && from.after !== null) return valueOf(last);
    throw new TokenSecretBehind();
  }

  /** One version, or the current one. MISSING when Secrets Manager has no such value. */
  protected async get(versionId: string | undefined, signal?: AbortSignal): Promise<SecretRead | typeof MISSING> {
    try {
      const result = await this.client.send(
        new GetSecretValueCommand({ SecretId: this.secretId, ...(versionId ? { VersionId: versionId } : {}) }),
        { abortSignal: signal },
      );
      return {
        text: result.SecretString ?? "",
        versionId: result.VersionId ?? null,
        createdAt: result.CreatedDate instanceof Date ? result.CreatedDate.getTime() : Number.NaN,
      };
    } catch (error) {
      if (error instanceof Error && error.name === "ResourceNotFoundException") return MISSING;
      throw error;
    }
  }

  /** Writes the value whole, over the version it was read from, and says which version it made. */
  protected async write({ all, madeAt }: Value, signal?: AbortSignal): Promise<TokenWrite> {
    // Without AWS's date for the version written over, the next change could not tell a newer
    // version from an older one: so nothing is written.
    if (madeAt !== null && Number.isNaN(madeAt)) throw new Error("Secrets Manager gave no date for the token secret's version");
    const text = JSON.stringify(all);
    if (Buffer.byteLength(text, "utf8") > MAX_TOKEN_SECRET_BYTES) throw new TokenSecretFull();
    const result = await this.client.send(new PutSecretValueCommand({ SecretId: this.secretId, SecretString: text }), {
      abortSignal: signal,
    });
    if (!result.VersionId) throw new Error("Secrets Manager named no version for the tokens it kept");
    const after = madeAt === null ? null : new Date(madeAt).toISOString();
    return { version: { id: result.VersionId, after }, keys: keysOf(all) };
  }
}

/**
 * A secret whose value is one JSON object of tokens by key: the MCP servers' tokens. A key
 * starts with its server's id, and the caller puts more after an "@" (Settings puts the
 * origin the token was saved for). Tokens go in and are forgotten here, and only their keys
 * come out: no caller is handed a token back. The worker gets the whole object in its
 * environment, from the task definition.
 *
 * A server has at most one token: keeping one forgets the server's others in the same write.
 * Secrets Manager cannot change one key of a value, so each change reads the value and
 * writes it whole. Two changes in the same moment could lose one of them: the caller makes
 * them one at a time (Settings holds a lease while it changes the servers). And a change
 * starts from the version the one before it wrote (`from`), not from whatever Secrets
 * Manager calls current just then, which may still be older.
 */
export class TokenSecret extends JsonSecret {
  /** The keys that have a token. */
  async keys(read: TokenRead = {}): Promise<string[]> {
    return keysOf((await this.read(read)).all);
  }

  /** Keeps `token` under `key`, and forgets every other token of the server `id`. */
  async set(id: string, key: string, token: string, read: TokenRead = {}): Promise<TokenWrite> {
    if (!ofServer(key, id)) throw new Error("A token's key must start with its server's id");
    const value = await this.read(read);
    for (const one of Object.keys(value.all)) if (ofServer(one, id)) delete value.all[one];
    value.all[key] = token;
    return await this.write(value, read.signal);
  }

  /**
   * Keeps the token of the server `id` that is under `from` under `to` instead, and forgets its
   * others, in one write: for a server moved from one of a service's hosts to another. A token
   * already under `to`, where a move that stopped before its server was saved left it, stays
   * there. The token never leaves this code. Null when there is none under either: nothing was
   * written.
   */
  async move(id: string, from: string, to: string, read: TokenRead = {}): Promise<TokenWrite | null> {
    if (!ofServer(from, id) || !ofServer(to, id)) throw new Error("A token's key must start with its server's id");
    const value = await this.read(read);
    const token = [value.all[from], value.all[to]].find((one): one is string => typeof one === "string");
    if (token === undefined) return null;
    for (const one of Object.keys(value.all)) if (ofServer(one, id)) delete value.all[one];
    value.all[to] = token;
    return await this.write(value, read.signal);
  }

  /** Forgets every token of the server `id`. Null when it had none: nothing was written. */
  async remove(id: string, read: TokenRead = {}): Promise<TokenWrite | null> {
    const value = await this.read(read);
    const its = Object.keys(value.all).filter((one) => ofServer(one, id));
    if (its.length === 0) return null;
    for (const one of its) delete value.all[one];
    return await this.write(value, read.signal);
  }
}


/** The token secret's value as an object. Anything else throws: a write over it would lose it. */
function parsed(text: string): Record<string, unknown> {
  if (text.trim() === "") return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("The secret is not a JSON object");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("The secret is not a JSON object");
  }
  return value as Record<string, unknown>;
}

const keysOf = (all: Record<string, unknown>) =>
  Object.keys(all)
    .filter((key) => typeof all[key] === "string")
    .sort();

/** Whether a key holds a token of the server `id`: the id alone, or the id, "@" and more. */
const ofServer = (key: string, id: string) => key === id || key.startsWith(`${id}@`);

/** The token secret's last change cannot be read yet: Secrets Manager's reads still lag behind it. */
export class TokenSecretBehind extends Error {
  constructor() {
    super("The token secret's latest version cannot be read yet");
    this.name = "TokenSecretBehind";
  }
}

/** The tokens would no longer fit in one secret. */
export class TokenSecretFull extends Error {
  constructor() {
    super("The tokens would not fit in the secret");
    this.name = "TokenSecretFull";
  }
}

/** What a change to a keyed secret wrote: the new version, and the version it was written over. */
export interface KeyedWrite {
  version: SecretVersion;
  /** The version read and written over. Null when the secret had no value. */
  before: string | null;
}

/** A change would leave the secret without keys it must have: nothing was written. */
export class SecretIncomplete extends Error {
  constructor(readonly missing: readonly string[]) {
    // Names only, never a value.
    super(`The secret would lack: ${missing.join(", ")}`);
    this.name = "SecretIncomplete";
  }
}

/**
 * A secret of credentials by name, one JSON object: the control function's own secret, or the
 * worker's. A change reads the whole value (as of the version the last change wrote, `from`),
 * changes only the keys it names, keeps every other key as it was, checks that the keys the
 * secret must have are all there, and writes it whole. A value that is not a JSON object is
 * never written over. Values go in and, but for `valuesAt`, never come out: `valuesAt` is for
 * putting a previous value back, and for the webhook's previous signing secret.
 */
export interface CurrentVersion {
  version: string | null;
  /** When AWS made it, in ms. Null when AWS did not say. */
  createdAt: number | null;
  values: Record<string, string>;
}

export class KeyedSecret extends JsonSecret {
  /**
   * Sets each key to its value; null takes the key out. Throws SecretIncomplete, and writes
   * nothing, when a key in `required` would be missing or empty after.
   */
  async change(
    values: Readonly<Record<string, string | null>>,
    options: TokenRead & {
      required: readonly string[];
      /** Told the version about to be written over, before the write: known even when the write's answer is lost. */
      onBefore?: (before: string | null) => void;
    },
  ): Promise<KeyedWrite> {
    const value = await this.read(options);
    for (const [key, one] of Object.entries(values)) {
      if (one === null) delete value.all[key];
      else value.all[key] = one;
    }
    const missing = options.required.filter((key) => typeof value.all[key] !== "string" || value.all[key] === "");
    if (missing.length > 0) throw new SecretIncomplete(missing);
    const before = value.versionId;
    options.onBefore?.(before);
    const written = await this.write(value, options.signal);
    return { version: written.version, before };
  }

  /**
   * The current version: its id, when AWS made it, and these keys' values (a key it lacks is
   * left out). Null: the secret has no value. Values are for comparing, never for showing.
   */
  async current(keys: readonly string[], signal?: AbortSignal): Promise<CurrentVersion | null> {
    const read = await this.get(undefined, signal);
    if (read === MISSING) return null;
    const all = parsed(read.text);
    const values: Record<string, string> = {};
    for (const key of keys) {
      const one = all[key];
      if (typeof one === "string" && one !== "") values[key] = one;
    }
    return { version: read.versionId, createdAt: Number.isNaN(read.createdAt) ? null : read.createdAt, values };
  }

  /** The values of these keys in one version, by its id. A key the version lacks is left out. Null: no such version. */
  async valuesAt(versionId: string, keys: readonly string[], signal?: AbortSignal): Promise<Record<string, string> | null> {
    const read = await this.get(versionId, signal);
    if (read === MISSING) return null;
    const all = parsed(read.text);
    const out: Record<string, string> = {};
    for (const key of keys) {
      const one = all[key];
      if (typeof one === "string" && one !== "") out[key] = one;
    }
    return out;
  }
}


const notFound = (error: unknown) => error instanceof Error && error.name === "ResourceNotFoundException";

/**
 * AWS deletes a secret in the background: for a short while after it is removed its name is
 * neither free nor usable, and Secrets Manager refuses with InvalidRequestException, naming the
 * deletion ("marked for deletion", "scheduled for deletion"). Its own advice for making a secret
 * under a name just deleted is to back off and try again.
 */
const beingDeleted = (error: unknown) =>
  error instanceof Error && error.name === "InvalidRequestException" && /deletion/i.test(error.message);

/** The waits between tries of a name AWS is still deleting, in ms: five tries over about five seconds. */
export const DELETING_WAITS_MS: readonly number[] = [300, 700, 1_500, 2_500];

/**
 * Each person's own Claude token (Team, step 3): one secret per person, by name, under the
 * people's prefix of the install's secrets. The control function makes, changes, dates and deletes
 * them, and reads one only to answer a run of that person, which asks with its own run token. No
 * worker holds AWS credentials to read one. Errors are AWS's, and never carry a value: callers say
 * only that AWS refused, or why.
 */
export class PersonSecrets {
  constructor(
    private readonly client: SecretsLike = new SecretsManagerClient({}),
    /** The wait between tries of a name AWS is still deleting. A test passes its own. */
    private readonly pause: (ms: number) => Promise<void> = (ms) => wait(ms),
  ) {}

  /** When it was made and last changed. Null: there is no such secret, or it is being deleted. */
  async describe(name: string): Promise<SecretDates | null> {
    try {
      const result = await this.client.send(new DescribeSecretCommand({ SecretId: name }));
      if (result.DeletedDate) return null;
      return { createdAt: isoOf(result.CreatedDate), changedAt: isoOf(result.LastChangedDate) };
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
  }

  /**
   * Keeps `text` as the secret's value: a new version of it, or the secret made with it when there
   * is none. A secret removed a moment ago may still be on its way out in AWS (a person who signs
   * out and straight back in, a token taken out and put back): the name is tried again after a
   * short wait, a few times, and only then is AWS's refusal thrown.
   */
  async put(name: string, text: string, description: string): Promise<void> {
    if (Buffer.byteLength(text, "utf8") > MAX_TOKEN_SECRET_BYTES) throw new TokenSecretFull();
    for (let attempt = 0; ; attempt++) {
      try {
        await this.client.send(new PutSecretValueCommand({ SecretId: name, SecretString: text }));
        return;
      } catch (error) {
        if (!notFound(error) && !beingDeleted(error)) throw error;
      }
      try {
        await this.client.send(new CreateSecretCommand({ Name: name, SecretString: text, Description: description }));
        return;
      } catch (error) {
        const waitMs = DELETING_WAITS_MS[attempt];
        if (!beingDeleted(error) || waitMs === undefined) throw error;
        await this.pause(waitMs);
      }
    }
  }

  /**
   * The secret's text. Null: there is no such secret, or it is being deleted (as describe says of
   * one). Throws AWS's other errors, which never hold the value.
   */
  async read(name: string, signal?: AbortSignal): Promise<string | null> {
    try {
      const result = await this.client.send(new GetSecretValueCommand({ SecretId: name }), { abortSignal: signal });
      return typeof result.SecretString === "string" ? result.SecretString : null;
    } catch (error) {
      if (notFound(error) || beingDeleted(error)) return null;
      throw error;
    }
  }

  /**
   * Deletes it with no recovery window: a token taken out is gone, and the name is free for the
   * person's next one as soon as AWS has finished (put waits for that). False when there was none,
   * or it is on its way out already (removed a moment ago, as read and describe say of one).
   */
  async remove(name: string): Promise<boolean> {
    try {
      await this.client.send(new DeleteSecretCommand({ SecretId: name, ForceDeleteWithoutRecovery: true }));
      return true;
    } catch (error) {
      if (notFound(error) || beingDeleted(error)) return false;
      throw error;
    }
  }
}

