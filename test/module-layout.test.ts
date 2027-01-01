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
  "airport-time-zones.ts",
  "archive-repair-http.ts",
  "attachment-conversion-backends.ts",
  "attachment-conversion-io.ts",
  "attachment-conversion-pdf-worker.ts",
  "attachment-conversion-pdf.ts",
  "attachment-conversion-rfc822.ts",
  "attachment-conversion-zip.ts",
  "attachment-conversion.ts",
  "attachment-download.ts",
  "attachment-mime.ts",
  "attachment-passwords.ts",
  "attachment-upload.ts",
  "bimi-certificate.ts",
  "bimi-dns.ts",
  "bimi-logo.ts",
  "bimi-roots.ts",
  "bimi-view.ts",
  "bimi.ts",
  "code-expiry.ts",
  "content-search.ts",
  "conversion-part.ts",
  "dkim.ts",
  "expiry.ts",
  "forward-failure.ts",
  "gmail-archive-store.ts",
  "gmail-relay.ts",
  "gmail-takeout-import.ts",
  "gmail-takeout-mbox.ts",
  "gmail-takeout-workflow.ts",
  "html-text.ts",
  "http.ts",
  "iso-2022-jp.ts",
  "link-expiry.ts",
  "link-extraction.ts",
  "link-fetch.ts",
  "link-policy.ts",
  "link-selection.ts",
  "list-order.ts",
  "mail-auth.ts",
  "mail-conversation.ts",
  "mail-correspondents.ts",
  "mail-download.ts",
  "mail-handling.ts",
  "mail-health.ts",
  "mail-html.ts",
  "mail-image-map.ts",
  "mail-image-prefetch.ts",
  "mail-image.ts",
  "mail-link-downloads.ts",
  "mail-live.ts",
  "mail-observers.ts",
  "mail-outcome.ts",
  "mail-preview.ts",
  "mail-processing.ts",
  "mail-push.ts",
  "mail-read.ts",
  "mail-reply-links.ts",
  "mail-sign-in-link.ts",
  "mail-state.ts",
  "mcp-schemas.ts",
  "mcp.ts",
  "mime-extraction.ts",
  "outbound-compose.ts",
  "outbound-error.ts",
  "outbound-events.ts",
  "outbound-schedule.ts",
  "outbound.ts",
  "owner-ingress.ts",
  "plugin-offer.ts",
  "processing-jobs.ts",
  "processing-retry-http.ts",
  "pst-import-workflow.ts",
  "pst-import.ts",
  "push-types.ts",
  "receipt-runner.ts",
  "remote-image-gate.ts",
  "reservation.ts",
  "routing-admin-http.ts",
  "routing-auth.ts",
  "routing-config-store.ts",
  "routing-dispatch-config.ts",
  "routing-dispatch.ts",
  "routing-outcome.ts",
  "routing-owner-manifest.ts",
  "routing-owner-repin.ts",
  "routing-policy-changes.ts",
  "routing-policy-http.ts",
  "routing-policy.ts",
  "routing-rpc-owners.ts",
  "routing-rule-changes.ts",
  "routing-rule-sets.ts",
  "routing-rules.ts",
  "routing-runtime.ts",
  "routing.ts",
  "scheduled-reply.ts",
  "search-text.ts",
  "send-push.ts",
  "sent-body-search.ts",
  "sign-in-link-view.ts",
  "sign-in-link.ts",
  "sign-in-offer.ts",
  "smime-check.ts",
  "smime-roots.ts",
  "smime-view.ts",
  "smime.ts",
  "sms-ingest.ts",
  "sms-owner.ts",
  "sms-read.ts",
  "verification-code.ts",
  "web-app.ts",
  "web-context.ts",
  "web-mail.ts",
  "web-push.ts",
  "web-write.ts",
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

/** The shortest chain of loaded imports from a file to a heavy module, or null. */
function heavyChain(from: string) {
  const chains = [[from]];
  const seen = new Set([from]);
  for (const chain of chains)
    for (const { target, loaded } of imports.get(chain.at(-1)!) ?? []) {
      if (!loaded || seen.has(target)) continue;
      seen.add(target);
      if (
        HEAVY.some(
          (name) => target === name || target.endsWith(`/${name}`) || target.startsWith(`${name}/`),
        )
      )
        return [...chain, target].join(" -> ");
      chains.push([...chain, target]);
    }
  return null;
}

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

  it("keeps heavy modules out of the web client, MCP, ingress and views", () => {
    const found = [...imports.keys()].filter((path) => LIGHT.test(path)).map(heavyChain);
    expect(found.filter((chain) => chain !== null)).toEqual([]);
    // The walk does reach them from where they belong.
    expect(heavyChain(ENTRY)).not.toBeNull();
  });
});
