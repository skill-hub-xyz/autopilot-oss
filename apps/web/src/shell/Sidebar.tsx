import type { DestinationKey, ShellData } from "../api/types";
import { BrandMark } from "../components/BrandMark";
import { Credit } from "../components/Credit";
import { CollapseIcon, ExpandIcon, PlusIcon } from "../components/icons";
import { Meter } from "../components/Meter";
import { Link } from "../lib/router";
import { PATHS, isReady } from "../routes";
import { SHOWN } from "./destinations";

/**
 * The New task button over the destinations that are built, and under them how many agent
 * slots are in use, the collapse control and the credit to SkillHub. Collapsed, it shows
 * icons only: each label stays as text for screen readers and appears as a tooltip on hover
 * and on keyboard focus, and the credit waits for the sidebar to open.
 */
export function Sidebar({
  current,
  shell,
  collapsed,
  onToggle,
}: {
  /** The entry the page belongs under. Null: none, as on a page that is not found. */
  current: DestinationKey | "new" | null;
  /** The frame's data. Null while it is not known: no badges, no meter. */
  shell: ShellData | null;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const labelClass = collapsed ? "visually-hidden" : "sidebar__label";
  const toggleLabel = collapsed ? "Expand sidebar" : "Collapse sidebar";
  return (
    <div className="sidebar">
      <div className="sidebar__brand">
        <BrandMark nameHidden={collapsed} />
      </div>
      {isReady(PATHS.newTask) && (
        <div className="sidebar__new">
          <Link
            href={PATHS.newTask}
            className="sidebar__new-task"
            aria-current={current === "new" ? "page" : undefined}
            data-tooltip={collapsed ? "New task" : undefined}
          >
            <PlusIcon />
            <span className={labelClass}>New task</span>
          </Link>
        </div>
      )}
      <nav className="sidebar__nav" aria-label="Main">
        <ul>
          {SHOWN.map(({ key, path: href, label, Icon }) => {
            const count = shell?.counts[key];
            const attention = shell?.attention.includes(key) === true;
            const said = [label, count === undefined ? null : String(count), attention ? "needs attention" : null]
              .filter((part) => part !== null)
              .join(", ");
            return (
              <li key={key}>
                <Link
                  href={href}
                  className="sidebar__item"
                  aria-current={current === key ? "page" : undefined}
                  aria-label={said === label ? undefined : said}
                  data-tooltip={collapsed ? said : undefined}
                >
                  <Icon />
                  <span className={labelClass}>{label}</span>
                  {!collapsed && attention && <span className="sidebar__attention" aria-hidden="true" />}
                  {!collapsed && count !== undefined && (
                    <span className="sidebar__count" aria-hidden="true">
                      {count}
                    </span>
                  )}
                  {collapsed && (attention || count !== undefined) && (
                    <span className="sidebar__marker" aria-hidden="true" />
                  )}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="sidebar__foot">
        {!collapsed && shell?.slots && (
          <div className="sidebar__slots">
            <Meter label="Agent runs" used={shell.slots.used} total={shell.slots.total} />
          </div>
        )}
        <button
          type="button"
          className="sidebar__item"
          onClick={onToggle}
          data-tooltip={collapsed ? toggleLabel : undefined}
        >
          {collapsed ? <ExpandIcon /> : <CollapseIcon />}
          <span className={labelClass}>{toggleLabel}</span>
        </button>
        {!collapsed && (
          <div className="sidebar__credit">
            <Credit />
          </div>
        )}
      </div>
    </div>
  );
}
