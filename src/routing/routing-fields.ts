/**
 * The one catalog of the fields that routing works with
 * ([plugins: fields](../../docs/plugins.md#fields)). Every match, of a rule, a push rule or
 * a plugin's manifest, may read any field of `MATCH_FIELDS`, and a plugin may be offered
 * any of them besides. A new field is added here alone, and no mode or kind of rule gets a
 * list of its own.
 */
import type { SignInFacts } from "../extraction/sign-in-reading.ts";

/**
 * What a match may read, by its type in the match:
 *
 * - `channel` is `mail` or `sms`. A rule or manifest is evaluated for an SMS only when it
 *   names `channel`, so one for mail never decides an SMS by accident.
 * - `authDomain` is the From domain when Cloudflare's verdict at receipt authenticates it,
 *   and `dmarc` Cloudflare's DMARC result word (ADR 0021 decision 2).
 * - `recipient` is the address the mail was delivered to.
 * - `hasCode`, `hasSignInLink` and `signInLinkHost` say what fumi read in the message
 *   (`src/extraction/sign-in-reading.ts`). The code and the link themselves are never in a
 *   match.
 * - `answersSentMail` is true when the mail answers one sent from fumi, and comes from the
 *   authenticated domain that one was sent to (ADR 0021, amendment of 2027-01-02).
 *
 * A text is empty when it is unknown or the message has none.
 */
const FIELD_TYPES = {
  subject: "string",
  from: "string",
  to: "string",
  hasAttachments: "bool",
  channel: "string",
  authDomain: "string",
  recipient: "string",
  dmarc: "string",
  hasCode: "bool",
  hasSignInLink: "bool",
  signInLinkHost: "string",
  answersSentMail: "bool",
} as const;
export type MatchField = keyof typeof FIELD_TYPES;
export const MATCH_FIELDS = Object.keys(FIELD_TYPES) as [MatchField, ...MatchField[]];

/**
 * What a rule may read: every field, and `receivedAt`, when fumi received the message,
 * read only as a time of day in a named zone: `receivedAt.timeIn("Asia/Tokyo") >= "01:54"`.
 * A manifest cannot read it: an offer carries the time itself, and the owner knows its own
 * hours.
 */
export type RuleField = MatchField | "receivedAt";
export const RULE_FIELDS: readonly RuleField[] = [...MATCH_FIELDS, "receivedAt"];
/** `instant` is `receivedAt` itself. */
export const RULE_FIELD_TYPES = { ...FIELD_TYPES, receivedAt: "instant" } as const;

/** What a plugin may be offered: every field a match may read, and what no match may, the
 * body, the code and the links among them. */
export const OFFER_FIELDS = [
  ...MATCH_FIELDS,
  "envelope",
  "text",
  "signIn",
  "authenticatedDomain",
] as [MatchField, ...(MatchField | "envelope" | "text" | "signIn" | "authenticatedDomain")[]];
export type OfferField = (typeof OFFER_FIELDS)[number];

/** The fields that are not in the message's own headers, so that they are read only for a
 * match or an offer that has them. */
export interface FieldNeeds {
  /** `authDomain` or `dmarc`, from Cloudflare's verdict in the original, or a field that
   * rests on them. */
  sender: boolean;
  /** `hasCode`, `hasSignInLink` or `signInLinkHost`, from the message's body. */
  signIn: boolean;
  /** `recipient`, from the receipt. */
  recipient: boolean;
  /** `answersSentMail`, from the sent mail in D1. */
  reply: boolean;
}

export function fieldNeeds(fields: Iterable<RuleField | OfferField>): FieldNeeds {
  const named = new Set<string>(fields);
  return {
    sender: named.has("authDomain") || named.has("dmarc") || named.has("answersSentMail"),
    signIn: SIGN_IN_FIELDS.some((field) => named.has(field)),
    recipient: named.has("recipient"),
    reply: named.has("answersSentMail"),
  };
}
export const SIGN_IN_FIELDS = [
  "hasCode",
  "hasSignInLink",
  "signInLinkHost",
] as const satisfies readonly (keyof SignInFacts)[];

export const allNeeds = (...needs: readonly FieldNeeds[]): FieldNeeds => ({
  sender: needs.some(({ sender }) => sender),
  signIn: needs.some(({ signIn }) => signIn),
  recipient: needs.some(({ recipient }) => recipient),
  reply: needs.some(({ reply }) => reply),
});
