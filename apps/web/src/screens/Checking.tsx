import { Panel } from "./Panel";

/** Shown for the moment it takes to ask the server who is signed in. */
export function Checking() {
  return (
    <Panel plain>
      <p className="caption" role="status">
        Checking who is signed in
      </p>
    </Panel>
  );
}
