import { mapTitleToRepo, type RepoTarget, titleFor } from "@autopilot/core";
import {
  KEPT_LIMITS,
  cleanLine,
  cleanText,
  sourceShown,
  standardFix,
  upgradeStep,
  type KeptBase,
  type KeptFinding,
} from "@autopilot/core/security";

/**
 * What a ticket made from findings says: its title, and a description that a person and Claude
 * Code can both act on.
 *
 * The description says what the problem is, where it is, why it matters here, how to fix it and
 * how the fix is proven, and ends with acceptance criteria, so the backlog's rules judge it
 * ready. One ticket covers every finding one change fixes: the findings are listed together.
 *
 * A CVE in a base image has a text of its own (imageTicket): one ticket for the base, listing
 * every CVE of it, and the exact change of its FROM lines when a newer build of the tag fixes
 * them; when none does, what is known and the ask to find a newer line of the same base.
 *
 * What it never holds: a secret's value, the line it is on, or its hash, and no line of any file.
 * A place is its path and line number, and the note a scan wrote of it (never for a secret).
 */

/** The places a description lists, and the findings. More are counted. */
const PLACES = 5;
const FINDINGS = 6;
/** Linear's title is cut here. */
const TITLE_CHARS = 200;
/** The backlog's rules call a longer description too long for one run. */
const DESCRIPTION_CHARS = 5_500;

export interface TicketText {
  title: string;
  description: string;
}

/** The names a vulnerability goes by, its CVE first. */
function namesOf(finding: KeptFinding): string[] {
  const found = finding.vulnerability;
  if (!found) return finding.rule ? [finding.rule.id] : [];
  return [found.id, ...found.aliases.filter((alias) => alias !== found.id)].slice(0, 4);
}

/** The finding's one line of names: "CVE-2021-23337 (GHSA-35jh-r3h4-6jhm)". */
function nameLine(finding: KeptFinding): string {
  const [first, ...rest] = namesOf(finding);
  if (!first) return cleanLine(finding.title, KEPT_LIMITS.title);
  return rest.length > 0 ? `${first} (${rest.join(", ")})` : first;
}

const code = (text: string) => `\`${text.replace(/`/g, "'")}\``;

/** Most severe first, so the ticket's title speaks of what matters most. */
const RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4 } as const;
export const bySeverity = (findings: readonly KeptFinding[]): KeptFinding[] =>
  [...findings].sort(
    (a, b) =>
      RANK[a.severity] - RANK[b.severity] ||
      (a.vulnerability?.id ?? a.title).localeCompare(b.vulnerability?.id ?? b.title) ||
      a.id.localeCompare(b.id),
  );

/**
 * The ticket's title. A repository Autopilot works on gets its prefix, which pins the ticket's
 * run to that repository. A secret's title says "credential": the backlog's rules take a title
 * that names secrets for infrastructure work.
 */
function titleOf(findings: readonly KeptFinding[], target: RepoTarget | undefined): string {
  return titled(headlineOf(findings), target);
}

/** What a ticket for findings one change fixes is about, in a line, without the repository's prefix. */
function headlineOf(findings: readonly KeptFinding[]): string {
  const first = findings[0]!;
  const found = first.vulnerability;
  if (found) {
    const fixes = new Set(findings.map((finding) => finding.vulnerability?.fixedIn ?? null));
    const fixedIn = fixes.size === 1 ? found.fixedIn : null;
    const where = first.image ?? first.places[0]?.path ?? first.repo;
    const ids = findings.map((finding) => finding.vulnerability!.id);
    const named = ids.length > 2 ? `${ids.slice(0, 2).join(", ")} and ${ids.length - 2} more` : ids.join(", ");
    return fixedIn
      ? `Upgrade ${found.package.name} to ${fixedIn} in ${where} (${named})`
      : fixes.size > 1
        ? `Upgrade ${found.package.name} to a fixed version in ${where} (${named})`
        : `Remove or replace ${found.package.name} in ${where} (${named})`;
  }
  if (first.kind === "secret") return `Rotate and remove a leaked credential in ${first.places[0]?.path ?? first.repo}`;
  return `Fix: ${first.title}`;
}

/** A headline with the repository's prefix when Autopilot works on it, cut to Linear's length. */
function titled(headline: string, target: RepoTarget | undefined): string {
  const title = target ? titleFor(target, headline) : headline;
  // A title that happens to begin like another repository's prefix would pin the wrong one.
  const pinned = mapTitleToRepo(title);
  const safe = target === undefined && pinned !== null ? `Security: ${headline}` : title;
  return cleanLine(safe, TITLE_CHARS);
}

/** Where one finding is: never a line of the file, and nothing of a secret but its place. */
function placesOf(finding: KeptFinding): string[] {
  const lines = finding.places.slice(0, PLACES).map((place) => {
    const at = place.line !== null ? `${code(place.path)}, line ${place.line}` : code(place.path);
    const commit = place.commit ? `, brought in by commit ${place.commit.slice(0, 7)}` : "";
    const note = finding.kind !== "secret" && place.note ? `: ${cleanLine(place.note, 300)}` : "";
    return `- ${at}${commit}${note}`;
  });
  const more = finding.places.length - Math.min(PLACES, finding.places.length) + finding.morePlaces;
  if (more > 0) lines.push(`- and ${more} more ${more === 1 ? "place" : "places"}`);
  if (finding.image) lines.unshift(`- In the image ${code(finding.image)}`);
  return lines;
}

/** What one finding is, in a few lines. */
function whatOf(finding: KeptFinding, detailChars: number): string[] {
  const found = finding.vulnerability;
  const facts: string[] = [`${finding.severity[0]!.toUpperCase()}${finding.severity.slice(1)}`];
  if (found?.cvss) facts.push(`CVSS ${found.cvss.score.toFixed(1)}`);
  if (found?.exploited) facts.push("on CISA's list of vulnerabilities known to be exploited");
  if (found?.epss) facts.push(`EPSS ${(found.epss.score * 100).toFixed(1)}% in the next 30 days`);
  const lines = [`**${nameLine(finding)}**: ${cleanLine(finding.title, KEPT_LIMITS.title)}`, facts.join(" · ")];
  if (found) {
    // Every name and version in a code span: they come from a lockfile or an image, not from us.
    const versions = found.versions.length > 0 ? found.versions.map(code).join(", ") : "a version in the affected range";
    lines.push(
      `${code(found.package.ecosystem)} package ${code(found.package.name)}: ${versions} found; ` +
        (found.fixedIn ? `fixed in ${code(found.fixedIn)}.` : "no fixed version is published yet."),
    );
  } else if (finding.rule) {
    lines.push(`Rule: ${cleanLine(finding.rule.name, 200)} (${code(finding.rule.id)}).`);
  }
  // A secret's detail is its rule's words, never its value; it is left out all the same.
  const detail = finding.kind === "secret" ? "" : cleanText(finding.detail, detailChars);
  if (detail) lines.push(detail);
  return lines;
}

/** Why it matters here. Claude's words when it has looked; a plain word otherwise. */
function whyOf(findings: readonly KeptFinding[]): string {
  const said = findings.map((finding) => (finding.kind === "secret" ? null : finding.why)).find((why) => why);
  if (said) return cleanText(said, 1_200);
  const first = findings[0]!;
  if (first.kind === "secret") {
    return "A credential in the code works for anyone who can read the repository or its history, until it is rotated.";
  }
  if (first.vulnerability) {
    return `Nobody has looked yet at how this repository uses ${code(first.vulnerability.package.name)}. Check where the code reaches the affected functions before changing it, and say so in the pull request.`;
  }
  return "Nobody has looked yet at how this reaches the running code. Read the place above first, and say in the pull request what could have followed.";
}

/** How to fix it: the source's steps, or the standard ones. */
function fixOf(findings: readonly KeptFinding[]): string[] {
  const first = findings[0]!;
  const fix = first.fix ?? standardFix(first);
  const steps = (fix?.steps ?? []).slice(0, 6).map((step, at) => {
    const text = cleanLine(step.text, 500);
    return step.command ? `${at + 1}. ${text} ${code(cleanLine(step.command, 300))}` : `${at + 1}. ${text}`;
  });
  if (steps.length === 0) steps.push("1. Change the code at the place above so the rule no longer applies, without changing what the code does.");
  if (findings.length > 1) steps.push(`${steps.length + 1}. The one change fixes all ${findings.length} findings listed above.`);
  return steps;
}

/** What says the work is done. */
function criteriaOf(findings: readonly KeptFinding[]): string[] {
  const first = findings[0]!;
  const found = first.vulnerability;
  const criteria: string[] = [];
  if (found) {
    criteria.push(
      found.fixedIn
        ? `- [ ] ${code(found.package.name)} is at ${code(found.fixedIn)} or later wherever the places above name it`
        : `- [ ] ${code(found.package.name)} is removed or replaced wherever the places above name it`,
    );
  } else if (first.kind === "secret") {
    criteria.push("- [ ] The credential is rotated where it was issued, and the old value no longer works");
    criteria.push("- [ ] The credential is no longer in the code; it is read from the environment or a secret store");
  } else {
    criteria.push("- [ ] The code at the places above no longer does what the rule describes");
  }
  criteria.push("- [ ] The repository's tests pass");
  criteria.push(`- [ ] A scan after the merge no longer sees ${findings.length === 1 ? "the finding" : `any of the ${findings.length} findings`}`);
  return criteria;
}

/**
 * The ticket for findings one change fixes, in one repository. `findings` are of one fixKey,
 * the most severe first. `target` is the repository when Autopilot works on it. `origin` is the
 * web app's address, for the link to each finding's page.
 */
export function ticketText(
  findings: readonly KeptFinding[],
  options: { target: RepoTarget | undefined; origin: string | null; byRule: boolean },
): TicketText {
  const sorted = bySeverity(findings);
  const first = sorted[0]!;
  if (first.kind === "image" && first.vulnerability && first.base) return imageTicket(sorted, first.base, options);
  const shown = sorted.slice(0, FINDINGS);
  const sections: string[] = [];
  sections.push(
    `Autopilot's Security scan found ${sorted.length === 1 ? "this" : `these ${sorted.length} findings, which one change fixes,`} in ${code(first.repo)}.` +
      (options.byRule ? " This ticket was made by the rule in Settings that makes one for each new critical or high finding." : ""),
  );
  sections.push(["## What it is", ...shown.flatMap((finding) => ["", ...whatOf(finding, shown.length > 1 ? 300 : 800)])].join("\n"));
  sections.push(["## Where", "", ...shown.flatMap(placesOf)].join("\n"));
  if (sorted.length > shown.length) sections.push(`And ${sorted.length - shown.length} more findings of the same change.`);
  sections.push(["## Why it matters here", "", whyOf(sorted)].join("\n"));
  sections.push(["## How to fix it", "", ...fixOf(sorted)].join("\n"));
  sections.push(
    [
      "## How the fix is proven",
      "",
      `Once the pull request is merged, Autopilot scans ${code(first.repo)} again. A finding reads Fixed only when that scan no longer sees it: a merge alone does not fix it.`,
    ].join("\n"),
  );
  sections.push(["## Acceptance criteria", "", ...criteriaOf(sorted)].join("\n"));
  const sources = [...new Set(sorted.flatMap((finding) => finding.sources.map((source) => sourceShown(source.key).name)))];
  const footer = [`Reported by ${sources.join(", ") || "Autopilot"}.`];
  if (options.origin) {
    for (const finding of shown) footer.push(`${options.origin}/security/findings/${finding.id}`);
  }
  sections.push(footer.join("\n"));
  let description = sections.join("\n\n");
  if (description.length > DESCRIPTION_CHARS) description = `${description.slice(0, DESCRIPTION_CHARS - 1)}…`;
  return { title: titleOf(sorted, options.target), description };
}

/**
 * The CVEs a base image's ticket lists, one line each, and those it says the move leaves. More
 * are counted: the description stays within the backlog's length with its criteria whole.
 */
const IMAGE_CVES = 25;
const IMAGE_CVES_LEFT = 8;

/** One CVE of a base image, in a line: its id, severity, package, the version found and the fix. */
function cveLine(finding: KeptFinding): string {
  const found = finding.vulnerability!;
  // The package's name, versions and distribution are the image's words: in code spans, as read (safeImageVulnerability).
  const versions = found.versions.length > 0 ? found.versions.map(code).join(", ") : "an affected version";
  const fixed = found.fixedIn ? `, fixed in ${code(found.fixedIn)}` : "";
  return `- ${found.id} (${finding.severity}): ${code(found.package.ecosystem)} package ${code(found.package.name)} ${versions} found${fixed}`;
}

function cveLines(findings: readonly KeptFinding[], most = IMAGE_CVES): string[] {
  const lines = findings.slice(0, most).map(cveLine);
  if (findings.length > most) lines.push(`- and ${findings.length - most} more`);
  return lines;
}

/** Every FROM that names the base, across the findings: each Dockerfile and line once. */
function fromPlaces(findings: readonly KeptFinding[]): { path: string; line: number | null }[] {
  const seen = new Map<string, { path: string; line: number | null }>();
  for (const finding of findings) {
    for (const place of finding.places) seen.set(`${place.path}:${place.line ?? ""}`, { path: place.path, line: place.line });
  }
  return [...seen.values()].sort((a, b) => a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0));
}

const placeLine = (place: { path: string; line: number | null }) =>
  place.line !== null ? `${code(place.path)}, line ${place.line}` : code(place.path);

/**
 * The ticket for a base image's CVEs in one repository: all its open findings, one fixKey, so it
 * fixes every one of them. Those a newer build of the tag fixes are fixed by moving the pin; those
 * the distribution has fixed and today's build still has, by an upgrade step after the FROM (both,
 * in that order, when both are there); the rest need another line of the same base, which Claude
 * is asked to find.
 */
function imageTicket(
  sorted: readonly KeptFinding[],
  firstBase: KeptBase,
  options: { target: RepoTarget | undefined; origin: string | null; byRule: boolean },
): TicketText {
  const { headline, description } = imageText(sorted, firstBase, options);
  return { title: titled(headline, options.target), description };
}

/**
 * How a base image's CVEs are fixed, as its ticket says (imageText) and a fix of several says in
 * a line (howLine): those today's build removes (the pin's move), those an upgrade step removes,
 * and those neither does yet.
 */
function imageParts(sorted: readonly KeptFinding[]) {
  const movable = sorted.filter((finding) => finding.base?.fix === "move-pin" && finding.base.latest);
  const upgradable = sorted.filter((finding) => !movable.includes(finding) && finding.base?.fix === "upgrade" && finding.vulnerability?.fixedIn);
  const stuck = sorted.filter((finding) => !movable.includes(finding) && !upgradable.includes(finding));
  // One upgrade step for each ecosystem: a package is only ever named in its own tool's step.
  const byEcosystem = new Map<string, string[]>();
  for (const finding of upgradable) {
    const { ecosystem, name } = finding.vulnerability!.package;
    byEcosystem.set(ecosystem, [...(byEcosystem.get(ecosystem) ?? []), name]);
  }
  const upgrades = [...byEcosystem].map(([ecosystem, names]) => {
    const packages = [...new Set(names)].sort();
    return { ecosystem, packages, step: upgradeStep(ecosystem, packages) };
  });
  const packages = [...new Set(upgrades.flatMap((one) => one.packages))].sort();
  // The newest look's base names today's build.
  const newest = [...movable].sort((a, b) => b.last.at.localeCompare(a.last.at))[0]?.base ?? null;
  const moving = newest && newest.latest ? { digest: newest.digest, latest: newest.latest } : null;
  return { movable, upgradable, stuck, upgrades, packages, moving };
}

/** A base image's ticket: its headline, without the repository's prefix, and its description. */
function imageText(
  sorted: readonly KeptFinding[],
  firstBase: KeptBase,
  options: { origin: string | null; byRule: boolean },
): { headline: string; description: string } {
  const first = sorted[0]!;
  const image = first.image ?? firstBase.image;
  const { movable, upgradable, stuck, upgrades, packages, moving } = imageParts(sorted);
  const places = fromPlaces(sorted);
  const ids = (list: readonly KeptFinding[]) => {
    const all = list.map((finding) => finding.vulnerability!.id);
    return all.length > 2 ? `${all.slice(0, 2).join(", ")} and ${all.length - 2} more` : all.join(", ");
  };
  const packagesSaid = packages.length === 1 ? packages[0]! : `${packages.length} packages`;
  /** How to upgrade: one step for each ecosystem, its own tool's when one is known. */
  const upgradeHow = (): string[] => {
    if (upgrades.length === 1) {
      const one = upgrades[0]!;
      return [
        one.step
          ? `add one step that upgrades them (or add the packages to an upgrade step the stage already has):\n\n\`\`\`\n${one.step.replace(/`/g, "'")}\n\`\`\``
          : `add one step that upgrades ${one.packages.map(code).join(", ")} with the ${code(one.ecosystem)} package tool.`,
      ];
    }
    return [
      "add one step for each package tool (or add the packages to an upgrade step the stage already has):",
      ...upgrades.flatMap((one) => [
        "",
        one.step
          ? `${code(one.ecosystem)}:\n\n\`\`\`\n${one.step.replace(/`/g, "'")}\n\`\`\``
          : `${code(one.ecosystem)}: upgrade ${one.packages.map(code).join(", ")} with its own package tool.`,
      ]),
    ];
  };
  const fixedBy = upgrades.map((one) => code(one.ecosystem)).join(" and ");
  const sections: string[] = [];
  sections.push(
    `Autopilot's Security scan found ${sorted.length === 1 ? "a known CVE" : `${sorted.length} known CVEs`} in the base image ${code(image)} (${firstBase.platform}) that ${code(first.repo)} builds on.` +
      (options.byRule ? " This ticket was made by the rule in Settings that makes one for each new critical or high finding." : ""),
  );
  let headline: string;
  if (moving) {
    headline =
      upgradable.length > 0
        ? `Move ${image} to its newest build and upgrade ${packagesSaid} (${ids([...movable, ...upgradable])})`
        : `Move ${image} to its newest build (${ids(movable)})`;
    sections.push(
      [
        "## What to change",
        "",
        `The Dockerfiles pin ${code(image)} to an older build. Today's build of the same tag no longer has ${movable.length === 1 ? "this CVE" : `these ${movable.length} CVEs`}. Move the pin:`,
        "",
        ...places.map((place) => `- ${placeLine(place)}: the \`FROM\``),
        "",
        `Old digest: ${code(moving.digest)}`,
        `New digest: ${code(moving.latest)}`,
        "",
        upgradable.length > 0
          ? "Change only the digest on those FROM lines, from the old one to the new one: not the image's name, not its tag. Then add the upgrade below, and change nothing else."
          : "Change only the digest on those FROM lines, from the old one to the new one, and nothing else: not the image's name, not its tag, no other line of any file.",
      ].join("\n"),
    );
    sections.push([upgradable.length > 0 ? "## The CVEs the move removes" : "## The CVEs it removes", "", ...cveLines(movable)].join("\n"));
    if (upgradable.length > 0) {
      sections.push(
        [
          "## Then upgrade what today's build still has",
          "",
          `Today's build still carries the old packages for ${upgradable.length === 1 ? "this CVE" : `these ${upgradable.length} CVEs`}, and ${fixedBy} ${upgrades.length === 1 ? "has" : "have"} fixed ${upgradable.length === 1 ? "it" : "them"}. Right after each \`FROM\` above, ${upgradeHow().join("\n")}`,
        ].join("\n"),
      );
      sections.push(["## The CVEs the upgrade removes", "", ...cveLines(upgradable)].join("\n"));
    }
    if (stuck.length > 0) {
      sections.push(
        [
          "## What it does not remove",
          "",
          `No newer build of this tag fixes ${stuck.length === 1 ? "this one" : `these ${stuck.length}`} yet. Leave ${stuck.length === 1 ? "it" : "them"} to a later change; this ticket is the move of the pin.`,
          "",
          ...cveLines(stuck, IMAGE_CVES_LEFT),
        ].join("\n"),
      );
    }
  } else if (upgradable.length > 0) {
    const where = places[0] ? `${places[0].path}${places[0].line !== null ? `:${places[0].line}` : ""}` : image;
    headline = `Upgrade ${packagesSaid} in ${image} at ${where} (${ids(upgradable)})`;
    sections.push(
      [
        "## What to change",
        "",
        `${fixedBy} ${upgrades.length === 1 ? "has" : "have"} fixed ${upgradable.length === 1 ? "this CVE" : `these ${upgradable.length} CVEs`}, and the newest build of ${code(image)} still carries the old packages. Right after the \`FROM\` at:`,
        "",
        ...places.map((place) => `- ${placeLine(place)}`),
        "",
        ...upgradeHow(),
        "",
        "Or, if a newer tag of the same base already carries the fixed versions, move the FROM to it instead. Change nothing else.",
      ].join("\n"),
    );
    sections.push(["## The CVEs it removes", "", ...cveLines(upgradable)].join("\n"));
    if (stuck.length > 0) {
      // The ticket carries these too (one ticket for the base): named, so none is left unsaid.
      sections.push(
        [
          "## What it does not remove",
          "",
          `Neither a newer build of this tag nor an upgrade of its packages fixes ${stuck.length === 1 ? "this one" : `these ${stuck.length}`} yet. Leave ${stuck.length === 1 ? "it" : "them"} to a later change; this ticket is the upgrade.`,
          "",
          ...cveLines(stuck, IMAGE_CVES_LEFT),
        ].join("\n"),
      );
    }
  } else {
    headline = `Move ${image} to a newer base that fixes ${ids(sorted)}`;
    sections.push(
      [
        "## What is known",
        "",
        `- The image: ${code(image)}, build ${code(firstBase.digest)}${firstBase.pinned ? ", pinned" : ""}`,
        ...places.map((place) => `- Named in the \`FROM\` at ${placeLine(place)}`),
        `- No newer build of this tag fixes ${sorted.length === 1 ? "this CVE" : "these CVEs"}: a rebuild changes nothing.`,
        "",
        ...cveLines(sorted),
      ].join("\n"),
    );
    sections.push(
      [
        "## What to do",
        "",
        `1. Find a newer line of the same base: a newer version of ${code(image.split(/[:@]/)[0]!)}, or a newer release of its distribution, whose packages fix the CVEs above.`,
        "2. Move the FROM lines above to it, and change only what the move needs.",
        "3. Keep the application working: it builds, and the repository's tests pass.",
        "4. Say in the pull request which base you chose and why, and which of the CVEs it fixes. If none fixes them, say so and change nothing.",
      ].join("\n"),
    );
  }
  sections.push(
    [
      "## How the fix is proven",
      "",
      `Once the pull request is merged, Autopilot scans ${code(first.repo)} again: a CVE reads Fixed only when that scan no longer sees it in the base image.`,
    ].join("\n"),
  );
  const criteria = moving
    ? upgradable.length > 0
      ? [`- [ ] Every FROM above pins ${code(moving.latest)}`, "- [ ] The stage that starts at each FROM above upgrades the packages listed, and nothing else changed"]
      : [`- [ ] Every FROM above pins ${code(moving.latest)} and nothing else changed`]
    : upgradable.length > 0
      ? ["- [ ] The stage that starts at each FROM above upgrades the packages listed, or the FROM names a newer tag that carries their fixed versions"]
      : ["- [ ] The FROM lines above name a newer base whose packages fix the CVEs", "- [ ] The pull request says which base was chosen and why"];
  criteria.push("- [ ] The image builds and the repository's tests pass");
  const removed = moving ? (upgradable.length > 0 ? "the CVEs the move and the upgrade remove" : "the CVEs the move removes") : upgradable.length > 0 ? "the CVEs the upgrade removes" : "the CVEs above";
  criteria.push(`- [ ] A scan after the merge no longer sees ${removed}`);
  sections.push(["## Acceptance criteria", "", ...criteria].join("\n"));
  const sources = [...new Set(sorted.flatMap((finding) => finding.sources.map((source) => sourceShown(source.key).name)))];
  const footer = [`Reported by ${sources.join(", ") || "Autopilot"}.`];
  if (options.origin) for (const finding of sorted.slice(0, FINDINGS)) footer.push(`${options.origin}/security/findings/${finding.id}`);
  sections.push(footer.join("\n"));
  let description = sections.join("\n\n");
  if (description.length > DESCRIPTION_CHARS) description = `${description.slice(0, DESCRIPTION_CHARS - 1)}…`;
  return { headline, description };
}

/** A ticket for several fixes, and the fixes it names: only their findings are given it. */
export interface SeveralText extends TicketText {
  /** The fixes the text names, most severe first, each its findings, most severe first. */
  named: KeptFinding[][];
}

/** The fixes most severe first, each with its findings most severe first. */
export function bySeverityOfFix(groups: readonly (readonly KeptFinding[])[]): KeptFinding[][] {
  return groups
    .filter((group) => group.length > 0)
    .map((group) => bySeverity(group))
    .sort((a, b) => {
      const [first] = bySeverity([a[0]!, b[0]!]);
      return first === a[0] ? -1 : 1;
    });
}

/**
 * The ticket for findings in one repository that several changes fix, sent to Autopilot together
 * from Security's list. `groups` holds each change's findings (one fixKey each). The title says
 * how many findings in which repository; the description has one part for each fix, most severe
 * first, each with what its own ticket would name: the finding, its package and versions, where
 * it is, and how to fix it. Claude is asked to fix each in its own commit, and to leave one it
 * cannot fix safely, say why, and go on with the rest.
 *
 * The parts are plain lines, not lists: the backlog's rules count each line of a list as a task,
 * and a ticket of more than fifteen is not started. A ticket names everything it carries: the
 * fixes that fit within the length the rules take for one run are named, whole while that fits
 * and then in a line each, most severe first, and `named` says which. The rest are not in it at
 * all, and are not to be given it: they stay to be sent next.
 */
export function severalText(
  groups: readonly (readonly KeptFinding[])[],
  options: { target: RepoTarget | undefined; origin: string | null },
): SeveralText {
  const fixes = bySeverityOfFix(groups);
  // Laid out for as many as were offered; the count in the text changes with how many fit, so
  // it is laid out again for those until it holds them all.
  let count = fixes.length;
  for (;;) {
    const laid = layOut(fixes.slice(0, count), options);
    if (laid.named.length === count || laid.named.length === 0) return laid;
    count = laid.named.length;
  }
}

/** The text for these fixes, naming as many of them as fit, in order. */
function layOut(fixes: readonly KeptFinding[][], options: { target: RepoTarget | undefined; origin: string | null }): SeveralText {
  const all = fixes.flat();
  const repo = all[0]!.repo;
  const head = (named: readonly KeptFinding[][]) => {
    const found = named.flat().length;
    return [
      `Autopilot's Security scan found these ${found} findings in ${code(repo)}, which ${named.length} separate changes fix. A person sent them to Autopilot together, to be fixed in one pull request.`,
      [
        "## How to work",
        "",
        "Fix them one at a time, in the order below, most severe first. Make one commit for each fix, and run the repository's tests after each. When one cannot be fixed safely (its upgrade breaks the tests, say, or no fixed version is published), leave it as it is, say in the pull request which one and why, and carry on with the rest.",
      ].join("\n"),
    ];
  };
  const tail = [
    [
      "## How the fixes are proven",
      "",
      `Once the pull request is merged, Autopilot scans ${code(repo)} again. A finding reads Fixed only when that scan no longer sees it: one that was left stays open, and can be sent again.`,
    ].join("\n"),
    [
      "## Acceptance criteria",
      "",
      "- [ ] Each fix above is made in a commit of its own, or the pull request says why it was left",
      "- [ ] The repository's tests pass",
      "- [ ] A scan after the merge no longer sees the findings of the fixes made",
    ].join("\n"),
    `Reported by ${[...new Set(all.flatMap((finding) => finding.sources.map((source) => sourceShown(source.key).name)))].join(", ") || "Autopilot"}.`,
  ];
  // Room for the parts: the opening is measured at its longest, for all of them.
  const room = DESCRIPTION_CHARS - [...head(fixes), ...tail].join("\n\n").length - 8;
  const whole = fixes.map((fix, at) => fixPart(fix, at + 1, fixes.length, options.origin));
  // When not every fix fits whole, some room is kept to name more of them in short.
  const roomWhole = whole.reduce((sum, part) => sum + part.length + 2, 0) <= room ? room : Math.floor(room * 0.65);
  const parts: string[] = [];
  let used = 0;
  let at = 0;
  for (; at < fixes.length; at++) {
    const part = whole[at]!;
    if (used + part.length + 2 > roomWhole) break;
    parts.push(part);
    used += part.length + 2;
  }
  // Those that do not fit whole: a line each, while that fits.
  const short: string[] = [];
  for (; at < fixes.length; at++) {
    const line = `Fix ${at + 1} of ${fixes.length}: ${headlineFor(fixes[at]!)}.`;
    // The heading over them, once.
    if (used + line.length + 1 + (short.length === 0 ? 32 : 0) > room) break;
    short.push(line);
    used += line.length + 1;
  }
  if (short.length > 0) parts.push(["## The other fixes, in short", "", ...short].join("\n"));
  const named = fixes.slice(0, at).map((fix) => [...fix]);
  const found = named.flat().length;
  const title = titled(`Fix ${found} security findings in ${repo}`, options.target);
  let description = [...head(named), ...parts, ...tail].join("\n\n");
  if (description.length > DESCRIPTION_CHARS) description = `${description.slice(0, DESCRIPTION_CHARS - 1)}…`;
  return { title, description, named };
}

/** What one fix is about, in a line: as its own ticket's title says it, without the prefix. */
function headlineFor(sorted: readonly KeptFinding[]): string {
  const first = sorted[0]!;
  const headline = first.kind === "image" && first.vulnerability && first.base ? imageText(sorted, first.base, { origin: null, byRule: false }).headline : headlineOf(sorted);
  return cleanLine(headline, TITLE_CHARS);
}

/** How a fix is made, in one line: its source's steps, or the standard ones. */
function howLine(sorted: readonly KeptFinding[]): string {
  const first = sorted[0]!;
  if (first.kind === "image" && first.base) {
    // Each part imageText says, in its order: the move, the upgrade, what neither removes.
    const { packages, moving, stuck } = imageParts(sorted);
    const upgrade = `add one step that upgrades ${packages.map(code).join(", ")} with the image's own package tool.`;
    const left = (how: string) =>
      stuck.length > 0 ? ` ${how} fixes ${stuck.length} of these CVEs yet: leave ${stuck.length === 1 ? "it" : "them"} to a later change.` : "";
    if (moving) {
      const move = `Move the pin on the \`FROM\` lines above from ${code(moving.digest)} to ${code(moving.latest)}`;
      return (packages.length > 0 ? `${move}. Then, right after each \`FROM\`, ${upgrade}` : `${move}, and change nothing else of them.`) + left("No newer build of this tag");
    }
    if (packages.length > 0) return `Right after each \`FROM\` above, ${upgrade}${left("Neither a newer build of this tag nor an upgrade")}`;
    return "Find a newer line of the same base whose packages fix these, move the `FROM` lines to it, and say in the pull request which you chose and why.";
  }
  const fix = first.fix ?? standardFix(first);
  const steps = (fix?.steps ?? []).slice(0, 4).map((step) => {
    const text = cleanLine(step.text, 300).replace(/[.:;]$/, "");
    return step.command ? `${text}: ${code(cleanLine(step.command, 200))}` : text;
  });
  if (steps.length === 0) return "Change the code at the place above so the rule no longer applies, without changing what the code does.";
  return `${steps.join(". Then ")}.`;
}

/** One fix of a ticket that covers several: its heading and a few plain lines, no list. */
function fixPart(sorted: readonly KeptFinding[], index: number, count: number, origin: string | null): string {
  const first = sorted[0]!;
  const [what, facts, more] = whatOf(first, 300);
  const lines = [`## Fix ${index} of ${count}: ${headlineFor(sorted)}`, "", `${what} (${facts})`];
  // The package line, or the rule's: the detail is the finding's page's.
  if (more && (first.vulnerability || first.rule)) lines.push(more);
  if (sorted.length > 1) {
    const others = sorted.slice(1).map(nameLine);
    const named = others.length > 4 ? `${others.slice(0, 4).join(", ")} and ${others.length - 4} more` : others.join(", ");
    lines.push(`The same change fixes ${named}.`);
  }
  const places = first.places.slice(0, 3).map((place) => (place.line !== null ? `${code(place.path)}, line ${place.line}` : code(place.path)));
  const morePlaces = first.places.length - places.length + first.morePlaces;
  if (first.image) places.unshift(`the image ${code(first.image)}`);
  if (places.length > 0) lines.push(`Where: ${places.join("; ")}${morePlaces > 0 ? ` (and ${morePlaces} more)` : ""}.`);
  lines.push(`How to fix it: ${howLine(sorted)}`);
  if (origin) lines.push(`${origin}/security/findings/${first.id}`);
  return lines.join("\n");
}
