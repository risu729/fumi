import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

/** Columns from before the rule, each until a later migration drops it. */
const DROPPED_LATER = ["0043_bimi.sql: png BLOB"];

// Binary data goes in the private bucket and D1 keeps its hash or key
// (docs/archive-catalog.md#what-d1-holds, #774).
it("stores no binary data in D1", () => {
  const columns = env.TEST_MIGRATIONS.flatMap(({ name, queries }) =>
    queries
      .map((query) => query.replaceAll(/--.*$|\/\*[\s\S]*?\*\//gm, " "))
      .flatMap((query) => [...query.matchAll(/(?!AS\b)\b\w+["`\]]?\s+BLOB\b/gi)])
      .map(([column]) => `${name}: ${column}`),
  );
  expect(columns).toEqual(DROPPED_LATER);
});
