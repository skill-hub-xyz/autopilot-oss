import { describe, expect, it } from "vitest";
import { DELETING_WAITS_MS, PersonSecrets } from "../src/aws-sm";

type Command = { constructor: { name: string }; input: Record<string, unknown> };
type Client = ConstructorParameters<typeof PersonSecrets>[0];

const awsError = (name: string, message: string) => Object.assign(new Error(message), { name });
const notFound = () => awsError("ResourceNotFoundException", "Secrets Manager can't find the specified secret.");
const marked = () =>
  awsError("InvalidRequestException", "You can't perform this operation on the secret because it was marked for deletion.");
const scheduled = () =>
  awsError("InvalidRequestException", "You can't create this secret because a secret with this name is already scheduled for deletion.");

const NAME = "team/people/github/1001";
const VALUE = "stand-in-value-for-the-test";

/**
 * A Secrets Manager that removed the secret a moment ago: for its first `busy` rounds the name is
 * neither usable nor free, as AWS says it may be; after them there is no such secret and one can
 * be made.
 */
function deleting(busy: number) {
  const calls: string[] = [];
  const pauses: number[] = [];
  let made: string | null = null;
  const round = () => pauses.length;
  const client = {
    send: async (command: Command) => {
      const kind = command.constructor.name;
      calls.push(kind);
      if (kind === "PutSecretValueCommand") throw round() < busy ? marked() : notFound();
      if (kind === "CreateSecretCommand") {
        if (round() < busy) throw scheduled();
        made = String(command.input.SecretString);
        return {};
      }
      throw new Error(`not a call the store makes here: ${kind}`);
    },
  };
  const store = new PersonSecrets(client as unknown as Client, async (ms) => {
    pauses.push(ms);
  });
  return { store, calls, pauses, made: () => made };
}

describe("a person's secret kept again right after it was removed", () => {
  it("is made once AWS has let go of the name, after a short wait", async () => {
    const aws = deleting(1);
    await aws.store.put(NAME, VALUE, "a test secret");
    expect(aws.made()).toBe(VALUE);
    expect(aws.pauses).toEqual([DELETING_WAITS_MS[0]]);
    expect(aws.calls).toEqual(["PutSecretValueCommand", "CreateSecretCommand", "PutSecretValueCommand", "CreateSecretCommand"]);
  });

  it("is tried five times over about five seconds, and then AWS's refusal is thrown without the value", async () => {
    const aws = deleting(Number.POSITIVE_INFINITY);
    const failure = await aws.store.put(NAME, VALUE, "a test secret").then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).name).toBe("InvalidRequestException");
    expect(String((failure as Error).message)).not.toContain(VALUE);
    expect(aws.made()).toBeNull();
    expect(aws.pauses).toEqual([...DELETING_WAITS_MS]);
    expect(aws.calls.filter((kind) => kind === "CreateSecretCommand")).toHaveLength(DELETING_WAITS_MS.length + 1);
    const whole = DELETING_WAITS_MS.reduce((sum, ms) => sum + ms, 0);
    expect(whole).toBeGreaterThanOrEqual(3_000);
    expect(whole).toBeLessThanOrEqual(6_000);
  });

  it("waits for nothing when there was no secret: it is made at once", async () => {
    const aws = deleting(0);
    await aws.store.put(NAME, VALUE, "a test secret");
    expect(aws.made()).toBe(VALUE);
    expect(aws.pauses).toEqual([]);
    expect(aws.calls).toEqual(["PutSecretValueCommand", "CreateSecretCommand"]);
  });
});

describe("a secret AWS is still deleting, when read", () => {
  const reading = (failure: () => Error) =>
    new PersonSecrets({ send: async () => Promise.reject(failure()) } as unknown as Client, async () => undefined);

  it("is gone, as one that is not there: no value, no error", async () => {
    expect(await reading(marked).read(NAME)).toBeNull();
    expect(await reading(notFound).read(NAME)).toBeNull();
  });

  it("still throws any other refusal", async () => {
    await expect(reading(() => awsError("AccessDeniedException", "not authorized to perform secretsmanager:GetSecretValue")).read(NAME)).rejects.toMatchObject({
      name: "AccessDeniedException",
    });
    await expect(reading(() => awsError("InvalidRequestException", "The request is not valid for the current state of the key.")).read(NAME)).rejects.toMatchObject({
      name: "InvalidRequestException",
    });
  });
});

describe("a secret AWS is still deleting, when removed again", () => {
  const removing = (failure: () => Error) =>
    new PersonSecrets({ send: async () => Promise.reject(failure()) } as unknown as Client, async () => undefined);

  it("is gone already, as one that is not there: false, no error", async () => {
    expect(await removing(marked).remove(NAME)).toBe(false);
    expect(await removing(notFound).remove(NAME)).toBe(false);
  });

  it("still throws any other refusal", async () => {
    await expect(removing(() => awsError("AccessDeniedException", "not authorized to perform secretsmanager:DeleteSecret")).remove(NAME)).rejects.toMatchObject({
      name: "AccessDeniedException",
    });
    await expect(removing(() => awsError("InvalidRequestException", "The request is not valid for the current state of the key.")).remove(NAME)).rejects.toMatchObject({
      name: "InvalidRequestException",
    });
  });
});

describe("a refusal that is not about a deletion", () => {
  const refusing = (onPut: () => Error, onCreate: () => Error) => {
    const calls: string[] = [];
    const pauses: number[] = [];
    const client = {
      send: async (command: Command) => {
        calls.push(command.constructor.name);
        throw command.constructor.name === "PutSecretValueCommand" ? onPut() : onCreate();
      },
    };
    const store = new PersonSecrets(client as unknown as Client, async (ms) => {
      pauses.push(ms);
    });
    return { store, calls, pauses };
  };

  it("is thrown at once from the write, with no secret made and no wait", async () => {
    const aws = refusing(() => awsError("AccessDeniedException", "not authorized to perform secretsmanager:PutSecretValue"), notFound);
    await expect(aws.store.put(NAME, VALUE, "a test secret")).rejects.toMatchObject({ name: "AccessDeniedException" });
    expect(aws.calls).toEqual(["PutSecretValueCommand"]);
    expect(aws.pauses).toEqual([]);
  });

  it("is thrown at once from the making: another invalid request, or a name taken meanwhile", async () => {
    for (const refusal of [
      () => awsError("InvalidRequestException", "The request is not valid for the current state of the key."),
      () => awsError("ResourceExistsException", "A secret with this name already exists."),
      () => awsError("AccessDeniedException", "not authorized to perform secretsmanager:CreateSecret"),
    ]) {
      const aws = refusing(notFound, refusal);
      await expect(aws.store.put(NAME, VALUE, "a test secret")).rejects.toMatchObject({ name: refusal().name });
      expect(aws.calls).toEqual(["PutSecretValueCommand", "CreateSecretCommand"]);
      expect(aws.pauses).toEqual([]);
    }
  });
});
