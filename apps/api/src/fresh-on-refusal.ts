import { HttpError } from "@autopilot/connectors/http";
import type { ControlSecrets } from "./config";

/**
 * A client made from the control secret as this copy keeps it. A credential saved in Settings
 * reaches every copy within the minute it keeps the secret, or sooner through the change stamp;
 * meanwhile a copy that still holds the old one would be refused. So a call the service refuses
 * for its credential reads the secret again, once, and is tried again with the new client, but
 * only when the credential it was made from has changed. Any other failure is thrown as it is.
 */

/** Whether a service refused the credential, as opposed to failing otherwise. */
export function refusedCredential(error: unknown): boolean {
  if (error instanceof HttpError) {
    return error.status === 401 || (error.status === 400 && /authenticat/i.test(error.bodySnippet));
  }
  return error instanceof Error && /authenticat|unauthori[sz]ed|bad credentials/i.test(error.message);
}

export function freshOnRefusal<T extends object>(
  secrets: (options?: { fresh?: boolean }) => Promise<ControlSecrets>,
  /** The part of the secret the client is made from: compared, never shown. */
  credentialOf: (kept: ControlSecrets) => string,
  make: (kept: ControlSecrets) => T,
): () => Promise<T> {
  return async () => {
    const kept = await secrets();
    const client = make(kept);
    return new Proxy(client, {
      get(target, name, receiver) {
        const value = Reflect.get(target, name, receiver) as unknown;
        // Only an async method is wrapped: a sync one would turn into a promise under its caller.
        if (typeof value !== "function" || value.constructor.name !== "AsyncFunction") return value;
        return async (...args: unknown[]) => {
          try {
            return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          } catch (error) {
            if (!refusedCredential(error)) throw error;
            const fresh = await secrets({ fresh: true }).catch(() => null);
            if (!fresh || credentialOf(fresh) === credentialOf(kept)) throw error;
            const again = make(fresh) as Record<string | symbol, unknown>;
            return await (again[name] as (...a: unknown[]) => Promise<unknown>).apply(again, args);
          }
        };
      },
    });
  };
}
