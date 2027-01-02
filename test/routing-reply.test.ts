import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AuthDomainUnavailableError,
  repliedIds,
  routingAnswersSentMail,
  routingSignals,
} from "../src/routing/routing-auth.ts";
import { recordSent } from "./sent-mail.ts";

const SENT = "<sent-1@owner.invalid>";
const SHA = "a".repeat(64);
const key = (name: string) => `ingest/2027-01-02/${name}/raw.eml`;
const answers = (name: string, ...replied: string[]) =>
  routingAnswersSentMail(env, key(name), SHA, replied);

async function received(name: string, authDomain: string) {
  await env.MAIL_CATALOG.prepare(
    "INSERT INTO routing_auth_domains(raw_key,raw_sha256,auth_domain,dmarc,checked_at) VALUES(?,?,?,'pass',0)",
  )
    .bind(key(name), SHA, authDomain)
    .run();
}

beforeAll(async () => applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS));
beforeEach(async () => {
  await env.MAIL_CATALOG.batch(
    ["outbound_recipients", "outbound_operations", "routing_auth_domains"].map((table) =>
      env.MAIL_CATALOG.prepare(`DELETE FROM ${table}`),
    ),
  );
});

describe("answersSentMail (ADR 0021, amendment of 2027-01-02)", () => {
  it("is true only for an answer from an authenticated domain that the mail was sent to", async () => {
    await recordSent(SENT, "support@other.invalid", "Support@Example.com");
    await recordSent("<sent-2@owner.invalid>", "help@other.invalid");
    await received("answer", "example.com");
    await received("stranger", "stranger.invalid");
    await received("subdomain", "mail.example.com");
    await received("unauthenticated", "");
    expect(await answers("answer", "<unknown@x.invalid>", SENT)).toBe(true);
    // Who has only seen the ID, such as someone the mail was forwarded to.
    expect(await answers("stranger", SENT)).toBe(false);
    expect(await answers("subdomain", SENT)).toBe(false);
    expect(await answers("unauthenticated", SENT)).toBe(false);
    // The domain of another sent mail does not count for this one.
    await received("mixed", "example.com");
    expect(await answers("mixed", "<sent-2@owner.invalid>")).toBe(false);
    // An ID that fumi did not send, such as one of the sender's own earlier mail.
    await received("own", "example.com");
    expect(await answers("own", "<received@example.com>")).toBe(false);
  });

  it("is found once for the same bytes", async () => {
    await received("early", "example.com");
    expect(await answers("early", SENT)).toBe(false);
    await recordSent(SENT, "support@example.com");
    expect(await answers("early", SENT)).toBe(false);
    // Other bytes at the key are read anew.
    const raw = new TextEncoder().encode("From: a@example.com\r\n\r\n");
    await routingSignals(env, key("early"), "b".repeat(64), 1, raw);
    expect(
      await env.MAIL_CATALOG.prepare(
        "SELECT raw_sha256,answers_sent_mail FROM routing_auth_domains",
      ).first(),
    ).toEqual({ raw_sha256: "b".repeat(64), answers_sent_mail: null });
  });

  it("says nothing of an answer whose original cannot be read, and reads nothing for other mail", async () => {
    await recordSent(SENT, "support@example.com");
    await expect(answers("missing", SENT)).rejects.toThrow(AuthDomainUnavailableError);
    const reads = vi.spyOn(env.MAIL_ARCHIVE, "get");
    expect(await answers("missing")).toBe(false);
    expect(reads).not.toHaveBeenCalled();
  });

  it("reads the IDs of In-Reply-To and References from the stored metadata", () => {
    expect(
      repliedIds(
        JSON.stringify({
          messageId: "<own@x.invalid>",
          inReplyTo: SENT,
          references: "<a@b> <c@d>",
        }),
      ),
    ).toEqual([SENT, "<a@b>", "<c@d>"]);
    expect(repliedIds(JSON.stringify({ inReplyTo: null }))).toEqual([]);
    expect(repliedIds("{")).toEqual([]);
    expect(repliedIds("null")).toEqual([]);
  });
});
