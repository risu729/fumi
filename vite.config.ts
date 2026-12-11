import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The web client (ADR 0013): its code is in web/, and the browser calls its server
// functions under /api/web/fn. vitest.config.ts needs the same plugin to load src/.
export const start = () =>
  tanstackStart({ srcDirectory: "web", serverFns: { base: "/api/web/fn" } });

export default defineConfig({
  plugins: [cloudflare({ viteEnvironment: { name: "ssr" } }), start(), react(), tailwindcss()],
});
