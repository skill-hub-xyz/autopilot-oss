/** For this folder's own readers. Not exported from the package: hmac.ts has the one others use, and it is not browser-safe. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
