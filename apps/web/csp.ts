/**
 * The content security policy that the built page carries.
 *
 * The page keeps a person's session where its own script can read it. So the page says,
 * before anything else in it, what a browser may load into it and where it may call: its
 * own files, and the API. A script that got in from anywhere else would not run, and what
 * the page holds could be sent to no other host.
 */

const ORIGIN = /^https?:\/\/[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/;

/** Where setup's form sends the GitHub App's manifest (the web app's /setup page). */
const GITHUB = "https://github.com";

/** Where the pictures of the people who sign in are kept. */
const AVATARS = "https://avatars.githubusercontent.com";

/**
 * `apiBase` is VITE_API_BASE. Empty means the API is on the page's own host.
 *
 * `screenshots` is VITE_SCREENSHOTS_ORIGIN: Autopilot's bucket, as the addresses the API signs
 * for a run's screenshots name it, such as https://<bucket>.s3.us-east-1.amazonaws.com. Only
 * that one bucket, never S3 as a whole: anyone can put a picture in a bucket of their own.
 * Empty, the page shows no screenshots.
 */
export function contentSecurityPolicy(apiBase: string, screenshots = ""): string {
  const api = apiBase.replace(/\/+$/, "");
  // It becomes part of the policy, so it must not be able to add to it.
  if (api !== "" && !ORIGIN.test(api)) {
    throw new Error("VITE_API_BASE has to be a scheme and a host, such as https://api.example.com");
  }
  const bucket = screenshots.replace(/\/+$/, "");
  if (bucket !== "" && !(bucket.startsWith("https://") && ORIGIN.test(bucket))) {
    throw new Error("VITE_SCREENSHOTS_ORIGIN has to be https:// and a host, such as https://bucket.s3.us-east-1.amazonaws.com");
  }
  return [
    "default-src 'none'",
    "script-src 'self'",
    // The service worker that shows pushed alerts (public/alerts-sw.js).
    "worker-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    `img-src 'self' ${AVATARS}${bucket === "" ? "" : ` ${bucket}`}`,
    `connect-src ${api === "" ? "'self'" : api}`,
    "base-uri 'none'",
    // Two forms: the one that begins a sign-in goes to the API, and first-run setup's sends GitHub
    // the manifest it makes the App from. Neither goes anywhere else.
    `form-action ${api === "" ? "'self'" : api} ${GITHUB}`,
  ].join("; ");
}
