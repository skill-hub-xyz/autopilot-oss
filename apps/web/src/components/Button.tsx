import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactNode, Ref } from "react";
import "./button.css";

/**
 * The design system's four types, and "ghost", which is this app's own: primary is the main colour,
 * secondary its light tint, tertiary white with a border, destructive the error colour.
 */
export type ButtonVariant = "primary" | "secondary" | "tertiary" | "ghost" | "destructive";

interface Look {
  /** Primary is for the one thing a person is asked to do. A screen has one at most. */
  variant: ButtonVariant;
  /**
   * The design system's sizes: "default" is 40 high, "compact" is 36, for table rows and tight
   * spots, "medium" is 44, for controls a person taps on a phone (a session's answer and
   * reply), and "large" is 48, for the one button of a screen that has nothing else.
   */
  size?: "default" | "compact" | "medium" | "large";
  /** Drawn before the label. */
  icon?: ReactNode;
}

export function Button({
  variant,
  size = "default",
  icon,
  type = "button",
  children,
  ref,
  ...rest
}: Look & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className"> & { ref?: Ref<HTMLButtonElement> }) {
  return (
    <button {...rest} ref={ref} type={type} className="button" data-variant={variant} data-size={size}>
      {icon}
      {children}
    </button>
  );
}

/** A link that looks like a button, for an action that goes somewhere. */
export function ButtonLink({
  variant,
  size = "default",
  icon,
  children,
  ...rest
}: Look & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "className">) {
  return (
    <a {...rest} className="button" data-variant={variant} data-size={size}>
      {icon}
      {children}
    </a>
  );
}
