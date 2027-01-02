import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { deflateSync } from "node:zlib";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { Miniflare } from "miniflare";
import { chromium } from "playwright";
import { buildMailPreview } from "../src/processing/mail-preview.ts";
import { smsPreviewStatement } from "../src/sms/sms-preview.ts";
import {
  readBuiltWorker,
  syntheticAccess,
  syntheticAccessFront,
  syntheticTayori,
  syntheticVapid,
} from "./built-worker.mjs";
import { allowedAttributes, allowedElements, allowedOn, hostileMailHtml } from "./hostile-mail.mjs";

// Opens the built web client in Chromium at phone and laptop size, light and dark, with a
// synthetic Access identity. Chromium resolves the synthetic host name to Miniflare over
// local HTTPS, where a stand-in for Access adds the identity header in front of the built
// Worker. The browser sends its real Sec-Fetch-* and Origin headers, also for the service
// worker's script, and no other host is reachable. The Worker reaches only the synthetic
// Access keys and the synthetic image hosts below, which answer with a plain PNG. Fails on a script error, a Content
// Security Policy violation, a failed request or sideways scrolling, and writes the
// screenshots for a person to look at.
const screens = ".cloudflare/screens";
const sizes = {
  phone: { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true },
  laptop: { viewport: { width: 1440, height: 900 } },
};

const port = await new Promise((resolve) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port: free } = probe.address();
    probe.close(() => resolve(free));
  });
});
const config = await readBuiltWorker();
const access = await syntheticAccess(
  config,
  {
    "user:synthetic": {
      // mail:routing shows a mail page's "How fumi handled it" with the rule's expression.
      // mail:state shows the Done, Keep and Back to To do buttons on a page.
      scopes: ["mail:read", "mail:draft", "mail:send", "mail:routing", "mail:state"],
      fromAddresses: ["owner@example.invalid"],
    },
  },
  `https://mail.example.invalid:${port}`,
);
/** A PNG of one colour, as a synthetic remote image. */
function solidPng(width, height, [red, green, blue]) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    let crc = 0xffffffff;
    for (const byte of body) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const check = Buffer.alloc(4);
    check.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([length, body, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.from(Array(width).fill([red, green, blue]).flat()),
  ]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array(height).fill(row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
// What the Worker asked for besides the Access keys, in order: the remote images of mail.
const imagesFetched = [];
const imageHosts = new Set(["img.sample-sec.example.com", "evil.example"]);
const logo = solidPng(120, 28, [255, 255, 255]);
const stamp = solidPng(48, 48, [200, 30, 30]);
// An image whose sender answers only when `answerSlowImage` is called.
const slowImage = "https://img.sample-sec.example.com/slow.png";
const slowPicture = solidPng(600, 400, [90, 60, 160]);
let answerSlowImage = () => {};
const slowImageAnswer = new Promise((resolve) => {
  answerSlowImage = resolve;
});
// A photo sent as a file of no declared type, named as a PNG.
const photo = solidPng(800, 600, [40, 120, 90]);
/**
 * A synthetic PDF of two pages, each with a blue bar, a line in Helvetica (a standard font
 * PDF.js draws from its data files) and one in Japanese in a font the PDF names but does
 * not hold (drawn through a predefined CMap), padded by a comment to `total` bytes. A
 * hostile one also asks, on opening and on each page, to run script and launch a program,
 * and covers each page with a link to `javascript:`.
 */
function syntheticPdf(total, { hostile = false } = {}) {
  const page = (number) =>
    `0.1 0.3 0.6 rg 72 720 300 40 re f 0 g BT /F1 20 Tf 72 660 Td (Synthetic statement, page ${number}) Tj ET BT /F2 20 Tf 72 620 Td <53D65F155831544A66F8> Tj ET`;
  const opening = hostile
    ? " /OpenAction 11 0 R /Names << /JavaScript << /Names [(run) 11 0 R] >> >>"
    : "";
  const onPage = hostile ? " /Annots [12 0 R] /AA << /O 13 0 R >>" : "";
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R${opening} >>`,
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    ...[5, 6].map(
      (content) =>
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${content} 0 R /Resources << /Font << /F1 7 0 R /F2 8 0 R >> >>${onPage} >>`,
    ),
    ...[1, 2].map(
      (number) => `<< /Length ${page(number).length} >>\nstream\n${page(number)}\nendstream`,
    ),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiMin-W3 /Encoding /UniJIS-UCS2-H /DescendantFonts [9 0 R] >>",
    "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiMin-W3 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> /FontDescriptor 10 0 R >>",
    "<< /Type /FontDescriptor /FontName /HeiseiMin-W3 /Flags 6 /FontBBox [0 -141 1000 859] /ItalicAngle 0 /Ascent 859 /Descent -141 /CapHeight 680 /StemV 69 >>",
    ...(hostile
      ? [
          "<< /S /JavaScript /JS (app.alert(1); parent.pwnedBy = 'pdf script') >>",
          "<< /Type /Annot /Subtype /Link /Rect [0 0 595 842] /Border [0 0 0] /A << /S /URI /URI (javascript:parent.pwnedBy='pdf link') >> >>",
          "<< /S /Launch /F (calc.exe) /Next 11 0 R >>",
        ]
      : []),
  ];
  const build = (padding) => {
    let body = `%PDF-1.4\n%${" ".repeat(padding)}\n`;
    const offsets = objects.map((object, index) => {
      const at = body.length;
      body += `${index + 1} 0 obj\n${object}\nendobj\n`;
      return at;
    });
    const xref = body.length;
    body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
      .map((at) => `${String(at).padStart(10, "0")} 00000 n \n`)
      .join(
        "",
      )}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(body, "latin1");
  };
  if (total === undefined) return build(0);
  // The offsets grow by a digit at times as the padding grows: settle on the size.
  let padding = total - build(0).length;
  while (build(padding).length !== total) padding += total - build(padding).length;
  return build(padding);
}
// Where the build puts PDF.js's data files (vite.config.ts).
const { version: pdfjsVersion } = JSON.parse(
  await readFile(new URL("../node_modules/pdfjs-dist/package.json", import.meta.url), "utf8"),
);
// A synthetic PDF of 48,213 bytes, as the attachment list shows it.
const statement = syntheticPdf(48_213);
// A PDF that asks to run script, launch a program and follow `javascript:` links, and one
// that needs a password (from the synthetic fixtures of `build:attachment-fixtures`).
const hostilePdf = syntheticPdf(undefined, { hostile: true });
const lockedPdf = Buffer.from(
  JSON.parse(
    await readFile(new URL("../.cloudflare/attachment-fixture.json", import.meta.url), "utf8"),
  ).encryptedPdf,
  "base64",
);
const outboundService = {
  type: "fetcher",
  handler: (request) => {
    if (!imageHosts.has(new URL(request.url).host)) {
      if (!request.url.endsWith("/cdn-cgi/access/certs")) imagesFetched.push(request.url);
      return access.outboundService.handler(request);
    }
    imagesFetched.push(request.url);
    if (request.url === slowImage)
      return slowImageAnswer.then(
        () => new Response(slowPicture, { headers: { "Content-Type": "image/png" } }),
      );
    return new Response(logo, { headers: { "Content-Type": "image/png" } });
  },
};
// With the key pair the page shows its notification controls, which read D1.
config.env["WEB_PUSH_VAPID"] = { type: "text", value: await syntheticVapid() };
const worker = new Miniflare({
  host: "127.0.0.1",
  port,
  https: true,
  workers: [
    syntheticAccessFront(config, await access.token("synthetic")),
    { config, dev: { outboundService } },
    syntheticTayori(config),
  ],
});
await worker.ready;
const catalog = await worker.getD1Database("MAIL_CATALOG", config.name);
for (const migration of await readD1Migrations("migrations"))
  // oxlint-disable-next-line no-await-in-loop -- Migrations must run in order.
  await catalog.batch(migration.queries.map((query) => catalog.prepare(query)));
// PLAYWRIGHT_CHROMIUM_EXECUTABLE names a Chromium that Playwright did not install itself.
const executablePath = process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"];
const browser = await chromium.launch({
  ...(executablePath ? { executablePath } : {}),
  args: [
    // Every host name resolves to this machine: the synthetic one reaches Miniflare, and
    // nothing else answers.
    "--host-resolver-rules=MAP * 127.0.0.1",
    "--no-proxy-server",
    // Miniflare's certificate is self-signed.
    "--ignore-certificate-errors",
  ],
  // A UTF-8 locale, as a phone or laptop has: under the C locale of a bare container,
  // Linux Chromium cannot write a non-ASCII file name and saves downloads as "download".
  env: { ...process.env, LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
});
// Synthetic live mail for the list: more than one page, the newest few written out.
const written = [
  [
    "Example Code Host",
    "codehost@example.invalid",
    "[Example] Please verify your device",
    "Verification code: G-482913. This code is valid for 15 minutes.",
    // What is copied is not always what the mail wrote.
    { value: "482913", display: "G-482913" },
    {
      text: [
        "Hey synthetic-user!",
        "",
        "A sign in attempt requires further verification because we did not recognize your device. To complete the sign in, enter the verification code on the unrecognized device.",
        "",
        "Device: Chromium on Linux",
        "Verification code: G-482913",
        "",
        "If you did not attempt to sign in to your account, your password may be compromised. Visit https://codehost.example.invalid/settings/security?device=4f1c2a7e9b3d4c5f8a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f to create a new, strong password.",
        "",
        "Thanks,",
        "The Example Code Host Team",
      ].join("\n"),
    },
  ],
  [
    "サンプル証券",
    "sample-sec@example.invalid",
    "【約定のお知らせ】国内株式",
    "ご注文が約定しました。銘柄、数量、約定単価は取引報告書をご確認ください。",
    undefined,
    {
      // No text part: the page shows the HTML in its frame, or read as text.
      html: `<!DOCTYPE html><html><head><style>.box{border:1px solid #d0d7de;border-radius:6px;padding:12px 16px}td{padding:4px 12px 4px 0}</style></head><body style="font-family:sans-serif;font-size:15px;line-height:1.6;color:#1f2328;padding:16px 20px">
<div style="background:#0b3d91;color:#fff;padding:10px 16px;font-weight:bold"><img src="https://img.sample-sec.example.com/logo.png" width="120" height="28" alt="サンプル証券" style="display:block"></div>
<p>サンプル 太郎 様</p><p>ご注文が約定しました。銘柄、数量、約定単価は添付の取引報告書をご確認ください。</p>
<div class="box"><table><tr><td>銘柄</td><td><b>サンプル工業</b></td></tr><tr><td>数量</td><td>100 株</td></tr><tr><td>約定単価</td><td>1,234 円</td></tr></table></div>
<p><span style="background:#ffff00">要確認</span>: 受渡日 12月15日</p>
<p style="background-image:linear-gradient(#ffffff,#eeeeee);color:#333333;padding:8px">グラデーションの上の文字</p>
<p style="background:url(data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==) no-repeat 0 50%;padding-left:12px;color:#333333">アイコン付きの行</p>
<p><a href="https://sample-sec.example.invalid/reports" style="display:inline-block;background:#0b3d91;color:#fff;padding:8px 16px;border-radius:4px;text-decoration:none">取引報告書を見る</a></p>
<p style="color:#59636e;font-size:13px"><img src="cid:stamp@sample-sec.example.invalid" width="48" height="48" alt="印" style="float:right"> サンプル証券 カスタマーサポート<br>このメールは送信専用です。</p>
<img src="https://tracker.example.invalid/open.gif" width="1" height="1" alt="">
<script>parent.pwnedBy = "fixture"; document.title = "script ran";</script></body></html>`,
      cc: ["family@example.invalid"],
      // Without one it could not be answered.
      headers: { messageId: "<trade-screens@sample-sec.example.invalid>" },
      attachments: [
        { filename: "取引報告書_20261211.pdf", mimeType: "application/pdf", bytes: statement },
        {
          filename: null,
          mimeType: "image/png",
          size: stamp.length,
          contentId: "<stamp@sample-sec.example.invalid>",
          bytes: stamp,
        },
        {
          filename:
            "an-attachment-name-without-any-space-that-is-far-too-long-for-one-line-of-a-phone.xlsx",
          mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          size: 3_400_000,
        },
        { filename: "receipt-photo.png", mimeType: "application/octet-stream", bytes: photo },
      ],
    },
  ],
  [
    "Example Events",
    "events@example.invalid",
    "あなたにおすすめの新着イベント 5 件",
    "今週公開されたイベントから、参加グループに近いものをお届けします。",
  ],
  [
    "サンプル書店",
    "sample-books@example.invalid",
    "ご注文の確認（注文番号 K-20481）",
    "このたびはご注文ありがとうございます。発送準備が整いましたら改めてご連絡いたします。",
  ],
  [
    "Example Cloud",
    "cloud@example.invalid",
    "Your invoice for November is available",
    "Your invoice is ready to view in the billing console. No action is needed if automatic payment is on.",
    undefined,
    {
      attachments: [
        { filename: "invoice-november.zip", mimeType: "application/zip", size: 21_000 },
      ],
    },
  ],
  [
    "",
    "a-very-long-address-that-does-not-fit-on-a-phone-screen@subdomain.example.invalid",
    "A-subject-without-any-space-that-is-far-too-long-to-fit-on-one-line-of-a-phone-screen-and-must-be-cut",
    "",
  ],
];
// What the routing dispatch recorded for the newest mails; the rest were left out by
// the classifier.
const outcomes = [
  {
    state: "complete",
    notification: ["security", "static_rule", "synthetic-sign-in"],
    // Owners whose conditions matched: one fumi sent nothing (no code or link) and one
    // that said the mail was not for it.
    declined: [
      ["synthetic-codes", "no_sign_in"],
      ["synthetic-login", null],
    ],
  },
  { state: "complete", notification: ["schedule", "model_action_required"] },
  { state: "ignored", failureCode: "model_policy_exclusion", outcome: "leave" },
  {
    state: "ignored",
    failureCode: "static_rule",
    ruleId: "synthetic-shop-receipts",
    outcome: "ignore",
  },
  { state: "held", failureCode: "body_not_supported", outcome: "unknown" },
  { state: "complete", owner: "synthetic-owner" },
  // Nothing follows these words, so they stay on screen beside their icons.
  { state: "dead", failureCode: "notification_pending" },
  { state: "ignored", failureCode: "static_rule", outcome: "ignore" },
];
const archive = await worker.getR2Bucket("MAIL_ARCHIVE", config.name);
// The active rules the mail page names (synthetic, like every mail here), as the D1
// rule set dispatch reads (ADR 0020).
await catalog.batch([
  catalog.prepare(
    `INSERT INTO routing_rule_sets(id,created_at,created_by,operation,enabled,generation,fallback)
     VALUES(1,0,'synthetic','import',1,1,'unresolved'),
           (2,1,'synthetic','update',1,1,'unresolved')`,
  ),
  catalog
    .prepare(
      `INSERT INTO routing_rule_versions(first_rule_set_id,last_rule_set_id,rule_id,priority,match,
         outcome,category,urgent,label)
       VALUES(1,1,'synthetic-sign-in',10,'true','notify','security',1,'Previous label'),
             (2,NULL,'synthetic-sign-in',10,?,'notify','security',1,'Device sign-in')`,
    )
    .bind('from.endsWith("@example.invalid") && subject.contains("verify")'),
]);
async function insertMail(id, receivedAt, [name, to, subject, preview, code, body], outcome) {
  const rawKey = `ingest/2026-12-11/${id}/raw.eml`;
  const part = async (kind, content) => {
    if (content === undefined) return null;
    await archive.put(`synthetic/${id}/${kind}`, content);
    return `synthetic/${id}/${kind}`;
  };
  const textKey = await part("text", body?.text);
  // Attachments with bytes are stored where the extraction says.
  for (const [index, file] of (body?.attachments ?? []).entries())
    // oxlint-disable-next-line no-await-in-loop -- A few synthetic parts.
    if (file.bytes) await archive.put(`synthetic/${id}/attachment-${index}`, file.bytes);
  const htmlKey = await part("html", body?.html);
  // What an answer quotes, named by its digest.
  const whole = JSON.stringify({ text: body?.text ?? null, html: body?.html ?? null });
  const wholeKey = `synthetic/${id}/body-json/${createHash("sha256").update(whole).digest("hex")}`;
  await archive.put(wholeKey, whole);
  await catalog.batch([
    catalog
      .prepare(
        `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision)
         VALUES('email_routing','ingress-v1',?1,?2,?2||'.receipt',?3,'present','missing',?4,0,0)`,
      )
      .bind(id, rawKey, new Date(receivedAt).toISOString(), "a".repeat(64)),
    catalog
      .prepare(
        `INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,attachment_count,body_json_key,body_text_key,body_html_key,manifest_key,updated_at)
         VALUES(?1,'mime-v1',?2,1,?3,'complete',?4,?6,?7,?10,?8,?9,?5,0)`,
      )
      .bind(
        rawKey,
        "a".repeat(64),
        id,
        JSON.stringify({
          subject,
          from: { name, address: "sender@example.invalid" },
          to: [{ name: "", address: to }],
          cc: (body?.cc ?? []).map((address) => ({ name: "", address })),
          // Message-ID headers as the extraction stores them.
          ...body?.headers,
        }),
        `synthetic/manifest/${id}`,
        JSON.stringify(
          (body?.attachments ?? []).map(({ bytes, ...file }, index) => ({
            ...file,
            index,
            key: `synthetic/${id}/attachment-${index}`,
            // Stored bytes are read only as recorded.
            ...(bytes && { size: bytes.length }),
            sha256: bytes ? createHash("sha256").update(bytes).digest("hex") : "a".repeat(64),
            related: false,
            representation: "mime-decoded-attachment",
          })),
        ),
        body?.attachments?.length ?? 0,
        textKey,
        htmlKey,
        wholeKey,
      ),
    ...(preview
      ? [
          catalog
            .prepare(
              "INSERT INTO mail_previews(raw_key,manifest_key,extractor_version,preview,code_value,code_display,updated_at) VALUES(?,?,1,?,?,?,0)",
            )
            .bind(
              rawKey,
              `synthetic/manifest/${id}`,
              preview,
              code?.value ?? null,
              code?.display ?? null,
            ),
        ]
      : []),
    ...(outcome
      ? [
          catalog
            .prepare(
              `INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,state,failure_code,rule_id,outcome,updated_at)
               VALUES(?,?,0,1,?,?,?,?,?)`,
            )
            .bind(
              rawKey,
              "a".repeat(64),
              outcome.state,
              outcome.failureCode ?? null,
              outcome.ruleId ?? null,
              outcome.outcome ?? null,
              // Decided a little after it arrived, as the mail page shows.
              receivedAt + 20_000,
            ),
          ...(outcome.notification
            ? [
                catalog
                  .prepare(
                    `INSERT INTO plugin_deliveries(operation_id,raw_key,raw_sha256,plugin_id,rule_set_id,state,attempts,next_attempt_at,result_json,created_at,updated_at)
                     VALUES(?,?,?,'tayori-webhook',1,'handled',1,0,?,0,?)`,
                  )
                  .bind(
                    `${id}#notification`,
                    rawKey,
                    "a".repeat(64),
                    JSON.stringify({
                      category: outcome.notification[0],
                      urgent: false,
                      evidenceCode: outcome.notification[1],
                      ruleId: outcome.notification[2] ?? null,
                    }),
                    receivedAt + 15_000,
                  ),
              ]
            : []),
          ...[
            outcome.owner && [`owner:${outcome.owner}`, "handled", {}],
            ...(outcome.declined ?? []).map(([owner, failure]) => [
              `owner:${owner}`,
              "not_applicable",
              failure ? {} : { manifestVersion: "2026-12-03" },
              failure,
            ]),
          ]
            .filter(Boolean)
            .map(([lane, state, payload, failure = null]) =>
              catalog
                .prepare(
                  `INSERT INTO routing_dispatch_outbox(operation_id,raw_key,lane,revision,generation,source_sha256,extraction_updated_at,manifest_key,target_id,adapter_json,payload_json,request_sha256,grant_fields_json,state,failure_code,created_at,updated_at)
                   VALUES(?,?,?,1,1,?,0,'synthetic/manifest','synthetic','{}',?,?,'[]',?,?,0,?)`,
                )
                .bind(
                  `${id}#${lane}`,
                  rawKey,
                  lane,
                  "a".repeat(64),
                  JSON.stringify(payload),
                  "a".repeat(64),
                  state,
                  failure,
                  receivedAt + 15_000,
                ),
            ),
        ]
      : []),
  ]);
  return rawKey;
}
const rows = 57;
// Recent, so the newest rows show a time of day and older ones a day.
const start = Date.now() - 4 * 60_000;
for (let index = 0; index < rows; index += 1)
  // oxlint-disable-next-line no-await-in-loop -- A fixed handful of rows, in order.
  await insertMail(
    `synthetic-${index}`,
    start - index * 47 * 60_000,
    written[index] ?? [
      "Synthetic Sender",
      "service@example.invalid",
      `Synthetic subject ${index}`,
      "Synthetic preview text.",
    ],
    outcomes[index] ?? {
      state: "ignored",
      failureCode: "model_policy_exclusion",
      outcome: "leave",
    },
  );
// The first mail's original begins with Cloudflare's own fields, as live mail does.
await archive.put(
  "ingest/2026-12-11/synthetic-0/raw.eml",
  [
    "Received: from mail.codehost.example (192.0.2.1)",
    "        by cloudflare-email.net (cloudflare) id synthetic",
    "        for <codehost@example.invalid>; Fri, 11 Dec 2026 09:21:00 +0000",
    "ARC-Seal: i=1; a=rsa-sha256; s=synthetic; d=example.invalid; cv=none; b=c3ludA==",
    "Received-SPF: pass (mx.cloudflare.net: domain of bounce@codehost.example designates 192.0.2.1 as permitted sender) receiver=mx.cloudflare.net;",
    "Authentication-Results: mx.cloudflare.net;",
    "\tdkim=pass header.d=codehost.example header.s=s1 header.b=c3ludA==;",
    "\tdmarc=pass header.from=codehost.example policy.dmarc=reject;",
    "\tspf=pass (mx.cloudflare.net: domain of bounce@codehost.example designates 192.0.2.1 as permitted sender) smtp.mailfrom=bounce@codehost.example;",
    "\tarc=none",
    "X-CF-Spamh-Score: 0",
    "From: Example Code Host <sender@example.invalid>",
    "Subject: [Example] Please verify your device",
    "",
    "Synthetic.",
  ].join("\r\n"),
);
// The first mail's sender shows a verified mark's logo (docs/bimi.md): a synthetic PNG
// and certificate summary, as the BIMI check stores them.
const bimiLogo = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAL0lEQVR4nO3OIQEAAAgDMJJQkbykgRg3E/Ornr2kEhAQEBAQEBAQEBAQEBAQSAcevFmUiDtm4qkAAAAASUVORK5CYII=",
  ),
  (character) => character.charCodeAt(0),
);
await archive.put(`derived/bimi-v1/logo/${"1".repeat(64)}.png`, bimiLogo);
await catalog.batch([
  catalog
    .prepare("INSERT INTO bimi_certificates (sha256,pem,summary_json,created_at) VALUES (?,'',?,0)")
    .bind(
      "2".repeat(64),
      JSON.stringify({
        kind: "vmc",
        markType: "Registered Mark",
        holder: "Example Code Host, Inc.",
        country: "US",
        trademarkOffice: "USPTO",
        trademarkCountry: "US",
        trademarkNumber: "0000000",
        priorUseEvidence: null,
        issuer: "Synthetic Mark CA",
        root: "Synthetic Mark Root",
        notBefore: "2026-01-01T00:00:00.000Z",
        notAfter: "2027-01-01T00:00:00.000Z",
        domains: ["codehost.example"],
        serial: "01",
      }),
    ),
  catalog
    .prepare(
      `INSERT INTO mail_bimi (raw_key,result,from_domain,record_domain,certificate_sha256,logo_sha256,revocation,checked_at,attempts)
       VALUES ('ingest/2026-12-11/synthetic-0/raw.eml','vmc','codehost.example','codehost.example',?,?,'good',?,1)`,
    )
    .bind("2".repeat(64), "1".repeat(64), start),
  // And its body's S/MIME signature (docs/smime.md), as the check stores it.
  catalog
    .prepare(
      `INSERT INTO mail_smime (raw_key,result,signature_sha256,signer_json,signed_at,revocation,
         revocation_checked_at,checked_at,after_receipt,attempts)
       VALUES ('ingest/2026-12-11/synthetic-0/raw.eml','signed',?,?,NULL,'good',?,?,0,1)`,
    )
    .bind(
      "3".repeat(64),
      JSON.stringify({
        organization: "Example Code Host, Inc.",
        country: "US",
        commonName: null,
        emails: ["sender@example.invalid"],
        validation: "organization",
        issuer: "Synthetic S/MIME CA",
        root: "Synthetic Email Root",
        notBefore: "2026-01-01T00:00:00.000Z",
        notAfter: "2027-01-01T00:00:00.000Z",
        serial: "01",
        sha256: "4".repeat(64),
      }),
      new Date(start).toISOString(),
      start,
    ),
]);
// The classifier's policy in force, and its answer on the first mail: the details name
// the policy as the current one, never by its hash.
const policyText = JSON.stringify({
  schemaVersion: 1,
  enabled: true,
  provider: "anthropic",
  model: "claude-synthetic-model",
  instructions: "Synthetic policy.",
  maxCallsPerDay: 10,
  minimumConfidence: 0.7,
  allowModelIgnore: true,
});
// Stored as the policy row; fumi hashes the same text it rebuilds from the columns.
await catalog
  .prepare(
    `INSERT INTO routing_policies(id,created_at,created_by,operation,enabled,provider,model,
     instructions,minimum_confidence,max_calls_per_day,allow_model_ignore)
     VALUES(1,0,'synthetic','import',1,'anthropic','claude-synthetic-model','Synthetic policy.',0.7,10,1)`,
  )
  .run();
const policySha = createHash("sha256").update(policyText).digest("hex");
await catalog
  .prepare(
    `INSERT INTO routing_classifications(raw_key,policy_sha256,source_sha256,manifest_key,state,result_json,failure_code,updated_at)
     VALUES('ingest/2026-12-11/synthetic-0/raw.eml',?,?,'synthetic/manifest','complete',?,NULL,?)`,
  )
  .bind(
    policySha,
    "a".repeat(64),
    JSON.stringify({
      outcome: "notify",
      category: "security",
      urgent: true,
      evidenceCode: "model_action_required",
    }),
    Date.parse("2026-12-11T09:21:10.000Z"),
  )
  .run();
// Its receipt names the envelope sender Cloudflare was given.
await catalog
  .prepare(
    "UPDATE archive_sources SET receipt_snapshot=?,forward_status='skipped' WHERE external_id='synthetic-0'",
  )
  .bind(
    JSON.stringify({
      schemaVersion: 4,
      envelope: { from: "bounce@codehost.example", to: "codehost@example.invalid" },
    }),
  )
  .run();

// The content search's index of a few bodies, as the indexer writes it, and one imported
// mail that only the search shows.
const importedKey = "gmail/synthetic/synthetic-imported/raw.eml";
await catalog.batch([
  catalog
    .prepare(
      `INSERT INTO archive_sources(source_kind,source_namespace,external_id,raw_key,receipt_key,received_at,raw_state,receipt_state,raw_sha256,observed_pass,observed_revision)
       VALUES('gmail','gmail:synthetic','synthetic-imported',?1,?1||'.receipt','2026-10-01T00:00:00.000Z','present','missing',?2,0,0)`,
    )
    .bind(importedKey, "a".repeat(64)),
  catalog
    .prepare(
      `INSERT INTO mail_extractions(raw_key,extractor_version,raw_sha256,raw_size,instance_id,status,metadata_json,attachments_json,attachment_count,body_json_key,body_text_key,body_html_key,manifest_key,updated_at)
       VALUES(?1,'mime-v1',?2,1,'synthetic-imported','complete',?3,'[]',0,'synthetic/body-json',NULL,NULL,'synthetic/manifest/synthetic-imported',0)`,
    )
    .bind(
      importedKey,
      "a".repeat(64),
      JSON.stringify({
        subject: "Invoice for September",
        from: { name: "Example Cloud", address: "cloud@example.invalid" },
      }),
    ),
]);
for (const [id, rawKey, text] of [
  [
    "synthetic-3",
    "ingest/2026-12-11/synthetic-3/raw.eml",
    "このたびはご注文ありがとうございます。発送準備が整いましたら改めてご連絡いたします。",
  ],
  [
    "synthetic-4",
    "ingest/2026-12-11/synthetic-4/raw.eml",
    "Your invoice is ready to view in the billing console. No action is needed if automatic payment is on. Questions about this invoice go to the billing team.",
  ],
  [
    "synthetic-imported",
    importedKey,
    "Hello, your September invoice is attached. The amount will be charged to the card on file on the first business day of the month.",
  ],
])
  // oxlint-disable-next-line no-await-in-loop -- A few rows, in the order the index keeps.
  await catalog.batch([
    catalog
      .prepare(
        "INSERT INTO mail_search_documents(raw_key,manifest_key,status,coverage_json) VALUES(?,?,'ready','{}')",
      )
      .bind(rawKey, `synthetic/manifest/${id}`),
    catalog
      .prepare(
        "INSERT INTO mail_search_chunks(raw_key,part,ordinal,text,sha256) VALUES(?,'body',0,?,?)",
      )
      .bind(rawKey, text, createHash("sha256").update(text).digest("hex")),
  ]);

// The addresses From and To suggest, as the scheduled fill reads them from the
// mails' headers (src/mail/mail-correspondents.ts).
await catalog
  .prepare(
    `INSERT INTO mail_correspondents(raw_key,field,address,name) VALUES
      ('synthetic/c1','from','cloud@example.invalid','Example Cloud'),
      ('synthetic/c2','from','cloud@example.invalid','Example Cloud'),
      ('synthetic/c1','from','sender@example.invalid','Synthetic Sender'),
      ('synthetic/c3','from','clock@example.invalid',NULL),
      ('synthetic/c1','to','owner@example.invalid',NULL)`,
  )
  .run();

/** Picks one line of More on an opened mail. */
async function pick(page, line) {
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("dialog", { name: "More" }).getByRole("button", { name: line }).click();
}

async function visit(size, colorScheme) {
  const name = `${size}-${colorScheme}`;
  const context = await browser.newContext({ ...sizes[size], colorScheme, deviceScaleFactor: 2 });
  const problems = [];
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on("pageerror", (error) => problems.push(`error: ${error.message}`));
  page.on("console", (message) => {
    // Playwright runs its own script in every frame to find and screenshot elements,
    // which the mail's frame refuses (it runs none) and, at times, reports. That the mail
    // itself has no script is checked on the frame's document: the hostile mail's has no
    // element or attribute outside the allow-list, and no `pwnedBy` is ever set.
    if (/^Blocked script execution in '[^']+\/html'/.test(message.text())) return;
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  // Every address the page and its workers asked for.
  const requested = [];
  page.on("request", (request) => requested.push(request.url()));
  page.on("requestfailed", (request) => {
    // A navigation that turns into a download ends the request, as Chromium reports it;
    // the download itself is checked where it is started.
    if (
      /\/api\/web\/mail\/[^/]+\/attachment\/\d+$/.test(request.url()) &&
      request.failure()?.errorText === "net::ERR_ABORTED"
    )
      return;
    // Leaving a mail ends the reads of its PDFs and of PDF.js's data files
    // (docs/web-client.md, PDFs), so a page left while a PDF is drawn ends them; an
    // answer of 400 or more is still a problem below.
    if (
      /(?:\/assets\/pdfjs-[^/]+\/.+|\/api\/web\/mail\/[^/]+\/pdf\/\d+)$/.test(request.url()) &&
      request.failure()?.errorText === "net::ERR_ABORTED"
    )
      return;
    // The list reads itself once its WebSocket is connected (docs/live-inbox.md), which can
    // be just as the test leaves the page; an answer of 400 or more is a problem below.
    if (
      new URL(request.url()).pathname.startsWith("/api/web/fn/") &&
      request.failure()?.errorText === "net::ERR_ABORTED"
    )
      return;
    // The browser's own request for the page's icon, ended when the test leaves the
    // page before it is answered.
    if (
      new URL(request.url()).pathname === "/icon.svg" &&
      request.failure()?.errorText === "net::ERR_ABORTED"
    )
      return;
    problems.push(`failed: ${request.url()}`);
  });
  page.on("response", (response) => {
    if (response.status() >= 400) problems.push(`${response.status()} ${response.url()}`);
  });
  page.on("dialog", (dialog) => problems.push(`dialog: ${dialog.message()}`));
  context.on("page", (opened) => problems.push(`window: ${opened.url()}`));
  const called = () => page.waitForResponse((response) => response.url().includes("/api/web/fn/"));
  const sideways = () =>
    page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  // A wide window has the list in its own pane, beside what it opens; on a phone they are
  // screens of their own, which the page scrolls.
  const panes = size === "laptop";
  const pane = page.locator("[data-list-pane]");
  const listTop = () =>
    page.evaluate(
      (beside) => (beside ? document.querySelector("[data-list-pane]").scrollTop : window.scrollY),
      panes,
    );
  // Scrolls the list, or the open mail, to its top or its end.
  const scrollTo = (what, end) =>
    page.evaluate(
      ([beside, selector, bottom]) => {
        const element = beside ? document.querySelector(selector) : document.documentElement;
        (beside ? element : window).scrollTo(0, bottom ? element.scrollHeight : 0);
      },
      [panes, what === "list" ? "[data-list-pane]" : "[data-scroll-restoration-id=open]", end],
    );
  // The list has read what it was asked to.
  const settled = () => pane.locator('[aria-busy="false"]').waitFor();
  const shot = async (screen) => {
    assert.equal(await sideways(), false, `${screen}-${name} scrolls sideways`);
    // Move the pointer away so the screenshot shows no hover state.
    await page.mouse.move(0, 0);
    await page.screenshot({ path: `${screens}/${screen}-${name}.png` });
    console.log(`${screens}/${screen}-${name}.png`);
  };

  // The mail list, rendered on the Worker.
  await page.goto(`${access.origin}/mail`);
  await page.getByText("【約定のお知らせ】国内株式").waitFor();
  assert.equal(await page.locator("li[data-mail]").count(), 50, name);
  // The first row's sender carries its BIMI logo, drawn; no other row has one.
  assert.deepEqual(
    await page.locator("li[data-mail]").evaluateAll((items) =>
      items
        .map((item, index) => [index, item.querySelector('img[src^="/api/web/bimi/"]')])
        .filter(([, image]) => image)
        .map(([index, image]) => [index, image.complete && image.naturalWidth > 0]),
    ),
    [[0, true]],
    name,
  );
  // Each row ends with an icon for whether the owner was told of the mail; its words, with
  // the reason, are its tooltip and part of the link's name.
  const handledAs = (first) =>
    page
      .locator("li[data-mail] a")
      .evaluateAll(
        (links, length) =>
          links
            .slice(0, length)
            .map((link) => [...link.querySelectorAll("span[title]")].at(-1)?.title ?? ""),
        first,
      );
  assert.deepEqual(
    await handledAs(9),
    [
      "Notified · security",
      "Notified · schedule",
      "Not notified · policy exclusion",
      "Not notified · synthetic shop receipts",
      "Undecided · body not supported",
      "Handled by · synthetic-owner",
      "Failed",
      "Not notified · Rule",
      "Not notified · policy exclusion",
    ],
    name,
  );
  await page
    .getByRole("link", { name: /^Example Code Host, .+, Notified · security: \[Example\] Please/ })
    .waitFor();
  // Two lines a row: many mails on one screen (owner, 2026-12-24 11:37 UTC).
  assert.equal(
    Math.round((await page.locator("li[data-mail]").nth(1).boundingBox()).height),
    55,
    name,
  );
  // The mails of one day stand under its name.
  assert.ok((await pane.getByRole("heading", { level: 2 }).count()) >= 2, name);
  // The list reads itself again when it is pulled down at its top, by a finger or a
  // wheel; that works only after React has taken over the server's HTML, and the read
  // calls a server function from the browser. A pull does nothing while the list reads,
  // which it does once its WebSocket is connected, so that read ends first.
  await page.waitForLoadState("networkidle");
  await settled();
  const pullDown = async () => {
    await scrollTo("list", false);
    await pane.evaluate((list) =>
      list.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true })),
    );
  };
  const [refreshed] = await Promise.all([called(), pullDown()]);
  assert.equal(refreshed.status(), 200, name);
  const fingerPull = () =>
    page.evaluate(() => {
      window.scrollTo(0, 0);
      const touch = (clientY) => [
        new Touch({ identifier: 1, target: document.body, clientX: 100, clientY }),
      ];
      const send = (type, clientY) =>
        window.dispatchEvent(
          new TouchEvent(type, {
            touches: type === "touchend" ? [] : touch(clientY),
            changedTouches: touch(clientY),
          }),
        );
      send("touchstart", 100);
      send("touchmove", 200);
      send("touchmove", 300);
      send("touchend", 300);
    });
  if (sizes[size].hasTouch) {
    // Once the first read has ended: a pull while one runs reads nothing more.
    await settled();
    const [pulled] = await Promise.all([called(), fingerPull()]);
    assert.equal(pulled.status(), 200, name);
  }
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: access.origin });
  // To do, the home screen: the codes that still work with a button that copies the value
  // (not the code as the mail wrote it), then the new mail. Mail is new from a start time.
  const toDo = {
    set: () =>
      catalog
        .prepare("INSERT INTO mail_state_start(id,start_at) VALUES(1,?)")
        .bind(new Date(start - 12 * 3_600_000).toISOString())
        .run(),
    clear: () => catalog.prepare("DELETE FROM mail_state_start").run(),
  };
  await toDo.set();
  await page.goto(`${access.origin}/`);
  const codes = page.getByRole("region", { name: "Codes and links" });
  await codes.getByText("G-482913", { exact: true }).waitFor();
  await page.getByRole("region", { name: "New" }).getByRole("listitem").first().waitFor();
  const copy = codes.getByRole("button");
  assert.equal(await copy.count(), 1, name);
  assert.equal(await copy.getAttribute("aria-label"), "Copy code 482913", name);
  await page.waitForLoadState("networkidle");
  // The clipboard is cleared first, so what it holds afterwards is this click's.
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await copy.click();
  // The button says so for a moment.
  await copy.getByText("Copied").waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "482913", name);
  await copy.getByText("Copy", { exact: true }).waitFor();
  await shot("to-do");
  await toDo.clear();
  await page.goto(`${access.origin}/mail`);
  await page.getByText("【約定のお知らせ】国内株式").waitFor();
  const registered = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    return new URL(registration.active.scriptURL).pathname;
  });
  assert.equal(registered, "/sw.js", name);
  // The worker opens only pages of this origin, whatever path a push names.
  const [serviceWorker] = context.serviceWorkers();
  const pages = await serviceWorker.evaluate(() =>
    [
      "/m/1",
      "//evil.example/x",
      "/\\evil.example",
      "https://evil.example/",
      "javascript:alert(1)",
      `blob:${self.location.origin}/synthetic`,
      undefined,
    ].map((path) => new URL(pageOnThisOrigin(path)).pathname),
  );
  assert.deepEqual(pages, ["/m/1", "/", "/", "/", "/", "/", "/"], name);
  // A tap focuses a window first, then navigates the client `focus` gives back, never the
  // old one. A focused window comes before a visible one, and that before one in the
  // background. The stand-ins for `clients` record the calls and model Chrome: a tap
  // allows one `focus` or `openWindow`, so after a refused `focus` nothing opens.
  const taps = await serviceWorker.evaluate(async () => {
    const tap = async (windows) => {
      const calls = [];
      let allowed = true;
      const use = (call) => {
        if (!allowed) {
          calls.push(`${call} refused`);
          throw new DOMException("Not allowed.", "InvalidAccessError");
        }
        allowed = false;
      };
      const window = ([id, focused, visibilityState, focusable, ends = "here"]) => ({
        id,
        focused,
        visibilityState,
        focus: async () => {
          use(`focus ${id}`);
          if (!focusable) {
            calls.push(`focus ${id} failed`);
            throw new DOMException("The client was not found.", "InvalidStateError");
          }
          calls.push(`focus ${id}`);
          return {
            navigate: async (path) => {
              calls.push(`navigate ${id} ${path}`);
              // null: the page ended on another origin, such as Access's sign-in.
              return ends === "here" ? { id: `${id} after` } : null;
            },
          };
        },
        navigate: async () => calls.push(`navigate ${id} unfocused`),
      });
      const clients = {
        matchAll: async (options) => {
          calls.push(`matchAll ${options.type}`);
          return windows.map(window);
        },
        openWindow: async (path) => {
          use(`openWindow ${path}`);
          calls.push(`openWindow ${path}`);
          return { id: "new" };
        },
      };
      const opened = await openPage(clients, "/m/1?copy=code").catch((error) => error.name);
      return [...calls, `-> ${opened?.id ?? opened}`];
    };
    return [
      await tap([
        ["hidden", false, "hidden", true],
        ["shown", false, "visible", true],
        ["focused", true, "visible", true],
      ]),
      await tap([
        ["hidden", false, "hidden", true],
        ["shown", false, "visible", true],
      ]),
      await tap([["hidden", false, "hidden", true]]),
      await tap([["access", false, "hidden", true, "elsewhere"]]),
      await tap([["gone", false, "hidden", false]]),
      await tap([]),
    ];
  });
  assert.deepEqual(
    taps,
    [
      ["matchAll window", "focus focused", "navigate focused /m/1?copy=code", "-> focused after"],
      ["matchAll window", "focus shown", "navigate shown /m/1?copy=code", "-> shown after"],
      ["matchAll window", "focus hidden", "navigate hidden /m/1?copy=code", "-> hidden after"],
      ["matchAll window", "focus access", "navigate access /m/1?copy=code", "-> null"],
      [
        "matchAll window",
        "focus gone failed",
        "openWindow /m/1?copy=code refused",
        "-> InvalidAccessError",
      ],
      ["matchAll window", "openWindow /m/1?copy=code", "-> new"],
    ],
    name,
  );
  // The notification's images are the files, written into the worker: Access answers a
  // notification's fetch of the files themselves with 401.
  const notificationImages = await serviceWorker.evaluate(() => [ICON, BADGE]);
  assert.deepEqual(
    notificationImages,
    await Promise.all(
      ["icon-192.png", "badge-96.png"].map(
        async (file) =>
          `data:image/png;base64,${(await readFile(new URL(`../public/${file}`, import.meta.url))).toString("base64")}`,
      ),
    ),
    name,
  );
  await shot("mail");
  // The search box at the top is a finger's target of at least 44 px.
  const searchBox = await page.locator("header form").boundingBox();
  assert.ok(searchBox.height >= 44, `${name} ${searchBox.height}`);
  // Coming back to the window reads the list again: mail that arrived meanwhile shows
  // without a reload, and mail that is gone leaves.
  const shown = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const arrived = await insertMail(`synthetic-arrived-${name}`, Date.now(), [
    "Synthetic Sender",
    "service@example.invalid",
    "Arrived while the list was open",
    "",
  ]);
  await shown();
  await page.getByText("Arrived while the list was open").waitFor();
  // It comes on top; the row it pushed off the newest page stays below.
  assert.equal(await page.locator("li[data-mail]").count(), 51, name);
  // fumi tells the open list about a change over its WebSocket (docs/live-inbox.md), and
  // the list reads again at once. The connection is a new one since the window came back;
  // it and its first read come before the mail, so that only the notice can show it.
  const lists = await worker.getDurableObjectNamespace("MAIL_LIVE", config.name);
  const list = lists.get(lists.idFromName("lists"));
  // oxlint-disable-next-line no-await-in-loop -- Asks until the page is connected.
  for (let tries = 0; (await list.changed()) === 0; tries += 1) {
    assert.ok(tries < 50, name);
    // oxlint-disable-next-line no-await-in-loop -- Waits for the connection.
    await page.waitForTimeout(100);
  }
  await page.waitForTimeout(2_000);
  const told = await insertMail(`synthetic-told-${name}`, Date.now(), [
    "Synthetic Sender",
    "service@example.invalid",
    "Told while the list was open",
    "",
  ]);
  assert.equal(await list.changed(), 1, name);
  await page.getByText("Told while the list was open").waitFor({ timeout: 4_000 });
  // Without a WebSocket the list reads again every 5 s by itself while the newest row is
  // less than a minute old.
  await page.evaluate(() => {
    window.nativeWebSocket = window.WebSocket;
    window.WebSocket = function refuse() {
      throw new Error("No WebSocket here.");
    };
  });
  await Promise.all([called(), shown()]);
  await catalog.batch(
    [arrived, told].flatMap((key) => [
      catalog.prepare("DELETE FROM mail_extractions WHERE raw_key=?").bind(key),
      catalog.prepare("DELETE FROM archive_sources WHERE raw_key=?").bind(key),
    ]),
  );
  await page
    .getByText("Arrived while the list was open")
    .waitFor({ state: "detached", timeout: 12_000 });
  assert.equal(await page.getByText("Told while the list was open").count(), 0, name);
  await page.evaluate(() => {
    window.WebSocket = window.nativeWebSocket;
  });
  assert.deepEqual(problems, [], name);
  // When that read fails, the rows stay, and the next one works again.
  await page.route("**/api/web/fn/**", (route) => route.abort());
  await Promise.all([page.waitForEvent("requestfailed"), shown()]);
  await page.unroute("**/api/web/fn/**");
  await Promise.all([called(), shown()]);
  assert.equal(await page.locator("li[data-mail]").count(), 50, name);
  assert.equal(await page.getByText("The page could not be loaded.").count(), 0, name);
  problems.length = 0;
  // A row's paperclip opens its files without the mail, whose name and way in stand at the
  // foot. Mail that is not decided on opens as mail instead.
  await page.goto(`${access.origin}/mail`);
  const clip = page.getByRole("button", {
    name: "Show 3 attachments of 【約定のお知らせ】国内株式",
  });
  const clipBox = await clip.boundingBox();
  assert.ok(clipBox.width >= 48 && clipBox.height >= 44, name);
  const undecided = page.locator('li[data-mail="mail_synthetic-4"]');
  assert.match(await undecided.textContent(), /1 attachment/, name);
  assert.equal(await undecided.getByRole("button").count(), 0, name);
  let release;
  const waiting = new Promise((resolve) => {
    release = resolve;
  });
  await page.route(/\/(pdf\/0|inline\/3)$/, async (route) => {
    await waiting;
    await route.continue();
  });
  await clip.click();
  const over = page.locator("dialog[open]");
  await over.getByText("1 of 3").waitFor();
  // How much of the file has come, while it is read.
  await over.getByText("Loading 0 of 48 kB").waitFor();
  await shot("list-files-loading");
  // A picture still read beside the shown file leaves the viewer as wide as the window.
  await page.keyboard.press("ArrowRight");
  await over.getByText("2 of 3").waitFor();
  await over.locator("img").waitFor({ state: "attached" });
  assert.equal(await over.evaluate((it) => it.scrollWidth - it.clientWidth), 0, name);
  await page.keyboard.press("ArrowLeft");
  release();
  await over.getByRole("listitem", { name: "Page 1 of 2" }).waitFor();
  assert.equal(new URL(page.url()).pathname, "/mail", name);
  await page.waitForLoadState("networkidle");
  await shot("list-files");
  await page.keyboard.press("Escape");
  await over.waitFor({ state: "detached" });
  await clip.click();
  await over.getByRole("link", { name: /Open mail/ }).click();
  await page.getByRole("heading", { name: "【約定のお知らせ】国内株式" }).waitFor();
  await over.waitFor({ state: "detached" });
  await page.getByText("2 pages · 48 kB").waitFor();
  await page.waitForLoadState("networkidle");
  // A PDF that could not be read, beside the strip of the same mail or not, is read again
  // when it is opened again.
  await page.route("**/pdf/0", (route) => route.fulfill({ status: 503, body: "" }));
  await page.reload();
  await page.locator("section[aria-label=Attachments] li").first().waitFor();
  await page.waitForLoadState("networkidle");
  await page.unroute("**/pdf/0");
  await page.getByRole("button", { name: "Show 取引報告書_20261211.pdf" }).click();
  await over.getByRole("listitem", { name: "Page 1 of 2" }).waitFor();
  assert.ok(problems.length > 0, name);
  for (const problem of problems) assert.match(problem, /503/, `${name} ${problem}`);
  problems.length = 0;
  await page.waitForLoadState("networkidle");
  await page.keyboard.press("Escape");
  // Files that cannot be read say so, and are asked for again.
  await page.goto(`${access.origin}/mail`);
  await clip.waitFor();
  await page.waitForLoadState("networkidle");
  await page.route("**/api/web/fn/**", (route) => route.fulfill({ status: 200, body: "null" }));
  await clip.click();
  await over.getByText("The files could not be loaded.").waitFor();
  await page.unroute("**/api/web/fn/**");
  await over.getByRole("button", { name: "Try again" }).click();
  await over.getByRole("listitem", { name: "Page 1 of 2" }).waitFor();
  await page.waitForLoadState("networkidle");
  await page.keyboard.press("Escape");
  assert.deepEqual(problems, [], name);
  // What takes long is drawn in its shape until it is there. A mail opens with its row's words.
  const gate = async (address) => {
    let free;
    const held = new Promise((resolve) => {
      free = resolve;
    });
    await page.route(address, async (route) => {
      await held;
      // A read that was given up is no longer there to go on.
      await route.continue().catch(() => {});
    });
    return async () => {
      free();
      await page.unroute(address, { behavior: "wait" });
    };
  };
  const calls = "**/api/web/fn/**";
  const gray = page.locator("[data-waiting]").filter({ visible: true });
  const order = page.locator('li[data-mail="mail_synthetic-1"] a');
  const orderHeading = page.getByRole("heading", { name: "【約定のお知らせ】国内株式" });
  await page.goto(`${access.origin}/mail`);
  await order.waitFor();
  await page.waitForLoadState("networkidle");
  let freeReads = await gate(calls);
  let freeHtml = await gate("**/html");
  await order.click();
  await orderHeading.waitFor();
  await page.getByText("Loading the mail").waitFor({ state: "attached" });
  assert.equal(await gray.count(), 1, name);
  assert.equal(await page.getByRole("button", { name: "More" }).count(), 0, name);
  assert.equal(await page.locator("li[data-mail]").count(), size === "phone" ? 0 : 50, name);
  await shot("loading-mail");
  const headingAt = async () => (await orderHeading.boundingBox()).y;
  const waitedAt = await headingAt();
  await page.getByRole("link", { name: "Next mail" }).focus();
  await freeReads();
  const read = page.getByRole("button", { name: "More" }).filter({ visible: true }).first();
  await read.waitFor();
  assert.equal(await headingAt(), waitedAt, `${name} the subject moved`);
  // The bar that had the focus is gone: on a wide window the keys go on in the mail.
  if (panes) await page.waitForFunction(() => document.activeElement.matches("[data-open-pane]"));
  // Its text comes on its own.
  await page.getByText("Loading the text").waitFor({ state: "attached" });
  await freeHtml();
  await gray.waitFor({ state: "detached" });
  await page.frameLocator("iframe").getByText("サンプル工業").first().waitFor();
  // Another screen given up while it is read: the mail is where it was scrolled to.
  await scrollTo("mail", true);
  const mailTop = () =>
    page.evaluate(
      (beside) => (beside ? document.querySelector("[data-open-pane]").scrollTop : window.scrollY),
      panes,
    );
  const leftAt = await mailTop();
  assert.ok(leftAt > 0, name);
  freeReads = await gate(calls);
  await read.click();
  await page.getByRole("button", { name: /^All mail from/ }).click();
  const cancel = page.getByRole("button", { name: "Cancel" });
  await cancel.click();
  await orderHeading.waitFor();
  await page.waitForFunction(
    ([beside, top]) =>
      (beside ? document.querySelector("[data-open-pane]").scrollTop : window.scrollY) === top,
    [panes, leftAt],
  );
  await freeReads();
  await page.waitForLoadState("networkidle");
  // Back finds the rows at once, however slowly they are read again.
  freeReads = await gate(calls);
  await page.goBack();
  await order.waitFor();
  assert.equal(await gray.count(), 0, name);
  await freeReads();
  // A search says that it runs, and Cancel leads back to the list as it was.
  await page.waitForLoadState("networkidle");
  await page.evaluate(
    (beside) => (beside ? document.querySelector("[data-list-pane]") : window).scrollTo(0, 700),
    panes,
  );
  freeReads = await gate(calls);
  const searchFor = page.getByRole("combobox", { name: "Search mail" });
  await searchFor.fill("invoice");
  await page.keyboard.press("Enter");
  await page.getByText("Searching mail").waitFor();
  assert.equal(await page.locator("li[data-mail]").count(), 0, name);
  assert.equal(new URL(page.url()).search, "?q=invoice", name);
  // From the top, whatever the list was scrolled to: the search box covers none of it.
  assert.equal(await listTop(), 0, name);
  assert.ok(
    await cancel.evaluate((button) => {
      const { x, y, width, height } = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }),
    name,
  );
  await shot("loading-search");
  // Another search in its place: Cancel leads back past both.
  await searchFor.fill("invoice november");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => location.search.endsWith("november"));
  await cancel.click();
  await order.waitFor();
  assert.equal(new URL(page.url()).search, "", name);

  await page.waitForFunction(
    (beside) =>
      (beside ? document.querySelector("[data-list-pane]").scrollTop : window.scrollY) === 700,
    panes,
  );
  assert.equal(await gray.count(), 0, name);
  await freeReads();
  // Older rows come where gray ones stood.
  freeReads = await gate(calls);
  await scrollTo("list", true);
  await gray.waitFor();
  await scrollTo("list", true);
  await shot("loading-older");
  await freeReads();
  await page.getByText("Synthetic subject 56").waitFor();
  // Another list, with its name and the way to the others.
  freeReads = await gate(calls);
  await page.getByRole("link", { name: "To do" }).click();
  await page.getByText("Loading mail").waitFor({ state: "attached" });
  await page.getByRole("heading", { name: "To do" }).waitFor();
  await shot("loading-list");
  await freeReads();
  await page.getByText("Loading mail").waitFor({ state: "detached" });
  await page.getByRole("main").getByText("Nothing to do").waitFor();
  assert.equal(await gray.count(), 0, name);
  // Asked for again after it failed, only that it is being read.
  const failure = page.getByText("The page could not be loaded.");
  await page.getByRole("link", { name: "All mail", exact: true }).click();
  await order.waitFor();
  await page.waitForLoadState("networkidle");
  assert.deepEqual(
    problems.filter((problem) => !problem.includes("ERR_ABORTED")),
    [],
    name,
  );
  await page.route(calls, (route) => route.abort());
  await page.getByRole("link", { name: "Sent" }).click();
  await failure.waitFor();
  await page.unroute(calls);
  freeReads = await gate(calls);
  await page.getByRole("link", { name: "Sent" }).click();
  await page.getByText("Loading sent mail").waitFor({ state: "attached" });
  assert.equal(await failure.count(), 0, name);
  await freeReads();
  // A mail that cannot be read keeps its row's words and says so; so does its HTML alone.
  await page.goto(`${access.origin}/mail`);
  await order.waitFor();
  await page.waitForLoadState("networkidle");
  let fail;
  const failing = new Promise((resolve) => {
    fail = resolve;
  });
  await page.route(calls, async (route) => {
    await failing;
    await route.abort();
  });
  await order.click();
  await page.getByText("Loading the mail").waitFor({ state: "attached" });
  await page.getByRole("link", { name: "Next mail" }).focus();
  fail();
  const lost = page.getByText("The text of this mail could not be loaded.");
  await lost.waitFor();
  await orderHeading.waitFor();
  if (panes) await page.waitForFunction(() => document.activeElement.matches("[data-open-pane]"));
  await shot("mail-not-loaded");
  await page.unroute(calls);
  await page.route("**/html", (route) =>
    route.fulfill({ status: 503, json: { error: "unavailable" } }),
  );
  await page.getByRole("button", { name: "Try again" }).click();
  await read.waitFor();
  await lost.waitFor();
  assert.equal(await page.locator("iframe").count(), 0, name);
  await page.unroute("**/html");
  await page.getByRole("button", { name: "Try again" }).click();
  await page.frameLocator("iframe").getByText("サンプル工業").first().waitFor();
  await lost.waitFor({ state: "detached" });
  await page.waitForLoadState("networkidle");
  // Only the reads that were made to fail or that a new page cut off.
  const madeToFail =
    /^failed: \S+\/api\/web\/|ERR_FAILED|^console: TypeError: Failed to fetch|\b503\b/;
  assert.deepEqual(
    problems.filter((problem) => !madeToFail.test(problem)),
    [],
    name,
  );
  // The Worker's page has the mail in view from the start: nothing covers it again.
  await page.addInitScript(() => {
    window.covered = false;
    new MutationObserver(() => {
      window.covered ||= document.body?.textContent.includes("Loading the text") ?? false;
    }).observe(document, { childList: true, subtree: true });
  });
  await page.reload();
  await page.locator("iframe[data-ready]").waitFor();
  await page.waitForLoadState("networkidle");
  assert.equal(await page.evaluate(() => window.covered), false, name);
  // Back to a list that is read anew: a search started meanwhile does not take its place.
  freeReads = await gate(calls);
  await page.goBack();
  await page.waitForFunction(() => location.pathname === "/mail");
  await searchFor.fill("invoice");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => location.search === "?q=invoice");
  await cancel.click();
  await page.waitForFunction(() => location.pathname === "/mail" && location.search === "");
  await freeReads();
  await order.waitFor();
  await page.waitForLoadState("networkidle");
  problems.length = 0;
  // "Not notified" (-outcome:notified) narrows the list to mail nobody was told about,
  // which the list reads itself, and its cross undoes it. The address of the list from
  // before it and the search became one screen leads there.
  await page.goto(`${access.origin}/?show=not-notified`);
  await page.getByRole("button", { name: "Take off Not notified" }).waitFor();
  assert.equal(new URL(page.url()).pathname, "/mail", name);
  assert.equal(new URL(page.url()).search, "?q=-outcome%3Anotified", name);
  assert.deepEqual(
    await handledAs(3),
    [
      "Not notified · policy exclusion",
      "Not notified · synthetic shop receipts",
      "Undecided · body not supported",
    ],
    name,
  );
  assert.equal(await page.locator("li[data-mail]").count(), 50, name);
  await shot("not-notified");
  // Near the end of the narrowed list its older mail loads by itself, still narrowed.
  const toBottom = () => scrollTo("list", true);
  await toBottom();
  await page.getByText("Synthetic subject 56").waitFor();
  // Mail an owner handled was not notified either (owner, 2026-12-18 15:30 UTC).
  assert.equal(await page.locator("li[data-mail]").count(), rows - 2, name);
  assert.equal(new URL(page.url()).search, "?q=-outcome%3Anotified", name);
  await page.getByRole("button", { name: "Take off Not notified" }).click();
  await page.getByText("[Example] Please verify your device").waitFor();
  assert.equal(new URL(page.url()).search, "", name);
  assert.deepEqual(problems, [], name);
  // The link to older mail is a real address before the script runs; the script reads
  // the rows instead when the screen nears it, and the list ends without one.
  const olderAddress = await page.getByRole("link", { name: "Older mail" }).getAttribute("href");
  assert.match(olderAddress, /^\/mail\?before=/, name);
  await toBottom();
  await page.getByText("Synthetic subject 56").waitFor();
  assert.equal(await page.locator("li[data-mail]").count(), rows, name);
  assert.equal(new URL(page.url()).search, "", name);
  await page.getByRole("link", { name: "Older mail" }).waitFor({ state: "detached" });
  // A mail opened from far down the list, and back: the rows and the place are kept. On a
  // wide window the list stays beside the mail, at its place.
  const deep = pane.getByText("Synthetic subject 54", { exact: true });
  await deep.scrollIntoViewIfNeeded();
  const placed = await listTop();
  const rowAt = (await deep.boundingBox()).y;
  const inPlace = async () => {
    await deep.waitFor();
    // oxlint-disable-next-line no-await-in-loop -- Asks until the list is in its place.
    for (let tries = 0; Math.abs((await listTop()) - placed) >= 2; tries += 1) {
      assert.ok(tries < 50, name);
      // oxlint-disable-next-line no-await-in-loop -- Waits for the router's own scroll.
      await page.waitForTimeout(50);
    }
    assert.ok(Math.abs((await deep.boundingBox()).y - rowAt) < 2, name);
    assert.equal(await page.locator("li[data-mail]").count(), rows, name);
  };
  await deep.click();
  await page.getByRole("heading", { name: "Synthetic subject 54" }).waitFor();
  const backLink = page.getByRole("link", { name: "Back to the list" });
  if (panes) {
    await inPlace();
    // The open mail's row is marked, and another one opens in its place.
    assert.equal(
      await pane.locator('a[aria-current="page"]').getAttribute("href"),
      "/m/mail_synthetic-54",
      name,
    );
    assert.equal(await backLink.count(), 0, name);
    await pane.getByText("Synthetic subject 53", { exact: true }).click();
    await page.getByRole("heading", { name: "Synthetic subject 53" }).waitFor();
    await inPlace();
    await page.goBack();
    await page.getByRole("heading", { name: "Synthetic subject 54" }).waitFor();
    await inPlace();
  } else {
    await backLink.click();
    await inPlace();
    // So is a return by the browser's own Back.
    await deep.click();
    await page.getByRole("heading", { name: "Synthetic subject 54" }).waitFor();
  }
  await page.goBack();
  await inPlace();
  assert.equal(new URL(page.url()).pathname, "/mail", name);
  // Opened at an older page, the list reads newer mail above it when the screen nears
  // its top, and the rows on screen stay where they are.
  await page.goto(`${access.origin}${olderAddress}`);
  await page.getByText("Synthetic subject 56").waitFor();
  const firstOlder = page.getByRole("listitem").getByText("Synthetic subject 50", { exact: true });
  await page.getByText("【約定のお知らせ】国内株式").waitFor();
  assert.equal(await page.locator("li[data-mail]").count(), rows, name);
  const { y } = await firstOlder.boundingBox();
  assert.ok(y > 0 && y < sizes[size].viewport.height, `${name} ${y}`);
  await page.getByRole("link", { name: "Newer mail" }).waitFor({ state: "detached" });
  // Of the links, only the place in the navigation and the shown list are marked.
  assert.deepEqual(
    await page.locator("a[aria-current]").evaluateAll((links) => links.map((a) => a.textContent)),
    ["All mail"],
    name,
  );
  // A `before` that is not text is no position: the newest page.
  await page.goto(`${access.origin}/mail?before=123`);
  await page.getByText("【約定のお知らせ】国内株式").waitFor();
  assert.equal(await page.getByRole("link", { name: "Newer mail" }).count(), 0, name);
  assert.equal(await page.getByRole("link", { name: "Newest mail" }).count(), 0, name);
  assert.deepEqual(problems, [], name);
  // When a pull cannot read the list, the rows stay and a line above them
  // says so; the next pull works again. The read of the new connection ends first.
  await page.waitForLoadState("networkidle");
  await settled();
  await page.route("**/api/web/fn/**", (route) => route.abort());
  await Promise.all([page.waitForEvent("requestfailed"), pullDown()]);
  await page.getByText(/^Could not update\. This list is from /).waitFor();
  assert.equal(await page.locator("li[data-mail]").count(), 50, name);
  await page.unroute("**/api/web/fn/**");
  // A new turn of the wheel: the one that read has ended.
  await page.waitForTimeout(300);
  await Promise.all([called(), pullDown()]);
  await page.getByText(/^Could not update/).waitFor({ state: "detached" });
  problems.length = 0;

  // A tap anywhere on a row opens the mail: here on its icon at the end.
  await page.goto(`${access.origin}/mail`);
  await page.getByText("【約定のお知らせ】国内株式").waitFor();
  const bell = await page.locator('li[data-mail] span[title^="Notified"]').first().boundingBox();
  await page.mouse.click(bell.x + bell.width / 2, bell.y + bell.height / 2);
  await page.getByRole("heading", { name: "[Example] Please verify your device" }).waitFor();
  assert.equal(new URL(page.url()).pathname, "/m/mail_synthetic-0", name);
  // The page says who sent it and to whom, how fumi handled it as the list does, and its
  // text as the mail wrote it (the owner, 2026-12-12 03:15 UTC); the rest of what is known
  // about the mail is behind that line (2026-12-11 17:13 UTC).
  const about = page.getByRole("button", {
    name: "Notified by rule \u201CDevice sign-in\u201D · security",
  });
  await about.waitFor();
  const facts = async (part) =>
    (await part.locator("dt, dd").allTextContents()).map((text) =>
      text.replace(/\d{1,2} \w{3} \d{4}, \d\d:\d\d$/, "<time>"),
    );
  const addresses = page.locator("main h1 ~ dl");
  assert.deepEqual(
    await facts(addresses),
    ["From", "sender@example.invalid", "To", "codehost@example.invalid"],
    name,
  );
  assert.equal(await page.getByText("Envelope from").count(), 0, name);
  // A tap on it opens the rest beside the mail: how fumi handled it (the rule as
  // configured, the classifier, the notification's lane and the job), then the envelope,
  // the server that handed the mail to Cloudflare and Cloudflare's verdict.
  const target = await about.boundingBox();
  assert.ok(target.width >= 44 && target.height >= 44, `${name} ${JSON.stringify(target)}`);
  // A read that fails says so in place, and a tap on "Try again" reads again.
  await page.route("**/api/web/fn/**", (route) => route.abort());
  await about.click();
  const info = page.getByRole("dialog", { name: "Sender and handling" });
  await info.getByText("The details could not be loaded.").waitFor();
  await page.unroute("**/api/web/fn/**");
  // The refused read is the only problem so far.
  assert.ok(
    problems.every(
      (entry) =>
        entry.startsWith("failed: ") ||
        entry === "console: Failed to load resource: net::ERR_FAILED",
    ),
    `${name} ${JSON.stringify(problems)}`,
  );
  problems.length = 0;
  await info.getByRole("button", { name: "Try again" }).click();
  await info.getByText("codehost.example is verified as the sending domain").waitFor();
  // How it arrived is folded below what fumi did.
  assert.equal(await info.getByText("Envelope from").isVisible(), false, name);
  await info.getByText("Authentication and delivery").click();
  await info.getByText("Envelope from").waitFor();
  const infoFacts = await facts(info);
  // Then the sender's BIMI logo and what it rests on (docs/bimi.md).
  assert.equal(infoFacts.at(-4), "BIMI", name);
  assert.match(
    infoFacts.at(-3),
    /^Verified mark \(VMC\)Record of codehost\.exampleExample Code Host, Inc\., USRegistered Mark · USPTO · No\. 0000000Issued by Synthetic Mark CA · Synthetic Mark RootValid until .+For codehost\.exampleNot revoked \(its CRLs checked\)Logged \(SCTs present; not verified\)Checked .+, on arrival$/,
    name,
  );
  // Last, who signed the body (docs/smime.md).
  assert.equal(infoFacts.at(-2), "S/MIME", name);
  assert.match(
    infoFacts.at(-1),
    /^Body signed by Example Code Host, Inc\., USsender@example\.invalidOrganization validatedIssued by Synthetic S\/MIME CA · Synthetic Email RootValid .+ to .+Not revoked \(its CRLs checked\)Checked .+, on arrivalSubject, From, To and Date are not covered by the signature\.$/,
    name,
  );
  assert.equal(
    await info.locator('img[src^="/api/web/bimi/"]').evaluate((image) => image.naturalWidth),
    32,
    name,
  );
  assert.deepEqual(
    infoFacts.slice(0, -4),
    [
      "Rule",
      'Device sign-inNotify the bot now · Category security · urgentShowing version 2. This rule may differ from version 1 used for this message.Match conditionfrom.endsWith("@example.invalid") && subject.contains("verify")',
      "Classifier",
      "Notify the bot now · Category security · urgentThe classifier found something to act on.Current policy · Model claude-synthetic-modelUpdated <time>",
      "Notification",
      "Request accepted · Category security · 1 attemptA routing rule or default applied.HTTP acceptance does not confirm delivery to the bot.Updated <time>",
      "Owner",
      "synthetic-codesNot sentNo fresh code or sign-in link was available for this plugin.Updated <time>",
      "Owner",
      "synthetic-login · plugin manifest 2026-12-03Declined by ownerThe plugin reported that it did not handle this message.Updated <time>",
      "Other owners",
      "fumi tries matching plugins in priority order. Other plugins did not match or were never reached.",
      "Result",
      "Routing finishedLast run used version 1 of the routing rules. The latest version is 2.Updated <time>",
      "Envelope from",
      "bounce@codehost.exampleThe address the sending server gave for replies about delivery",
      "Envelope to",
      "codehost@example.invalidThe address fumi received it at, whatever its To says",
      "Sent by",
      "192.0.2.1called itself mail.codehost.exampleThe server that handed the mail to Cloudflare",
      "DKIM",
      "passcodehost.example",
      "DMARC",
      "passcodehost.examplepolicy reject",
      "SPF",
      "passcodehost.example",
      "ARC",
      "none",
    ],
    name,
  );
  assert.doesNotMatch(await info.textContent(), new RegExp(policySha.slice(0, 8)), name);
  // The rule expression remains available without crowding the descriptions on a phone.
  const condition = info.getByText("Match condition", { exact: true });
  const summaryTarget = await condition.boundingBox();
  assert.ok(
    summaryTarget.width >= 44 && summaryTarget.height >= 44,
    `${name} ${JSON.stringify(summaryTarget)}`,
  );
  const expression = info.locator("dl details code");
  assert.equal(await expression.isVisible(), false, name);
  await shot("mail-info");
  await condition.click();
  assert.equal(await expression.isVisible(), true, name);
  assert.equal(await sideways(), false, name);
  await condition.press("Enter");
  assert.equal(await expression.isVisible(), false, name);
  // Escape closes it and gives the focus back; opened again, it shows what was read
  // without reading again.
  await page.keyboard.press("Escape");
  await info.waitFor({ state: "detached" });
  assert.ok(await about.evaluate((element) => element === document.activeElement), name);
  const reads = [];
  const count = (request) => {
    if (request.url().includes("/api/web/fn/")) reads.push(request.url());
  };
  page.on("request", count);
  await about.click();
  await info.getByText("How fumi handled it").waitFor();
  page.off("request", count);
  assert.deepEqual(reads, [], name);
  await info.getByRole("button", { name: "Close" }).click();
  await info.waitFor({ state: "detached" });
  await page.getByText("Device: Chromium on Linux").waitFor();
  assert.equal(await page.getByText("the mail is written in HTML").count(), 0, name);
  // A web address in the text is a link that opens in a new tab (the owner, 2026-12-12
  // 10:22 UTC), ending where the sentence goes on; the same when the Worker renders the
  // page, which the browser then takes over.
  const securityUrl =
    "https://codehost.example.invalid/settings/security?device=4f1c2a7e9b3d4c5f8a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f";
  const textLinks = () =>
    page
      .locator("main p a")
      .evaluateAll((links) =>
        links.map((a) => [a.textContent, a.getAttribute("href"), a.target, a.rel]),
      );
  const linked = [[securityUrl, securityUrl, "_blank", "noopener noreferrer"]];
  assert.deepEqual(await textLinks(), linked, name);
  await page.reload();
  await page.getByText("Device: Chromium on Linux").waitFor();
  assert.deepEqual(await textLinks(), linked, name);
  // The code copies here as on the row.
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await page.getByRole("button", { name: "Copy code 482913" }).click();
  await page.getByRole("status").getByText("Copied 482913").waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "482913", name);
  await page.getByText("Copied 482913").waitFor({ state: "detached" });
  // A tap on a code's notification opens the page with `copy=code`: the code is copied
  // as the page opens, and the request leaves the address, so a reload copies nothing.
  const mailPage = new URL(page.url()).pathname;
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await page.goto(`${access.origin}${mailPage}?copy=code`);
  await page.getByRole("status").getByText("Copied 482913").waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "482913", name);
  await page.waitForURL((url) => url.pathname === mailPage && url.search === "");
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await page.reload();
  await page.getByRole("button", { name: "Copy code 482913" }).waitFor();
  assert.equal(await page.getByText("Copied 482913").count(), 0, name);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "", name);
  // The mail's ID, as fumi's MCP tools take it, copies from More, which then closes.
  const mailId = new URL(page.url()).pathname.slice("/m/".length);
  assert.match(mailId, /^mail_synthetic-/, name);
  await pick(page, "Copy mail ID");
  // The status names what was copied, not the ID again, which would push the line wider
  // than a phone.
  await page.getByRole("status").getByText("Copied mail ID", { exact: true }).waitFor();
  assert.equal(await sideways(), false, name);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), mailId, name);
  assert.equal(await page.getByRole("dialog").count(), 0, name);
  // The place of the app stays marked while a mail is open.
  assert.deepEqual(
    await page
      .locator("nav a[aria-current]")
      .evaluateAll((links) => links.map((a) => a.textContent)),
    ["All mail"],
    name,
  );
  // A mail opened by its address alone has all mail beside it on a wide window.
  if (panes) await pane.locator('a[aria-current="page"]').waitFor();
  await shot("mail-page");
  // Back goes to the list, and the link of a row opens the next mail: one written in
  // HTML only, shown as text, with its attachments named.
  // From a mail opened by its address alone, back is To do, the home screen.
  const leaveMail = async () => {
    if (panes) return;
    await backLink.click();
    await page.getByRole("heading", { name: "To do", exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/", name);
    await page.getByRole("link", { name: "All mail", exact: true }).click();
  };
  await leaveMail();
  await pane.getByText("Synthetic subject 20").waitFor();
  await page.getByRole("link", { name: /【約定のお知らせ】国内株式/ }).click();
  await page.getByRole("heading", { name: "【約定のお知らせ】国内株式" }).waitFor();
  // Its HTML is in a frame that runs no scripts, as tall as the mail; the link opens
  // outside it. Its logo loads through fumi; the 1 px tracking image is gone.
  const mailFrame = page.frameLocator("iframe");
  await mailFrame.getByRole("cell", { name: "約定単価" }).waitFor();
  assert.equal(
    await mailFrame.getByRole("link", { name: "取引報告書を見る" }).getAttribute("target"),
    "_blank",
    name,
  );
  assert.equal(await mailFrame.locator("img").count(), 2, name);
  assert.match(
    await mailFrame.locator("img").first().getAttribute("src"),
    /^\/api\/web\/mail\/mail_[A-Za-z0-9-]+\/image\/[0-9a-f]{32}$/,
    name,
  );
  // The logo through fumi, and the stamp attached to the mail (`cid:`), both drawn.
  const drawn = await mailFrame.locator("img").evaluateAll((images) =>
    Promise.all(
      images.map(async (image) => {
        if (!image.complete)
          await new Promise((done) => {
            image.addEventListener("load", done);
            image.addEventListener("error", done);
          });
        return [image.getAttribute("src").replace(/[0-9a-f]{32}$/, "<key>"), image.naturalWidth];
      }),
    ),
  );
  assert.deepEqual(
    drawn.map(([src, width]) => [src.replace(/mail_[A-Za-z0-9-]+/, "mail_<id>"), width]),
    [
      ["/api/web/mail/mail_<id>/image/<key>", 120],
      ["/api/web/mail/mail_<id>/inline/1", 48],
    ],
    name,
  );
  assert.ok(imagesFetched.includes("https://img.sample-sec.example.com/logo.png"), name);
  assert.ok(!imagesFetched.some((url) => url.includes("tracker")), name);
  // The frame is fitted again at the animation frame after the images arrived.
  await page.waitForTimeout(300);
  const fitted = await page.locator("iframe").evaluate((frame) => ({
    frame: frame.getBoundingClientRect().height,
    mail: frame.contentDocument.documentElement.getBoundingClientRect().height,
  }));
  assert.ok(Math.abs(fitted.frame - fitted.mail) <= 1, `${name} ${JSON.stringify(fitted)}`);
  // The mail's lines start under the subject and end as far from the right edge, as the
  // text does (owner, 2026-12-12 03:29 UTC).
  const inset = await page.evaluate(() => {
    const frame = document.querySelector("iframe").getBoundingClientRect();
    const subject = document.querySelector("main h1").parentElement.getBoundingClientRect();
    return {
      left: frame.left - subject.left,
      right: subject.right - frame.right,
    };
  });
  const gutter = panes ? 20 : 16;
  assert.deepEqual(inset, { left: gutter, right: gutter }, name);
  // The frame follows the app's scheme: in the dark one, light grounds and borders become
  // dark (a yellow highlight too) and text that would be hard to read light, also beside
  // a small icon, while the brand's dark header and the text on a gradient stay; in the light one, the mail is as
  // written.
  const colours = await page.locator("iframe").evaluate((frame) => {
    const document = frame.contentDocument;
    const computed = (element, property) =>
      document.defaultView.getComputedStyle(element).getPropertyValue(property);
    const header = document.querySelector("body > div");
    const box = document.querySelector(".box");
    const highlight = [...document.querySelectorAll("span")].find(
      (span) => span.textContent === "要確認",
    );
    const picture = [...document.querySelectorAll("p")].find(
      (paragraph) => paragraph.textContent === "グラデーションの上の文字",
    );
    const icon = [...document.querySelectorAll("p")].find(
      (paragraph) => paragraph.textContent === "アイコン付きの行",
    );
    return {
      icon: [computed(icon, "background-image").slice(0, 15), computed(icon, "color")],
      highlight: computed(highlight, "background-color"),
      highlightText: computed(highlight, "color"),
      picture: computed(picture, "color"),
      ready: frame.hasAttribute("data-ready"),
      ground: computed(document.documentElement, "background-color"),
      text: computed(document.querySelector("p"), "color"),
      header: computed(header, "background-color"),
      headerText: computed(header, "color"),
      border: computed(box, "border-top-color"),
    };
  });
  assert.deepEqual(
    colours,
    colorScheme === "dark"
      ? {
          icon: ['url("data:image', "rgb(214, 214, 214)"],
          highlight: "rgb(40, 40, 10)",
          highlightText: "rgb(216, 220, 225)",
          picture: "rgb(51, 51, 51)",
          ready: true,
          ground: "rgb(23, 25, 28)",
          text: "rgb(216, 220, 225)",
          header: "rgb(11, 61, 145)",
          headerText: "rgb(255, 255, 255)",
          border: "rgb(46, 51, 57)",
        }
      : {
          icon: ['url("data:image', "rgb(51, 51, 51)"],
          highlight: "rgb(255, 255, 0)",
          highlightText: "rgb(31, 35, 40)",
          picture: "rgb(51, 51, 51)",
          ready: true,
          ground: "rgb(255, 255, 255)",
          text: "rgb(31, 35, 40)",
          header: "rgb(11, 61, 145)",
          headerText: "rgb(255, 255, 255)",
          border: "rgb(208, 215, 222)",
        },
    name,
  );
  // The script of that HTML would have renamed the window.
  assert.equal(await page.title(), "【約定のお知らせ】国内株式 · fumi", name);
  assert.equal(await page.evaluate(() => window.pwnedBy), undefined, name);
  // Its Cc address is on the page with the others.
  assert.deepEqual(
    await facts(page.locator("main h1 ~ dl")),
    [
      "From",
      "sender@example.invalid",
      "To",
      "sample-sec@example.invalid",
      "Cc",
      "family@example.invalid",
    ],
    name,
  );
  // The files lie over the text: the picture itself for an image, a type for the rest, and
  // how many pages a PDF has, which PDF.js reads in the page.
  const files = page.locator("section[aria-label=Attachments] li");
  await files.getByText("2 pages · 48 kB").waitFor();
  assert.ok(
    (await files.first().boundingBox()).y < (await page.locator("iframe").boundingBox()).y,
    name,
  );
  await page.waitForFunction(() =>
    [...document.querySelectorAll("section[aria-label=Attachments] img")].every(
      (image) => image.complete,
    ),
  );
  const longName =
    "an-attachment-name-without-any-space-that-is-far-too-long-for-one-line-of-a-phone.xlsx";
  assert.deepEqual(
    await files.evaluateAll((all) =>
      all.map((file) => [
        file.textContent,
        file.querySelector("img")?.naturalWidth ?? null,
        file.querySelector("a[aria-label^=Download]")?.getAttribute("aria-label") ?? null,
      ]),
    ),
    [
      ["PDF取引報告書_20261211.pdf2 pages · 48 kB", null, "Download 取引報告書_20261211.pdf"],
      // The stamp the HTML shows (`cid:`) is not listed again.
      [`XLSX${longName}3.4 MB`, null, `Download ${longName}`],
      ["receipt-photo.png2.8 kB", 800, "Download receipt-photo.png"],
    ],
    name,
  );
  assert.deepEqual(problems, [], name);
  await shot("mail-page-attachments");
  // Every control of the page and of the app's places is at least 44 px each way.
  const small = await page.evaluate(() =>
    [...document.querySelectorAll("nav a, main a, main button, header a")]
      .filter((control) => control.checkVisibility())
      .map((control) => [
        control.getAttribute("aria-label") ?? control.textContent,
        control.getBoundingClientRect(),
      ])
      .filter(([, box]) => box.width < 44 || box.height < 44)
      .map(([label, box]) => `${label} ${Math.round(box.width)}x${Math.round(box.height)}`),
  );
  assert.deepEqual(small, [], name);
  // Every canvas the selector names shows its PDF page's blue bar: drawn, not blank.
  const drawnBlue = (selector) => {
    const canvases = [...document.querySelectorAll(selector)];
    return (
      canvases.length > 0 &&
      canvases.every((canvas) => {
        const scale = canvas.width / 595;
        const [red, , blue] = canvas
          .getContext("2d")
          .getImageData(Math.round(200 * scale), Math.round(100 * scale), 1, 1).data;
        return blue > 100 && red < 100;
      })
    );
  };
  // A tap on the PDF opens its pages over the window, each drawn as wide as the window
  // allows; its Japanese line needs a CMap, one of PDF.js's data files from fumi.
  await page.getByRole("button", { name: "Show 取引報告書_20261211.pdf" }).click();
  const pdfViewer = page.getByRole("dialog", { name: "取引報告書_20261211.pdf" });
  await pdfViewer.getByRole("listitem", { name: "Page 1 of 2" }).waitFor();
  assert.equal(await pdfViewer.locator("ol li").count(), 2, name);
  // A page is drawn when it comes near the screen: the first at once, the second on the
  // way down.
  await page.waitForFunction(drawnBlue, "dialog[open] ol li:first-child canvas");
  await shot("attachment-pdf");
  await pdfViewer.getByRole("listitem", { name: "Page 2 of 2" }).scrollIntoViewIfNeeded();
  await page.waitForFunction(drawnBlue, "dialog[open] canvas");
  const pageWidth = await pdfViewer
    .locator("canvas")
    .first()
    .evaluate((canvas) => canvas.clientWidth);
  assert.equal(pageWidth, Math.min(900, sizes[size].viewport.width - 16), name);
  assert.ok(
    requested.some((url) =>
      url.includes(`/assets/pdfjs-${pdfjsVersion}/cmaps/UniJIS-UCS2-H.bcmap`),
    ),
    name,
  );
  // The keys move between the files, and stop at either end; the file has the focus, so
  // up, down and space scroll it.
  const viewer = page.locator("dialog[open]");
  const showing = (at, file) =>
    page.waitForFunction(
      ([place, label]) => {
        const dialog = document.querySelector("dialog[open]");
        const track = dialog?.querySelector("ul");
        return (
          dialog?.getAttribute("aria-label") === label &&
          dialog.textContent.includes(`${place + 1} of 3`) &&
          Math.abs(track.scrollLeft - place * track.clientWidth) < 2
        );
      },
      [at, file],
    );
  const { viewport } = sizes[size];
  const focused = () => page.evaluate(() => document.activeElement.getAttribute("aria-label"));
  await showing(0, "取引報告書_20261211.pdf");
  assert.equal(await focused(), "取引報告書_20261211.pdf", name);
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowRight");
  await showing(1, longName);
  assert.equal(await focused(), longName, name);
  await viewer.getByText("This type has no preview.").waitFor();
  assert.match(
    await viewer.getByRole("link", { name: "Download 3.4 MB" }).getAttribute("href"),
    /\/attachment\/2$/,
    name,
  );
  await shot("attachment-no-preview");
  // A phone turned, or a window resized, keeps the file that is shown.
  for (const turned of [{ width: 915, height: 412 }, { width: 700, height: 900 }, viewport]) {
    /* oxlint-disable no-await-in-loop -- One size after another. */
    await page.setViewportSize(turned);
    await page.waitForTimeout(300);
    await showing(1, longName);
    /* oxlint-enable no-await-in-loop */
  }
  await page.keyboard.press("ArrowRight");
  await showing(2, "receipt-photo.png");
  await page.keyboard.press("ArrowRight");
  // An image is as large as it fits.
  await viewer.getByRole("img", { name: "receipt-photo.png" }).waitFor();
  const shownBox = await viewer.getByRole("img").boundingBox();
  assert.ok(
    shownBox.width >= Math.min(800, viewport.width - 16) - 1 ||
      shownBox.height >= viewport.height - 180,
    `${name} ${JSON.stringify(shownBox)}`,
  );
  await shot("attachment-viewer");
  // The types at the foot lead to any of them, and the buttons of a wide window step.
  await viewer.getByRole("button", { name: "File 1: 取引報告書_20261211.pdf" }).click();
  await showing(0, "取引報告書_20261211.pdf");
  if (panes) {
    await viewer.getByRole("button", { name: "Next file" }).click();
    await showing(1, longName);
    await viewer.getByRole("button", { name: "Previous file" }).click();
    await showing(0, "取引報告書_20261211.pdf");
  } else if (sizes[size].hasTouch) {
    // A finger swipes to the next file and back, and past the first one nothing happens.
    const cdp = await context.newCDPSession(page);
    const swipe = async (by) => {
      const from = viewport.width / 2 - by / 2;
      const touch = (type, left) =>
        cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: type === "touchEnd" ? [] : [{ x: left, y: 400 }],
        });
      await touch("touchStart", from);
      for (let step = 1; step <= 8; step += 1)
        // oxlint-disable-next-line no-await-in-loop -- One finger, step by step.
        await touch("touchMove", from + (by * step) / 8);
      await touch("touchEnd", from + by);
    };
    await swipe(-260);
    await showing(1, longName);
    await swipe(260);
    await showing(0, "取引報告書_20261211.pdf");
    await swipe(260);
    await showing(0, "取引報告書_20261211.pdf");
    await cdp.detach();
  }
  await page.keyboard.press("Escape");
  await viewer.waitFor({ state: "hidden" });
  assert.equal(await focused(), "Show 取引報告書_20261211.pdf", name);
  await page.getByRole("button", { name: "Show receipt-photo.png" }).click();
  await showing(2, "receipt-photo.png");
  await viewer.getByRole("button", { name: "Close" }).click();
  await viewer.waitFor({ state: "hidden" });
  // A tap on an attachment saves it under its own name, with its bytes.
  const before = page.url();
  const [saved] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: "Download 取引報告書_20261211.pdf" }).click(),
  ]);
  assert.equal(saved.suggestedFilename(), "取引報告書_20261211.pdf", name);
  const savedPath = await saved.path();
  assert.deepEqual(await readFile(savedPath), statement, name);
  // The page stays where it was.
  assert.equal(page.url(), before, name);
  await scrollTo("mail", false);
  await shot("mail-page-html");
  // More shows the mail's text instead of its HTML, and back.
  await pick(page, "Show as plain text");
  await page.getByText("Shown as text; the mail is written in HTML.").waitFor();
  await page.getByText("数量 100 株").waitFor();
  assert.equal(await page.locator("iframe").count(), 0, name);
  await shot("mail-page-text");
  await pick(page, "Show as the sender wrote it");
  await mailFrame.getByRole("cell", { name: "約定単価" }).waitFor();
  // A mail's address works by itself, rendered on the Worker, and an ID that names no
  // mail says so.
  await page.reload();
  await page.getByRole("heading", { name: "【約定のお知らせ】国内株式" }).waitFor();
  // PDF.js has read the PDF, and the character maps its text asks for, before the page is
  // left, which would end their requests.
  await page.getByRole("button", { name: "Show 取引報告書_20261211.pdf" }).waitFor();
  await page.waitForLoadState("networkidle");
  await page.goto(`${access.origin}/m/mail_synthetic-none`);
  await page.getByText("There is no such mail.").waitFor();
  await leaveMail();
  await pane.getByText("【約定のお知らせ】国内株式").waitFor();
  assert.deepEqual(problems, [], name);

  // A hostile mail: what reaches the frame is only what the allow-list holds, nothing in
  // it runs, its remote images load only through fumi, and the one in its style sheet is
  // refused by the frame's policy.
  const hostileId = `synthetic-hostile-${name}`;
  const hostileKey = await insertMail(hostileId, start - 400 * 86_400_000, [
    "Synthetic Sender",
    "service@example.invalid",
    "Hostile HTML",
    "",
    undefined,
    {
      html: hostileMailHtml(new URL(access.origin).host),
      attachments: [
        {
          filename: null,
          mimeType: "image/png",
          contentId: "<hostile-stamp@example.invalid>",
          bytes: stamp,
        },
        {
          filename: null,
          mimeType: "image/svg+xml",
          contentId: "<hostile-svg@example.invalid>",
          bytes: Buffer.from(
            `<svg xmlns="http://www.w3.org/2000/svg" onload="parent.pwnedBy='svg part'"/>`,
          ),
        },
        // Declared as a PDF, but PDF.js cannot read it: its tile shows it as a file.
        {
          filename: "broken.pdf",
          mimeType: "application/pdf",
          bytes: Buffer.from("%PDF-1.4\nnot a PDF"),
        },
        // Declared as an image, but its bytes are none: its tile shows it as a file.
        { filename: "not-really.jpg", mimeType: "image/jpeg", bytes: Buffer.from("<b>x</b>") },
        { filename: "hostile.pdf", mimeType: "application/pdf", bytes: hostilePdf },
        // A PDF that needs a password is shown as a file.
        { filename: "locked.pdf", mimeType: "application/pdf", bytes: lockedPdf },
      ],
    },
  ]);
  await page.goto(`${access.origin}/m/mail_${hostileId}`);
  await page.frameLocator("iframe").getByText("Kept paragraph").waitFor();
  // Remote images load when they are about to be seen: scroll to the end and wait for
  // every shown one.
  await scrollTo("mail", true);
  await page.locator("iframe").evaluate((frame) =>
    Promise.all(
      [...frame.contentDocument.images]
        .filter((image) => image.getAttribute("src") && image.checkVisibility())
        .map((image) =>
          image.complete
            ? undefined
            : new Promise((done) => {
                image.addEventListener("load", done);
                image.addEventListener("error", done);
              }),
        ),
    ),
  );
  // The frame's own script-free document, read from this page (`allow-same-origin`).
  const found = await page.locator("iframe").evaluate(
    (frame, allowed) => {
      const document = frame.contentDocument;
      const wrong = [];
      for (const element of document.querySelectorAll("*")) {
        const tag = element.localName;
        if (
          element.namespaceURI !== "http://www.w3.org/1999/xhtml" ||
          !allowed.elements.includes(tag)
        )
          wrong.push(`element ${tag}`);
        for (const { name: attribute, value } of element.attributes) {
          if (
            !allowed.attributes.includes(attribute) &&
            !/^(?:aria|data)-/.test(attribute) &&
            !(allowed.on[tag] ?? []).includes(attribute)
          )
            wrong.push(`${tag}[${attribute}]`);
          if (attribute === "href" && !value.startsWith("#")) {
            const url = new URL(value);
            if (
              !["mailto:", "tel:", "https:", "http:"].includes(url.protocol) ||
              url.host === location.host
            )
              wrong.push(`href ${value}`);
          }
          if (
            ["src", "background"].includes(attribute) &&
            !value.startsWith("data:image/png;base64,") &&
            !value.startsWith(allowed.images) &&
            value !== allowed.stamp
          )
            wrong.push(`${attribute} ${value}`);
        }
      }
      return {
        wrong,
        links: [...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")),
        pwned: window.pwnedBy ?? null,
      };
    },
    {
      elements: [...allowedElements],
      attributes: [...allowedAttributes],
      on: allowedOn,
      images: `/api/web/mail/mail_${hostileId}/image/`,
      stamp: `/api/web/mail/mail_${hostileId}/inline/0`,
    },
  );
  assert.deepEqual(
    found,
    {
      wrong: [],
      links: [
        "https://shop.example.invalid/item?id=1",
        "mailto:someone@example.invalid",
        "tel:+81-3-0000-0000",
        "#kept",
        "https://shop.example.invalid/?a=1&b=2",
        "https://shop.example.invalid/",
      ],
      pwned: null,
    },
    name,
  );
  // Remote images on a public host came through fumi; none for tracking, none from a
  // private host, a port or fumi itself. The style sheet's image is refused by the
  // frame's policy, and is the only problem reported.
  const evil = (path) => `https://evil.example/${path}`;
  assert.deepEqual(
    [...new Set(imagesFetched.filter((url) => url.startsWith(evil(""))))].toSorted(),
    [
      "a.png?x=1&y=2",
      "body.png",
      "confirm.png",
      "divider.png",
      "dup-first.png",
      "inline.png",
      // Hidden by its inline style, for a style sheet to show on phones.
      "mobile.png",
      "photo.png",
      "protocol-relative.png",
      "quoted.png",
      "table.png",
    ].map(evil),
    name,
  );
  // A part declared as an image whose bytes are none is shown as a file: the
  // route refuses it (404), and the browser reports that.
  const hostileFiles = page.locator("section[aria-label=Attachments] li");
  // The stamp its HTML shows is not listed; the SVG part, which the frame does not show,
  // is a file.
  await hostileFiles.nth(0).getByText("(no name)", { exact: true }).waitFor();
  await hostileFiles.nth(2).getByText("JPG", { exact: true }).waitFor();
  assert.equal(await page.locator("section[aria-label=Attachments] img").count(), 0, name);
  await hostileFiles.nth(1).getByText("PDF", { exact: true }).waitFor();
  await hostileFiles.nth(4).getByText("PDF", { exact: true }).waitFor();
  const refused = [
    `404 ${access.origin}/api/web/mail/mail_${hostileId}/inline/3`,
    "console: Failed to load resource: the server responded with a status of 404 (Not Found)",
  ];
  assert.ok(problems.length > 0, name);
  for (const problem of problems.filter((entry) => !refused.includes(entry)))
    assert.match(problem, /evil\.example\/style\.png/, `${name} ${problem}`);
  problems.length = 0;
  // The hostile PDF is drawn, and nothing it asks for happens: no script, no dialog, no
  // window, no navigation, also when its page is tapped where its link lies.
  await hostileFiles.nth(3).getByText("2 pages").waitFor();
  await page.getByRole("button", { name: "Show hostile.pdf" }).click();
  const hostileViewer = page.getByRole("dialog", { name: "hostile.pdf" });
  await hostileViewer.getByRole("listitem", { name: "Page 1 of 2" }).waitFor();
  await page.waitForFunction(drawnBlue, "dialog[open] ol li:first-child canvas");
  const at = page.url();
  await hostileViewer.locator("canvas").first().click();
  await page.waitForLoadState("networkidle");
  assert.equal(page.url(), at, name);
  assert.equal(await page.evaluate(() => window.pwnedBy ?? null), null, name);
  // A PDF that needs a password, and bytes that are no PDF, are files to download.
  for (const [key, label] of [
    ["ArrowRight", "locked.pdf"],
    ["ArrowLeft", "hostile.pdf"],
    ["ArrowLeft", "not-really.jpg"],
    ["ArrowLeft", "broken.pdf"],
  ]) {
    /* oxlint-disable no-await-in-loop -- One file after another. */
    await page.keyboard.press(key);
    const one = page.getByRole("dialog", { name: label });
    await one.waitFor();
    if (label !== "hostile.pdf")
      await one
        .getByRole("document", { name: label })
        .getByText("This file cannot be shown.")
        .waitFor();
    /* oxlint-enable no-await-in-loop */
  }
  await page.waitForLoadState("networkidle");
  for (const problem of problems) assert.ok(refused.includes(problem), `${name} ${problem}`);
  problems.length = 0;
  await page.keyboard.press("Escape");
  await page.locator("dialog[open]").waitFor({ state: "detached" });
  assert.deepEqual(problems, [], name);
  await catalog.batch([
    catalog.prepare("DELETE FROM mail_extractions WHERE raw_key=?").bind(hostileKey),
    catalog.prepare("DELETE FROM archive_sources WHERE raw_key=?").bind(hostileKey),
  ]);

  // A mail written for a fixed width wider than a phone: the frame scales it down to fit,
  // and lets a line kept from wrapping, or a very long word, wrap, so nothing scrolls sideways (owner,
  // 2026-12-12 04:43 UTC). On a laptop the table fits as written.
  const wideId = `synthetic-wide-${name}`;
  const dot =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const wideKey = await insertMail(wideId, start - 401 * 86_400_000, [
    "Sample Newsletter",
    "news@example.invalid",
    "Wide newsletter",
    "",
    undefined,
    {
      html: `<!DOCTYPE html><html><body style="margin:0;font-family:sans-serif;font-size:15px">
<table width="640" cellpadding="0" cellspacing="0"><tr><td colspan="2" style="padding:12px">This week's picks, laid out for a 640 px column.</td></tr>
<tr><td><img src="${dot}" width="300" height="60" alt="Left column"></td><td><img src="${dot}" width="300" height="60" alt="Right column"></td></tr>
<tr><td colspan="2" id="long-word" style="word-wrap:break-word !important">Token: ${"AbCdEfGhIj".repeat(20)}</td></tr></table>
<div id="padded" style="width:100%;padding:0 20px">A box as wide as the mail, with padding beside it.</div>
<p><span id="kept-line" style="white-space:pre">A line the mail keeps from wrapping, much longer than a phone or a laptop frame is wide, written out in one piece, and then some more words so that it runs well past any frame.</span></p>
</body></html>`,
    },
  ]);
  await page.goto(`${access.origin}/m/mail_${wideId}`);
  await page.frameLocator("iframe").getByText("This week's picks").waitFor();
  await page.waitForFunction(() => document.querySelector("iframe")?.hasAttribute("data-ready"));
  // The fit is redone as the frame settles; read it once it has.
  await page.waitForTimeout(300);
  const wide = await page.locator("iframe").evaluate((frame) => {
    const root = frame.contentDocument.documentElement;
    return {
      zoom: Number(root.style.zoom || 1),
      // What scaling cannot bring in (the padded box) is cut off at the frame's edge,
      // where a finger or a wheel cannot scroll to it.
      clipped: frame.contentWindow.getComputedStyle(root).overflowX,
      broken: frame.contentWindow.getComputedStyle(
        frame.contentDocument.getElementById("long-word"),
      ).overflowWrap,
      wrapped: frame.contentWindow.getComputedStyle(
        frame.contentDocument.getElementById("kept-line"),
      ).whiteSpace,
      fitted: Math.abs(frame.getBoundingClientRect().height - root.getBoundingClientRect().height),
    };
  });
  assert.equal(wide.wrapped, "pre-wrap", name);
  // A 200-character word in the table breaks rather than widening it to 2,000 px.
  assert.equal(wide.broken, "anywhere", name);
  assert.equal(wide.clipped, "hidden", name);
  assert.ok(wide.fitted <= 1, `${name} ${JSON.stringify(wide)}`);
  if (name.startsWith("phone"))
    assert.ok(wide.zoom > 0.5 && wide.zoom < 0.7, `${name} ${wide.zoom}`);
  else assert.equal(wide.zoom, 1, name);
  await shot("mail-page-wide");
  assert.deepEqual(problems, [], name);
  await catalog.batch([
    catalog.prepare("DELETE FROM mail_extractions WHERE raw_key=?").bind(wideKey),
    catalog.prepare("DELETE FROM archive_sources WHERE raw_key=?").bind(wideKey),
  ]);

  // A mail laid out for 600 px inside a table as wide as the page, with no font of its
  // own: as Gmail shows it, it is laid out at 600 px and scaled down on a phone rather
  // than squeezed, in Gmail's 13 px sans-serif rather than the browser's serif (owner,
  // 2026-12-12 09:57 UTC). A cell wider than 800 px is a page-wide box, not a layout.
  const fluidId = `synthetic-fluid-${name}`;
  const fluidKey = await insertMail(fluidId, start - 402 * 86_400_000, [
    "Sample Notices",
    "notice@example.invalid",
    "Fixed column",
    "",
    undefined,
    {
      // Queries that say nothing of a phone layout leave it a 600 px layout.
      html: `<!DOCTYPE html><html><head><style>@media screen { p { margin: 0 0 8px } } @media (prefers-color-scheme: dark) { p { color: #ddd } }</style></head><body><table width="100%"><tr><td width="1000" align="center">
<table width="100%"><tr><td width="600"><p id="plain">Your request has been completed. Thank you for using the service.</p>
<img src="${dot}" width="600" height="60" alt="Banner"></td></tr></table></td></tr></table></body></html>`,
    },
  ]);
  await page.goto(`${access.origin}/m/mail_${fluidId}`);
  await page.frameLocator("iframe").getByText("Your request has been completed").waitFor();
  await page.waitForFunction(() => document.querySelector("iframe")?.hasAttribute("data-ready"));
  await page.waitForTimeout(300);
  const fluid = await page.locator("iframe").evaluate((frame) => {
    const root = frame.contentDocument.documentElement;
    const text = frame.contentWindow.getComputedStyle(
      frame.contentDocument.getElementById("plain"),
    );
    return {
      zoom: Number(root.style.zoom || 1),
      layout: root.style.minWidth,
      font: text.fontFamily,
      size: text.fontSize,
    };
  });
  assert.equal(fluid.font, "Arial, Helvetica, sans-serif", name);
  assert.equal(fluid.size, "13px", name);
  if (name.startsWith("phone")) {
    assert.equal(fluid.layout, "600px", name);
    assert.ok(fluid.zoom > 0.5 && fluid.zoom < 0.7, `${name} ${fluid.zoom}`);
  } else {
    assert.equal(fluid.layout, "", name);
    assert.equal(fluid.zoom, 1, name);
  }
  await shot("mail-page-fixed-column");
  assert.deepEqual(problems, [], name);
  await catalog.batch([
    catalog.prepare("DELETE FROM mail_extractions WHERE raw_key=?").bind(fluidKey),
    catalog.prepare("DELETE FROM archive_sources WHERE raw_key=?").bind(fluidKey),
  ]);
  // Mail written to reflow keeps its phone layout: a media query the frame matches, a
  // capped box, and a hidden 640 px block do not make it a 600 px layout.
  const responsiveId = `synthetic-responsive-${name}`;
  const responsiveKey = await insertMail(responsiveId, start - 403 * 86_400_000, [
    "Sample Notices",
    "notice@example.invalid",
    "Responsive column",
    "",
    undefined,
    {
      html: `<!DOCTYPE html><html><head><style>@media (max-width: 620px) { table.column { width: 100% !important } }</style></head><body>
<table class="column" width="600"><tr><td><p>This column reflows on a phone, as its media query says.</p></td></tr></table></body></html>`,
    },
  ]);
  // Without a media query: a 600 px cell in a table capped at 600 px, a hidden 640 px
  // block, and a 700 px image (fitted to its box by the frame's style).
  const cappedId = `synthetic-capped-${name}`;
  const cappedKey = await insertMail(cappedId, start - 404 * 86_400_000, [
    "Sample Notices",
    "notice@example.invalid",
    "Capped column",
    "",
    undefined,
    {
      html: `<!DOCTYPE html><html><body>
<table width="100%" style="max-width:600px"><tr><td width="600">This column is capped and reflows.</td></tr></table>
<div style="display:none;width:640px">Hidden</div><img src="${dot}" width="700" height="1" alt=""></body></html>`,
    },
  ]);
  // A cap wider than the column leaves it fixed: still a 600 px layout.
  const wideCapId = `synthetic-wide-cap-${name}`;
  const wideCapKey = await insertMail(wideCapId, start - 405 * 86_400_000, [
    "Sample Notices",
    "notice@example.invalid",
    "Wide cap",
    "",
    undefined,
    {
      html: `<!DOCTYPE html><html><body>
<div style="max-width:800px"><table width="100%"><tr><td width="600">This column is fixed under a wider cap.</td></tr></table></div></body></html>`,
    },
  ]);
  const reflowed = async (id, text) => {
    await page.goto(`${access.origin}/m/mail_${id}`);
    await page.frameLocator("iframe").getByText(text).waitFor();
    await page.waitForFunction(() => document.querySelector("iframe")?.hasAttribute("data-ready"));
    await page.waitForTimeout(300);
    return page.locator("iframe").evaluate((frame) => {
      const root = frame.contentDocument.documentElement;
      return { zoom: Number(root.style.zoom || 1), layout: root.style.minWidth };
    });
  };
  assert.deepEqual(
    await reflowed(responsiveId, "This column reflows"),
    { zoom: 1, layout: "" },
    name,
  );
  assert.deepEqual(
    await reflowed(cappedId, "This column is capped"),
    { zoom: 1, layout: "" },
    name,
  );
  const wideCap = await reflowed(wideCapId, "This column is fixed");
  assert.equal(wideCap.layout, name.startsWith("phone") ? "600px" : "", name);
  await catalog.batch(
    [responsiveKey, cappedKey, wideCapKey].flatMap((key) => [
      catalog.prepare("DELETE FROM mail_extractions WHERE raw_key=?").bind(key),
      catalog.prepare("DELETE FROM archive_sources WHERE raw_key=?").bind(key),
    ]),
  );
  await page.goto(`${access.origin}/mail`);
  await page.getByText("【約定のお知らせ】国内株式").waitFor();

  // Search, from the box at the top of the list, on the same screen: words are found in
  // bodies, live and imported, and marked where they were found. The list at rest has the
  // box alone over it, and the box opens every condition (ADR 0030).
  const box = page.getByRole("combobox", { name: "Search mail" });
  const conditions = page.getByRole("button", { name: "Conditions", exact: true });
  const isOpen = async () => (await conditions.getAttribute("aria-expanded")) === "true";
  /** A line of the open conditions, and one of its choices. */
  const line = (label) => page.getByRole("group", { name: label, exact: true });
  const choice = (where, label) => line(where).getByRole("button", { name: label, exact: true });
  const inForce = page.getByRole("list", { name: "Conditions" }).getByRole("listitem");
  const takeOff = (label) => page.getByRole("button", { name: `Take off ${label}`, exact: true });
  const suggested = page.getByRole("listbox", { name: "Suggestions" }).getByRole("option");
  const query = () => new URL(page.url()).searchParams.get("q");
  /** Every choice on screen, with those in force marked. */
  const choices = () =>
    page
      .locator("fieldset legend + div button")
      .evaluateAll((buttons) =>
        buttons.map(
          (button) =>
            (button.classList.contains("bg-text") ? "* " : "") +
            button.textContent.replace("…", ""),
        ),
      );
  const unfold = async () => {
    if (!(await isOpen())) await conditions.click();
    await line("State").waitFor();
  };
  const shut = async () => {
    await conditions.click();
    await line("State").waitFor({ state: "detached" });
  };
  /** Taps a choice, which applies at once and leaves the conditions open. */
  const choose = async (where, label) => {
    await unfold();
    await choice(where, label).click();
  };
  assert.equal(await isOpen(), false, name);
  assert.equal(await inForce.count(), 0, name);
  await conditions.click();
  assert.deepEqual(
    await choices(),
    [
      ...["From", "To", "Last 7 days", "Last 30 days", "Dates", "With files", "Mail", "SMS"],
      ...["To do", "Kept", "Done"],
      ...["Notified", "Not notified", "By a plugin", "Undecided or failed", "Spam"],
    ],
    name,
  );
  // The button shows them without the box, whose focus would raise a phone's keyboard; they
  // stand over the rows, not on them.
  assert.equal(await box.evaluate((input) => input === document.activeElement), false, name);
  const spam = await choice("Handling", "Spam").boundingBox();
  assert.ok((await page.locator("li[data-mail]").first().boundingBox()).y > spam.y + spam.height);
  // A target is 44 px tall: the pill and 4 px over and under it.
  for (const edge of [spam.y - 3, spam.y + spam.height + 3])
    assert.equal(
      // oxlint-disable-next-line no-await-in-loop -- One place after another.
      await page.evaluate(
        ([left, top]) => document.elementFromPoint(left, top).closest("button")?.textContent,
        [spam.x + spam.width / 2, edge],
      ),
      "Spam",
      name,
    );
  // Escape closes them from wherever the focus is in them.
  await choice("Handling", "Spam").focus();
  await page.keyboard.press("Escape");
  await line("State").waitFor({ state: "detached" });
  assert.equal(await conditions.evaluate((it) => it === document.activeElement), true, name);
  await conditions.click();
  await shot("conditions");
  await shut();
  await box.focus();
  await line("State").waitFor();
  // What is typed becomes suggestions in place of the lines; the first is words in mail.
  await box.fill("invoice");
  await line("State").waitFor({ state: "detached" });
  assert.deepEqual(
    await suggested.allTextContents(),
    ["Text contains invoice", "Subject contains invoice"],
    name,
  );
  await Promise.all([called(), box.press("Enter")]);
  await page.getByText("Invoice for September").waitFor();
  assert.equal(new URL(page.url()).pathname, "/mail", name);
  assert.equal(new URL(page.url()).search, "?q=invoice", name);
  // The search made, its rows have the screen: the lines and a phone's keyboard are gone.
  assert.equal(await isOpen(), false, name);
  assert.equal(await box.evaluate((input) => input === document.activeElement), false, name);
  assert.equal(await page.getByRole("link", { name: /^Example Cloud, / }).count(), 2, name);
  assert.deepEqual(await page.locator("li[data-mail] mark").allTextContents(), [
    "invoice",
    "invoice",
    "invoice",
  ]);
  assert.equal(await page.locator("li[data-mail] span[title='Imported']").count(), 1, name);
  assert.deepEqual(
    await page.locator("a[aria-current]").evaluateAll((links) => links.map((a) => a.textContent)),
    ["All mail"],
    name,
  );
  await shot("search");
  // A click on the "Imported" icon opens the mail too, like the rest of the row.
  const imported = await page.locator("li[data-mail] span[title='Imported']").boundingBox();
  await page.mouse.click(imported.x + imported.width / 2, imported.y + imported.height / 2);
  await page.waitForURL((url) => url.pathname.startsWith("/m/"));
  await page.waitForLoadState("networkidle");
  await page.goBack();
  await page.getByText("Invoice for September").waitFor();
  // Japanese words, and a search of headers alone, which shows the preview.
  await box.fill("発送準備");
  await Promise.all([called(), box.press("Enter")]);
  await page.locator("li[data-mail] mark", { hasText: "発送準備" }).waitFor();
  assert.equal(await page.locator("li[data-mail]").count(), 1, name);
  // Text is searched from three characters, so two are looked for in subjects.
  await page.getByRole("button", { name: "Clear the words" }).click();
  await page.getByText("[Example] Please verify your device").waitFor();
  assert.equal(new URL(page.url()).search, "", name);
  await box.fill("注文");
  assert.deepEqual(await suggested.allTextContents(), ["Subject contains 注文"], name);
  await Promise.all([called(), box.press("Enter")]);
  await takeOff("Subject 注文").waitFor();
  assert.equal(query(), "subject:注文", name);
  await page.getByText("ご注文の確認（注文番号 K-20481）").waitFor();
  assert.equal(await box.inputValue(), "", name);
  // The space of a Japanese keyboard is a space.
  await box.fill(`ご注文${String.fromCodePoint(0x3000)}確認`);
  assert.deepEqual(
    await suggested.allTextContents(),
    ["Text contains ご注文 確認", "Subject contains ご注文 確認"],
    name,
  );
  await box.press("Escape");
  await page.goto(`${access.origin}/mail?q=ab`);
  await page.getByText("Search for at least 3 characters.").waitFor();

  // A sender is suggested while words are typed, by name or address, most mails first; a
  // tap takes the words for the name they were, and keeps the words searched before.
  await box.fill("invoice");
  await Promise.all([called(), box.press("Enter")]);
  await page.getByText("Invoice for September").waitFor();
  await box.fill("invoice clo");
  await suggested.nth(3).waitFor();
  assert.deepEqual(
    await suggested.allTextContents(),
    [
      "Text contains invoice clo",
      "Subject contains clo",
      "From Example Cloudcloud@example.invalid",
      "From clock@example.invalid",
    ],
    name,
  );
  await shot("suggestions");
  // Escape leaves the query as it is, and the box says it again.
  await box.press("Escape");
  await suggested.first().waitFor({ state: "hidden" });
  assert.equal(await box.inputValue(), "invoice", name);
  assert.equal(query(), "invoice", name);
  await box.fill("invoice clo");
  await suggested.nth(3).waitFor();
  // Up goes round to the last one, Down back to the first.
  await box.press("ArrowUp");
  assert.equal(await suggested.nth(3).getAttribute("aria-selected"), "true", name);
  await box.press("ArrowDown");
  await box.press("ArrowDown");
  await box.press("ArrowDown");
  await Promise.all([called(), box.press("Enter")]);
  await takeOff("From cloud@example.invalid").waitFor();
  assert.equal(query(), "invoice from:cloud@example.invalid", name);
  assert.equal(await box.inputValue(), "invoice", name);
  // The conditions change before the rows of the new search arrive.
  const clouds = page.getByRole("link", { name: /^Example Cloud, / });
  await clouds.nth(1).waitFor({ state: "detached" });
  assert.equal(await clouds.count(), 1, name);
  // A condition of the name typed is suggested as well.
  await box.fill("invoice file");
  await suggested.getByText("With files", { exact: true }).click();
  await takeOff("With files").waitFor();
  assert.equal(query(), "invoice from:cloud@example.invalid has:attachment", name);
  await takeOff("With files").click();
  await takeOff("With files").waitFor({ state: "detached" });
  // The focus stays by the box when what had it goes away.
  assert.equal(await conditions.evaluate((it) => it === document.activeElement), true, name);

  // To, from its line: the box takes a person, whom mail named most first, and what is
  // typed as it is.
  const person = page.getByRole("combobox", { name: "To", exact: true });
  await choose("Who", "To…");
  assert.equal(await person.evaluate((input) => input === document.activeElement), true, name);
  await suggested.first().waitFor();
  await shot("condition-to");
  await person.fill("own");
  await suggested.nth(1).waitFor();
  assert.equal(await suggested.first().textContent(), "To contains own", name);
  await suggested.getByText("owner@example.invalid").first().click();
  await takeOff("To owner@example.invalid").waitFor();
  assert.deepEqual(
    await inForce.allTextContents(),
    ["Fromcloud@example.invalid", "Toowner@example.invalid"],
    name,
  );
  assert.equal(await box.inputValue(), "invoice", name);
  // The cross and Backspace in the empty box lead back to words.
  await choose("Who", "To owner@example.invalid");
  assert.equal(await person.inputValue(), "owner@example.invalid", name);
  await page.getByRole("button", { name: "Back to words" }).click();
  assert.equal(await box.inputValue(), "invoice", name);
  await choose("Who", "To owner@example.invalid");
  await person.fill("");
  await person.press("Backspace");
  assert.equal(await box.inputValue(), "invoice", name);
  await choose("Who", "To owner@example.invalid");
  await person.fill("own");
  await Promise.all([called(), person.press("Enter")]);
  await takeOff("To own").waitFor();
  // Enter with nothing typed takes the field off, and names nobody.
  await choose("Who", "To own");
  await person.fill("");
  await suggested.first().waitFor();
  await person.press("Enter");
  await takeOff("To own").waitFor({ state: "detached" });
  assert.equal(query(), "invoice from:cloud@example.invalid", name);

  // A choice applies at once and the lines stay, so the next one adds to it.
  await choose("When", "Last 7 days");
  await page.waitForURL(/after/);
  assert.match(query(), /^invoice from:cloud@example\.invalid after:\d{4}-\d{2}-\d{2}$/, name);
  await choice("What", "Mail").click();
  await page.waitForURL(/type=mail/);
  assert.deepEqual(
    (await choices()).filter((label) => label.startsWith("* ")),
    ["* From cloud@example.invalid", "* Last 7 days", "* Mail"],
    name,
  );
  await shot("conditions-chosen");
  await shut();
  assert.deepEqual(
    await inForce.allTextContents(),
    ["Fromcloud@example.invalid", "Last 7 days", "Mail"],
    name,
  );
  await shot("search-conditions");
  // Dates of the owner's choice, in the same place.
  await page.getByRole("button", { name: "Change Last 7 days" }).click();
  await choice("When", "Dates…").click();
  const dates = page.getByRole("form", { name: "Dates" });
  await dates.getByLabel("On or after").fill("2025-01-01");
  // A range that holds no day is not taken.
  const until = dates.getByLabel("Before", { exact: true });
  await until.fill("2025-01-01");
  await dates.getByRole("button", { name: "Show" }).click();
  assert.equal(await until.evaluate((input) => input.validity.rangeUnderflow), true, name);
  await until.fill("2025-02-01");
  await shot("condition-dates");
  await dates.getByRole("button", { name: "Show" }).click();
  await choice("When", "Jan 1, 2025 – Feb 1, 2025").waitFor();
  await dates.waitFor({ state: "detached" });
  assert.equal(await conditions.evaluate((it) => it === document.activeElement), true, name);
  assert.equal(
    query(),
    "invoice from:cloud@example.invalid after:2025-01-01 before:2025-02-01",
    name,
  );
  await shut();
  // Clear takes off the conditions, not the words.
  await page.getByRole("button", { name: "Clear", exact: true }).click();
  await inForce.first().waitFor({ state: "detached" });
  assert.equal(new URL(page.url()).search, "?q=invoice", name);
  // An operator typed in the box becomes a condition.
  await box.fill("invoice from:billing");
  assert.deepEqual(await suggested.allTextContents(), ["invoice from:billing"], name);
  await Promise.all([called(), box.press("Enter")]);
  await takeOff("From billing").waitFor();
  assert.equal(await box.inputValue(), "invoice", name);
  // Words typed stay when conditions are added to them, and words deleted are gone.
  await box.fill("receipt");
  await conditions.click();
  assert.equal(await box.inputValue(), "receipt", name);
  await choose("What", "With files");
  await page.waitForURL(/receipt/);
  assert.equal(query(), "receipt from:billing has:attachment", name);
  // The rows name the files when files are what is looked for, and only then.
  const named = page.getByText(/^取引報告書_20261211\.pdf, an-attachment-name/);
  await page.goto(`${access.origin}/mail?q=${encodeURIComponent("subject:約定")}`);
  await page.locator('li[data-mail="mail_synthetic-1"]').waitFor();
  assert.equal(await named.count(), 0, name);
  await page.goto(`${access.origin}/mail?q=${encodeURIComponent("subject:約定 has:attachment")}`);
  await named.waitFor();
  await shot("files-named");
  await page.goto(
    `${access.origin}/mail?q=${encodeURIComponent("receipt from:billing has:attachment")}`,
  );
  await takeOff("With files").waitFor();
  await page.waitForLoadState("networkidle");
  await box.fill("");
  await choose("What", "With files");
  await page.waitForURL((url) => !url.search.includes("receipt"));
  assert.equal(query(), "from:billing", name);
  // So do operators typed: they stay beside a person, and a choice takes one off again.
  await box.fill("invoice is:done");
  await conditions.click();
  await choice("Who", "From billing").click();
  await page.getByRole("button", { name: "Back to words" }).click();
  assert.equal(await box.inputValue(), "invoice is:done", name);
  await conditions.click();
  await choice("Who", "From billing").click();
  const sender = page.getByRole("combobox", { name: "From", exact: true });
  await sender.fill("");
  await sender.press("Enter");
  await page.waitForURL((url) => url.searchParams.get("q") === "invoice is:done");
  await box.fill("invoice is:kept");
  await conditions.click();
  await choice("State", "Done").waitFor();
  await choice("State", "Kept").click();
  await page.waitForURL((url) => url.searchParams.get("q") === "invoice");
  assert.equal(await box.inputValue(), "invoice", name);
  // Two characters are looked for in subjects here too.
  await box.fill("注文");
  await conditions.click();
  await choice("What", "With files").click();
  await page.waitForURL(/subject/);
  assert.equal(query(), "subject:注文 has:attachment", name);
  await shut();
  // One set in the address shows too, and a value with a space is quoted.
  await page.goto(
    `${access.origin}/mail?q=${encodeURIComponent('to:"Owner Name" before:2025-01-02 words')}`,
  );
  await takeOff("To Owner Name").waitFor();
  await takeOff("Before Jan 2, 2025").waitFor();
  assert.equal(await box.inputValue(), "words", name);
  // Operators that no choice writes show in words after the choices of their line.
  await page.goto(
    `${access.origin}/mail?q=${encodeURIComponent("invoice is:new,unmarked outcome:left -is:spam")}`,
  );
  await takeOff("New, Unmarked").waitFor();
  assert.equal(await box.inputValue(), "invoice", name);
  await choose("Handling", "Left, Not spam");
  await choice("Handling", "Left, Not spam").waitFor({ state: "detached" });
  await page.waitForURL((url) => !url.search.includes("outcome"));
  assert.equal(query(), "invoice is:new,unmarked", name);

  // A long address is cut and widens nothing, on the narrowest phone too.
  const long = `${"a-long-address".repeat(5)}@example.invalid`;
  if (!panes) await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(`${access.origin}/mail?q=from:${long}`);
  await takeOff(`From ${long}`).waitFor();
  assert.equal(await sideways(), false, name);
  await unfold();
  const cut = await choice("Who", `From ${long}`).boundingBox();
  const column = await pane.boundingBox();
  assert.ok(cut.x + cut.width <= column.x + column.width, `${name}: ${cut.x + cut.width}`);
  assert.equal(await sideways(), false, name);
  await page.setViewportSize(sizes[size].viewport);

  // On the list the same conditions write its query, and taking the last one off leads back
  // to all mail without an empty search.
  await page.goto(`${access.origin}/mail`);
  await page.getByText("【約定のお知らせ】国内株式").waitFor();
  const pressed = (where, label) =>
    line(where).locator('button[aria-pressed="true"]', { hasText: label });
  for (const [where, label, operator] of [
    ["Handling", "Not notified", "-outcome:notified"],
    // Another of the line takes its place, the spam flag included.
    ["Handling", "Undecided or failed", "outcome:unknown,failed"],
    ["Handling", "Spam", "is:spam"],
    ["State", "To do", "is:todo is:spam"],
    ["State", "Kept", "is:kept is:spam"],
    ["State", "Done", "is:done is:spam"],
  ]) {
    /* oxlint-disable no-await-in-loop -- One choice after another. */
    await choose(where, label);
    await pressed(where, label).waitFor();
    await page.waitForFunction(
      (expected) => new URLSearchParams(location.search).get("q") === expected,
      operator,
    );
    assert.equal(await line(where).locator('[aria-pressed="true"]').count(), 1, name);
    /* oxlint-enable no-await-in-loop */
  }
  // Another tap takes one off, also from the keyboard, which stays on it.
  await choice("Handling", "Spam").click();
  await pressed("Handling", "Spam").waitFor({ state: "detached" });
  await choice("State", "Done").press("Enter");
  await pressed("State", "Done").waitFor({ state: "detached" });
  assert.equal(
    await choice("State", "Done").evaluate((button) => button === document.activeElement),
    true,
    name,
  );
  await page.waitForURL((url) => url.search === "");
  await page.getByText("[Example] Please verify your device").waitFor();
  // A choice shows at once, and the next one is added to it while the list is still read.
  let answer;
  const held = new Promise((resolve) => {
    answer = resolve;
  });
  await page.route("**/api/web/fn/**", async (route) => {
    await held;
    await route.continue();
  });
  await choose("State", "Kept");
  await pressed("State", "Kept").waitFor();
  await choice("What", "With files").click();
  await pressed("What", "With files").waitFor();
  await choice("What", "With files").click();
  // What is typed meanwhile stays when the list comes.
  await choice("Who", "To…").click();
  await person.fill("own");
  answer();
  await page.unrouteAll({ behavior: "wait" });
  await page.waitForLoadState("networkidle");
  assert.equal(query(), "is:kept", name);
  assert.equal(await person.inputValue(), "own", name);
  await page.keyboard.press("Escape");
  await takeOff("Kept").click();
  await page.getByText("[Example] Please verify your device").waitFor();
  assert.equal(new URL(page.url()).search, "", name);

  // Down the list the box is still there, and so are the conditions it opens; a choice
  // starts at the top. A mail opened from the rows closes them.
  const scrolled = () =>
    page.evaluate(
      () =>
        (document.querySelector("[data-list-pane]").scrollHeight >
        document.querySelector("[data-list-pane]").clientHeight
          ? document.querySelector("[data-list-pane]").scrollTop
          : 0) + window.scrollY,
    );
  await page.locator("li[data-mail]").nth(30).scrollIntoViewIfNeeded();
  assert.ok((await scrolled()) > 200, name);
  // Playwright scrolls to what it clicks, so the box is looked for first.
  const stuck = await box.boundingBox();
  assert.ok(stuck.y >= 0 && stuck.y < 80, `${name}: box at ${stuck.y}`);
  await conditions.click();
  const inView = await choice("Who", "From…").boundingBox();
  assert.ok(inView.y > 0 && inView.y < 150, `${name}: conditions at ${inView.y}`);
  await choice("Handling", "Not notified").click();
  await page.waitForURL(/outcome/);
  await page.waitForFunction(() => window.scrollY === 0);
  await page.waitForLoadState("networkidle");
  assert.equal(await scrolled(), 0, name);
  // Opened at the top and scrolled away with the rows, they come back in one tap.
  await page.locator("li[data-mail]").nth(30).scrollIntoViewIfNeeded();
  await conditions.click();
  const back = await choice("Who", "From…").boundingBox();
  assert.ok(back.y > 0 && back.y < 150, `${name}: conditions at ${back.y}`);
  // A mail opened leaves what was typed and not searched.
  await box.fill("draft");
  await page.locator("li[data-mail] a").first().click();
  await page.waitForURL((url) => url.pathname.startsWith("/m/"));
  await page.goBack();
  await takeOff("Not notified").waitFor();
  assert.equal(await isOpen(), false, name);
  assert.equal(await box.inputValue(), "", name);

  // SMS alone keep State and Handling, and drop mail's own conditions.
  await choose("What", "SMS");
  await pressed("What", "SMS").waitFor();
  assert.equal(new URL(page.url()).search, "?type=sms&q=-outcome%3Anotified", name);
  assert.deepEqual(
    await page.locator("fieldset legend").allTextContents(),
    ["What", "State", "Handling"],
    name,
  );
  // Words are not found in SMS, so they are a search of mail.
  await box.fill("invoice");
  await Promise.all([called(), box.press("Enter")]);
  await page.waitForURL((url) => !url.search.includes("type"));
  assert.equal(query(), "invoice -outcome:notified", name);
  assert.deepEqual(problems, [], name);
  // A negation left in the box stays in place when a condition of SMS changes.
  await page.goto(`${access.origin}/mail?type=sms&q=-outcome:failed`);
  await choose("State", "Kept");
  await pressed("State", "Kept").waitFor();
  await page.waitForURL(/kept/);
  assert.equal(query(), "-outcome:failed is:kept", name);
  assert.equal(await box.inputValue(), "-outcome:failed", name);
  // The search's address from before leads to the same screen, which the Worker renders
  // from the address alone, and the mail opens from the results.
  await page.goto(`${access.origin}/search?q=${encodeURIComponent("billing console")}`);
  assert.equal(new URL(page.url()).pathname, "/mail", name);
  await page.locator("li[data-mail] mark", { hasText: "billing console" }).waitFor();
  await page.getByText("Your invoice for November is available").click();
  await page.getByRole("heading", { name: "Your invoice for November is available" }).waitFor();
  assert.equal(new URL(page.url()).pathname, "/m/mail_synthetic-4", name);
  assert.deepEqual(problems, [], name);
  await page.goto(`${access.origin}/mail`);
  await page.getByText("【約定のお知らせ】国内株式").waitFor();

  // Sent, from its place: a send through fumi with its delivery, and its page.
  const earlier = "On Tue, Nov 17, 2026 Sender <sender@example.invalid> wrote:";
  const showQuote = page.getByRole("button", { name: "Show quoted text", exact: true });
  const hideQuote = page.getByRole("button", { name: "Hide quoted text", exact: true });
  const sentInput = JSON.stringify({
    input: {
      to: ["first@example.invalid", "second@example.invalid"],
      cc: [],
      bcc: [],
      from_address: "owner@example.invalid",
      subject: "Synthetic quarterly report",
      payload: {
        text: `The quarterly report is attached in the next mail.\n\n${earlier}\n\n> When will it arrive?`,
        attachments: [],
      },
      headers: {},
    },
  });
  const followUpInput = JSON.stringify({
    input: {
      to: ["next@example.invalid"],
      cc: [],
      bcc: [],
      from_address: "owner@example.invalid",
      subject: "A second synthetic note",
      payload: { text: "Following up on the report.", attachments: [] },
      reply_message_id: "sent_send_synthetic-screens",
      headers: {
        "In-Reply-To": "<send-screens@fumi.invalid>",
        References: "<send-screens@fumi.invalid>",
      },
    },
  });
  await archive.put("outbound/sent/send_synthetic-follow-up/input.json", followUpInput);
  await archive.put("outbound/sent/send_synthetic-screens/input.json", sentInput);
  await catalog.batch([
    catalog
      .prepare(
        `INSERT OR IGNORE INTO outbound_operations (operation_id,principal_id,idempotency_key,input_hash,from_address,input_key,receipt_key,state,created_at,updated_at,subject,attachment_count,reply_parent_message_id,provider_message_id) VALUES ('send_synthetic-screens','user:synthetic','screens',?,'owner@example.invalid','outbound/sent/send_synthetic-screens/input.json','outbound/sent/send_synthetic-screens/receipt.json','accepted',?,?,'Synthetic quarterly report',0,'','<send-screens@fumi.invalid>')`,
      )
      .bind(createHash("sha256").update(sentInput).digest("hex"), start - 3_600_000, start),
    catalog.prepare(
      "INSERT OR IGNORE INTO outbound_recipients (operation_id,address,kind,state) VALUES ('send_synthetic-screens','first@example.invalid','to','delivered'),('send_synthetic-screens','second@example.invalid','to','bounced')",
    ),
    catalog
      .prepare(
        `INSERT OR IGNORE INTO outbound_operations (operation_id,principal_id,idempotency_key,input_hash,from_address,input_key,receipt_key,state,created_at,updated_at,subject,attachment_count,reply_parent_message_id,provider_message_id) VALUES ('send_synthetic-follow-up','user:synthetic','screens-follow-up',?,'owner@example.invalid','outbound/sent/send_synthetic-follow-up/input.json','outbound/sent/send_synthetic-follow-up/receipt.json','accepted',?,?,'A second synthetic note',0,'<send-screens@fumi.invalid>','<follow-up@fumi.invalid>')`,
      )
      .bind(createHash("sha256").update(followUpInput).digest("hex"), start - 2_700_000, start),
    catalog.prepare(
      "INSERT OR IGNORE INTO outbound_recipients (operation_id,address,kind,state) VALUES ('send_synthetic-follow-up','next@example.invalid','to','delivered')",
    ),
  ]);
  // A reply to the send, linked by its In-Reply-To as the reply links store it.
  const quotedUrl = "https://example.invalid/earlier";
  const quotedHtml = `<div class="gmail_quote">
  <div class="gmail_attr">On Tue, Nov 17, 2026 Sender &lt;sender@example.invalid&gt; wrote:<br></div>
  <blockquote class="gmail_quote" style="display:block !important">
  <p>The quarterly report is attached in the next mail.</p>
  <a href="${quotedUrl}">Earlier report</a><script>parent.quoteScript = true</script>
  <blockquote>When will it arrive?</blockquote></blockquote></div>`;
  const replyKey = await insertMail("synthetic-sent-reply", start - 1_800_000, [
    "Example Support",
    "owner@example.invalid",
    "Re: Synthetic quarterly report",
    undefined,
    undefined,
    {
      text: `Thank you, the report arrived.\n\n${earlier}\n> See ${quotedUrl}\n>> When will it arrive?`,
      html: `<div>Thank you, the report arrived.</div><br>${quotedHtml}`,
      attachments: [
        { filename: "notes.txt", mimeType: "text/plain", bytes: Buffer.from("Report notes") },
      ],
      headers: {
        messageId: "<reply-screens@example.invalid>",
        inReplyTo: "<send-screens@fumi.invalid>",
      },
    },
  ]);
  await catalog.batch([
    catalog
      .prepare(
        "INSERT INTO mail_reply_links (raw_key,message_id) VALUES (?,'<send-screens@fumi.invalid>')",
      )
      .bind(replyKey),
    catalog
      .prepare(
        "INSERT INTO mail_reply_link_sources (raw_key,manifest_key,version,updated_at) VALUES (?,'synthetic/manifest/synthetic-sent-reply',1,0)",
      )
      .bind(replyKey),
  ]);
  // The sent list's own answer: a refresh of the list before, which holds the reply of
  // the same subject, can still arrive first.
  const [sentList] = await Promise.all([
    page.waitForResponse(
      async (response) =>
        response.url().includes("/api/web/fn/") &&
        (await response.text().catch(() => "")).includes("sent_send_synthetic-screens"),
    ),
    page.getByRole("link", { name: "Sent", exact: true }).click(),
  ]);
  await page.getByText("Synthetic quarterly report").waitFor();
  assert.equal(new URL(page.url()).pathname, "/sent", name);
  await page.getByText("To first@example.invalid and 1 more").waitFor();
  const failed = page.locator("li[data-sent] span[title='Not delivered']");
  await failed.waitFor();
  // The word of an icon is its tooltip, so a pointer must reach it through the row's link.
  assert.ok(
    await failed.evaluate((element) => {
      const iconBox = element.getBoundingClientRect();
      return element.contains(
        document.elementFromPoint(iconBox.x + iconBox.width / 2, iconBox.y + iconBox.height / 2),
      );
    }),
    `${name}: the tooltip of a sent row's icon`,
  );
  await shot("sent");
  await pane.getByText("Synthetic quarterly report").click();
  await page.getByRole("heading", { name: "Synthetic quarterly report" }).waitFor();
  assert.equal(new URL(page.url()).pathname, "/sent/sent_send_synthetic-screens", name);
  await page.getByText("The quarterly report is attached in the next mail.").waitFor();
  await showQuote.waitFor();
  const question = page.getByText("When will it arrive?");
  assert.equal(await question.isVisible(), false, name);
  await showQuote.click();
  await question.waitFor();
  await hideQuote.click();
  await question.waitFor({ state: "hidden" });
  await page.getByText("Bounced").waitFor();
  // Its conversation includes the send itself, a follow-up and the reply.
  const conversation = page.getByRole("region", { name: "This conversation" });
  await conversation.getByRole("link", { name: /Example Support/ }).waitFor();
  assert.equal(await conversation.locator("li[aria-current='page']").count(), 1, name);
  await shot("sent-page");
  // Follow up through MCP with just the sent ID, never addresses or the body.
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await pick(page, "Copy sent mail ID");
  await page.getByRole("status").getByText("Copied sent mail ID").waitFor();
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    "sent_send_synthetic-screens",
    name,
  );
  assert.equal(await sideways(), false, name);
  // A link to another sent message reuses this route: what was said of the one before
  // goes with it.
  await conversation.getByRole("link", { name: /next@example.invalid/ }).click();
  await page.getByRole("heading", { name: "A second synthetic note" }).waitFor();
  assert.equal(await page.getByText("Copied sent mail ID").count(), 0, name);
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    "sent_send_synthetic-screens",
    name,
  );
  await pick(page, "Copy sent mail ID");
  await page.getByRole("status").getByText("Copied sent mail ID").waitFor();
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    "sent_send_synthetic-follow-up",
    name,
  );
  const backToSent = page.getByRole("link", { name: "Back to the list" });
  if (panes) await page.goBack();
  else await backToSent.click();
  await page.getByRole("heading", { name: "Synthetic quarterly report" }).waitFor();
  assert.equal(await page.getByText("Copied sent mail ID").count(), 0, name);
  // Back shows the cached list immediately. Wait for its refresh to finish
  // before page.goto leaves this document and aborts that request.
  await Promise.all([
    page.waitForEvent("requestfinished", (request) => request.url() === sentList.url()),
    panes ? page.goBack() : backToSent.click(),
  ]);
  await page.getByText("To first@example.invalid and 1 more").waitFor();
  assert.equal(new URL(page.url()).pathname, "/sent", name);
  // The reply's page shows the send it answers, and opens it.
  await page.goto(`${access.origin}/m/mail_synthetic-sent-reply`);
  await page.getByRole("heading", { name: "Re: Synthetic quarterly report" }).waitFor();
  // Above the text, as what it answers.
  const answered = page.getByRole("region", { name: "Earlier messages" });
  await answered.getByText("To first@example.invalid and 1 more").waitFor();
  const rowHeights = await answered
    .locator("a")
    .evaluateAll((links) => links.map((link) => link.getBoundingClientRect().height));
  for (const height of rowHeights) assert.ok(height >= 44, `${name} conversation row ${height}`);
  // Fold only the trailing quote inside the script-free frame. The page's own
  // keyboard control stays outside it and the separate attachment remains visible.
  await mailFrame.getByText("Thank you, the report arrived.").waitFor();
  await showQuote.waitFor();
  const quoteTarget = await showQuote.boundingBox();
  assert.ok(quoteTarget.height >= 44 && quoteTarget.width >= 44, name);
  assert.equal(await showQuote.getAttribute("aria-expanded"), "false", name);
  const frame = page.locator("iframe");
  assert.equal(await showQuote.getAttribute("aria-controls"), await frame.getAttribute("id"), name);
  const report = mailFrame.getByText("Earlier report");
  await report.waitFor({ state: "hidden" });
  await page.getByRole("link", { name: "Download notes.txt" }).waitFor();
  await shot("conversation");
  const folded = await frame.boundingBox();
  await showQuote.press("Enter");
  await report.waitFor();
  assert.equal(await hideQuote.getAttribute("aria-expanded"), "true", name);
  assert.ok((await frame.boundingBox()).height > folded.height, name);
  assert.equal(await report.getAttribute("target"), "_blank", name);
  assert.equal(await report.getAttribute("rel"), "noopener noreferrer", name);
  assert.equal(await mailFrame.locator("script").count(), 0, name);
  assert.equal(await page.evaluate(() => window.quoteScript), undefined, name);
  assert.equal(await sideways(), false, name);
  await hideQuote.click();
  await report.waitFor({ state: "hidden" });
  await page.emulateMedia({ media: "print", colorScheme });
  await report.waitFor();
  await page.emulateMedia({ media: "screen", colorScheme });
  await report.waitFor({ state: "hidden" });

  // The text keeps the original lines and their safe links, including on paper.
  await pick(page, "Show as plain text");
  await frame.waitFor({ state: "detached" });
  await showQuote.waitFor();
  const earlierLink = page.locator(`main p a[href="${quotedUrl}"]`);
  assert.equal(await earlierLink.isVisible(), false, name);
  await showQuote.click();
  await earlierLink.waitFor();
  assert.equal(await earlierLink.getAttribute("rel"), "noopener noreferrer", name);
  assert.equal(await earlierLink.getAttribute("target"), "_blank", name);
  await hideQuote.press("Space");
  await earlierLink.waitFor({ state: "hidden" });
  await page.emulateMedia({ media: "print", colorScheme });
  await earlierLink.waitFor();
  await page.emulateMedia({ media: "screen", colorScheme });
  await earlierLink.waitFor({ state: "hidden" });
  await answered.getByText("To first@example.invalid and 1 more").click();
  await page.getByRole("heading", { name: "Synthetic quarterly report" }).waitFor();
  assert.equal(new URL(page.url()).pathname, "/sent/sent_send_synthetic-screens", name);
  assert.deepEqual(problems, [], name);
  await catalog.batch(
    ["mail_reply_links", "mail_reply_link_sources", "mail_extractions", "archive_sources"].map(
      (table) => catalog.prepare(`DELETE FROM ${table} WHERE raw_key=?`).bind(replyKey),
    ),
  );
  await page.goto(`${access.origin}/mail`);
  await page.getByText("【約定のお知らせ】国内株式").waitFor();

  // A blockquote alone, a forward using Gmail's class and a reply below the
  // quote all stay visible. None of them is a quoted reply tail.
  const visibleQuote = async (kind, html, visible) => {
    const id = `synthetic-quote-${kind}-${name}`;
    const key = await insertMail(id, start - 410 * 86_400_000, [
      "Example Support",
      "owner@example.invalid",
      "Re: Report",
      "",
      undefined,
      { html },
    ]);
    await page.goto(`${access.origin}/m/mail_${id}`);
    await page.locator("iframe[data-ready]").waitFor();
    await mailFrame.getByText(visible).waitFor();
    assert.equal(await showQuote.count(), 0, name);
    await catalog.batch([
      catalog.prepare("DELETE FROM mail_extractions WHERE raw_key=?").bind(key),
      catalog.prepare("DELETE FROM archive_sources WHERE raw_key=?").bind(key),
    ]);
  };
  await visibleQuote(
    "ordinary",
    "<p>Read this</p><blockquote>Terms apply</blockquote>",
    "Terms apply",
  );
  await visibleQuote(
    "prose",
    '<p>Read this</p><p>On balance, this is what I wrote:</p><blockquote type="cite">My own words</blockquote>',
    "My own words",
  );
  await visibleQuote(
    "forward",
    '<p>FYI</p><div class="gmail_quote"><div class="gmail_attr">Forwarded message</div><blockquote>Full report</blockquote></div>',
    "Full report",
  );
  await visibleQuote(
    "inline",
    `<div>First answer</div>${quotedHtml}<div>Last answer</div>`,
    "Earlier report",
  );
  await visibleQuote(
    "extra",
    `<div>Thanks</div>${quotedHtml.replace("On Tue", "One more answer.<br>On Tue")}`,
    "One more answer.",
  );
  await visibleQuote(
    "alone",
    `<div style="display:none">Preview</div><div style="max-height:0;overflow:hidden">Preview</div><div style="opacity:0">Preview</div>${quotedHtml}`,
    "Earlier report",
  );
  await page.goto(`${access.origin}/mail`);
  await page.getByText("【約定のお知らせ】国内株式").waitFor();

  // A sign-in link (docs/sign-in-links.md#in-the-web-client): To do's button, which opens
  // it, and the mail page's links with their warnings. Synthetic, as stored.
  const signInUrl = `https://app.example.invalid/login/${"a1".repeat(10)}`;
  const otherUrl = `https://links.example.invalid/c/${"b2".repeat(10)}`;
  const signInKey = await insertMail("synthetic-sign-in", Date.now() - 2 * 60_000, [
    "Example App",
    "owner@example.invalid",
    "Sign in to Example App",
    "Click the button below to sign in. This link expires in 15 minutes.",
    undefined,
    { text: "Click the button below to sign in. This link expires in 15 minutes." },
  ]);
  await catalog
    .prepare(
      `INSERT INTO mail_sign_in_links (raw_key,raw_sha256,link_url,link_host,domain,addressed,candidates_json,hosts_json,cross_device,expires_at,lifetime_stated,updated_at)
       VALUES (?,?,?,'app.example.invalid','example.invalid',1,?,'[]',NULL,?,1,0)`,
    )
    .bind(
      signInKey,
      "a".repeat(64),
      signInUrl,
      JSON.stringify([
        { url: signInUrl, host: "app.example.invalid", label: "sign_in", words: [], offered: true },
        {
          url: otherUrl,
          host: "links.example.invalid",
          label: "neutral",
          words: [],
          offered: false,
        },
      ]),
      Date.now() + 13 * 60_000,
    )
    .run();
  await toDo.set();
  await page.goto(`${access.origin}/`);
  const open = page.getByRole("link", { name: "Sign in on app.example.invalid" });
  await open.waitFor();
  assert.equal(await open.getAttribute("href"), signInUrl, name);
  assert.equal(await open.getAttribute("target"), "_blank", name);
  assert.equal(await open.getAttribute("rel"), "noopener noreferrer", name);
  await shot("sign-in-to-do");
  // A tap on the line beside its button opens the mail.
  await page.getByText("Opens app.example.invalid").click();
  await page.getByRole("heading", { name: "Sign in to Example App" }).waitFor();
  const links = page.getByRole("region", { name: "Sign-in links" });
  await links.getByText("From example.invalid (verified)").waitFor();
  await links.getByText("The mail does not label this link as a sign-in.").waitFor();
  const pageOpen = links.getByRole("link", { name: "Open sign-in link on app.example.invalid" });
  assert.equal(await pageOpen.getAttribute("rel"), "noopener noreferrer", name);
  for (const height of await links
    .locator("a, button")
    .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height)))
    assert.ok(height >= 44, `${name} sign-in target ${height}`);
  await shot("sign-in-page");
  // Expired: gone from the top of To do, and on the page its host with nothing to open.
  await catalog
    .prepare(
      `UPDATE mail_sign_in_links SET link_url=NULL,candidates_json=NULL,hosts_json=?,expires_at=?
       WHERE raw_key=?`,
    )
    .bind(
      JSON.stringify([
        { host: "app.example.invalid", label: "sign_in", words: [] },
        { host: "links.example.invalid", label: "neutral", words: [] },
      ]),
      Date.now() - 60_000,
      signInKey,
    )
    .run();
  await page.goto(`${access.origin}/`);
  await page.getByText("Sign in to Example App").waitFor();
  assert.equal(await open.count(), 0, name);
  await toDo.clear();
  await page.goto(`${access.origin}/m/mail_synthetic-sign-in`);
  await links.getByText("Expired").waitFor();
  assert.equal(await links.getByRole("link").count(), 0, name);
  assert.equal(await links.getByRole("button").count(), 0, name);
  await shot("sign-in-expired");
  // Reservations (docs/reservations.md): the flights the mail's own data states, above its
  // body, for a sender Cloudflare authenticated. The body is the sender's and stays as it is.
  const airport = ([iataCode, city]) => ({ "@type": "Airport", name: city, iataCode });
  const leg = (
    flightNumber,
    origin = ["HND", "Tokyo Haneda"],
    departureTime = "20270115T130500Z",
    destination = ["SYD", "Sydney"],
    arrivalTime = "20270115T224000Z",
  ) => ({
    "@context": "http://schema.org",
    "@type": "FlightReservation",
    reservationNumber: "K7Q2MX",
    reservationStatus: "http://schema.org/Confirmed",
    reservationFor: {
      "@type": "Flight",
      flightNumber,
      airline: { "@type": "Airline", name: "Synthetic Air", iataCode: "SO" },
      departureAirport: airport(origin),
      departureTime,
      arrivalAirport: airport(destination),
      arrivalTime,
    },
  });
  const flightKey = await insertMail(`synthetic-flight-${name}`, Date.now(), [
    "Synthetic Air",
    "owner@example.invalid",
    "Your booking is confirmed",
    "Your itinerary is below.",
    undefined,
    {
      html: `<script type="application/ld+json">${JSON.stringify([
        leg(
          "21",
          ["HND", "Tokyo Haneda"],
          "20270115T130500Z",
          ["SYD", "Sydney"],
          "20270115T224000Z",
        ),
        leg("705", ["SYD", "Sydney"], "20270116T011500Z", ["HBA", "Hobart"], "20270116T030500Z"),
        // A number fumi cannot read is shown as it is, however long.
        {
          ...leg("Charter flight operated by Synthetic Air for Synthetic Tours"),
          reservationNumber: "ZZ9",
          reservationStatus: "http://schema.org/ReservationCancelled",
        },
        {},
      ])}</script><script type="application/ld+json">${JSON.stringify({
        "@type": "EventReservation",
        reservationNumber: "TK-55821",
        reservationFor: {
          "@type": "Event",
          name: "Harbour Lights Orchestra: New Year concert",
          startDate: "2027-03-05T19:00:00+1100",
          endDate: "2027-03-05T21:30:00+1100",
          location: { "@type": "Place", name: "Aoba City Hall", address: "1-2-3 Aoba" },
        },
      })}</script><p>Your itinerary is below.</p>`,
    },
  ]);
  await archive.put(
    flightKey,
    [
      "Received: from mta.example.invalid (192.0.2.7) by cloudflare-email.net (cloudflare) id synthetic",
      "Received-SPF: pass",
      "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=example.invalid; dmarc=pass header.from=example.invalid",
      "X-CF-SpamH-Score: 1",
      "From: Synthetic Air <sender@example.invalid>",
      "",
      "Body",
    ].join("\r\n"),
  );
  await page.goto(`${access.origin}/m/mail_synthetic-flight-${name}`);
  const flights = page.getByRole("region", { name: "Flights in this mail, K7Q2MX" });
  const words = await flights.innerText();
  for (const word of ["SO 21", "22:05", "Fri 15 Jan", "09:40", "SO 705", "14:05", "K7Q2MX"])
    assert.ok(words.includes(word), `${name} flight ${word}: ${words}`);
  assert.equal(await flights.getByRole("link").count(), 0, name);
  const copyReference = flights.getByRole("button", { name: "Copy booking reference K7Q2MX" });
  assert.ok((await copyReference.boundingBox()).height >= 44, name);
  await copyReference.click();
  await flights.getByText("Copied").waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "K7Q2MX", name);
  await page
    .getByRole("region", { name: "Event in this mail" })
    .getByText("Fri 5 Mar, 19:00 to 21:30")
    .waitFor();
  await page
    .getByRole("region", { name: "Flights in this mail, ZZ9" })
    .getByText("Cancelled")
    .waitFor();
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ),
    0,
    `${name} reservations scroll sideways`,
  );
  await shot("reservations");
  assert.deepEqual(problems, [], name);
  await catalog.batch(
    ["mail_previews", "mail_extractions", "archive_sources"].map((table) =>
      catalog.prepare(`DELETE FROM ${table} WHERE raw_key=?`).bind(flightKey),
    ),
  );
  await catalog.batch(
    ["mail_sign_in_links", "mail_previews", "mail_extractions", "archive_sources"].map((table) =>
      catalog.prepare(`DELETE FROM ${table} WHERE raw_key=?`).bind(signInKey),
    ),
  );
  await page.goto(`${access.origin}/mail`);
  await page.getByText("【約定のお知らせ】国内株式").waitFor();

  // Settings: who is signed in, and notifications. A phone has it at the top of To do, a
  // wide window among the places.
  const openAllMail = async () => {
    await page.getByRole("link", { name: "All mail", exact: true }).click();
    await page.getByText("【約定のお知らせ】国内株式").waitFor();
  };
  const openSettings = async () => {
    await page.getByRole("link", { name: "To do", exact: true }).click();
    await page.getByRole("heading", { name: "To do", exact: true }).waitFor();
    await page.getByRole("link", { name: "Settings" }).click();
  };
  await openSettings();
  await page.getByText("user:synthetic").waitFor();
  assert.equal(new URL(page.url()).pathname, "/settings", name);
  await shot("settings");
  // This Chromium refuses the permission, and the page says so (useDevices has the rest).
  await page.getByText("Notifications are blocked for fumi").waitFor();
  assert.equal(await page.getByRole("switch", { name: "Notify this device" }).isDisabled(), true);
  // An SMS from the owner's phone shows among the mail, newest here, and opens its page;
  // it is taken away again for the next visit.
  const smsId = "sms_5f1e0c1a-7d1b-4c3e-9a2b-0c4d5e6f7a8b";
  await catalog
    .prepare(
      `INSERT INTO sms_messages (sms_id, device_id, envelope_id, message_id, sender, recipient, sim_number, line_number, body, device_received_at, received_at, raw_key, raw_sha256)
       VALUES (?, 'synthetic-device', 'synthetic-envelope', 'synthetic-message', 'SyntheticBank', NULL, 1, '+817000000000', ?, ?, ?, 'sms/synthetic/raw.json', ?)`,
    )
    .bind(
      smsId,
      "Your verification code is 482913.\nDo not share it with anyone.",
      new Date().toISOString(),
      new Date().toISOString(),
      "a".repeat(64),
    )
    .run();
  await catalog
    .prepare(
      `INSERT INTO archive_sources (source_kind, source_namespace, external_id, raw_key, receipt_key, received_at, raw_state, receipt_state, raw_sha256, observed_pass, observed_revision)
       SELECT 'sms', 'sms-v1', substr(sms_id, 5), raw_key, 'sms/synthetic/receipt.json', received_at, 'present', 'valid', raw_sha256, 0, 0 FROM sms_messages`,
    )
    .run();
  // As the ingest stores it. The web client reads the stored preview and code.
  const previewSms = async () => {
    const row = await catalog
      .prepare("SELECT raw_key,body,received_at FROM sms_messages WHERE sms_id=?")
      .bind(smsId)
      .first();
    await catalog.prepare("DELETE FROM mail_previews WHERE raw_key=?").bind(row.raw_key).run();
    await smsPreviewStatement(catalog, row, Date.now()).run();
  };
  await previewSms();
  // The classifier flagged it, as its page says and a tap there explains.
  await catalog.batch([
    catalog
      .prepare(
        `INSERT INTO routing_dispatch_jobs(raw_key,source_sha256,extraction_updated_at,revision,state,failure_code,outcome,spam,updated_at)
         VALUES('sms/synthetic/raw.json',?,0,2,'complete','model_spam','leave',1,?)`,
      )
      .bind("a".repeat(64), Date.now()),
    catalog
      .prepare(
        `INSERT INTO routing_classifications(raw_key,policy_sha256,source_sha256,manifest_key,state,result_json,updated_at)
         VALUES('sms/synthetic/raw.json',?,?,'sms-v1','complete',?,?)`,
      )
      .bind(
        policySha,
        "a".repeat(64),
        JSON.stringify({
          outcome: "leave",
          category: null,
          urgent: false,
          evidenceCode: "model_spam",
        }),
        Date.now(),
      ),
  ]);
  await openAllMail();
  const smsRow = page.getByRole("link", { name: /^SMS from SyntheticBank, / });
  await smsRow.waitFor();
  assert.equal(await smsRow.getAttribute("href"), `/sms/${smsId}`, name);
  await shot("sms-row");
  await page
    .locator(`li[data-mail="${smsId}"]`)
    .getByText("Do not share it", { exact: false })
    .click();
  await page.getByRole("heading", { name: /^SMS from SyntheticBank/ }).waitFor();
  assert.equal(new URL(page.url()).pathname, `/sms/${smsId}`, name);
  assert.equal(await page.title(), "SMS from SyntheticBank · fumi", name);
  await page.getByText("+817000000000").waitFor();
  await page.locator("main").getByText("Do not share it with anyone.", { exact: false }).waitFor();
  await page.getByRole("button", { name: "Copy code 482913" }).waitFor();
  await shot("sms-page");
  const smsHandled = page.getByRole("button", { name: "Spam by the classifier", exact: true });
  await smsHandled.click();
  const smsInfo = page.getByRole("dialog", { name: "How fumi handled it" });
  await smsInfo.getByText("Left for routine review").waitFor();
  assert.deepEqual(
    await facts(smsInfo),
    [
      "Classifier",
      "Leave for routine reviewThe classifier flagged possible spam.Current policy · Model claude-synthetic-modelUpdated <time>",
      "Result",
      "Left for routine reviewThe classifier flagged possible spam.Last run used version 2 of the routing rules. This is the latest version.Updated <time>",
    ],
    name,
  );
  assert.equal(await smsInfo.getByText("Authentication and delivery").count(), 0, name);
  await shot("sms-info");
  await page.keyboard.press("Escape");
  await smsInfo.waitFor({ state: "detached" });
  assert.ok(await smsHandled.evaluate((element) => element === document.activeElement), name);
  // More opens the same.
  await pick(page, "How fumi handled it");
  await smsInfo.getByText("Left for routine review").waitFor();
  await page.keyboard.press("Escape");
  await smsInfo.waitFor({ state: "detached" });
  if (panes) await page.goBack();
  else await backLink.click();
  await smsRow.waitFor();
  assert.equal(new URL(page.url()).pathname, "/mail", name);
  // Exercise extraction too. Build the previews of the mail and the SMS from their text. A
  // zero amount still has a code to copy.
  const mailDigits = "07".repeat(4);
  const smsDigits = "09".repeat(3);
  const passwordKey = await insertMail("synthetic-password", Date.now(), [
    "SyntheticBank",
    "owner@example.invalid",
    "ワンタイムパスワードのお知らせ",
    undefined,
    undefined,
    { text: `ご利用店名：サンプル商店\nパスワード：${mailDigits}\n有効期限は10分です` },
  ]);
  await buildMailPreview({ MAIL_CATALOG: catalog, MAIL_ARCHIVE: archive }, passwordKey);
  await catalog
    .prepare("UPDATE sms_messages SET body=? WHERE sms_id=?")
    .bind(
      `パスワード：${smsDigits}\nご利用金額：${size === "phone" ? "0" : "1,234"}円\n加盟店：サンプル`,
      smsId,
    )
    .run();
  await previewSms();
  await toDo.set();
  const checkPassword = async (id, digits, kind) => {
    await page.goto(`${access.origin}/`);
    const row = page
      .getByRole("region", { name: "Codes and links" })
      .getByRole("listitem")
      .filter({ has: page.locator(`a[href$="/${id}"]`) });
    const copyDigits = async (container) => {
      await page.evaluate(() => navigator.clipboard.writeText(""));
      await container.getByRole("button", { name: `Copy code ${digits}`, exact: true }).click();
      await container.getByRole("status").getByText(`Copied ${digits}`).waitFor();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), digits, name);
    };
    await copyDigits(row);
    assert.equal(new URL(page.url()).pathname, "/", name);
    await row.getByRole("link").click();
    await page.getByRole("button", { name: "More" }).waitFor();
    await copyDigits(page.locator("main"));
    await pick(page, `Copy ${kind} ID`);
    await page.getByRole("status").getByText(`Copied ${kind} ID`).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), id, name);
    assert.equal(await sideways(), false, name);
  };
  await checkPassword(smsId, smsDigits, "SMS");
  await checkPassword("mail_synthetic-password", mailDigits, "mail");
  await page
    .locator("main")
    .getByText(/^Expires in /)
    .waitFor();
  await catalog
    .prepare("UPDATE mail_previews SET code_expires_at=? WHERE raw_key=?")
    .bind(Date.now() - 60_000, passwordKey)
    .run();
  await page.reload();
  await page.getByText("Code expired", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: /^Copy code / }).count(), 0, name);
  await catalog.batch(
    ["mail_previews", "mail_extractions", "archive_sources"].map((table) =>
      catalog.prepare(`DELETE FROM ${table} WHERE raw_key=?`).bind(passwordKey),
    ),
  );
  await toDo.clear();
  await page.goto(`${access.origin}/mail`);
  await smsRow.waitFor();

  // SMS keeps SMS alone, and its cross shows mail again; Mail leaves the SMS out.
  const mailRows = page.locator('li[data-mail^="mail_"]');
  await choose("What", "SMS");
  await pressed("What", "SMS").waitFor();
  assert.equal(new URL(page.url()).search, "?type=sms", name);
  await smsRow.waitFor();
  await mailRows.first().waitFor({ state: "detached" });
  await shot("conditions-sms");
  await shut();
  // A fresh read keeps SMS alone.
  await page.waitForLoadState("networkidle");
  await Promise.all([called(), pullDown()]);
  await settled();
  assert.equal(await mailRows.count(), 0, name);
  await smsRow.waitFor();
  await takeOff("SMS").click();
  await mailRows.first().waitFor();
  assert.equal(new URL(page.url()).search, "", name);
  await choose("What", "Mail");
  await pressed("What", "Mail").waitFor();
  assert.equal(new URL(page.url()).search, "?type=mail", name);
  await mailRows.first().waitFor();
  await smsRow.waitFor({ state: "detached" });
  // An SMS that routing has yet to reach has no line to tap: More says nothing is recorded.
  await catalog.batch(
    ["routing_dispatch_jobs", "routing_classifications"].map((table) =>
      catalog.prepare(`DELETE FROM ${table} WHERE raw_key='sms/synthetic/raw.json'`),
    ),
  );
  await page.goto(`${access.origin}/sms/${smsId}`);
  await page.getByRole("heading", { name: /^SMS from SyntheticBank/ }).waitFor();
  assert.equal(await smsHandled.count(), 0, name);
  await pick(page, "How fumi handled it");
  await smsInfo.getByText("fumi recorded nothing more", { exact: false }).waitFor();
  await page.keyboard.press("Escape");
  await smsInfo.waitFor({ state: "detached" });
  await catalog.batch([
    catalog.prepare("DELETE FROM sms_messages"),
    catalog.prepare("DELETE FROM archive_sources WHERE source_kind='sms'"),
  ]);
  // A kept mail is marked on its row and is the "To do" list (no start time is set, so no
  // other mail is new); its page says what is owed, and Done records the owner's decision.
  await catalog
    .prepare(
      `INSERT INTO mail_states(raw_key,kind,state,received_at,changed_at,actor,principal,note)
       VALUES('ingest/2026-12-11/synthetic-1/raw.eml','mail','kept',?,?,'synthetic-agent','service:synthetic','The owner must reply.')`,
    )
    .bind(new Date(start - 47 * 60_000).toISOString(), Date.now() - 60_000)
    .run();
  await page.goto(`${access.origin}/mail?q=is:todo`);
  await takeOff("To do").waitFor();
  assert.equal(await page.locator("li[data-mail]").count(), 1, name);
  const keptRow = page.locator('li[data-mail="mail_synthetic-1"]');
  await keptRow.getByRole("link", { name: /, kept, / }).waitFor();
  await pane.getByText("The owner must reply.").waitFor();
  await shot("to-do-search");
  // A start time before the mail, so Back to To do is offered (it reads new once taken
  // back); set after the To do list, where it would make the other mail new too.
  await catalog
    .prepare("INSERT INTO mail_state_start(id,start_at) VALUES(1,?)")
    .bind(new Date(start - 48 * 60_000).toISOString())
    .run();
  await page.goto(`${access.origin}/m/mail_synthetic-1`);
  const status = page.getByRole("region", { name: "Status" });
  await status.getByText("The owner must reply.").waitFor();
  await status.getByText("by synthetic-agent").waitFor();
  // Kept: Done and Back to To do, each one tap.
  const actions = page.getByRole("group", { name: "Actions" });
  assert.equal(await actions.getByRole("button", { name: "Keep" }).count(), 0, name);
  await shot("mail-state");
  await Promise.all([called(), actions.getByRole("button", { name: "Done" }).click()]);
  // Done goes on to the mail of the list beside it that still asks for something; opened by
  // its address on a phone, there is no list to go on in. The row says so too.
  if (panes) {
    await page.waitForURL((url) => url.pathname === "/m/mail_synthetic-0");
    await keptRow.getByRole("link", { name: /, done, / }).click();
  }
  await status.getByText("by web").waitFor();
  await actions.getByRole("button", { name: "Keep" }).waitFor();
  assert.equal(await actions.getByRole("button", { name: "Done" }).count(), 0, name);
  // Back to To do takes the decision back; Keep then keeps it with no note.
  // The buttons that came are deaf at first, as a second tap was meant for the ones before.
  await page.waitForTimeout(900);
  await Promise.all([called(), actions.getByRole("button", { name: "Back to To do" }).click()]);
  await actions.getByRole("button", { name: "Done" }).waitFor();
  await page.waitForTimeout(900);
  await Promise.all([called(), actions.getByRole("button", { name: "Keep" }).click()]);
  await actions.getByRole("button", { name: "Back to To do" }).waitFor();
  assert.equal(await actions.getByRole("button", { name: "Keep" }).count(), 0, name);
  if (sizes[size].hasTouch) {
    // All mail with a start time: mail since it is new, the kept mail is marked.
    // A finger swipes the kept row left to Done, left again back to To do (it came after
    // the start time), and right to Keep; a mouse drag does nothing.
    await page.goto(`${access.origin}/mail`);
    const row = page.locator('li[data-mail="mail_synthetic-1"]');
    await row.getByRole("link", { name: /, kept, / }).waitFor();
    await shot("list-states");
    const cdp = await context.newCDPSession(page);
    const swipe = async (by) => {
      const bounds = await row.boundingBox();
      const middle = bounds.y + bounds.height / 2;
      const center = bounds.x + bounds.width / 2;
      const touch = (type, left) =>
        cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: type === "touchEnd" ? [] : [{ x: left, y: middle }],
        });
      await touch("touchStart", center);
      for (let step = 1; step <= 8; step += 1)
        // oxlint-disable-next-line no-await-in-loop -- One finger, step by step.
        await touch("touchMove", center + (by * step) / 8);
      await touch("touchEnd", center + by);
    };
    await swipe(-200);
    await row.getByRole("link", { name: /, done, / }).waitFor();
    await swipe(-200);
    await row.getByRole("link", { name: /, to do, / }).waitFor();
    // Short of the threshold the row slides back and nothing changes.
    await swipe(40);
    await swipe(200);
    await row.getByRole("link", { name: /, kept, / }).waitFor();
    const history = await catalog
      .prepare("SELECT to_state,actor FROM mail_state_changes ORDER BY id")
      .all();
    assert.deepEqual(
      history.results.slice(-3).map((change) => `${change.to_state}:${change.actor}`),
      ["done:web", "new:web", "kept:web"],
      name,
    );
    // The page did not open: a swipe is no tap.
    assert.equal(new URL(page.url()).pathname, "/mail", name);
  }
  await catalog.batch([
    catalog.prepare("DELETE FROM mail_states"),
    catalog.prepare("DELETE FROM mail_state_changes"),
    catalog.prepare("DELETE FROM mail_state_start"),
  ]);
  // Before the context closes: closing ends a request still on its way, such as the
  // router reading ahead for a link the pointer passed over.
  assert.deepEqual(problems, [], name);
  await context.close();
}

/**
 * Opens a mail from the list while one of its images and its conversation are still on
 * their way: the mail shows without either (owner, 2026-12-24 11:30 UTC), and each is
 * added when it arrives.
 */
async function openBeforeItsParts() {
  const context = await browser.newContext({ ...sizes.phone, colorScheme: "dark" });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const problems = [];
  page.on("pageerror", (error) => problems.push(`error: ${error.message}`));
  const askedKey = await insertMail("synthetic-early-asked", start - 406 * 86_400_000, [
    "Example Support",
    "support@example.invalid",
    "Which size do you need?",
    "",
    undefined,
    { text: "Small or large?", headers: { messageId: "<early-asked@example.invalid>" } },
  ]);
  // Two older ones and a later one of the same conversation.
  const others = [];
  for (const [index, at, subject, answered] of [
    [0, start - 408 * 86_400_000, "The first question", "early-asked"],
    [1, start - 407 * 86_400_000, "The second question", "early-asked"],
    [2, start + 60_500, "It has arrived", "early"],
  ])
    others.push([
      // oxlint-disable-next-line no-await-in-loop -- A fixed handful of rows, in order.
      await insertMail(`synthetic-early-other-${index}`, at, [
        "Example Support",
        "support@example.invalid",
        subject,
        "",
      ]),
      answered,
    ]);
  const mailKey = await insertMail("synthetic-early", start + 60_000, [
    "Example Support",
    "support@example.invalid",
    "Your order with a slow picture",
    "",
    undefined,
    {
      // A body as tall as the frame, as newsletters write it: the image does not change
      // the body's own size, and it names none of its own.
      html: `<!DOCTYPE html><html style="height:100%"><body style="height:100%"><p>The order is on its way.</p><img src="${slowImage}" alt=""></body></html>`,
      headers: {
        messageId: "<early@example.invalid>",
        inReplyTo: "<early-asked@example.invalid>",
      },
    },
  ]);
  await catalog.batch(
    [[mailKey, "early-asked"], ...others].flatMap(([key, answered]) => [
      catalog
        .prepare("INSERT INTO mail_reply_links (raw_key,message_id) VALUES (?,?)")
        .bind(key, `<${answered}@example.invalid>`),
      catalog
        .prepare(
          `INSERT INTO mail_reply_link_sources (raw_key,manifest_key,version,updated_at)
           SELECT raw_key,manifest_key,1,0 FROM mail_extractions WHERE raw_key=?`,
        )
        .bind(key),
    ]),
  );
  await catalog
    .prepare("INSERT INTO mail_state_start(id,start_at) VALUES(1,?)")
    .bind(new Date(start).toISOString())
    .run();
  await page.goto(`${access.origin}/`);
  const row = page.getByText("Your order with a slow picture");
  await row.waitFor();
  // The conversation is the only answer of a mail's page that names the mail it answers.
  // Held as an answer: Playwright's own routing would change the request's headers.
  const cdp = await context.newCDPSession(page);
  const held = [];
  cdp.on("Fetch.requestPaused", async ({ requestId }) => {
    const { body, base64Encoded } = await cdp.send("Fetch.getResponseBody", { requestId });
    const text = Buffer.from(body, base64Encoded ? "base64" : "utf8").toString("utf8");
    if (text.includes("Which size do you need?")) held.push(requestId);
    else await cdp.send("Fetch.continueRequest", { requestId });
  });
  await cdp.send("Fetch.enable", {
    patterns: [{ urlPattern: "*/api/web/fn/*", requestStage: "Response" }],
  });
  await row.click();
  await page.locator("iframe[data-ready]").waitFor();
  await page.frameLocator("iframe").getByText("The order is on its way.").waitFor();
  const image = page.frameLocator("iframe").locator("img");
  assert.equal(await image.evaluate((element) => element.complete), false);
  // A gray place until it is there, and then as the mail has it.
  const ground = () => image.evaluate((element) => element.style.backgroundColor);
  assert.notEqual(await ground(), "");
  const conversation = page.getByRole("region", { name: "Earlier messages" });
  assert.equal(await conversation.count(), 0);
  answerSlowImage();
  // The frame grows until the whole image shows.
  await page.waitForFunction(() => {
    const frame = document.querySelector("iframe");
    const picture = frame.contentDocument.querySelector("img");
    return (
      picture.naturalWidth === 600 &&
      picture.getBoundingClientRect().bottom <= frame.getBoundingClientRect().height + 1
    );
  });
  assert.equal(await ground(), "");
  assert.equal(await conversation.count(), 0);
  const release = async () => {
    // oxlint-disable-next-line no-await-in-loop -- Waits for the answer to be held.
    while (held.length === 0) await page.waitForTimeout(20);
    await cdp.send("Fetch.continueRequest", { requestId: held.shift() });
  };
  await release();
  await conversation.getByText("Which size do you need?").waitFor();
  // The last two before it stand above its text until the rest is asked for, and what
  // came after it below.
  assert.equal(await conversation.getByRole("listitem").count(), 2);
  await conversation.getByRole("button", { name: "Show 1 earlier" }).click();
  await conversation.getByText("The first question").waitFor();
  assert.equal(await conversation.getByRole("listitem").count(), 3);
  const later = page.getByRole("region", { name: "Later messages" });
  await later.getByText("It has arrived").waitFor();
  const placeOf = async (part) => (await part.boundingBox()).y;
  const bodyAt = await placeOf(page.locator("iframe"));
  assert.ok((await placeOf(conversation)) < bodyAt && bodyAt < (await placeOf(later)));
  // Keep reads the page again: the conversation stays while its new answer is held.
  await page.getByRole("group", { name: "Actions" }).getByRole("button", { name: "Keep" }).click();
  await page.getByRole("region", { name: "Status" }).getByText("by web").waitFor();
  assert.equal(await conversation.count(), 1);
  assert.ok(await conversation.isVisible());
  await release();
  await cdp.send("Fetch.disable");
  // Opened by its address, the server sends the page before the conversation and adds it
  // to the same answer. For a browser: the server waits for everything for a robot, which
  // it takes headless Chromium for.
  const direct = await browser.newContext({
    ...sizes.phone,
    colorScheme: "dark",
    userAgent: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/143.0.0.0",
  });
  const opened = await direct.newPage();
  opened.setDefaultTimeout(15_000);
  opened.on("pageerror", (error) => problems.push(`direct: ${error.message}`));
  opened.on("console", (message) => {
    if (message.type() === "error" && !/^Blocked script execution/.test(message.text()))
      problems.push(`direct console: ${message.text()}`);
  });
  await opened.goto(`${access.origin}/m/mail_synthetic-early`);
  await opened.locator("iframe[data-ready]").waitFor();
  await opened
    .getByRole("region", { name: "Earlier messages" })
    .getByText("Which size do you need?")
    .waitFor();
  await direct.close();
  assert.deepEqual(problems, []);
  await catalog.batch([
    catalog.prepare("DELETE FROM mail_states"),
    catalog.prepare("DELETE FROM mail_state_changes"),
    catalog.prepare("DELETE FROM mail_state_start"),
  ]);
  await catalog.batch(
    [askedKey, mailKey, ...others.map(([key]) => key)].flatMap((key) =>
      ["mail_reply_links", "mail_reply_link_sources", "mail_extractions", "archive_sources"].map(
        (table) => catalog.prepare(`DELETE FROM ${table} WHERE raw_key=?`).bind(key),
      ),
    ),
  );
  await context.close();
}

/**
 * Working through To do from the middle of the list: what is decided leaves, and the rest
 * stays where it is. On a wide window, the list and the mail beside it are panes of their
 * own for the wheel, the keyboard and Back.
 */
async function workThroughToDo(size) {
  const context = await browser.newContext({ ...sizes[size], colorScheme: "light" });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const problems = [];
  page.on("pageerror", (error) => problems.push(`error: ${error.message}`));
  const panes = size === "laptop";
  const pane = page.locator("[data-list-pane]");
  const reader = page.locator("[data-open-pane]");
  const cdp = await context.newCDPSession(page);
  const scrollList = (top) =>
    page.evaluate(
      ([beside, to]) =>
        (beside ? document.querySelector("[data-list-pane]") : window).scrollTo(0, to),
      [panes, top],
    );
  const topOf = async (row) => (await row.boundingBox()).y;
  const settled = async (row, was, what) => {
    const id = await row.getAttribute("data-mail");
    await page
      .waitForFunction(
        ([mail, top]) => {
          const now = document.querySelector(`li[data-mail="${mail}"]`)?.getBoundingClientRect();
          return now && Math.abs(now.top - top) < 2;
        },
        [id, was],
        { timeout: 3_000 },
      )
      .catch(() => {});
    const by = (await topOf(row)) - was;
    assert.ok(Math.abs(by) < 2, `${size}: ${what} by ${by} px`);
  };
  const fresh = page.getByRole("region", { name: "New" });
  const kept = page.getByRole("region", { name: "Kept" });
  const rowOf = (index) => page.locator(`li[data-mail="mail_synthetic-${index}"]`);
  const swipe = async (row, by) => {
    const { x, y, width, height } = await row.boundingBox();
    const touch = (type, moved) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: type === "touchEnd" ? [] : [{ x: x + width / 2 + moved, y: y + height / 2 }],
      });
    await touch("touchStart", 0);
    // oxlint-disable-next-line no-await-in-loop -- One finger, step by step.
    for (let step = 1; step <= 8; step += 1) await touch("touchMove", (by * step) / 8);
    await touch("touchEnd", by);
  };
  const codeKey = "ingest/2026-12-11/synthetic-0/raw.eml";
  await catalog
    .prepare("INSERT INTO mail_state_start(id,start_at) VALUES(1,?)")
    .bind(new Date(start - 48 * 3_600_000).toISOString())
    .run();
  await page.goto(`${access.origin}/`);
  await fresh.getByRole("listitem").first().waitFor();
  await page.waitForLoadState("networkidle");

  // Keep on the first row on screen: it goes up to Kept, and the rows after it stay.
  await scrollList(900);
  const first = 14;
  await page.evaluate(
    ([beside, id]) => {
      const row = document.querySelector(`li[data-mail="${id}"]`).getBoundingClientRect();
      const under = document.querySelector("header").getBoundingClientRect().bottom;
      (beside ? document.querySelector("[data-list-pane]") : window).scrollBy(0, row.top - under);
    },
    [panes, `mail_synthetic-${first}`],
  );
  const next = rowOf(first + 1);
  const nextAt = await topOf(next);
  if (panes) {
    await rowOf(first).click();
    await page
      .getByRole("group", { name: "Actions" })
      .getByRole("button", { name: "Keep" })
      .click();
  } else await swipe(rowOf(first), 200);
  await kept.locator(rowOf(first)).waitFor();
  await settled(next, nextAt, "Keep moved the list");

  if (!panes) {
    // Undo takes it back, under the row that came down in its place, which stays.
    const above = rowOf(first - 1);
    const aboveAt = await topOf(above);
    await page.getByRole("button", { name: "Undo" }).click();
    await fresh.locator(rowOf(first)).waitFor();
    await kept.waitFor({ state: "detached" });
    await settled(above, aboveAt, "Undo moved the list");
    // A code that expires leaves by itself, and the rows below it stay.
    await catalog
      .prepare("UPDATE mail_previews SET code_expires_at=? WHERE raw_key=?")
      .bind(Date.now() + 6_000, codeKey)
      .run();
    await page.reload();
    const codes = page.getByRole("region", { name: "Codes and links" });
    await codes.waitFor();
    await page.waitForLoadState("networkidle");
    await scrollList(900);
    const held = await topOf(next);
    await codes.waitFor({ state: "detached" });
    await settled(next, held, "an expired code moved the list");
    await catalog
      .prepare("UPDATE mail_previews SET code_expires_at=NULL WHERE raw_key=?")
      .bind(codeKey)
      .run();
    // Undo of Keep on a done mail writes back the note it was done with.
    await catalog
      .prepare(
        `INSERT INTO mail_states(raw_key,kind,state,received_at,changed_at,actor,principal,note)
         VALUES('ingest/2026-12-11/synthetic-2/raw.eml','mail','done',?,?,'synthetic-agent','service:synthetic','Paid.')`,
      )
      .bind(new Date(start - 94 * 60_000).toISOString(), Date.now() - 60_000)
      .run();
    await page.goto(`${access.origin}/mail`);
    await rowOf(2)
      .getByRole("link", { name: /, done, / })
      .waitFor();
    await page.waitForLoadState("networkidle");
    // Only what is still owed is written on a row.
    assert.equal(await rowOf(2).getByText("Paid.").count(), 0);
    await swipe(rowOf(2), 200);
    await rowOf(2)
      .getByRole("link", { name: /, kept, / })
      .waitFor();
    await page.getByRole("button", { name: "Undo" }).click();
    await rowOf(2)
      .getByRole("link", { name: /, done, / })
      .waitFor();
    await page.getByRole("button", { name: "Undo" }).waitFor({ state: "detached" });
    const noted = async () =>
      (
        await catalog
          .prepare(
            "SELECT state,note FROM mail_states WHERE raw_key='ingest/2026-12-11/synthetic-2/raw.eml'",
          )
          .first()
      ).note;
    // oxlint-disable-next-line no-await-in-loop -- The row shows it before it is written.
    for (let tries = 0; (await noted()) !== "Paid."; tries += 1) {
      assert.ok(tries < 50, "the note is back");
      // oxlint-disable-next-line no-await-in-loop -- Waits for the write.
      await page.waitForTimeout(50);
    }
  } else {
    // A mail taller than the window scrolls in its pane: the page itself never does.
    await scrollList(0);
    await rowOf(1).click();
    await page.locator("iframe[data-ready]").waitFor();
    assert.ok(await reader.evaluate((element) => element.scrollHeight > element.clientHeight));
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight),
      "the page scrolls beside its panes",
    );
    // Printed, it is the mail alone, without pages of the list beside it.
    const printed = (await page.pdf()).toString("latin1").match(/\/Type\s*\/Page\b/g).length;
    // One page or two, as the mail's few lines above its text come out.
    assert.ok(printed === 1 || printed === 2, `pages of the printed mail: ${printed}`);
    // All of the mail is on the paper, whatever its shape, and nothing to press.
    await page.emulateMedia({ media: "print" });
    assert.equal(await pane.isVisible(), false);
    assert.equal(await page.getByRole("group", { name: "Actions" }).count(), 0);
    await page.getByRole("region", { name: "Attachments" }).waitFor();
    assert.ok(await reader.evaluate((element) => element.scrollHeight === element.clientHeight));
    await page.emulateMedia({ media: "screen" });
    // The keyboard goes on in the mail that was opened, not after every row of the list.
    await page.keyboard.press("PageDown");
    await page.waitForFunction(() => document.querySelector("[data-open-pane]").scrollTop > 0);
    await page.keyboard.press("Tab");
    assert.ok(await reader.evaluate((element) => element.contains(document.activeElement)));
    // The list is where it was scrolled to, also after Back to the mail before.
    await scrollList(600);
    await rowOf(16).click();
    await page.getByRole("heading", { name: "Synthetic subject 16" }).waitFor();
    await scrollList(1200);
    const seen = rowOf(26);
    const seenAt = await topOf(seen);
    await page.goBack();
    await page.locator("iframe[data-ready]").waitFor();
    await page.waitForTimeout(300);
    await settled(seen, seenAt, "Back moved the list");
    // Settings and Back: the same list stands beside the mail.
    const places = page.getByRole("navigation", { name: "Places" });
    await places.getByRole("link", { name: "Settings" }).click();
    await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
    await page.goBack();
    await fresh.getByRole("listitem").first().waitFor();
    assert.equal(await places.locator("a[aria-current]").textContent(), "To do");
    // A reload keeps the list's place too.
    await page.goto(`${access.origin}/mail`);
    await page.locator("li[data-mail]").nth(49).waitFor({ state: "attached" });
    await scrollList(900);
    await page.waitForTimeout(100);
    const listTop = () => page.evaluate(() => document.querySelector("[data-list-pane]").scrollTop);
    const before = await listTop();
    assert.ok(before > 500, "the list did not scroll");
    await page.reload();
    await page.waitForLoadState("networkidle");
    assert.ok(Math.abs((await listTop()) - before) < 2, "a reload moved the list");
    // A list that could not be read beside a mail says so and is read again on a tap.
    await page.route("**/api/web/fn/**", (route) => route.abort());
    await page.goto(`${access.origin}/m/mail_synthetic-1`);
    await page.getByText("The list could not be loaded.").waitFor();
    await page.unroute("**/api/web/fn/**");
    await page.getByRole("button", { name: "Try again" }).click();
    await pane.locator('a[aria-current="page"]').waitFor();
  }
  // From an opened mail to the ones around it, and with Done to the next one.
  await page.goto(`${access.origin}/`);
  await rowOf(18).click();
  const subject = (index) =>
    page.getByRole("heading", { name: `Synthetic subject ${index}`, exact: true }).waitFor();
  await subject(18);
  // The bar of the mail stands where a phone has the app's places.
  assert.equal(await page.getByRole("navigation", { name: "Places" }).count(), panes ? 1 : 0);
  const step = (name) => page.getByRole("link", { name, exact: true }).click();
  await step("Next mail");
  await subject(19);
  await step("Previous mail");
  await subject(18);
  await step("Previous mail");
  await subject(17);
  await step("Next mail");
  await subject(18);
  const actions = page.getByRole("group", { name: "Actions" });
  const stateOf = async (index) =>
    (
      await catalog
        .prepare("SELECT state FROM mail_states WHERE raw_key=?")
        .bind(`ingest/2026-12-11/synthetic-${index}/raw.eml`)
        .first()
    )?.state ?? "new";
  // A second tap of the same hand decides nothing on the mail that came.
  await actions.getByRole("button", { name: "Done" }).click();
  await subject(19);
  await actions.getByRole("button", { name: "Done" }).click();
  await page.waitForTimeout(500);
  await subject(19);
  assert.deepEqual([await stateOf(18), await stateOf(19)], ["done", "new"], size);
  // Undo takes it back and shows it again.
  await page.getByRole("button", { name: "Undo" }).click();
  await subject(18);
  await actions.getByRole("button", { name: "Done" }).waitFor();
  assert.equal(await stateOf(18), "new", size);
  await page.waitForTimeout(800);
  await actions.getByRole("button", { name: "Done" }).click();
  await subject(19);
  // However many were read, Back is the list, where the mail is gone.
  const back = () => page.getByRole("link", { name: "Back to the list" }).click();
  if (panes) await pane.locator('li[data-mail="mail_synthetic-19"] a[aria-current]').waitFor();
  else await back();
  await rowOf(19).waitFor();
  await rowOf(18).waitFor({ state: "detached" });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));

  // Undo from the list takes it back without leaving the list. Where the next mail is read
  // slowly, a tap as it comes was meant for the one before; and an owner who went on while
  // Done was still being written stays where they are.
  const address = () => new URL(page.url()).pathname;
  if (!panes) {
    await page.getByRole("button", { name: "Undo" }).click();
    await rowOf(18).waitFor();
    assert.equal(address(), "/");
    assert.equal(await stateOf(18), "new");
    await rowOf(18).click();
    await subject(18);
    await actions.getByRole("button", { name: "Done" }).click();
    await subject(19);
    await back();
    await rowOf(18).waitFor({ state: "detached" });
  }
  const slow = { GET: 0, POST: 0 };
  await page.route("**/api/web/fn/**", async (route) => {
    await new Promise((resolve) => {
      setTimeout(resolve, slow[route.request().method()]);
    });
    // The page may be gone by then.
    await route.continue().catch(() => {});
  });
  await rowOf(20).click();
  await subject(20);
  // Longer than the bar is deaf, so that it counts from the mail's coming, not from the tap.
  slow.GET = 1_200;
  await actions.getByRole("button", { name: "Done" }).click();
  await subject(21);
  await actions.getByRole("button", { name: "Done" }).click();
  await page.waitForTimeout(900);
  await subject(21);
  assert.equal(await stateOf(21), "new");
  Object.assign(slow, { GET: 0, POST: 1_000 });
  await actions.getByRole("button", { name: "Done" }).click();
  if (panes) await rowOf(12).click();
  else await back();
  await page.getByRole("status").getByText("Done", { exact: true }).waitFor();
  await page.waitForTimeout(500);
  assert.equal(address(), panes ? "/m/mail_synthetic-12" : "/");
  assert.deepEqual(
    [await stateOf(20), await stateOf(21), await stateOf(22)],
    ["done", "done", "new"],
  );
  slow.POST = 0;
  await page.unrouteAll({ behavior: "wait" });

  // Undo on the page writes back the note a mail was done with; refused by a newer
  // decision, it says so and shows that one.
  const noteOf = async () =>
    await catalog
      .prepare(
        "SELECT state,note FROM mail_states WHERE raw_key='ingest/2026-12-11/synthetic-3/raw.eml'",
      )
      .first();
  await catalog
    .prepare(
      `INSERT INTO mail_states(raw_key,kind,state,received_at,changed_at,actor,principal,note)
       VALUES('ingest/2026-12-11/synthetic-3/raw.eml','mail','done',?,?,'synthetic-agent','service:synthetic','Paid.')`,
    )
    .bind(new Date(start - 141 * 60_000).toISOString(), Date.now() - 60_000)
    .run();
  await page.goto(`${access.origin}/m/mail_synthetic-3`);
  const status = page.getByRole("region", { name: "Status" });
  await status.getByText("Paid.", { exact: true }).waitFor();
  const keep = actions.getByRole("button", { name: "Keep" });
  await keep.click();
  await status.getByText("by web", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Undo" }).click();
  await status.getByText("Paid.", { exact: true }).waitFor();
  assert.deepEqual(await noteOf(), { state: "done", note: "Paid." }, size);
  await keep.click();
  await actions.getByRole("button", { name: "Back to To do" }).waitFor();
  await catalog
    .prepare(
      "UPDATE mail_states SET state='done',note='Refunded.' WHERE raw_key='ingest/2026-12-11/synthetic-3/raw.eml'",
    )
    .run();
  await page.getByRole("button", { name: "Undo" }).click();
  await page.getByText("Someone changed it meanwhile; this is the latest.").waitFor();
  await status.getByText("Refunded.", { exact: true }).waitFor();

  if (!panes) {
    // Nothing covers the bar, and it fits, also on the narrowest phone and on a tablet.
    await catalog
      .prepare(
        "UPDATE mail_states SET state='kept' WHERE raw_key='ingest/2026-12-11/synthetic-3/raw.eml'",
      )
      .run();
    for (const width of [320, 360, 768, 1000]) {
      // oxlint-disable-next-line no-await-in-loop -- One width after the other.
      await page.setViewportSize({ width, height: 900 });
      // oxlint-disable-next-line no-await-in-loop
      await page.reload();
      const sent = actions.getByRole("button", { name: "Done" });
      // oxlint-disable-next-line no-await-in-loop
      await sent.waitFor();
      // oxlint-disable-next-line no-await-in-loop
      await pick(page, "Copy mail ID");
      const note = page.getByRole("status").filter({ hasText: "Copied mail ID" });
      // oxlint-disable-next-line no-await-in-loop
      await note.waitFor();
      // oxlint-disable-next-line no-await-in-loop
      const [button, notice] = [await sent.boundingBox(), await note.boundingBox()];
      assert.ok(notice.y + notice.height < button.y, `the notice covers Done at ${width} px`);
      assert.ok(
        // oxlint-disable-next-line no-await-in-loop
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        `the bar is wider than ${width} px`,
      );
    }
    await page.setViewportSize(sizes[size].viewport);
    // With no next mail to go on to, "Back to To do" takes the place of Done: a double tap
    // does not take Done back.
    await page.reload();
    await actions.getByRole("button", { name: "Done" }).waitFor();
    // The page is read again slowly, so that the time counts from the new buttons.
    await page.route("**/api/web/fn/**", async (route) => {
      if (route.request().method() === "GET")
        await new Promise((resolve) => {
          setTimeout(resolve, 1_200);
        });
      await route.continue().catch(() => {});
    });
    await actions.getByRole("button", { name: "Done" }).click();
    const reopen = actions.getByRole("button", { name: "Back to To do" });
    await reopen.click();
    await page.waitForTimeout(900);
    assert.equal((await noteOf()).state, "done");
    await reopen.click();
    await actions.getByRole("button", { name: "Done" }).waitFor();
    await page.unrouteAll({ behavior: "wait" });
  } else {
    // A tap in the empty part of the side sheet leaves it open; one beside it closes it.
    await page.getByRole("button", { name: "More" }).click();
    await page.getByRole("button", { name: "Sender and handling" }).click();
    const sheet = page.getByRole("dialog", { name: "Sender and handling" });
    await sheet.getByText("How fumi handled it").waitFor();
    const { x: left, height } = await sheet.boundingBox();
    await page.mouse.click(left + 60, height - 20);
    assert.equal(await sheet.count(), 1);
    await page.mouse.click(left - 60, height - 20);
    await sheet.waitFor({ state: "detached" });
    // Beside the sent mail, no arrows of the list before it.
    await page.goto(`${access.origin}/`);
    await rowOf(12).click();
    await page.getByRole("link", { name: "Next mail" }).waitFor();
    await page.getByRole("link", { name: "Sent", exact: true }).click();
    await page.getByRole("heading", { name: "Sent", exact: true }).waitFor();
    await page.goBack();
    await subject(12);
    await page.getByRole("heading", { name: "Sent", exact: true }).waitFor();
    assert.equal(await page.getByRole("link", { name: "Next mail" }).count(), 0);
  }
  assert.deepEqual(problems, [], size);
  await catalog.batch([
    catalog.prepare("DELETE FROM mail_states"),
    catalog.prepare("DELETE FROM mail_state_changes"),
    catalog.prepare("DELETE FROM mail_state_start"),
  ]);
  await context.close();
}

/**
 * The keys, and choosing several mails (docs/web-client.md, "Keyboard shortcuts" and
 * "Choosing several"): a finger that rests on a row, the button and X; Done, Keep and Undo of
 * all of them.
 */
async function chooseAndPress(size, colorScheme) {
  const context = await browser.newContext({ ...sizes[size], colorScheme });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: access.origin });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const problems = [];
  page.on("pageerror", (error) => problems.push(`error: ${error.message}`));
  const panes = size === "laptop";
  const cdp = await context.newCDPSession(page);
  const shot = (name) =>
    page.screenshot({ path: `${screens}/${name}-${size}-${colorScheme}.png`, scale: "css" });
  const stored = (index) =>
    catalog
      .prepare("SELECT state,note,actor FROM mail_states WHERE raw_key=?")
      .bind(`ingest/2026-12-11/synthetic-${index}/raw.eml`)
      .first();
  // The row says it before it is written, and the other way round.
  const reads = async (index, state, note = null) => {
    const wanted = state === "new" ? null : { state, note, actor: "web" };
    for (let tries = 0; ; tries += 1) {
      // oxlint-disable-next-line no-await-in-loop -- Waits for the write.
      const now = await stored(index);
      if (JSON.stringify(now) === JSON.stringify(wanted)) return;
      if (tries === 60) assert.deepEqual(now, wanted, `${size}: mail ${index}`);
      // oxlint-disable-next-line no-await-in-loop
      await page.waitForTimeout(50);
    }
  };
  const row = (index) => page.locator(`li[data-mail="mail_synthetic-${index}"]`);
  const focusOn = (index) =>
    page.waitForFunction(
      (id) => document.activeElement?.closest("li")?.dataset.mail === id,
      `mail_synthetic-${index}`,
      { timeout: 5_000 },
    );
  const press = (key) => page.keyboard.press(key);
  const bar = page.getByRole("region", { name: "Chosen mail" });
  const count = (words) => bar.getByText(words, { exact: true }).waitFor();
  const subject = (index) =>
    page.getByRole("heading", { name: `Synthetic subject ${index}`, exact: true }).waitFor();
  const kept = page.getByRole("region", { name: "Kept" });
  const said = (words) => page.getByRole("status").getByText(words, { exact: true }).waitFor();
  const undo = page.getByRole("button", { name: "Undo" });
  await catalog.batch([
    catalog
      .prepare("INSERT INTO mail_state_start(id,start_at) VALUES(1,?)")
      .bind(new Date(start - 24 * 3_600_000).toISOString()),
    // Kept with a note, which an Undo writes back.
    catalog
      .prepare(
        `INSERT INTO mail_states(raw_key,kind,state,received_at,changed_at,actor,principal,note)
         VALUES('ingest/2026-12-11/synthetic-16/raw.eml','mail','kept',?,?,'web','service:synthetic','Pay it.')`,
      )
      .bind(new Date(start - 16 * 47 * 60_000).toISOString(), Date.now() - 60_000),
  ]);

  await page.goto(`${access.origin}/`);
  await row(12).waitFor();
  await page.waitForLoadState("networkidle");
  await row(16).scrollIntoViewIfNeeded();
  if (panes) {
    // Where a mail will stand, the keys.
    await page.getByText("Choose a mail to read it here.").waitFor();
    await shot("shortcuts");
    await page.getByRole("button", { name: "Select several" }).click();
    await count("0 selected");
    assert.equal(await bar.getByRole("button", { name: "Done" }).isDisabled(), true);
    await row(16).click();
  } else {
    // A finger that rests on a row chooses it, and lifting it does not open the mail or take
    // that back; one that moves first scrolls.
    const rest = async (index, moves) => {
      const { x, y, width, height } = await row(index).boundingBox();
      const at = { x: x + width / 2, y: y + height / 2 };
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
      if (moves)
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x: at.x, y: at.y - 20 }],
        });
      await page.waitForTimeout(600);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.waitForTimeout(200);
    };
    await rest(13, true);
    assert.equal(await bar.count(), 0, "a finger that moved chose a row");
    await row(16).scrollIntoViewIfNeeded();
    // Chrome on Android asks for its menu before the page's own wait is over, and may then end
    // the touch: the row is chosen all the same, and there is no menu.
    const [menu, drag] = await row(13)
      .getByRole("link")
      .evaluate((link) => {
        const { left, top } = link.getBoundingClientRect();
        const at = { clientX: left + 90, clientY: top + 20, bubbles: true, cancelable: true };
        const finger = { ...at, pointerId: 7, pointerType: "touch", isPrimary: true };
        link.dispatchEvent(new PointerEvent("pointerdown", finger));
        const answers = [new DragEvent("dragstart", at), new MouseEvent("contextmenu", at)].map(
          (event) => link.dispatchEvent(event),
        );
        link.dispatchEvent(new PointerEvent("pointercancel", finger));
        return answers;
      });
    assert.deepEqual([menu, drag], [false, false], "the browser's own menu or drag");
    await count("1 selected");
    // The cross leaves the list where it was scrolled to.
    await row(24).scrollIntoViewIfNeeded();
    const scrolled = await page.evaluate(() => window.scrollY);
    await bar.getByRole("button", { name: "Stop selecting" }).click();
    await bar.waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => window.scrollY), scrolled, "the cross moved the list");
    await page.evaluate(() => window.scrollTo(0, 0));
    await rest(16, false);
    // The places of the app make room for the bar.
    assert.equal(await page.getByRole("navigation", { name: "Places" }).count(), 0);
  }
  await count("1 selected");
  assert.equal(new URL(page.url()).pathname, "/");
  const box = (index) => row(index).getByRole("checkbox");
  assert.equal(await box(16).getAttribute("aria-checked"), "true", size);
  // A tap anywhere on a row chooses it, and once more takes it back; nothing swipes.
  await row(12).scrollIntoViewIfNeeded();
  await row(12).click({ position: { x: 24, y: 28 } });
  await row(13).click();
  await count("3 selected");
  await row(13).click();
  await count("2 selected");
  assert.equal(await box(13).getAttribute("aria-checked"), "false", size);
  await row(13).click();
  await row(12).scrollIntoViewIfNeeded();
  await shot("select");
  // Nothing under the bar, and no row wider than the list.
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await bar.getByRole("button", { name: "Done" }).click();
  await said("Done: 3 mails");
  await bar.waitFor({ state: "detached" });
  // The keyboard goes on in the list, on a row that is left.
  await page.waitForFunction(() => document.activeElement?.closest("li[data-mail]"));
  for (const index of [12, 13, 16]) {
    // oxlint-disable-next-line no-await-in-loop
    await reads(index, "done");
    // oxlint-disable-next-line no-await-in-loop
    await row(index).waitFor({ state: "detached" });
  }
  await undo.click();
  await kept.locator(row(16)).getByText("Pay it.").waitFor();
  await row(12).waitFor();
  await reads(12, "new");
  await reads(13, "new");
  await reads(16, "kept", "Pay it.");

  // The keys: through the rows, and a state for the one that has the focus, after which the
  // next one has it.
  await page.goto("about:blank");
  await page.goto(`${access.origin}/`);
  await row(12).waitFor();
  await page.waitForLoadState("networkidle");
  await press("j");
  await focusOn(16);
  await press("k");
  await focusOn(16);
  // The row that has the focus is always in view, clear of the header and of the places.
  const inView = () =>
    page.evaluate(() => {
      const { top, bottom } = document.activeElement.closest("li").getBoundingClientRect();
      const header = document.querySelector("[data-list-pane] header").getBoundingClientRect();
      const places = document.querySelector("nav").getBoundingClientRect();
      const foot = places.top > 0 ? places.top : window.innerHeight;
      return top >= header.bottom - 1 && bottom <= foot + 1;
    });
  // oxlint-disable-next-line no-await-in-loop -- One key after the other.
  for (let step = 0; step < 24; step += 1) await press("j");
  assert.ok(await inView(), `${size}: J left the rows on screen`);
  // oxlint-disable-next-line no-await-in-loop
  for (let step = 0; step < 24; step += 1) await press("k");
  await focusOn(16);
  assert.ok(await inView(), `${size}: K left the rows on screen`);
  await row(12).getByRole("link").focus();
  await press("j");
  await focusOn(13);
  await press("e");
  await press("s");
  await reads(13, "done");
  await reads(14, "kept");
  await row(13).waitFor({ state: "detached" });
  await kept.locator(row(14)).waitFor();
  await focusOn(15);
  // Keys that belong to the browser, or to what is typed, do nothing here.
  await press("Control+e");
  await press("Shift+E");
  // Two chosen with the keys, one decided by somebody else meanwhile.
  await press("x");
  await count("1 selected");
  await press("j");
  await focusOn(17);
  await press("Space");
  await count("2 selected");
  await page.route("**/api/web/fn/**", async (route) => {
    if (route.request().method() === "POST")
      await catalog
        .prepare(
          `INSERT INTO mail_states(raw_key,kind,state,received_at,changed_at,actor,principal,note)
           VALUES('ingest/2026-12-11/synthetic-17/raw.eml','mail','done',?,?,'web','service:synthetic',NULL)`,
        )
        .bind(new Date(start - 17 * 47 * 60_000).toISOString(), Date.now())
        .run();
    await route.continue();
  });
  await press("s");
  await said("Kept: 1 of 2. Someone changed the rest meanwhile.");
  await page.unrouteAll({ behavior: "wait" });
  await reads(15, "kept");
  await reads(17, "done");
  await bar.waitFor({ state: "detached" });
  // Offline nothing changes, and the rows stay chosen for another try.
  await row(18).getByRole("link").focus();
  await press("x");
  await page.route("**/api/web/fn/**", (route) => route.abort());
  await press("e");
  await said("They could not be changed. Try again.");
  await count("1 selected");
  const [notice, foot] = [
    await page.getByRole("status").filter({ hasText: "They could not be changed" }).boundingBox(),
    await bar.boundingBox(),
  ];
  assert.ok(notice.y + notice.height <= foot.y, `${size}: the notice covers the bar`);
  await page.unroute("**/api/web/fn/**");
  await press("Escape");
  await bar.waitFor({ state: "detached" });
  await focusOn(18);
  assert.equal(await stored(18), null);
  // For a moment E rests on a row that has the focus because the one before it left.
  await page.waitForTimeout(900);
  // Refused, the row has the focus again, so that the key pressed again is for it.
  await page.route("**/api/web/fn/**", (route) =>
    route.request().method() === "POST" ? route.abort() : route.continue(),
  );
  await press("e");
  await said("It could not be changed. Try again.");
  await focusOn(18);
  await page.unroute("**/api/web/fn/**");
  if (!panes) {
    // The number stays whole on the narrowest phone.
    await page.setViewportSize({ width: 320, height: 800 });
    for (let index = 18; index < 29; index += 1) {
      // oxlint-disable-next-line no-await-in-loop -- One key after the other.
      await press("x");
      // oxlint-disable-next-line no-await-in-loop
      await press("j");
    }
    const number = bar.getByRole("status");
    assert.match(await number.textContent(), /^11 selected$/);
    assert.ok(await number.evaluate((element) => element.scrollWidth <= element.clientWidth));
    await press("Escape");
    await page.setViewportSize(sizes[size].viewport);
    await row(18).getByRole("link").focus();
  }

  // An opened mail: the ones around it, Done and Keep, and Escape back to its row.
  await press("Enter");
  await subject(18);
  await press("j");
  await subject(19);
  await press("k");
  await subject(18);
  // Pressed twice before the first mail has come, it goes two on.
  await press("j");
  await press("j");
  await subject(20);
  await press("k");
  await subject(19);
  await page.waitForTimeout(100);
  await press("e");
  await said("Done");
  await reads(19, "done");
  await subject(20);
  await page.waitForTimeout(900);
  await press("s");
  await said("Kept");
  // It has gone up to Kept: the arrows go on from where it was.
  await press("j");
  await subject(21);
  await reads(20, "kept");
  if (panes) await shot("mail-keys");
  await press("Escape");
  await focusOn(21);
  assert.equal(new URL(page.url()).pathname, panes ? "/m/mail_synthetic-21" : "/");
  if (panes) {
    // Beside the open mail the keys are for the row now; X takes the open mail from there.
    await press("j");
    await press("Enter");
    await page.locator("[data-open-pane]").waitFor();
    await page.waitForFunction(() =>
      document.querySelector("[data-open-pane]").contains(document.activeElement),
    );
    await press("x");
    await count("1 selected");
    await press("Escape");
    await bar.waitFor({ state: "detached" });
  }

  // A mail read far from where the list was: Escape brings its row into view.
  await page.goto(`${access.origin}/`);
  await row(21).getByRole("link").focus();
  await press("Enter");
  await subject(21);
  for (let index = 22; index < 30; index += 1) {
    // oxlint-disable-next-line no-await-in-loop -- One mail after the other.
    await press("j");
    // oxlint-disable-next-line no-await-in-loop
    await subject(index);
  }
  await press("Escape");
  await focusOn(29);
  await page.waitForTimeout(200);
  assert.ok(await inView(), `${size}: Escape left the row out of view`);
  // The last one done: with no row of its own, the keys go on in the list.
  const last = 30;
  await row(last).getByRole("link").focus();
  await press("Enter");
  await subject(last);
  for (let index = 21; index < last; index += 1)
    // oxlint-disable-next-line no-await-in-loop
    await catalog
      .prepare(
        `INSERT INTO mail_states(raw_key,kind,state,received_at,changed_at,actor,principal,note)
         VALUES(?,'mail','done',?,?,'synthetic-agent','service:synthetic',NULL)`,
      )
      .bind(
        `ingest/2026-12-11/synthetic-${index}/raw.eml`,
        new Date(start - index * 47 * 60_000).toISOString(),
        Date.now(),
      )
      .run();
  if (panes) {
    await catalog
      .prepare(
        `INSERT INTO mail_states(raw_key,kind,state,received_at,changed_at,actor,principal,note)
         VALUES(?,'mail','done',?,?,'synthetic-agent','service:synthetic',NULL)`,
      )
      .bind(
        `ingest/2026-12-11/synthetic-${last}/raw.eml`,
        new Date(start - last * 47 * 60_000).toISOString(),
        Date.now(),
      )
      .run();
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await row(last).waitFor({ state: "detached" });
    await press("j");
    await page.waitForFunction(() => document.activeElement?.closest("li[data-mail]"));
  } else {
    // What is set after the list was left says nothing of the rows chosen on another one.
    await press("Escape");
    await focusOn(last);
    await page.goto(`${access.origin}/mail`);
    await row(12).waitFor();
    const places = page.getByRole("navigation", { name: "Places" });
    await places.getByRole("link", { name: "To do" }).click();
    await page.getByRole("region", { name: "New" }).waitFor();
    await row(last).getByRole("link").focus();
    await press("x");
    await page.route("**/api/web/fn/**", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await new Promise((resolve) => {
        setTimeout(resolve, 800);
      });
      return route.abort();
    });
    await press("e");
    await page.goBack();
    await bar.waitFor({ state: "detached" });
    await said("They could not be changed. Try again.");
    await page.unrouteAll({ behavior: "wait" });
    assert.equal(await bar.count(), 0);
    await page.goForward();
    await row(12).waitFor();
    await places.waitFor();
    assert.equal(await bar.count(), 0);
  }

  // The code that still works, the files of a row, and the search.
  await page.goto(`${access.origin}/`);
  const codes = page.getByRole("region", { name: "Codes and links" });
  await codes.waitFor();
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await press("c");
  await codes.getByText("Copied", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "482913", size);
  await press("/");
  const search = page.getByRole("combobox", { name: "Search mail" });
  await search.waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "combobox");
  await page.keyboard.type("jest");
  assert.equal(await search.inputValue(), "jest");
  await page.goto(`${access.origin}/mail`);
  const clip = page.getByRole("button", { name: /^Show \d+ attachments? of/ }).first();
  await clip.waitFor();
  await page.waitForLoadState("networkidle");
  await page.locator("li[data-mail]", { has: clip }).getByRole("link").focus();
  await press("f");
  const files = page.locator("dialog[data-files]");
  await files.waitFor();
  // Under the files the keys rest.
  await press("e");
  await press("Escape");
  await files.waitFor({ state: "detached" });
  // The keys also work once the mail's own text has the focus.
  await row(1).getByRole("link").click();
  await page.locator("iframe[data-ready]").waitFor();
  await page.frameLocator("iframe").locator("body").click();
  await press("f");
  await files.waitFor();
  await press("Escape");
  await files.waitFor({ state: "detached" });
  await page.frameLocator("iframe").locator("body").click();
  await press("Escape");
  await focusOn(1);
  // In a list whose rows leave once it is read again, E after E still goes from row to row.
  await page.goto(`${access.origin}/mail?q=is:new`);
  await row(6).waitFor();
  await page.waitForLoadState("networkidle");
  await row(6).getByRole("link").focus();
  await press("e");
  await focusOn(7);
  await press("e");
  await focusOn(8);
  await reads(6, "done");
  await reads(7, "done");
  await page.goto(`${access.origin}/mail`);
  await row(2).waitFor();
  // Mail from before the start time has no state: only the others are set.
  await row(2).scrollIntoViewIfNeeded();
  await row(2).getByRole("link").focus();
  await press("x");
  await row(40).click();
  await count("2 selected");
  await press("e");
  await said("Done: 1 of 2. Older mail has no state.");
  await reads(2, "done");
  assert.equal(await stored(40), null);

  assert.deepEqual(problems, [], size);
  await catalog.batch([
    catalog.prepare("DELETE FROM mail_states"),
    catalog.prepare("DELETE FROM mail_state_changes"),
    catalog.prepare("DELETE FROM mail_state_start"),
  ]);
  await context.close();
}

/** Notifications in the settings: on, a test, another device removed, and off. */
async function useDevices(size, colorScheme) {
  const context = await browser.newContext({ ...sizes[size], colorScheme });
  // A browser that may subscribe, whose push service is a stand-in: this one has none.
  await context.addInitScript(() => {
    const kept = () => JSON.parse(localStorage.getItem("synthetic-push") ?? "null");
    const subscription = (made) =>
      made && {
        ...made,
        toJSON: () => made,
        unsubscribe: async () => {
          localStorage.removeItem("synthetic-push");
          return true;
        },
      };
    Object.defineProperty(Notification, "permission", {
      get: () => localStorage.getItem("synthetic-permission") ?? "default",
    });
    Notification.requestPermission = async () => {
      localStorage.setItem("synthetic-permission", "granted");
      return "granted";
    };
    PushManager.prototype.getSubscription = async () => subscription(kept());
    PushManager.prototype.subscribe = async () => {
      // As a browser does: the one it has, also when its push service refuses it.
      if (kept()) return subscription(kept());
      const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(66))))
        .replaceAll("+", "-")
        .replaceAll("/", "_");
      const made = {
        endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`,
        keys: { p256dh: `B${key.slice(0, 86)}`, auth: key.slice(0, 22) },
      };
      localStorage.setItem("synthetic-push", JSON.stringify(made));
      return subscription(made);
    };
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const problems = [];
  page.on("pageerror", (error) => problems.push(`error: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  const shot = async (name) => {
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      `${size}: ${name} scrolls sideways`,
    );
    await page.screenshot({ path: `${screens}/${name}-${size}-${colorScheme}.png`, scale: "css" });
  };
  const said = (text) => page.locator("output").getByText(text).waitFor();
  const button = (name) => page.getByRole("button", { name, exact: true });
  const names = async () =>
    (
      await catalog.prepare("SELECT name FROM web_push_subscriptions ORDER BY name").all()
    ).results.map(({ name }) => name);
  await catalog
    .prepare(
      "INSERT INTO web_push_subscriptions (endpoint, principal_id, p256dh, auth, name, created_at) VALUES ('https://fcm.googleapis.com/fcm/send/synthetic', 'user:synthetic', 'p', 'a', 'Synthetic phone, Chrome', ?)",
    )
    .bind(Date.UTC(2026, 11, 12, 3))
    .run();

  await page.goto(`${access.origin}/settings`);
  const toggle = page.getByRole("switch", { name: "Notify this device" });
  const isOn = (on) =>
    page.locator(`[role=switch][aria-checked=${on}][aria-disabled=false]`).waitFor();
  await isOn(false);
  await page.getByText("Last registered 12 Dec").waitFor();
  await toggle.click();
  await said("This device gets notifications");
  await isOn(true);
  await page.getByText("This device", { exact: true }).waitFor();
  await shot("settings-devices");
  const [here] = (await names()).filter((name) => name !== "Synthetic phone, Chrome");
  await button(`Send a test to ${here}`).click();
  await said(/^The push service did not take it/);
  // Another device is removed after a second question.
  await button("Remove Synthetic phone, Chrome").click();
  await button("Keep").click();
  await button("Remove Synthetic phone, Chrome").click();
  await button("Remove").waitFor();
  await shot("settings-remove");
  await button("Remove").click();
  await said("Removed Synthetic phone, Chrome");
  assert.deepEqual(await names(), [here]);

  // The push service forgets this one: the next visit subscribes it again.
  await catalog.prepare("DELETE FROM web_push_subscriptions").run();
  const stored = async (count) => {
    // oxlint-disable-next-line no-await-in-loop -- Asked until the page has done it.
    for (let tries = 0; (await names()).length !== count; tries++) {
      assert.ok(tries < 50, `${size}: ${count} devices`);
      // oxlint-disable-next-line no-await-in-loop -- See above.
      await page.waitForTimeout(100);
    }
  };
  await page.goto(`${access.origin}/settings`);
  await stored(1);
  // Also when the settings are what it opens on.
  await isOn(true);
  // Removed on another device it is off, and stays off.
  await catalog.batch([
    catalog
      .prepare(
        "INSERT INTO web_push_removed (endpoint_sha256, principal_id, removed_at) VALUES (?, 'user:synthetic', 1)",
      )
      .bind(
        await page.evaluate(async () => {
          const { endpoint } = JSON.parse(localStorage.getItem("synthetic-push"));
          const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
          return [...new Uint8Array(digest)]
            .map((byte) => byte.toString(16).padStart(2, "0"))
            .join("");
        }),
      ),
    catalog.prepare("DELETE FROM web_push_subscriptions"),
  ]);
  await page.goto(`${access.origin}/settings`);
  await page.waitForFunction(() => localStorage.getItem("synthetic-push") === null);
  await page.goto(`${access.origin}/settings`);
  await isOn(false);
  await page.waitForLoadState("networkidle");
  assert.deepEqual(await names(), []);
  // Turned on again and off again, here.
  await toggle.click();
  await isOn(true);
  await stored(1);
  await toggle.click();
  await said("This device gets no notifications any more");
  await isOn(false);
  await page.goto(`${access.origin}/settings`);
  await page.waitForLoadState("networkidle");
  assert.deepEqual(await names(), []);
  await catalog.prepare("DELETE FROM web_push_removed").run();
  assert.deepEqual(problems, [], size);
  await context.close();
}

/**
 * Writing: an answer under the mail on a laptop and on a screen of its own on a phone, kept as
 * a draft while it is typed, taken back after Send, sent, and a draft of the list deleted. Then
 * one that did not arrive sent again, at a set time, held, and followed up on.
 */
async function writeMail(size, colorScheme) {
  const context = await browser.newContext({ ...sizes[size], colorScheme });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const problems = [];
  page.on("pageerror", (error) => problems.push(`error: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error" && !/^Blocked script execution/.test(message.text()))
      problems.push(`console: ${message.text()}`);
  });
  const panes = size === "laptop";
  const shot = async (name) => {
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      `${size}: ${name} scrolls sideways`,
    );
    await page.screenshot({ path: `${screens}/${name}-${size}-${colorScheme}.png`, scale: "css" });
  };
  const said = (text) => page.locator("output").getByText(text, { exact: true }).waitFor();
  const button = (name) => page.getByRole("button", { name, exact: true }).locator("visible=true");
  const field = (name) => page.getByLabel(name, { exact: true });
  const kept = () =>
    page.getByText("Draft kept", { exact: true }).locator("visible=true").waitFor();

  await page.goto(`${access.origin}/m/mail_synthetic-1`);
  await button("Reply").waitFor();
  await page.waitForLoadState("networkidle");
  await button("Reply").click();
  await field("Message").waitFor();
  assert.equal(new URL(page.url()).pathname, panes ? "/m/mail_synthetic-1" : "/write");
  await shot("reply");
  await field("Message").fill("A synthetic answer.\n\nWith a second paragraph.");
  await kept();
  await shot("reply-typed");
  await button("Send").click();
  await said("Sending");
  await field("Message").waitFor({ state: "detached" });
  await shot("reply-sending");
  await button("Undo").click();
  await field("Message").waitFor();
  assert.equal(
    await field("Message").inputValue(),
    "A synthetic answer.\n\nWith a second paragraph.",
  );
  // Taken back on a laptop, it is a screen of its own too, and names its draft.
  assert.match(page.url(), /\/write\?draft=draft_/);
  await button("Close and keep the draft").click();

  // Forwarded, with its files; a second Send of another mail then goes out by itself.
  await page.goto(`${access.origin}/m/mail_synthetic-1`);
  await button("More").click();
  await button("Forward").click();
  await page.getByText(/^With its 4 files: /).waitFor();
  await field("To").fill("nobody");
  await button("Send").click();
  await page.getByText('"nobody" is not a mail address.').waitFor();
  await shot("forward-refused");
  await field("To").press("Escape");
  await field("Message").waitFor({ state: "detached" });
  await said("Draft kept");

  await page.goto(`${access.origin}/write`);
  await field("To").waitFor();
  await field("To").pressSequentially("send");
  await page.getByRole("option").first().waitFor();
  await shot("write-people");
  await page.keyboard.press("Enter");
  await button("Send").click();
  await page.getByText("Write something first.").waitFor();
  // A whole address stays as it is typed; the suggestions are there for an arrow key.
  await field("To").fill("sender@example.invali");
  await field("To").press("Tab");
  assert.equal(await field("To").inputValue(), "sender@example.invali");
  await field("To").fill("sender@example.invalid, ");
  await field("Subject").fill("A new synthetic mail");
  await field("Message").fill("Its text.");
  await page
    .locator("input[type=file]")
    .setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Notes") });
  await page.getByText("5 B").waitFor();
  await kept();
  await shot("write");
  if (panes) {
    // Write again is another mail, and Back from it the one that was kept.
    await page.waitForURL(/draft=draft_/);
    await page.getByRole("link", { name: "Write", exact: true }).click();
    await page.waitForFunction(() => !location.search);
    await page.waitForFunction(() => document.querySelector("textarea[id$=text]")?.value === "");
    await button("Close and keep the draft").click();
    await page.waitForURL(/draft=draft_/);
    await page.waitForFunction(
      () => document.querySelector("textarea[id$=text]")?.value === "Its text.",
    );
    await field("Message").fill("Its later text.");
    await kept();
  }
  await page.goto(`${access.origin}/drafts`);
  const drafts = page.locator("li[data-draft]");
  await drafts.first().waitFor();
  assert.equal(await drafts.count(), 3, size);
  await shot("drafts");
  // The forward has nobody to go to yet; it is deleted, brought back and deleted again.
  await drafts.filter({ hasText: "No recipients yet" }).click();
  await button("Delete the draft").click();
  await said("Draft deleted");
  await button("Undo").click();
  await field("Message").waitFor();
  await button("Delete the draft").click();
  await said("Draft deleted");
  // The new mail is sent with the keyboard, and goes once its seconds are over. An agent
  // began it, and that is said.
  await catalog
    .prepare("UPDATE outbound_drafts SET principal_id='service:synthetic' WHERE input_json LIKE ?")
    .bind("%A new synthetic mail%")
    .run();
  await page.goto(`${access.origin}/drafts`);
  await drafts.filter({ hasText: "A new synthetic mail" }).click();
  await field("Message").waitFor();
  await page.getByText("notes.txt").waitFor();
  await page.getByText("Begun by an agent, last changed by you.").waitFor();
  await shot("write-agent");
  await field("Message").press("Control+Enter");
  await said("Sending");
  await page.locator("output").getByText("Sent", { exact: true }).waitFor({ timeout: 25_000 });
  await page.goto(`${access.origin}/sent`);
  const sentRow = page.locator("li[data-sent]").filter({ hasText: "A new synthetic mail" });
  await sentRow.waitFor();

  // It did not arrive: sent again, it has its text, its file and the address to put right.
  await catalog.batch([
    catalog.prepare("UPDATE outbound_recipients SET state='bounced'"),
    // Miniflare gives no RFC Message-ID, which a follow-up answers.
    catalog.prepare("UPDATE outbound_operations SET provider_message_id='<written@fumi.invalid>'"),
  ]);
  await sentRow.click();
  await button("Fix the address and send again").waitFor();
  await page.getByText("It did not reach sender@example.invalid.", { exact: true }).waitFor();
  await shot("not-delivered");
  await button("Fix the address and send again").click();
  await page.getByText(/^The last mail to sender@example\.invalid did not arrive\./).waitFor();
  assert.equal(await field("To").inputValue(), "sender@example.invalid");
  assert.equal(await field("Message").inputValue(), panes ? "Its later text." : "Its text.");
  await page.getByText("notes.txt").waitFor();
  await shot("again");
  await field("To").fill("right@example.invalid, ");
  await page.getByText(/^The last mail to/).waitFor({ state: "detached" });

  // It goes tomorrow instead, is found under Scheduled and taken back there.
  await button("Send later").click();
  const times = page.getByRole("dialog", { name: "Send later" });
  await times.getByRole("button", { name: /^Tomorrow morning/ }).waitFor();
  await shot("send-later");
  await page.keyboard.press("Escape");
  await times.waitFor({ state: "detached" });
  await field("Message").waitFor();
  // Nothing of it, nor of the buttons over what is written, is cut off in a small window.
  const { viewport } = sizes[size];
  const narrow = panes ? 1024 : 320;
  await page.setViewportSize({ ...viewport, width: narrow });
  const cut = (locator) =>
    locator.evaluateAll((elements) =>
      elements.some((element) => {
        const { left, right } = element.getBoundingClientRect();
        return left < 0 || right > window.innerWidth;
      }),
    );
  await button("Send later").click();
  await times.waitFor();
  await shot(`send-later-${narrow}`);
  assert.equal(await cut(times), false);
  await page.keyboard.press("Escape");
  await times.waitFor({ state: "detached" });
  await shot(`again-${narrow}`);
  assert.equal(await cut(page.getByRole("button").filter({ visible: true })), false);
  await page.setViewportSize(viewport);
  await button("Send later").click();
  await times.getByRole("button", { name: /^Tomorrow morning/ }).click();
  await page
    .locator("output")
    .getByText(/^Goes \w{3} \d+ \w{3}, 08:00$/)
    .waitFor();
  await field("Message").waitFor({ state: "detached" });
  await page.goto(`${access.origin}/sent`);
  await page.getByRole("link", { name: "Scheduled", exact: true }).click();
  const waits = page.locator("li[data-waiting]");
  await waits.first().waitFor();
  assert.equal(await waits.count(), 1);
  await shot("scheduled");
  await waits.first().click();
  await page.getByText(/^Goes \d+ \w{3} \d{4}, 08:00$/).waitFor();
  await shot("scheduled-mail");
  await button("Take it back and edit").click();
  await field("Message").waitFor();
  await said("Taken back. It does not go until you send it.");
  // On a laptop the list beside it no longer has it.
  if (panes) await waits.first().waitFor({ state: "detached" });
  await button("Send later").click();
  await times.getByLabel("Another time").fill("2000-01-01T08:00");
  assert.equal(await times.getByRole("button", { name: "Send then" }).isDisabled(), true);
  const inTwoDays = new Date(Date.now() + 2 * 86_400_000);
  inTwoDays.setUTCHours(9, 30, 0, 0);
  await times.getByLabel("Another time").fill(inTwoDays.toISOString().slice(0, 16));
  await times.getByRole("button", { name: "Send then" }).click();
  await page
    .locator("output")
    .getByText(/, 09:30$/)
    .waitFor();
  await button("Undo").click();
  await field("Message").waitFor();
  await button("Close and keep the draft").click();

  // One that could not go says why, first in the list.
  await catalog
    .prepare(
      "UPDATE outbound_schedules SET state='needs_review',failure_code='too_late' WHERE state='cancelled'",
    )
    .run();
  await page.goto(`${access.origin}/scheduled`);
  await waits.first().getByText("Not sent", { exact: true }).waitFor();
  await waits.first().click();
  await page.getByText(/^Not sent\. It was to go .+ Its time passed before/).waitFor();
  await shot("held");
  if (panes) {
    // Escape goes back to its row, as from a mail.
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.activeElement?.closest("li[data-waiting]"));
    await waits.first().click();
  }
  const heldRows = panes ? await waits.count() : null;
  await button("Remove").click();
  await said("Removed from Scheduled");
  if (heldRows !== null)
    await page.waitForFunction(
      (left) => document.querySelectorAll("li[data-waiting]").length === left,
      heldRows - 1,
    );

  // A follow-up on the one that was sent.
  await page.goto(`${access.origin}/sent`);
  await sentRow.click();
  await button("Reply").click();
  await field("Message").waitFor();
  assert.equal(new URL(page.url()).pathname.startsWith("/sent/"), panes);
  assert.equal(await field("To").inputValue(), "sender@example.invalid");
  await shot("follow-up");
  await catalog.batch(
    ["outbound_drafts", "outbound_schedules", "outbound_recipients", "outbound_operations"].map(
      (table) => catalog.prepare(`DELETE FROM ${table}`),
    ),
  );
  assert.deepEqual(problems, [], size);
  await context.close();
}

try {
  await mkdir(screens, { recursive: true });
  await openBeforeItsParts();
  await workThroughToDo("phone");
  await workThroughToDo("laptop");
  await chooseAndPress("phone", "dark");
  await chooseAndPress("laptop", "light");
  await writeMail("phone", "light");
  await writeMail("laptop", "dark");
  await useDevices("phone", "light");
  await useDevices("laptop", "dark");
  for (const size of Object.keys(sizes))
    for (const colorScheme of ["light", "dark"])
      // oxlint-disable-next-line no-await-in-loop -- One browser context at a time.
      await visit(size, colorScheme);
} finally {
  await browser.close();
  await worker.dispose();
}
