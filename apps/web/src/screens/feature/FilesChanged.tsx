import {
  Fragment,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { keepViewedFiles, viewedFiles } from "../../api/client";
import { useResource } from "../../api/resource";
import type { DiffFile, FeatureDetail, PullFiles } from "../../api/types";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { ExternalLink } from "../../components/ExternalLink";
import { ChevronDownIcon, ChevronRightIcon, FileIcon, FolderIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { plural } from "../../lib/format";
import { filesKey, getFeatureFiles } from "../development/api";
import { shortName } from "../development/labels";
import { LARGE_LINES, fileTree, filesOf, linesOf, numbered, squares, viewedKey, type TreeFile, type TreeNode } from "./files";
import "./files.css";

/** Where the Repositories card's links to a pull request's files lead on the page. */
export const FILES_ANCHOR = "files-changed";

/**
 * Moves the page to Files changed, and the focus with it, from a link to it. A page without the
 * card leaves the link to the browser.
 */
export function jumpToFiles(event: MouseEvent<HTMLAnchorElement>): void {
  const card = document.getElementById(FILES_ANCHOR);
  if (!card || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  card.scrollIntoView?.({ block: "start" });
  card.focus({ preventScroll: true });
}

/** A link elsewhere on the page asks Files changed to show one file's diff: its id, and a count, so asking again counts. */
interface FileAsk {
  id: string;
  n: number;
}

const FileAsks = createContext<{ ask: FileAsk | null; show: (id: string) => void } | null>(null);

/**
 * Lets links elsewhere on Feature detail show one file's diff in Files changed: the card opens
 * the file, picks it as a click in the tree does, and comes into view with the focus on it.
 */
export function FileLinks({ children }: { children: ReactNode }) {
  const [ask, setAsk] = useState<FileAsk | null>(null);
  const show = useCallback((id: string) => setAsk((was) => ({ id, n: (was?.n ?? 0) + 1 })), []);
  const value = useMemo(() => ({ ask, show }), [ask, show]);
  return <FileAsks.Provider value={value}>{children}</FileAsks.Provider>;
}

/**
 * What a link to a file's diff does when clicked (`fileId` names the file): Files changed shows
 * it. A click with a key held, or on a page without the card, is left to the browser.
 */
export function useShowFile(): (event: MouseEvent<HTMLAnchorElement>, id: string) => void {
  const asks = useContext(FileAsks);
  return useCallback(
    (event: MouseEvent<HTMLAnchorElement>, id: string) => {
      if (!asks || !document.getElementById(FILES_ANCHOR)) return;
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      asks.show(id);
    },
    [asks],
  );
}

const STATUS: Record<DiffFile["status"], { mark: string; words: string }> = {
  added: { mark: "+", words: "added" },
  modified: { mark: "±", words: "modified" },
  deleted: { mark: "−", words: "deleted" },
  renamed: { mark: "→", words: "renamed" },
};

/** GitHub's five squares beside a count of lines added and removed. */
function Squares({ add, del }: { add: number; del: number }) {
  return (
    <span className="diff-squares" aria-hidden="true">
      {squares(add, del).map((kind, i) => (
        <span key={i} className="diff-square" data-kind={kind} />
      ))}
    </span>
  );
}

function Counts({ add, del }: { add: number; del: number }) {
  return (
    <span className="diff-counts">
      <span className="diff-count" data-sign="add" aria-hidden="true">{`+${add}`}</span>
      <span className="diff-count" data-sign="del" aria-hidden="true">{`−${del}`}</span>
      <span className="visually-hidden">{`${plural(add, "line")} added, ${plural(del, "line")} removed`}</span>
      <Squares add={add} del={del} />
    </span>
  );
}

/** One file's lines, numbered before and after, with each hunk's header. */
function DiffBody({ file, pull }: { file: DiffFile; pull: PullFiles }) {
  if (file.binary) return <p className="diff-file__note">Binary file not shown.</p>;
  if (file.hunks === null) {
    return (
      <p className="diff-file__note">
        Too large to show here. <ExternalLink href={`${pull.pull.url}/files`}>See it on GitHub</ExternalLink>
      </p>
    );
  }
  if (file.hunks.length === 0) {
    return <p className="diff-file__note">{file.status === "renamed" ? "File renamed without changes." : "No lines changed."}</p>;
  }
  return (
    <div className="diff-scroll">
      <table className="diff-table">
        <caption className="visually-hidden">{`Changes to ${file.path}`}</caption>
        <tbody>
          {file.hunks.map((hunk, h) => (
            <Fragment key={h}>
              <tr className="diff-hunk">
                <td className="diff-num" />
                <td className="diff-num" />
                <td className="diff-code">{hunk.header}</td>
              </tr>
              {numbered(hunk).map((line, l) => (
                <tr key={l} className="diff-line" data-kind={line.kind}>
                  <td className="diff-num">{line.old ?? ""}</td>
                  <td className="diff-num">{line.new ?? ""}</td>
                  <td className="diff-code">
                    <span className="diff-mark">{line.kind === "note" ? "" : line.mark}</span>
                    {line.text}
                  </td>
                </tr>
              ))}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A pull request's line above its files: its name, how much it changes, and GitHub. */
function PullLine({ pull }: { pull: PullFiles }) {
  const name = `${shortName(pull.pull.repo)} #${pull.pull.number}`;
  const files = pull.files ?? pull.changed?.length ?? null;
  return (
    <div className="diff-pull">
      <span className="diff-pull__name">{name}</span>
      {files !== null && <span className="caption">{plural(files, "file")}</span>}
      {pull.additions !== null && pull.deletions !== null && <Counts add={pull.additions} del={pull.deletions} />}
      <ExternalLink href={`${pull.pull.url}/files`}>Open on GitHub</ExternalLink>
    </div>
  );
}

/** What is not shown of a pull request's changes, and why. */
function PullMissing({ pull }: { pull: PullFiles }) {
  if (pull.changed !== null) {
    return pull.tooLarge ? (
      <p className="diff-pull__note">Some files are too large to show here: they say so below. GitHub has them all.</p>
    ) : null;
  }
  return (
    <p className="diff-pull__note">
      {pull.tooLarge
        ? "GitHub does not give this pull request's changes: they are too large for it. They are on GitHub."
        : "GitHub did not give this pull request's changes. They are on GitHub."}
    </p>
  );
}

function TreeRows({
  nodes,
  closed,
  selected,
  onFolder,
  onFile,
}: {
  nodes: readonly TreeNode[];
  closed: ReadonlySet<string>;
  selected: string | null;
  onFolder: (id: string) => void;
  onFile: (file: TreeFile) => void;
}): ReactNode {
  return nodes.map((node) => {
    if (node.kind === "folder") {
      const open = !closed.has(node.id);
      return (
        <li key={node.id}>
          <button type="button" className="files-tree__row" data-pull={node.pull ? "" : undefined} aria-expanded={open} onClick={() => onFolder(node.id)}>
            {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
            <FolderIcon />
            <span className="files-tree__name">{node.name}</span>
          </button>
          {open && node.children.length > 0 && (
            <ul className="files-tree__list" role="list">
              <TreeRows nodes={node.children} closed={closed} selected={selected} onFolder={onFolder} onFile={onFile} />
            </ul>
          )}
        </li>
      );
    }
    const status = STATUS[node.file.status];
    return (
      <li key={node.id}>
        <button
          type="button"
          className="files-tree__row"
          aria-current={selected === node.id ? "true" : undefined}
          title={node.file.path}
          onClick={() => onFile(node)}
        >
          <span className="files-tree__spacer" aria-hidden="true" />
          <FileIcon />
          <span className="files-tree__name">{node.name}</span>
          <span className="files-tree__status" data-status={node.file.status} aria-hidden="true">
            {status.mark}
          </span>
          <span className="visually-hidden">{`, ${status.words}`}</span>
        </button>
      </li>
    );
  });
}

/** One file's diff: its header with Viewed, then its lines unless it is collapsed. */
function DiffFileView({
  node,
  open,
  viewed,
  selected,
  onToggle,
  onViewed,
}: {
  node: TreeFile;
  open: boolean;
  viewed: boolean;
  selected: boolean;
  onToggle: () => void;
  onViewed: (viewed: boolean) => void;
}) {
  const { file, pull } = node;
  return (
    <div className="diff-file" id={node.id} role="group" aria-label={file.path} data-selected={selected ? "" : undefined}>
      <div className="diff-file__head">
        <button type="button" className="diff-file__toggle" aria-expanded={open} aria-controls={`${node.id}-lines`} onClick={onToggle}>
          {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
          <span className="visually-hidden">{`${open ? "Collapse" : "Expand"} ${file.path}`}</span>
        </button>
        <span className="diff-file__path" title={file.path}>
          {file.from !== null ? `${file.from} → ${file.path}` : file.path}
        </span>
        {file.binary ? <span className="caption diff-file__binary">Binary</span> : <Counts add={file.additions} del={file.deletions} />}
        <label className="diff-file__viewed">
          <input type="checkbox" checked={viewed} aria-label={`Viewed ${file.path}`} onChange={(event) => onViewed(event.target.checked)} />
          Viewed
        </label>
      </div>
      {open && (
        <div id={`${node.id}-lines`}>
          <DiffBody file={file} pull={pull} />
        </div>
      )}
    </div>
  );
}

/** The files marked Viewed, for each pull request at its head commit, as this browser keeps them. */
type Viewed = Readonly<Record<string, ReadonlySet<string>>>;

/** The tree on the left, the diffs on the right. */
function FilesPanes({ pulls, viewed, onViewed }: { pulls: PullFiles[]; viewed: Viewed; onViewed: (node: TreeFile, on: boolean) => void }) {
  const [filter, setFilter] = useState("");
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  // The file last picked in the tree, or by a link to it. Each pick counts, so picking it again
  // goes back to it. A link's pick brings the card into view too.
  const [pick, setPick] = useState<{ id: string; n: number; link?: true } | null>(null);
  const selected = pick?.id ?? null;
  // Each file's open or closed, where the person chose it; else it follows the file.
  const [chosen, setChosen] = useState<ReadonlyMap<string, boolean>>(new Map());
  const pane = useRef<HTMLDivElement>(null);

  const tree = useMemo(() => fileTree(pulls, filter), [pulls, filter]);
  const shown = useMemo(() => filesOf(tree), [tree]);
  const isViewed = (node: TreeFile) => viewed[viewedKey(node.pull)]?.has(node.file.path) === true;
  const isOpen = (node: TreeFile) => chosen.get(node.id) ?? !(isViewed(node) || linesOf(node.file) > LARGE_LINES);

  // A link to a file: it is shown whatever the filter, open, and picked. An ask made before these
  // panes were drawn is not theirs: they are drawn afresh for a new commit.
  const asked = useContext(FileAsks)?.ask ?? null;
  const seen = useRef(asked?.n ?? 0);
  useEffect(() => {
    if (asked === null || asked.n === seen.current) return;
    seen.current = asked.n;
    setFilter("");
    setChosen((was) => new Map(was).set(asked.id, true));
    setPick((was) => ({ id: asked.id, n: (was?.n ?? 0) + 1, link: true }));
  }, [asked]);

  useEffect(() => {
    // A file picked in the tree: the diffs move to it, and the page stays where it is. Picked by
    // a link, the page moves to the card too, and the focus to the file.
    if (pick === null) return;
    const box = pane.current;
    const target = document.getElementById(pick.id);
    if (!box || !target) return;
    const top = target.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    if (typeof box.scrollTo === "function") box.scrollTo({ top });
    else box.scrollTop = top;
    if (pick.link) {
      document.getElementById(FILES_ANCHOR)?.scrollIntoView?.({ block: "start" });
      target.querySelector<HTMLElement>(".diff-file__toggle")?.focus({ preventScroll: true });
    }
  }, [pick]);

  const choose = (id: string, open: boolean) => setChosen((was) => new Map(was).set(id, open));
  const mark = (node: TreeFile, on: boolean) => {
    onViewed(node, on);
    // Viewed folds a file away, as on GitHub; taken back, it opens again.
    choose(node.id, !on);
  };
  const toggleFolder = (id: string) =>
    setClosed((was) => {
      const next = new Set(was);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const filtering = filter.trim() !== "";
  const none = pulls.every((pull) => (pull.changed ?? []).length === 0);
  return (
    <div className="files">
      <nav className="files__side" aria-label="Changed files">
        <input
          type="search"
          className="files__filter"
          placeholder="Filter files…"
          aria-label="Filter files"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        {tree.length === 0 ? (
          <p className="caption files__none">{none ? "No files to show." : "No file matches."}</p>
        ) : (
          <ul className="files-tree" role="list">
            <TreeRows nodes={tree} closed={closed} selected={selected} onFolder={toggleFolder} onFile={(node) => setPick((was) => ({ id: node.id, n: (was?.n ?? 0) + 1 }))} />
          </ul>
        )}
      </nav>
      <div className="files__diffs" ref={pane} role="region" tabIndex={0} aria-label="Diffs">
        {pulls.map((pull) => {
          const files = shown.filter((node) => node.pull === pull);
          if (filtering && files.length === 0) return null;
          return (
            <div key={viewedKey(pull)} className="diff-section" role="group" aria-label={`${shortName(pull.pull.repo)} #${pull.pull.number}`}>
              <PullLine pull={pull} />
              <PullMissing pull={pull} />
              {files.map((node) => (
                <DiffFileView
                  key={node.id}
                  node={node}
                  open={isOpen(node)}
                  viewed={isViewed(node)}
                  selected={selected === node.id}
                  onToggle={() => choose(node.id, !isOpen(node))}
                  onViewed={(on) => mark(node, on)}
                />
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** How many files are marked Viewed, and how much the pull requests change in all, in the card's header. */
function Totals({ pulls, viewed }: { pulls: readonly PullFiles[]; viewed: Viewed }) {
  const files = pulls.flatMap((pull) => pull.changed ?? []).length;
  const marked = pulls.reduce((sum, pull) => {
    const paths = viewed[viewedKey(pull)];
    return sum + (pull.changed ?? []).filter((file) => paths?.has(file.path) === true).length;
  }, 0);
  const total = (count: (pull: PullFiles) => number | null, each: (file: DiffFile) => number) =>
    pulls.reduce((sum, pull) => sum + (count(pull) ?? (pull.changed ?? []).reduce((n, file) => n + each(file), 0)), 0);
  return (
    <span className="files__totals">
      <span className="caption">{`${marked} / ${files} viewed`}</span>
      <Counts add={total((pull) => pull.additions, (file) => file.additions)} del={total((pull) => pull.deletions, (file) => file.deletions)} />
    </span>
  );
}

/** The card with its data: the files marked Viewed are read from this browser once, and kept there as they change. */
function FilesLoaded({ pulls }: { pulls: PullFiles[] }) {
  const [viewed, setViewed] = useState<Viewed>(() =>
    Object.fromEntries(pulls.map((pull) => [viewedKey(pull), new Set(viewedFiles(viewedKey(pull)))])),
  );
  const onViewed = (node: TreeFile, on: boolean) => {
    const key = viewedKey(node.pull);
    const paths = new Set(viewed[key] ?? []);
    if (on) paths.add(node.file.path);
    else paths.delete(node.file.path);
    keepViewedFiles(key, [...paths]);
    setViewed((was) => ({ ...was, [key]: paths }));
  };
  return (
    <Card title="Files changed" end={<Totals pulls={pulls} viewed={viewed} />}>
      <FilesPanes pulls={pulls} viewed={viewed} onViewed={onViewed} />
    </Card>
  );
}

/**
 * Files changed: what the ticket's pull requests change, file by file, as GitHub's Files changed
 * tab shows it, under Repositories. A head commit's changes are read once: the page's minute
 * refresh does not read them again, and a new commit does. Shown once the ticket has a pull
 * request.
 */
export function FilesChanged({ detail }: { detail: FeatureDetail }) {
  const heads = detail.repos.flatMap((row) => (row.pull ? [row.pull.headSha] : []));
  if (heads.length === 0) return null;
  return <FilesCard ticketKey={detail.key} heads={heads} />;
}

function FilesCard({ ticketKey, heads }: { ticketKey: string; heads: string[] }) {
  const files = useResource(filesKey(ticketKey, heads), (signal) => getFeatureFiles(ticketKey, signal), {
    refreshMs: 0,
    freshMs: Number.POSITIVE_INFINITY,
  });
  const data = files.data;
  return (
    <div id={FILES_ANCHOR} className="files-anchor" tabIndex={-1}>
      {data !== null ? (
        // A new head commit is other changes, with nothing in them viewed yet.
        <FilesLoaded key={heads.join(",")} pulls={data.pulls} />
      ) : (
        <Card title="Files changed">
          {files.error !== null ? (
            <Notice
              action={
                <Button variant="tertiary" size="compact" onClick={files.reload}>
                  Retry
                </Button>
              }
            >
              {`The changes could not be loaded. ${files.error}`}
            </Notice>
          ) : (
            <div className="files__loading" aria-busy="true">
              <p className="visually-hidden" role="status">
                Loading the files changed
              </p>
              <span className="skeleton" />
              <span className="skeleton" />
              <span className="skeleton" />
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
