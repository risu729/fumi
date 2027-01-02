/**
 * The one reading of a message's verification code and sign-in links. Routing, the offers
 * to owners and observers, the classifier, and the rows that the web client and Web Push
 * read all take it from here, so that no two of them can find different ones
 * ([plugins](../../docs/plugins.md#fields)). Nothing else calls the extractors
 * (test/module-layout.test.ts).
 *
 * Codes and links are secrets: a reading never goes to a rule, a log or Workflow state.
 */
import { htmlToText } from "./html-text.ts";
import { readSignInLinks } from "./sign-in-link.ts";
import type { SignInLinkReading } from "./sign-in-link.ts";
import { extractVerificationCode, subjectNamesCode } from "./verification-code.ts";
import type { VerificationCode } from "./verification-code.ts";

export interface SignInMessage {
  channel: "mail" | "sms";
  /** Empty for an SMS. */
  subject: string;
  text: string | null;
  html: string | null;
  /** False when a part was too large to read whole: it has no link then, since what was
   * left unread could refuse one. */
  complete: boolean;
}

/** Each part is read when it is first asked for, and once. */
export interface SignInReading {
  /** The text a reader sees: the text part, or for mail with only HTML, its HTML as text. */
  readonly text: string;
  readonly code: VerificationCode | null;
  /** The subject of a mail with a body names a one-time code, which may be a picture that
   * fumi cannot read (ADR 0014, amendment of 2026-12-30). */
  readonly namesCode: boolean;
  readonly links: SignInLinkReading;
  /** As in the message it was read from. */
  readonly complete: boolean;
}

const NO_LINKS: SignInLinkReading = { links: [], candidates: [], crossDevice: null };

function once<T>(read: () => T): () => T {
  let value: { read: T } | undefined;
  return () => (value ??= { read: read() }).read;
}

export function readSignIn(message: SignInMessage): SignInReading {
  const { channel, subject, text: plain, html } = message;
  const text = once(() => plain ?? (html === null ? "" : htmlToText(html)));
  const code = once(() => extractVerificationCode(subject, text(), channel));
  const links = once(() =>
    channel === "mail" && message.complete
      ? readSignInLinks(subject, { text: plain, html })
      : NO_LINKS,
  );
  return {
    get text() {
      return text();
    },
    get code() {
      return code();
    },
    namesCode: channel === "mail" && (plain !== null || html !== null) && subjectNamesCode(subject),
    get links() {
      return links();
    },
    complete: message.complete,
  };
}

/** What rules, manifests and the classifier may know of a reading: never the code or a
 * link's address. */
export interface SignInFacts {
  /** The message holds a verification code, expired by now or not. */
  hasCode: boolean;
  /** A mail holds a sign-in link that an owner could be offered: its From domain is
   * authenticated, and the signatures sign what a link reader relies on. */
  hasSignInLink: boolean;
  /** The host of its sign-in links; empty when there is none, or they name several. */
  signInLinkHost: string;
}

export function signInFacts(
  reading: SignInReading | null,
  sender: { domain: string | null; signed: boolean } | null,
): SignInFacts {
  const links = sender?.domain && sender.signed ? (reading?.links.links ?? []) : [];
  const hosts = new Set(links.map(({ host }) => host));
  return {
    hasCode: !!reading?.code,
    hasSignInLink: links.length > 0,
    signInLinkHost: hosts.size === 1 ? [...hosts][0]! : "",
  };
}
