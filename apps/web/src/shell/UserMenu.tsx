import { useEffect, useId, useRef, useState } from "react";
import type { FocusEvent } from "react";
import type { Session } from "../api/types";
import { Avatar } from "../components/Avatar";
import { Button } from "../components/Button";
import { ChevronDownIcon, SignOutIcon } from "../components/icons";
import { roleLabel } from "../lib/labels";

/** Who is signed in, their role, and the way out. Escape or a click elsewhere closes it. */
export function UserMenu({ session, onSignOut }: { session: Session; onSignOut: () => void }) {
  const [open, setOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const closeWhenFocusLeaves = (event: FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  };

  const hasOwnName = session.name !== null && session.name !== session.login;
  return (
    <div className="user-menu" ref={root} onBlur={closeWhenFocusLeaves}>
      <button
        ref={trigger}
        type="button"
        className="user-menu__trigger"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen(!open)}
      >
        <Avatar name={session.name ?? session.login} src={session.avatarUrl} />
        <span className="visually-hidden">Account: </span>
        <span className="user-menu__login">{session.login}</span>
        <ChevronDownIcon />
      </button>
      {open && (
        // The panel takes focus on a click inside it, so that such a click does not close it.
        <div id={panelId} className="user-menu__panel" tabIndex={-1}>
          <div className="user-menu__who">
            {hasOwnName && <p className="user-menu__name">{session.name}</p>}
            <p className={hasOwnName ? "caption" : "user-menu__name"}>{session.login}</p>
            <p className="caption">Role: {roleLabel(session.role)}</p>
          </div>
          <Button
            variant="ghost"
            icon={<SignOutIcon />}
            disabled={leaving}
            onClick={() => {
              setLeaving(true);
              onSignOut();
            }}
          >
            {leaving ? "Signing out" : "Sign out"}
          </Button>
        </div>
      )}
    </div>
  );
}
