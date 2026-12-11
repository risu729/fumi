import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// The web client (ADR 0013): its code is in web/, and the browser calls its server
// functions under /api/web/fn. vitest.config.ts needs the same plugin to load src/.
export const start = () =>
  tanstackStart({ srcDirectory: "web", serverFns: { base: "/api/web/fn" } });

/**
 * PDF.js's data files the browser needs, by folder: which files of each to copy, with
 * their licences.
 */
const PDFJS_DATA = {
  // Japanese and other CJK text in PDFs that name a predefined CMap.
  cmaps: /\.bcmap$|^LICENSE/,
  // The 14 standard fonts, for PDFs that use one without embedding it.
  standard_fonts: /\.(?:pfb|ttf)$|^LICENSE/,
  // JPEG 2000, JBIG2 and colour profile decoders. Not quickjs-eval, which runs PDF scripts.
  wasm: /^(?:openjpeg|jbig2|qcms_bg)\.wasm$|^LICENSE_(?:PDFJS_)?(?:OPENJPEG|JBIG2|QCMS)$/,
  iccs: /\.icc$|^LICENSE/,
} as const;

/**
 * Copies PDF.js's data files into the browser's build under `assets/pdfjs-<version>/`,
 * where web/pdf.ts points PDF.js. Its worker fetches each one by name, only when a PDF
 * needs it. The version in the path keeps the long cache lifetime of `/assets/` right.
 */
function pdfjsData(): Plugin {
  return {
    name: "fumi-pdfjs-data",
    applyToEnvironment: (environment) => environment.name === "client",
    async generateBundle() {
      const root = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
      const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
        version: string;
      };
      for (const [folder, wanted] of Object.entries(PDFJS_DATA))
        // oxlint-disable-next-line no-await-in-loop -- A few folders, one after another.
        for (const name of (await readdir(join(root, folder))).filter((file) => wanted.test(file)))
          this.emitFile({
            type: "asset",
            fileName: `assets/pdfjs-${version}/${folder}/${name}`,
            // oxlint-disable-next-line no-await-in-loop -- Emitted in a stable order.
            source: await readFile(join(root, folder, name)),
          });
    },
  };
}

export default defineConfig({
  plugins: [
    cloudflare({ viteEnvironment: { name: "ssr" } }),
    start(),
    react(),
    tailwindcss(),
    pdfjsData(),
  ],
});
