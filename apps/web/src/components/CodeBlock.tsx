import { Fragment } from "react";
import { LogText } from "./LogText";
import "./code-block.css";

/**
 * A command and the end of its output, as the run printed it, in its colours. Plain text: never
 * markup. A line longer than the block scrolls sideways in it.
 */
export function CodeBlock({ code, bad = false, label }: { code: string; bad?: boolean; label?: string }) {
  return (
    <pre className="code-block" data-bad={bad ? "" : undefined} aria-label={label}>
      <code>
        {code.split("\n").map((line, index) => (
          <Fragment key={index}>
            {index > 0 && "\n"}
            <LogText text={line} />
          </Fragment>
        ))}
      </code>
    </pre>
  );
}
