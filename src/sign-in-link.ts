/**
 * The sign-in links of a mail, such as a magic link that "Sign in" points at, for an
 * owner granted `signIn` (ADR 0014, [sign-in links](../docs/sign-in-links.md)).
 *
 * Fixed rules only, no model, and nothing is fetched: a GET can consume a one-time
 * token. The danger is offering the wrong link, such as a "This wasn't me" reset link, an
 * account-freeze link or an "approve this sign-in" link that sits beside a sign-in code.
 * So every label a reader sees must be a sign-in phrase or neutral ("Click here", the URL
 * itself), and a neutral link needs a sign-in phrase on the line above it (text) or a
 * path segment that names a sign-in endpoint. Any other wording refuses the link, and so
 * do exclusion words in the label, the path, the query or the text around the link.
 * Mail only: an SMS sender is unauthenticated, so there is no domain to check a link
 * against.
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
  /** URL occurrences examined per mail. A mail with more offers no link: an occurrence
   * left unread could be one that refuses a URL. */
  candidates: 128,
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
  /^(?:sign ?-?in|log ?-?in|sign in now|log in now|use this link|ログイン|サインイン|ログインする|サインインする|ログインはこちら|こちらからログイン)$/u;
/** "Sign in to <name>", where the name must appear in the subject. */
const SIGN_IN_TO = /^(?:sign ?-?in|log ?-?in) to (\S+(?: \S+){0,3})$/u;
/** A whole path segment that names a sign-in endpoint. */
const SIGN_IN_SEGMENT =
  /^(?:login|log-in|signin|sign-in|sign_in|magic|magic_links?|magic-links?|magiclink|callback|otp|passwordless)$/iu;
/** A label that only points at the link: neither a sign-in phrase nor a warning. */
const NEUTRAL_LABEL =
  /^(?:|click here|click|here|continue|open|open link|link|go|こちら|ここ|こちらをクリック|ここをクリック|https?:\/\/\S+)$/u;
/** "Continue to <name>", neutral when the name appears in the subject. */
const CONTINUE_TO = /^continue to (\S+(?: \S+){0,3})$/u;
/** Longest `<name>` in "Sign in to <name>" and "Continue to <name>". */
const NAME_LENGTH = 41;
/**
 * Action stems: resetting, recovering, freezing, locking, stopping, blocking, reporting,
 * cancelling, deleting, denying, approving, trusting or remembering a device, signing
 * out, unlinking, inviting, settings and help, in English and Japanese, with every stem
 * of the link policy's action list. Matched against compacted labels, the compacted path
 * and query, and the text around a link.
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
  "logoff",
  "signoff",
  "recover",
  "restore",
  "unlink",
  "destroy",
  "remember",
  "approv",
  "allow",
  "authoriz",
  "consent",
  "trust",
  "invit",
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
 * account", "recognize" and their Japanese equivalents. Matched against labels, the path
 * and query, and only the sentence a link sits in, not the text around it, where "If you
 * didn't request this, ignore this mail." is ordinary.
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

/** The 106 named references HTML decodes without a semicolon. */
const LEGACY_NAMES = (
  "AElig AMP Aacute Acirc Agrave Aring Atilde Auml COPY Ccedil ETH Eacute Ecirc " +
  "Egrave Euml GT Iacute Icirc Igrave Iuml LT Ntilde Oacute Ocirc Ograve Oslash " +
  "Otilde Ouml QUOT REG THORN Uacute Ucirc Ugrave Uuml Yacute aacute acirc acute " +
  "aelig agrave amp aring atilde auml brvbar ccedil cedil cent copy curren deg " +
  "divide eacute ecirc egrave eth euml frac12 frac14 frac34 gt iacute icirc iexcl " +
  "igrave iquest iuml laquo lt macr micro middot nbsp not ntilde oacute ocirc " +
  "ograve ordf ordm oslash otilde ouml para plusmn pound quot raquo reg sect shy " +
  "sup1 sup2 sup3 szlig thorn times uacute ucirc ugrave uml uuml yacute yen yuml"
).split(" ");
/** Bidirectional controls can show a word reversed; a value with one is refused. */
const BIDI_CONTROL = /[\u202a-\u202e\u2066-\u2069]/u;
/** A named character reference left literal. */
const LITERAL_REFERENCE = /&[A-Za-z][A-Za-z0-9]{0,31};?/gu;
/** The HTML legacy references, which text decodes without a semicolon even before a
 * letter: a browser shows `Fr&shyeeze` as "Freeze". Longest first, as HTML reads the
 * longest name that fits. */
const LEGACY_REFERENCE = new RegExp(
  `&(?:${LEGACY_NAMES.toSorted((a, b) => b.length - a.length).join("|")})`,
  "gu",
);

function excluded(value: string, stems: readonly string[] = ALL_STEMS): boolean {
  if (BIDI_CONTROL.test(value)) return true;
  for (const form of [
    value,
    value.replace(LITERAL_REFERENCE, ""),
    value.replace(LEGACY_REFERENCE, ""),
  ]) {
    const compacted = compact(form);
    if (stems.some((stem) => compacted.includes(stem))) return true;
  }
  return false;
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

/** What a reader sees for one occurrence of a link. */
interface Labels {
  /** An anchor's text and attributes, or the rest of a text URL's line. */
  own: string[];
  /** For a text URL, the nearest non-empty line above it, read as a heading ("Log in:"). */
  heading: string | null;
  /** Text around the link, refused on an action stem: for a hyperlink up to 200
   * characters before it and the rest of its sentence after it, for a text URL the two
   * non-empty lines above and the one below. */
  around: string[];
  /** The sentence the link sits in, refused on any stem: for a hyperlink the clause in
   * front of it and the rest of its sentence after it, for a text URL the clause at the
   * end of the line above. */
  sentence: string[];
}

/** How one occurrence of a URL reads: offered, not a sign-in link, or excluded (an
 * exclusion word or unreadable labels), which refuses the URL wherever it appears. */
type Verdict = SignInLink | "no" | "excluded";

/** The clause after the last sentence end in `value`. */
function lastClause(value: string): string {
  const parts = value.split(/[.!?。！？]/u);
  return parts[parts.length - 1] ?? "";
}

/** A label form of `pattern` whose `<name>` appears in the subject. */
function named(form: string, pattern: RegExp, subject: string): boolean {
  const name = pattern.exec(form)?.[1];
  return name !== undefined && name.length <= NAME_LENGTH && subject.includes(name);
}

function judge(url: URL, subject: string, labels: () => Labels | null): Verdict {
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
  if (read.sentence.some((value) => excluded(value))) return "excluded";
  if (read.around.some((value) => excluded(value, SIGN_IN_ACTION_STEMS))) return "excluded";
  const own = read.own.map(labelForm);
  const isSignIn = (form: string) => SIGN_IN_LABEL.test(form) || named(form, SIGN_IN_TO, subject);
  const isNeutral = (form: string) => NEUTRAL_LABEL.test(form) || named(form, CONTINUE_TO, subject);
  // Every label is a sign-in phrase or neutral: "View details" beside "Sign in" is not.
  if (!own.every((form) => isSignIn(form) || isNeutral(form))) return "no";
  const neutral = own.every(isNeutral);
  const signIn =
    own.some(isSignIn) ||
    // "Log in:" on the line above the URL.
    (neutral && read.heading !== null && isSignIn(labelForm(read.heading))) ||
    (neutral && segments.some((segment) => SIGN_IN_SEGMENT.test(segment)));
  if (!signIn) return "no";
  let host = url.hostname;
  while (host.endsWith(".")) host = host.slice(0, -1);
  return { url: url.href, host };
}

/** One key for the spellings of a URL, so that an excluded occurrence refuses all of
 * them: the hostname without a trailing dot, and the path and query percent-decoded and
 * lowercased. */
function urlKey(url: URL): string {
  let host = url.hostname;
  while (host.endsWith(".")) host = host.slice(0, -1);
  return `${host}${percentDecodeRepeatedly(`${url.pathname}${url.search}`).toLowerCase()}`;
}

/**
 * The sign-in links of a mail, at most three distinct ones, in the order they first
 * appear: HTML hyperlinks first, then URLs written in the text part. A URL is offered
 * when one occurrence qualifies and none is excluded. A URL that appears as an HTML
 * hyperlink qualifies by its hyperlinks only; its text occurrences can still exclude it.
 * None unless the subject has sign-in or code wording, and none when the mail has more
 * than 128 URL occurrences. Only the first 512 KiB of each part is examined.
 */
export function extractSignInLinks(
  subject: string,
  body: { text: string | null; html: string | null },
): SignInLink[] {
  const subjectForm = subject.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ");
  if (!SUBJECT.test(subjectForm)) return [];
  const verdicts = new Map<string, { link: SignInLink | null; excluded: boolean }>();
  let examined = 0;
  let hyperlinks: Set<string> | null = null;
  /** False once the mail has too many URL occurrences. */
  const consider = (href: string, labels: () => Labels | null): boolean => {
    if (href.length > SIGN_IN_LINK_LIMITS.urlLength * 4) return true;
    const url = normalizeLinkUrl(href.trim());
    if (!url) return true;
    if (++examined > SIGN_IN_LINK_LIMITS.candidates) return false;
    const key = urlKey(url);
    const verdict = judge(url, subjectForm, labels);
    let entry = verdicts.get(key);
    if (!entry) verdicts.set(key, (entry = { link: null, excluded: false }));
    if (verdict === "excluded") entry.excluded = true;
    else if (verdict !== "no" && !hyperlinks?.has(key)) entry.link ??= verdict;
    return true;
  };
  if (body.html)
    for (const anchor of htmlAnchors(body.html.slice(0, SIGN_IN_LINK_LIMITS.bodyCharacters))) {
      const kept = consider(anchor.href, () => {
        const read = anchor.labels();
        return (
          read && {
            own: read.own,
            heading: null,
            around: [read.before, read.after],
            sentence: [lastClause(read.before), read.after],
          }
        );
      });
      if (!kept) return [];
    }
  hyperlinks = new Set(verdicts.keys());
  if (body.text)
    for (const link of textLinks(body.text.slice(0, SIGN_IN_LINK_LIMITS.bodyCharacters))) {
      const kept = consider(link.href, () => {
        const read = link.labels();
        return (
          read && {
            own: [read.own],
            heading: read.before[0] ?? null,
            around: [...read.before, ...read.after],
            sentence: read.before[0] === undefined ? [] : [lastClause(read.before[0])],
          }
        );
      });
      if (!kept) return [];
    }
  const links: SignInLink[] = [];
  for (const entry of verdicts.values())
    if (entry.link && !entry.excluded && links.length < SIGN_IN_LINK_LIMITS.links)
      links.push(entry.link);
  return links;
}
