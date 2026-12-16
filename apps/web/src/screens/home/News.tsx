import type { ReactNode } from "react";
import { Button } from "../../components/Button";
import { CheckIcon } from "../../components/icons";
import "./news.css";

/**
 * A line that says something worked: a run stopped, a pull request merged, an answer sent.
 * It is read out when it comes. What went wrong is a Notice's, not this.
 */
export function News({ children, onDismiss }: { children: ReactNode; onDismiss?: () => void }) {
  return (
    <div className="news" role="status">
      <CheckIcon />
      <p className="news__text">{children}</p>
      {onDismiss && (
        <Button variant="ghost" size="compact" onClick={onDismiss}>
          Dismiss
        </Button>
      )}
    </div>
  );
}
