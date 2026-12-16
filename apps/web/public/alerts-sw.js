/*
 * Autopilot's alerts, with Autopilot open or not. The page subscribes this browser to them
 * when a person turns alerts on (src/shell/push.ts). Autopilot pushes each new thing Claude
 * asks here, encrypted for this browser alone, and this shows it on the computer. A click
 * brings Autopilot forward on the page where it is answered, or opens it there.
 *
 * It tells Autopilot's open pages each alert it showed. That is how a test alert can say the
 * browser got it: what the computer then does with it, no page can see.
 *
 * It keeps nothing and fetches nothing: it only shows what is pushed.
 */

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

/** The alert a push carries, as the server writes it (PushAlert in @autopilot/core), or null. */
function alertOf(data) {
  let alert = null;
  try {
    alert = data ? data.json() : null;
  } catch {
    return null;
  }
  if (!alert || alert.v !== 1 || typeof alert.id !== "string" || typeof alert.title !== "string") return null;
  return {
    id: alert.id,
    title: alert.title,
    body: typeof alert.body === "string" ? alert.body : "",
    // Only a page of Autopilot's own.
    path: typeof alert.path === "string" && /^\/(?!\/)/.test(alert.path) ? alert.path : "/",
  };
}

self.addEventListener("push", (event) => {
  const alert = alertOf(event.data);
  // A browser shows something for every push: one Autopilot cannot read says only to look.
  const shown = alert ?? { id: "autopilot", title: "Autopilot", body: "Claude may be waiting for you.", path: "/" };
  event.waitUntil(
    (async () => {
      await self.registration.showNotification(shown.title, {
        body: shown.body,
        // The same tag in two pushes is one alert: the second takes the first's place.
        tag: shown.id,
        icon: "/favicon.ico",
        data: { path: shown.path },
      });
      // The browser took it to show. Autopilot's open pages are told which one (onAlertShown in
      // src/shell/push.ts). Telling them never fails the push.
      try {
        const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        for (const client of windows) {
          if (new URL(client.url).origin === self.location.origin) client.postMessage({ kind: "autopilot-shown", id: shown.id });
        }
      } catch {
        // No page is told. The alert is shown all the same.
      }
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data;
  const path = data && typeof data.path === "string" ? data.path : "/";
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
      if (open) {
        // The page moves itself, without loading again (see useAskAlerts).
        open.postMessage({ kind: "autopilot-open", path });
        await open.focus();
        return;
      }
      await self.clients.openWindow(path);
    })(),
  );
});
