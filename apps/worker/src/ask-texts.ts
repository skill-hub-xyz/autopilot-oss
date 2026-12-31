import type { Ask, AskPlan, AskQuestion } from "@autopilot/core";

/**
 * Every text of an ask, passed through `clean`: each question, header, option and description,
 * and a plan's summary, steps, done-when and review note. An ask is written by Claude, and
 * Claude can read the run's Claude token, so an ask is cleaned like any text the run shows
 * before it is stored or emitted (docs/sessions.md, step 2).
 */
export function cleanQuestions(questions: readonly AskQuestion[], clean: (text: string) => string): AskQuestion[] {
  return questions.map((one) => ({
    question: clean(one.question),
    ...(one.header === undefined ? {} : { header: clean(one.header) }),
    options: one.options.map((option) => ({
      label: clean(option.label),
      ...(option.description === undefined ? {} : { description: clean(option.description) }),
      ...(option.recommended === true ? { recommended: true as const } : {}),
    })),
    ...(one.multiSelect === true ? { multiSelect: true } : {}),
  }));
}

export function cleanPlan(plan: AskPlan, clean: (text: string) => string): AskPlan {
  return {
    summary: clean(plan.summary),
    steps: plan.steps.map(clean),
    ...(plan.doneWhen === undefined ? {} : { doneWhen: clean(plan.doneWhen) }),
    ...(plan.review === undefined
      ? {}
      : {
          review: {
            verdict: plan.review.verdict,
            ...(plan.review.note === undefined ? {} : { note: clean(plan.review.note) }),
          },
        }),
  };
}

export function cleanAsk(ask: Ask, clean: (text: string) => string): Ask {
  return ask.kind === "questions"
    ? { askId: ask.askId, kind: "questions", questions: cleanQuestions(ask.questions, clean) }
    : { askId: ask.askId, kind: "plan", plan: cleanPlan(ask.plan, clean) };
}

/**
 * When Claude marks the option it recommends, as the ask tool's description says it. With Settings,
 * Runs' "Take Claude's recommended answers" on, an ask whose every question has a mark is answered
 * with the marks, and nobody reads it first: so a mark must be one Claude would stand behind.
 */
export const RECOMMEND_RULE =
  "On each question, mark the option you recommend with recommended: true when the code, the ticket or good practice gives you a clear answer (at most one where one option is picked; each you recommend where several may be). Leave every option unmarked when only the person can know: a decision of the business, a preference, or a fact that is nowhere in the repository. The person may have let Autopilot take your recommended answer without reading it, so mark only an answer you would stand behind. Use the mark, never words: write no \"(Recommended)\" into a label.";
