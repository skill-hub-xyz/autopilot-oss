import { describe, expect, it, vi } from "vitest";
import {
  bindingsRefusal,
  defaultRepoSkillSettings,
  signSession,
  type RepoSkillSettings,
  type SessionClaims,
} from "@autopilot/core";
import { ISSUE, NOW, RUN_KEY, checkedKey, http, httpEvent, setup, type World } from "./world";

/**
 * Send's check: the ticket's pick of model is its author, and the judge is never the author.
 * Settings cannot keep a reviewer that would refuse today's authors (Claude cannot review yet),
 * so the repository's settings are stood in for here: the check is what is tried.
 */

const state = vi.hoisted(() => ({ settings: null as RepoSkillSettings | null, asked: [] as string[] }));

vi.mock("../src/skill-settings", async (original) => {
  const real = await original<typeof import("../src/skill-settings")>();
  return {
    ...real,
    skillsFor: async (deps: never, repo: string) => {
      state.asked.push(repo);
      return state.settings ?? (await real.skillsFor(deps, repo));
    },
  };
});

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const sessionFor = (change: Partial<SessionClaims> = {}) => signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600, ...change }, RUN_KEY);
const send = (body: unknown) =>
  httpEvent("POST", "/api/send", JSON.stringify(body), {
    origin: ORIGIN,
    authorization: `Bearer ${sessionFor()}`,
    "content-type": "application/json",
  });
const unlabelled = (title = ISSUE.title) => ({ ...structuredClone(ISSUE), title, labels: [{ id: "label-bug", name: "Bug" }], stateType: "backlog" });

/** The world, with a bucket to keep the ticket's pick in. */
const sendable = (change: Parameters<typeof setup>[0]) => {
  const world = setup(change);
  const kept = new Map<string, unknown>();
  world.deps.ui.objects = {
    getJson: async (key) => structuredClone(kept.get(checkedKey(key)) ?? null),
    putJson: async (key, value) => void kept.set(checkedKey(key), structuredClone(value)),
    uploadUrl: async () => "https://example.com/put",
    downloadUrl: async () => "https://example.com/get",
  };
  return world;
};

/** A repository whose code reviewer is Sonnet: Claude, like every author. */
const claudeReviews = (): RepoSkillSettings => {
  const settings = defaultRepoSkillSettings();
  return { ...settings, bindings: { ...settings.bindings, codeReviewer: { model: "claude-sonnet-5-5", effort: "high" } } };
};

describe("Send, against the repository's reviewers", () => {
  it("sends with the defaults, asking only the repository the title pins", async () => {
    state.settings = null;
    state.asked = [];
    const { deps, labelled } = sendable({ web: WEB_ON, person: ADMIN, issue: unlabelled() });
    const response = await http(send({ ticket: "ENG-42", model: "claude-sonnet-5-5", effort: "high" }), deps);
    expect(response.statusCode).toBe(200);
    expect(labelled).toEqual(["issue-uuid-1"]);
    expect(state.asked).toEqual(["acme/site"]);
  });

  it("asks each repository when no title pins one", async () => {
    state.settings = null;
    state.asked = [];
    const { deps } = sendable({ web: WEB_ON, person: ADMIN, issue: unlabelled("Replace manifest placeholders") });
    expect((await http(send({ ticket: "ENG-42" }), deps)).statusCode).toBe(200);
    expect(state.asked).toHaveLength(3);
  });

  it("refuses a pick that makes the judge the author's kind, with the rule's sentence, and puts no label on", async () => {
    state.settings = claudeReviews();
    const { deps, labelled } = sendable({ web: WEB_ON, person: ADMIN, issue: unlabelled() });
    const response = await http(send({ ticket: "ENG-42", model: "claude-opus-5-5", effort: "max" }), deps);
    expect(response.statusCode).toBe(400);
    const sentence = bindingsRefusal({ ...claudeReviews().bindings, author: { model: "claude-opus-5-5", effort: "max" } }, false);
    expect(sentence).toBe(
      "The code reviewer is a Claude model, like the author. A reviewer must be a different kind of model, unless this repository allows the same kind.",
    );
    expect(JSON.parse(response.body)).toEqual({ error: sentence });
    expect(labelled).toEqual([]);

    // Allowed the same kind, the pick that is the reviewer's own model is still refused.
    state.settings = { ...claudeReviews(), sameKindAllowed: true };
    const own = await http(send({ ticket: "ENG-42", model: "claude-sonnet-5-5", effort: "high" }), deps);
    expect(JSON.parse(own.body)).toEqual({
      error: "The code reviewer is the same model as the author. A reviewer must never judge its own work: pick another model.",
    });
    state.settings = null;
  });
});
