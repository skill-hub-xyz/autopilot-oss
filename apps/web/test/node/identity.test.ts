/**
 * Autopilot is open source and developed by SkillHub. Its mark is SkillHub's, the credit
 * ("Developed by SkillHub") links to SkillHub's homepage, and the docs send people to the public
 * repository in SkillHub's GitHub organization. Nothing else about the install it was first
 * built for may be in the repository: not its addresses, not SkillHub's other repositories,
 * not an AWS account. Every file git tracks is read, pictures too.
 *
 * The names below are put together from parts, so that this file does not name them itself.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  .split("\0")
  .filter((file) => file !== "" && existsSync(path.join(root, file)))
  .map((file) => ({ file, text: readFileSync(path.join(root, file), "latin1") }));

/** Every match of `pattern`, as "file: match", except those `allowed` lets through. */
function found(pattern: RegExp, allowed: (match: string) => boolean = () => false): string[] {
  return tracked.flatMap(({ file, text }) =>
    [...text.matchAll(pattern)].filter((match) => !allowed(match[0])).map((match) => `${file}: ${match[0]}`),
  );
}

const DOMAIN = ["skill-hub", "xyz"].join(".");
const escaped = DOMAIN.replaceAll(".", "\\.");
/** SkillHub's GitHub organization, and the public repository Autopilot is published in. */
const ORG = ["skill", "hub", "xyz"].join("-");
const PUBLIC = `https://github.com/${ORG}/autopilot-oss`;

describe("what the repository names", () => {
  it("reads every file git tracks", () => {
    expect(tracked.length).toBeGreaterThan(500);
    expect(tracked.some(({ file }) => file === "README.md")).toBe(true);
  });

  it("names SkillHub's site only as its homepage, plain or with tags that say where a visit came from", () => {
    // Any mention of the domain, with what is joined to it on either side: a subdomain before
    // it, a path or a query after it.
    const mention = new RegExp(`[\\w.:/-]*${escaped}[\\w./?#=&;%-]*`, "gi");
    const homepage = new RegExp(
      `^https://${escaped}(?:/(?:\\?utm_source=[a-z]+&(?:amp;)?utm_medium=[a-z]+)?)?$`,
    );
    expect(found(mention, (match) => homepage.test(match))).toEqual([]);
  });

  it("links to the homepage from the app's credit and from the README, with their own tags", () => {
    const credit = readFileSync(path.join(root, "apps/web/src/components/Credit.tsx"), "utf8");
    expect(credit).toContain(`"https://${DOMAIN}/?utm_source=autopilot&utm_medium=app"`);
    const readme = readFileSync(path.join(root, "README.md"), "utf8");
    expect(readme).toContain(`[SkillHub](https://${DOMAIN}/?utm_source=github&utm_medium=readme)`);
  });

  it("names no subdomain of SkillHub's site", () => {
    // An install's own address is a subdomain, so none is allowed, whatever it is called.
    expect(found(new RegExp(`[\\w-]+\\.${escaped}`, "gi"))).toEqual([]);
  });

  it("names SkillHub's GitHub organization only in the public repository's address", () => {
    // Its other repositories, the private one this is published from among them, stay out.
    const mention = new RegExp(`${ORG}[\\w./-]*`, "gi");
    const publicRepo = new RegExp(`^${ORG}/autopilot-oss(?![\\w-])`, "i");
    // And what a release publishes from the public repository (release.yml): the images Docker
    // Compose and the chart run, and the chart.
    const image = new RegExp(`^${ORG}/autopilot-(?:web|api|worker)$`, "i");
    const chart = new RegExp(`^${ORG}/charts/autopilot$`, "i");
    expect(found(mention, (match) => publicRepo.test(match) || image.test(match) || chart.test(match))).toEqual([]);
  });

  it("sends people to the public repository to clone it, open an issue or report a vulnerability", () => {
    const read = (file: string) => readFileSync(path.join(root, file), "utf8");
    const clone = `git clone ${PUBLIC}.git autopilot`;
    // Once in the README, for installing with a coding agent: Run it fetches the compose file alone.
    expect(read("README.md").split(clone)).toHaveLength(2);
    expect(read("docs/install.md")).toContain(clone);
    expect(read("README.md")).toContain(`(${PUBLIC}/issues)`);
    expect(read("CONTRIBUTING.md")).toContain(`(${PUBLIC}/issues)`);
    expect(read("SECURITY.md")).toContain(`(${PUBLIC}/security/advisories/new)`);
    expect(read(".github/ISSUE_TEMPLATE/config.yml")).toContain(`url: ${PUBLIC}/security/advisories/new`);
  });

  it("calls the product Autopilot, never with SkillHub's name before it", () => {
    expect(found(new RegExp(["skill[\\s-]*hub", "autopilot"].join("\\s+"), "gi"))).toEqual([]);
  });

  it("names no AWS account but the made-up ones", () => {
    // In an ARN or a container registry's address. AWS's own examples, or one digit twelve times.
    const account = /arn:aws[a-z-]*:[a-z0-9-]+:[a-z0-9-]*:(\d{12})|(\d{12})\.dkr\.ecr/g;
    const madeUp = (match: string) => {
      const id = /\d{12}/.exec(match)?.[0] ?? "";
      return id === "123456789012" || id === "111122223333" || /^(\d)\1{11}$/.test(id);
    };
    expect(found(account, madeUp)).toEqual([]);
  });
});
