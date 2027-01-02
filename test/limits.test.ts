import { expect, it } from "vitest";

// A number that bounds what fumi does stands in a `*_LIMITS` object, and its comment says what
// it rests on (AGENTS.md, "Limits"). docs/limits.md explains why this is a test of its own.

const sources = Object.entries(
  import.meta.glob<string>(["../src/**/*.ts", "!../src/**/*.d.ts", "../cloudflare.config.ts"], {
    query: "?raw",
    import: "default",
    eager: true,
  }),
).map(([path, text]) => [path.slice("../".length), text] as const);

/** What a limit may rest on. */
const BASIS = /(?:^|[\s(])(?:Platform|Standard|Measured \d{4}-\d{2}-\d{2}|From|Choice): \S/;

/** Numbers that bound nothing: units, character codes and names of a protocol. Versions of fumi's
 * own formats (`*_VERSION`) are left out as well. */
const NOT_LIMITS = new Set([
  "CR",
  "DAY_MS",
  "DOWNLOAD_PART_BASE",
  "ESC",
  "GT",
  "HOUR",
  "HT",
  "JST_OFFSET_MS",
  "KEY_COMPROMISE",
  "LF",
  "MINUTE",
  "NOERROR",
  "NXDOMAIN",
  "SIGN_IN_ENDED",
  "SP",
  "TXT",
  "UINT64_MAX",
]);

/** Files that still hold numbers from before the rule. Convert one and remove it here; none is
 * ever added. */
const NOT_CONVERTED = new Set([
  "src/extraction/attachment-conversion-io.ts",
  "src/extraction/attachment-conversion-pdf-worker.ts",
  "src/extraction/attachment-conversion-pdf.ts",
  "src/extraction/attachment-conversion-zip.ts",
  "src/extraction/attachment-conversion.ts",
  "src/extraction/attachment-passwords.ts",
  "src/extraction/code-expiry.ts",
  "src/extraction/expiry.ts",
  "src/extraction/link-expiry.ts",
  "src/extraction/link-extraction.ts",
  "src/extraction/link-fetch.ts",
  "src/extraction/link-policy.ts",
  "src/extraction/mime-extraction.ts",
  "src/extraction/reservation.ts",
  "src/extraction/sign-in-link.ts",
  "src/extraction/verification-code.ts",
  "src/importers/gmail-takeout-import.ts",
  "src/importers/gmail-takeout-mbox.ts",
  "src/importers/import-run.ts",
  "src/importers/import-workflow.ts",
  "src/importers/pst-import.ts",
  "src/importers/pst-manifest.ts",
  "src/mail/attachment-download.ts",
  "src/mail/mail-conversation.ts",
  "src/mail/mail-correspondents.ts",
  "src/mail/mail-health.ts",
  "src/mail/mail-image-map.ts",
  "src/mail/mail-image.ts",
  "src/mail/mail-list-items.ts",
  "src/mail/mail-list-rows.ts",
  "src/mail/mail-live.ts",
  "src/mail/mail-read.ts",
  "src/mail/mail-reply-links.ts",
  "src/mail/mail-resources.ts",
  "src/mail/mail-state.ts",
  "src/mcp/mcp.ts",
  "src/outbound/attachment-upload.ts",
  "src/outbound/outbound-events.ts",
  "src/outbound/outbound-input.ts",
  "src/outbound/outbound-schedule.ts",
  "src/outbound/outbound-scheduler.ts",
  "src/outbound/outbound-sent.ts",
  "src/outbound/outbound-submission.ts",
  "src/outbound/schedule-alarm.ts",
  "src/routing/builtin-plugins.ts",
  "src/routing/plugin-offer.ts",
  "src/routing/routing-copies.ts",
  "src/routing/routing-dispatch-config.ts",
  "src/routing/routing-dispatch-control.ts",
  "src/routing/routing-dispatch-ingress.ts",
  "src/routing/routing-dispatch-input.ts",
  "src/routing/routing-dispatch-job.ts",
  "src/routing/routing-dispatch-outbox.ts",
  "src/routing/routing-dispatch-selection.ts",
  "src/routing/routing-dispatch.ts",
  "src/routing/routing-owner-manifest.ts",
  "src/routing/routing-policy-changes.ts",
  "src/routing/routing-policy.ts",
  "src/routing/routing-rpc-owners.ts",
  "src/routing/routing-rules.ts",
  "src/routing/routing.ts",
  "src/routing/sign-in-offer.ts",
  "src/search/content-search.ts",
  "src/search/query-parser.ts",
  "src/search/search-text.ts",
  "src/search/sent-body-search.ts",
  "src/security/bimi-certificate.ts",
  "src/security/bimi-dns.ts",
  "src/security/bimi-logo.ts",
  "src/security/bimi-view.ts",
  "src/security/bimi.ts",
  "src/security/dkim.ts",
  "src/security/mail-auth.ts",
  "src/security/smime-check.ts",
  "src/security/smime.ts",
  "src/shared/model-request.ts",
  "src/sms/sms-ingest.ts",
  "src/sms/sms-preview.ts",
  "src/sms/sms-read.ts",
  "src/web/mail-download.ts",
  "src/web/mail-queries.ts",
  "src/web/web-mail.ts",
  "src/web/web-write.ts",
]);

const LIMITS = /^(?:export )?const (\w+_LIMITS)\b[^=\n]*= \{\n([\s\S]*?)^\}[^\n]*;$/gm;
const STEP = /^(?:export )?const (\w+): WorkflowStepConfig = /gm;
/** A constant whose value is a number or is computed with one. */
const CONSTANT =
  /^(?:export )?const ([A-Z][A-Z0-9_]*)(?:: \w+)? =\s+((?:[\w.\s*+/()-]*[^\w.$])?\d[\w.\s*+/()-]*);$/gm;
/** A number given on the spot to what waits, gives up or reads rows. */
const BARE = [
  /\bsetTimeout\((?:[^;]|;(?=[^\n]*\}))*?,\s*(?:[1-9][\d_]*)(?:\s*\*[\d_*\s]+)?,?\s*\)/g,
  /\bAbortSignal\.timeout\(\s*\d[^)]*\)/g,
  /\b(?:createDeadline|deadline|withTimeout)\(\s*\d[\d_]*/g,
  /\b(?:timeoutMs|maxBytes|maxReads|maxEmptyChunks|concurrency|retries|tries): [1-9][\d_]*/g,
  /\bLIMIT [1-9]\d+/g,
];

/** The comment that ends where `at` begins. */
function commentBefore(text: string, at: number): string {
  const lines = text.slice(0, at).split("\n").slice(0, -1);
  let from = lines.length;
  while (from > 0 && /^\s*(?:\/\/|\/\*\*|\*)/.test(lines[from - 1]!)) from--;
  return lines
    .slice(from)
    .map((line) => line.replace(/^\s*(?:\/\/|\/\*\*|\*\/|\*)\s?/, ""))
    .join(" ");
}

function problems(text: string): string[] {
  const found: string[] = [];
  for (const limits of text.matchAll(LIMITS)) {
    const [, name, body = ""] = limits;
    for (const property of body.matchAll(/^ {2}(\w+):/gm))
      if (!BASIS.test(commentBefore(body, property.index)))
        found.push(`${name}.${property[1]} has no basis`);
  }
  for (const step of text.matchAll(STEP))
    if (!BASIS.test(commentBefore(text, step.index))) found.push(`${step[1]} has no basis`);
  const rest = text.replace(LIMITS, "").replace(/^\s*(?:\/\/|\/\*\*|\*).*$/gm, "");
  for (const [, name = ""] of rest.matchAll(CONSTANT))
    if (!NOT_LIMITS.has(name) && !name.endsWith("_VERSION"))
      found.push(`${name} is not in a *_LIMITS object`);
  for (const pattern of BARE)
    for (const [use] of rest.matchAll(pattern))
      found.push(`a number of its own: ${use.replace(/\s+/g, " ").slice(-60)}`);
  return found;
}

it("finds a limit without a basis and a number of its own", () => {
  for (const text of [
    "const A_LIMITS = {\n  /** How long it may take. */\n  timeoutMs: 5_000,\n} as const;",
    "const A_LIMITS = {\n  /** From: b. */\n  a: 1,\n  b: 2,\n} as const;",
    "const A_LIMITS = {\n  /** Measured: some. */\n  a: 1,\n};",
    'const retry: WorkflowStepConfig = {\n  timeout: "1 minute",\n};',
    "const TIMEOUT_MS = 5_000;",
    "export const WINDOW_MS: number = 7 * DAY_MS;",
    "const STALE_MS = B_LIMITS.timeoutMs + 30_000;",
    "const timer = setTimeout(() => controller.abort(), 5000);",
    "fetch(url, { signal: AbortSignal.timeout(5000) });",
    "await readBytes(body, { maxBytes, timeoutMs: 1000 });",
    "db.prepare(`SELECT id FROM mails ORDER BY id\n    LIMIT 200`);",
  ])
    expect(problems(text), text).toHaveLength(1);
});

it("accepts limits with a basis", () => {
  for (const text of [
    "const A_LIMITS = {\n  /** How long it may take.\n   * Measured 2027-01-02: 2 s at most. */\n  timeoutMs: 5_000,\n  /** Platform: R2. */\n  page: 1000,\n} as const;",
    '// Choice: a short outage passes.\nconst retry: WorkflowStepConfig = {\n  timeout: "1 minute",\n};',
    "const timer = setTimeout(() => controller.abort(), A_LIMITS.timeoutMs);",
    "const timer = setTimeout(resolve, 0);",
    "db.prepare(`SELECT id FROM mails WHERE id=? LIMIT 1`);",
    "const FORMAT_VERSION = 3;",
  ])
    expect(problems(text), text).toEqual([]);
});

it("gives every limit of the Worker a basis", () => {
  const found = new Map(
    sources.flatMap(([path, text]) => {
      const list = problems(text);
      return list.length ? [[path, list] as const] : [];
    }),
  );
  const open = [...found].filter(([path]) => !NOT_CONVERTED.has(path));
  expect(open.flatMap(([path, list]) => list.map((problem) => `${path}: ${problem}`))).toEqual([]);
  // A converted file leaves the list for good.
  expect([...NOT_CONVERTED].filter((path) => !found.has(path))).toEqual([]);
});
