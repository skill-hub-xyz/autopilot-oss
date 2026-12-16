// The storyboard. Each scene opens the real app on its sample data and does what a person
// would: every claim a caption makes is on the screen under it. A scene is one or more clips;
// a new clip is a cut (a short crossfade) in time or place. Between `d.end()` and the next
// `d.clip()` nothing is filmed: that is where the film skips a wait.
//
// Captions: two lines at most. <b> marks the words to stress. What the voice says over each
// scene is in narration.mjs, by the scene's name; a scene stays until its words are said.

const CUT = 0.3; // a jump in time on the same page
const SCENE = 0.45; // from one page to another

import { CREDIT } from "./config.mjs";

export const scenes = [
  {
    name: "hook",
    async run(d) {
      await d.open("/");
      await d.clip("card", { join: 0 });
      await d.wait(200);
      await d.card({ title: "From a <b>Linear ticket</b> to production,<br>without leaving one page." });
      await d.wait(2700);
      await d.caption("One web app for the whole way", "The ticket, the run, the pull request, the deploy");
      await d.cardOff();
      await d.wait(500);
      await d.main({ y: 0, ms: 2600 });
      await d.wait(300);
    },
  },
  {
    // The hero: a ticket that came from Linear, sent to Autopilot.
    name: "send",
    async run(d) {
      await d.open("/");
      await d.main({ y: 56, ms: 0 });
      await d.scroll("text=Backlog", { top: 150, ms: 0 });
      await d.clip("ticket", { join: SCENE });
      await d.caption("Start with a <b>Linear ticket</b>", "Home lists the ones Autopilot can start");
      await d.wait(500);
      await d.ring(["text*=ENG-935", "text=Send to Autopilot@1"], { pad: 14, radius: 12 });
      await d.wait(1700);
      await d.ring(null);
      await d.click("text=Send to Autopilot@1", { after: 500 });
      await d.waitFor("text=Start run");
      await d.caption("<b>Send to Autopilot</b>", "Pick the model, the effort and the skill, or leave it to Autopilot");
      await d.main({ y: 128, ms: 700 });
      await d.wait(900);
      await d.hover("select[aria-label=Model]");
      await d.wait(500);
      await d.pick("select[aria-label=Skill]", "Skill: ap-bug");
      await d.wait(500);
      await d.caption("<b>Send to Autopilot</b>", "The <b>autopilot</b> label in Linear does the same");
      await d.wait(1500);
      await d.click("text=Start run", { after: 500 });
    },
  },
  {
    name: "run",
    async run(d) {
      await d.open("/run/ENG-918");
      await d.main({ y: 128, ms: 0 });
      await d.waitFor("text=Loaded the feature-task skill", 20000);
      await d.clip("steps", { join: SCENE });
      await d.caption("Claude Code works in a <b>container of its own</b>", "Watch every step, live");
      await d.wait(3600);
      await d.end();
      // The question.
      await d.waitFor(".ask-card", 30000);
      await d.scroll(".ask-card", { top: 70, ms: 0 });
      await d.main({ y: 56, ms: 0 });
      await d.clip("question", { join: CUT });
      await d.caption("It asks before it guesses", "Answer in place, and the run carries on");
      await d.wait(500);
      await d.click("text=In the email field's suggestions", { after: 200 });
      await d.scroll("text=Send answer", { top: 520, ms: 800 });
      await d.click("text=Chrome and Edge", { before: 100, after: 100 });
      await d.click("text=Safari", { before: 100, after: 200 });
      await d.click("text=Send answer", { after: 900 });
      await d.end();
      // The plan.
      await d.waitFor(".ask-card[data-kind=plan]", 30000);
      await d.scroll(".ask-card", { top: 66, ms: 0 });
      await d.clip("plan", { join: CUT });
      await d.caption("<b>Codex</b> reviews the plan. <b>You</b> approve it.", "Nothing is written before that");
      await d.wait(1000);
      await d.scroll("text=Approve and start coding", { top: 500, ms: 800 });
      await d.ring("text*=Codex approved this plan", { pad: 14, radius: 12 });
      await d.wait(1200);
      await d.ring(null);
      await d.click("text=Approve and start coding", { after: 700 });
      await d.end();
      // The work, to its pull request.
      await d.waitFor("text=Opened a pull request", 40000);
      await d.wait(600);
      await d.scroll("ol.run-events", { top: 112, ms: 0 });
      await d.evaluate("(() => { const list = stage.find('ol.run-events'); list.scrollTop = list.scrollHeight; })()");
      await d.clip("done", { join: CUT });
      await d.caption("Code, tests, review, <b>pull request</b>", "Claude writes it. Codex reviews it.");
      await d.wait(3400);
    },
  },
  {
    name: "ticket",
    async run(d) {
      await d.open("/features/ENG-911");
      await d.main({ y: 56, ms: 0 });
      await d.clip("page", { join: SCENE });
      await d.caption("One page per ticket", "Each pull request, its checks, and Codex's verdict");
      await d.wait(500);
      await d.ring("table", { pad: 8, radius: 12 });
      await d.wait(2000);
      await d.ring(null);
      await d.caption("The fix, <b>explained in plain words</b>", "What was wrong, what it does now, what to check");
      await d.scroll("text=The fix, explained", { top: 76, ms: 1000 });
      await d.wait(1300);
      await d.scroll("text=Check before merging", { top: 420, ms: 1200 });
      await d.wait(1200);
    },
  },
  {
    name: "merge",
    async run(d) {
      await d.open("/features/ENG-902");
      await d.main({ y: 56, ms: 0 });
      await d.clip("press", { join: SCENE });
      await d.caption("<b>Merge</b> from the same page", "A conflict? Claude fixes it, then it merges.");
      await d.wait(400);
      await d.click("text*=Merge feature", { after: 800 });
      await d.click("text=Fix conflicts and merge", { after: 1900 });
      // The fix, then the checks on it, take a while: the film skips to each.
      await d.end();
      await d.sleep(12500);
      await d.clip("checks", { join: CUT });
      await d.wait(1900);
      await d.end();
      await d.waitFor("text*=Merged backend #31", 40000);
      await d.clip("merged", { join: CUT });
      await d.wait(2500);
    },
  },
  {
    name: "ship",
    async run(d) {
      await d.open("/releases");
      await d.main({ y: 56, ms: 0 });
      await d.clip("releases", { join: SCENE });
      await d.caption("Merging <b>deploys</b>", "Releases shows what shipped, and when");
      await d.wait(800);
      await d.scroll("text=Deploys", { top: 90, ms: 1200 });
      await d.wait(1200);
      await d.end();
      await d.go("/environments");
      await d.wait(700);
      await d.clip("environments", { join: SCENE });
      await d.caption("Ticket to production", "<b>No GitHub tab. No Linear tab.</b>");
      await d.wait(3500);
    },
  },
  {
    // The second way in, shown briefly: start from inside Autopilot.
    name: "task",
    async run(d) {
      await d.open("/new");
      await d.main({ y: 56, ms: 0 });
      await d.clip("write", { join: SCENE });
      await d.caption("No ticket yet? Start <b>inside Autopilot</b>", "Say what you want. Autopilot drafts the ticket.");
      await d.wait(500);
      await d.click("textarea", { before: 120, after: 200 });
      await d.type("Opening a deleted project gives a 500. It should answer 404.", { each: 30 });
      await d.wait(500);
      await d.click("text=Draft the ticket", { after: 1400 });
    },
  },
  {
    name: "cost",
    async run(d) {
      // The people table needs a wider window than the other pages.
      await d.size(1440);
      await d.open("/usage");
      await d.main({ y: 56, ms: 0 });
      await d.clip("card", { join: SCENE });
      await d.card({ title: "What did it <b>cost</b>?", brand: false });
      await d.wait(1100);
      await d.caption("Each plan's <b>weekly limit</b>, and your pace", "Will the week run out? It says so.");
      await d.cardOff();
      await d.wait(300);
      await d.ring("text*=At this pace the week ends", { pad: 8 });
      await d.wait(1700);
      await d.ring(null);
      await d.caption("What each <b>ticket</b> cost", "By repository, by model, by step");
      await d.scroll("text*=Tickets that used most", { top: 76, ms: 1200 });
      await d.wait(1700);
      await d.end();
      // The same page for the whole team, or any one person.
      await d.scroll(null, { by: -9000, ms: 0 });
      await d.click(".view-pick__trigger", { after: 500 });
      await d.clip("team", { join: CUT });
      await d.caption("Every <b>person's</b> plan and cost", "The whole team, then one person's own page");
      await d.wait(600);
      await d.click("[role=option] >> text=Everyone", { after: 150 });
      // The page reads the team's numbers: the film skips that.
      await d.end();
      await d.waitFor("text=Each person");
      await d.scroll("text=Each person", { top: 80, ms: 0 });
      await d.wait(400);
      await d.clip("people", { join: CUT });
      await d.wait(1700);
      await d.click("table a >> text=Sample Dev", { after: 150 });
      await d.end();
      await d.waitFor("text=sample-dev's runs");
      await d.scroll("text=sample-dev's runs", { top: 80, ms: 0 });
      await d.wait(400);
      await d.clip("person", { join: CUT });
      await d.wait(1900);
    },
  },
  {
    name: "insights",
    async run(d) {
      await d.open("/insights?view=everyone");
      await d.main({ y: 128, ms: 0 });
      await d.clip("ball", { join: SCENE });
      await d.caption("Who had the ball?", "Claude, Codex, the checks, or a person");
      await d.wait(2300);
      await d.caption("<b>Send to merged</b>, measured", "And how much shipped with nobody touching it");
      await d.main({ y: 56, ms: 900 });
      await d.ring(["text=Send to merged", "text*=12 of 19"], { pad: 14, radius: 12 });
      await d.wait(2200);
      await d.ring(null);
    },
  },
  {
    name: "security",
    async run(d) {
      await d.open("/security");
      await d.main({ y: 56, ms: 0 });
      await d.clip("card", { join: SCENE });
      await d.card({ title: "Security that <b>fixes</b> what it finds", brand: false });
      await d.wait(1150);
      await d.caption("Four scanners run in the worker", "<b>Gitleaks · Trivy · Opengrep · zizmor</b>");
      await d.cardOff();
      await d.wait(1700);
      await d.caption("Every finding carries its <b>real CVE</b>", "Matched with OSV, NVD, CISA's exploited list and EPSS");
      await d.scroll("table", { top: 70, ms: 1100 });
      await d.wait(700);
      await d.ring("tbody tr", { pad: 2, radius: 8 });
      await d.wait(750);
      await d.ring("tbody tr@1", { pad: 2, radius: 8 });
      await d.wait(750);
      await d.ring(null);
      await d.click("text=CVE-2020-14343", { after: 900 });
      // The finding's own page.
      await d.caption("One press makes the ticket", "<b>Autopilot fixes it</b>, and opens the pull request");
      await d.wait(1000);
      await d.click("text=Create and start", { after: 2500 });
      await d.end();
      // A finding further along.
      await d.go("/security/findings/f1a0c94e2b71");
      await d.wait(900);
      await d.clip("fixed", { join: CUT });
      await d.caption("It reads <b>Fixed</b> when a later scan no longer sees it", "Found, ticket, pull request, verified");
      await d.wait(600);
      await d.ring("text=Fixed and verified", { pad: 12, radius: 12 });
      await d.wait(2500);
      await d.ring(null);
    },
  },
  {
    name: "close",
    async run(d, { address }) {
      await d.open("/");
      await d.clip("card", { join: SCENE });
      await d.card({
        title: "Open source. <b>MIT.</b>",
        line: "docker compose up · helm install",
        address,
        credit: `${CREDIT.by} · ${new URL(CREDIT.homepage).host}`,
      });
      await d.wait(5200);
    },
  },
];

/** The thumbnail: the headline over the app's Home. */
export async function poster(d) {
  await d.open("/");
  await d.evaluate("document.body.classList.add('poster')");
  await d.caption("From ticket to <b>production</b>", "One page. No GitHub tab. No Linear tab.");
  await d.wait(1400);
}
