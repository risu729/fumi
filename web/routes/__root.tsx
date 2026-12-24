/// <reference types="vite/client" />
import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import { useEffect } from "react";
import css from "../app.css?url";
import { keepSubscribed } from "../notifications.tsx";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      // A keyboard that comes up makes the page shorter, so what stands at the foot of the
      // screen, such as the choices of a filter, stays above it.
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1, interactive-widget=resizes-content",
      },
      { name: "color-scheme", content: "light dark" },
      { title: "fumi" },
    ],
    links: [
      { rel: "stylesheet", href: css },
      // Access protects the manifest too, so the browser must send the cookie for it.
      { rel: "manifest", href: "/manifest.webmanifest", crossOrigin: "use-credentials" },
      { rel: "icon", href: "/icon.svg", type: "image/svg+xml" },
    ],
  }),
  component: Root,
});

function Root() {
  // The service worker only shows notifications (public/sw.js); it stores nothing. A
  // browser that allowed notifications is subscribed again if fumi lost its subscription.
  useEffect(() => {
    void navigator.serviceWorker
      ?.register("/sw.js")
      .then(() => keepSubscribed())
      .catch(() => {});
  }, []);
  return (
    <html lang="en">
      <head>
        {/* Written here because the route's head keeps one meta tag per name. */}
        <meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff" />
        <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#17191c" />
        <HeadContent />
      </head>
      <body>
        <Outlet />
        <Scripts />
      </body>
    </html>
  );
}
