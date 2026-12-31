/**
 * The few icons the app needs, drawn inline. Outlines follow Lucide's grid: 24 units,
 * round caps and joins. Size and stroke come from tokens through the `icon` class.
 * The spark is the app's own. SkillHub's mark is SkillHub's drawing, and the mark on the
 * sign-in button is the drawing of the service it belongs to.
 */
import type { ReactNode } from "react";
import "./icons.css";

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      {children}
    </svg>
  );
}

export function HomeIcon() {
  return (
    <Icon>
      <path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8" />
      <path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </Icon>
  );
}

export function DevelopmentIcon() {
  return (
    <Icon>
      <circle cx="18" cy="18" r="3" />
      <circle cx="6" cy="6" r="3" />
      <path d="M13 6h3a2 2 0 0 1 2 2v7" />
      <path d="M6 9v12" />
    </Icon>
  );
}

export function RunnersIcon() {
  return (
    <Icon>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="m7 11 2-2-2-2" />
      <path d="M11 13h4" />
    </Icon>
  );
}

export function ReleasesIcon() {
  return (
    <Icon>
      <path d="M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z" />
      <path d="M12 22V12" />
      <path d="m3.3 7 8.7 5 8.7-5" />
      <path d="m7.5 4.27 9 5.15" />
    </Icon>
  );
}

export function EnvironmentsIcon() {
  return (
    <Icon>
      <rect x="2" y="2" width="20" height="8" rx="2" />
      <rect x="2" y="14" width="20" height="8" rx="2" />
      <path d="M6 6h.01" />
      <path d="M6 18h.01" />
    </Icon>
  );
}

export function SettingsIcon() {
  return (
    <Icon>
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx="12" cy="12" r="3" />
    </Icon>
  );
}

/** Security: a shield. */
export function SecurityIcon() {
  return (
    <Icon>
      <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
    </Icon>
  );
}

/** Usage: a small bar chart. */
export function UsageIcon() {
  return (
    <Icon>
      <path d="M3 3v16a2 2 0 0 0 2 2h16" />
      <path d="M18 17V9" />
      <path d="M13 17V5" />
      <path d="M8 17v-3" />
    </Icon>
  );
}

/** Insights: Lucide's chart-bar-stacked, the form of its chart of who had the ball. */
export function InsightsIcon() {
  return (
    <Icon>
      <path d="M11 13v4" />
      <path d="M15 5v4" />
      <path d="M3 3v16a2 2 0 0 0 2 2h16" />
      <rect x="7" y="13" width="9" height="4" rx="1" />
      <rect x="7" y="5" width="12" height="4" rx="1" />
    </Icon>
  );
}

export function CollapseIcon() {
  return (
    <Icon>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="M9 3v18" />
      <path d="m16 15-3-3 3-3" />
    </Icon>
  );
}

export function ExpandIcon() {
  return (
    <Icon>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="M9 3v18" />
      <path d="m14 9 3 3-3 3" />
    </Icon>
  );
}

export function ChevronLeftIcon() {
  return (
    <Icon>
      <path d="m15 18-6-6 6-6" />
    </Icon>
  );
}

export function ChevronDownIcon() {
  return (
    <Icon>
      <path d="m6 9 6 6 6-6" />
    </Icon>
  );
}

export function ChevronRightIcon() {
  return (
    <Icon>
      <path d="m9 18 6-6-6-6" />
    </Icon>
  );
}

export function FolderIcon() {
  return (
    <Icon>
      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    </Icon>
  );
}

export function FileIcon() {
  return (
    <Icon>
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
    </Icon>
  );
}

export function ExternalLinkIcon() {
  return (
    <Icon>
      <path d="M15 3h6v6" />
      <path d="M10 14 21 3" />
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    </Icon>
  );
}

export function RefreshIcon() {
  return (
    <Icon>
      <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
      <path d="M8 16H3v5" />
    </Icon>
  );
}

/** Browser alerts: the top bar's switch for them. */
export function BellIcon() {
  return (
    <Icon>
      <path d="M10.27 21a2 2 0 0 0 3.46 0" />
      <path d="M3.26 15.33A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.67C19.41 13.96 18 12.5 18 8A6 6 0 0 0 6 8c0 4.5-1.41 5.96-2.74 7.33" />
    </Icon>
  );
}

/** Something new: the New task button. */
export function PlusIcon() {
  return (
    <Icon>
      <path d="M5 12h14" />
      <path d="M12 5v14" />
    </Icon>
  );
}

/** A pause, and on the same button its way back: a play mark. */
export function PauseIcon() {
  return (
    <Icon>
      <rect x="14" y="4" width="4" height="16" rx="1" />
      <rect x="6" y="4" width="4" height="16" rx="1" />
    </Icon>
  );
}

export function PlayIcon() {
  return (
    <Icon>
      <path d="M6 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L7.5 3.64A1 1 0 0 0 6 4.5z" />
    </Icon>
  );
}

/** Search. */
export function SearchIcon() {
  return (
    <Icon>
      <path d="m21 21-4.34-4.34" />
      <circle cx="11" cy="11" r="8" />
    </Icon>
  );
}

/** More: the actions of one thing, in a menu. */
export function MoreIcon() {
  return (
    <Icon>
      <circle cx="12" cy="12" r="1" />
      <circle cx="19" cy="12" r="1" />
      <circle cx="5" cy="12" r="1" />
    </Icon>
  );
}

/** Up one place in an order. */
export function ArrowUpIcon() {
  return (
    <Icon>
      <path d="m5 12 7-7 7 7" />
      <path d="M12 19V5" />
    </Icon>
  );
}

/** Down one place in an order. */
export function ArrowDownIcon() {
  return (
    <Icon>
      <path d="M12 5v14" />
      <path d="m19 12-7 7-7-7" />
    </Icon>
  );
}

/** The Queue: tickets, and a line from one to the next. */
export function QueueIcon() {
  return (
    <Icon>
      <rect width="8" height="8" x="3" y="3" rx="2" />
      <path d="M7 11v4a2 2 0 0 0 2 2h4" />
      <rect width="8" height="8" x="13" y="13" rx="2" />
    </Icon>
  );
}

/** A step that is done. */
export function CheckIcon() {
  return (
    <Icon>
      <path d="M20 6 9 17l-5-5" />
    </Icon>
  );
}

/** A step that was given up. */
export function CrossIcon() {
  return (
    <Icon>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </Icon>
  );
}

/** Not known. */
export function MinusIcon() {
  return (
    <Icon>
      <path d="M5 12h14" />
    </Icon>
  );
}

export function InboxIcon() {
  return (
    <Icon>
      <path d="M22 12h-6l-2 3h-4l-2-3H2" />
      <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
    </Icon>
  );
}

export function AlertIcon() {
  return (
    <Icon>
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </Icon>
  );
}

/** A dashed outline: something that has a place but is not there yet. */
export function NotBuiltIcon() {
  return (
    <Icon>
      <path d="M5 3a2 2 0 0 0-2 2" />
      <path d="M19 3a2 2 0 0 1 2 2" />
      <path d="M21 19a2 2 0 0 1-2 2" />
      <path d="M5 21a2 2 0 0 1-2-2" />
      <path d="M9 3h1" />
      <path d="M9 21h1" />
      <path d="M14 3h1" />
      <path d="M14 21h1" />
      <path d="M3 9v1" />
      <path d="M21 9v1" />
      <path d="M3 14v1" />
      <path d="M21 14v1" />
    </Icon>
  );
}

export function PersonIcon() {
  return (
    <Icon>
      <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </Icon>
  );
}

export function LockIcon() {
  return (
    <Icon>
      <rect x="3" y="11" width="18" height="11" rx="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </Icon>
  );
}

export function SignOutIcon() {
  return (
    <Icon>
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <path d="m16 17 5-5-5-5" />
      <path d="M21 12H9" />
    </Icon>
  );
}

/** The agent's mark: a four-pointed spark. */
export function SparkIcon() {
  return (
    <svg className="spark" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 2c.6 5.6 4.4 9.4 10 10-5.6.6-9.4 4.4-10 10-.6-5.6-4.4-9.4-10-10 5.6-.6 9.4-4.4 10-10Z" />
    </svg>
  );
}

/**
 * SkillHub's mark: three rounded squares. The paths are the ones in SkillHub's Figma
 * library, as it exports them. The colours come from tokens.
 */
export function SkillhubMark() {
  return (
    <svg className="skillhub-mark" viewBox="0 0 61 58.29" aria-hidden="true">
      <path
        className="skillhub-mark__back"
        d="M10.3159 22.4387L10.8788 24.5643L22.9141 21.3012L22.3512 19.1757L21.7883 17.0501L9.75308 20.3132L10.3159 22.4387ZM22.3512 19.1757L22.9141 21.3012C27.419 20.0798 32.0879 22.7809 33.3091 27.3924L35.4313 26.817L37.5535 26.2416C35.7214 19.3233 28.6781 15.1822 21.7883 17.0501L22.3512 19.1757ZM35.4313 26.817L33.3091 27.3924L36.534 39.5703L38.6561 38.9949L40.7783 38.4195L37.5535 26.2416L35.4313 26.817ZM38.6561 38.9949L36.534 39.5703C37.7551 44.1818 35.0464 48.8831 30.5415 50.1045L31.1043 52.2301L31.6672 54.3556C38.5569 52.4876 42.6103 45.3378 40.7783 38.4195L38.6561 38.9949ZM31.1043 52.2301L30.5415 50.1045L18.5062 53.3676L19.0691 55.4931L19.6319 57.6186L31.6672 54.3556L31.1043 52.2301ZM19.0691 55.4931L18.5062 53.3676C14.0013 54.589 9.33233 51.8879 8.11116 47.2764L5.98899 47.8518L3.86681 48.4272C5.69884 55.3454 12.7422 59.4866 19.6319 57.6186L19.0691 55.4931ZM5.98899 47.8518L8.11116 47.2764L4.88632 35.0985L2.76415 35.6739L0.641972 36.2493L3.86681 48.4272L5.98899 47.8518ZM2.76415 35.6739L4.88632 35.0985C3.66516 30.487 6.37388 25.7857 10.8788 24.5643L10.3159 22.4387L9.75308 20.3132C2.86333 22.1812 -1.19006 29.331 0.641972 36.2493L2.76415 35.6739Z"
      />
      <path
        className="skillhub-mark__middle"
        d="M24.2701 2.19879H36.7299C42.6283 2.19879 47.4098 7.037 47.4098 13.0052V25.6128C47.4098 31.581 42.6283 36.4192 36.7299 36.4192H24.2701C18.3718 36.4192 13.5903 31.581 13.5903 25.6128V13.0052C13.5903 7.037 18.3718 2.19879 24.2701 2.19879Z"
      />
      <path
        className="skillhub-mark__front"
        d="M38.6488 19.1662L38.0859 21.2918L50.1212 24.5548L50.6841 22.4293L51.2469 20.3038L39.2117 17.0407L38.6488 19.1662ZM50.6841 22.4293L50.1212 24.5548C54.6261 25.7762 57.3348 30.4776 56.1137 35.0891L58.2359 35.6644L60.358 36.2398C62.1901 29.3216 58.1367 22.1718 51.2469 20.3038L50.6841 22.4293ZM58.2359 35.6644L56.1137 35.0891L52.8888 47.267L55.011 47.8424L57.1332 48.4177L60.358 36.2398L58.2359 35.6644ZM55.011 47.8424L52.8888 47.267C51.6677 51.8785 46.9987 54.5795 42.4938 53.3581L41.9309 55.4837L41.3681 57.6092C48.2578 59.4772 55.3012 55.336 57.1332 48.4177L55.011 47.8424ZM41.9309 55.4837L42.4938 53.3581L30.4585 50.0951L29.8957 52.2206L29.3328 54.3461L41.3681 57.6092L41.9309 55.4837ZM29.8957 52.2206L30.4585 50.0951C25.9536 48.8737 23.2449 44.1723 24.4661 39.5608L22.3439 38.9855L20.2217 38.4101C18.3897 45.3284 22.4431 52.4782 29.3328 54.3461L29.8957 52.2206ZM22.3439 38.9855L24.4661 39.5608L27.6909 27.3829L25.5687 26.8075L23.4465 26.2322L20.2217 38.4101L22.3439 38.9855ZM25.5687 26.8075L27.6909 27.3829C28.9121 22.7714 33.581 20.0704 38.0859 21.2918L38.6488 19.1662L39.2117 17.0407C32.3219 15.1727 25.2786 19.3139 23.4465 26.2322L25.5687 26.8075Z"
      />
    </svg>
  );
}

/**
 * The mark of the service people sign in with. The path is from Octicons, that service's
 * own icon set, which it gives out under the MIT licence.
 */
export function ProviderMark() {
  return (
    <svg className="provider-mark" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M6.766 11.328c-2.063-.25-3.516-1.734-3.516-3.656 0-.781.281-1.625.75-2.188-.203-.515-.172-1.609.063-2.062.625-.078 1.468.25 1.968.703.594-.187 1.219-.281 1.985-.281.765 0 1.39.094 1.953.265.484-.437 1.344-.765 1.969-.687.218.422.25 1.515.046 2.047.5.593.766 1.39.766 2.203 0 1.922-1.453 3.375-3.547 3.64.531.344.89 1.094.89 1.954v1.625c0 .468.391.734.86.547C13.781 14.359 16 11.53 16 8.03 16 3.61 12.406 0 7.984 0 3.563 0 0 3.61 0 8.031a7.88 7.88 0 0 0 5.172 7.422c.422.156.828-.125.828-.547v-1.25c-.219.094-.5.156-.75.156-1.031 0-1.64-.562-2.078-1.609-.172-.422-.36-.672-.719-.719-.187-.015-.25-.093-.25-.187 0-.188.313-.328.625-.328.453 0 .844.281 1.25.86.313.452.64.655 1.031.655s.641-.14 1-.5c.266-.265.47-.5.657-.656" />
    </svg>
  );
}
