import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { INSTALL_STOP_CODE } from "@autopilot/connectors/docker";

/**
 * A release (.github/workflows/release.yml, with .github/actions/release-images): what it
 * publishes, and that what the README, the install guide, docker-compose.yml and the chart tell
 * people to run is exactly that. Read as files; nothing is built or published here.
 */

const ROOT = path.resolve(__dirname, "../../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

type Step = { name?: string; uses?: string; run?: string; with?: Record<string, string>; env?: Record<string, string> };
type Job = { "runs-on": string; needs?: string | string[]; permissions?: Record<string, string>; steps?: Step[]; if?: string };
interface Workflow {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
}

const workflow = parse(read(".github/workflows/release.yml")) as Workflow;
const action = parse(read(".github/actions/release-images/action.yml")) as { runs: { using: string; steps: Step[] } };
const jobs = Object.entries(workflow.jobs);
const steps: Step[] = [...jobs.flatMap(([, job]) => job.steps ?? []), ...action.runs.steps];
const scripts = steps.map((step) => step.run ?? "").join("\n");

/** What a release publishes, for this repository's owner. */
const IMAGES = ["web", "api", "worker"].map((name) => `autopilot-${name}`);
const CHART = "charts/autopilot";

const chartYaml = parse(read("deploy/helm/autopilot/Chart.yaml")) as { name: string; version: string; appVersion: string };
const values = parse(read("deploy/helm/autopilot/values.yaml")) as Record<string, { image?: { repository: string } }>;
const compose = parse(read("docker-compose.yml")) as { services: Record<string, Record<string, any>> };

describe("the release workflow", () => {
  it("parses, and runs on a pushed v tag or by hand with a version, never on a pull request", () => {
    expect(Object.keys(workflow.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(workflow.on.push).toEqual({ tags: ["v*"] });
    expect(workflow.on.workflow_dispatch).toMatchObject({ inputs: { version: { required: true, type: "string" } } });
    expect(read(".github/workflows/release.yml")).not.toMatch(/pull_request/);
  });

  it("asks for nothing by default, and each job for only what it needs", () => {
    expect(workflow.permissions).toEqual({});
    const allowed: Record<string, string[]> = { contents: ["read", "write"], packages: ["write"] };
    for (const [name, job] of jobs) {
      for (const [scope, access] of Object.entries(job.permissions ?? {})) {
        expect(allowed[scope], `${name} asks for ${scope}`).toContain(access);
      }
      // Writing the repository is the GitHub release's alone.
      if (job.permissions?.contents === "write") expect(name).toBe("release");
    }
  });

  it("pins every action by its full commit, or uses one of this repository's own", () => {
    const uses = steps.map((step) => step.uses).filter((one): one is string => one !== undefined);
    expect(uses.length).toBeGreaterThan(0);
    for (const one of uses) expect(one).toMatch(/^(?:\.\/\.github\/actions\/[\w-]+|[\w.-]+\/[\w.-]+@[0-9a-f]{40})$/);
  });

  it("builds each platform on a runner of its own, amd64 and arm64, with nothing emulated", () => {
    const platforms = jobs.flatMap(([, job]) => (job.steps ?? []).map((step) => step.with?.platform)).filter(Boolean);
    expect(platforms.sort()).toEqual(["linux/amd64", "linux/arm64"]);
    expect(workflow.jobs["images-amd64"]!["runs-on"]).toBe("ubuntu-24.04");
    expect(workflow.jobs["images-arm64"]!["runs-on"]).toBe("ubuntu-24.04-arm");
    expect(scripts).not.toMatch(/qemu|binfmt/i);
  });

  it("publishes to GitHub's container registry and nowhere else, with the repository as each image's source", () => {
    const registries = new Set([...scripts.matchAll(/\b(?:docker|helm registry) login (\S+)/g)].map((match) => match[1]));
    expect([...registries]).toEqual(["ghcr.io"]);
    expect(scripts).not.toMatch(/docker\.io|hub\.docker|registry-1\./);
    expect(scripts).toContain("name=ghcr.io/$OWNER/autopilot-$name,push-by-digest=true");
    expect(scripts).toContain('--label "org.opencontainers.image.source=$SOURCE"');
    expect(scripts).toContain('image="ghcr.io/$OWNER/autopilot-$name"');
    expect(scripts).toContain('helm push "$RUNNER_TEMP/autopilot-$VERSION.tgz" "oci://ghcr.io/$OWNER/charts"');
    // The three images, each built from its own Dockerfile.
    expect(scripts).toContain("for name in web api worker; do");
    for (const image of IMAGES) expect(read(`apps/${image.replace("autopilot-", "")}/Dockerfile`)).toMatch(/^FROM /m);
  });

  it("checks, signed out, that anyone can pull each image and the chart before it makes the GitHub release", () => {
    // GitHub makes a new package private even when its repository is public: a release whose
    // packages nobody can pull stops before it announces install commands.
    const check = workflow.jobs.pullable!;
    expect(check.needs).toEqual(expect.arrayContaining(["version", "images", "chart"]));
    expect(workflow.jobs.release!.needs).toContain("pullable");
    // No token that could read a package, and no credentials: what it pulls, anyone can.
    expect(check.permissions).toEqual({});
    const script = (check.steps ?? []).map((step) => step.run ?? "").join("\n");
    expect(script).not.toMatch(/\blogin\b|TOKEN/);
    expect(script).toMatch(/export DOCKER_CONFIG=\S+ HELM_REGISTRY_CONFIG=\S+/);
    expect(script).toContain("echo '{}' > \"$DOCKER_CONFIG/config.json\"");
    expect(script).toContain("echo '{}' > \"$HELM_REGISTRY_CONFIG\"");
    // Each versioned image, and the chart at the version.
    expect(script).toContain("for name in web api worker; do");
    expect(script).toContain('docker buildx imagetools inspect "ghcr.io/$OWNER/autopilot-$name:$VERSION"');
    expect(script).toContain('helm show chart "oci://ghcr.io/$OWNER/charts/autopilot" --version "$VERSION"');
    // It fails naming the one-time step, which the maintainers' notes give in full.
    expect(script).toMatch(/::error::.*Package settings, Danger Zone, Change visibility, Public/);
    const releasing = (read("CONTRIBUTING.md").split("## Releasing")[1] ?? "").replace(/\*\*/g, "").replace(/\s+/g, " ");
    expect(releasing).toContain("private");
    expect(releasing).toContain("Package settings, Danger Zone, Change visibility, Public");
    for (const name of [...IMAGES, CHART]) expect(releasing).toContain(`\`${name}\``);
  });

  it("refuses a version the chart and docker-compose.yml do not already name", () => {
    const check = workflow.jobs.version!.steps!.find((step) => step.name === "Check the version")!.run!;
    expect(check).toContain("deploy/helm/autopilot/Chart.yaml");
    expect(check).toContain("docker-compose.yml");
    expect(check).toMatch(/Chart\.yaml's version.*Chart\.yaml's appVersion.*docker-compose\.yml's default tag/);
  });
});

describe("what people are told to run is what a release publishes", () => {
  // The public repository's owner, put together from parts as identity.test.ts asks.
  const OWNER = ["skill", "hub", "xyz"].join("-");
  const named = (text: string) => ({
    images: [...text.matchAll(/ghcr\.io\/([\w-]+)\/(autopilot-[\w-]+)/g)].map((match) => [match[1], match[2]] as const),
    charts: [...text.matchAll(/oci:\/\/ghcr\.io\/([\w-]+)\/(charts\/[\w-]+)/g)].map((match) => [match[1], match[2]] as const),
  });

  it.each(["README.md", "docs/install.md", "docker-compose.yml", "deploy/helm/autopilot/values.yaml", "deploy/helm/autopilot/templates/NOTES.txt", "AGENTS.md"])(
    "%s names only images and a chart the release publishes",
    (file) => {
      const { images, charts } = named(read(file));
      for (const [owner, image] of images) {
        expect(owner).toBe(OWNER);
        expect(IMAGES).toContain(image);
      }
      for (const [owner, chart] of charts) {
        expect(owner).toBe(OWNER);
        expect(chart).toBe(CHART);
      }
    },
  );

  it("the README and the install guide run the published chart and compose file", () => {
    for (const file of ["README.md", "docs/install.md"]) {
      const text = read(file);
      expect(text).toContain(`helm install autopilot oci://ghcr.io/${OWNER}/${CHART}`);
      expect(text).toContain(`https://raw.githubusercontent.com/${OWNER}/autopilot-oss/main/docker-compose.yml`);
      expect(text).toContain("docker compose up -d");
      expect(text).not.toMatch(/terraform/i);
    }
    expect(chartYaml.name).toBe("autopilot");
  });

  it("docker-compose.yml and the chart run the same version by default, the chart's appVersion", () => {
    const tags = new Set<string>();
    for (const [name, service] of Object.entries(compose.services)) {
      const [repository, tag] = String(service.image).split(":${AUTOPILOT_VERSION:-");
      expect(repository, name).toBe(`ghcr.io/${OWNER}/autopilot-${name}`);
      tags.add(tag!.replace(/}$/, ""));
    }
    expect([...tags]).toEqual([chartYaml.appVersion]);
    expect(chartYaml.version).toBe(chartYaml.appVersion);
    expect(compose.services.api!.environment.AUTOPILOT_WORKER_IMAGE).toBe(`ghcr.io/${OWNER}/autopilot-worker:\${AUTOPILOT_VERSION:-${chartYaml.appVersion}}`);
    for (const name of ["api", "web", "worker"]) {
      expect(values[name]!.image!.repository).toBe(`ghcr.io/${OWNER}/autopilot-${name}`);
    }
  });

  it("docker-compose.yml runs on either platform, and stops the runs still going before the API stops", () => {
    for (const [name, service] of Object.entries(compose.services)) expect(service.platform, name).toBeUndefined();
    // As the install's stop, by an API that has it: the check looks for its stop code in the API's code.
    expect(compose.services.api!.pre_stop).toEqual([
      { command: ["sh", "-c", `grep -qs ${INSTALL_STOP_CODE} /app/server.js || exit 0; exec node /app/server.js stop-workers`] },
    ]);
  });
});

describe("the published docs carry no internal history", () => {
  const docs = (dir: string): string[] =>
    readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? docs(`${dir}/${entry.name}`) : entry.name.endsWith(".md") ? [`${dir}/${entry.name}`] : [],
    );
  const files = [...docs("docs"), "README.md", "CONTRIBUTING.md", "AGENTS.md"];

  // A rule is said in the document's own voice, never as a dated remark of whoever asked for it.
  // "The owner" stays where it is the person installing Autopilot.
  it.each(files)("%s quotes no dated remark of the owner", (file) => {
    const text = read(file);
    expect(text).not.toMatch(/owner,\s*["“]?[^"”\n]{0,20}["”]?,?\s*20\d\d-\d\d-\d\d/i);
    expect(text).not.toMatch(/owner,\s*20\d\d-\d\d-\d\d[,:]?\s*["“]/i);
    expect(text).not.toMatch(/owner\s+(asked|said|wrote)\s+on\s+20\d\d-\d\d-\d\d/i);
  });

  // This repository's own deploy and production check stay here and out of an exported copy,
  // where neither they nor .gitattributes exist, and nothing published needs them.
  it("a copy made with git archive leaves out the deploy and the production check", () => {
    if (!existsSync(path.join(ROOT, ".github/workflows/deploy.yml"))) return;
    const rules = read(".gitattributes").split("\n").map((line) => line.trim().split(/\s+/));
    for (const file of [".github/workflows/deploy.yml", ".github/workflows/check.yml", ".gitattributes"]) {
      expect(rules.some(([name, ...attributes]) => name === file && attributes.includes("export-ignore")), file).toBe(true);
    }
    for (const file of files) expect(read(file), file).not.toMatch(/workflows\/(deploy|check)\.yml/);
  });

  // How an early build was split (workstreams W0 to W5, their lead) is not the product's story.
  // A workstream label is a capital W and one digit standing alone, as in "W1" or "W2a".
  it.each(files)("%s names no workstream of that build", (file) => {
    expect(read(file)).not.toMatch(/(?<![\w-])W[0-5][ab]?(?![\w-])|\bworkstreams?\b/);
  });

  it("the internal build plan is not published", () => {
    expect(existsSync(path.join(ROOT, "docs/design/build-plan.md"))).toBe(false);
    for (const file of files) expect(read(file), file).not.toContain("build-plan.md");
  });
});
