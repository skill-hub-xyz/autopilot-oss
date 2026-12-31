import { describe, expect, it } from "vitest";
import { signSession, type QueuePage } from "@autopilot/core";
import type { BlockingIssue, LinearIssue } from "@autopilot/connectors/linear";
import { handle } from "../src/handler";
import type { Batch } from "../src/batch-record";
import { CHECK_AFTER_MS, checkGiveUpMs, actOnBatch, orderTick } from "../src/batches";
import { HELD_KEY, LATE_LABEL_MS, heldListOf, letGoHeld, pressedInAutopilot, waitsForOrder, type HeldEntry } from "../src/held";
import type { Deps, StartJob } from "../src/ports";
import type { StartOutcome } from "../src/start";
import { WAITS_KEY, waitsListOf } from "../src/waits";
import { BASE, NOW, RUN_KEY, http, httpEvent, setup, taggedObjects, type World } from "./world";

/**
 * "Let Autopilot decide" (batches.ts): several tickets sent together, held until one short task
 * has worked out which must wait for which. Every name here is made up; no task runs: the tests
 * call the task's routes as its worker would.
 */

const ORIGIN = "https://autopilot.example.test";
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const session = signSession({ v: 1, id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null, exp: NOW / 1000 + 3600 }, RUN_KEY);

const ticket = (n: number, change: Partial<LinearIssue> = {}): LinearIssue => ({
  id: `issue-uuid-${n}`,
  identifier: `ENG-${n}`,
  title: `[BE] Part ${n} of the orders work`,
  description: `Add part ${n} of the orders endpoint.\n\nDone when:\n- it answers 200\n- it is tested`,
  url: `https://linear.app/acme/issue/ENG-${n}`,
  teamKey: "ENG",
  labels: [],
  stateType: "backlog",
  ...change,
});
const blocking = (issue: LinearIssue): BlockingIssue => ({
  id: issue.id,
  identifier: issue.identifier,
  title: issue.title,
  url: issue.url,
  teamKey: issue.teamKey,
  stateType: issue.stateType ?? "started",
});

const A = ticket(51);
const B = ticket(52);
const C = ticket(53);
/** In flight already: labelled, with a run going. */
const F = ticket(60, { labels: [{ id: "label-auto", name: "Autopilot" }], stateType: "started" });

const startJob = (issue: LinearIssue, change: Partial<StartJob> = {}): StartJob => ({
  kind: "start",
  candidate: { issueId: issue.id, action: "update", previousLabelIds: [] },
  deliveryId: `delivery-${issue.identifier}`,
  baseUrl: BASE,
  receivedAt: NOW,
  ...change,
});

function scene(change: Partial<World> = {}) {
  const made = setup({
    web: WEB_ON,
    issue: null,
    others: Object.fromEntries([A, B, C, F].map((one) => [one.id, structuredClone(one)])),
    notesOf: Object.fromEntries([A, B, C, F].map((one) => [one.id, [] as string[]])),
    ...change,
  });
  const bucket = made.deps.ui.ops.writes as ReturnType<typeof taggedObjects>;
  // No connector settings kept: the shared Claude token is the admins' set at install, whose runs use it.
  made.deps.ui = { ...made.deps.ui, connectors: { ...made.deps.ui.connectors, writes: null } as Deps["ui"]["connectors"] };
  const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const response = await http(
      httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
        origin: ORIGIN,
        authorization: `Bearer ${session}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      }),
      made.deps,
    );
    return { status: response.statusCode, body: JSON.parse(response.body) as Record<string, any> };
  };
  const held = (): HeldEntry[] => heldListOf(bucket.saved.get(HELD_KEY)).tickets;
  const record = () => waitsListOf(bucket.saved.get(WAITS_KEY));
  const batch = (): Batch => record().batches[0]!;
  /** As Linear does: a ticket given the label has it from then on. */
  const labelOn = () => {
    for (const id of made.labelled) {
      const one = made.world.others[id];
      if (one && !one.labels.some((label) => label.name === "Autopilot")) one.labels.push({ id: "label-autopilot", name: "Autopilot" });
    }
  };
  /** The page's Send: a batch, then each ticket into it; `sent` says it is done unless told not to. */
  const send = async (tickets: LinearIssue[], options: { done?: boolean } = {}) => {
    const made_ = await call("POST", "/api/queue/batches", { tickets: tickets.map((one) => one.identifier) });
    expect(made_.status).toBe(200);
    const id = made_.body.id as string;
    const answers = [];
    for (const one of tickets) answers.push(await call("POST", "/api/send", { ticket: one.identifier, batch: id }));
    labelOn();
    if (options.done !== false) expect(await call("POST", `/api/queue/batches/${id}`, { act: "sent" })).toEqual({ status: 200, body: { ok: true } });
    return { id, answers };
  };
  const advance = (ms: number) => {
    const at = made.deps.now() + ms;
    made.deps.now = () => at;
  };
  const run = async (job: StartJob) => (await handle(job, made.deps)) as StartOutcome;
  /** The check's worker: its token is the last task launched. */
  const worker = () => {
    const launch = made.launches.at(-1)!;
    expect(launch.environment.AUTOPILOT_TASK_KIND).toBe("queue-order");
    const token = launch.environment.AUTOPILOT_RUN_TOKEN!;
    return async (route: string, body?: unknown) => {
      const response = await http(httpEvent("POST", route, body === undefined ? "" : JSON.stringify(body), { authorization: `Bearer ${token}` }), made.deps);
      return { status: response.statusCode, body: JSON.parse(response.body) as any };
    };
  };
  /** The check's answer, after its input. */
  const answer = async (body: unknown) => {
    const task = worker();
    const input = await task("/runs/input");
    expect(input.status).toBe(200);
    return { input: input.body, result: await task("/runs/result", body) };
  };
  /** The tick's two parts: the batches', then the held tickets'. */
  const tick = async () => {
    const said = await orderTick(made.deps);
    return `${said} | ${await letGoHeld(made.deps)}`;
  };
  const released = () => made.jobs.filter((job): job is StartJob => job.kind === "start" && (job as StartJob).release === true).map((job) => job.candidate.issueId);
  return { ...made, bucket, call, held, record, batch, send, advance, run, worker, answer, tick, released, labelOn };
}

describe("the batch's record", () => {
  it("reads a record with no batches as none, leaves out a batch it cannot read, and keeps a good one", () => {
    expect(waitsListOf(undefined)).toEqual({ v: 1, tickets: [], batches: [] });
    const good: Batch = { id: "0123456789ab", by: "octo-cat", person: 4242, at: new Date(NOW).toISOString(), baseUrl: BASE, asked: ["ENG-51", "ENG-52"], tickets: [], state: "sending" };
    expect(waitsListOf({ v: 1, tickets: [], batches: [{ id: "nope" }, good, { ...good, id: "ba7c4e000000", state: "lost" }] }).batches).toEqual([good]);
  });

  it("refuses a batch of one ticket, of another team's, or one named twice", async () => {
    const made = scene();
    for (const tickets of [["ENG-51"], ["ENG-51", "OPS-2"], ["ENG-51", "ENG-51"], []]) {
      expect((await made.call("POST", "/api/queue/batches", { tickets })).status).toBe(400);
    }
    expect(made.record().batches).toEqual([]);
  });

  it("is never taken for no batch when it cannot be read: the start of a batch's ticket does not go on", async () => {
    const made = scene();
    await made.send([A, B], { done: false });
    const getJson = made.bucket.getJsonTagged;
    made.bucket.getJsonTagged = async (key) => {
      if (key === HELD_KEY) throw new Error("the bucket did not answer");
      return await getJson(key);
    };
    const outcome = await made.run(startJob(A));
    expect(outcome.outcome).toBe("rejected");
    expect(made.launches).toEqual([]);
    // Nor does the tick let go of anything, or start the check, on a guess.
    made.advance(CHECK_AFTER_MS);
    await made.tick();
    expect(made.launches).toEqual([]);
  });

  it("is changed by one copy at a time: two pages saying sent start one check", async () => {
    const made = scene();
    const { id } = await made.send([A, B], { done: false });
    const both = await Promise.all([made.call("POST", `/api/queue/batches/${id}`, { act: "sent" }), made.call("POST", `/api/queue/batches/${id}`, { act: "sent" })]);
    expect(both.map((one) => one.status)).toEqual([200, 200]);
    expect(made.launches.length).toBe(1);
    expect(made.batch().state).toBe("checking");
  });
});

describe("a Send into a batch", () => {
  it("holds the ticket for the batch, says nothing on it, and its start begins no run", async () => {
    const made = scene();
    const { id, answers } = await made.send([A, B], { done: false });
    expect(answers.map((one) => one.body)).toEqual([
      { ok: true, batch: id },
      { ok: true, batch: id },
    ]);
    expect(made.held().map((entry) => [entry.key, entry.batch])).toEqual([
      ["ENG-51", id],
      ["ENG-52", id],
    ]);
    expect(made.batch().tickets.map((one) => one.key)).toEqual(["ENG-51", "ENG-52"]);
    const outcome = await made.run(startJob(A));
    expect(outcome).toEqual({ outcome: "rejected", reason: "held: it waits for its batch's order" });
    expect(made.launches).toEqual([]);
    expect(made.world.notesOf[A.id] ?? []).toEqual([]);
  });

  it("gives only the label's own late start to the batch once the ticket was let go: work that goes on and a later start are not held back", async () => {
    const made = scene();
    const { body } = await made.call("POST", "/api/queue/batches", { tickets: ["ENG-51", "ENG-52"] });
    await made.call("POST", "/api/send", { ticket: "ENG-51", batch: body.id });
    made.labelOn();
    // Held for the batch: every start but the hold's own is the batch's, work that goes on too.
    expect(await waitsForOrder(made.deps, A.id, { receivedAt: NOW, goesOn: true, pressed: false })).toBe(true);
    await made.call("POST", `/api/queue/batches/${body.id}`, { act: "sent" });
    await made.tick();
    expect(made.released()).toEqual([A.id]);
    const letGo = Date.parse(made.held()[0]!.released!.at);

    // The label's own start, come late: the function had it before the ticket was let go, or just after.
    expect(await made.run(startJob(A))).toEqual({ outcome: "rejected", reason: "held: it waits for its batch's order" });
    expect(await waitsForOrder(made.deps, A.id, { receivedAt: letGo + LATE_LABEL_MS, goesOn: false, pressed: false })).toBe(true);
    // A run AWS lost that starts again, or a session that picks up with answers: never the batch's.
    expect(await waitsForOrder(made.deps, A.id, { receivedAt: letGo, goesOn: true, pressed: false })).toBe(false);
    // A start a person makes later is theirs.
    expect(await waitsForOrder(made.deps, A.id, { receivedAt: letGo + LATE_LABEL_MS + 1, goesOn: false, pressed: false })).toBe(false);
    expect(made.launches).toEqual([]);
    made.advance(LATE_LABEL_MS + 60_000);
    const later = await made.run(startJob(A, { deliveryId: "delivery-later", receivedAt: made.deps.now() }));
    expect(later).not.toMatchObject({ reason: "held: it waits for its batch's order" });
    expect(later.outcome).toBe("started");
    expect(made.launches.length).toBe(1);
  });

  it("starts a person's Try again from Autopilot that comes within two minutes of the ticket being let go", async () => {
    const made = scene();
    const { body } = await made.call("POST", "/api/queue/batches", { tickets: ["ENG-51", "ENG-52"] });
    await made.call("POST", "/api/send", { ticket: "ENG-51", batch: body.id });
    made.labelOn();
    await made.call("POST", `/api/queue/batches/${body.id}`, { act: "sent" });
    await made.tick();
    const letGo = Date.parse(made.held()[0]!.released!.at);
    // Its run starts, and stops at once; its person presses Try again on its page, which writes
    // their post on the ticket and moves the label (features.ts, postToTicket).
    const release = made.jobs.find((job): job is StartJob => job.kind === "start" && (job as StartJob).release === true)!;
    expect((await made.run(release)).outcome).toBe("started");
    const runToken = made.launches.at(-1)!.environment.AUTOPILOT_RUN_TOKEN!;
    const failed = await http(httpEvent("POST", "/runs/result", JSON.stringify({ status: "failed", summary: "The tests would not run." }), { authorization: `Bearer ${runToken}` }), made.deps);
    expect(failed.statusCode).toBe(200);
    made.advance(30_000);
    // The label's own start, come late after that run: still nothing more.
    expect(await made.run(startJob(A, { receivedAt: letGo + 30_000 }))).toEqual({ outcome: "rejected", reason: "held: it waits for its batch's order" });
    const beforePress = [...made.world.notesOf[A.id]!];
    made.world.notesOf[A.id]!.push("**Try again** by octo-cat from the web app.");
    made.advance(30_000);
    const pressed = await made.run(startJob(A, { deliveryId: "delivery-try-again", receivedAt: letGo + 60_000 }));
    expect(pressed).toEqual(expect.objectContaining({ outcome: "started" }));
    expect(made.launches.length).toBe(2);
    // Start over is a press too; a run's own notes are not.
    expect(pressedInAutopilot([...beforePress, "**Autopilot** will start this ticket over, as octo-cat asked in Autopilot: the next run starts afresh on a new branch."])).toBe(true);
    expect(pressedInAutopilot(beforePress)).toBe(false);
    expect(pressedInAutopilot([])).toBe(false);
  });

  it("starts a ticket of Start them together once, also when its label's own start comes late", async () => {
    const made = scene();
    const { id } = await made.send([A, B]);
    const checks = made.launches.length;
    expect(await made.call("POST", `/api/queue/batches/${id}`, { act: "together" })).toEqual({ status: 200, body: { ok: true } });
    // The label's own start, before the tick lets the ticket go: the hold gives its start.
    expect(await made.run(startJob(A))).toEqual({ outcome: "rejected", reason: "held: it waits for its batch's order" });
    expect(made.launches.length).toBe(checks);
    await made.tick();
    expect(made.released()).toEqual([A.id, B.id]);
    const release = made.jobs.find((job): job is StartJob => job.kind === "start" && (job as StartJob).release === true && job.candidate.issueId === B.id)!;
    expect((await made.run(release)).outcome).toBe("started");
    // And after: B's run started (and may have stopped already); its label's start, come late, starts nothing more.
    made.advance(30_000);
    expect(await made.run(startJob(B))).toEqual({ outcome: "rejected", reason: "held: it waits for its batch's order" });
    expect(made.launches.length).toBe(checks + 1);
  });

  it("is not refused for every agent slot being in use", async () => {
    const made = scene({ running: 2 });
    expect((await made.call("POST", "/api/send", { ticket: "ENG-53" })).body).toMatchObject({ error: "busy" });
    const { answers } = await made.send([A, B], { done: false });
    expect(answers.map((one) => one.status)).toEqual([200, 200]);
  });

  it("does not go out when its hold cannot be written: no label, and not in the batch", async () => {
    const made = scene();
    const { body } = await made.call("POST", "/api/queue/batches", { tickets: ["ENG-51", "ENG-52"] });
    const put = made.bucket.putJsonIf;
    made.bucket.putJsonIf = async (key, value, condition) => {
      if (key === HELD_KEY) throw new Error("the bucket did not answer");
      return await put(key, value, condition);
    };
    expect(await made.call("POST", "/api/send", { ticket: "ENG-51", batch: body.id })).toEqual({ status: 502, body: { error: "upstream", connector: "AWS" } });
    expect(made.labelled).toEqual([]);
    expect(made.batch().tickets).toEqual([]);
  });

  it("does not go out when the batch is gone, is over, or does not name the ticket; nor is it held then", async () => {
    const made = scene();
    expect((await made.call("POST", "/api/send", { ticket: "ENG-51", batch: "0123456789ab" })).status).toBe(404);
    const { id } = await made.send([A, B]);
    expect((await made.call("POST", "/api/send", { ticket: "ENG-53", batch: id })).status).toBe(400);
    made.record();
    expect(made.held().map((entry) => entry.key)).toEqual(["ENG-51", "ENG-52"]);
    expect(made.labelled).toEqual([A.id, B.id]);
  });

  it("keeps its hold and its place when Linear's answer to the label is lost: Linear is asked, and the tick settles what it cannot tell", async () => {
    const made = scene();
    const { body } = await made.call("POST", "/api/queue/batches", { tickets: ["ENG-51", "ENG-52", "ENG-53"] });
    // Linear takes the label, or not, and its answer does not come back; for C, it then does not answer at all.
    let lost: "taken" | "not taken" | "not known" = "taken";
    let silent = false;
    const linear = made.deps.linear;
    made.deps.linear = async () =>
      new Proxy(await linear(), {
        get: (port, name, receiver) => {
          if (name === "addLabel") {
            return async (issueId: string, team: string, label: string) => {
              if (lost === "taken") {
                await port.addLabel(issueId, team, label);
                made.labelOn();
              }
              silent = lost === "not known";
              throw new Error("Linear did not answer in time");
            };
          }
          if (name === "getIssue" && silent) return async () => { throw new Error("Linear did not answer"); };
          return Reflect.get(port, name, receiver);
        },
      });
    // A: the label went on. It is sent, held for the batch, and its label's start waits for the order.
    expect(await made.call("POST", "/api/send", { ticket: "ENG-51", batch: body.id })).toEqual({ status: 200, body: { ok: true, batch: body.id } });
    expect(await made.run(startJob(A))).toEqual({ outcome: "rejected", reason: "held: it waits for its batch's order" });
    // B: it did not. Not sent: out of the batch, and not held.
    lost = "not taken";
    expect(await made.call("POST", "/api/send", { ticket: "ENG-52", batch: body.id })).toEqual({ status: 502, body: { error: "upstream", connector: "Linear" } });
    // C: not known. Its hold and its place stay; the tick's look, once the order is known, drops a hold with no label.
    lost = "not known";
    expect(await made.call("POST", "/api/send", { ticket: "ENG-53", batch: body.id })).toEqual({ status: 502, body: { error: "upstream", connector: "Linear" } });
    silent = false;
    expect(made.held().map((entry) => [entry.key, entry.batch])).toEqual([
      ["ENG-51", body.id],
      ["ENG-53", body.id],
    ]);
    expect(made.batch().tickets.map((one) => one.key)).toEqual(["ENG-51", "ENG-53"]);
    await made.call("POST", `/api/queue/batches/${body.id}`, { act: "sent" });
    await made.answer({ status: "ordered", waits: [] });
    await made.tick();
    expect(made.released()).toEqual([A.id]);
    expect(made.held().map((entry) => entry.key)).toEqual(["ENG-51"]);
  });

  it("is taken out of the batch again when Linear will not take the label", async () => {
    const made = scene({ noLabel: true });
    const { body } = await made.call("POST", "/api/queue/batches", { tickets: ["ENG-51", "ENG-52"] });
    expect((await made.call("POST", "/api/send", { ticket: "ENG-51", batch: body.id })).status).toBe(409);
    expect(made.held()).toEqual([]);
    expect(made.batch().tickets).toEqual([]);
  });
});

describe("when the order is worked out", () => {
  it("starts the check once the page says every ticket it could send is sent", async () => {
    const made = scene();
    await made.send([A, B]);
    expect(made.batch().state).toBe("checking");
    expect(made.launches.length).toBe(1);
    // On the default model of a fix of conflicts, not the tickets' picks.
    expect(made.launches[0]!.environment.AUTOPILOT_CLAUDE_MODEL).toBeDefined();
  });

  it("starts it with the tickets sent, two minutes on, when the page was closed half way", async () => {
    const made = scene();
    const { body } = await made.call("POST", "/api/queue/batches", { tickets: ["ENG-51", "ENG-52", "ENG-53"] });
    await made.call("POST", "/api/send", { ticket: "ENG-51", batch: body.id });
    await made.call("POST", "/api/send", { ticket: "ENG-52", batch: body.id });
    made.labelOn();
    made.advance(CHECK_AFTER_MS - 1_000);
    await made.tick();
    expect(made.launches).toEqual([]);
    made.advance(1_000);
    await made.tick();
    expect(made.launches.length).toBe(1);
    const { input } = await made.answer({ status: "ordered", waits: [] });
    expect(input.tickets.map((one: { key: string }) => one.key)).toEqual(["ENG-51", "ENG-52"]);
  });

  it("needs no check for a batch of one ticket: it is let go", async () => {
    const made = scene();
    const { body } = await made.call("POST", "/api/queue/batches", { tickets: ["ENG-51", "ENG-52"] });
    await made.call("POST", "/api/send", { ticket: "ENG-51", batch: body.id });
    made.labelOn();
    await made.call("POST", `/api/queue/batches/${body.id}`, { act: "sent" });
    expect(made.launches).toEqual([]);
    expect(made.batch().state).toBe("ordered");
    await made.tick();
    expect(made.released()).toEqual([A.id]);
  });

  it("gives the task the tickets, those in flight, Linear's blocks among them, and the code to read", async () => {
    const made = scene({
      board: [{ id: F.id, identifier: F.identifier, title: F.title, url: F.url, updatedAt: new Date(NOW).toISOString(), stateType: "started", notes: [] }],
      blockedBy: { [B.id]: [blocking(A)] },
    });
    await made.send([A, B]);
    const { input } = await made.answer({ status: "ordered", waits: [] });
    expect(input).toMatchObject({
      kind: "queue-order",
      tickets: [
        { key: "ENG-51", title: A.title, text: A.description },
        { key: "ENG-52", title: B.title, text: B.description },
      ],
      blocks: [{ ticket: "ENG-52", by: "ENG-51" }],
      repos: [{ key: "backend", name: "api" }],
    });
    expect(input.github.token).toEqual(expect.any(String));
  });
});

describe("the answer, checked", () => {
  it("keeps a wait on a ticket of the batch, set by Autopilot with why, and lets the rest go", async () => {
    const made = scene();
    await made.send([A, B, C]);
    const { result } = await made.answer({ status: "ordered", waits: [{ ticket: "ENG-52", after: "ENG-51", why: "both change\nthe orders   handler" }] });
    expect(result).toEqual({ status: 200, body: { ok: true } });
    expect(made.batch()).toMatchObject({ state: "ordered", ordered: { keys: ["ENG-51", "ENG-52", "ENG-53"], kept: 1, left: 0 } });
    expect(made.record().tickets).toEqual([
      { issueId: B.id, key: "ENG-52", waits: [{ id: A.id, key: "ENG-51", title: A.title, url: A.url, by: "octo-cat", at: expect.any(String), why: "both change the orders handler", batch: made.batch().id }], asides: [] },
    ]);
    await made.tick();
    // The two nothing holds start; the third waits for the merge, and says so once, with why.
    expect(made.released().sort()).toEqual([A.id, C.id].sort());
    const waiting = made.held().find((entry) => entry.key === "ENG-52")!;
    expect(waiting.released).toBeUndefined();
    expect(waiting.blockers.map((one) => [one.key, one.from])).toEqual([["ENG-51", { where: "ordered", why: "both change the orders handler", at: expect.any(String) }]]);
    expect(made.world.notesOf[B.id]!.join("\n")).toContain("Autopilot set it to start after ENG-51 (both change the orders handler)");
    expect(made.world.notesOf[A.id]!.join("\n")).toContain("Autopilot worked out the order of the tickets sent with it");
  });

  it("keeps a wait on a ticket in flight when the input was given", async () => {
    const made = scene({ board: [{ id: F.id, identifier: F.identifier, title: F.title, url: F.url, updatedAt: new Date(NOW).toISOString(), stateType: "started", notes: [] }] });
    await made.send([A, B]);
    const { input } = await made.answer({ status: "ordered", waits: [{ ticket: "ENG-51", after: "ENG-60", why: "needs the table ENG-60 adds" }] });
    expect(input.inFlight.map((one: { key: string }) => one.key)).toEqual(["ENG-60"]);
    expect(made.batch().ordered).toMatchObject({ kept: 1, left: 0 });
    expect(made.record().tickets[0]!.waits[0]).toMatchObject({ key: "ENG-60", why: "needs the table ENG-60 adds" });
  });

  it("checks the answer again when a wait was kept while it was checked: one that would then close a circle is left out", async () => {
    const made = scene();
    // ENG-60 waits to start, held for its turn: it is in flight for the check, and a person may give it a wait.
    made.bucket.saved.set(HELD_KEY, {
      v: 1,
      tickets: [{ issueId: F.id, key: F.identifier, title: F.title, url: F.url, since: new Date(NOW).toISOString(), start: { kind: "start", baseUrl: BASE }, blockers: [], turn: "busy" }],
    });
    await made.send([A, B]);
    const task = made.worker();
    expect((await task("/runs/input")).body.inFlight.map((one: { key: string }) => one.key)).toEqual(["ENG-60"]);
    // While the answer is checked, a person sets ENG-60 to start after ENG-51, in the Queue.
    const put = made.bucket.putJsonIf;
    let added: { status: number; body: unknown } | null = null;
    made.bucket.putJsonIf = async (key, value, condition) => {
      if (key === WAITS_KEY && added === null) {
        added = { status: 0, body: null };
        added = await made.call("POST", "/api/features/ENG-60/waits", { add: "ENG-51" });
      }
      return await put(key, value, condition);
    };
    const answer = { status: "ordered", waits: [{ ticket: "ENG-51", after: "ENG-60", why: "needs the table ENG-60 adds" }] };
    // The task is told to report again (its worker does, on a 502), and the answer is checked on the waits as they are now.
    expect((await task("/runs/result", answer)).status).toBe(502);
    expect(added).toEqual({ status: 200, body: { ok: true } });
    made.bucket.putJsonIf = put;
    expect((await task("/runs/result", answer)).body).toEqual({ ok: true });
    expect(made.batch().ordered).toMatchObject({ kept: 0, left: 1 });
    expect(made.record().tickets.map((each) => [each.key, each.waits.map((wait) => wait.key)])).toEqual([["ENG-60", ["ENG-51"]]]);
  });

  it("leaves out, each noted, a wait on itself, on a ticket it was not given, twice, one Linear has, and one closing a circle", async () => {
    const made = scene({ blockedBy: { [C.id]: [blocking(A)] } });
    await made.send([A, B, C]);
    await made.answer({
      status: "ordered",
      waits: [
        { ticket: "ENG-51", after: "ENG-51", why: "itself" },
        { ticket: "ENG-51", after: "ENG-99", why: "never given" },
        { ticket: "ENG-99", after: "ENG-51", why: "not of the batch" },
        { ticket: "ENG-52", after: "ENG-51", why: "the same code" },
        { ticket: "ENG-52", after: "ENG-51", why: "the same code again" },
        { ticket: "ENG-51", after: "ENG-52", why: "a circle" },
        { ticket: "ENG-53", after: "ENG-51", why: "Linear has it" },
        { ticket: "ENG-51", after: "ENG-53", why: "a circle through Linear" },
        { ticket: "ENG-53", after: "ENG-52", why: "both read and write the same orders table, ".repeat(5) },
      ],
    });
    expect(made.batch().ordered).toMatchObject({ kept: 2, left: 7 });
    const waits = made.record().tickets.flatMap((one) => one.waits.map((wait) => `${one.key} after ${wait.key}: ${wait.why}`));
    expect(waits[0]).toBe("ENG-52 after ENG-51: the same code");
    // One line of 80 characters at most.
    const cut = made.record().tickets.find((one) => one.key === "ENG-53")!.waits[0]!.why!;
    expect(cut.length).toBeLessThanOrEqual(80);
    expect(cut.startsWith("both read and write the same orders table, both")).toBe(true);
    const notes = made.deps.recent.list().map((one) => one.outcome).join("\n");
    expect(notes).toContain("left out ENG-51 after ENG-51: itself");
    expect(notes).toContain("left out ENG-51 after ENG-99: a ticket it was not given");
    expect(notes).toContain("left out ENG-52 after ENG-51: twice");
    expect(notes).toContain("left out ENG-53 after ENG-51: Linear has it as a block already");
    expect(notes).toContain("left out ENG-51 after ENG-52: it would close a circle");
  });

  it("fails the check on an answer it cannot read, and starts nothing", async () => {
    const made = scene();
    await made.send([A, B]);
    await made.answer({ status: "ordered", waits: "none" });
    expect(made.batch()).toMatchObject({ state: "failed", why: "its answer could not be read." });
    await made.tick();
    expect(made.released()).toEqual([]);
    expect(made.held().map((entry) => entry.released)).toEqual([undefined, undefined]);
  });
});

describe("a check that fails", () => {
  it("starts nothing, and the Queue says why and who may act", async () => {
    const made = scene();
    await made.send([A, B]);
    await made.answer({ status: "failed", summary: "Claude Code stopped." });
    await made.tick();
    expect(made.released()).toEqual([]);
    const page = (await made.call("GET", "/api/queue")).body as QueuePage;
    expect(page.orderings).toEqual([
      { id: made.batch().id, keys: ["ENG-51", "ENG-52"], state: "failed", by: "octo-cat", sentAt: expect.any(String), why: "the task that reads them failed: Claude Code stopped.", canAct: true },
    ]);
    expect(page.tickets.filter((one) => one.key.startsWith("ENG-5")).map((one) => [one.key, one.stands, one.detail, one.canChange])).toEqual([
      ["ENG-51", "held", "Not started", false],
      ["ENG-52", "held", "Not started", false],
    ]);
  });

  it("is noticed when its task stopped without a word", async () => {
    const made = scene();
    await made.send([A, B]);
    made.world.taskState = { lastStatus: "STOPPED" };
    await made.tick();
    expect(made.batch()).toMatchObject({ state: "failed", why: "the task that reads them stopped without reporting." });
  });

  it("is given up past its task's minutes", async () => {
    const made = scene();
    await made.send([A, B]);
    made.advance(checkGiveUpMs() + 1_000);
    await made.tick();
    expect(made.batch().state).toBe("failed");
  });

  it("is tried again with a new check, whose answer then counts, and not the old one's", async () => {
    const made = scene();
    await made.send([A, B]);
    const old = made.worker();
    await old("/runs/input");
    await old("/runs/result", { status: "failed", summary: "" });
    expect(await made.call("POST", `/api/queue/batches/${made.batch().id}`, { act: "again" })).toEqual({ status: 200, body: { ok: true } });
    expect(made.launches.length).toBe(2);
    expect(made.batch().state).toBe("checking");
    expect((await old("/runs/result", { status: "ordered", waits: [{ ticket: "ENG-52", after: "ENG-51", why: "late" }] })).body).toEqual({ ok: true, ignored: true });
    await made.answer({ status: "ordered", waits: [] });
    expect(made.batch().state).toBe("ordered");
    expect(made.record().tickets).toEqual([]);
  });

  it("starts them together: the batch is over, its tickets go in their turn, and a later answer is ignored", async () => {
    const made = scene({ blockedBy: { [B.id]: [blocking(A)] } });
    await made.send([A, B]);
    const task = made.worker();
    await task("/runs/input");
    expect(await made.call("POST", `/api/queue/batches/${made.batch().id}`, { act: "together" })).toEqual({ status: 200, body: { ok: true } });
    expect(made.batch()).toMatchObject({ state: "together", ended: { by: "octo-cat" } });
    expect((await task("/runs/result", { status: "ordered", waits: [] })).body).toEqual({ ok: true, ignored: true });
    await made.tick();
    // A goes; B is still held by Linear's block, as if sent Together.
    expect(made.released()).toEqual([A.id]);
    expect(made.held().find((entry) => entry.key === "ENG-52")!.blockers.map((one) => one.key)).toEqual(["ENG-51"]);
  });

  it("does not end the batch for a ticket that joined it while Start them together was being judged: that one waits for its order", async () => {
    const made = scene();
    const { body } = await made.call("POST", "/api/queue/batches", { tickets: ["ENG-51", "ENG-52"] });
    await made.call("POST", "/api/send", { ticket: "ENG-51", batch: body.id });
    made.labelOn();
    // Start them together reads the batch with ENG-51 alone; the page's Send of ENG-52 lands before its first write.
    const put = made.bucket.putJsonIf;
    let joined = false;
    made.bucket.putJsonIf = async (key, value, condition) => {
      if (key === HELD_KEY && !joined) {
        joined = true;
        expect((await made.call("POST", "/api/send", { ticket: "ENG-52", batch: body.id })).status).toBe(200);
      }
      return await put(key, value, condition);
    };
    expect(await made.call("POST", `/api/queue/batches/${body.id}`, { act: "together" })).toEqual({ status: 200, body: { ok: true } });
    made.bucket.putJsonIf = put;
    made.labelOn();
    expect(joined).toBe(true);
    expect(made.batch().state).toBe("sending");
    await made.tick();
    expect(made.released()).toEqual([A.id]);
    const b = made.held().find((entry) => entry.key === "ENG-52")!;
    expect([b.batch, b.released]).toEqual([body.id, undefined]);
    // The page says it sent them: one ticket left, nothing to order, it is let go.
    await made.call("POST", `/api/queue/batches/${body.id}`, { act: "sent" });
    await made.tick();
    expect(made.released()).toEqual([A.id, B.id]);
  });

  it("lets only the sender or an admin try again", async () => {
    const made = scene();
    await made.send([A, B]);
    await made.answer({ status: "failed", summary: "" });
    const member = { id: 77, login: "someone-else", role: "member" as const };
    expect((await actOnBatch(made.batch().id, { act: "again" }, member, made.deps)).statusCode).toBe(403);
  });
});

describe("Start anyway on one ticket of a batch", () => {
  it("takes it out of the batch: the order is worked out for the others", async () => {
    const made = scene();
    await made.send([A, B, C]);
    const started = await made.call("POST", "/api/features/ENG-51/start-anyway", {});
    expect(started.status).toBe(200);
    const { input } = await made.answer({ status: "ordered", waits: [{ ticket: "ENG-51", after: "ENG-52", why: "too late for it" }, { ticket: "ENG-53", after: "ENG-51", why: "needs what it adds" }] });
    expect(input.tickets.map((one: { key: string }) => one.key)).toEqual(["ENG-52", "ENG-53"]);
    expect(made.batch().ordered).toMatchObject({ keys: ["ENG-52", "ENG-53"], kept: 1, left: 1 });
  });
});

describe("the Queue while the order is worked out", () => {
  it("shows the batch's tickets as being ordered, which nobody may change yet", async () => {
    const made = scene();
    await made.send([A, B]);
    const page = (await made.call("GET", "/api/queue")).body as QueuePage;
    expect(page.orderings).toEqual([{ id: made.batch().id, keys: ["ENG-51", "ENG-52"], state: "working", by: "octo-cat", sentAt: expect.any(String), canAct: true }]);
    expect(page.tickets.map((one) => [one.key, one.stands, one.canChange])).toEqual([
      ["ENG-51", "ordering", false],
      ["ENG-52", "ordering", false],
    ]);
    expect((await made.call("POST", "/api/features/ENG-52/waits", { add: "ENG-51" })).body).toEqual({ error: "being ordered" });
  });

  it("shows the order once known, with how many started and wait, until every one has started", async () => {
    const made = scene();
    await made.send([A, B]);
    await made.answer({ status: "ordered", waits: [{ ticket: "ENG-52", after: "ENG-51", why: "the same code" }] });
    await made.tick();
    const page = (await made.call("GET", "/api/queue")).body as QueuePage;
    expect(page.orderings).toEqual([{ id: made.batch().id, keys: ["ENG-51", "ENG-52"], state: "ordered", by: "octo-cat", sentAt: expect.any(String), started: 1, waiting: 1, canAct: true }]);
    const b = page.tickets.find((one) => one.key === "ENG-52")!;
    expect(b).toMatchObject({ stands: "held", canChange: true, after: [{ key: "ENG-51", from: { where: "ordered", why: "the same code" } }] });
    // A wait Autopilot set is taken off as a person's is.
    expect((await made.call("POST", "/api/features/ENG-52/waits", { remove: "ENG-51" })).body).toEqual({ ok: true, letGo: true });
  });
});
