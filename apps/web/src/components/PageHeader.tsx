import type { ReactNode } from "react";
import "./page-header.css";

/**
 * The top of every page: the title, beside it a few words about the page's state (such as
 * "Autopilot running" and how old the data is), and on the right its actions.
 */
export function PageHeader({
  title,
  meta,
  children,
}: {
  title: string;
  /** Beside the title: a status, the data's age. */
  meta?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="page-header">
      <div className="page-header__start">
        <h1 className="page-title">{title}</h1>
        {meta !== undefined && <div className="page-header__meta">{meta}</div>}
      </div>
      {children !== undefined && <div className="page-header__end">{children}</div>}
    </header>
  );
}
