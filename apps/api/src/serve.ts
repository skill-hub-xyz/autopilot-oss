import { stopDockerWorkers } from "./runtime";
import { main, say } from "./server";

// The API server's entry point (dist/server.js), as its image starts it: see server.ts.
// `server.js stop-workers` is what `docker compose down`, `stop` and an upgrade's recreation run in
// the API's container before they stop it (docker-compose.yml, pre_stop): the runs still going are
// stopped first, as the install's stop and not a person's, and go on once the API is back.
// It always exits 0: Compose gives up stopping anything when the hook fails.
if (process.argv[2] === "stop-workers") {
  stopDockerWorkers(process.env, say).then(
    (stopped) => {
      say(stopped === 0 ? "No run was going." : `Stopped ${stopped} run${stopped === 1 ? "" : "s"} still going: each goes on by itself when Autopilot starts again.`);
      process.exit(0);
    },
    (error: unknown) => {
      say(`The runs still going could not be stopped: ${error instanceof Error ? error.message : "unknown error"}`);
      process.exit(0);
    },
  );
} else {
  main().catch((error: unknown) => {
    say(`Autopilot's API could not start: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exit(1);
  });
}
