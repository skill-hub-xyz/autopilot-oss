/** Set by the build (vite.config.ts): the commit the page was built from. */
declare const __BUILD__: string | undefined;

/** The build this page is: the commit it was made from, or "dev" for one made by hand. */
export const BUILD: string = typeof __BUILD__ === "string" ? __BUILD__ : "dev";

/**
 * The build the host serves now: what a reload would load. The build puts a small script
 * beside the page that names it (build.js), and this loads that script afresh. A script,
 * because the page's policy lets it load its own scripts and call nothing else on its own host.
 * Null when it cannot be read, as on a host that has none.
 */
export async function servedBuild(): Promise<string | null> {
  try {
    const made = (await import(/* @vite-ignore */ `/build.js?at=${Date.now()}`)) as { build?: unknown };
    return typeof made.build === "string" && made.build !== "" ? made.build : null;
  } catch {
    return null;
  }
}
