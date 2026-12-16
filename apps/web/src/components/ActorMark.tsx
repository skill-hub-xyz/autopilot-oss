import { actorName } from "../lib/labels";
import { Avatar } from "./Avatar";
import { SparkIcon } from "./icons";
import "./actor-mark.css";

/**
 * Who acted: the violet spark for the agent, an avatar for a person.
 * The name is there as text for screen readers. Pass `labelled={false}` where the name is
 * already written next to the mark.
 */
export function ActorMark({
  actor,
  who = null,
  labelled = true,
}: {
  actor: "agent" | "person";
  who?: string | null;
  labelled?: boolean;
}) {
  const name = actorName(actor, who);
  return (
    <span className="actor-mark" title={labelled ? name : undefined}>
      {actor === "agent" ? <SparkIcon /> : <Avatar name={who} size="small" />}
      {labelled && <span className="visually-hidden">{name}</span>}
    </span>
  );
}
