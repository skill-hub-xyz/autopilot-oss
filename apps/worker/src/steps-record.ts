import { PHASES, foldSteps, type FoldEvent, type Folded } from "@autopilot/core";
import type { EventInput, Events } from "./emit";

/** The most events the recorder keeps: the fold needs few, and a run's are many. */
const KEPT_MAX = 5_000;

/**
 * The run's events as the fold of its steps needs them (core's insights-steps.ts), kept as the run
 * emits them: it passes each one on as it is, and keeps a few of its fields with the time. Only
 * the events that can move a stretch are kept (asks, answers, reviews, tagged ones, the end), so
 * a long run stays small. At the end, the run hands the fold in with its result.
 */
export class StepRecorder implements Events {
  private readonly kept: FoldEvent[] = [];
  private current = 0;
  private seq = 0;
  private first: number | null = null;

  constructor(
    private readonly inner: Events,
    private readonly clock: () => number,
  ) {}

  phase(index: number): void {
    if (Number.isInteger(index) && index > this.current && index < PHASES.length) this.current = index;
    this.inner.phase(index);
  }

  doing(text: string): void {
    this.inner.doing(text);
  }

  emit(event: EventInput): void {
    this.inner.emit(event);
    try {
      if (event.phase !== undefined) this.phase(event.phase);
      const at = this.clock();
      this.first ??= at;
      const moves = event.step !== undefined || event.kind === "ask" || event.kind === "answer" || event.kind === "review" || event.kind === "end";
      if (!moves || this.kept.length >= KEPT_MAX) return;
      this.seq += 1;
      this.kept.push({
        seq: this.seq,
        ts: new Date(at).toISOString(),
        phase: this.current,
        kind: event.kind,
        title: event.title,
        ...(event.step !== undefined ? { step: event.step } : {}),
        ...(event.verdict !== undefined ? { verdict: event.verdict } : {}),
        ...(event.round !== undefined ? { round: event.round } : {}),
        ...(event.by !== undefined ? { by: event.by } : {}),
        // Autopilot answered by itself: no person's turn (insights-steps.ts).
        ...(event.auto === true ? { auto: true } : {}),
        ...(event.askId !== undefined ? { askId: event.askId } : {}),
        ...(event.ask !== undefined ? { ask: { askId: event.ask.askId, kind: event.ask.kind } } : {}),
      });
    } catch {
      // The steps miss this one. The run does not stop for it.
    }
  }

  /** The run's steps from its first event to now, the run's end when it has emitted it. */
  folded(): Folded {
    const start: FoldEvent[] = this.first === null ? [] : [{ seq: 0, ts: new Date(this.first).toISOString(), kind: "run", title: "" }];
    const events = [...start, ...this.kept];
    // A run whose end could not be emitted ends now.
    if (!this.kept.some((one) => one.kind === "end")) events.push({ seq: this.seq + 1, ts: new Date(this.clock()).toISOString(), kind: "end", title: "" });
    return foldSteps(events);
  }
}
