import { cleanTail, redact, redactPieces, tail } from "@autopilot/core";

/**
 * The runner's own record of a run. The worker has no log destination, so the end of this
 * record travels with a failed result to the ticket. Every line is stripped of credentials
 * before it is kept.
 */
const PIECES_UP_TO = 200_000;

export class RunLog {
  private readonly lines: string[] = [];
  private readonly secrets: string[] = [];

  constructor(
    private readonly now: () => number = Date.now,
    private readonly echo: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  ) {}

  /** A value that must never appear in the log, a comment or a pull request. */
  addSecret(value: string | undefined): void {
    if (value && value.length >= 8 && !this.secrets.includes(value)) this.secrets.push(value);
  }

  knownSecrets(): readonly string[] {
    return this.secrets;
  }

  /** For text the runner wrote itself. Anything a program printed goes through cleanTail. */
  clean(text: string): string {
    const whole = redact(text, this.secrets);
    // A part of a secret, as a provider may echo one, goes too; past a size where that scan
    // would be slow (a Figma page, a transcript), whole secrets and their shapes only.
    return whole.length > PIECES_UP_TO ? whole : redactPieces(whole, this.secrets);
  }

  /** The end of a text of any size, with credentials removed. */
  cleanTail(text: string, maxChars: number): string {
    // A part of a secret, as a provider may echo one, goes too: the tail is short, so this is cheap.
    return redactPieces(cleanTail(text, maxChars, this.secrets), this.secrets);
  }

  step(message: string): void {
    const time = new Date(this.now()).toISOString().slice(11, 19);
    for (const part of this.clean(message).split("\n")) {
      const line = `${time} ${part}`;
      this.lines.push(line);
      this.echo(line);
    }
    if (this.lines.length > 2_000) this.lines.splice(0, this.lines.length - 2_000);
  }

  /** Output of a program that failed: only its last lines are worth keeping. */
  output(label: string, text: string, maxChars = 1_500): void {
    const kept = this.cleanTail(text.trim(), maxChars);
    if (kept) this.step(`${label}:\n${kept}`);
  }

  tail(maxChars: number): string {
    return tail(this.lines.join("\n"), maxChars);
  }
}
