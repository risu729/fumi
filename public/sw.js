// fumi's service worker: it shows a pushed notification and opens the page the
// notification names. It has no fetch handler and stores nothing (ADR 0013).

// Only a page on this origin can be opened. The URL parser decides, as the browser will:
// "//host" and "/\host" both name another origin.
function pageOnThisOrigin(path) {
  try {
    const url = new URL(typeof path === "string" ? path : "/", self.location.origin);
    if (url.origin === self.location.origin) return url.href;
  } catch {
    // Not a URL: open the first page.
  }
  return new URL("/", self.location.origin).href;
}

self.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data?.json() ?? {};
  } catch {
    // A push without a JSON body still shows a notification: Chrome requires one.
  }
  const title = typeof message.title === "string" ? message.title : "fumi";
  const body = typeof message.body === "string" ? message.body : "";
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: "/icon-192.png",
      data: { page: pageOnThisOrigin(message.path) },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const page = pageOnThisOrigin(event.notification.data?.page);
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
      if (open) {
        try {
          await open.navigate(page);
          return await open.focus();
        } catch {
          // A window this worker does not control yet cannot be navigated.
        }
      }
      return self.clients.openWindow(page);
    })(),
  );
});
