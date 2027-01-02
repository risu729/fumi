import * as v from "valibot";
import { expect, it } from "vitest";
import { decodePageToken, encodePageToken } from "../src/shared/page-token.ts";

const schema = v.strictObject({ before: v.number(), query: v.string() });
const position = { before: 7, query: "予約 >>>???" };
const base64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

it("writes a position that a URL can hold, and reads it back", () => {
  const token = encodePageToken(position);
  expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(decodePageToken(token, schema)).toEqual(position);
});

it("still reads a token in plain base64", () => {
  const token = base64(JSON.stringify(position));
  expect(token).toMatch(/[+/]/);
  expect(decodePageToken(token, schema)).toEqual(position);
});

it.each([
  ["no base64", "!"],
  ["no UTF-8", btoa("\xff")],
  ["no JSON", base64("{")],
  ["another shape", base64('{"before":"7","query":"x"}')],
  ["a key too many", base64('{"before":7,"query":"x","other":1}')],
  ["nothing", ""],
])("refuses a token that holds %s", (_, token) => {
  expect(decodePageToken(token, schema)).toBeNull();
});
