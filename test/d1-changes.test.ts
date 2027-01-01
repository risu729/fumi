import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

// What `meta.changes` of a D1 result counts, and how src/ may read it (AGENTS.md,
// "Operations and safety").

const sources = import.meta.glob<string>("../src/**/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
});

it("counts the rows a trigger writes, which SQL changes() leaves out", async () => {
  const db = env.MAIL_CATALOG;
  const results = await db.batch([
    db.prepare("CREATE TABLE changed (id INTEGER PRIMARY KEY, value INTEGER)"),
    db.prepare("CREATE TABLE marked (id INTEGER PRIMARY KEY, count INTEGER)"),
    db.prepare(`CREATE TRIGGER mark AFTER UPDATE ON changed BEGIN
      UPDATE marked SET count = count + 1 WHERE id = new.id; END`),
    db.prepare("INSERT INTO changed VALUES (1, 1)"),
    db.prepare("INSERT INTO marked VALUES (1, 0)"),
    db.prepare("UPDATE changed SET value = 2 WHERE id = 1"),
    db.prepare("SELECT changes() AS count"),
    db.prepare("UPDATE changed SET value = 2 WHERE id = 9"),
  ]);
  expect(results[5]!.meta.changes).toBe(2);
  expect(results[6]!.results).toEqual([{ count: 1 }]);
  expect(results[7]!.meta.changes).toBe(0);
});

// src/routing/ follows once the split of its dispatch file (#764) has moved these checks.
const PENDING = /^\.\.\/src\/routing\//;

it("never compares meta.changes with a number of rows", () => {
  const checked = Object.entries(sources).filter(([path]) => !PENDING.test(path));
  const compared = checked.flatMap(([path, text]) =>
    [...text.matchAll(/meta\.changes(?: \?\? 0\))? *[=!]==? *[1-9]/g)].map(
      (match) => `${path}: ${match[0]}`,
    ),
  );
  expect(compared).toEqual([]);
});
