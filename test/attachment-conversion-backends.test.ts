import { expect, it } from "vitest";
import {
  collectOcr,
  convertDocument,
  type ManagedOcr,
  remoteId,
  verifyOcr,
} from "../src/extraction/attachment-conversion-backends.ts";

// What fumi accepts from AI Search and Workers AI. The conversions themselves are in
// attachment-conversion.test.ts.

const info = { id: "item", key: "key.png", status: "completed", chunks_count: 1 };
const chunk = { id: "chunk", text: "Synthetic text", start_byte: 0, end_byte: 14 };
const page = { result: [chunk], result_info: { offset: 0, count: 1, total: 1 } };
const ocr = (item: unknown, chunks: unknown = page, settings: unknown = null) =>
  ({
    info: async () => settings,
    items: { get: () => ({ info: async () => item, chunks: async () => chunks }) },
  }) as unknown as ManagedOcr;
const collect = (item: unknown, chunks?: unknown) =>
  collectOcr(ocr(item, chunks), "item", "key.png");

it("collects the text of a completed item, and waits for one that is not", async () => {
  const collected = await collect(info);
  expect(new TextDecoder().decode(collected!.bytes)).toBe("Synthetic text");
  expect(collected!.provenance.chunks).toEqual([{ id: "chunk", start_byte: 0, end_byte: 14 }]);
  expect(await collect({ ...info, status: "queued", chunks_count: null })).toBeNull();
});

it.each([
  ["invalid_provider_response", null],
  ["provider_item_changed", { ...info, key: "other.png" }],
  ["provider_item_changed", {}],
  ["ocr_failed", { ...info, status: "error" }],
  ["output_limit", { ...info, chunks_count: 33 }],
  ["output_limit", { ...info, chunks_count: "1" }],
  ["output_limit", { ...info, chunks_count: 2 }],
  ["output_limit", info, { ...page, result: {} }],
  ["output_limit", info, { ...page, result_info: { offset: 0, count: 1, total: 2 } }],
  ["invalid_provider_response", info, { ...page, result: [null] }],
  ["invalid_provider_response", info, { ...page, result: [{ ...chunk, text: 1 }] }],
  ["invalid_provider_response", info, { ...page, result: [{ ...chunk, start_byte: 15 }] }],
])("refuses with %s an item that says %j and %j", async (code, item, chunks?) => {
  await expect(collect(item, chunks)).rejects.toMatchObject({ code });
});

it("reads an uploaded item's ID, the OCR setting and a converted document", async () => {
  expect(remoteId({ id: "item", key: "key.png" }, "key.png")).toBe("item");
  for (const value of [null, { id: "a b", key: "key.png" }, { id: "item", key: "other.png" }])
    expect(() => remoteId(value, "key.png")).toThrowError(
      expect.objectContaining({ code: "invalid_provider_response" }),
    );

  await verifyOcr(ocr(null, null, { indexing_options: { use_ocr: true } }));
  await expect(
    verifyOcr(ocr(null, null, { indexing_options: { use_ocr: "true" } })),
  ).rejects.toMatchObject({ code: "ocr_not_enabled" });

  const convert = (answer: object) =>
    convertDocument(
      { toMarkdown: async () => answer },
      new Uint8Array([1]),
      "text/csv",
      "synthetic",
    );
  const converted = { name: "fumi-synthetic.csv", format: "text", data: "a b" };
  expect(new TextDecoder().decode((await convert(converted)).bytes)).toBe("a b");
  for (const answer of [
    { ...converted, name: "other.csv" },
    { ...converted, format: "error" },
    { ...converted, data: null },
  ])
    // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
    await expect(convert(answer)).rejects.toMatchObject({ code: "document_conversion_failed" });
});
