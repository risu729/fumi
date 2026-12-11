// fumi's service worker: it shows a pushed notification and opens the page the
// notification names. It has no fetch handler and stores nothing (ADR 0013).

self.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data?.json() ?? {};
  } catch {
    // A push without a JSON body still shows a notification: Chrome requires one.
  }
  const title = typeof message.title === "string" ? message.title : "fumi";
  const body = typeof message.body === "string" ? message.body : "";
  // Only a path on this origin can be opened.
  const path =
    typeof message.path === "string" && /^\/(?!\/)/.test(message.path) ? message.path : "/";
  event.waitUntil(
    self.registration.showNotification(title, { body, icon: "/icon-192.png", data: { path } }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.path ?? "/", self.location.origin);
  if (url.origin !== self.location.origin) return;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = windows.find((client) => new URL(client.url).origin === url.origin);
      if (open) {
        await open.navigate(url.href);
        return open.focus();
      }
      return self.clients.openWindow(url.href);
    })(),
  );
});
