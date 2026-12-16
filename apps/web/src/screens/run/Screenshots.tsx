import { useState } from "react";
import { screenshotLabel } from "@autopilot/core/screens";
import type { Resource } from "../../api/resource";
import type { Screenshot, ScreenshotLinks } from "../../api/types";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { DataAge } from "../../components/DataAge";
import { Notice } from "../../components/Notice";
import { plural } from "../../lib/format";
import { isSafeHref } from "../../lib/links";

/**
 * The pictures a web run took of the pages it changed, as Claude Code saw them in a browser
 * (docs/design/README.md, Screenshots): a thumbnail of the top of each page, labelled with
 * the page and the width it was shown at, that opens the whole picture in a new tab. They come
 * from Autopilot's bucket, through addresses that work for a few minutes and are asked for
 * again before then; only a person who is signed in gets them.
 */
export function Screenshots({
  shots,
  links,
  now,
}: {
  shots: readonly Screenshot[];
  links: Resource<ScreenshotLinks>;
  /** The time. Leave it out to use the clock. */
  now?: number;
}) {
  const urls = links.data?.urls ?? [];
  return (
    <Card
      title="Screenshots"
      end={
        <>
          <span>{plural(shots.length, "picture")}</span>
          <DataAge at={links.at} failed={links.error !== null} now={now === undefined ? undefined : () => now} />
        </>
      }
    >
      <p className="run-quiet">Claude Code looked at the pages it changed in a browser. The pictures are kept for 30 days.</p>
      <ul className="run-shots">
        {shots.map((shot) => (
          <Shot key={shot.n} shot={shot} url={urls[shot.n - 1] ?? null} loading={links.data === null && links.error === null} />
        ))}
      </ul>
      {links.error !== null && (
        <Notice
          action={
            <Button variant="tertiary" size="compact" onClick={links.reload}>
              Try again
            </Button>
          }
        >
          {`The screenshots could not be loaded: ${links.error}`}
        </Notice>
      )}
    </Card>
  );
}

/** One picture: its thumbnail and label, a link to the whole picture once there is an address. */
function Shot({ shot, url, loading }: { shot: Screenshot; url: string | null; loading: boolean }) {
  // The address whose picture did not load. A new address is tried afresh.
  const [failed, setFailed] = useState<string | null>(null);
  const label = screenshotLabel(shot);
  if (!isSafeHref(url)) {
    return (
      <li className="run-shots__item">
        <span className="run-shots__missing">{loading ? "Getting the picture" : "No picture"}</span>
        <span className="run-shots__label">{label}</span>
      </li>
    );
  }
  return (
    <li className="run-shots__item">
      <a className="run-shots__open" href={url} target="_blank" rel="noopener noreferrer">
        {failed === url ? (
          <span className="run-shots__missing">The picture did not load</span>
        ) : (
          <img className="run-shots__picture" src={url} alt="" loading="lazy" onError={() => setFailed(url)} />
        )}
        <span className="run-shots__label">{label}</span>
        <span className="visually-hidden"> (opens the whole picture in a new tab)</span>
      </a>
    </li>
  );
}
