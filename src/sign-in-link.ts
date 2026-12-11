/**
 * The sign-in links of a mail, such as a magic link that "Sign in" points at, for an
 * owner granted `signIn` (ADR 0014, [sign-in links](../docs/sign-in-links.md)).
 *
 * Fixed rules only, no model, and nothing is fetched: a GET can consume a one-time
 * token. The danger is offering the wrong link, such as a "This wasn't me" reset link, an
 * account-freeze link or an "approve this sign-in" link that sits beside a sign-in code.
 * So a link is offered only when its label is a sign-in phrase ("Sign in", "ログイン"),
 * any other label of it is one too or neutral ("Click here", the URL itself), and no
 * exclusion word appears in its labels, its path and query, or the text around it: a
 * link that says only "Click here" is never offered, whatever its path. A mail that
 * mentions a device, another browser or approving a sign-in offers no link at all: a
 * link that approves another device's sign-in looks exactly like a magic link. Mail
 * only: an SMS sender is unauthenticated, so there is no domain to check a link against.
 */
import { htmlAnchors, htmlText, normalizeLinkUrl, textLinks } from "./link-extraction.ts";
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
  /** Longest subject, in characters. A mail with a longer one offers no link. */
  subjectCharacters: 1024,
  /** Longest HTML part and text part, in characters. A mail with a longer one offers no
   * link. */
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
/** A label that only points at the link, allowed beside a sign-in phrase (an anchor's
 * `title` of "Continue", or the URL itself). */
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
 * of the link policy's action list, and protecting an account from fraud. Matched with
 * the identity stems against compacted labels, the compacted path and query, and the
 * text around a link.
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
  "protect",
  "suspicious",
  "fraud",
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
  "不正",
  "保護",
  "解除",
  "取り消",
  "取消",
  "連携",
] as const;
/**
 * Identity stems: "this (was / wasn't / isn't) me", "not you", "was this you", "didn't",
 * "not my account", "recognize" and their Japanese equivalents. Text around a link with
 * "If you didn't request this, ignore this mail." refuses it too: a false refusal is the
 * safe side.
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
  "wasthisyou",
  "isthisyou",
  "thiswasyou",
  "wasityou",
  "isityou",
  "身に覚え",
  "心当たり",
  "覚えのない",
  "本人",
  "確認",
  "私では",
  "私です",
  "ご自身",
  "あなたですか",
  "あなたでしょうか",
  "thisisyou",
  "itwasyou",
  "wasthatyou",
  "isthatyou",
  "areyoutrying",
  "あなたによる",
  "お客様による",
] as const;
/**
 * Cross-device stems: a link that approves a sign-in started on another device or
 * browser can look exactly like a magic link, so these words anywhere in the subject or
 * the mail's text refuse every link of the mail.
 */
export const SIGN_IN_CROSS_DEVICE_STEMS = [
  "device",
  "browser",
  "computer",
  "newphone",
  "anotherphone",
  "otherphone",
  "newlocation",
  "approv",
  "wasthisyou",
  "isthisyou",
  "thisisyou",
  "thiswasyou",
  "itwasyou",
  "wasityou",
  "isityou",
  "wasthatyou",
  "isthatyou",
  "areyoutrying",
  "someoneistrying",
  "デバイス",
  "端末",
  "ブラウザ",
  "スマートフォン",
  "パソコン",
  "承認",
  "あなたによる",
  "お客様による",
] as const;
const ALL_STEMS = [...SIGN_IN_ACTION_STEMS, ...SIGN_IN_IDENTITY_STEMS];

/** Cyrillic, Greek and Armenian letters that look like Latin ones, read as those. */
const HOMOGLYPHS = new Map(
  [..."авеёкмнорстухѕіїјԁԛԝьαβεηικνορτυχωӏһօ"].map((letter, index) => [
    letter,
    "abeekmhopctyxsiijdqwbabenikvoptuxwlho"[index]!,
  ]),
);
/** Any Greek, Cyrillic or Armenian letter. */
const NON_LATIN = /[\u0370-\u058f]/u;

/** `value` lowercased with look-alike letters read as Latin ones. */
function readLatinLetters(value: string): string {
  if (!NON_LATIN.test(value)) return value;
  let read = "";
  for (const character of value.toLowerCase()) read += HOMOGLYPHS.get(character) ?? character;
  return read;
}

/** NFKD without Latin diacritics, then NFKC, lowercase, and only `a-z`, `0-9`, kana and
 * CJK ideographs kept, so separators and accents cannot split a word: "This wasn't me"
 * becomes `thiswasntme`. */
function compact(value: string): string {
  return readLatinLetters(value)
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
/** A named reference read as its first letter, as most letter references are named
 * (`&eacute;`, `&fopf;`, `&Rscr;`). */
const NAMED_LETTER = /&([A-Za-z])[A-Za-z0-9]{0,31};/gu;
/** The HTML legacy references, which text decodes without a semicolon even before a
 * letter: a browser shows `Fr&shyeeze` as "Freeze". Longest first, as HTML reads the
 * longest name that fits. */
const LEGACY_REFERENCE = new RegExp(
  `&(?:${LEGACY_NAMES.toSorted((a, b) => b.length - a.length).join("|")})`,
  "gu",
);

function excluded(value: string, stems: readonly string[] = ALL_STEMS): boolean {
  if (BIDI_CONTROL.test(value)) return true;
  const forms = value.includes("&")
    ? [
        value,
        value.replace(LITERAL_REFERENCE, ""),
        value.replace(LEGACY_REFERENCE, ""),
        value.replace(NAMED_LETTER, "$1"),
      ]
    : [value];
  for (const form of forms) {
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
  /** Image file names inside an anchor. */
  images: string[];
  /** Text around the link: for a hyperlink up to 200 characters before it and after it
   * (to the next block element), for a text URL the two non-empty lines above and the
   * one below. */
  context: string[];
}

/** How one occurrence of a URL reads: offered, not a sign-in link, or excluded (an
 * exclusion word or unreadable labels), which refuses the URL wherever it appears. */
type Verdict = SignInLink | "no" | "excluded";

/** Words that make "Sign in to <word>" an action rather than a service name. */
const NAME_VERBS = new Set(
  (
    "pay link connect transfer switch continue view approve confirm add accept manage " +
    "change update verify finish complete authorize allow join send buy withdraw " +
    "purchase grant pair share sign upgrade enable subscribe redeem"
  ).split(" "),
);

/** A label form of `pattern` whose `<name>` the subject names right after "to " or
 * "for " ("Sign in to Acme requested", "Your sign-in link for Acme"), ending at a word
 * boundary. A name with a verb, "to" or "and" in it is not a service name ("Log in to
 * pay", "Log in to Acme to pay"). */
function named(form: string, pattern: RegExp, subject: string): boolean {
  const name = pattern.exec(form)?.[1];
  if (name === undefined || name.length > NAME_LENGTH) return false;
  if (name.split(" ").some((word) => NAME_VERBS.has(word) || word === "to" || word === "and"))
    return false;
  const edge = /[\p{L}\p{N}]/u;
  for (const lead of ["to ", "for "]) {
    const needle = `${lead}${name}`;
    for (let at = subject.indexOf(needle); at !== -1; at = subject.indexOf(needle, at + 1))
      if (!edge.test(subject[at - 1] ?? "") && !edge.test(subject[at + needle.length] ?? ""))
        return true;
  }
  return false;
}

function judge(url: URL, subject: string, labels: () => Labels | null): Verdict {
  // The whole path and query, tokens included: a word glued to a token
  // (`deny-<token>`) or written beside one must not hide. A random token spells a stem
  // only rarely, and then the link is not offered, which is the safe side.
  if (excluded(percentDecodeRepeatedly(`${url.pathname}${url.search}`.replaceAll("+", " "))))
    return "excluded";
  // Without a token the URL cannot be offered, nor share its key with one that can.
  const segments = url.pathname.split("/").map((segment) => percentDecodeRepeatedly(segment));
  if (!segments.some(hasToken) && ![...url.searchParams.values()].some(hasToken)) return "no";
  // Labels and context are read for every spelling with a token, offerable or not, so
  // that an http or percent-encoded spelling labelled "This wasn't me" refuses the URL.
  const read = labels();
  if (read === null) return "excluded";
  const images = read.images.map((name) => percentDecodeRepeatedly(name));
  if ([...read.own, ...images, ...read.context].some((value) => excluded(value))) return "excluded";
  if (
    url.protocol !== "https:" ||
    url.port !== "" ||
    url.href.length > SIGN_IN_LINK_LIMITS.urlLength ||
    isBlockedHostname(url.hostname)
  )
    return "no";
  // A label is a sign-in phrase, and every other label is one too or neutral: "View
  // details" beside "Sign in" is not offered.
  const own = read.own.map(labelForm);
  const isSignIn = (form: string) => SIGN_IN_LABEL.test(form) || named(form, SIGN_IN_TO, subject);
  const isNeutral = (form: string) => NEUTRAL_LABEL.test(form) || named(form, CONTINUE_TO, subject);
  if (!own.some(isSignIn) || !own.every((form) => isSignIn(form) || isNeutral(form))) return "no";
  let host = url.hostname;
  while (host.endsWith(".")) host = host.slice(0, -1);
  return { url: url.href, host };
}

/** One key for the spellings of a URL, so that an excluded occurrence refuses all of
 * them: the hostname without a trailing dot, and the path (without trailing slashes)
 * and query percent-decoded and lowercased, whatever the scheme and port. */
function urlKey(url: URL): string {
  let host = url.hostname;
  while (host.endsWith(".")) host = host.slice(0, -1);
  let path = url.pathname;
  while (path.endsWith("/")) path = path.slice(0, -1);
  return `${host}${percentDecodeRepeatedly(`${path}${url.search}`).toLowerCase()}`;
}

/**
 * The sign-in links of a mail, at most three distinct ones, in the order they first
 * appear: HTML hyperlinks first, then URLs written in the text part. A URL is offered
 * when one occurrence qualifies and none is excluded. A URL that appears as an HTML
 * hyperlink qualifies by its hyperlinks only; its text occurrences can still exclude it.
 * None unless the subject has sign-in or code wording, and none when a part is over
 * 512 KiB or the mail has more than 128 URL occurrences: what is left unread could
 * refuse a URL.
 */
export function extractSignInLinks(
  subject: string,
  body: { text: string | null; html: string | null },
): SignInLink[] {
  if (subject.length > SIGN_IN_LINK_LIMITS.subjectCharacters) return [];
  const subjectForm = subject.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ");
  if (!SUBJECT.test(subjectForm)) return [];
  if (
    (body.html?.length ?? 0) > SIGN_IN_LINK_LIMITS.bodyCharacters ||
    (body.text?.length ?? 0) > SIGN_IN_LINK_LIMITS.bodyCharacters
  )
    return [];
  const verdicts = new Map<string, { link: SignInLink | null; excluded: boolean }>();
  let examined = 0;
  let hyperlinks: Set<string> | null = null;
  /** False once the mail has too many URL occurrences. */
  const consider = (href: string, labels: () => Labels | null): boolean => {
    const url = normalizeLinkUrl(href.trim());
    if (!url) return true;
    // An overlong spelling could be another spelling of an offerable URL, and reading it
    // costs time: the mail offers nothing.
    if (url.href.length > SIGN_IN_LINK_LIMITS.urlLength * 4) return false;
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
    for (const anchor of htmlAnchors(body.html)) {
      const kept = consider(anchor.href, () => {
        const read = anchor.labels();
        return read && { own: read.own, images: read.images, context: [read.before, read.after] };
      });
      if (!kept) return [];
    }
  hyperlinks = new Set(verdicts.keys());
  if (body.text)
    for (const link of textLinks(body.text)) {
      const kept = consider(link.href, () => {
        const read = link.labels();
        return read && { own: [read.own], images: [], context: [...read.before, ...read.after] };
      });
      if (!kept) return [];
    }
  const links: SignInLink[] = [];
  for (const entry of verdicts.values())
    if (entry.link && !entry.excluded && links.length < SIGN_IN_LINK_LIMITS.links)
      links.push(entry.link);
  // A mail about another device's sign-in offers no link. Read last, and only when a link
  // would be offered: it reads the whole mail.
  if (
    links.length > 0 &&
    [subject, body.html === null ? "" : htmlText(body.html), body.text ?? ""].some((value) =>
      excluded(value, SIGN_IN_CROSS_DEVICE_STEMS),
    )
  )
    return [];
  return links;
}
