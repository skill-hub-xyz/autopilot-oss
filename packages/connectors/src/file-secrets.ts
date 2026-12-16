import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  DescribeSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  type SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";

/** What the classes that read and change secrets take: Secrets Manager's client, or FileSecrets. */
export type SecretsClient = Pick<SecretsManagerClient, "send">;

/**
 * Autopilot's secrets on the data volume, for an install that runs without AWS. It answers the
 * five calls of Secrets Manager that Autopilot makes (GetSecretValue, PutSecretValue,
 * DescribeSecret, CreateSecret, DeleteSecret) as Secrets Manager answers them, so the classes that
 * read and change secrets (aws.ts, aws-sm.ts) take it in Secrets Manager's place unchanged:
 * versions with ids and dates, an old version read by its id, ResourceNotFoundException for a
 * secret that is not there.
 *
 * Each secret is one file, mode 0600, in a folder of mode 0700. Each of its versions is encrypted
 * on its own with AES-256-GCM under the install's secret key (AUTOPILOT_SECRET_KEY), with the
 * secret's name and the version's id bound in as additional data: a value moved to another secret
 * or version does not open. A value that was changed on disk, or a file read with another key,
 * fails to open and is never taken for empty. No value is ever written to a log or an error.
 */

/** The versions of a secret kept, newest last. Older ones can no longer be read by their id. */
const KEPT_VERSIONS = 20;

interface StoredVersion {
  id: string;
  /** When it was made, in ms. Each version is made later than the one before it. */
  at: number;
  iv: string;
  tag: string;
  data: string;
}

interface StoredSecret {
  v: 1;
  createdAt: number;
  description?: string;
  versions: StoredVersion[];
}

/** What Secrets Manager says when there is no such secret: the callers look for this name. */
export class SecretNotFound extends Error {
  constructor() {
    super("Secrets Manager can't find the specified secret.");
    this.name = "ResourceNotFoundException";
  }
}

/** A version that does not open with this key: the key is another one, or the file was changed. */
export class SecretUnreadable extends Error {
  constructor() {
    super("A secret could not be opened with this install's secret key (AUTOPILOT_SECRET_KEY)");
    this.name = "SecretUnreadable";
  }
}

const SECRET_NAME = /^[\w/+=.@-]{1,512}$/;

export class FileSecrets {
  private readonly dir: string;
  private readonly key: Buffer;
  /** Writes of one secret go one after another in this process. */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(
    dir: string,
    key: Buffer,
    private readonly now: () => number = Date.now,
  ) {
    if (key.length !== 32) throw new Error("The secret key must be 32 bytes");
    this.dir = path.resolve(dir);
    this.key = key;
  }

  /** Answers a Secrets Manager command as Secrets Manager does. Any other command is refused. */
  async send(command: unknown, _options?: unknown): Promise<unknown> {
    if (command instanceof GetSecretValueCommand) {
      const { SecretId, VersionId } = command.input;
      const secret = await this.read(nameOf(SecretId));
      if (!secret) throw new SecretNotFound();
      const version = VersionId === undefined ? secret.versions.at(-1) : secret.versions.find((one) => one.id === VersionId);
      if (!version) throw new SecretNotFound();
      return {
        Name: SecretId,
        VersionId: version.id,
        SecretString: this.open(nameOf(SecretId), version),
        CreatedDate: new Date(version.at),
      };
    }
    if (command instanceof PutSecretValueCommand) {
      const { SecretId, SecretString } = command.input;
      if (typeof SecretString !== "string") throw new Error("Only a secret's text is kept");
      // Secrets Manager refuses a value for a secret that was never made; here the first value makes it.
      const id = await this.change(nameOf(SecretId), (secret) => secret ?? this.fresh(), SecretString);
      return { Name: SecretId, VersionId: id };
    }
    if (command instanceof CreateSecretCommand) {
      const { Name, SecretString, Description } = command.input;
      const name = nameOf(Name);
      const id = await this.change(
        name,
        (secret) => {
          if (secret) throw Object.assign(new Error("The secret is there already."), { name: "ResourceExistsException" });
          return { ...this.fresh(), ...(Description ? { description: Description } : {}) };
        },
        SecretString ?? "",
      );
      return { Name, VersionId: id };
    }
    if (command instanceof DescribeSecretCommand) {
      const secret = await this.read(nameOf(command.input.SecretId));
      if (!secret) throw new SecretNotFound();
      const last = secret.versions.at(-1);
      return {
        Name: command.input.SecretId,
        CreatedDate: new Date(secret.createdAt),
        ...(last ? { LastChangedDate: new Date(last.at) } : {}),
        ...(secret.description ? { Description: secret.description } : {}),
      };
    }
    if (command instanceof DeleteSecretCommand) {
      const name = nameOf(command.input.SecretId);
      return await this.queued(name, async () => {
        if (!(await this.read(name))) throw new SecretNotFound();
        await rm(this.fileOf(name), { force: true });
        return { Name: command.input.SecretId };
      });
    }
    throw new Error("Not a call the secrets on the volume answer");
  }

  /** The names of the secrets kept. */
  async names(): Promise<string[]> {
    const files = await readdir(this.dir).catch(() => [] as string[]);
    return files
      .filter((file) => file.endsWith(".secret"))
      .map((file) => Buffer.from(file.slice(0, -".secret".length), "base64url").toString("utf8"))
      .sort();
  }

  private fresh(): StoredSecret {
    return { v: 1, createdAt: this.now(), versions: [] };
  }

  private fileOf(name: string): string {
    return path.join(this.dir, `${Buffer.from(name, "utf8").toString("base64url")}.secret`);
  }

  private async read(name: string): Promise<StoredSecret | null> {
    let text: string;
    try {
      text = await readFile(this.fileOf(name), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const stored = JSON.parse(text) as StoredSecret;
    if (stored?.v !== 1 || !Array.isArray(stored.versions)) throw new SecretUnreadable();
    return stored;
  }

  /** Adds a version to a secret, made from what is there by `base`, and writes the file whole. */
  private async change(name: string, base: (secret: StoredSecret | null) => StoredSecret, text: string): Promise<string> {
    return await this.queued(name, async () => {
      const secret = base(await this.read(name));
      const id = randomUUID();
      const last = secret.versions.at(-1)?.at ?? 0;
      const at = Math.max(this.now(), last + 1);
      secret.versions = [...secret.versions, this.seal(name, id, at, text)].slice(-KEPT_VERSIONS);
      await this.write(name, secret);
      return id;
    });
  }

  private seal(name: string, id: string, at: number, text: string): StoredVersion {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(additional(name, id));
    const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    return { id, at, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
  }

  private open(name: string, version: StoredVersion): string {
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(version.iv, "base64"));
      decipher.setAAD(additional(name, version.id));
      decipher.setAuthTag(Buffer.from(version.tag, "base64"));
      return Buffer.concat([decipher.update(Buffer.from(version.data, "base64")), decipher.final()]).toString("utf8");
    } catch {
      throw new SecretUnreadable();
    }
  }

  private async write(name: string, secret: StoredSecret): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const file = this.fileOf(name);
    const temp = `${file}.tmp-${randomBytes(6).toString("hex")}`;
    try {
      const handle = await open(temp, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify(secret), "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
  }

  private async queued<T>(name: string, work: () => Promise<T>): Promise<T> {
    const before = this.queues.get(name) ?? Promise.resolve();
    const next = before.then(work, work);
    this.queues.set(name, next.catch(() => undefined));
    try {
      return await next;
    } finally {
      if (this.queues.get(name) === next) this.queues.delete(name);
    }
  }
}

const additional = (name: string, id: string) => Buffer.from(`autopilot-secret\n${name}\n${id}`, "utf8");

function nameOf(id: string | undefined): string {
  // An ARN is never given here: an install on a volume names its secrets by name.
  if (typeof id !== "string" || !SECRET_NAME.test(id)) throw new SecretNotFound();
  return id;
}

/** Where the install's secret key is kept when none is set: beside the data, readable by its owner only. */
export const SECRET_KEY_FILE = ".secret-key";

/**
 * The install's secret key: AUTOPILOT_SECRET_KEY (32 bytes, base64) when it is set; else the one
 * saved on the data volume; else a new one, made now, saved there with mode 0600, and said in one
 * line. The key itself is never said.
 */
export async function installSecretKey(
  given: string | undefined,
  dataDir: string,
  say: (line: string) => void,
): Promise<Buffer> {
  const set = (given ?? "").trim();
  if (set !== "") {
    const key = Buffer.from(set, "base64");
    if (key.length !== 32) throw new Error("AUTOPILOT_SECRET_KEY must be 32 bytes, written in base64");
    return key;
  }
  const file = path.join(dataDir, SECRET_KEY_FILE);
  try {
    const key = Buffer.from((await readFile(file, "utf8")).trim(), "base64");
    if (key.length !== 32) throw new Error(`${file} does not hold a 32-byte key in base64`);
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await mkdir(dataDir, { recursive: true });
  const key = randomBytes(32);
  try {
    const handle = await open(file, "wx", 0o600);
    try {
      await handle.writeFile(`${key.toString("base64")}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    // Another process made it at the same moment: its key is the install's.
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return await installSecretKey(undefined, dataDir, say);
    throw error;
  }
  say(`No AUTOPILOT_SECRET_KEY was set, so Autopilot made one and saved it in ${file}. Keep it with the data: without it the saved secrets cannot be read.`);
  return key;
}
