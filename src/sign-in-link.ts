/**
 * The sign-in links of a mail, such as a magic link that "Sign in" points at, for an
 * owner granted `signIn` (ADR 0014, [sign-in links](../docs/sign-in-links.md)).
 *
 * Fixed rules only, no model, and nothing is fetched: a GET can consume a one-time
 * token. The danger is offering the wrong link, such as a "This wasn't me" reset link, an
 * account-freeze link or an "approve this sign-in" link that sits beside a sign-in code.
 * So the label a reader sees must be a sign-in phrase, or, for a link whose path names a
 * sign-in endpoint, empty or neutral ("Click here", the URL itself); any other wording
 * refuses the link. Exclusion words in the label, the path, the query or the lines
 * around a text URL refuse it too. Mail only: an SMS sender is unauthenticated, so there
 * is no domain to check a link against.
 */
import { htmlAnchors, normalizeLinkUrl, textLinks } from "./link-extraction.ts";
import { ACTION_STEMS, isBlockedHostname, percentDecodeRepeatedly } from "./link-policy.ts";

export interface SignInLink {
  /** Absolute https URL without userinfo or fragment. */
  url: string;
  /** Its hostname without a trailing dot, for an owner that opens only links of the
   * sender's site. */
  host: string;
}

export const SIGN_IN_LINK_LIMITS = {
  /** Links kept per mail, in document order. */
  links: 3,
  /** URL occurrences examined per mail; later ones are not offered. */
  candidates: 64,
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
/** A label that only points at the link: neither a sign-in phrase nor a warning. */
const NEUTRAL_LABEL =
  /^(?:|click here|click|here|continue|continue to \S.{0,40}|open|open link|link|go|こちら|ここ|こちらをクリック|ここをクリック|https?:\/\/\S+)$/u;
/**
 * Action stems: resetting, freezing, locking, stopping, blocking, reporting, cancelling,
 * deleting, denying, approving, trusting a device, signing out, inviting, settings and
 * help, in English and
 * Japanese, with every stem of the link policy's action list. Matched against compacted
 * labels, the compacted path and query, and the lines around a text URL.
 */
export const SIGN_IN_ACTION_STEMS = [
  ...ACTION_STEMS,
  "password",
  "frozen",
  "freeze",
  "lock",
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
  "trust",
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
  "stop",
  "block",
  "suspend",
  "terminate",
  "termination",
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
/**
 * Identity stems: "this (was / wasn't / isn't) me", "not you", "didn't", "not my
 * account", "recognize" and their Japanese equivalents. Matched against labels and the
 * path and query, not the lines around a text URL, where "If you didn't request this,
 * ignore this mail" is ordinary.
 */
export const SIGN_IN_IDENTITY_STEMS = [
  "notme",
  "notyou",
  "wasnt",
  "isnt",
  "wasme",
  "itsme",
  "didnt",
  "didnot",
  "notmy",
  "recogni",
  "身に覚え",
  "心当たり",
  "覚えのない",
  "本人",
  "確認",
  "私では",
  "私です",
] as const;
const ALL_STEMS = [...SIGN_IN_ACTION_STEMS, ...SIGN_IN_IDENTITY_STEMS];

/** NFKD without Latin diacritics, then NFKC, lowercase, and only `a-z`, `0-9`, kana and
 * CJK ideographs kept, so separators and accents cannot split a word: "This wasn't me"
 * becomes `thiswasntme`. */
function compact(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9fff]+/gu, "");
}

/** Bidirectional controls can show a word reversed; a label with one is refused. */
const BIDI_CONTROL = /[\u202a-\u202e\u2066-\u2069]/u;

function excluded(value: string, stems: readonly string[] = ALL_STEMS): boolean {
  if (BIDI_CONTROL.test(value)) return true;
  const compacted = compact(value);
  return stems.some((stem) => compacted.includes(stem));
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

/** What a reader sees for a link: `own` labels (an anchor's text and attributes, or the
 * rest of a text URL's line), and for a text URL the two non-empty lines `before` it
 * (nearest first) and the one `after` it. */
interface Labels {
  own: string[];
  before: string[];
  after: string[];
}

/** How one occurrence of a URL reads: offered, not a sign-in link, or excluded (an
 * exclusion word or unreadable labels), which refuses the URL wherever it appears. */
type Verdict = SignInLink | "no" | "excluded";

function judge(url: URL, labels: () => Labels | null): Verdict {
  if (
    url.protocol !== "https:" ||
    url.port !== "" ||
    url.href.length > SIGN_IN_LINK_LIMITS.urlLength ||
    isBlockedHostname(url.hostname)
  )
    return "no";
  const segments = url.pathname
    .split("/")
    .filter(Boolean)
    .map((segment) => percentDecodeRepeatedly(segment));
  const query = [...url.searchParams.entries()];
  if (!segments.some(hasToken) && !query.some(([, value]) => hasToken(value))) return "no";
  // The whole path and query, tokens included: a word glued to a token
  // (`deny-<token>`) or written beside one must not hide. A random token spells a stem
  // only rarely, and then the link is not offered, which is the safe side.
  if (excluded(percentDecodeRepeatedly(`${url.pathname}${url.search}`.replaceAll("+", " "))))
    return "excluded";
  const read = labels();
  if (read === null) return "excluded";
  if (read.own.some((label) => excluded(label))) return "excluded";
  if ([...read.before, ...read.after].some((line) => excluded(line, SIGN_IN_ACTION_STEMS)))
    return "excluded";
  const own = read.own.map(labelForm);
  const neutral = own.every((form) => NEUTRAL_LABEL.test(form));
  const signIn =
    own.some((form) => SIGN_IN_LABEL.test(form)) ||
    // "Log in:" on the line above the URL.
    (neutral && read.before.length > 0 && SIGN_IN_LABEL.test(labelForm(read.before[0]!))) ||
    (neutral && segments.some((segment) => SIGN_IN_SEGMENT.test(segment)));
  if (!signIn) return "no";
  let host = url.hostname;
  while (host.endsWith(".")) host = host.slice(0, -1);
  return { url: url.href, host };
}

/**
 * The sign-in links of a mail, at most three distinct ones, in the order they first
 * appear: HTML hyperlinks first, then URLs written in the text part. A URL is offered
 * when one occurrence qualifies and none is excluded; a URL that appears as an HTML
 * hyperlink is judged by its hyperlinks only. None unless the subject has sign-in or
 * code wording. Only the first 512 KiB of each part and the first 64 URL occurrences are
 * examined.
 */
export function extractSignInLinks(
  subject: string,
  body: { text: string | null; html: string | null },
): SignInLink[] {
  if (!SUBJECT.test(subject.normalize("NFKC"))) return [];
  const verdicts = new Map<string, { link: SignInLink | null; excluded: boolean }>();
  let examined = 0;
  const consider = (href: string, labels: () => Labels | null, skip?: Set<string>) => {
    if (href.length > SIGN_IN_LINK_LIMITS.urlLength * 4) return;
    const url = normalizeLinkUrl(href.trim());
    if (!url || skip?.has(url.href)) return;
    examined++;
    const verdict = judge(url, labels);
    let entry = verdicts.get(url.href);
    if (!entry) verdicts.set(url.href, (entry = { link: null, excluded: false }));
    if (verdict === "excluded") entry.excluded = true;
    else if (verdict !== "no") entry.link ??= verdict;
  };
  if (body.html)
    for (const anchor of htmlAnchors(body.html.slice(0, SIGN_IN_LINK_LIMITS.bodyCharacters))) {
      if (examined >= SIGN_IN_LINK_LIMITS.candidates) break;
      consider(anchor.href, () => {
        const own = anchor.labels();
        return own && { own, before: [], after: [] };
      });
    }
  const hyperlinks = new Set(verdicts.keys());
  if (body.text)
    for (const link of textLinks(body.text.slice(0, SIGN_IN_LINK_LIMITS.bodyCharacters))) {
      if (examined >= SIGN_IN_LINK_LIMITS.candidates) break;
      consider(
        link.href,
        () => {
          const read = link.labels();
          return read && { own: [read.own], before: read.before, after: read.after };
        },
        hyperlinks,
      );
    }
  const links: SignInLink[] = [];
  for (const entry of verdicts.values())
    if (entry.link && !entry.excluded && links.length < SIGN_IN_LINK_LIMITS.links)
      links.push(entry.link);
  return links;
}
