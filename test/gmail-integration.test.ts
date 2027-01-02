import { env } from "cloudflare:workers";
import { applyD1Migrations, introspectWorkflowInstance } from "cloudflare:test";
import type { WorkflowStep } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { gmailIngestId, storeGmailSource } from "../src/importers/gmail-archive-store.ts";
import { readMail, readMailThread } from "../src/mail/mail-read.ts";
import { readMailResource } from "../src/mail/mail-resources.ts";
import { searchMail } from "../src/search/mail-search.ts";
import { MailProcessing } from "../src/processing/mail-processing.ts";
import {
  PIPELINE_VERSION,
  processingInstanceId,
  requestProcessing,
} from "../src/processing/processing-jobs.ts";
import { dispatchMailTool } from "../src/mcp/mcp.ts";
import { searchMailContent } from "../src/search/content-search.ts";

const reader = {
  id: "synthetic-owner",
  scopes: ["mail:read", "mail:draft", "mail:send"],
  fromAddresses: ["sender@example.invalid"],
};
const encoder = new TextEncoder();
const pendingWorkflow = {
  create: vi.fn().mockResolvedValue({ id: "synthetic-pending" }),
  createBatch: vi
    .fn()
    .mockImplementation(async ({ instances }: { instances: { id: string }[] }) => ({
      created: instances.map(({ id }) => ({ id })),
      errors: [],
    })),
  get: vi.fn().mockResolvedValue({ status: async () => ({ status: "queued" }) }),
};
async function source(id: string, labels: string[], namespace = "account-a", extract = false) {
  const raw = encoder.encode(
    "From: untrusted@example.invalid\r\nTo: untrusted-to@example.invalid\r\nMessage-ID: <claimed@example.invalid>\r\nSubject: Imported mail\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHistorical content\r\n",
  );
  const rawSha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", raw)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  const internalDate = "1700000000000";
  const day = new Date(Number(internalDate)).toISOString().slice(0, 10);
  const ingestId = await gmailIngestId(namespace, id);
  const rawKey = await storeGmailSource(
    env,
    {
      schemaVersion: "gmail-import-v1",
      accountNamespace: namespace,
      messageId: id,
      threadId: "provider-thread",
      internalDate,
      labelIds: labels,
      importedAt: new Date().toISOString(),
      rawKey: `ingest/${day}/${ingestId}/raw.eml`,
      rawSize: raw.byteLength,
      rawSha256,
    },
    raw,
  );
  await requestProcessing(
    env.MAIL_CATALOG,
    extract ? env.MAIL_PROCESSING : pendingWorkflow,
    rawKey,
  );
  const row = await env.MAIL_CATALOG.prepare(
    "SELECT s.external_id,s.raw_key FROM archive_sources s JOIN gmail_messages g ON g.raw_key=s.raw_key WHERE g.account_namespace=? AND g.message_id=?",
  )
    .bind(namespace, id)
    .first<{ external_id: string; raw_key: string }>();
  if (!row) throw new Error("Synthetic import missing");
  if (extract) {
    await using instance = await introspectWorkflowInstance(
      env.MAIL_PROCESSING,
      processingInstanceId(row.raw_key),
    );
    await instance.waitForStatus("complete");
  }
  return { id: `mail_${row.external_id}`, rawKey: row.raw_key };
}

/** Runs the processing Workflow of a mail here, and returns the names of its steps and the
 * last one's result. The step named `failing` fails. */
async function processingSteps(rawKey: string, failing?: string) {
  const names: string[] = [];
  let last: unknown;
  const step = {
    do: async (name: string, _retry: unknown, run: () => Promise<unknown>) => {
      names.push(name);
      if (name === failing) throw new Error("Synthetic outage");
      last = await run();
      return last;
    },
    sleep: async () => undefined,
  } as unknown as WorkflowStep;
  // Only the runtime can construct a Workflow entrypoint; its run needs nothing but `env`.
  const processing: MailProcessing = Object.create(MailProcessing.prototype, {
    env: { value: env },
  });
  const outcome = await processing
    .run(
      {
        payload: { rawKey, pipelineVersion: PIPELINE_VERSION, attempt: 0 },
        instanceId: processingInstanceId(rawKey),
        timestamp: new Date(),
        workflowName: "synthetic",
      },
      step,
    )
    .then(
      (result) => result,
      (error: unknown) => error,
    );
  return { names, outcome, last };
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  await env.MAIL_CATALOG.exec(
    "DELETE FROM gmail_messages; DELETE FROM mail_extractions; DELETE FROM processing_jobs; DELETE FROM archive_sources;",
  );
  const objects = await env.MAIL_ARCHIVE.list();
  if (objects.objects.length) await env.MAIL_ARCHIVE.delete(objects.objects.map((o) => o.key));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("historical Gmail retrieval integration", () => {
  it("indexes imported MIME with verifiable citations and no mail events", async () => {
    const imported = await source("combined123", ["SENT"], "account-a", true);
    // Import dispatch and Workflow indexing finish without scheduled repair.
    expect(
      await env.MAIL_CATALOG.prepare("SELECT status FROM mail_search_documents WHERE raw_key=?")
        .bind(imported.rawKey)
        .first("status"),
    ).toBe("ready");
    const found = await searchMailContent(
      env,
      reader,
      { query: "Historical content" },
      "https://mail.example.invalid",
    );
    expect(found.matches).toHaveLength(1);
    const match = found.matches[0]!;
    expect(match.message_id).toBe(imported.id);
    const response = await readMailResource(
      new Request(match.citation.file_uri!),
      env,
      reader,
      imported.id,
      "text",
    );
    const bytes = await response.arrayBuffer();
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    expect(hash).toBe(match.citation.sha256);
    expect(new TextDecoder().decode(bytes)).toContain("Historical content");
  });
  it("takes an imported mail through the indexing steps alone (#793)", async () => {
    const imported = await source("indexed123", ["INBOX"]);
    const { names, outcome, last } = await processingSteps(imported.rawKey);
    expect(outcome).toMatchObject({ status: "extracted" });
    expect(names).toEqual([
      "begin-mime-v1",
      "index-mime-v1",
      "read-attempt-v2",
      "extract-mime-v1",
      "complete-mime-v1",
      "link-replies-v1",
      "list-correspondents-v1",
      "index-content-search-v1",
      "start-enrichment-v1",
    ]);
    // Without a signature there is nothing to enrich.
    expect(last).toEqual({ status: "nothing_to_enrich" });
  });
  it("does not dispatch routing when an imported mail fails (#793)", async () => {
    const imported = await source("failed123", ["INBOX"]);
    await env.MAIL_ARCHIVE.delete(imported.rawKey);
    const { names, outcome } = await processingSteps(imported.rawKey);
    expect(outcome).toBeInstanceOf(Error);
    expect(names.at(-1)).toBe("record-mime-failure-v1");

    // Before the attempt was read, the step that would dispatch reads it itself.
    const early = await source("failed456", ["INBOX"]);
    const unread = await processingSteps(early.rawKey, "index-mime-v1");
    expect(unread.names.at(-1)).toBe("dispatch-routing-failure-v1");
    expect(unread.last).toEqual({ status: "kept" });
  });
  it("preserves SENT/custom labels, pending/blocked coverage, and binds cursors to source and labels", async () => {
    const sent = await source("sent123", ["SENT", "Label_1"]);
    const inbox = await source("inbox123", ["INBOX"]);
    const mail = await readMail(env, reader, sent.id);
    expect(mail).toMatchObject({
      label_ids: ["SENT", "Label_1"],
      extraction: { status: "pending" },
      content: null,
      provenance: {
        source_kind: "gmail",
        message_id: "sent123",
        thread_id: "provider-thread",
        internal_date: "1700000000000",
        smtp_envelope_available: false,
      },
    });
    expect(
      (
        await searchMail(env, reader, { archive_source: "gmail", label_ids: ["SENT", "Label_1"] })
      ).emails.map((m) => m.id),
    ).toEqual([sent.id]);
    expect(
      (await searchMail(env, reader, { label_ids: ["INBOX"] })).emails.map((m) => m.id),
    ).toEqual([inbox.id]);
    expect((await searchMail(env, reader, { archive_source: "email_routing" })).emails).toEqual([]);
    await env.MAIL_CATALOG.prepare(
      "INSERT INTO mail_extractions(raw_key,extractor_version,instance_id,status,failure_code,updated_at) VALUES (?,'mime-v1','synthetic-blocked','blocked','input_too_large',0)",
    )
      .bind(sent.rawKey)
      .run();
    expect(await readMail(env, reader, sent.id)).toMatchObject({
      extraction: { status: "blocked", failure_code: "input_too_large" },
      content: null,
      label_ids: ["SENT", "Label_1"],
    });
    const first = await searchMail(env, reader, { archive_source: "gmail", max_results: 1 });
    expect(first.next_page_token).not.toBeNull();
    await expect(
      searchMail(env, reader, {
        archive_source: "all",
        max_results: 1,
        next_page_token: first.next_page_token!,
      }),
    ).rejects.toMatchObject({ code: "page_query_mismatch" });
    await expect(
      searchMail(env, reader, {
        archive_source: "gmail",
        label_ids: ["INBOX"],
        next_page_token: first.next_page_token!,
      }),
    ).rejects.toMatchObject({ code: "page_query_mismatch" });
  });

  it("groups by account and provider thread even before extraction without linking claimed headers", async () => {
    const first = await source("first123", ["SENT"], "account-a", true);
    const second = await source("second123", ["INBOX"]);
    const other = await source("other123", ["SENT"], "account-b", true);
    const a = await readMail(env, reader, first.id, "minimal");
    const b = await readMail(env, reader, second.id, "minimal");
    expect(a.thread_id).toBe(b.thread_id);
    const thread = await readMailThread(
      env,
      reader,
      { message_id: second.id },
      "https://mail.example.invalid",
    );
    expect(thread.threading).toBe("gmail_account_thread_id");
    expect(new Set(thread.messages.map((m) => m.id))).toEqual(new Set([first.id, second.id]));
    expect(thread.messages.map((m) => m.id)).not.toContain(other.id);
  });

  it("keeps legacy SENT operations separate and requires explicit sender for imported replies", async () => {
    const imported = await source("sent123", ["SENT"], "account-a", true);
    const email = {
      ...env,
      EMAIL: {
        send: vi.fn(async () => ({ messageId: "synthetic-provider" })),
      } as unknown as SendEmail,
    };
    const historical = await dispatchMailTool(
      "search_emails",
      { archive_source: "gmail", label_ids: ["SENT"] },
      email,
      reader,
      "https://mail.example.invalid",
    );
    expect(historical["emails"]).toMatchObject([{ id: imported.id, label_ids: ["SENT"] }]);
    const operations = await dispatchMailTool(
      "search_emails",
      { label_ids: ["SENT"] },
      email,
      reader,
      "https://mail.example.invalid",
    );
    expect(operations["coverage"]).toMatchObject({ source: "outgoing_operations" });
    const reply = {
      to: ["recipient@example.invalid"],
      subject: "Synthetic reply",
      payload: { text: "Synthetic content" },
      reply_message_id: imported.id,
    };
    await expect(
      dispatchMailTool("preview_email", reply, email, reader, "https://mail.example.invalid"),
    ).rejects.toMatchObject({ code: "reply_sender_unavailable" });
    const preview = await dispatchMailTool(
      "preview_email",
      { ...reply, from_address: "sender@example.invalid" },
      email,
      reader,
      "https://mail.example.invalid",
    );
    expect(preview).toMatchObject({
      input: {
        from_address: "sender@example.invalid",
        reply_message_id: imported.id,
        headers: {
          "In-Reply-To": "<claimed@example.invalid>",
          References: "<claimed@example.invalid>",
        },
      },
      submitted: false,
    });
    expect(email.EMAIL.send).not.toHaveBeenCalled();
  });
});
