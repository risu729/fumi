import { describe, expect, it } from "vitest";

// Where the Worker's code may live, and what may import what (AGENTS.md, "Source layout").

/** The folders of src/. Each imports only from itself and the folders above it. */
const FOLDERS = [
  "shared",
  "catalog",
  "extraction",
  "security",
  "routing",
  "mail",
  "search",
  "outbound",
  "sms",
  "push",
  "processing",
  "ingress",
  "web",
  "mcp",
  "http",
  "importers",
];

/** The Worker's entry point, which wires the folders together. Nothing in src/ imports it. */
const ENTRY = "src/index.ts";

/** Files that wait for their folder (#762). Only ever remove names. */
const NOT_YET_MOVED = new Set([
  "mail-observers.ts",
  "owner-ingress.ts",
  "plugin-offer.ts",
  "routing-auth.ts",
  "routing-config-store.ts",
  "routing-dispatch-config.ts",
  "routing-dispatch.ts",
  "routing-outcome.ts",
  "routing-owner-manifest.ts",
  "routing-owner-repin.ts",
  "routing-policy-changes.ts",
  "routing-policy.ts",
  "routing-rpc-owners.ts",
  "routing-rule-changes.ts",
  "routing-rule-sets.ts",
  "routing-rules.ts",
  "routing-runtime.ts",
  "routing.ts",
  "sign-in-offer.ts",
  "webhook-signature.ts",
]);

/** Large modules that the folders of LIGHT must never load. */
const HEAVY = [
  "@resvg/resvg-wasm",
  "@zip.js/zip.js",
  "asn1js",
  "pkijs",
  ".cloudflare/attachment-parser.js",
  "smime-roots.ts",
];
/** The code that must stay light: what answers requests, and what runs while mail arrives. */
const LIGHT = /^(?:web|src\/(?:web|mcp|ingress))\/|^src\/(?:.+\/)?[^/]+-view\.ts$/;

const sources = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>(
      ["../src/**/*.ts", "!../src/**/*.d.ts", "../web/**/*.{ts,tsx}", "!../web/routeTree.gen.ts"],
      { query: "?raw", import: "default", eager: true },
    ),
  ).map(([path, text]) => [path.slice("../".length), text]),
);

interface Import {
  /** A file of this repository from its root, or a package's specifier. */
  target: string;
  /** Loaded with the importing module: neither a type nor an `import()`. */
  loaded: boolean;
}

/** `src/mail/mail-read.ts` and `../shared/principal.ts` give `src/shared/principal.ts`. */
function resolve(from: string, specifier: string) {
  const bare = specifier.replace(/\?.*$/, "");
  return bare.startsWith(".") ? new URL(bare, `file:///${from}`).pathname.slice(1) : bare;
}

function importsOf(path: string, text: string): Import[] {
  const statements = [
    ...text.matchAll(
      /^(?:import|export)\s+(?:(type\s)?[^;"'{]*(?:\{[^}]*\})?\s*from\s+)?"([^"]+)"/gm,
    ),
  ].map(([, type, specifier = ""]) => ({
    target: resolve(path, specifier),
    // `import { type A }` counts as loaded: TypeScript keeps that statement.
    loaded: !type,
  }));
  const expressions = [...text.matchAll(/\bimport\(\s*"([^"]+)"/g)].map(([, specifier = ""]) => ({
    target: resolve(path, specifier),
    loaded: false,
  }));
  return [...statements, ...expressions];
}

const imports = new Map(
  Object.entries(sources).map(([path, text]) => [path, importsOf(path, text)] as const),
);
/** `mail` of `src/mail/mail-read.ts`, and `web` of the browser's `web/mail-bar.tsx`; null for
 * a file directly in src/. */
const folderOf = (path: string) =>
  path.startsWith("web/") ? "web" : (/^src\/([^/]+)\//.exec(path)?.[1] ?? null);

const isHeavy = (target: string) =>
  HEAVY.some(
    (name) => target === name || target.endsWith(`/${name}`) || target.startsWith(`${name}/`),
  );

/** The shortest chain of loaded imports from a file to a module that matches, or null. */
function chainTo(from: string, matches: (target: string) => boolean) {
  const chains = [[from]];
  const seen = new Set([from]);
  for (const chain of chains)
    for (const { target, loaded } of imports.get(chain.at(-1)!) ?? []) {
      if (!loaded || seen.has(target)) continue;
      seen.add(target);
      if (matches(target)) return [...chain, target].join(" -> ");
      chains.push([...chain, target]);
    }
  return null;
}

const heavyChain = (from: string) => chainTo(from, isHeavy);

/** The stages that only a mail that has just arrived goes through (#793). Reading mail
 * loads other routing files, so those are named one by one. */
const LIVE_ONLY =
  /^src\/(?:push\/.+|(?:.+\/)?(?:routing-dispatch|mail-observers|owner-ingress|mail-preview|mail-sign-in-link|mail-image-prefetch|mail-link-downloads|bimi)\.ts)$/;

describe("source layout (#762)", () => {
  it("reads the imports it checks", () => {
    expect(
      importsOf(
        "src/mail/a.ts",
        `import { b } from "../shared/b.ts";
import type { C } from "./c.ts";
import { type D, type E } from "./d.ts";
import {
  type F,
  // The caller's own; "g" says so.
  g,
} from "./f.ts";
import "./h.ts";
export * from "pkg/i";
import code from "../../.cloudflare/j.js?raw";
const k = () => import("./k.ts");
`,
      ),
    ).toEqual([
      { target: "src/shared/b.ts", loaded: true },
      { target: "src/mail/c.ts", loaded: false },
      { target: "src/mail/d.ts", loaded: true },
      { target: "src/mail/f.ts", loaded: true },
      { target: "src/mail/h.ts", loaded: true },
      { target: "pkg/i", loaded: true },
      { target: ".cloudflare/j.js", loaded: true },
      { target: "src/mail/k.ts", loaded: false },
    ]);
  });

  it("finds every file that an import names", () => {
    const missing = [...imports].flatMap(([path, targets]) =>
      targets
        .filter(
          ({ target }) =>
            /^(?:src|web)\//.test(target) &&
            !(target in sources) &&
            !/^web\/(?:routeTree\.gen|.+\.css)$/.test(target),
        )
        .map(({ target }) => `${path} -> ${target}`),
    );
    expect(missing).toEqual([]);
  });

  it("keeps every file in a folder of the list", () => {
    const stray = Object.keys(sources).filter((path) => {
      if (!path.startsWith("src/") || path === ENTRY) return false;
      const folder = folderOf(path);
      return folder ? !FOLDERS.includes(folder) : !NOT_YET_MOVED.has(path.slice("src/".length));
    });
    expect(stray).toEqual([]);
    const moved = [...NOT_YET_MOVED].filter((name) => !(`src/${name}` in sources));
    expect(moved).toEqual([]);
  });

  it("imports only from folders above its own", () => {
    const wrong = [...imports].flatMap(([path, targets]) => {
      const folder = folderOf(path);
      return targets
        .filter(({ target }) => {
          if (path === ENTRY || !target.startsWith("src/")) return false;
          if (target === ENTRY) return true;
          const other = folderOf(target);
          if (!folder || !other || folder === other) return false;
          return FOLDERS.indexOf(other) > FOLDERS.indexOf(folder);
        })
        .map(({ target }) => `${path} -> ${target}`);
    });
    expect(wrong).toEqual([]);
  });

  it("loads the bulk importers from the entry point alone (#793)", () => {
    // Also for the files not yet moved, whose imports are otherwise not checked.
    const users = [...imports].filter(
      ([path, targets]) =>
        folderOf(path) !== "importers" &&
        targets.some(({ target }) => folderOf(target) === "importers"),
    );
    expect(users.map(([path]) => path)).toEqual([ENTRY]);
  });

  it("keeps the stages of live mail out of the indexing of imported mail (#793)", () => {
    const live = (target: string) => LIVE_ONLY.test(target);
    expect(chainTo("src/processing/archive-indexing.ts", live)).toBeNull();
    expect(chainTo("src/processing/mail-processing.ts", live)).not.toBeNull();
  });

  it("keeps heavy modules out of the web client, MCP, ingress and views", () => {
    const found = [...imports.keys()].filter((path) => LIGHT.test(path)).map(heavyChain);
    expect(found.filter((chain) => chain !== null)).toEqual([]);
    // The walk does reach them from where they belong.
    expect(heavyChain(ENTRY)).not.toBeNull();
  });
});
