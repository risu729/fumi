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
  /** Shortest run of letters, digits, `-` and `_` that counts as a token. */
  tokenLength: 16,
  /** Characters of the HTML part and of the text part examined. */
  bodyCharacters: 512 * 1024,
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
 * Exclusion stems, matched against the compacted labels and the compacted path and
 * query: every stem of the link policy's action list, and words of
 * resetting, freezing, reporting, cancelling, approving, signing out, inviting,
 * settings, help, trusting a device and "it was (not) me", in English and Japanese.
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
  "trust",
  "itwasme",
  "itsme",
  "didnt",
  "didnot",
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
  "本人",
  "確認",
  "承諾",
  "招待",
  "参加",
  "設定",
  "ヘルプ",
  "通報",
  "報告",
  "サポート",
  "規約",
  "プライバシー",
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

const TRIMMED = new Set([..." >»→▶►-–—:：!.。"]);

/** NFKC, lowercase, whitespace collapsed, and spaces, arrows, dashes, colons, `!`, `.`
 * and `。` trimmed from both ends: "Sign in →" becomes `sign in`. */
function labelForm(value: string): string {
  const form = value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\u200b-\u200f]+/gu, " ");
  // Loops, not `[...]+$`, which backtracks quadratically on a long run inside the text.
  let start = 0;
  let end = form.length;
  while (start < end && TRIMMED.has(form[start]!)) start++;
  while (end > start && TRIMMED.has(form[end - 1]!)) end--;
  return form.slice(start, end);
}

/** A run of 16 or more letters, digits, `-` and `_` with both letters and digits, in a
 * percent-decoded path segment or query value. */
function hasToken(value: string): boolean {
  for (const run of value.matchAll(/[A-Za-z0-9_-]+/gu))
    if (
      run[0].length >= SIGN_IN_LINK_LIMITS.tokenLength &&
      /[0-9]/u.test(run[0]) &&
      /[a-z]/iu.test(run[0])
    )
      return true;
  return false;
}

/** The sign-in link a candidate is, or null. `labels` reads the texts a reader sees for
 * it, only once the URL itself qualifies; `null` labels refuse it. */
function signInLink(href: string, labels: () => string[] | null): SignInLink | null {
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
  const segments = url.pathname
    .split("/")
    .filter(Boolean)
    .map((segment) => percentDecodeRepeatedly(segment));
  const query = [...url.searchParams.entries()];
  if (!segments.some(hasToken) && !query.some(([, value]) => hasToken(value))) return null;
  // The whole path and query, tokens included: a word glued to a token
  // (`deny-<token>`) or written beside one must not hide. A random token spells a stem
  // only rarely, and then the link is not offered, which is the safe side.
  if (excluded(percentDecodeRepeatedly(`${url.pathname}${url.search}`.replaceAll("+", " "))))
    return null;
  const read = labels();
  if (read === null) return null;
  const forms = read.map(labelForm);
  if (forms.some(excluded)) return null;
  if (
    !forms.some((form) => SIGN_IN_LABEL.test(form)) &&
    !segments.some((segment) => SIGN_IN_SEGMENT.test(segment))
  )
    return null;
  // Without the trailing dot, so that a later same-site check compares plain names.
  let host = url.hostname;
  while (host.endsWith(".")) host = host.slice(0, -1);
  return { url: url.href, host };
}

/**
 * The sign-in links of a mail, at most three distinct ones: HTML hyperlinks first, then
 * URLs written in the text part, each in document order. None unless the subject has
 * sign-in or code wording. Only the first 512 KiB of each part is examined.
 */
export function extractSignInLinks(
  subject: string,
  body: { text: string | null; html: string | null },
): SignInLink[] {
  if (!SUBJECT.test(subject.normalize("NFKC"))) return [];
  const links: SignInLink[] = [];
  const seen = new Set<string>();
  const sources = [
    body.html ? htmlAnchors(body.html.slice(0, SIGN_IN_LINK_LIMITS.bodyCharacters)) : [],
    body.text ? textLinks(body.text.slice(0, SIGN_IN_LINK_LIMITS.bodyCharacters)) : [],
  ];
  for (const source of sources)
    for (const candidate of source) {
      if (links.length >= SIGN_IN_LINK_LIMITS.links) return links;
      const link = signInLink(candidate.href, candidate.labels);
      if (!link || seen.has(link.url)) continue;
      seen.add(link.url);
      links.push(link);
    }
  return links;
}
