import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { posix } from "node:path";
import { parseAst } from "vite";
import { output } from "./built-worker.mjs";

// What every start of the built Worker evaluates, and what only a dynamic `import()` loads
// (docs/architecture.md#what-a-cold-start-evaluates). test/module-layout.test.ts checks the
// same on the sources; this also sees what packages import and how the build splits them.

/** Modules that a start must not evaluate, by a part of their path. */
const LAZY = [
  "/node_modules/@bufbuild/cel/",
  "/node_modules/@bufbuild/protobuf/",
  "/node_modules/@modelcontextprotocol/server/",
  "/node_modules/@resvg/resvg-wasm/",
  "/node_modules/@zip.js/zip.js/",
  "/node_modules/asn1js/",
  "/node_modules/pkijs/",
  "/node_modules/react-dom/",
  // Carries the PDF parser, which is text to the build and so no source of its own.
  "/src/extraction/attachment-conversion-pdf.ts",
  "/src/importers/gmail-takeout-import.ts",
  "/src/importers/pst-import.ts",
  "/src/security/smime-roots.ts",
];

const bundle = `${output}/bundle`;
const files = (await readdir(bundle, { recursive: true })).map((file) =>
  file.replaceAll("\\", "/"),
);
const chunks = new Map(
  await Promise.all(
    files
      .filter((file) => file.endsWith(".js"))
      .map(async (file) => {
        const code = await readFile(`${bundle}/${file}`, "utf8");
        // A chunk without a map holds no source of its own, such as a list of files.
        const { sources } = files.includes(`${file}.map`)
          ? JSON.parse(await readFile(`${bundle}/${file}.map`, "utf8"))
          : { sources: [] };
        const imports = parseAst(code).body.flatMap((node) =>
          "source" in node && node.source ? [node.source.value] : [],
        );
        const loads = imports
          .filter((name) => !name.startsWith("cloudflare:") && !name.startsWith("node:"))
          .map((name) => posix.join(posix.dirname(file), name));
        return [file, { size: Buffer.byteLength(code), sources, loads }];
      }),
  ),
);

const atStart = new Set(["index.js"]);
for (const file of atStart) {
  assert.ok(files.includes(file), `The build has no ${file} to follow`);
  for (const load of chunks.get(file)?.loads ?? []) atStart.add(load);
}

const holds = (file, part) =>
  (chunks.get(file)?.sources ?? []).some((source) => `/${source}`.includes(part));
// The walk does reach what a start needs.
assert.ok([...atStart].some((file) => holds(file, "/src/processing/mail-processing.ts")));
for (const part of LAZY) {
  const places = [...chunks.keys()].filter((file) => holds(file, part));
  // Otherwise a renamed module would pass unseen.
  assert.notEqual(places.length, 0, `No chunk of the build holds ${part}`);
  assert.deepEqual(
    places.filter((file) => atStart.has(file)),
    [],
    `${part} is evaluated by every start of the Worker: import it with import()`,
  );
}
// The logo renderer.
assert.deepEqual(
  [...atStart].filter((file) => file.endsWith(".wasm")),
  [],
);

const size = [...atStart].reduce((sum, file) => sum + (chunks.get(file)?.size ?? 0), 0);
const total = [...chunks.values()].reduce((sum, chunk) => sum + chunk.size, 0);
console.log(
  `A start of the Worker evaluates ${atStart.size} chunks, ${Math.round(size / 1000)} of ${Math.round(total / 1000)} kB.`,
);
