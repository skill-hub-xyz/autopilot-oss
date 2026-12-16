/**
 * What the server sends is text, never markup. An address from it becomes a link or an image
 * only when it starts with https://, which rules out `javascript:`, `data:` and plain http.
 */
export function isSafeHref(href: unknown): href is string {
  return typeof href === "string" && href.startsWith("https://");
}
