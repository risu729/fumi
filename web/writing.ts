import { createServerFn } from "@tanstack/react-start";
import type { DraftRevision, WriteSource, Written } from "../src/web-context.ts";
import { requestContext } from "./request-context.ts";

// The Worker checks every value (src/web-write.ts, src/outbound.ts); the validators here only
// state their types.

/** What the screen for writing starts with: empty, an answer to a mail, or a kept draft. */
export const openWriting = createServerFn({ method: "GET" })
  .validator((source: WriteSource) => source)
  .handler(({ data }) => requestContext().write.open(data));

/** Keeps what is written as a draft. */
export const saveDraft = createServerFn({ method: "POST" })
  .validator((input: { draft: DraftRevision; written: Written; lost: Written[] }) => input)
  .handler(({ data }) => requestContext().write.save(data.draft, data.written, data.lost));

export const discardDraft = createServerFn({ method: "POST" })
  .validator((input: { id: string }) => input)
  .handler(({ data }) => requestContext().write.discard(data.id));

/** Stores a file that goes with the mail; the form has it as `file`. */
export const attachFile = createServerFn({ method: "POST" })
  .validator((form: FormData) => {
    const file = form.get("file");
    if (!(file instanceof File)) throw new Error("file_required");
    return file;
  })
  .handler(({ data }) => requestContext().write.attach(data));

/** Sends a draft in a few seconds. The same `key` asked again sends nothing twice. */
export const sendWritten = createServerFn({ method: "POST" })
  .validator((input: { key: string; draft: DraftRevision }) => input)
  .handler(({ data }) => requestContext().write.send(data.key, data.draft));

export const takeSendBack = createServerFn({ method: "POST" })
  .validator((input: { operation: string }) => input)
  .handler(({ data }) => requestContext().write.takeBack(data.operation));

export const getSendOutcome = createServerFn({ method: "GET" })
  .validator((input: { operation: string }) => input)
  .handler(({ data }) => requestContext().write.outcome(data.operation));

export const getDrafts = createServerFn({ method: "GET" }).handler(() =>
  requestContext().write.drafts(),
);
