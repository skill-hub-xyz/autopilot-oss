import { createHash } from "node:crypto";
import {
  IMPORT_SAID,
  NO_SKILL_MD,
  TREE_SAID,
  checkSkillTree,
  findSkillFolders,
  holdsPlugin,
  isPlainPart,
  shownPath,
  type SkillAddress,
  type TreeEntry,
  type TreeFile,
} from "@autopilot/core/screens";
import type { FetchLike } from "./http";

/**
 * Reads a skill's folder from a public GitHub repository, for "Add a skill"
 * (docs/skills-from-outside.md). GitHub's API only: every request goes to API_HOST, at an address
 * built here from parsed parts (owner, repository, a commit's, a tree's or a blob's id, a ref's
 * first part to list the refs that start with it), never from the text a person typed. A
 * redirect is followed only to API_HOST (a renamed repository); any other is refused. Nothing is
 * downloaded as an archive: the commit, the folder's tree and its blobs, one by one.
 *
 * The repository's own record must say it is public before anything else is read. The ref is
 * turned into a commit once, and everything after is read by that commit.
 *
 * The token, when one is given, is there for the rate limit only: everything read is public. It
 * goes to API_HOST alone, and is never put in a message. GitHub documents that an App's token
 * reads public repositories outside its installation; should a read with it be refused (401, a
 * 403 that is not the rate limit, 404), that read is tried once with no token, and when that
 * works the rest of the Look goes on without one.
 */

export const API_HOST = "api.github.com";
const API = `https://${API_HOST}`;
const HEX40 = /^[0-9a-f]{40}$/;
/** How many blobs are asked for at once. */
const AT_ONCE = 6;
const MAX_REDIRECTS = 3;
/** The most of any one answer read from GitHub. GitHub's own cap for a tree is 7 MB. */
export const MAX_ANSWER_BYTES = 8_000_000;
/** How many refs one list asks for. A list with a next page is refused, never chosen from in part. */
const REFS_PAGE = 100;
/**
 * The whole Look's time. The control function has 60 s for a web request on AWS Lambda; nothing
 * is kept until the end, so a Look cut short leaves nothing and a second try is clean.
 */
export const LOOK_MS = 40_000;
/** The most one request may take, within what is left of the Look. */
const REQUEST_MS = 15_000;

/** A Look refused, with the sentence the person is shown. Never a file's content, never a token. */
export class SkillReadRefused extends Error {
  constructor(readonly said: string) {
    super(said);
    this.name = "SkillReadRefused";
  }
}

/** GitHub refused for its rate limit: nothing more is asked until `minutes` have passed. */
export class SkillRateRefused extends SkillReadRefused {
  constructor(readonly minutes: number) {
    super(IMPORT_SAID.rateLimit(minutes));
    this.name = "SkillRateRefused";
  }
}

/** Where a skill from outside comes from, as its record names it. */
export interface SkillSourceRef {
  owner: string;
  repo: string;
  /** The folder, from the repository's root. Empty: the root. */
  path: string;
  /** The branch or tag as given. Null: the default branch. */
  ref: string | null;
}

/**
 * The newest commit on a branch that touches a skill's folder, asked with the last answer's ETag.
 * `same`: GitHub answered 304, nothing changed. `commit`: the newest, with its ETag. `none`: no
 * commit on the branch touches the folder now (it was deleted). `gone`: the repository, or the
 * branch, cannot be read: gone, renamed away or no longer public. `rate`: GitHub refused for its
 * rate limit, for `minutes`.
 */
export type NewestCommit =
  | { kind: "same" }
  | { kind: "commit"; commit: string; at: string; etag: string | null }
  | { kind: "none"; etag: string | null }
  | { kind: "gone" }
  | { kind: "rate"; minutes: number };

export interface ReadSkillFolder {
  source: { owner: string; repo: string; path: string; ref: string | null };
  commit: string;
  committedAt: string;
  /** The repository's licence as GitHub names it. Null: none named. */
  repoLicence: string | null;
  files: { path: string; program: boolean; data: Uint8Array }[];
  /** The token was dropped after a read with it was refused and one without it worked. */
  withoutToken: boolean;
}

/** Read it from a listing: a folder under the address, at the listing's commit. */
export interface SkillPick {
  path: string;
  commit: string;
}

/** One skill folder of a listing, as read. */
export interface ListedFolder {
  /** From the repository's root. */
  path: string;
  /** Set when it breaks a rule of a skill's folder. */
  why: string | null;
  files: number;
  programs: number;
  /** Its SKILL.md's bytes, checked against the tree. Null: not read (no sign-in, or greyed). */
  top: Uint8Array | null;
}

/** A folder of several skills, at one commit. Nothing of it is kept. */
export interface ReadSkillListing {
  source: { owner: string; repo: string; path: string; ref: string | null };
  commit: string;
  committedAt: string;
  /** How many skill folders were found; at most LISTING_LIMIT are in `folders`. */
  found: number;
  folders: ListedFolder[];
  /** Some top blocks were not read: GitHub was read without the App's token. */
  withoutToken: boolean;
  /** The tree holds a Claude Code plugin's folder. */
  plugin: boolean;
}

interface Answer {
  status: number;
  body: unknown;
  /** GitHub said there is a next page (a Link header with rel="next"). */
  more: boolean;
  /** The answer's ETag, when it gave one. */
  etag: string | null;
}

export class SkillSourceReader {
  private token: string | null;
  private dropped = false;
  private deadline = Number.POSITIVE_INFINITY;
  /** Every request made, by path: tests count them. */
  readonly asked: string[] = [];

  constructor(
    token: string | null,
    private readonly fetchImpl: FetchLike = fetch as FetchLike,
    private readonly now: () => number = Date.now,
    private readonly lookMs: number = LOOK_MS,
  ) {
    this.token = token === "" ? null : token;
  }

  /** The folder an address names, at one commit, with every file: or SkillReadRefused (a folder of several skills too). */
  async read(address: SkillAddress, pick?: SkillPick): Promise<ReadSkillFolder> {
    const found = await this.look(address, pick);
    if (found.kind === "listing") throw new SkillReadRefused(NO_SKILL_MD);
    return found;
  }

  /**
   * What an address names, at one commit: a skill's folder with every file, or, when the folder
   * has no SKILL.md at its top, the skill folders under it (found from the same one recursive
   * tree). With `pick`, the folder a listing named, at the listing's commit: taken only when that
   * commit is in the history of what the address names now, so a commit from the browser can
   * never name another repository's (a fork's) files.
   */
  async look(address: SkillAddress, pick?: SkillPick): Promise<({ kind: "folder" } & ReadSkillFolder) | ({ kind: "listing" } & ReadSkillListing)> {
    // One deadline for everything one request reads, however many looks it makes.
    if (this.deadline === Number.POSITIVE_INFINITY) this.deadline = Date.now() + this.lookMs;
    const pinned = await this.pin(address);
    const { base, owner, repo } = pinned;
    let { commit, path } = pinned;
    if (pick !== undefined) {
      const parts = pick.path.split("/");
      const inside = parts.length > path.length && path.every((part, i) => parts[i] === part);
      if (!HEX40.test(pick.commit) || !parts.every(isPlainPart) || !inside) throw new SkillReadRefused(IMPORT_SAID.pickGone);
      if (pick.commit !== commit && !(await this.inHistory(base, pick.commit, commit))) throw new SkillReadRefused(IMPORT_SAID.pickGone);
      commit = pick.commit;
      path = parts;
    }

    return this.folderAt({ base, owner, repo, ref: pinned.ref, repoLicence: pinned.repoLicence }, commit, path, pick === undefined);
  }

  /**
   * The folder at a commit the source's branch has now, or had: a newer version of a skill, read
   * when a person opens its page (docs/skills-from-outside.md, step 4). Read exactly as Look reads
   * a folder: the repository's record first and public only, the ref pinned to its commit now,
   * and `commit` taken only when it is that commit or in its history, so it is the branch's own
   * and never a fork's. The same limits and refusals in words; never a listing.
   */
  async readAt(source: SkillSourceRef, commit: string): Promise<ReadSkillFolder> {
    if (this.deadline === Number.POSITIVE_INFINITY) this.deadline = Date.now() + this.lookMs;
    const folder = source.path === "" ? [] : source.path.split("/");
    if (!HEX40.test(commit) || !folder.every(isPlainPart)) throw new SkillReadRefused(IMPORT_SAID.github);
    const address: SkillAddress =
      source.ref === null
        ? { owner: source.owner, repo: source.repo, kind: "root", parts: [] }
        : { owner: source.owner, repo: source.repo, kind: "tree", parts: [...source.ref.split("/"), ...folder] };
    const pinned = await this.pin(address);
    // The address must still name the same branch and folder: a ref that now reads another way is
    // not this skill's, nor is a tag or a commit that took a deleted branch's name.
    if (pinned.ref !== source.ref || (source.ref !== null && (pinned.path.join("/") !== source.path || pinned.refKind !== "heads"))) {
      throw new SkillReadRefused(IMPORT_SAID.pickGone);
    }
    if (commit !== pinned.commit && !(await this.inHistory(pinned.base, commit, pinned.commit))) throw new SkillReadRefused(IMPORT_SAID.pickGone);
    const found = await this.folderAt(pinned, commit, folder, false);
    if (found.kind === "listing") throw new SkillReadRefused(NO_SKILL_MD);
    return found;
  }

  /**
   * The newest commit on the source's branch that touches its folder: one request, GitHub's list
   * of commits with `sha` (the branch; none: the default branch), `path` (the folder; none: the
   * root) and one to a page, sent with the last answer's ETag. A 304 costs nothing against the
   * rate limit when the request carried the token. A refusal with the token is asked once
   * without it, as every read here is. A new commit is taken only after the repository's record
   * still says it is public.
   */
  async newestCommit(source: SkillSourceRef, etag: string | null): Promise<NewestCommit> {
    if (this.deadline === Number.POSITIVE_INFINITY) this.deadline = Date.now() + this.lookMs;
    const owner = source.owner;
    const repo = source.repo;
    if (!isPlainPart(owner) || !isPlainPart(repo) || (source.path !== "" && !source.path.split("/").every(isPlainPart))) return { kind: "gone" };
    if (source.ref !== null && !source.ref.split("/").every(isPlainPart)) return { kind: "gone" };
    const base = `/repos/${seg(owner)}/${seg(repo)}`;
    // Always the same parameters in the same order: another order is another answer, with another ETag.
    const query = [...(source.ref !== null ? [`sha=${seg(source.ref)}`] : []), ...(source.path !== "" ? [`path=${seg(source.path)}`] : []), "per_page=1"];
    const path = `${base}/commits?${query.join("&")}`;
    const tag = etag !== null && /^(W\/)?"[\x21\x23-\x7e]{1,190}"$/.test(etag) ? etag : null;
    let answer: Answer;
    try {
      const token = this.token;
      answer = await this.ask(path, token, tag);
      if (token !== null && (answer.status === 401 || answer.status === 403 || answer.status === 404)) {
        // The ETag was the token's answer: without it, ask afresh.
        const again = await this.ask(path, null, null);
        if (again.status >= 200 && again.status < 300) {
          this.token = null;
          this.dropped = true;
        }
        answer = again;
      }
    } catch (error) {
      if (error instanceof SkillRateRefused) return { kind: "rate", minutes: error.minutes };
      throw error;
    }
    if (answer.status === 304) return { kind: "same" };
    // Gone, renamed away, private, blocked or empty: none of it is an error here.
    if ([401, 403, 404, 409, 410, 422, 451].includes(answer.status)) return { kind: "gone" };
    if (answer.status < 200 || answer.status >= 300 || !Array.isArray(answer.body)) throw new SkillReadRefused(IMPORT_SAID.github);
    if (answer.body.length === 0) return { kind: "none", etag: answer.etag };
    const first = asRecord(answer.body[0]);
    const committer = asRecord(asRecord(first.commit).committer);
    const at = typeof committer.date === "string" && !Number.isNaN(Date.parse(committer.date)) ? new Date(Date.parse(committer.date)).toISOString() : null;
    if (typeof first.sha !== "string" || !HEX40.test(first.sha) || at === null) throw new SkillReadRefused(IMPORT_SAID.github);
    // A branch means that branch: GitHub's list answers a tag that took a deleted branch's name
    // as if it were the branch, so a new commit is taken only while the branch is there.
    // Public still: a repository that went private is gone, whatever the token may read.
    try {
      if (source.ref !== null) {
        const heads = await this.get(`${base}/git/matching-refs/heads/${source.ref.split("/").map(seg).join("/")}?per_page=${REFS_PAGE}`);
        if (!Array.isArray(heads) || !heads.some((entry) => asRecord(entry).ref === `refs/heads/${source.ref}`)) return { kind: "gone" };
      }
      const record = await this.get(base);
      const fields = asRecord(record);
      if (record === null || fields.private !== false || (fields.visibility !== undefined && fields.visibility !== "public")) return { kind: "gone" };
    } catch (error) {
      if (error instanceof SkillRateRefused) return { kind: "rate", minutes: error.minutes };
      throw error;
    }
    return { kind: "commit", commit: first.sha, at, etag: answer.etag };
  }

  /**
   * Whether a ref given by name is a branch, learned once: a branch's newest commit is asked
   * about; a tag (or a short commit id) is fixed by the person's choice and never is. `gone`:
   * the repository names neither.
   */
  async refKind(source: SkillSourceRef): Promise<"branch" | "fixed" | "gone" | { rate: number }> {
    if (this.deadline === Number.POSITIVE_INFINITY) this.deadline = Date.now() + this.lookMs;
    if (source.ref === null) return "branch";
    if (HEX40.test(source.ref)) return "fixed";
    const parts = source.ref.split("/");
    if (!isPlainPart(source.owner) || !isPlainPart(source.repo) || !parts.every(isPlainPart)) return "gone";
    const base = `/repos/${seg(source.owner)}/${seg(source.repo)}`;
    try {
      const found = await this.refsFor(base, parts);
      if (found.some((one) => one.name === source.ref && one.kind === "heads")) return "branch";
      if (found.some((one) => one.name === source.ref && one.kind === "tags")) return "fixed";
      // A short commit id names no ref: fixed, when the repository is there to say so.
      return /^[0-9a-f]{7,39}$/.test(source.ref) && (await this.get(base)) !== null ? "fixed" : "gone";
    } catch (error) {
      if (error instanceof SkillRateRefused) return { rate: error.minutes };
      throw error;
    }
  }

  /** What a folder holds at a commit: a skill's files, or (when allowed and it has no SKILL.md at its top) the skill folders under it. */
  private async folderAt(
    pinned: { base: string; owner: string; repo: string; ref: string | null; repoLicence: string | null },
    commit: string,
    path: readonly string[],
    listing: boolean,
  ): Promise<({ kind: "folder" } & ReadSkillFolder) | ({ kind: "listing" } & ReadSkillListing)> {
    const { base, owner, repo } = pinned;
    const commitRecord = asRecord(await this.must(`${base}/git/commits/${commit}`));
    if (commitRecord.sha !== commit) throw new SkillReadRefused(IMPORT_SAID.github);
    const committer = asRecord(commitRecord.committer);
    const committedAt = typeof committer.date === "string" && !Number.isNaN(Date.parse(committer.date)) ? committer.date : null;
    const rootTree = asRecord(commitRecord.tree).sha;
    if (committedAt === null || typeof rootTree !== "string" || !HEX40.test(rootTree)) throw new SkillReadRefused(IMPORT_SAID.github);

    // Down to the folder, one level at a time, by each tree's id.
    let tree = rootTree;
    for (let i = 0; i < path.length; i++) {
      const listed = asRecord(await this.must(`${base}/git/trees/${tree}`));
      const entries = Array.isArray(listed.tree) ? listed.tree.map(asRecord) : [];
      const next = entries.find((entry) => entry.path === path[i] && entry.type === "tree");
      if (!next || typeof next.sha !== "string" || !HEX40.test(next.sha)) {
        if (listed.truncated === true) throw new SkillReadRefused(TREE_SAID.truncated);
        throw new SkillReadRefused(`There is no folder ${shownPath(path.slice(0, i + 1).join("/"))} in ${owner}/${repo} at that commit.`);
      }
      tree = next.sha;
    }

    const listed = asRecord(await this.must(`${base}/git/trees/${tree}?recursive=1`));
    const entries: TreeEntry[] = (Array.isArray(listed.tree) ? listed.tree.map(asRecord) : []).map((entry) => ({
      path: typeof entry.path === "string" ? entry.path : "",
      mode: typeof entry.mode === "string" ? entry.mode : "",
      type: typeof entry.type === "string" ? entry.type : "",
      ...(typeof entry.size === "number" ? { size: entry.size } : {}),
      sha: typeof entry.sha === "string" ? entry.sha : "",
    }));
    const truncated = listed.truncated === true;
    const source = { owner, repo, path: path.join("/"), ref: pinned.ref };
    const top = entries.some((entry) => entry.path === "SKILL.md");

    if (!top && listing) {
      // No SKILL.md at the top: the skill folders under it, from this same tree.
      const found = findSkillFolders(entries, truncated);
      if ("why" in found) throw new SkillReadRefused(found.why);
      const folders: (ListedFolder & { skillMd: TreeFile | null })[] = found.folders.map((folder) => ({
        path: source.path === "" ? folder.path : `${source.path}/${folder.path}`,
        ...("why" in folder.checked
          ? { why: folder.checked.why, files: 0, programs: 0, skillMd: null }
          : {
              why: null,
              files: folder.checked.files.length,
              programs: folder.checked.files.filter((file) => file.program).length,
              skillMd: folder.checked.files.find((file) => file.path === "SKILL.md") ?? null,
            }),
        top: null,
      }));
      // Each top block costs a read. Without the App's sign-in none is read: sixty would use up
      // the hour GitHub allows, and the person could then read nothing. So each is read with the
      // sign-in only, never asked again without it: the first refused stops the reading, and the
      // rest are listed without their top block.
      const toRead = folders.filter((folder) => folder.skillMd !== null);
      const token = this.token;
      let refused = token === null;
      for (let at = 0; at < toRead.length && !refused; at += AT_ONCE) {
        const read = await Promise.all(toRead.slice(at, at + AT_ONCE).map((folder) => this.signedBlob(base, { ...folder.skillMd!, path: `${folder.path}/SKILL.md` }, token!)));
        read.forEach((data, i) => (toRead[at + i]!.top = data));
        refused = read.includes(null);
      }
      return {
        kind: "listing",
        source,
        commit,
        committedAt,
        found: found.found,
        folders: folders.map(({ skillMd: _skillMd, ...folder }) => folder),
        withoutToken: this.dropped || folders.some((folder) => folder.skillMd !== null && folder.top === null),
        plugin: holdsPlugin(entries),
      };
    }

    // Every limit, from the tree's sizes, before any file is fetched.
    const checked = checkSkillTree(entries, truncated);
    if ("why" in checked) throw new SkillReadRefused(checked.why);

    const files: ReadSkillFolder["files"] = [];
    for (let at = 0; at < checked.files.length; at += AT_ONCE) {
      const batch = checked.files.slice(at, at + AT_ONCE);
      const read = await Promise.all(batch.map(async (file) => ({ path: file.path, program: file.program, data: await this.blob(base, file) })));
      files.push(...read);
    }
    return { kind: "folder", source, commit, committedAt, repoLicence: pinned.repoLicence, files, withoutToken: this.dropped };
  }

  /** One file, by its blob's id: its bytes, checked to be that blob and as many as the tree said. */
  private async blob(base: string, file: { path: string; sha: string; size: number }): Promise<Uint8Array> {
    return this.blobOf(await this.must(`${base}/git/blobs/${file.sha}`), file);
  }

  /** As blob, with the sign-in given and only with it: null when GitHub refuses it. */
  private async signedBlob(base: string, file: { path: string; sha: string; size: number }, token: string): Promise<Uint8Array | null> {
    const answer = await this.ask(`${base}/git/blobs/${file.sha}`, token);
    if (answer.status === 401 || answer.status === 403 || answer.status === 404) return null;
    return this.blobOf(this.settle(answer), file);
  }

  private blobOf(body: unknown, file: { path: string; sha: string; size: number }): Uint8Array {
    const blob = asRecord(body);
    if (blob.encoding !== "base64" || typeof blob.content !== "string") throw new SkillReadRefused(IMPORT_SAID.github);
    const data = new Uint8Array(Buffer.from(blob.content.replace(/\s+/g, ""), "base64"));
    if (data.length !== file.size || gitBlobId(data) !== file.sha) {
      throw new SkillReadRefused(`${shownPath(file.path)} did not come back as GitHub listed it. Try again.`);
    }
    return data;
  }

  /** The repository's record (public first), and the commit and folder the address names. */
  private async pin(
    address: SkillAddress,
  ): Promise<{ base: string; owner: string; repo: string; repoLicence: string | null; commit: string; path: string[]; ref: string | null; refKind: RefKind | null }> {
    const repoRecord = await this.get(`/repos/${seg(address.owner)}/${seg(address.repo)}`);
    if (repoRecord === null) throw new SkillReadRefused(IMPORT_SAID.noRepo);
    const record = asRecord(repoRecord);
    // Public first: nothing else is read from a repository whose record does not say it is.
    if (record.private !== false || (record.visibility !== undefined && record.visibility !== "public")) {
      throw new SkillReadRefused(IMPORT_SAID.publicOnly);
    }
    // The names GitHub gives now (a renamed repository answers under its new name).
    const ownerLogin = asRecord(record.owner).login;
    const owner = typeof ownerLogin === "string" && isPlainPart(ownerLogin) ? ownerLogin : address.owner;
    const repo = typeof record.name === "string" && isPlainPart(record.name) ? record.name : address.repo;
    const base = `/repos/${seg(owner)}/${seg(repo)}`;
    const licence = asRecord(record.license);
    const repoLicence =
      typeof licence.spdx_id === "string" && licence.spdx_id !== "NOASSERTION" && licence.spdx_id !== ""
        ? licence.spdx_id
        : typeof licence.name === "string" && licence.name !== "" && licence.name !== "Other"
          ? licence.name
          : null;

    if (address.kind === "root") {
      const branch = typeof record.default_branch === "string" ? record.default_branch : "";
      const parts = branch.split("/");
      if (branch === "" || !parts.every(isPlainPart)) throw new SkillReadRefused(IMPORT_SAID.github);
      const found = await this.refsFor(base, parts);
      const exact = found.find((one) => one.name === branch && one.kind === "heads");
      if (!exact) throw new SkillReadRefused(IMPORT_SAID.github);
      return { base, owner, repo, repoLicence, commit: await this.commitOf(base, exact.sha, exact.type), path: [], ref: null, refKind: null };
    }
    const resolved = await this.resolveRef(base, address.parts, `${owner}/${repo}`);
    // A commit named by its id may be a fork's: GitHub serves it under the parent's name. It is
    // taken only when it is in the history of the repository's own default branch.
    if (resolved.byId) await this.onDefaultBranch(base, resolved.commit, record.default_branch, `${owner}/${repo}`);
    return {
      base,
      owner,
      repo,
      repoLicence,
      commit: resolved.commit,
      path: address.parts.slice(resolved.refParts),
      ref: address.parts.slice(0, resolved.refParts).join("/"),
      refKind: resolved.kind,
    };
  }

  /**
   * The commit a ref names. A ref may hold slashes (release/2): the branches and tags that start
   * with its first part are listed, and the one whose whole name the address starts with is it.
   * Two that both fit are refused, as is none; a commit's id, whole or short, is taken as one.
   */
  private async resolveRef(base: string, parts: readonly string[], repo: string): Promise<{ commit: string; refParts: number; byId: boolean; kind: RefKind }> {
    const first = parts[0]!;
    if (HEX40.test(first)) return { commit: first, refParts: 1, byId: true, kind: "commit" };
    const found = await this.refsFor(base, [first]);
    const fits = found.filter((one) => {
      const named = one.name.split("/");
      return named.length <= parts.length && named.every((part, i) => part === parts[i]);
    });
    const names = new Set(fits.map((one) => one.name));
    if (names.size > 1) {
      throw new SkillReadRefused(
        `In ${repo} the address could name more than one branch or tag (${[...names].map((name) => shownPath(name)).join(", ")}). Give the address of the folder at a commit instead.`,
      );
    }
    if (fits.length > 0) {
      // A branch and a tag of one name: GitHub's own pages take the branch.
      const one = fits.find((fit) => fit.kind === "heads") ?? fits[0]!;
      return { commit: await this.commitOf(base, one.sha, one.type), refParts: one.name.split("/").length, byId: false, kind: one.kind };
    }
    if (/^[0-9a-f]{7,39}$/.test(first)) {
      const short = await this.get(`${base}/commits/${first}`);
      const sha = short === null ? undefined : asRecord(short).sha;
      if (typeof sha === "string" && HEX40.test(sha)) return { commit: sha, refParts: 1, byId: true, kind: "commit" };
    }
    throw new SkillReadRefused(`There is no branch, tag or commit named ${shownPath(first)} in ${repo}.`);
  }

  /**
   * Refuses a commit that is not in the history of the default branch: GitHub's compare of the
   * commit against the branch's head must say nothing of the commit is missing from the branch.
   * The smallest answer: the second page of one commit, which lists none.
   */
  private async onDefaultBranch(base: string, commit: string, defaultBranch: unknown, repo: string): Promise<void> {
    const notOurs = () => new SkillReadRefused(IMPORT_SAID.notOnDefault(repo));
    const branch = typeof defaultBranch === "string" ? defaultBranch : "";
    const parts = branch.split("/");
    if (branch === "" || !parts.every(isPlainPart)) throw notOurs();
    const head = (await this.refsFor(base, parts)).find((one) => one.name === branch && one.kind === "heads");
    if (!head) throw notOurs();
    const headCommit = await this.commitOf(base, head.sha, head.type);
    if (!(await this.inHistory(base, commit, headCommit))) throw notOurs();
  }

  /**
   * Whether `commit` is in the history of `head`: GitHub's compare of the two must say nothing of
   * the commit is missing from the head. The smallest answer: the second page of one commit,
   * which lists none.
   */
  private async inHistory(base: string, commit: string, head: string): Promise<boolean> {
    const compared = await this.get(`${base}/compare/${commit}...${head}?per_page=1&page=2`);
    const answer = asRecord(compared);
    return compared !== null && answer.behind_by === 0 && (answer.status === "ahead" || answer.status === "identical");
  }

  /** The branches and tags whose name starts with these parts. */
  private async refsFor(base: string, parts: readonly string[]): Promise<{ name: string; kind: "heads" | "tags"; sha: string; type: string }[]> {
    const prefix = parts.map(seg).join("/");
    const out: { name: string; kind: "heads" | "tags"; sha: string; type: string }[] = [];
    for (const kind of ["heads", "tags"] as const) {
      const answer = await this.getAnswer(`${base}/git/matching-refs/${kind}/${prefix}?per_page=${REFS_PAGE}`);
      if (answer.more) throw new SkillReadRefused(IMPORT_SAID.tooManyRefs(base.slice("/repos/".length).split("/").map(decodeURIComponent).join("/"), parts.join("/")));
      const listed = answer.body;
      if (!Array.isArray(listed)) continue;
      for (const entry of listed.map(asRecord)) {
        const object = asRecord(entry.object);
        const full = typeof entry.ref === "string" ? entry.ref : "";
        const lead = `refs/${kind}/`;
        if (!full.startsWith(lead) || typeof object.sha !== "string" || !HEX40.test(object.sha)) continue;
        out.push({ name: full.slice(lead.length), kind, sha: object.sha, type: typeof object.type === "string" ? object.type : "commit" });
      }
    }
    return out;
  }

  /** A ref's object, as a commit: an annotated tag is followed to what it tags, a few levels at most. */
  private async commitOf(base: string, sha: string, type: string): Promise<string> {
    let at = { sha, type };
    for (let hops = 0; hops < 4; hops++) {
      if (at.type === "commit") return at.sha;
      if (at.type !== "tag") break;
      const tag = asRecord(asRecord(await this.must(`${base}/git/tags/${at.sha}`)).object);
      if (typeof tag.sha !== "string" || !HEX40.test(tag.sha) || typeof tag.type !== "string") break;
      at = { sha: tag.sha, type: tag.type };
    }
    throw new SkillReadRefused("That tag does not name a commit.");
  }

  private async must(path: string): Promise<unknown> {
    const body = await this.get(path);
    if (body === null) throw new SkillReadRefused(IMPORT_SAID.github);
    return body;
  }

  /** The JSON at a path of API_HOST. Null for a 404. Refusals in words. */
  private async get(path: string): Promise<unknown> {
    return (await this.getAnswer(path)).body;
  }

  /** As get, with whether GitHub said there is a next page. */
  private async getAnswer(path: string): Promise<{ body: unknown; more: boolean }> {
    // The sign-in this request went with: another read at the same time may drop it meanwhile,
    // and this one's refusal is still asked once without it.
    const token = this.token;
    const first = await this.ask(path, token);
    if (token !== null && (first.status === 401 || first.status === 403 || first.status === 404)) {
      // Refused with the token: once without it. If that works, the rest goes without it.
      const again = await this.ask(path, null);
      if (again.status >= 200 && again.status < 300) {
        this.token = null;
        this.dropped = true;
        return { body: again.body, more: again.more };
      }
      return { body: this.settle(again), more: false };
    }
    return { body: this.settle(first), more: first.more };
  }

  private settle(answer: Answer): unknown {
    if (answer.status >= 200 && answer.status < 300) return answer.body;
    if (answer.status === 404) return null;
    if (answer.status === 401 || answer.status === 403) throw new SkillReadRefused(IMPORT_SAID.github);
    throw new SkillReadRefused(IMPORT_SAID.github);
  }

  private async ask(path: string, token: string | null, ifNoneMatch: string | null = null): Promise<Answer> {
    let url = `${API}${path}`;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      this.asked.push(url.slice(API.length));
      const left = this.deadline - Date.now();
      if (left <= 0) throw new SkillReadRefused(IMPORT_SAID.slow);
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: "GET",
          redirect: "manual",
          headers: {
            accept: "application/vnd.github+json",
            "user-agent": "autopilot-control",
            "x-github-api-version": "2022-11-28",
            ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
            ...(ifNoneMatch !== null ? { "if-none-match": ifNoneMatch } : {}),
          },
          signal: AbortSignal.timeout(Math.min(REQUEST_MS, left)),
        });
      } catch (error) {
        throw new SkillReadRefused(error instanceof DOMException && error.name === "TimeoutError" ? IMPORT_SAID.slow : IMPORT_SAID.github);
      }
      if (response.status === 304) {
        await response.body?.cancel().catch(() => undefined);
        return { status: 304, body: null, more: false, etag: response.headers.get("etag") };
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        const next = location === null ? null : apiAddress(location, url);
        if (next === null) throw new SkillReadRefused("GitHub sent the read to another address, which Autopilot does not follow.");
        url = next;
        continue;
      }
      const limited = rateLimitEnd(response, this.now());
      if (limited !== null) {
        await response.body?.cancel().catch(() => undefined);
        throw new SkillRateRefused(limited);
      }
      const text = await boundedText(response, MAX_ANSWER_BYTES);
      let body: unknown = null;
      if (response.ok) {
        try {
          body = JSON.parse(text);
        } catch {
          throw new SkillReadRefused(IMPORT_SAID.github);
        }
      }
      return { status: response.status, body, more: /<[^>]*>\s*;\s*rel="next"/.test(response.headers.get("link") ?? ""), etag: response.headers.get("etag") };
    }
    throw new SkillReadRefused("GitHub sent the read to another address, which Autopilot does not follow.");
  }
}

/** What an address's ref named: a branch, a tag, or a commit by its id. */
type RefKind = "heads" | "tags" | "commit";

/** An answer's text, read no further than `max` bytes: more is refused in words. */
async function boundedText(response: Response, max: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel().catch(() => undefined);
    throw new SkillReadRefused(IMPORT_SAID.tooBig);
  }
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new SkillReadRefused(IMPORT_SAID.tooBig);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** A part of an API path. Every part was checked plain before; encoded all the same. */
const seg = (part: string) => encodeURIComponent(part);

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** A redirect's address, when it is API_HOST over https; else null. */
export function apiAddress(location: string, from: string): string | null {
  let url: URL;
  try {
    url = new URL(location, from);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== API_HOST || url.port !== "" || url.username !== "" || url.password !== "") return null;
  return url.toString();
}

/**
 * Minutes until GitHub takes reads again, when the answer is its rate limit (403 or 429 with no
 * reads left, or a retry-after); else null.
 */
export function rateLimitEnd(response: Response, now: number): number | null {
  if (response.status !== 403 && response.status !== 429) return null;
  const after = response.headers.get("retry-after");
  if (after !== null && /^\d{1,6}$/.test(after)) return Math.max(1, Math.ceil(Number(after) / 60));
  if (response.headers.get("x-ratelimit-remaining") !== "0") return null;
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  if (!Number.isFinite(reset) || reset <= 0) return 60;
  return Math.max(1, Math.ceil((reset * 1000 - now) / 60_000));
}

/** Git's own id of a blob: SHA-1 over its header and bytes. */
export function gitBlobId(data: Uint8Array): string {
  return createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
}
