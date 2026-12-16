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
