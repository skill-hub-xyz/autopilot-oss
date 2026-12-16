import type { ReactNode } from "react";
import { AlertIcon } from "./icons";
import "./notice.css";

/** A line that says something went wrong, where it went wrong, with one way to act on it. */
export function Notice({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="notice" role="alert">
      <AlertIcon />
      <p className="notice__text">{children}</p>
      {action}
    </div>
  );
}
