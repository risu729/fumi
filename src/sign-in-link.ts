/**
 * The sign-in links of a mail, such as a magic link that "Sign in" points at, for an
 * owner granted `signIn` (ADR 0014, [sign-in links](../docs/sign-in-links.md)).
 *
 * Fixed rules only, no model, and nothing is fetched: a GET can consume a one-time
 * token. The danger is offering the wrong link, such as a "This wasn't me" reset link, an
 * account-freeze link or an "approve this sign-in" link that sits beside a sign-in code,
 * so a link needs a sign-in subject, a token, a sign-in label or path segment, and no
 * exclusion word anywhere in its label, path or query. Mail only: an SMS sender is
 * unauthenticated, so there is no domain to check a link against.
 */
import { htmlAnchors, normalizeLinkUrl, textLinks } from "./link-extraction.ts";
import { ACTION_STEMS, isBlockedHostname, percentDecodeRepeatedly } from "./link-policy.ts";

export interface SignInLink {
  /** Absolute https URL without userinfo or fragment. */
  url: string;
  /** Its hostname, for an owner that opens only links of the sender's site. */
  host: string;
}

export const SIGN_IN_LINK_LIMITS = {
  /** Links kept per mail, in document order. */
  links: 3,
  /** Longest URL, in UTF-16 code units, after normalization. */
  urlLength: 2048,
  /** Shortest path segment or query value that counts as a token. */
  tokenLength: 16,
} as const;

/** The subject must have sign-in or code wording. */
const SUBJECT =
  /sign ?-?in|log ?-?in|ログイン|サインイン|magic link|verification|認証|code|コード/iu;
/** The whole label, after `labelForm`, is a sign-in phrase. */
const SIGN_IN_LABEL =
  /^(?:sign ?-?in|log ?-?in|sign in now|log in now|sign in to \S.{0,40}|log ?in to \S.{0,40}|use this link|ログイン|サインイン|ログインする|サインインする|ログインはこちら|こちらからログイン)$/u;
/** A whole path segment that names a sign-in endpoint. */
const SIGN_IN_SEGMENT =
  /^(?:login|log-in|signin|sign-in|sign_in|magic|magic_links?|magic-links?|magiclink|callback|otp|passwordless)$/iu;
/**
 * Exclusion stems, matched against the compacted label and the compacted path and query
 * without token values: every stem of the link policy's action list, and words of
 * resetting, freezing, reporting, cancelling, approving, signing out, inviting,
 * settings and help, in English and Japanese.
 */
export const SIGN_IN_EXCLUSION_STEMS = [
  ...ACTION_STEMS,
  "password",
  "frozen",
  "freeze",
  "lock",
  "notme",
  "notyou",
  "wasnt",
  "report",
  "cancel",
  "delete",
  "deny",
  "reject",
  "revoke",
  "disable",
  "remove",
  "logout",
  "signout",
  "approv",
  "allow",
  "authoriz",
  "consent",
  "invite",
  "join",
  "setting",
  "preference",
  "privacy",
  "help",
  "faq",
  "terms",
  "legal",
  "support",
  "secure",
  "キャンセル",
  "解約",
  "退会",
  "削除",
  "凍結",
  "ロック",
  "リセット",
  "パスワード",
  "配信停止",
  "承認",
  "許可",
  "拒否",
  "停止",
  "無効",
  "ログアウト",
  "身に覚え",
  "心当たり",
] as const;

/** NFKC, lowercase, and only `a-z`, `0-9`, kana and CJK ideographs kept, so separators
 * cannot split a word: "This wasn't me" becomes `thiswasntme`. */
function compact(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9぀-ヿ一-鿿]+/gu, "");
}

function excluded(value: string): boolean {
  const compacted = compact(value);
  return SIGN_IN_EXCLUSION_STEMS.some((stem) => compacted.includes(stem));
}

/** NFKC, lowercase, whitespace collapsed, and arrows, dashes, colons and closing
 * punctuation trimmed from both ends: "Sign in →" becomes `sign in`. */
function labelForm(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s​-‏]+/gu, " ")
    .replace(/^[\s>»→▶►\-–—:：]+|[\s>»→▶►\-–—:：!.。]+$/gu, "")
    .trim();
}

function isToken(value: string): boolean {
  return (
    value.length >= SIGN_IN_LINK_LIMITS.tokenLength && /[0-9]/u.test(value) && /[a-z]/iu.test(value)
  );
}

/** The sign-in link a candidate is, or null. `labels` are the texts a reader sees for
 * it: an anchor's text, or a text URL's line and the line before. */
function signInLink(href: string, labels: string[]): SignInLink | null {
  if (href.length > SIGN_IN_LINK_LIMITS.urlLength * 4) return null;
  const url = normalizeLinkUrl(href.trim());
  if (
    !url ||
    url.protocol !== "https:" ||
    url.port !== "" ||
    url.href.length > SIGN_IN_LINK_LIMITS.urlLength ||
    isBlockedHostname(url.hostname)
  )
    return null;
  const segments = url.pathname.split("/").filter(Boolean);
  const query = [...url.searchParams.entries()];
  if (!segments.some(isToken) && !query.some(([, value]) => isToken(value))) return null;
  // The path and query with token values removed: a long random token can spell any
  // stem by chance, and a stem in it says nothing about the link.
  const plain = [
    ...segments.filter((segment) => !isToken(segment)),
    ...query.map(([key, value]) => (isToken(value) ? key : `${key}=${value}`)),
  ].join("/");
  if (excluded(percentDecodeRepeatedly(plain.replaceAll("+", " ")))) return null;
  const forms = labels.map(labelForm);
  if (forms.some(excluded)) return null;
  if (
    !forms.some((form) => SIGN_IN_LABEL.test(form)) &&
    !segments.some((segment) => SIGN_IN_SEGMENT.test(segment))
  )
    return null;
  return { url: url.href, host: url.hostname };
}

/**
 * The sign-in links of a mail, at most three distinct ones: HTML hyperlinks first, then
 * URLs written in the text part, each in document order. None unless the subject has
 * sign-in or code wording. The caller bounds `html` and `text`.
 */
export function extractSignInLinks(
  subject: string,
  body: { text: string | null; html: string | null },
): SignInLink[] {
  if (!SUBJECT.test(subject.normalize("NFKC"))) return [];
  const links: SignInLink[] = [];
  const seen = new Set<string>();
  const add = (href: string, labels: string[]) => {
    if (links.length >= SIGN_IN_LINK_LIMITS.links) return;
    const link = signInLink(href, labels);
    if (!link || seen.has(link.url)) return;
    seen.add(link.url);
    links.push(link);
  };
  if (body.html) for (const anchor of htmlAnchors(body.html)) add(anchor.href, [anchor.label]);
  if (body.text)
    for (const link of textLinks(body.text)) add(link.href, [link.line, link.previous]);
  return links;
}
