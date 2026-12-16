import { SkillhubMark } from "./icons";
import "./brand-mark.css";

/**
 * SkillHub's mark with this product's name. `nameHidden` keeps the name for screen readers
 * only.
 */
export function BrandMark({
  size = "default",
  nameHidden = false,
}: {
  size?: "default" | "large";
  nameHidden?: boolean;
}) {
  return (
    <span className="brand" data-size={size}>
      <SkillhubMark />
      <span className={nameHidden ? "visually-hidden" : "brand__name"}>Autopilot</span>
    </span>
  );
}
