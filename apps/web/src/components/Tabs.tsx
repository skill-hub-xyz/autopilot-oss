import { useRef, type KeyboardEvent } from "react";
import "./tabs.css";

export interface Tab<K extends string> {
  key: K;
  label: string;
  /** A count beside the label. */
  count?: number;
}

/**
 * Tabs that switch what a screen shows. Arrow keys move between them, as a tab list's should.
 * The panel is the caller's: give it `id={tabPanelId(idBase, key)}` and role "tabpanel".
 */
export function Tabs<K extends string>({
  label,
  idBase,
  tabs,
  selected,
  onSelect,
}: {
  label: string;
  idBase: string;
  tabs: readonly Tab<K>[];
  selected: K;
  onSelect(key: K): void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const move = (event: KeyboardEvent, index: number) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    const to = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : index + step;
    if ((step === 0 && event.key !== "Home" && event.key !== "End") || !tabs[(to + tabs.length) % tabs.length]) return;
    event.preventDefault();
    const next = tabs[(to + tabs.length) % tabs.length]!;
    onSelect(next.key);
    list.current?.querySelector<HTMLButtonElement>(`[data-key="${next.key}"]`)?.focus();
  };
  return (
    <div className="tabs" role="tablist" aria-label={label} ref={list}>
      {tabs.map((tab, index) => (
        <button
          key={tab.key}
          type="button"
          role="tab"
          className="tabs__tab"
          id={`${idBase}-tab-${tab.key}`}
          data-key={tab.key}
          aria-label={tab.count === undefined ? undefined : `${tab.label}, ${tab.count}`}
          aria-selected={tab.key === selected}
          aria-controls={tabPanelId(idBase, tab.key)}
          tabIndex={tab.key === selected ? 0 : -1}
          onClick={() => onSelect(tab.key)}
          onKeyDown={(event) => move(event, index)}
        >
          {tab.label}
          {tab.count !== undefined && <span className="tabs__count">{tab.count}</span>}
        </button>
      ))}
    </div>
  );
}

export const tabPanelId = (idBase: string, key: string) => `${idBase}-panel-${key}`;
