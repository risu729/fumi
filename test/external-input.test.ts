import { expect, it } from "vitest";

// What src/ and web/ read from outside is checked with a Valibot schema (AGENTS.md, "Check
// external input with Valibot"), so JSON never gets its type from a cast.

const sources = Object.entries(
  import.meta.glob<string>(["../src/**/*.ts", "!../src/**/*.d.ts", "../web/**/*.{ts,tsx}"], {
    query: "?raw",
    import: "default",
    eager: true,
  }),
).map(([path, text]) => [path.slice("../".length), text] as const);

/** The text between the parenthesis at `open` and the one that closes it. */
function argument(text: string, open: number): string {
  let depth = 0;
  for (let at = open; at < text.length; at++) {
    if (text[at] === "(") depth++;
    else if (text[at] === ")" && --depth === 0) return text.slice(open + 1, at);
  }
  return text.slice(open + 1);
}

/** JSON that fumi wrote to D1 itself: a `*_json` column, or an offer's frozen payload. */
const OWN_COLUMN = /^(?:(?:[\w!]+\??\.)*\w+_json!?(?: \?\? "(?:\[\]|\{\})")?|payloadJson),?$/;

/** ` as Event`, ` as unknown as Event` and `.id as string`, after a read of JSON. */
const CAST = /^[\s)]*(?:\??\.\w+|\[[^\]]*\])*[\s)]*as(?!\s+unknown\b(?!\s+as\b))\s/;

/** `const event: Event = `, up to a read of JSON. */
const DECLARED =
  /\b(?:const|let)\s+[\w{}\s,]+:(?!\s*unknown\b)(?:\{[^{}]*\}|[^=;{}])+=\s*\(?(?:await\s+)?[\w.]*$/;

/** Reads of JSON whose type a cast or a declaration claims. It sees the common forms
 * only: a type that a function's signature claims, say, is for the review. */
function unchecked(text: string): string[] {
  return [...text.matchAll(/\bJSON\.parse\(|\.json(?:<[^()]*>)?\((?=\))/g)].flatMap((match) => {
    const open = match.index + match[0].length - 1;
    const read = argument(text, open);
    const claimed =
      /^\.json<(?!unknown>)/.test(match[0]) ||
      CAST.test(text.slice(open + read.length + 2)) ||
      DECLARED.test(text.slice(Math.max(0, match.index - 300), match.index));
    return claimed && !OWN_COLUMN.test(read.trim()) ? [`${match[0]}${read})`] : [];
  });
}

it("finds JSON that gets its type from a cast", () => {
  for (const text of [
    "const event = JSON.parse(body) as Event;",
    "const event = JSON.parse(await object.text()) as Event;",
    "const input = (JSON.parse(json) as { input: Mail }).input;",
    "const config = JSON.parse(env.CONFIG) as Config;",
    "const cursor = JSON.parse(\n  new TextDecoder().decode(bytes),\n) as Cursor;",
    "const event: Event = JSON.parse(body);",
    "const body = await object.json<Body>();",
    "const body = (await response.json()) as Body;",
    "const body: Body = await response.json();",
    "const event = JSON.parse(body) as unknown as Event;",
    "const id = JSON.parse(body).id as string;",
    'const id = JSON.parse(body)["id"] as string;',
    "const event: { id: string; at: number } = JSON.parse(body);",
    "const event = JSON.parse(bodyJson) as Event;",
  ])
    expect(unchecked(text), text).toHaveLength(1);
  for (const text of [
    "const value = JSON.parse(body) as unknown;",
    "const value: unknown = JSON.parse(body);",
    "const value: unknown = await object.json();",
    "const event = v.parse(eventSchema, JSON.parse(body));",
    "const answer: Response = Response.json({ ok: true });",
    "const labels = JSON.parse(row.labels_json) as string[];",
    'const files = JSON.parse(row.attachments_json ?? "[]") as File[];',
  ])
    expect(unchecked(text), text).toEqual([]);
});

it("checks JSON from outside with a schema", () => {
  expect(
    sources.flatMap(([path, text]) => unchecked(text).map((read) => `${path}: ${read}`)),
  ).toEqual([]);
});
