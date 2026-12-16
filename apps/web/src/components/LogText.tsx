import { Fragment, memo, useMemo, type CSSProperties, type ReactNode } from "react";
import { colourPieces, type ColourStyle, type LogColour } from "@autopilot/core/screens";
import "./log-text.css";

/**
 * One line of a log in its own colours, as a terminal shows it. A log colours its words with
 * codes; the 16 colours they name are tokens that read on the dark ground a log is shown on,
 * and a 256-colour or RGB code keeps the log's own colour. Text only: nothing in a line is
 * ever markup, and every code but colour is dropped before it is drawn.
 */

/** Words to mark in a line, such as a search's hits. */
export interface TextMark {
  /** Where they start and end, in characters of the line's plain text. */
  start: number;
  end: number;
  /** The hit the search is on. */
  current?: boolean;
}

const NO_MARKS: readonly TextMark[] = [];

/** The six levels of each primary in the 256 colours' cube, 16 to 231. */
const CUBE = [0, 95, 135, 175, 215, 255] as const;

const hex2 = (value: number) => value.toString(16).padStart(2, "0");

/**
 * A colour that is not one of the 16 named ones, as #rrggbb: 16 to 231 are a cube of six
 * levels of red, green and blue, 232 to 255 a ramp of greys, and an RGB colour is itself.
 * Null for the 16, which are tokens.
 */
export function colourValue(colour: LogColour): string | null {
  if (typeof colour === "string") return /^#[0-9a-f]{6}$/i.test(colour) ? colour.toLowerCase() : null;
  if (!Number.isInteger(colour) || colour < 16 || colour > 255) return null;
  if (colour >= 232) {
    const grey = hex2(8 + (colour - 232) * 10);
    return `#${grey}${grey}${grey}`;
  }
  const at = colour - 16;
  const level = (index: number) => hex2(CUBE[index] ?? 0);
  return `#${level(Math.floor(at / 36))}${level(Math.floor(at / 6) % 6)}${level(at % 6)}`;
}

/** How a piece of a line looks: classes for the named colours and the rest, a style for a log's own colour. */
interface Look {
  className: string;
  style: CSSProperties | undefined;
}

const named = (colour: unknown): colour is number => typeof colour === "number" && colour >= 0 && colour < 16;

function lookOf(style: ColourStyle | null): Look | null {
  if (style === null) return null;
  // Inverse swaps the two: the ground's colour for the words, the words' colour for the ground.
  const inverse = style.inverse === true;
  const fg: LogColour | "ground" | undefined = inverse ? (style.bg ?? "ground") : style.fg;
  const bg: LogColour | "ink" | undefined = inverse ? (style.fg ?? "ink") : style.bg;
  // A ground under dark words is drawn in its full colour, as a badge such as FAIL. One under
  // the log's own light words is drawn soft, so that they read on it.
  const darkWords = fg === "ground" || (fg === 0 && bg !== undefined);
  const classes: string[] = [];
  const own: CSSProperties = {};
  if (darkWords) classes.push("log-fg-ground");
  else if (named(fg)) classes.push(`log-fg-${fg}`);
  else if (fg !== undefined) {
    const value = colourValue(fg);
    if (value !== null) own.color = value;
  }
  if (bg === "ink") classes.push("log-bg-ink");
  else if (named(bg)) classes.push(inverse || darkWords ? `log-badge-${bg}` : `log-bg-${bg}`);
  else if (bg !== undefined) {
    const value = colourValue(bg);
    if (value !== null) own.backgroundColor = value;
  }
  if (style.bold) classes.push("log-bold");
  if (style.dim) classes.push("log-dim");
  if (style.italic) classes.push("log-italic");
  if (style.underline) classes.push("log-underline");
  if (style.strike) classes.push("log-strike");
  const hasOwn = own.color !== undefined || own.backgroundColor !== undefined;
  if (classes.length === 0 && !hasOwn) return null;
  return { className: classes.join(" "), style: hasOwn ? own : undefined };
}

/** A piece's words with the marks that fall in it. `from` is where the piece starts in the line. */
function withMarks(text: string, from: number, marks: readonly TextMark[]): ReactNode {
  const out: ReactNode[] = [];
  let at = 0;
  for (const mark of marks) {
    const start = Math.max(mark.start - from, at);
    const end = Math.min(mark.end - from, text.length);
    if (end <= start) continue;
    if (start > at) out.push(text.slice(at, start));
    out.push(
      <mark key={start} className="log-hit" data-current={mark.current === true ? "" : undefined}>
        {text.slice(start, end)}
      </mark>,
    );
    at = end;
  }
  if (out.length === 0) return text;
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/** A line of a log, coloured. `marks` are in order and do not overlap. */
export const LogText = memo(function LogText({ text, marks = NO_MARKS }: { text: string; marks?: readonly TextMark[] }) {
  const pieces = useMemo(() => colourPieces(text), [text]);
  let from = 0;
  return (
    <>
      {pieces.map(({ text: piece, style: colours }, index) => {
        const words = marks.length === 0 ? piece : withMarks(piece, from, marks);
        from += piece.length;
        const look = lookOf(colours);
        if (look === null) return <Fragment key={index}>{words}</Fragment>;
        // The one style the app sets: a colour of the log's own, which no token can hold.
        return (
          <span
            key={index}
            className={look.className === "" ? undefined : look.className}
            style={look.style}
          >
            {words}
          </span>
        );
      })}
    </>
  );
});
