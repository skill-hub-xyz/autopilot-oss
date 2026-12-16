import type { ReactNode } from "react";
import { isSafeHref } from "../lib/links";

/**
 * A link to an address the server sent. It opens in a new tab.
 * An address that does not start with https:// is not made a link: the text stays text.
 */
export function ExternalLink({ href, children }: { href: string | null; children: ReactNode }) {
  if (!isSafeHref(href)) return <>{children}</>;
  return (
    <a className="text-link" href={href} target="_blank" rel="noopener noreferrer">
      {children}
      <span className="visually-hidden"> (opens in a new tab)</span>
    </a>
  );
}
