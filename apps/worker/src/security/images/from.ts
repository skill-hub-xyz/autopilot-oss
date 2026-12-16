import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

/**
 * The base images a repository's Dockerfiles start from: every `FROM` of every Dockerfile, read
 * as Docker reads it. Nothing here touches the network; registry.ts asks for what it names.
 *
 * What a FROM may say, and what comes of it:
 * - `FROM [--platform=<p>] <image> [AS <name>]`, the image as `[registry/]path[:tag][@digest]`.
 * - An `ARG` declared before the first FROM, with a default, may be used in the image or the
 *   platform as `$NAME`, `${NAME}`, `${NAME:-default}` or `${NAME:+word}`. One without a default
 *   cannot be resolved here: the build is given it, and the scan is not.
 * - `scratch` is no image; a name that is an earlier stage's is that stage, not an image. Neither
 *   is read, and each is said so.
 * - The platform read is linux/amd64 unless the FROM names another (BUILDPLATFORM and
 *   TARGETPLATFORM are linux/amd64 here, as on the machines that build most images).
 */

/** The platform read when a FROM names none. */
export const DEFAULT_PLATFORM = "linux/amd64";

/** A Dockerfile, by its name: what Trivy's check of Dockerfiles takes for one, and Containerfile. */
export function isDockerfileName(name: string): boolean {
  return /^(?:dockerfile|containerfile)(?:[._-].+)?$/i.test(name) || /\.(?:dockerfile|containerfile)$/i.test(name);
}

/** Folders never looked in: they hold other projects' files, not the repository's own. */
const SKIPPED = new Set([".git", "node_modules", "vendor", "third_party", ".venv", "venv", "dist", "build", ".terraform"]);
const MAX_DOCKERFILES = 200;
const MAX_DEPTH = 10;
const MAX_DOCKERFILE_BYTES = 1_000_000;

/** Every Dockerfile in the tree, by its path from the tree's root, in a steady order. Links are not followed. */
export async function findDockerfiles(tree: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || found.length >= MAX_DOCKERFILES) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (found.length >= MAX_DOCKERFILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED.has(entry.name)) await walk(full, depth + 1);
      } else if (entry.isFile() && isDockerfileName(entry.name)) {
        found.push(path.relative(tree, full).split(path.sep).join("/"));
      }
    }
  };
  await walk(tree, 0);
  return found;
}

/** An image reference, taken apart. */
export interface ImageRef {
  /** The registry's host as written, "docker.io" when none is. */
  registry: string;
  /** The repository on that registry: "library/node", "org/app". */
  repository: string;
  /** Null when only a digest is given. "latest" when neither is. */
  tag: string | null;
  /** sha256:… when the reference pins one. */
  digest: string | null;
  /** The name as people write it, without the digest: "node:22", "ghcr.io/org/app:1.2". */
  shown: string;
}

const COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const TAG = /^[\w][\w.-]{0,127}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const HOST = /^(?:localhost|[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+|[a-zA-Z0-9-]+)(?::\d{1,5})?$/;

/** A reference as Docker reads it. Null when it is not one. */
export function parseImageRef(text: string): ImageRef | null {
  if (text.length === 0 || text.length > 500 || /\s/.test(text)) return null;
  let rest = text;
  let digest: string | null = null;
  const at = rest.indexOf("@");
  if (at !== -1) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
    if (!DIGEST.test(digest)) return null;
  }
  let tag: string | null = null;
  const lastSlash = rest.lastIndexOf("/");
  const colon = rest.lastIndexOf(":");
  if (colon > lastSlash) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
    if (!TAG.test(tag)) return null;
  }
  const parts = rest.split("/");
  let registry = "docker.io";
  const first = parts[0]!;
  if (parts.length > 1 && (first.includes(".") || first.includes(":") || first === "localhost")) {
    if (!HOST.test(first)) return null;
    registry = first.toLowerCase();
    parts.shift();
  }
  if (parts.length === 0 || !parts.every((part) => COMPONENT.test(part))) return null;
  if (registry === "index.docker.io" || registry === "registry-1.docker.io") registry = "docker.io";
  const repository = registry === "docker.io" && parts.length === 1 ? `library/${parts[0]}` : parts.join("/");
  if (tag === null && digest === null) tag = "latest";
  const name = registry === "docker.io" ? repository.replace(/^library\//, "") : `${registry}/${repository}`;
  return { registry, repository, tag, digest, shown: tag ? `${name}:${tag}` : name };
}

/** One FROM, as read. */
export interface FromLine {
  /** The Dockerfile, from the tree's root. */
  path: string;
  /** The line the FROM starts on, from 1. */
  line: number;
  /** The FROM line as written, on one line. */
  text: string;
  /** What it names once ARGs are resolved: the image, or why it is no image to read. */
  ref: ImageRef | null;
  platform: string;
  /** Why it is not read; null when `ref` is set. */
  notRead: string | null;
  /**
   * Whether its stage can be the result of a build, so its packages ship (stageShips). False: a
   * build stage, that later stages only take files from.
   */
  ships: boolean;
}

/** One stage of a Dockerfile: its name, the earlier stage it is built from, and the stages it takes files from. */
interface Stage {
  name: string | null;
  /** The earlier stage it is built FROM. Null: it starts from an image. */
  parent: number | null;
  /** The earlier stages it takes files from (COPY --from, RUN --mount from=). */
  takesFrom: Set<number>;
  /** The earlier stages it copies whole (`COPY --from=build / /`): their packages come along. */
  wholeFrom?: Set<number>;
}

/**
 * Which stages ship: the last one always; any stage no later one takes files from (it can be a
 * build's result: one file may build several services, one stage each); and a stage a shipping
 * stage is built FROM, whose packages are in it. A stage later ones only take files from, and
 * that no shipping stage is built from, is a build stage. When in doubt, it ships.
 */
export function stageShips(stages: readonly Pick<Stage, "parent" | "takesFrom" | "wholeFrom">[]): boolean[] {
  const takenFrom = new Set<number>();
  for (const stage of stages) for (const one of [...stage.takesFrom, ...(stage.wholeFrom ?? [])]) takenFrom.add(one);
  const ships = stages.map((_stage, at) => at === stages.length - 1 || !takenFrom.has(at));
  // References go only to earlier stages: from the last back, "ships" passes to a parent, and to
  // a stage copied whole (its packages are in the copy).
  for (let at = stages.length - 1; at >= 0; at--) {
    if (!ships[at]) continue;
    const parent = stages[at]!.parent;
    if (parent !== null) ships[parent] = true;
    for (const whole of stages[at]!.wholeFrom ?? []) ships[whole] = true;
  }
  return ships;
}

/** Whether a COPY's sources name the whole of a stage: `/` (or `/.`), bare, quoted or in the JSON form. */
function copiesWhole(words: readonly string[]): boolean {
  const paths = words.filter((one) => !one.startsWith("--")).map((one) => one.replace(/^[\["']+|[\]"',]+$/g, ""));
  return paths.slice(0, -1).some((one) => /^\/\.?\/?$/.test(one));
}

/** The stage a `--from=` names: an earlier stage by its name or its number. Null: an image, or nothing known. */
function stageNamed(value: string, stages: readonly Stage[]): number | null {
  const text = value.replace(/^(["'])(.*)\1$/, "$2").toLowerCase();
  if (/^\d+$/.test(text)) {
    const at = Number(text);
    return at < stages.length ? at : null;
  }
  const at = stages.findIndex((stage) => stage.name === text);
  return at === -1 ? null : at;
}

interface Logical {
  line: number;
  text: string;
}

/** The Dockerfile's instructions, one per entry, with continued lines joined and comments dropped. */
function instructions(source: string): Logical[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  // A parser directive at the very top may change the escape character.
  let escape = "\\";
  for (const raw of lines) {
    const directive = /^#\s*([a-zA-Z]+)\s*=\s*(\S+)\s*$/.exec(raw);
    if (!directive) break;
    if (directive[1]!.toLowerCase() === "escape" && (directive[2] === "`" || directive[2] === "\\")) escape = directive[2]!;
  }
  const out: Logical[] = [];
  let current: Logical | null = null;
  // A heredoc's body (RUN <<EOF … EOF) is the instruction's text, never an instruction of its own.
  const heredocs: string[] = [];
  lines.forEach((raw, index) => {
    const trimmed = raw.trim();
    if (heredocs.length > 0) {
      if (trimmed === heredocs[0]) heredocs.shift();
      return;
    }
    if (current === null) {
      if (trimmed === "" || trimmed.startsWith("#")) return;
      current = { line: index + 1, text: "" };
    } else if (trimmed.startsWith("#")) {
      // A comment inside a continued instruction is skipped, as Docker does.
      return;
    }
    const continued = trimmed.endsWith(escape);
    current.text += `${current.text === "" ? "" : " "}${continued ? trimmed.slice(0, -1).trim() : trimmed}`;
    if (!continued) {
      out.push(current);
      if (/^(?:RUN|COPY|ADD)\b/i.test(current.text)) {
        for (const match of current.text.matchAll(/<<-?(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/g)) heredocs.push(match[2]!);
      }
      current = null;
    }
  });
  if (current !== null) out.push(current);
  return out;
}

const AUTOMATIC_ARGS: Readonly<Record<string, string>> = {
  BUILDPLATFORM: DEFAULT_PLATFORM,
  TARGETPLATFORM: DEFAULT_PLATFORM,
  BUILDOS: "linux",
  TARGETOS: "linux",
  BUILDARCH: "amd64",
  TARGETARCH: "amd64",
};

/** `$NAME`, `${NAME}`, `${NAME:-default}`, `${NAME:+word}` resolved from `args`. Null, with the name, when one cannot be. */
export function substitute(text: string, args: Readonly<Record<string, string | null>>): { text: string } | { missing: string } {
  let missing: string | null = null;
  const value = (name: string): string | null => {
    if (Object.prototype.hasOwnProperty.call(args, name)) return args[name] ?? null;
    return AUTOMATIC_ARGS[name] ?? null;
  };
  const out = text.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?::([-+])([^}]*))?\}|([A-Za-z_][A-Za-z0-9_]*))/g, (_all, braced, op, word, bare) => {
    const name = (braced ?? bare) as string;
    const set = value(name);
    if (op === "-") return set !== null && set !== "" ? set : (word as string);
    if (op === "+") return set !== null && set !== "" ? (word as string) : "";
    if (set === null) {
      missing ??= name;
      return "";
    }
    return set;
  });
  return missing === null ? { text: out } : { missing };
}

/** Every FROM of one Dockerfile. */
export function readFroms(source: string, file: string): FromLine[] {
  const args: Record<string, string | null> = {};
  const stages: Stage[] = [];
  const froms: Omit<FromLine, "ships">[] = [];
  /** The stage each FROM opened: froms[n] opened stages[fromStage[n]]. */
  const fromStage: number[] = [];
  let seenFrom = false;
  for (const one of instructions(source)) {
    const match = /^(\S+)\s*(.*)$/.exec(one.text);
    if (!match) continue;
    const word = match[1]!.toUpperCase();
    const rest = match[2]!;
    if (word === "ARG" && !seenFrom) {
      // Only an ARG before the first FROM can be used in a FROM.
      for (const declared of rest.split(/\s+/).filter(Boolean)) {
        const eq = declared.indexOf("=");
        const name = eq === -1 ? declared : declared.slice(0, eq);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
        const raw = eq === -1 ? null : declared.slice(eq + 1).replace(/^(["'])(.*)\1$/, "$2");
        const resolved = raw === null ? null : substitute(raw, args);
        args[name] = resolved !== null && "text" in resolved ? resolved.text : null;
      }
      continue;
    }
    if ((word === "COPY" || word === "ADD") && stages.length > 0) {
      const words = rest.split(/\s+/).filter(Boolean);
      const whole = copiesWhole(words);
      for (const flag of words) {
        const from = /^--from=(.+)$/i.exec(flag);
        const at = from ? stageNamed(from[1]!, stages.slice(0, -1)) : null;
        if (at === null) continue;
        const stage = stages.at(-1)!;
        if (whole) (stage.wholeFrom ??= new Set()).add(at);
        else stage.takesFrom.add(at);
      }
      continue;
    }
    if (word === "RUN" && stages.length > 0) {
      for (const mount of rest.matchAll(/--mount=(\S+)/gi)) {
        const from = /(?:^|,)from=([^,]+)/i.exec(mount[1]!);
        const at = from ? stageNamed(from[1]!, stages.slice(0, -1)) : null;
        if (at !== null) stages.at(-1)!.takesFrom.add(at);
      }
      continue;
    }
    if (word !== "FROM") continue;
    seenFrom = true;
    const words = rest.split(/\s+/).filter(Boolean);
    let platformText: string | null = null;
    while (words[0]?.startsWith("--")) {
      const flag = words.shift()!;
      const platform = /^--platform=(.+)$/.exec(flag);
      if (platform) platformText = platform[1]!;
    }
    const imageText = words[0] ?? "";
    const stage = words.length >= 3 && words[1]!.toUpperCase() === "AS" ? words[2]!.toLowerCase() : null;
    const base: Omit<FromLine, "ref" | "notRead" | "platform" | "ships"> = { path: file, line: one.line, text: `FROM ${rest}`.slice(0, 400) };
    let platform = DEFAULT_PLATFORM;
    if (platformText !== null) {
      const resolved = substitute(platformText, args);
      if ("text" in resolved && /^[a-z0-9]+\/[a-z0-9_]+(?:\/[a-z0-9_]+)?$/.test(resolved.text)) platform = resolved.text;
    }
    const resolved = substitute(imageText, args);
    const parent = "text" in resolved ? stageNamed(resolved.text, stages) : null;
    fromStage.push(stages.length);
    if ("missing" in resolved) {
      froms.push({ ...base, ref: null, platform, notRead: `It names its image with ${resolved.missing}, which has no default in the file, so it cannot be told which image it is.` });
    } else if (resolved.text.toLowerCase() === "scratch") {
      froms.push({ ...base, ref: null, platform, notRead: "It starts from scratch, an empty image: there is nothing in it to read." });
    } else if (parent !== null && !/^\d+$/.test(resolved.text)) {
      froms.push({ ...base, ref: null, platform, notRead: `It starts from ${resolved.text}, an earlier stage of the same file, which is read where that stage starts.` });
    } else {
      const ref = parseImageRef(resolved.text);
      froms.push(
        ref
          ? { ...base, ref, platform, notRead: null }
          : { ...base, ref: null, platform, notRead: `"${resolved.text.slice(0, 120)}" is not an image's name that can be read.` },
      );
    }
    stages.push({ name: stage, parent: parent !== null && !/^\d+$/.test("text" in resolved ? resolved.text : "") ? parent : null, takesFrom: new Set() });
  }
  const ships = stageShips(stages);
  return froms.map((from, at) => ({ ...from, ships: ships[fromStage[at]!] ?? true }));
}

/** Every FROM of every Dockerfile in the tree. */
export async function fromsOfTree(tree: string): Promise<FromLine[]> {
  const froms: FromLine[] = [];
  for (const file of await findDockerfiles(tree)) {
    const full = path.join(tree, file);
    const info = await stat(full).catch(() => null);
    if (!info?.isFile() || info.size > MAX_DOCKERFILE_BYTES) continue;
    froms.push(...readFroms(await readFile(full, "utf8"), file));
  }
  return froms;
}
