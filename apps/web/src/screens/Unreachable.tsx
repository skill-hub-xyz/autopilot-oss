import { Button } from "../components/Button";
import { EmptyState } from "../components/EmptyState";
import { AlertIcon } from "../components/icons";
import { useDocumentTitle } from "../lib/hooks";
import { Panel } from "./Panel";

/** Shown when the app could not find out who is signed in. */
export function Unreachable({ reason, onRetry }: { reason: string; onRetry: () => void }) {
  useDocumentTitle("Autopilot");
  return (
    <Panel>
      <EmptyState
        heading
        role="alert"
        icon={<AlertIcon />}
        line="The request failed"
        detail={`Autopilot could not check who is signed in. ${reason}`}
        action={
          <Button variant="primary" onClick={onRetry}>
            Retry
          </Button>
        }
      />
    </Panel>
  );
}
