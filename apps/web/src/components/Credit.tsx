import { SkillhubMark } from "./icons";
import "./credit.css";

/**
 * SkillHub's homepage, with the tags that tell SkillHub a visit came from Autopilot's app.
 * The one SkillHub address in the app.
 */
export const SKILLHUB_HOME = "https://skill-hub.xyz/?utm_source=autopilot&utm_medium=app";

/**
 * The quiet line at the foot of the sidebar and of the sign-in screen: SkillHub's small mark
 * and "Developed by SkillHub", a link to SkillHub's homepage in a new tab.
 */
export function Credit() {
  return (
    <a className="credit" href={SKILLHUB_HOME} target="_blank" rel="noopener noreferrer">
      <SkillhubMark />
      <span>Developed by SkillHub</span>
      <span className="visually-hidden"> (opens in a new tab)</span>
    </a>
  );
}
