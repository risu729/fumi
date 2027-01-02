import { expect, it } from "vitest";
import { readBodyJson } from "../src/extraction/body-json.ts";
import { readSentEnvelope } from "../src/outbound/outbound-input.ts";

// The JSON objects that fumi keeps in R2 for a mail it received and for one it sent.

it("reads the bodies of a mail", () => {
  expect(readBodyJson('{"text":"a","html":null}')).toEqual({ text: "a", html: null });
  for (const json of ["", "{", "null", '"text"', '{"text":1,"html":null}'])
    expect(readBodyJson(json), json).toBeNull();
});

const file = {
  attachment_id: "part_0",
  sha256: "a".repeat(64),
  size: 1,
  filename: "a.txt",
  content_type: "text/plain",
  object_key: "synthetic/a",
};
const input = {
  to: ["recipient@example.invalid"],
  cc: [],
  bcc: [],
  from_address: "owner@example.invalid",
  subject: "Synthetic",
  payload: { html: "<p>a</p>", attachments: [file] },
  quote: false,
  headers: { "In-Reply-To": "<a@example.invalid>" },
};

it("reads a sent message, whatever version of fumi wrote it", () => {
  const sent = { version: "outbound-v1", input, draft: null, forward_message_id: null };
  expect(readSentEnvelope(JSON.stringify(sent))).toEqual({ input, forward_message_id: null });
  // Before forwards, nothing said which mail a message forwards.
  expect(readSentEnvelope(JSON.stringify({ input }))).toEqual({ input });
  for (const broken of [
    null,
    {},
    { input: { ...input, to: "recipient@example.invalid" } },
    { input: { ...input, payload: { html: "a" } } },
    { input: { ...input, payload: { attachments: [{ ...file, size: "1" }] } } },
    { input, forward_message_id: 1 },
  ])
    expect(readSentEnvelope(JSON.stringify(broken)), JSON.stringify(broken)).toBeNull();
});
