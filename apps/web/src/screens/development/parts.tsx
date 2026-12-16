import type { ReactNode } from "react";
import type { Resource } from "../../api/resource";
import { Button } from "../../components/Button";
import { EmptyState } from "../../components/EmptyState";
import { AlertIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";

/** Pieces Development's tabs and Feature detail share. */

/**
 * What a region shows around its data: grey rows until the first answer, the failure with
 * Retry when nothing came, and the last answer with the failure beside it when a refresh failed.
 */
export function Loaded<T>({
  resource,
  what,
  skeleton,
  children,
}: {
  resource: Resource<T>;
  /** "the pull requests": said when they could not be loaded. */
  what: string;
  skeleton: ReactNode;
  children: (data: T) => ReactNode;
}) {
  const { data, error, reload } = resource;
  if (data === null) {
    if (error === null) return <>{skeleton}</>;
    return (
      <EmptyState
        role="alert"
        icon={<AlertIcon />}
        line="The request failed"
        detail={`${what[0]?.toUpperCase() ?? ""}${what.slice(1)} could not be loaded. ${error}`}
        action={
          <Button variant="tertiary" onClick={reload}>
            Retry
          </Button>
        }
      />
    );
  }
  return (
    <>
      {error !== null && (
        <Notice
          action={
            <Button variant="tertiary" size="compact" onClick={reload}>
              Retry
            </Button>
          }
        >
          The request failed. {error} Showing what was loaded before.
        </Notice>
      )}
      {children(data)}
    </>
  );
}

/** A filter that is on or off, as a pressed button. */
export function Toggle({ label, on, onChange }: { label: string; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <button type="button" className="filter-toggle" aria-pressed={on} onClick={() => onChange(!on)}>
      {label}
    </button>
  );
}

/** Words of a filter, matched against several texts, case aside. */
export function matches(words: string, ...texts: (string | null | undefined)[]): boolean {
  const wanted = words.trim().toLowerCase();
  if (wanted === "") return true;
  return texts.some((text) => text?.toLowerCase().includes(wanted) === true);
}
