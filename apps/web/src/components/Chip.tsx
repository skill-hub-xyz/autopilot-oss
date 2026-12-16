import type { ReactNode } from "react";
import type { RepoKey } from "../api/types";
import { repoLabel } from "../lib/labels";
import "./chip.css";

export function Chip({ children }: { children: ReactNode }) {
  return <span className="chip">{children}</span>;
}

/** The repository a ticket is for. A ticket without one shows a dash. */
export function RepoChip({ repo }: { repo: RepoKey | null }) {
  if (repo === null) {
    return (
      <span className="chip-none">
        <span aria-hidden="true">–</span>
        <span className="visually-hidden">No repository</span>
      </span>
    );
  }
  return <Chip>{repoLabel(repo)}</Chip>;
}
