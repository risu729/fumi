import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Miniflare } from "miniflare";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { setTimeout } from "node:timers/promises";
import { readBuiltWorker, syntheticAccess, syntheticTayori } from "./built-worker.mjs";

// Execute the built production bundle with native workerd Email/Cron events and local R2/D1.
// Miniflare simulates forwarding; this never sends SMTP or uses provisioned storage.
const { encryptedPdf, password: syntheticPdfPassword } = JSON.parse(
  await readFile(".cloudflare/attachment-fixture.json", "utf8"),
);
const config = await readBuiltWorker();
assert.ok(["forward", "archive-only"].includes(config.env.INGRESS_MODE.value));
if (config.env.INGRESS_MODE.value === "archive-only") {
  assert.equal(config.env.FORWARD_TO, undefined);
} else {
  assert.equal(config.env.FORWARD_TO.type, "secret");
}
// Exercise both runtime modes from either actual build variant.
config.env.INGRESS_MODE = { type: "text", value: "forward" };
assert.deepEqual(config.exports.MailProcessing, {
  type: "workflow",
  name: "fumi-mail-processing",
  concurrency: { limit: 25 },
  defaultRetention: { successRetention: "3 days", errorRetention: "3 days" },
});
assert.deepEqual(config.exports.MailLive, { type: "durable-object", storage: "sqlite" });
assert.deepEqual(config.exports.ReceiptRunner, { type: "durable-object", storage: "sqlite" });
assert.deepEqual(config.env.RECEIPT_RUNNER, {
  type: "durable-object",
  worker: "fumi",
  exportName: "ReceiptRunner",
});
assert.deepEqual(config.env.MAIL_LIVE, {
  type: "durable-object",
  worker: "fumi",
  exportName: "MailLive",
});
function syntheticOwnerWorker(name, entrypoint) {
  return {
    config: {
      name,
      compatibilityDate: config.compatibilityDate,
      exports: { [entrypoint]: { type: "worker" } },
      manifest: {
        mainModule: "synthetic-owner.js",
        modules: {
          "synthetic-owner.js": {
            type: "esm",
            contents: `import {WorkerEntrypoint} from "cloudflare:workers";
        class SyntheticOwner extends WorkerEntrypoint {
          async manifest() {
            const json=JSON.stringify({schemaVersion:1,pluginId:"synthetic-owner",version:"1.0.0",protocol:"fumi-offer-v1",mode:"exclusive",inputFields:["subject"],capabilities:["offer"],match:'subject == "Synthetic"'});
            const sha256=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(json))),n=>n.toString(16).padStart(2,"0")).join("");
            return {json,sha256};
          }
          async offer(request) {
            if(request.kind!=="owner"||request.input.envelope.receivedAt!==request.source.receivedAt||request.attempt.expiresAt<=Date.now())throw new Error("Invalid synthetic offer");
            return {schemaVersion:1,operationId:request.operationId,requestSha256:request.requestSha256,result:"not_applicable"};
          }
          async receipt(request) { return {...request,result:"not_found"}; }
        }
        export {SyntheticOwner as ${JSON.stringify(entrypoint)}};`,
          },
        },
      },
    },
  };
}
const rpcWorker = process.env["FUMI_ROUTING_RPC_WORKER"];
const rpcEntrypoint = process.env["FUMI_ROUTING_RPC_ENTRYPOINT"];
assert.deepEqual(config.env.TAYORI, { type: "worker", worker: "tayori" });
const workers = [{ config }, syntheticTayori(config)];
if (rpcWorker && rpcEntrypoint) {
  assert.deepEqual(config.env.ROUTING_DISPATCH_RPC, {
    type: "worker",
    worker: rpcWorker,
    exportName: rpcEntrypoint,
  });
  assert.deepEqual(config.env.ROUTING_DISPATCH_RPC_IDENTITY, {
    type: "text",
    value: JSON.stringify([rpcWorker, rpcEntrypoint]),
  });
  assert.deepEqual(config.env.ROUTING_DISPATCH_RPC_TOKEN, {
    type: "oidc-token",
    audience: `${rpcWorker}/fumi-offer-v1`,
  });
  // Only a deployed Worker can be issued tokens.
  delete config.env.ROUTING_DISPATCH_RPC_TOKEN;
  // Prove the native built binding reaches a named RPC export without contacting
  // the configured production service. This target exists only in local workerd.
  workers.push(syntheticOwnerWorker(rpcWorker, rpcEntrypoint));
} else {
  assert.equal(config.env.ROUTING_DISPATCH_RPC, undefined);
  assert.equal(config.env.ROUTING_DISPATCH_RPC_TOKEN, undefined);
}
// Named RPC owners (ADR 0014): each is bound by index, and one text binding maps refs.
const rpcOwners = JSON.parse(process.env["FUMI_ROUTING_RPC_OWNERS"] || "[]");
if (rpcOwners.length > 0) {
  assert.deepEqual(config.env.ROUTING_RPC_OWNERS, {
    type: "text",
    value: JSON.stringify(
      rpcOwners.map(({ ref, worker, entrypoint }) => ({
        ref,
        identity: JSON.stringify([worker, entrypoint]),
      })),
    ),
  });
  for (const [index, { worker, entrypoint }] of rpcOwners.entries()) {
    assert.deepEqual(config.env[`ROUTING_OWNER_RPC_${index}`], {
      type: "worker",
      worker,
      exportName: entrypoint,
    });
    assert.deepEqual(config.env[`ROUTING_OWNER_RPC_TOKEN_${index}`], {
      type: "oidc-token",
      audience: `${worker}/fumi-offer-v1`,
    });
    delete config.env[`ROUTING_OWNER_RPC_TOKEN_${index}`];
    const existing = workers.find((entry) => entry.config.name === worker);
    if (!existing) workers.push(syntheticOwnerWorker(worker, entrypoint));
    else if (!existing.config.exports[entrypoint]) {
      existing.config.exports[entrypoint] = { type: "worker" };
      existing.config.manifest.modules["synthetic-owner.js"].contents +=
        `\nexport {SyntheticOwner as ${JSON.stringify(entrypoint)}};`;
    }
  }
} else {
  assert.equal(config.env.ROUTING_RPC_OWNERS, undefined);
  assert.equal(config.env.ROUTING_OWNER_RPC_0, undefined);
  assert.equal(config.env.ROUTING_OWNER_RPC_TOKEN_0, undefined);
}
config.env.FORWARD_TO = { type: "text", value: "synthetic-forward@gmail.com" };
config.env.PDF_LOADER = { type: "worker-loader" };
const pdfBytes = Uint8Array.from(atob(encryptedPdf), (c) => c.charCodeAt(0));
const pdfHash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", pdfBytes)), (n) =>
  n.toString(16).padStart(2, "0"),
).join("");
config.env.ATTACHMENT_CONVERSION_CONFIG = {
  type: "text",
  value: JSON.stringify({
    version: 1,
    enabled: true,
    revision: "synthetic-native-pdf",
    maxCalls: 1,
    documents: false,
    ocr: false,
    zip: false,
    pdf: true,
  }),
};
config.env.ATTACHMENT_PASSWORDS = {
  type: "text",
  value: JSON.stringify({ [pdfHash]: [syntheticPdfPassword] }),
};
// The web client is a chunk of its own that only an HTTP request to it imports, so the
// email, queue, cron and Workflow handlers do not evaluate React or Start (ADR 0013).
const entry = config.manifest.modules["index.js"].contents;
assert.match(entry, /import\(["']\.\/assets\/web-app-[\w-]+\.js["']\)/);
assert.doesNotMatch(entry, /^import [^;]*web-app-/m);
assert.doesNotMatch(entry, /react-dom|@tanstack\/react-start/);
const runtime = new Miniflare({ workers, unsafeTriggerHandlers: true });
try {
  const raw = [
    "From: sender@example.invalid",
    "To: header@example.invalid",
    "Message-ID: <artifact@example.invalid>",
    "Subject: Native synthetic lifecycle",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="fixture"',
    "",
    "--fixture",
    "Content-Type: text/plain",
    "",
    "Synthetic body",
    "--fixture",
    "Content-Type: application/octet-stream",
    'Content-Disposition: attachment; filename="fixture.bin"',
    "Content-Transfer-Encoding: base64",
    "",
    "AAECA//+/Q==",
    "--fixture--",
    "",
  ].join("\r\n");
  const response = await runtime.dispatchFetch(
    "http://localhost/cdn-cgi/local/email?from=envelope@example.invalid&to=bcc@example.invalid&format=json",
    { method: "POST", body: raw },
  );
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.outcome, "ok");
  assert.equal(result.forwards.length, 1);
  assert.equal(result.forwards[0].recipient, "synthetic-forward@gmail.com");
  const bucket = await runtime.getR2Bucket("MAIL_ARCHIVE");
  const objects = (await bucket.list()).objects;
  assert.equal(objects.length, 2);
  const stored = await bucket.get(objects.find((object) => object.key.endsWith("/raw.eml")).key);
  assert.deepEqual(new Uint8Array(await stored.arrayBuffer()), new TextEncoder().encode(raw));
  const receiptObject = await bucket.get(
    objects.find((object) => object.key.endsWith("/receipt.json")).key,
  );
  const receipt = await receiptObject.json();
  assert.equal(receipt.archive.status, "stored");
  // A stored original's receipt does not wait for the forward (v5); the forward itself
  // still happened (result.forwards above).
  assert.equal(receipt.schemaVersion, 5);
  assert.deepEqual(receipt.forward, { status: "skipped", reason: "not_awaited" });
  assert.ok(
    result.forwards[0].headers.some(
      ([name, value]) => name.toLowerCase() === "x-fumi-ingest-id" && value === receipt.ingestId,
    ),
  );
  assert.deepEqual(receipt.envelope, {
    from: "envelope@example.invalid",
    to: "bcc@example.invalid",
  });
  // Email delivery above succeeds even before the catalog schema exists.
  const catalog = await runtime.getD1Database("MAIL_CATALOG");
  const migrations = await readD1Migrations("migrations");
  for (const migration of migrations) {
    // oxlint-disable-next-line no-await-in-loop -- Migrations must run in order.
    await catalog.batch(migration.queries.map((query) => catalog.prepare(query)));
  }
  const scan = await runtime.dispatchFetch(
    "http://localhost/cdn-cgi/local/scheduled?cron=*/5%20*%20*%20*%20*&format=json",
  );
  const scanResult = await scan.json();
  assert.equal(scan.status, 200, JSON.stringify(scanResult));
  assert.equal(scanResult.outcome, "ok");
  const rows = await catalog.prepare("SELECT COUNT(*) AS count FROM archive_sources").first();
  assert.equal(rows.count, 1);
  const bindings = await runtime.getBindings();
  if (rpcWorker && rpcEntrypoint) {
    const identity = {
      schemaVersion: 1,
      operationId: "a".repeat(64),
      requestSha256: "b".repeat(64),
    };
    const receivedAt = "2026-01-01T00:00:00.000Z";
    const ownerRequest = {
      ...identity,
      kind: "owner",
      pluginId: "synthetic-owner",
      manifestVersion: "1.0.0",
      manifestSha256: "c".repeat(64),
      attempt: { generation: 1, expiresAt: Date.now() + 5000 },
      source: { eventId: "d".repeat(64), rawSha256: "e".repeat(64), receivedAt },
      input: {
        subject: "Synthetic",
        envelope: { from: "sender@example.invalid", to: "receiver@example.invalid", receivedAt },
        text: "No authentication code in this fixture",
      },
    };
    // Miniflare's Node bridge returns RPC object proxies; await individual fields.
    const receiptValue = async (value) => ({
      schemaVersion: await value.schemaVersion,
      operationId: await value.operationId,
      requestSha256: await value.requestSha256,
      result: await value.result,
    });
    assert.deepEqual(await receiptValue(await bindings.ROUTING_DISPATCH_RPC.offer(ownerRequest)), {
      ...identity,
      result: "not_applicable",
    });
    assert.deepEqual(await receiptValue(await bindings.ROUTING_DISPATCH_RPC.receipt(identity)), {
      ...identity,
      result: "not_found",
    });
    const publication = await bindings.ROUTING_DISPATCH_RPC.manifest();
    const publicationJson = await publication.json;
    const actualSha256 = Array.from(
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(publicationJson)),
      ),
      (n) => n.toString(16).padStart(2, "0"),
    ).join("");
    assert.equal(await publication.sha256, actualSha256);
  }
  for (const index of rpcOwners.keys()) {
    // oxlint-disable-next-line no-await-in-loop -- Each named binding is checked on its own.
    const publication = await bindings[`ROUTING_OWNER_RPC_${index}`].manifest();
    // oxlint-disable-next-line no-await-in-loop -- Read the proxied field.
    assert.match(await publication.json, /"pluginId":"synthetic-owner"/);
  }
  async function waitForProcessing(rawKey) {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      // oxlint-disable-next-line no-await-in-loop -- Poll the real local Workflow with a deadline.
      const job = await catalog
        .prepare("SELECT * FROM processing_jobs WHERE raw_key = ?")
        .bind(rawKey)
        .first();
      if (job?.state === "failed") assert.fail(`Workflow failed: ${job.failure_code}`);
      if (job?.state === "complete") {
        // oxlint-disable-next-line no-await-in-loop -- Confirm the managed engine also reached completion.
        const instance = await bindings.MAIL_PROCESSING.get(job.instance_id);
        // oxlint-disable-next-line no-await-in-loop -- Confirm engine state after ledger persistence.
        if ((await instance.status()).status === "complete") return;
      }
      // oxlint-disable-next-line no-await-in-loop -- Bounded local runtime polling.
      await setTimeout(50);
    }
    assert.fail("Workflow did not complete before deadline");
  }
  await waitForProcessing(receipt.archive.key);
  // An open list hears of a new mail from the Workflow's steps (ADR 0026).
  const lists = await runtime.getDurableObjectNamespace("MAIL_LIVE");
  const connection = await lists.get(lists.idFromName("lists")).fetch("http://localhost/", {
    headers: { Upgrade: "websocket", "x-fumi-expires-at": String(Date.now() + 600_000) },
  });
  assert.equal(connection.status, 101);
  const notices = [];
  connection.webSocket.addEventListener("message", (event) => notices.push(event.data));
  connection.webSocket.accept();
  const immediate = await runtime.dispatchFetch(
    "http://localhost/cdn-cgi/local/email?from=envelope@example.invalid&to=bcc@example.invalid&format=json",
    { method: "POST", body: raw },
  );
  assert.equal(immediate.status, 200);
  assert.equal((await immediate.json()).outcome, "ok");
  const second = (await bucket.list()).objects.find(
    (object) => object.key.endsWith("/raw.eml") && object.key !== receipt.archive.key,
  );
  assert.ok(second);
  await waitForProcessing(second.key);
  // The index, extraction, preview, sign-in link, routing, identity and logo steps. All
  // are sent by the time the Workflow is complete, but the connection reaches this process
  // on its own, so the last ones can arrive after that was seen.
  const noticeDeadline = Date.now() + 10_000;
  // oxlint-disable-next-line no-await-in-loop -- Bounded local runtime polling.
  while (notices.length < 7 && Date.now() < noticeDeadline) await setTimeout(50);
  assert.ok(notices.length >= 7, `${notices.length} notices`);
  assert.deepEqual(new Set(notices), new Set(["changed"]));
  connection.webSocket.close();
  const extraction = await catalog
    .prepare("SELECT * FROM mail_extractions WHERE raw_key = ? AND extractor_version = 'mime-v1'")
    .bind(second.key)
    .first();
  assert.equal(extraction.status, "complete");
  assert.equal(extraction.attachment_count, 1);
  assert.equal(JSON.parse(extraction.metadata_json).messageId, "<artifact@example.invalid>");
  const body = await bucket.get(extraction.body_json_key);
  assert.match((await body.json()).text, /Synthetic body/);
  const [attachment] = JSON.parse(extraction.attachments_json);
  const attachmentObject = await bucket.get(attachment.key);
  assert.deepEqual(
    new Uint8Array(await attachmentObject.arrayBuffer()),
    new Uint8Array([0, 1, 2, 3, 255, 254, 253]),
  );
  // Derivatives do not replace or rewrite the original source.
  assert.deepEqual(
    new Uint8Array(await (await bucket.get(second.key)).arrayBuffer()),
    new TextEncoder().encode(raw),
  );
  assert.equal(
    (await catalog.prepare("SELECT COUNT(*) AS count FROM archive_sources").first()).count,
    2,
  );
  assert.equal((await catalog.prepare("SELECT pass FROM archive_scan").first()).pass, 1);
  const eventsBeforeScan = await catalog
    .prepare("SELECT COUNT(*) AS count FROM mail_events")
    .first();
  const searchScan = await runtime.dispatchFetch(
    "http://localhost/cdn-cgi/local/scheduled?cron=*/5%20*%20*%20*&format=json",
  );
  assert.equal(searchScan.status, 200);
  assert.equal((await searchScan.json()).outcome, "ok");
  assert.equal(
    (
      await catalog
        .prepare("SELECT COUNT(*) AS count FROM mail_search_documents WHERE status='ready'")
        .first()
    ).count,
    2,
  );
  const contentMatches = await catalog
    .prepare("SELECT COUNT(*) AS count FROM mail_search_fts WHERE mail_search_fts MATCH ?")
    .bind('"Synthetic body"')
    .first();
  assert.equal(contentMatches.count, 2);
  assert.deepEqual(
    await catalog.prepare("SELECT COUNT(*) AS count FROM mail_events").first(),
    eventsBeforeScan,
  );
  // A disabled private artifact still records its control generation. This proves
  // the post-MIME Workflow hook runs before Cron without creating any external call.
  // Stored as the D1 rule set dispatch reads (ADR 0020).
  await catalog
    .prepare(
      `INSERT INTO routing_rule_sets(id,created_at,created_by,operation,enabled,generation,fallback,
       notify_received_after,destination_id,destination_kind,destination_service_ref,destination_timeout_ms)
       VALUES(1,0,'synthetic','import',0,1,'unresolved','2026-01-01T00:00:00.000Z','synthetic','rpc','default',5000)`,
    )
    .run();
  assert.equal(
    (await catalog.prepare("SELECT COUNT(*) count FROM routing_dispatch_control").first()).count,
    0,
  );
  const pdfMail = `From: sender@example.invalid\r\nTo: header@example.invalid\r\nMessage-ID: <synthetic-pdf@example.invalid>\r\nSubject: Synthetic native encrypted PDF\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="locked"\r\n\r\n--locked\r\nContent-Type: text/plain\r\n\r\nEncrypted fixture attached.\r\n--locked\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename="synthetic.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\n${encryptedPdf.match(/.{1,76}/g).join("\r\n")}\r\n--locked--\r\n`;
  const pdfIngest = await runtime.dispatchFetch(
    "http://localhost/cdn-cgi/local/email?from=envelope@example.invalid&to=bcc@example.invalid&format=json",
    { method: "POST", body: pdfMail },
  );
  assert.equal(pdfIngest.status, 200);
  assert.equal((await pdfIngest.json()).outcome, "ok");
  const pdfSource = (await bucket.list()).objects.find(
    (object) =>
      object.key.endsWith("/raw.eml") &&
      object.key !== receipt.archive.key &&
      object.key !== second.key,
  );
  assert.ok(pdfSource);
  await waitForProcessing(pdfSource.key);
  assert.deepEqual(
    await catalog
      .prepare("SELECT revision,generation,accepting FROM routing_dispatch_control")
      .first(),
    { revision: 1, generation: 1, accepting: 0 },
  );
  assert.equal(
    (await catalog.prepare("SELECT COUNT(*) count FROM routing_dispatch_outbox").first()).count,
    0,
  );
  const pdfEvents = await catalog.prepare("SELECT COUNT(*) count FROM mail_events").first();
  const pdfScan = await runtime.dispatchFetch(
    "http://localhost/cdn-cgi/local/scheduled?cron=*/5%20*%20*%20*&format=json",
  );
  const pdfScanResult = await pdfScan.json();
  assert.equal(pdfScan.status, 200, JSON.stringify(pdfScanResult));
  assert.equal(pdfScanResult.outcome, "ok");
  const converted = await catalog
    .prepare("SELECT * FROM attachment_conversions WHERE raw_key=?")
    .bind(pdfSource.key)
    .first();
  assert.equal(converted.state, "complete");
  assert.equal(converted.representation, "local_decrypted_pdf");
  assert.equal(converted.source_sha256, pdfHash);
  const clearPdf = new Uint8Array(await (await bucket.get(converted.result_key)).arrayBuffer());
  const clearHash = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", clearPdf)),
    (n) => n.toString(16).padStart(2, "0"),
  ).join("");
  assert.equal(clearHash, converted.result_sha256);
  assert.equal(new TextDecoder().decode(clearPdf).includes("/Encrypt"), false);
  assert.deepEqual(
    new Uint8Array(await (await bucket.get(pdfSource.key)).arrayBuffer()),
    new TextEncoder().encode(pdfMail),
  );
  assert.equal(
    (await catalog.prepare("SELECT COUNT(*) count FROM attachment_conversion_calls").first()).count,
    0,
  );
  assert.deepEqual(
    await catalog.prepare("SELECT COUNT(*) count FROM mail_events").first(),
    pdfEvents,
  );
  console.log(
    "Native Email/Cron/Workflow events, MIME, search, isolated encrypted PDF, R2/D1 and built artifact: passed",
  );
} finally {
  await runtime.dispose();
}

// Exercise the same production bundle with no forwarding credential. This local
// runtime has its own storage; no deployed bindings or SMTP are contacted.
const standaloneConfig = structuredClone(config);
standaloneConfig.env.INGRESS_MODE = { type: "text", value: "archive-only" };
delete standaloneConfig.env.FORWARD_TO;
const standaloneRuntime = new Miniflare({
  workers: [{ config: standaloneConfig }, ...workers.slice(1)],
  unsafeTriggerHandlers: true,
});
try {
  const raw =
    "From: sender@example.invalid\r\nTo: archive@example.invalid\r\nMessage-ID: <standalone@example.invalid>\r\nSubject: Standalone\r\n\r\nSynthetic standalone body\r\n";
  const url =
    "http://localhost/cdn-cgi/local/email?from=sender@example.invalid&to=archive@example.invalid&format=json";
  const response = await standaloneRuntime.dispatchFetch(url, { method: "POST", body: raw });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.outcome, "ok");
  assert.equal(result.forwards.length, 0);
  const bucket = await standaloneRuntime.getR2Bucket("MAIL_ARCHIVE");
  const objects = (await bucket.list()).objects;
  assert.equal(objects.length, 2);
  const receipt = await (
    await bucket.get(objects.find((object) => object.key.endsWith("/receipt.json")).key)
  ).json();
  assert.equal(receipt.schemaVersion, 2);
  assert.deepEqual(receipt.forward, { status: "skipped", reason: "archive_only" });
  assert.equal(await (await bucket.get(receipt.archive.key)).text(), raw);
  const catalog = await standaloneRuntime.getD1Database("MAIL_CATALOG");
  for (const migration of await readD1Migrations("migrations")) {
    // oxlint-disable-next-line no-await-in-loop -- Migrations must run in order.
    await catalog.batch(migration.queries.map((query) => catalog.prepare(query)));
  }
  const scan = await standaloneRuntime.dispatchFetch(
    "http://localhost/cdn-cgi/local/scheduled?cron=*/5%20*%20*%20*%20*&format=json",
  );
  assert.equal((await scan.json()).outcome, "ok");
  assert.deepEqual(
    await catalog
      .prepare("SELECT raw_state,forward_status,receipt_state,notify_events FROM archive_sources")
      .first(),
    {
      raw_state: "present",
      forward_status: "skipped",
      receipt_state: "valid",
      notify_events: 1,
    },
  );
  // An unavailable raw archive must reach the native rejection path, never a
  // successful no-op or an accidental forwarding fallback.
  delete standaloneConfig.env.MAIL_ARCHIVE;
  await standaloneRuntime.setOptions({
    workers: [{ config: standaloneConfig }, ...workers.slice(1)],
    unsafeTriggerHandlers: true,
  });
  const rejected = await standaloneRuntime.dispatchFetch(url, { method: "POST", body: raw });
  const rejection = await rejected.json();
  assert.equal(rejection.forwards.length, 0);
  assert.equal(rejection.rejectReason, "Message could not be stored");
  console.log("Native standalone Email capture, catalog recovery and rejection: passed");
} finally {
  await standaloneRuntime.dispose();
}

// The web client from the same production bundle (ADR 0013): the page and its files only
// with a valid Access JWT, the files the page names present in the build, and a server
// function only for a script's same-origin call.
const webConfig = structuredClone(config);
const access = await syntheticAccess(webConfig, {
  "user:synthetic": { scopes: ["mail:read"], fromAddresses: [] },
});
const webRuntime = new Miniflare({
  workers: [
    { config: webConfig, dev: { outboundService: access.outboundService } },
    syntheticTayori(webConfig),
  ],
});
try {
  const jwt = await access.token("synthetic");
  // The mail list reads the catalog: one live mail with its extraction and preview.
  const catalog = await webRuntime.getD1Database("MAIL_CATALOG");
  for (const migration of await readD1Migrations("migrations")) {
    // oxlint-disable-next-line no-await-in-loop -- Migrations must run in order.
    await catalog.batch(migration.queries.map((query) => catalog.prepare(query)));
  }
  const rawKey = "ingest/2026-12-11/synthetic-web/raw.eml";
  await catalog.batch([
    catalog
      .prepare(
        `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision)
         VALUES('email_routing','ingress-v1','synthetic-web',?1,?1||'.receipt','2026-12-11T03:00:00.000Z','present','missing',?2,0,0)`,
      )
      .bind(rawKey, "a".repeat(64)),
    catalog
      .prepare(
        `INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,attachment_count,body_json_key,manifest_key,updated_at)
         VALUES(?1,'mime-v1',?2,1,'synthetic-web','complete',?3,'[]',0,'synthetic/body-json','synthetic/manifest/web',0)`,
      )
      .bind(
        rawKey,
        "a".repeat(64),
        JSON.stringify({
          subject: "Synthetic <b>subject</b>",
          from: { name: "Synthetic Sender", address: "sender@example.invalid" },
          to: [{ name: "", address: "service@example.invalid" }],
        }),
      ),
    catalog
      .prepare(
        "INSERT INTO mail_previews(raw_key,manifest_key,extractor_version,preview,updated_at) VALUES(?,'synthetic/manifest/web',1,'Synthetic preview text.',0)",
      )
      .bind(rawKey),
    // The routing dispatch left this mail out on the classifier's answer.
    catalog
      .prepare(
        `INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,state,failure_code,updated_at)
         VALUES(?,?,0,1,'ignored','model_policy_exclusion',0)`,
      )
      .bind(rawKey, "a".repeat(64)),
  ]);
  const get = (path, headers = {}) =>
    webRuntime.dispatchFetch(access.origin + path, { headers, redirect: "manual" });
  const signedIn = (path, headers = {}) =>
    get(path, { "cf-access-jwt-assertion": jwt, ...headers });
  await Promise.all(
    ["/", "/mail", "/settings", "/sw.js", "/manifest.webmanifest", "/assets/missing.js"].map(
      async (path) => {
        const anonymous = await get(path);
        assert.equal(anonymous.status, 401, path);
        assert.deepEqual(await anonymous.json(), { error: { code: "authentication_required" } });
      },
    ),
  );
  // The home page is To do; every mail is listed on All mail.
  const home = await signedIn("/");
  const homeHtml = await home.text();
  assert.equal(home.status, 200, homeHtml);
  assert.equal(home.headers.get("cache-control"), "no-store");
  assert.ok(homeHtml.includes(">To do</h1>"), homeHtml);
  const homeNonce = /script-src 'nonce-([A-Za-z0-9+/=]{24})' 'strict-dynamic'/.exec(
    home.headers.get("content-security-policy"),
  )?.[1];
  assert.ok(homeNonce);
  const homeScripts = homeHtml.match(/<script\b[^>]*>/gi);
  assert.ok(homeScripts.every((script) => script.includes(`nonce="${homeNonce}"`)));
  const page = await signedIn("/mail");
  const html = await page.text();
  assert.equal(page.status, 200, html);
  assert.equal(page.headers.get("cache-control"), "no-store");
  const nonce = /script-src 'nonce-([A-Za-z0-9+/=]{24})' 'strict-dynamic'/.exec(
    page.headers.get("content-security-policy"),
  )?.[1];
  assert.ok(nonce);
  // The built list query runs on D1 and the page shows the mail's text as text.
  for (const shown of [
    "Synthetic Sender",
    "Synthetic &lt;b&gt;subject&lt;/b&gt;",
    // The outcome: an icon whose words a screen reader hears before the subject.
    "Not notified · policy exclusion: ",
    'title="Not notified · policy exclusion"',
    "Synthetic preview text.",
  ])
    assert.ok(html.includes(shown), shown);
  assert.ok(!html.includes("<b>subject"));
  const settings = await signedIn("/settings");
  const settingsHtml = await settings.text();
  assert.equal(settings.status, 200, settingsHtml);
  assert.ok(settingsHtml.includes("user:synthetic"));
  // No WEB_PUSH_VAPID here.
  assert.ok(settingsHtml.includes("Notifications are not set up on the server."));
  const scripts = [...html.matchAll(/<script\b[^>]*>/gi)].map((match) => match[0]);
  assert.ok(scripts.length > 0);
  assert.ok(scripts.every((script) => script.includes(`nonce="${nonce}"`)));
  // Every file the page names is in the build and is served with a long cache lifetime.
  const named = [...html.matchAll(/["'](\/assets\/[\w.-]+\.(?:js|css))["']/g)].map(
    (match) => match[1],
  );
  assert.ok(named.some((path) => path.endsWith(".css")));
  assert.ok(named.some((path) => path.endsWith(".js")));
  await Promise.all(
    [...new Set(named)].map(async (path) => {
      const file = await signedIn(path);
      assert.equal(file.status, 200, path);
      assert.equal(file.headers.get("cache-control"), "private, max-age=31536000, immutable");
      assert.equal(file.headers.get("x-content-type-options"), "nosniff");
      await file.arrayBuffer();
    }),
  );
  await Promise.all(
    [
      ["/sw.js", "text/javascript"],
      ["/manifest.webmanifest", "application/manifest+json"],
      ["/icon-192.png", "image/png"],
      ["/icon-512.png", "image/png"],
      ["/icon-maskable-512.png", "image/png"],
      ["/badge-96.png", "image/png"],
      ["/icon.svg", "image/svg+xml"],
    ].map(async ([path, type]) => {
      const file = await signedIn(path);
      assert.equal(file.status, 200, path);
      assert.ok(file.headers.get("content-type").startsWith(type), path);
      assert.equal(file.headers.get("cache-control"), "no-cache");
      await file.arrayBuffer();
    }),
  );
  const missing = await signedIn("/assets/missing.js");
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("cache-control"), "no-store");
  await missing.arrayBuffer();
  const navigation = await signedIn("/api/web/fn/synthetic");
  assert.equal(navigation.status, 403);
  assert.deepEqual(await navigation.json(), { error: { code: "cross_site_request" } });
  // The built server function answers a script's call, and nothing else under any
  // spelling of its path: Start decodes the path before it looks the function up.
  const sources = await Promise.all(
    named.filter((path) => path.endsWith(".js")).map(async (path) => (await signedIn(path)).text()),
  );
  // The client bundle names each server function by a 64-digit id. The one that answers
  // a GET with the signed-in identity is the session function.
  const ids = [...sources.join("\n").matchAll(/["'`]([0-9a-f]{64})["'`]/g)].map(
    (match) => match[1],
  );
  const scriptCall = {
    "sec-fetch-site": "same-origin",
    "sec-fetch-dest": "empty",
    "x-requested-with": "XMLHttpRequest",
  };
  const answers = await Promise.all(
    [...new Set(ids)].map(async (candidate) => {
      const called = await signedIn(`/api/web/fn/${candidate}`, scriptCall);
      assert.equal(called.headers.get("cache-control"), "no-store", candidate);
      return { id: candidate, status: called.status, text: await called.text() };
    }),
  );
  const sessions = answers.filter(
    ({ status, text }) => status === 200 && text.includes("user:synthetic"),
  );
  assert.equal(sessions.length, 1, JSON.stringify(answers.map(({ status }) => status)));
  const [{ id }] = sessions;
  // A POST also has to name this origin: no function runs for one that does not, and a
  // function that only answers GET refuses the method.
  const posted = await Promise.all(
    [...new Set(ids)].flatMap((candidate) =>
      [{}, { origin: "null" }, { origin: "https://evil.example" }, { origin: access.origin }].map(
        async (from) => {
          const answer = await webRuntime.dispatchFetch(
            `${access.origin}/api/web/fn/${candidate}`,
            {
              method: "POST",
              headers: { "cf-access-jwt-assertion": jwt, ...scriptCall, ...from },
            },
          );
          await answer.arrayBuffer();
          return { own: from.origin === access.origin, status: answer.status };
        },
      ),
    ),
  );
  assert.ok(
    posted.every(({ own, status }) => (own ? status === 200 || status === 405 : status === 403)),
    JSON.stringify(posted),
  );
  assert.ok(posted.some(({ own, status }) => own && status === 200));
  await Promise.all(
    [`/api/web/fn/${id}`, `/%61pi/web/fn/${id}`, `/a%70i/web/fn/${id}`].flatMap((path) =>
      ["iframe", "document", "image", "empty"].map(async (dest) => {
        const answer = await signedIn(path, {
          "sec-fetch-site": "same-origin",
          "sec-fetch-dest": dest,
        });
        assert.equal(answer.status, 403, `${path} as ${dest}`);
        assert.ok(!(await answer.text()).includes("user:synthetic"), `${path} as ${dest}`);
      }),
    ),
  );
  // The assets binding and Start redirect some spellings; never to another origin.
  await Promise.all(
    ["//evil.example/", "/\\evil.example", "/%2F%2Fevil.example", "/sw.js/", "//sw.js"].map(
      async (path) => {
        const answer = await signedIn(path);
        const location = answer.headers.get("location");
        assert.ok(
          location === null || new URL(location, access.origin).origin === access.origin,
          `${path} redirects to ${location}`,
        );
        assert.notEqual(answer.headers.get("cache-control"), null, path);
        await answer.arrayBuffer();
      },
    ),
  );
  // Another spelling of a hashed file is a redirect to it, without the file's lifetime.
  const script = named.find((path) => path.endsWith(".js"));
  const respelled = await signedIn(script.replace("/assets/", "/assets//"));
  assert.equal(respelled.status, 307);
  assert.equal(respelled.headers.get("location"), script);
  assert.equal(respelled.headers.get("cache-control"), "no-cache");
  await respelled.arrayBuffer();
  console.log("Web client pages, files and server function checks on the built artifact: passed");
} finally {
  await webRuntime.dispose();
}
