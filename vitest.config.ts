import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { start } from "./vite.config.ts";

export default defineConfig({
  plugins: [
    // src/http.ts imports the web client, which needs Start's virtual modules.
    start(),
    react(),
    cloudflareTest({
      config: "./cloudflare.config.ts",
      remoteBindings: false,
      miniflare: {
        workerLoaders: { PDF_LOADER: {} },
        // Never resolve an operator-configured remote owner during unit tests.
        // Native named-export RPC wiring is exercised by test/artifact.mjs.
        serviceBindings: {
          ROUTING_DISPATCH_RPC: async () => new Response(null, { status: 503 }),
          TAYORI: async () => new Response(null, { status: 503 }),
        },
        bindings: {
          // Production uses the binding, which has no local signer. Most tests answer for
          // Claude in place of the global fetch, which the key uses. The binding's own tests
          // (test/anthropic-federation.test.ts) name it.
          CLAUDE_CREDENTIAL: "key",
          FORWARD_TO: "synthetic-forward@gmail.com",
          ACCESS_ISSUER: "https://synthetic.cloudflareaccess.com",
          ACCESS_AUDIENCE: "synthetic-app",
          API_ORIGIN: "https://mail.example.invalid",
          MAIL_GRANTS: "{}",
          WEBHOOK_ORIGINS: "[]",
          TEST_MIGRATIONS: await readD1Migrations("migrations"),
        },
      },
    }),
  ],
  test: {
    // Start's virtual modules differ between a first and a cached run, and a cached run
    // fails to load them.
    fsModuleCache: false,
    // The build replaces this name with the plugin's serverFns.base; Vitest does not.
    env: { TSS_SERVER_FN_BASE: "/api/web/fn/" },
    include: ["test/**/*.test.ts"],
    // MIME/Gmail files allocate bounded raw buffers and isolated D1 runtimes.
    // Avoid competing file runtimes while retaining every case and its deadline: with 4
    // files at a time on a GitHub runner, a case ran past its own. CI splits the files over
    // several runners instead (--shard in .github/workflows/ci.yml).
    fileParallelism: false,
  },
});
