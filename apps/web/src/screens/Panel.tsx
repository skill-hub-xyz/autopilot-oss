import type { ReactNode } from "react";
import { BrandMark } from "../components/BrandMark";
import "./panel.css";

/**
 * The layout of the small screens outside the app shell: the brand over one centred card,
 * on the glow. `plain` leaves the card out, for a screen that is only passing
 * through.
 */
export function Panel({ children, plain = false }: { children: ReactNode; plain?: boolean }) {
  return (
    <main className="panel glow">
      <BrandMark size="large" />
      {plain ? children : <div className="panel__card">{children}</div>}
    </main>
  );
}
