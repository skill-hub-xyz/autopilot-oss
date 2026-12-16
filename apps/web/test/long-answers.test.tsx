// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ASK_LIMITS } from "@autopilot/core/screens";
import type { Ask, AskAnswer, PendingAsk, RunEvent } from "../src/api/types";
import { CountedText, countWords, isTextFile, readTextFile, tooLong } from "../src/components/CountedText";
import { AnswerSaid, AnswerSent, AskCard, LongText, MessageSaid } from "../src/screens/run/Session";
import { resetBrowser, serve, signedIn } from "./support";

/** A long answer, pasted: nothing a person sends is cut, and the pages show its start with Show all. */

afterEach(() => {
  cleanup();
  resetBrowser();
  vi.unstubAllGlobals();
});

const RUN = "6c4d2f1e0a93";
const ASK_ID = "a3f9c2e1b7d40";
const QUESTION: Ask = {
  askId: ASK_ID,
  kind: "questions",
  questions: [{ question: "Which fields does a passkey keep?", options: [{ label: "The usual" }, { label: "Others" }] }],
};
/** The most a person may write, in a script of three bytes a character. */
const LONG = "語".repeat(ASK_LIMITS.own);

function Box({ max, files = false }: { max: number; files?: boolean }) {
  const [text, setText] = useState("");
  return (
    <label>
      Words
      <CountedText value={text} max={max} files={files} onText={setText} />
    </label>
  );
}

const flush = () => act(async () => {});

describe("a box a person writes in", () => {
  it("keeps a paste past its limit whole, says how much to take out, and has no maxLength", () => {
    render(<Box max={10_000} />);
    const box = screen.getByRole("textbox", { name: "Words" });
    expect(box.hasAttribute("maxlength")).toBe(false);
    fireEvent.change(box, { target: { value: "x".repeat(7_000) } });
    expect(screen.queryByText(/of 10,000/)).toBeNull();
    fireEvent.change(box, { target: { value: "x".repeat(9_200) } });
    expect(screen.getByText("9,200 of 10,000")).toBeTruthy();
    fireEvent.change(box, { target: { value: "x".repeat(12_345) } });
    expect((box as HTMLTextAreaElement).value).toHaveLength(12_345);
    expect(screen.getByRole("alert").textContent).toBe("12,345 of 10,000 characters: take out 2,345 characters to send.");
    expect(box.getAttribute("aria-invalid")).toBe("true");
    expect(tooLong("x".repeat(12_345), 10_000)).toBe(true);
    expect(countWords("x".repeat(10_001), 10_000)).toEqual({ words: "10,001 of 10,000 characters: take out 1 character to send.", over: true });
  });

  it("puts a text file's words in the box, and refuses one that is not text or too large, saying why", async () => {
    render(<Box max={20} files />);
    const box = () => screen.getByRole("textbox", { name: /^Words/ }) as HTMLTextAreaElement;
    const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(screen.getByRole("button", { name: "From a file" })).toBeTruthy();
    const pick = async (file: File) => {
      fireEvent.change(picker, { target: { files: [file] } });
      await flush();
      await flush();
    };
    await pick(new File(["- id\r\n- name"], "fields.md", { type: "text/markdown" }));
    expect(box().value).toBe("- id\n- name");
    await pick(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" }));
    expect(screen.getByRole("alert").textContent).toBe("shot.png is not a text file. Choose a text file, such as .md, .txt, .json, .csv or a source file.");
    await pick(new File(["x".repeat(30)], "notes.txt", { type: "text/plain" }));
    expect(screen.getByRole("alert").textContent).toBe("notes.txt has 30 characters: an answer here takes at most 20. Take some out first.");
    expect(box().value).toBe("- id\n- name");
    // A dropped file goes in after what is there.
    fireEvent.drop(box(), { dataTransfer: { files: [new File(["- at"], "more.yaml")], types: ["Files"] } });
    await flush();
    await flush();
    expect(box().value).toBe("- id\n- name\n\n- at");
    expect(isTextFile({ name: "schema.json", type: "" })).toBe(true);
    expect(isTextFile({ name: "Dockerfile", type: "" })).toBe(true);
    expect(isTextFile({ name: "spec.pdf", type: "application/pdf" })).toBe(false);
    expect(await readTextFile(new File(["a\u0000b"], "x.txt", { type: "text/plain" }), 20)).toEqual({ why: "x.txt does not read as text." });
  });
});

describe("answering at length", () => {
  const pending: PendingAsk = { ...QUESTION, v: 1, runId: RUN, askedAt: new Date().toISOString(), waitUntil: new Date(Date.now() + 3_600_000).toISOString() };

  it("sends a long answer in the person's own words whole, and refuses one past the limit with the text kept", () => {
    const sent: AskAnswer[] = [];
    render(<ol><AskCard pending={pending} step={{ step: "idle" }} onSend={(_id, answer) => sent.push(answer)} now={Date.now()} /></ol>);
    const box = screen.getByRole("textbox", { name: "Or answer in your own words" });
    fireEvent.change(box, { target: { value: `${LONG}語` } });
    fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
    expect(sent).toEqual([]);
    expect((box as HTMLTextAreaElement).value).toHaveLength(ASK_LIMITS.own + 1);
    expect(screen.getByText("The question's answer is too long: at most 50,000 characters.")).toBeTruthy();
    fireEvent.change(box, { target: { value: LONG } });
    fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
    expect(sent).toEqual([{ kind: "questions", answers: [{ picked: [], own: LONG }] }]);
  });

  it("shows a long answer by its start, and all of it on Show all, from the bucket", async () => {
    signedIn();
    const answer: AskAnswer = { kind: "questions", answers: [{ picked: ["The usual"], own: LONG }] };
    const calls = serve({
      [`GET /api/runs/${RUN}/said?ask=${ASK_ID}`]: {
        status: 200,
        body: { kind: "answer", record: { v: 1, askId: ASK_ID, answer, by: "sample-approver", at: new Date().toISOString() } },
      },
    });
    const event: RunEvent = {
      v: 1, seq: 3, ts: new Date().toISOString(), runId: RUN, phase: 1, kind: "answer", title: "sample-approver answered",
      askId: ASK_ID, by: "sample-approver", note: `The usual · ${"語".repeat(1_400)}…`, whole: ASK_LIMITS.own, doing: "",
    };
    render(<ol><AnswerSaid event={event} ask={QUESTION} from={event.ts} /></ol>);
    expect(screen.getByText("50,000 characters in all")).toBeTruthy();
    expect(document.body.textContent).not.toContain("語".repeat(1_500));
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    await flush();
    await flush();
    expect(calls.map((call) => call.url)).toEqual([`/api/runs/${RUN}/said?ask=${ASK_ID}`]);
    expect(screen.getByRole("region", { name: "The whole text" }).textContent).toContain(LONG);
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(screen.queryByRole("region", { name: "The whole text" })).toBeNull();
  });

  it("shows a long message by its start, and all of it by its number", async () => {
    signedIn();
    serve({
      [`GET /api/runs/${RUN}/said?message=2`]: {
        status: 200,
        body: { kind: "message", message: { seq: 2, text: LONG, by: "sample-approver", at: new Date().toISOString() } },
      },
    });
    const event: RunEvent = {
      v: 1, seq: 4, ts: new Date().toISOString(), runId: RUN, phase: 1, kind: "message", title: "sample-approver wrote to Claude",
      by: "sample-approver", msg: 2, note: `${"語".repeat(1_499)}…`, whole: ASK_LIMITS.own, doing: "",
    };
    render(<ol><MessageSaid event={event} from={event.ts} /></ol>);
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    await flush();
    await flush();
    expect(screen.getByRole("region", { name: "The whole text" }).textContent).toBe(LONG);
  });

  it("shows an answer it sent by its start, with all of it at hand, and a short one as it is", async () => {
    const answer: AskAnswer = { kind: "questions", answers: [{ picked: [], own: LONG }] };
    render(<ol><AnswerSent ask={QUESTION} answer={answer} sending={false} from={new Date().toISOString()} /></ol>);
    expect(screen.getByText("50,000 characters in all")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    await flush();
    expect(screen.getByRole("region", { name: "The whole text" }).textContent).toContain(LONG);
    cleanup();
    render(<LongText className="feature-text" text="A short post." />);
    expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
    expect(screen.getByText("A short post.")).toBeTruthy();
  });
});
