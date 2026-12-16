import { useId, type ReactNode } from "react";
import "./card.css";

/**
 * A region of a screen, as the design brief draws it: white, a thin border, a title, and on
 * the right whatever belongs beside the title (how old its data is, an action). `tone="tint"`
 * is the violet ground of a region that waits for a person, such as Needs you.
 */
export function Card({
  title,
  end,
  tone = "plain",
  level = 2,
  children,
}: {
  title?: ReactNode;
  end?: ReactNode;
  tone?: "plain" | "tint";
  /** The title's heading level: 3 for a card inside a section that has its own heading. */
  level?: 2 | 3;
  children: ReactNode;
}) {
  const headingId = useId();
  const Heading = level === 3 ? "h3" : "h2";
  return (
    <section
      className="ui-card"
      data-tone={tone}
      aria-labelledby={title === undefined ? undefined : headingId}
    >
      {(title !== undefined || end !== undefined) && (
        <div className="ui-card__head">
          {title !== undefined && (
            <Heading className="ui-card__title" id={headingId}>
              {title}
            </Heading>
          )}
          {end !== undefined && <div className="ui-card__end">{end}</div>}
        </div>
      )}
      {children}
    </section>
  );
}
