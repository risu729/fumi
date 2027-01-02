/**
 * The sign-in links of a mail, such as a magic link that "Sign in" points at, for an
 * owner granted `signIn` (ADR 0014, [sign-in links](../../docs/sign-in-links.md)).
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
import {
  htmlAnchors,
  htmlText,
  LINK_EXTRACTION_LIMITS,
  normalizeLinkUrl,
  textLinks,
} from "./link-extraction.ts";
import { ACTION_STEMS, isBlockedHostname, percentDecodeRepeatedly } from "./link-policy.ts";

export interface SignInLink {
  /** Absolute https URL without userinfo, and without its fragment unless the fragment
   * holds the only token (`https://claude.ai/magic-link#<token>`). */
  url: string;
  /** Its hostname without a trailing dot, for an owner that opens only links of the
   * sender's site. */
  host: string;
}

export const SIGN_IN_LINK_LIMITS = {
  /** Links kept per mail, in document order.
   * Choice: a mail has one, or the same for an app and a browser. */
  links: 3,
  /** URL occurrences examined per mail. A mail with more offers no link: an occurrence
   * left unread could be one that refuses a URL.
   * From: twice the distinct links that are read of any mail. */
  candidates: 2 * LINK_EXTRACTION_LIMITS.candidates,
  /** Longest URL, in UTF-16 code units, after normalization.
   * From: the same as for any link. */
  urlLength: LINK_EXTRACTION_LIMITS.urlLength,
  /** Shortest run of letters, digits, `-` and `_` that counts as a token.
   * Choice: 16 hexadecimal digits are 64 bits, the least that a secret link can do with. */
  tokenLength: 16,
  /** Longest subject, in characters. A mail with a longer one offers no link.
   * Measured 2027-01-02: 160 is the longest of a live mail. */
  subjectCharacters: 1024,
  /** Longest HTML part and text part, in characters. A mail with a longer one offers no link.
   * Choice: a mail that signs somebody in is far shorter. */
  bodyCharacters: 512 * 1024,
  /** Longest `<name>` in "Sign in to <name>" and "Continue to <name>".
   * Choice: a product's name; a longer one is a sentence about something else. */
  nameLength: 41,
} as const;

/** The subject must have sign-in, link or code wording ("Your secure link to Claude is
 * here" names neither a sign-in nor a code). The English words count only whole, and
 * 「コード」 not inside another katakana word: "encode", "Codex", "designing", "blog in",
 * 「バーコード」 and 「レコード」 name neither, nor does a discount's or a source code. */
const SUBJECT =
  /(?<!\p{Script=Latin})(?:(?:sign(?:ing)?|log) ?-?in(?:to|s)?|magic links?|secure links?|verification|(?<!\b(?:promo|promotional|promotion|coupon|discount|voucher|gift|referral|source) )(?:pass|auth)?codes?)(?!\p{Script=Latin})|ログイン|サインイン|認証|(?<!レ|エン|デ|バー|クーポン|プロモーション)コード(?!レス|レビュー)/u;
/** The whole label, after `labelForm`, is a sign-in phrase. */
const SIGN_IN_LABEL =
  /^(?:sign ?-?in|log ?-?in|sign in now|log in now|use this link|ログイン|サインイン|ログインする|サインインする|ログインはこちら|こちらからログイン)$/u;
/**
 * "Confirm and sign in", a sign-in phrase only for a link that stands in for typing the
 * mail's code (Slack): the subject is "<name> confirmation code" and the text beside the
 * link offers both ways (`CODE_OR_LINK`). Opening it signs in the browser that opens it.
 * "Confirm login" is never one: it also approves another device's sign-in.
 */
const CONFIRM_AND_SIGN_IN = /^confirm (?:and|&) (?:sign|log) ?-?in$/u;
const CONFIRM_SUBJECT = /^(\S+(?: \S+){0,3}) confirmation code(?:: \S+)?$/u;
/**
 * A subject that reports a sign-in or an attempt at one ("New sign-in to Example",
 * 「ログインのお知らせ」). "Log in to Example" in such a mail opens the site or answers
 * the report; it is not the link of a sign-in the reader started, so the mail has none.
 */
const SIGN_IN_NOTICES = [
  /\bnew (?:sign|log) ?-?in\b(?! request)/u,
  /\b(?:sign|log) ?-?in (?:attempts?|activity|notifications?|alerts?|detected|from (?:an? )?(?:new|different|unknown|unrecogni[sz]ed))\b/u,
  /\b(?:successful|unusual|unrecogni[sz]ed|suspicious|failed) (?:sign|log) ?-?in\b/u,
  /\bwas (?:just )?used to (?:sign|log) ?-?in\b|\bdid you just (?:sign|log) ?-?in\b/u,
  /(?:ログイン|サインイン)(?:の|に関する|完了の)?(?:お知らせ|通知|アラート)/u,
  /(?:ログイン|サインイン)(?:しました|されました|を検知|を検出|が(?:あり|行われ|検出))/u,
  /新しい(?:デバイス|機器|環境|端末)(?:で|から)の.{0,40}(?:ログイン|サインイン)(?!.{0,10}認証)/u,
];
/**
 * A subject that announces or asks for a change to signing in, or reports one
 * (「二要素認証導入のお知らせ」「パスキー（生体認証）登録完了のお知らせ」). Its 「ログイン」
 * link only opens the site. A subject that brings the link or code itself has other words
 * there (「ログインID設定用URLのお知らせ」), so `LINK_OR_CODE` makes no exception.
 */
const SIGN_IN_ANNOUNCEMENT =
  /(?:導入|登録|設定|変更|無効化|必須化|義務化|解除|(?:認証|提供|利用|の)開始)(?:開始|完了|受付|延期)?(?:・認証)?(?:について|(?:の|に関する|に伴う)(?:重要な|大切な)?(?:お知らせ|お願い|ご?案内|ご?連絡))/u;
/** A subject that names a link or a code brings one, whatever else it reports. */
const LINK_OR_CODE = /\b(?:links?|urls?|codes?)\b|リンク|コード/u;
/** "Sign in to <name>", where the name must appear in the subject. */
const SIGN_IN_TO = /^(?:sign ?-?in|log ?-?in) to (\S+(?: \S+){0,3})$/u;
/** A label that only points at the link, allowed beside a sign-in phrase (an anchor's
 * `title` of "Continue", or the URL itself). */
const NEUTRAL_LABEL =
  /^(?:|click here|click|here|continue|open|open link|link|go|こちら|ここ|こちらをクリック|ここをクリック|https?:\/\/\S+)$/u;
/** "Continue to <name>", neutral when the name appears in the subject. */
const CONTINUE_TO = /^continue to (\S+(?: \S+){0,3})$/u;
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
  "smarttv",
  "yourtv",
  "thetv",
  "yourtablet",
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
  "テレビ",
  "タブレット",
  "承認",
  "あなたによる",
  "お客様による",
] as const;
const ALL_STEMS = [...SIGN_IN_ACTION_STEMS, ...SIGN_IN_IDENTITY_STEMS];

/**
 * The notice nearly every sign-in mail carries, which says to ignore the mail when the
 * reader did not ask for it: "If you didn't request this email, you can safely ignore
 * it." and 「お心当たりがない場合は、このメールを破棄してください。」. Its "didn't" and
 * 「心当たり」 are identity stems, so it refused the link beside it. Only the whole
 * notice is taken out of the text around a link, and only when the action it names is
 * to ignore, disregard or delete the mail itself: "If you didn't request this, reset
 * your password" or "If you didn't try to sign in, [Sign in]" still refuse the link.
 */
/** An apostrophe as the text around a link may hold it: ASCII, U+2018, U+2019, U+02BC
 * (built from code points: the formatter rewrites escapes as literal characters), or a
 * reference left literal. */
const APOSTROPHE = `(?:['${String.fromCodePoint(0x2018, 0x2019, 0x02bc)}]|&[lr]squo;|&apos;|&#0*39;|&#x0*27;|&#0*821[67];|&#x0*201[89];)`;
const IGNORE_NOTICES = [
  new RegExp(
    String.raw`\bif\s+you\s+(?:didn${APOSTROPHE}?t|did\s+not)\s+(?:request|ask\s+for|make|initiate|try\s+to\s+(?:sign|log)\s*in(?:\s+to\s+([\p{L}\p{N}]+(?:[.-][\p{L}\p{N}]+){0,5}))?)` +
      String.raw`(?:\s+(?:this|it|that))?(?:\s+(?:email|e-mail|mail|message|link|request|code|sign-in|login))?` +
      String.raw`[,;]?\s+(?:there${APOSTROPHE}?s\s+nothing\s+to\s+worry\s+about\s*[.,;\u2013\u2014-]\s*)?(?:then\s+)?(?:you\s+can\s+|please\s+)?(?:safely\s+)?(?:just\s+)?(?:ignore|disregard|delete)` +
      String.raw`\s+(?:it|this|this\s+(?:email|e-mail|mail|message|link))` +
      String.raw`(?:\s+and\s+no\s+(?:further\s+)?action\s+is\s+(?:needed|required))?(?=$|[\s.!])`,
    "giu",
  ),
  /(?:お?心当たり|身に覚え)(?:が|の)(?:ない|ありません|ございません)(?:場合|方)(?:は|には)?[、，,]?\s*(?:お手数ですが[、，,]?\s*)?(?:この|本)(?:メール|Eメール|メッセージ)(?:は|を)\s*(?:破棄|削除|無視)(?:して(?:ください|下さい|いただけます(?:ようお願い(?:いたし|し)ます)?)?|ください|下さい)/gu,
];

/**
 * `value` without the ignore notices. Nothing else in it changes: it is not normalized,
 * so `excluded` reads the rest exactly as before (NFKC first would merge a look-alike
 * letter and a combining mark into a letter that `HOMOGLYPHS` does not list). A notice
 * whose service name is itself an exclusion word ("If you didn't try to sign in to
 * Reset-Password, ignore it.") stays.
 */
function withoutIgnoreNotices(value: string): string {
  let rest = value;
  for (const notice of IGNORE_NOTICES)
    rest = rest.replace(notice, (whole, name: string | undefined) =>
      typeof name === "string" && excluded(name) ? whole : " ",
    );
  return rest;
}

/** "Sign in with the secure link below" right before the link (Anthropic): "secure" names
 * no action here. Only as a sentence of its own, so with its capital, not after a comma,
 * and with nothing after it: "To close your account, sign in with the secure link below"
 * and "... below to change your email" still refuse. */
const SECURE_LINK_BELOW = /(?<!,\s{0,8})\bSign\s+in\s+with\s+the\s+secure\s+link\s+below[.:]?\s*$/u;
/** Slack's sentence for a mail with both a code and a link: its "browser" is the one that
 * asked for the code, and its "confirm" is the link's own label. */
const CODE_OR_LINK =
  /\bhere\S{0,8}s\s+your\s+confirmation\s+code\.\s+you\s+can\s+copy\s+it\s+into\s+the\s+open\s+browser\s+window\s+or\s+click\s+the\s+link\s+below\s+to\s+confirm\s+this\s+email\s+address\./giu;
/** The heading above that sentence. */
const CONFIRM_HEADING = /\bconfirm\s+your\s+email\s+address\.?\s*$/iu;

/** `value` without Slack's sentence and the heading right above it. */
function withoutCodeOrLink(value: string): string {
  const parts = value.split(CODE_OR_LINK);
  return parts
    .map((part, index) => (index < parts.length - 1 ? part.replace(CONFIRM_HEADING, " ") : part))
    .join(" ");
}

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

/** The stem of `stems` that `value` holds, `bidi` for a bidirectional control, or
 * `null`. */
function excludedWord(value: string, stems: readonly string[] = ALL_STEMS): string | null {
  if (BIDI_CONTROL.test(value)) return "bidi";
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
    const stem = stems.find((candidate) => compacted.includes(candidate));
    if (stem !== undefined) return stem;
  }
  return null;
}

function excluded(value: string, stems: readonly string[] = ALL_STEMS): boolean {
  return excludedWord(value, stems) !== null;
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

/** How one occurrence of a URL reads. */
interface Reading {
  /** The URL as it would be offered (its fragment kept when the fragment holds the only
   * token), or `null`: no token, not https, a port, a blocked host, too long, or a
   * fragment that does not read back as written. */
  url: URL | null;
  /** `sign_in`: a label is a sign-in phrase and every other one is too or neutral;
   * `neutral`: every label is neutral ("Click here", `こちら`, the URL itself);
   * `other`: any other label. */
  label: "sign_in" | "neutral" | "other";
  /** The exclusion word in a label or an image file name inside the link, or
   * `unreadable` when the labels cannot be read. */
  labelWord: string | null;
  /** The exclusion word in the path, query or kept fragment, or in the text around the
   * link. */
  word: string | null;
}

/** Words that make "Sign in to <word>" an action rather than a service name. */
const NAME_VERBS = new Set(
  (
    "pay link connect transfer switch continue view approve confirm add accept manage " +
    "change update verify finish complete authorize allow join send buy withdraw " +
    "purchase grant pair share sign upgrade enable subscribe redeem"
  ).split(" "),
);

/** A text URL's line without the empty pair of brackets left after its label: "Sign in
 * ( )" reads "Sign in". Brackets before or without a label stay: HTML-to-text converters
 * write an image's URL so ("[<URL>] Sign in"). */
function withoutUrlBrackets(line: string): string {
  const pair = /\(\s*\)|\[\s*\]|<\s*>/u.exec(line);
  if (!pair || line.slice(0, pair.index).trim() === "") return line;
  return `${line.slice(0, pair.index)} ${line.slice(pair.index + pair[0].length)}`;
}

/** Whether the subject is "Your <name> sign-in code" or "Your <name> login link", alone or
 * before a colon, for a label "Sign in to <name>" or "Log in to your <name>". Not "Your
 * <name> login code was used", and not a bare "account", which every service has. */
function namedBeforeSignIn(name: string, subject: string): boolean {
  const service = name.startsWith("your ") ? name.slice(5) : name;
  const lead = `your ${service} `;
  return (
    service !== "account" &&
    subject.startsWith(lead) &&
    /^(?:sign|log) ?-?in (?:link|code)(?:$|:)/u.test(subject.slice(lead.length))
  );
}

/** A label form of `pattern` whose `<name>` the subject names right after "to " or
 * "for " ("Sign in to Acme requested", "Your sign-in link for Acme"), ending at a word
 * boundary, or right before its sign-in link or code (`namedBeforeSignIn`). A name with a
 * verb, "to" or "and" in it is not a service name ("Log in to pay", "Log in to Acme to
 * pay"). */
function named(form: string, pattern: RegExp, subject: string): boolean {
  const name = pattern.exec(form)?.[1];
  if (name === undefined || name.length > SIGN_IN_LINK_LIMITS.nameLength) return false;
  if (name.split(" ").some((word) => NAME_VERBS.has(word) || word === "to" || word === "and"))
    return false;
  const edge = /[\p{L}\p{N}]/u;
  for (const lead of ["to ", "for "]) {
    const needle = `${lead}${name}`;
    for (let at = subject.indexOf(needle); at !== -1; at = subject.indexOf(needle, at + 1))
      if (!edge.test(subject[at - 1] ?? "") && !edge.test(subject[at + needle.length] ?? ""))
        return true;
  }
  return namedBeforeSignIn(name, subject);
}

/**
 * `fragment` is the URL's own fragment without `#`, or "". It is kept, and read, only
 * when the token is there and nowhere in the path or query, as in
 * `https://claude.ai/magic-link#<token>`: the page reads it in the browser, so the link
 * does not work without it.
 */
function readOccurrence(
  url: URL,
  fragment: string,
  subject: string,
  labels: () => Labels | null,
): Reading {
  const segments = url.pathname.split("/").map((segment) => percentDecodeRepeatedly(segment));
  const inPathOrQuery = segments.some(hasToken) || [...url.searchParams.values()].some(hasToken);
  const kept = inPathOrQuery ? "" : fragment;
  // The whole path and query, tokens included, and a kept fragment: a word glued to a
  // token (`deny-<token>`) or written beside one must not hide. A random token spells a
  // stem only rarely, and then the link is not offered, which is the safe side.
  let word = excludedWord(
    percentDecodeRepeatedly(`${url.pathname}${url.search}#${kept}`.replaceAll("+", " ")),
  );
  // Labels and context are read for every occurrence, offerable or not, so that an http
  // or percent-encoded spelling labelled "This wasn't me" refuses the URL, and so does
  // an occurrence without the token: `/magic-link#<token>` shares its key with
  // `/magic-link` and `/magic-link#x`.
  const labelled = labels();
  if (labelled === null) return { url: null, label: "other", labelWord: "unreadable", word };
  const images = labelled.images.map((name) => percentDecodeRepeatedly(name));
  const service = CONFIRM_SUBJECT.exec(subject)?.[1];
  const standsInForCode =
    service !== undefined &&
    !excluded(service) &&
    labelled.context.some((value) => withoutCodeOrLink(value) !== value);
  const isConfirm = (form: string) => standsInForCode && CONFIRM_AND_SIGN_IN.test(form);
  const confirms = labelled.own.some((value) => isConfirm(labelForm(value)));
  let labelWord: string | null = null;
  for (const value of labelled.own)
    if (!isConfirm(labelForm(value))) labelWord ??= excludedWord(value);
  for (const name of images) labelWord ??= excludedWord(name);
  for (const value of labelled.context) {
    const read = withoutIgnoreNotices(value).replace(SECURE_LINK_BELOW, " ");
    word ??= excludedWord(confirms ? withoutCodeOrLink(read) : read);
  }
  // A label is a sign-in phrase, and every other label is one too or neutral: "View
  // details" beside "Sign in" is not offered.
  const own = labelled.own.map(labelForm);
  const isSignIn = (form: string) =>
    SIGN_IN_LABEL.test(form) || isConfirm(form) || named(form, SIGN_IN_TO, subject);
  const isNeutral = (form: string) => NEUTRAL_LABEL.test(form) || named(form, CONTINUE_TO, subject);
  // An anchor with no label (an image without alt) is not neutral: what it says is unknown.
  const label =
    !own.every((form) => isSignIn(form) || isNeutral(form)) || own.length === 0
      ? "other"
      : own.some(isSignIn)
        ? "sign_in"
        : "neutral";
  // Without a token the URL cannot be offered.
  if (!inPathOrQuery && !hasToken(percentDecodeRepeatedly(kept)))
    return { url: null, label, labelWord, word };
  const offered = new URL(url.href);
  offered.hash = kept;
  // The hash setter drops one leading `#` (`##<token>`): offer only the URL as written.
  const usable =
    offered.hash.slice(1) === kept &&
    url.protocol === "https:" &&
    url.port === "" &&
    offered.href.length <= SIGN_IN_LINK_LIMITS.urlLength &&
    !isBlockedHostname(url.hostname);
  return { url: usable ? offered : null, label, labelWord, word };
}

function signInLink(url: URL): SignInLink {
  let host = url.hostname;
  while (host.endsWith(".")) host = host.slice(0, -1);
  return { url: url.href, host };
}

/** The fragment of `href` without `#`, as the URL parser serializes it, or "". */
function fragmentOf(href: string): string {
  try {
    return new URL(href).hash.slice(1);
  } catch {
    return "";
  }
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
 * A link the mail page shows: a URL with a token whose every label is a sign-in phrase
 * or neutral, even when an exclusion word is in its URL or the text around it or the
 * mail is about another device's sign-in (owner, 2026-12-11 17:37 UTC). Only an
 * `offered` one is shown without a warning: a neutral label, a word in `words` or the
 * reading's `crossDevice` is each a warning. A URL that any occurrence labels with an
 * exclusion word ("This wasn't me") or with any other label ("Review activity") is
 * never one.
 */
export interface SignInCandidate extends SignInLink {
  /** `sign_in` when a label is a sign-in phrase, `neutral` when every label only points
   * at the link ("Click here", the URL itself). */
  label: "sign_in" | "neutral";
  /** The exclusion words found in its URL or the text around it, in the order found. */
  words: string[];
  /** It is one of the strict rule's `links`. */
  offered: boolean;
}

export interface SignInLinkReading {
  /** The strict rule's links, which owners and the mail list get. */
  links: SignInLink[];
  /** At most three, for the mail page: the offered ones first, then sign-in labels
   * without and with warning words, then neutral labels. */
  candidates: SignInCandidate[];
  /** The cross-device stem the subject or text holds, which refuses every link, or
   * `null`. Read only when there is a link or a candidate. */
  crossDevice: string | null;
}

const NOTHING: SignInLinkReading = { links: [], candidates: [], crossDevice: null };

/** Whether a subject passes rule 1, the subject gate: a mail that fails it has no link. */
export function signInSubject(subject: string): boolean {
  if (subject.length > SIGN_IN_LINK_LIMITS.subjectCharacters) return false;
  const form = subject.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ");
  return (
    SUBJECT.test(form) &&
    !SIGN_IN_ANNOUNCEMENT.test(form) &&
    (LINK_OR_CODE.test(form) || !SIGN_IN_NOTICES.some((notice) => notice.test(form)))
  );
}

/**
 * The sign-in links of a mail, at most three distinct ones, in the order they first
 * appear: HTML hyperlinks first, then URLs written in the text part. A URL is offered
 * when one occurrence qualifies and none is excluded. A URL that appears as an HTML
 * hyperlink qualifies by its hyperlinks only; its text occurrences can still exclude it.
 * None unless the subject has sign-in or code wording, and none when a part is over
 * 512 KiB or the mail has more than 128 URL occurrences: what is left unread could
 * refuse a URL. With them come the looser candidates the mail page shows.
 */
export function readSignInLinks(
  subject: string,
  body: { text: string | null; html: string | null },
): SignInLinkReading {
  if (!signInSubject(subject)) return NOTHING;
  const subjectForm = subject.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ");
  if (
    (body.html?.length ?? 0) > SIGN_IN_LINK_LIMITS.bodyCharacters ||
    (body.text?.length ?? 0) > SIGN_IN_LINK_LIMITS.bodyCharacters
  )
    return NOTHING;
  interface Entry {
    /** The first occurrence the strict rule offers. */
    link: SignInLink | null;
    /** An occurrence has an exclusion word in its labels, URL or context. */
    excluded: boolean;
    /** The first occurrence with a token and a sign-in or neutral label, preferring a
     * sign-in label. */
    candidate: { link: SignInLink; label: "sign_in" | "neutral" } | null;
    /** An occurrence has an exclusion word in its labels, or unreadable labels, or a
     * label that is neither a sign-in phrase nor neutral ("Review activity"). */
    labelExcluded: boolean;
    words: Set<string>;
  }
  const entries = new Map<string, Entry>();
  let examined = 0;
  let hyperlinks: Set<string> | null = null;
  /** False once the mail has too many URL occurrences. */
  const consider = (href: string, labels: () => Labels | null): boolean => {
    const url = normalizeLinkUrl(href.trim());
    if (!url) return true;
    const fragment = fragmentOf(href.trim());
    // An overlong spelling could be another spelling of an offerable URL, and reading it
    // costs time: the mail offers nothing.
    if (url.href.length > SIGN_IN_LINK_LIMITS.urlLength * 4) return false;
    if (++examined > SIGN_IN_LINK_LIMITS.candidates) return false;
    const key = urlKey(url);
    const reading = readOccurrence(url, fragment, subjectForm, labels);
    let entry = entries.get(key);
    if (!entry)
      entries.set(
        key,
        (entry = {
          link: null,
          excluded: false,
          candidate: null,
          labelExcluded: false,
          words: new Set(),
        }),
      );
    if (reading.labelWord !== null || reading.label === "other") entry.labelExcluded = true;
    if (reading.word !== null) entry.words.add(reading.word);
    if (reading.labelWord !== null || reading.word !== null) entry.excluded = true;
    // A URL that is also a hyperlink qualifies by its hyperlinks only.
    if (reading.url === null || reading.label === "other" || hyperlinks?.has(key)) return true;
    const link = signInLink(reading.url);
    if (reading.label === "sign_in") entry.link ??= link;
    if (
      entry.candidate === null ||
      (entry.candidate.label === "neutral" && reading.label === "sign_in")
    )
      entry.candidate = { link, label: reading.label };
    return true;
  };
  if (body.html)
    for (const anchor of htmlAnchors(body.html)) {
      const kept = consider(anchor.href, () => {
        const labelled = anchor.labels();
        return (
          labelled && {
            own: labelled.own,
            images: labelled.images,
            context: [labelled.before, labelled.after],
          }
        );
      });
      if (!kept) return NOTHING;
    }
  hyperlinks = new Set(entries.keys());
  if (body.text)
    for (const link of textLinks(body.text)) {
      const kept = consider(link.href, () => {
        const labelled = link.labels();
        // The lines before it in reading order, and the one after, each joined, so that a
        // notice wrapped over two lines is read whole.
        return (
          labelled && {
            own: [withoutUrlBrackets(labelled.own)],
            images: [],
            context: [labelled.before.toReversed().join("\n"), labelled.after.join("\n")],
          }
        );
      });
      if (!kept) return NOTHING;
    }
  const offered: SignInLink[] = [];
  const found: SignInCandidate[] = [];
  for (const entry of entries.values()) {
    const strict = entry.link !== null && !entry.excluded;
    if (strict && offered.length < SIGN_IN_LINK_LIMITS.links) offered.push(entry.link!);
    // A strict link is always a candidate: the strict rule reads only sign-in and neutral
    // labels, so "Log in here: <URL>" in the text part does not drop it.
    if (entry.candidate !== null && (strict || !entry.labelExcluded))
      found.push({
        ...entry.candidate.link,
        label: entry.candidate.label,
        words: [...entry.words],
        offered: strict && offered.includes(entry.link!),
      });
  }
  if (offered.length === 0 && found.length === 0) return NOTHING;
  // A mail about another device's sign-in offers no link. Read last, and only when a link
  // could be shown: it reads the whole mail.
  let crossDevice: string | null = null;
  for (const value of [subject, body.html === null ? "" : htmlText(body.html), body.text ?? ""])
    crossDevice ??= excludedWord(withoutCodeOrLink(value), SIGN_IN_CROSS_DEVICE_STEMS);
  const links = crossDevice === null ? offered : [];
  // The offered links first, then sign-in labels without and with warning words, then
  // neutral labels: the list's link is always on the mail page too.
  const rank = (candidate: SignInCandidate) =>
    candidate.offered ? 0 : candidate.label === "neutral" ? 3 : candidate.words.length ? 2 : 1;
  const candidates = found
    .map((candidate) => ({ ...candidate, offered: candidate.offered && crossDevice === null }))
    .toSorted((a, b) => rank(a) - rank(b))
    .slice(0, SIGN_IN_LINK_LIMITS.links);
  return { links, candidates, crossDevice };
}
