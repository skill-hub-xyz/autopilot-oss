// Serves the built sample app and the stage from one address, so the stage may reach into the app.
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};

/** Starts the server on a free local port and returns its address and how to stop it. */
export async function serve({ site, fonts }) {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    let file;
    if (url.pathname.startsWith("/__stage/")) file = path.join(here, path.basename(url.pathname));
    else if (url.pathname.startsWith("/__fonts/")) file = fonts[path.basename(url.pathname)];
    else {
      file = path.join(site, path.normalize(url.pathname));
      // Every address of the app is the one page.
      if (!file.startsWith(site) || !existsSync(file) || statSync(file).isDirectory()) file = path.join(site, "index.html");
    }
    if (!file || !existsSync(file)) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    response.end(readFileSync(file));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  return { origin: `http://127.0.0.1:${port}`, stop: () => new Promise((done) => server.close(done)) };
}
