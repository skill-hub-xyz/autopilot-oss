import { useState } from "react";
import { initials } from "../lib/format";
import { isSafeHref } from "../lib/links";
import { PersonIcon } from "./icons";
import "./avatar.css";

/**
 * A person's picture, or their initials when there is none or it does not load.
 * It is decoration: whoever shows it says the name in text.
 */
export function Avatar({
  name,
  src = null,
  size = "default",
}: {
  name: string | null;
  src?: string | null;
  size?: "default" | "small";
}) {
  const [broken, setBroken] = useState(false);
  if (isSafeHref(src) && !broken) {
    return (
      <img
        className="avatar"
        data-size={size}
        src={src}
        alt=""
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
      />
    );
  }
  const letters = initials(name, size === "small" ? 1 : 2);
  return (
    <span className="avatar" data-size={size} aria-hidden="true">
      {letters === "" ? <PersonIcon /> : letters}
    </span>
  );
}
