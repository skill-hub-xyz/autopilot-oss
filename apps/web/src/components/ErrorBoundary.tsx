import { Component } from "react";
import type { ReactNode } from "react";
import { Button } from "./Button";
import { EmptyState } from "./EmptyState";
import { AlertIcon } from "./icons";

/** Keeps a fault in one screen from leaving a blank page. It says so and offers a reload. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <EmptyState
        role="alert"
        icon={<AlertIcon />}
        line="This screen could not be shown"
        detail="Something in it went wrong. Loading the page again may help."
        action={
          <Button variant="tertiary" onClick={() => window.location.reload()}>
            Reload
          </Button>
        }
      />
    );
  }
}
