import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { handleHttp } from "../src/http/http.ts";
import {
  finishSms,
  handleSmsIngest,
  parseSmsWebhook,
  SMS_INGEST_PATH,
  SMS_LIMITS,
  type SmsIngestEnvironment,
} from "../src/sms/sms-ingest.ts";

// Synthetic values only: no real number, device, key or message.
const origin = "https://mail.example.invalid";
const url = `${origin}${SMS_INGEST_PATH}`;
const currentKey = "synthetic-current-signing-key-0123456789abcdef";
const previousKey = "synthetic-previous-signing-key-0123456789abcdef";
const device = "synthetic-device-0001";
const config = { deviceIds: [device] };
const signingKeys = { SMS_SIGNING_KEY: currentKey, SMS_SIGNING_KEY_PREVIOUS: previousKey };
const encoder = new TextEncoder();

function smsEnv(
  value: unknown = config,
  signing: Record<string, string> = signingKeys,
): SmsIngestEnvironment {
  return {
    MAIL_CATALOG: env.MAIL_CATALOG,
    MAIL_ARCHIVE: env.MAIL_ARCHIVE,
    SMS_INGEST_CONFIG: typeof value === "string" ? value : JSON.stringify(value),
    ...signing,
  };
}

function webhook(
  overrides: { envelope?: Record<string, unknown>; payload?: Record<string, unknown> } = {},
) {
  return JSON.stringify({
    deviceId: device,
    event: "sms:received",
    id: `env-${crypto.randomUUID()}`,
    webhookId: "synthetic-webhook",
    ...overrides.envelope,
    payload: {
      messageId: "synthetic-message",
      message: "Synthetic code 000000",
      sender: "+81000000009",
      recipient: "+817000000000",
      simNumber: 2,
      receivedAt: "2026-12-10T20:15:00.000+09:00",
      ...overrides.payload,
    },
  });
}

async function sign(key: string, body: string | Uint8Array, timestamp: string) {
  const bytes = typeof body === "string" ? encoder.encode(body) : body;
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const message = new Uint8Array([...bytes, ...encoder.encode(timestamp)]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, message)).toHex();
}

async function signed(
  body: string | Uint8Array,
  at: number,
  options: {
    key?: string;
    timestamp?: string;
    headers?: Record<string, string>;
    target?: string;
  } = {},
) {
  const timestamp = options.timestamp ?? String(Math.floor(at / 1000));
  return new Request(options.target ?? url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-timestamp": timestamp,
      "x-signature": await sign(options.key ?? currentKey, body, timestamp),
      ...options.headers,
    },
    body,
  });
}

/** Each test uses its own UTC day, so its sms/<day>/ prefix holds only its objects. */
function day(date: string) {
  return Date.parse(`${date}T03:00:00.000Z`);
}

async function objects(date: string) {
  const listed = await env.MAIL_ARCHIVE.list({ prefix: `sms/${date}/` });
  return listed.objects.map((object) => object.key).toSorted();
}

async function rowsFor(envelopeId: string) {
  const { results } = await env.MAIL_CATALOG.prepare(
    "SELECT * FROM sms_messages WHERE envelope_id = ?",
  )
    .bind(envelopeId)
    .all<Record<string, unknown>>();
  return results;
}

/** The stored previews of the SMS of one UTC day. */
async function previewsOf(date: string) {
  const { results } = await env.MAIL_CATALOG.prepare(
    "SELECT raw_key,preview,code_value,code_expires_at FROM mail_previews WHERE raw_key LIKE ? ORDER BY raw_key",
  )
    .bind(`sms/${date}/%`)
    .all();
  return results;
}

/** The SMS of a UTC day in the content index, with the number of their chunks. */
async function searchedOf(date: string) {
  const { results } = await env.MAIL_CATALOG.prepare(
    `SELECT COALESCE(d.raw_key,c.raw_key) AS raw_key,COUNT(c.id) AS chunks
    FROM mail_search_documents d FULL JOIN mail_search_chunks c ON c.raw_key=d.raw_key
    WHERE COALESCE(d.raw_key,c.raw_key) LIKE ? GROUP BY 1 ORDER BY 1`,
  )
    .bind(`sms/${date}/%`)
    .all();
  return results;
}

/** The catalog's SMS sources under a UTC day. */
async function sourcesOf(date: string) {
  const { results } = await env.MAIL_CATALOG.prepare(
    "SELECT * FROM archive_sources WHERE source_kind='sms' AND raw_key LIKE ? ORDER BY raw_key",
  )
    .bind(`sms/${date}/%`)
    .all<Record<string, unknown>>();
  return results;
}

async function json(response: Response) {
  return (await response.json()) as Record<string, unknown>;
}

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("parseSmsWebhook", () => {
  const parse = (body: string | Uint8Array) =>
    parseSmsWebhook(typeof body === "string" ? encoder.encode(body) : body);
  const change = (options: Parameters<typeof webhook>[0]) => parse(webhook(options));

  it("accepts each field up to its limit and reads an absent one as null", () => {
    const longest = {
      messageId: "m".repeat(256),
      message: "",
      sender: "s".repeat(128),
      recipient: "r".repeat(32),
      simNumber: -1,
      receivedAt: "2026-12-10T20:15:00.000+09:00",
    };
    const envelope = { deviceId: "d".repeat(128), event: "e".repeat(64), id: "i".repeat(128) };
    expect(
      change({ envelope: { ...envelope, other: 1 }, payload: { ...longest, other: 1 } }),
    ).toEqual({
      ok: true,
      sms: {
        deviceId: envelope.deviceId,
        event: envelope.event,
        envelopeId: envelope.id,
        messageId: longest.messageId,
        sender: longest.sender,
        recipient: longest.recipient,
        simNumber: -1,
        message: "",
        deviceReceivedAt: longest.receivedAt,
      },
    });
    for (const absent of [undefined, null])
      expect(change({ payload: { recipient: absent, simNumber: absent } })).toMatchObject({
        ok: true,
        sms: { recipient: null, simNumber: null },
      });
  });

  it("names which part of a body it does not understand", () => {
    const reason = (parsed: ReturnType<typeof parse>) => (parsed.ok ? null : parsed.reason);
    for (const body of ["", "{", new Uint8Array([0x22, 0xff, 0x22])])
      expect(reason(parse(body))).toBe("invalid_json");
    for (const body of ["null", "1", '"text"', "[]", "{}"])
      expect(reason(parse(body))).toBe("invalid_envelope");
    for (const envelope of [
      { deviceId: "" },
      { deviceId: "d".repeat(129) },
      { event: "e".repeat(65) },
      { id: "i".repeat(129) },
      { id: 1 },
    ])
      expect(reason(change({ envelope }))).toBe("invalid_envelope");
    for (const payload of [undefined, null, [], "text"])
      expect(reason(parse(JSON.stringify({ deviceId: "d", event: "e", id: "i", payload })))).toBe(
        "invalid_payload",
      );
    for (const payload of [
      { messageId: "" },
      { messageId: "m".repeat(257) },
      { message: undefined },
      { message: null },
      { sender: "" },
      { sender: "s".repeat(129) },
      { recipient: "" },
      { recipient: "r".repeat(33) },
      { simNumber: 1.5 },
      { simNumber: 2 ** 53 },
      { simNumber: "1" },
      { receivedAt: "yesterday" },
      { receivedAt: `2026-12-10T20:15:00.000+09:00${" ".repeat(64)}` },
    ])
      expect(reason(change({ payload }))).toBe("invalid_payload");
  });
});

describe("SMS ingest", () => {
  it("keeps the signed body byte for byte, writes one row and answers retries as duplicates", async () => {
    const now = day("2026-01-01");
    const body = webhook();
    const envelopeId = JSON.parse(body).id as string;
    const stored = vi.fn();
    const first = await handleSmsIngest(await signed(body, now), smsEnv(), () => now, stored);
    expect(first.status).toBe(200);
    expect(await json(first)).toEqual({ status: "stored" });

    const keys = await objects("2026-01-01");
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^sms\/2026-01-01\/[0-9a-f-]{36}\/raw\.json$/);
    expect(keys[1]).toBe(keys[0]!.replace("raw.json", "receipt.json"));
    const raw = await env.MAIL_ARCHIVE.get(keys[0]!);
    expect(await raw!.text()).toBe(body);
    const receipt = JSON.parse(await (await env.MAIL_ARCHIVE.get(keys[1]!))!.text());
    expect(receipt).toMatchObject({ schemaVersion: 1, status: "stored", envelopeId });

    const rows = await rowsFor(envelopeId);
    expect(rows).toEqual([
      expect.objectContaining({
        sms_id: `sms_${keys[0]!.split("/")[2]}`,
        device_id: device,
        message_id: "synthetic-message",
        sender: "+81000000009",
        recipient: "+817000000000",
        sim_number: 2,
        body: "Synthetic code 000000",
        device_received_at: "2026-12-10T20:15:00.000+09:00",
        received_at: new Date(now).toISOString(),
        raw_key: keys[0],
      }),
    ]);

    // The same SMS is a source of the catalog, beside mail.
    const sources = [
      expect.objectContaining({
        source_namespace: "sms-v1",
        external_id: keys[0]!.split("/")[2],
        raw_key: keys[0],
        receipt_key: keys[1],
        received_at: new Date(now).toISOString(),
        receipt_snapshot: null,
        raw_state: "present",
        receipt_state: "valid",
        raw_size: encoder.encode(body).byteLength,
        raw_sha256: receipt.raw.sha256,
        notify_events: 0,
      }),
    ];
    expect(await sourcesOf("2026-01-01")).toEqual(sources);
    // So is its preview, for the list.
    const previews = [
      {
        raw_key: keys[0],
        preview: "Synthetic code 000000",
        code_value: null,
        code_expires_at: null,
      },
    ];
    expect(await previewsOf("2026-01-01")).toEqual(previews);
    // And its text, for the content search.
    const searched = [{ raw_key: keys[0], chunks: 1 }];
    expect(await searchedOf("2026-01-01")).toEqual(searched);

    // The app regenerates X-Timestamp and the signature on every attempt.
    // The stored SMS, and only it, is handed on to the owner offer (ADR 0014).
    expect(stored).toHaveBeenCalledExactlyOnceWith(keys[0], new Date(now).toISOString());
    const retry = await handleSmsIngest(
      await signed(body, now + 60_000),
      smsEnv(),
      () => now + 60_000,
      stored,
    );
    expect(await json(retry)).toEqual({ status: "duplicate" });
    expect(stored).toHaveBeenCalledTimes(1);
    expect(await rowsFor(envelopeId)).toHaveLength(1);
    expect(await sourcesOf("2026-01-01")).toEqual(sources);
    expect(await previewsOf("2026-01-01")).toEqual(previews);
    expect(await searchedOf("2026-01-01")).toEqual(searched);
    expect(await objects("2026-01-01")).toHaveLength(2);
  });

  it("stores no SMS without its source, so the phone's retry stores both", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const now = day("2026-01-21");
    const body = webhook();
    const envelopeId = JSON.parse(body).id as string;
    const send = async () => handleSmsIngest(await signed(body, now), smsEnv(), () => now);
    await env.MAIL_CATALOG.prepare(
      "CREATE TRIGGER synthetic_outage BEFORE INSERT ON archive_sources BEGIN SELECT RAISE(ABORT,'synthetic'); END",
    ).run();
    try {
      await expect(send()).rejects.toThrow();
      expect(await rowsFor(envelopeId)).toEqual([]);
    } finally {
      await env.MAIL_CATALOG.exec("DROP TRIGGER synthetic_outage");
    }
    expect(await json(await send())).toEqual({ status: "stored" });
    expect(await rowsFor(envelopeId)).toHaveLength(1);
    expect(await sourcesOf("2026-01-21")).toHaveLength(1);
  });

  it("keeps every line: another SIM, another number and a missing recipient", async () => {
    const now = day("2026-01-02");
    const bodies = [
      webhook({ payload: { recipient: "+61400000000", simNumber: 1 } }),
      webhook({ payload: { recipient: null, simNumber: 2 } }),
      webhook({ payload: { recipient: null, simNumber: null } }),
    ];
    const missingRecipient = JSON.parse(webhook());
    delete missingRecipient.payload.recipient;
    bodies.push(JSON.stringify(missingRecipient));
    for (const body of bodies) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      const response = await handleSmsIngest(await signed(body, now), smsEnv(), () => now);
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      expect(await json(response)).toEqual({ status: "stored" });
    }
    expect(await objects("2026-01-02")).toHaveLength(8);
    expect(await rowsFor(JSON.parse(bodies[0] ?? "{}").id)).toEqual([
      expect.objectContaining({ recipient: "+61400000000", sim_number: 1 }),
    ]);
    expect(await rowsFor(JSON.parse(bodies[2] ?? "{}").id)).toEqual([
      expect.objectContaining({ recipient: null, sim_number: null }),
    ]);
    expect(await rowsFor(missingRecipient.id)).toEqual([
      expect.objectContaining({ recipient: null }),
    ]);
    // A configuration from before this decision still parses; its line is ignored.
    const older = { ...config, line: { recipients: ["+817000000000"], simNumber: 2 } };
    const extra = webhook({ payload: { recipient: "+61400000000", simNumber: 1 } });
    expect(
      await json(await handleSmsIngest(await signed(extra, now), smsEnv(older), () => now)),
    ).toEqual({ status: "stored" });
  });

  it("records the owner's configured number of the SIM an SMS arrived on", async () => {
    const now = day("2026-01-08");
    const lines = {
      ...config,
      lines: [
        { deviceId: device, simNumber: 1, number: "+817000000001" },
        { deviceId: device, simNumber: 2, number: "+61400000001" },
      ],
    };
    const bodies = [
      webhook({ payload: { recipient: null, simNumber: 1 } }),
      webhook({ payload: { recipient: "+817000000000", simNumber: 2 } }),
      webhook({ payload: { recipient: null, simNumber: 3 } }),
      webhook({ payload: { recipient: null, simNumber: null } }),
    ];
    for (const body of bodies) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      const response = await handleSmsIngest(await signed(body, now), smsEnv(lines), () => now);
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      expect(await json(response)).toEqual({ status: "stored" });
    }
    const [first, second, third, fourth] = bodies.map((body) => JSON.parse(body).id as string);
    // The configured number wins over the number the phone reported; an unmapped SIM
    // index or an unknown one has none.
    expect(await rowsFor(first!)).toEqual([
      expect.objectContaining({ sim_number: 1, line_number: "+817000000001", recipient: null }),
    ]);
    expect(await rowsFor(second!)).toEqual([
      expect.objectContaining({ line_number: "+61400000001", recipient: "+817000000000" }),
    ]);
    expect(await rowsFor(third!)).toEqual([expect.objectContaining({ line_number: null })]);
    expect(await rowsFor(fourth!)).toEqual([expect.objectContaining({ line_number: null })]);
    // A later map (a SIM swapped) never renumbers a stored SMS.
    const swapped = {
      ...config,
      lines: [{ deviceId: device, simNumber: 2, number: "+61400000002" }],
    };
    const later = webhook({ payload: { simNumber: 2 } });
    expect(
      await json(await handleSmsIngest(await signed(later, now), smsEnv(swapped), () => now)),
    ).toEqual({ status: "stored" });
    expect(await rowsFor(JSON.parse(later).id)).toEqual([
      expect.objectContaining({ line_number: "+61400000002" }),
    ]);
    expect(await rowsFor(second!)).toEqual([
      expect.objectContaining({ line_number: "+61400000001" }),
    ]);
  });

  it("refuses a missing, wrong or stale signature and accepts the previous key during a rotation", async () => {
    const now = day("2026-01-03");
    const body = webhook();
    const unsigned = await handleSmsIngest(
      new Request(url, { method: "POST", body }),
      smsEnv(),
      () => now,
    );
    expect(unsigned.status).toBe(401);
    expect(await json(unsigned)).toEqual({ error: { code: "signature_invalid" } });

    const wrongKey = await handleSmsIngest(
      await signed(body, now, { key: "synthetic-unknown-signing-key-0123456789abcdef" }),
      smsEnv(),
      () => now,
    );
    expect(wrongKey.status).toBe(401);

    // A signature over other bytes than the ones sent.
    const tampered = await signed(body, now);
    const swapped = new Request(url, {
      method: "POST",
      headers: tampered.headers,
      body: body.replace("000000", "111111"),
    });
    expect((await handleSmsIngest(swapped, smsEnv(), () => now)).status).toBe(401);

    for (const skew of [SMS_LIMITS.clockSkewSeconds + 1, -(SMS_LIMITS.clockSkewSeconds + 1)]) {
      // oxlint-disable-next-line no-await-in-loop -- Two sequential cases.
      const request = await signed(body, now + skew * 1000);
      // oxlint-disable-next-line no-await-in-loop -- Two sequential cases.
      const stale = await handleSmsIngest(request, smsEnv(), () => now);
      expect(stale.status).toBe(401);
      // oxlint-disable-next-line no-await-in-loop -- Two sequential cases.
      expect(await json(stale)).toEqual({ error: { code: "timestamp_invalid" } });
    }
    expect(await objects("2026-01-03")).toEqual([]);

    const rotated = await handleSmsIngest(
      await signed(body, now + 299_000, { key: previousKey }),
      smsEnv(),
      () => now,
    );
    expect(await json(rotated)).toEqual({ status: "stored" });
  });

  it("refuses unknown devices and other events, which the phone retries", async () => {
    const now = day("2026-01-04");
    const stranger = webhook({ envelope: { deviceId: "synthetic-device-9999" } });
    const forbidden = await handleSmsIngest(await signed(stranger, now), smsEnv(), () => now);
    expect(forbidden.status).toBe(403);
    expect(await json(forbidden)).toEqual({ error: { code: "device_not_allowed" } });

    for (const event of ["sms:sent", "sms:batch:received", "sms:data-received", "mms:received"]) {
      const other = webhook({ envelope: { event } });
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      const refused = await handleSmsIngest(await signed(other, now), smsEnv(), () => now);
      expect(refused.status).toBe(422);
    }
    expect(await objects("2026-01-04")).toEqual([]);
  });

  it("keeps a signed body of an unexpected shape as an original and answers 2xx", async () => {
    const now = day("2026-01-05");
    const bodies = [
      "not json",
      JSON.stringify([1, 2]),
      JSON.stringify({
        deviceId: device,
        event: "sms:received",
        id: "env-x",
        payload: { message: 1 },
      }),
      new Uint8Array([0x7b, 0xff, 0x7d]),
    ];
    for (const body of bodies) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      const response = await handleSmsIngest(await signed(body, now), smsEnv(), () => now);
      expect(response.status).toBe(200);
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      expect(await json(response)).toEqual({ status: "malformed" });
    }
    const keys = await objects("2026-01-05");
    expect(keys.filter((key) => key.endsWith("/raw.json"))).toHaveLength(bodies.length);
    const receipts = keys.filter((key) => key.endsWith("/receipt.json"));
    expect(receipts).toHaveLength(bodies.length);
    for (const key of receipts) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential reads.
      const receipt = JSON.parse(await (await env.MAIL_ARCHIVE.get(key))!.text());
      expect(receipt.status).toBe("malformed");
    }
    const stored = await env.MAIL_ARCHIVE.get(keys.find((key) => key.endsWith("/raw.json"))!);
    expect(stored).not.toBeNull();
    const row = await env.MAIL_CATALOG.prepare(
      "SELECT COUNT(*) AS n FROM sms_messages WHERE received_at LIKE '2026-01-05%'",
    ).first<{ n: number }>();
    expect(row?.n).toBe(0);
    expect(await sourcesOf("2026-01-05")).toEqual([]);
    expect(await previewsOf("2026-01-05")).toEqual([]);
    expect(await searchedOf("2026-01-05")).toEqual([]);
  });

  it("refuses bodies above 16 KiB, other methods and an unconfigured or invalid configuration", async () => {
    const now = day("2026-01-06");
    const large = webhook({ payload: { message: "x".repeat(SMS_LIMITS.bodyBytes) } });
    // A declared Content-Length above the limit, or not a number, is refused before the
    // body is read: the small valid body would otherwise be stored.
    const small = webhook();
    for (const length of [String(SMS_LIMITS.bodyBytes + 1), "12x", "-1"]) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      const request = await signed(small, now, { headers: { "content-length": length } });
      expect(request.headers.get("content-length")).toBe(length);
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      const declared = await handleSmsIngest(request, smsEnv(), () => now);
      expect(declared.status).toBe(413);
    }
    // A body without Content-Length is still bounded while it is read.
    const streamed = await signed(large, now);
    const chunked = new Request(url, {
      method: "POST",
      headers: {
        "x-timestamp": streamed.headers.get("x-timestamp")!,
        "x-signature": streamed.headers.get("x-signature")!,
      },
      body: new Blob([large]).stream(),
      duplex: "half",
    } as RequestInit);
    expect((await handleSmsIngest(chunked, smsEnv(), () => now)).status).toBe(413);

    const get = await handleSmsIngest(new Request(url), smsEnv(), () => now);
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    const query = await handleSmsIngest(
      await signed(webhook(), now, { target: `${url}?a=1` }),
      smsEnv(),
      () => now,
    );
    expect(query.status).toBe(404);

    for (const partial of [
      smsEnv(config, {}),
      { MAIL_CATALOG: env.MAIL_CATALOG, MAIL_ARCHIVE: env.MAIL_ARCHIVE, ...signingKeys },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      const request = await signed(webhook(), now);
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      const unconfigured = await handleSmsIngest(request, partial, () => now);
      expect(unconfigured.status).toBe(503);
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      expect(await json(unconfigured)).toEqual({ error: { code: "sms_not_configured" } });
    }
    const invalid: [unknown, Record<string, string>][] = [
      ["{", signingKeys],
      [config, { SMS_SIGNING_KEY: "short" }],
      [config, { SMS_SIGNING_KEY: currentKey, SMS_SIGNING_KEY_PREVIOUS: "short" }],
      [config, { SMS_SIGNING_KEY: "x".repeat(257) }],
      [{ ...config, deviceIds: [] }, signingKeys],
      [{ deviceIds: "synthetic-device-0001" }, signingKeys],
      [["not", "an", "object"], signingKeys],
      [{ ...config, lines: {} }, signingKeys],
      [{ ...config, lines: null }, signingKeys],
      [{ deviceIds: Array.from({ length: 9 }, (_, index) => `device-${index}`) }, signingKeys],
      [
        {
          deviceIds: ["device-0", "device-1", "device-2"],
          lines: Array.from({ length: 17 }, (_, index) => ({
            deviceId: `device-${Math.floor(index / 8)}`,
            simNumber: (index % 8) + 1,
            number: `+8170000000${String(index).padStart(2, "0")}`,
          })),
        },
        signingKeys,
      ],
      [
        { ...config, lines: [{ deviceId: device, simNumber: 9, number: "+817000000001" }] },
        signingKeys,
      ],
      [
        { ...config, lines: [{ deviceId: device, simNumber: 1, number: "+8170000000000000" }] },
        signingKeys,
      ],
      [
        {
          ...config,
          lines: [{ deviceId: "synthetic-device-0002", simNumber: 1, number: "+817000000001" }],
        },
        signingKeys,
      ],
      [
        { ...config, lines: [{ deviceId: device, simNumber: 0, number: "+817000000001" }] },
        signingKeys,
      ],
      [
        { ...config, lines: [{ deviceId: device, simNumber: 1.5, number: "+817000000001" }] },
        signingKeys,
      ],
      [
        { ...config, lines: [{ deviceId: device, simNumber: 1, number: "07000000001" }] },
        signingKeys,
      ],
      [
        {
          ...config,
          lines: [{ deviceId: device, simNumber: 1, number: "+817000000001", label: "x" }],
        },
        signingKeys,
      ],
      [
        {
          ...config,
          lines: [
            { deviceId: device, simNumber: 1, number: "+817000000001" },
            { deviceId: device, simNumber: 1, number: "+817000000002" },
          ],
        },
        signingKeys,
      ],
    ];
    for (const [value, signing] of invalid) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      const request = await signed(webhook(), now);
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      const response = await handleSmsIngest(request, smsEnv(value, signing), () => now);
      expect(response.status).toBe(503);
      // An unsigned caller cannot tell an invalid configuration from a missing one.
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      expect(await json(response)).toEqual({ error: { code: "sms_not_configured" } });
    }
    // Without a rotation, only the current key is configured.
    const single = await signed(webhook(), now);
    expect(
      (await handleSmsIngest(single, smsEnv(config, { SMS_SIGNING_KEY: currentKey }), () => now))
        .status,
    ).toBe(200);
    const old = await signed(webhook(), now, { key: previousKey });
    expect(
      (await handleSmsIngest(old, smsEnv(config, { SMS_SIGNING_KEY: currentKey }), () => now))
        .status,
    ).toBe(401);
    expect((await objects("2026-01-06")).length).toBe(2);
  });

  it("never logs the text, sender or numbers", async () => {
    const now = day("2026-01-07");
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    vi.spyOn(console, "error").mockImplementation((line: string) => void lines.push(line));
    const secret = "Synthetic secret text 424242";
    for (const recipient of ["+817000000000", "+61400000000"]) {
      const body = webhook({ payload: { message: secret, recipient } });
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      await handleSmsIngest(await signed(body, now), smsEnv(), () => now);
    }
    await handleSmsIngest(await signed(`{"message":"${secret}"}`, now), smsEnv(), () => now);
    const output = lines.join("\n");
    expect(lines.length).toBeGreaterThan(0);
    expect(output).toContain('"status":"stored"');
    expect(output).toContain('"status":"malformed"');
    for (const value of [secret, "424242", "+81000000009", "+817000000000", "+61400000000", device])
      expect(output).not.toContain(value);
  });

  it("answers 500 and logs a fixed code when storage fails, so the phone retries", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => void lines.push(line));
    vi.spyOn(env.MAIL_ARCHIVE, "put").mockRejectedValue(new Error("synthetic R2 failure"));
    const httpEnv = { ...env, ...signingKeys, SMS_INGEST_CONFIG: JSON.stringify(config) } as Env;
    const body = webhook();
    const response = await handleHttp(await signed(body, Date.now()), httpEnv);
    expect(response.status).toBe(500);
    expect(await json(response)).toEqual({ error: { code: "internal_error" } });
    expect(lines.join("\n")).toContain("storage_failed");
    expect(lines.join("\n")).not.toContain("synthetic R2 failure");
    expect(await rowsFor(JSON.parse(body).id)).toEqual([]);
  });

  it("is the only /api/sms path served without Access, and keeps the origin check", async () => {
    const now = Date.now();
    const changed = vi.fn<() => Promise<number>>(async () => 1);
    const createBatch = vi.fn(async ({ instances }: { instances: { id: string }[] }) => ({
      created: instances,
      errors: [],
    }));
    const send = vi.fn(async () => ({}) as never);
    const httpEnv = {
      ...env,
      ...signingKeys,
      SMS_INGEST_CONFIG: JSON.stringify(config),
      MAIL_TASKS: { send } as unknown as Env["MAIL_TASKS"],
      MAIL_LIVE: { getByName: () => ({ changed }) } as unknown as Env["MAIL_LIVE"],
      MAIL_PROCESSING: { createBatch } as unknown as Env["MAIL_PROCESSING"],
    } as Env;
    const unsigned = await handleHttp(new Request(url, { method: "POST", body: "{}" }), httpEnv);
    expect(unsigned.status).toBe(401);
    expect(unsigned.headers.get("cache-control")).toBe("no-store");
    expect(await json(unsigned)).toEqual({ error: { code: "signature_invalid" } });
    expect(changed).not.toHaveBeenCalled();
    // The stored SMS is offered to owners after the answer, in the request's waitUntil; open
    // lists are told of the SMS and then of the owner's answer (ADR 0026). Its Workflow
    // starts after the offer (#788).
    const waits: Promise<unknown>[] = [];
    const stored = await handleHttp(await signed(webhook(), now), httpEnv, {
      waitUntil: (promise: Promise<unknown>) => void waits.push(promise),
      passThroughOnException: () => undefined,
    } as unknown as Parameters<typeof handleHttp>[2]);
    expect(await json(stored)).toEqual({ status: "stored" });
    expect(waits).toHaveLength(3);
    // For when the request ends before it has started the Workflow.
    expect(send).toHaveBeenCalledExactlyOnceWith(
      {
        task: "look_at_message",
        rawKey: expect.stringMatching(/^sms\//),
        since: expect.any(Number),
      },
      { delaySeconds: 60 },
    );
    await Promise.all(waits);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(createBatch).toHaveBeenCalledTimes(1);
    expect(createBatch.mock.calls[0]![0].instances).toEqual([
      expect.objectContaining({
        id: expect.stringMatching(/^sms-v1-\d{4}-\d{2}-\d{2}-[0-9a-f-]{36}$/),
        params: {
          rawKey: expect.stringMatching(/^sms\/.*\/raw\.json$/),
          pipelineVersion: "sms-v1",
        },
      }),
    ]);

    for (const path of ["/api/smsX", "/api/sms/ingest/", "/api/sms/other", "/api/sms"]) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      const request = await signed(webhook(), now, { target: `${origin}${path}` });
      // oxlint-disable-next-line no-await-in-loop -- Sequential cases.
      const response = await handleHttp(request, httpEnv);
      expect(response.status).toBe(404);
    }
    const foreign = await handleHttp(
      await signed(webhook(), now, { headers: { origin: "https://other.example.invalid" } }),
      httpEnv,
    );
    expect(foreign.status).toBe(403);
  });
});

describe("finishing an SMS whose request stopped", () => {
  const today = () => new Date().toISOString().slice(0, 10);

  async function putRaw(body: string, metadata?: Record<string, string>) {
    const prefix = `sms/${today()}/${crypto.randomUUID()}`;
    const bytes = encoder.encode(body);
    const sha256 = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
    await env.MAIL_ARCHIVE.put(`${prefix}/raw.json`, bytes, {
      customMetadata: metadata ?? {
        schemaVersion: "1",
        receivedAt: new Date().toISOString(),
        sha256,
        signature: "verified",
      },
    });
    return prefix;
  }

  it("finishes a raw body that a request stored but never receipted", async () => {
    const body = webhook();
    const envelopeId = JSON.parse(body).id as string;
    const prefix = await putRaw(body);
    // The repaired row gets the line number of the configuration in force now.
    const lines = {
      ...config,
      lines: [{ deviceId: device, simNumber: 2, number: "+817000000001" }],
    };
    expect(await finishSms(smsEnv(lines), `${prefix}/raw.json`)).toBe("stored");
    expect(await rowsFor(envelopeId)).toEqual([
      expect.objectContaining({
        sms_id: `sms_${prefix.split("/")[2]}`,
        raw_key: `${prefix}/raw.json`,
        line_number: "+817000000001",
      }),
    ]);
    const receipt = JSON.parse(
      await (await env.MAIL_ARCHIVE.get(`${prefix}/receipt.json`))!.text(),
    );
    expect(receipt.status).toBe("stored");
    // Again changes nothing.
    expect(await finishSms(smsEnv(), `${prefix}/raw.json`)).toBe("stored");
    expect(await rowsFor(envelopeId)).toHaveLength(1);
  });

  it("records a duplicate when a retry already stored the row", async () => {
    const now = Date.now();
    const body = webhook();
    const envelopeId = JSON.parse(body).id as string;
    const orphan = await putRaw(body);
    expect(await json(await handleSmsIngest(await signed(body, now), smsEnv(), () => now))).toEqual(
      { status: "stored" },
    );
    expect(await finishSms(smsEnv(), `${orphan}/raw.json`)).toBe("duplicate");
    const receipt = JSON.parse(
      await (await env.MAIL_ARCHIVE.get(`${orphan}/receipt.json`))!.text(),
    );
    const [row] = await rowsFor(envelopeId);
    expect(receipt).toMatchObject({ status: "duplicate", duplicateOf: row!["sms_id"] });
    expect(await rowsFor(envelopeId)).toHaveLength(1);
    const received = (await sourcesOf(new Date(now).toISOString().slice(0, 10))).map(
      (source) => source["raw_key"],
    );
    expect(received).toContain(row!["raw_key"]);
    expect(received).not.toContain(`${orphan}/raw.json`);
    const previewed = (await previewsOf(orphan.split("/")[1]!)).map(
      (preview) => preview["raw_key"],
    );
    expect(previewed).not.toContain(`${orphan}/raw.json`);
    const searched = (await searchedOf(orphan.split("/")[1]!)).map((entry) => entry["raw_key"]);
    expect(searched).toContain(row!["raw_key"]);
    expect(searched).not.toContain(`${orphan}/raw.json`);
    // Its receipt says what it is from now on, also when the other row is gone.
    await env.MAIL_CATALOG.prepare("DELETE FROM sms_messages WHERE envelope_id=?")
      .bind(envelopeId)
      .run();
    expect(await finishSms(smsEnv(), `${orphan}/raw.json`)).toBe("duplicate");
    expect(await rowsFor(envelopeId)).toEqual([]);
  });

  it("gives a body that is no SMS a receipt and nothing else", async () => {
    const orphan = `${await putRaw('{"event":"sms:received"}')}/raw.json`;
    // The second time its receipt says so.
    expect(await finishSms(smsEnv(), orphan)).toBe("malformed");
    expect(await finishSms(smsEnv(), orphan)).toBe("malformed");
    const received = orphan.split("/")[1]!;
    expect((await sourcesOf(received)).map((row) => row["raw_key"])).not.toContain(orphan);
    expect((await previewsOf(received)).map((row) => row["raw_key"])).not.toContain(orphan);
    expect((await searchedOf(received)).map((row) => row["raw_key"])).not.toContain(orphan);
    expect(
      await env.MAIL_CATALOG.prepare("SELECT COUNT(*) AS n FROM sms_messages WHERE raw_key=?")
        .bind(orphan)
        .first("n"),
    ).toBe(0);
  });

  it("finds nothing to finish without the original", async () => {
    const key = `sms/${today()}/${crypto.randomUUID()}/raw.json`;
    expect(await finishSms(smsEnv(), key)).toBe("missing");
  });

  it("keeps a request's own row as stored when only its receipt is missing", async () => {
    const now = Date.now();
    const body = webhook();
    const envelopeId = JSON.parse(body).id as string;
    expect(await json(await handleSmsIngest(await signed(body, now), smsEnv(), () => now))).toEqual(
      { status: "stored" },
    );
    const [row] = await rowsFor(envelopeId);
    const prefix = (row!["raw_key"] as string).replace(/\/raw\.json$/, "");
    await env.MAIL_ARCHIVE.delete(`${prefix}/receipt.json`);
    expect(await finishSms(smsEnv(), `${prefix}/raw.json`)).toBe("stored");
    const receipt = JSON.parse(
      await (await env.MAIL_ARCHIVE.get(`${prefix}/receipt.json`))!.text(),
    );
    expect(receipt).toMatchObject({ status: "stored", id: row!["sms_id"] });
    expect(receipt.duplicateOf).toBeUndefined();
  });

  it("does not trust a raw object without verified metadata or with other bytes", async () => {
    const unverified = await putRaw(webhook(), {
      schemaVersion: "1",
      receivedAt: new Date().toISOString(),
    });
    const altered = await putRaw(webhook(), {
      schemaVersion: "1",
      receivedAt: new Date().toISOString(),
      sha256: "0".repeat(64),
      signature: "verified",
    });
    for (const prefix of [unverified, altered]) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential checks.
      expect(await finishSms(smsEnv(), `${prefix}/raw.json`)).toBe("invalid");
      // oxlint-disable-next-line no-await-in-loop -- As above.
      expect(await env.MAIL_ARCHIVE.head(`${prefix}/receipt.json`)).toBeNull();
    }
  });
});
