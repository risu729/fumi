/**
 * The verification code a mail or SMS asks the reader to type, such as `482913` in
 * "Your verification code is 482913." The owner's web client shows it with a copy
 * button ([verification codes](../../docs/verification-codes.md)).
 *
 * Fixed patterns only, no model: the text must name a code (`認証コード`,
 * `verification code`, ...), and a token next to that word is the code. When the best
 * candidates disagree there is no code rather than a guess. The result is shown, never
 * acted on: mail and SMS are untrusted, and a phishing mail can print a code too.
 */

export interface VerificationCode {
  /** What the copy button copies: `236213` for `L-236213` or `236-213`. */
  value: string;
  /** The code as the text wrote it: `L-236213`. */
  display: string;
}

/**
 * Bump when the patterns change, so stored results can be rebuilt. The lifetime
 * patterns of src/extraction/code-expiry.ts count too: 2 added the code's expiry,
 * 3 added Japanese transaction password fields, 4 groups with a digit in the first half
 * (`7AB-C2D`).
 */
export const VERIFICATION_CODE_VERSION = 4;
/** The patterns and these distances were tried on real mail together (docs/verification-codes.md),
 * so a change of one raises `VERIFICATION_CODE_VERSION`. */
export const VERIFICATION_CODE_LIMITS = {
  /** Body characters examined, after the subject.
   * Choice: a code stands on the first screen; further down are numbers of other things. */
  bodyCharacters: 3500,
  /** Subject characters examined. Measured 2027-01-02: 160 is the longest of a live mail. */
  subjectCharacters: 300,
  /** Subject and body characters that must name a code.
   * Choice: a mail that brings a code says so first. */
  headCharacters: 800,
  /** Most characters between a code word and a code on its own line after it.
   * Choice: a paragraph may stand between them. */
  ownLineAfter: 300,
  /** The same for a code on its own line before the word. Choice: a shorter paragraph. */
  ownLineBefore: 200,
  /** Most characters between a code word and a code after it in the same sentence.
   * Choice: one long sentence. */
  sentenceAfter: 120,
  /** The same for a code before the word. Choice: "123456 is your code", some words. */
  sentenceBefore: 40,
  /** Characters before a number that say what it is. Choice: the words just before it. */
  before: 30,
  /** Most characters between a label such as "Code:" and its code.
   * Choice: white space and a colon or a word. */
  labelGap: 12,
  /** Most characters between a code at the start of a subject and the code word.
   * Choice: "is your" and a short name. */
  subjectGap: 25,
} as const;

// Words that name a code to type. `\bcode\b` alone only locates candidates; it never
// makes a text count as a code mail (see WEAK and STRONG_HEAD).
const STRONG_WORDS = [
  "認証コード",
  "確認コード",
  "検証コード",
  "承認コード",
  "ワンタイム(?:パスワード|パスコード|コード|キー)?",
  "セキュリティー?コード",
  "ログイン(?:用)?(?:認証)?コード",
  "サインインコード",
  "認証番号",
  "認証キー",
  "パスコード",
  "verification (?:code|key)",
  "one[- ]time (?:verification )?(?:code|pass(?:code|word)|key|pin|access code)",
  "security code",
  "sign[- ]?in code",
  "log[- ]?in code",
  "authentication code",
  "passcode",
  "\\bOTP\\b",
];
// Words that also name booking, coupon or reference numbers.
const WEAK_WORDS = ["確認番号", "confirmation code", "access code"];
const CODE_WORD = new RegExp([...STRONG_WORDS, ...WEAK_WORDS, "\\bcode\\b"].join("|"), "gi");
const STRONG_HEAD = new RegExp(STRONG_WORDS.join("|"), "i");
const WEAK_HEAD = new RegExp(
  [...WEAK_WORDS, "\\byour (?:[\\w.-]+ )?code\\b", "\\bcode\\s*(?:is\\b|[:：])"].join("|"),
  "i",
);
// A weak word counts only next to a sign that something must be typed soon.
const TYPING_CUE =
  /入力|有効(?:期限|時間|期間)|expire|valid|one[- ]time|ワンタイム|verif|認証|log ?in|sign ?in|ログイン|サインイン|enter (?:this|the|it)|共有しない|教えない|never share|don'?t share|do not share/i;
// Subjects of notices about codes or two-step settings, which carry no code to type.
const NOTICE_SUBJECT =
  /recovery codes|リカバリーコード|設定変更|設定完了|変更通知|登録完了|設定されました|有効になりました|無効にしました|(?:verification|authentication|two-factor|2fa)\b[^\n]{0,20}\b(?:updated|enabled|disabled)|were viewed/i;
// Labels of numbers that are not codes, on the candidate's line or between the code
// word and the candidate.
const OTHER_NUMBER =
  /承認番号|会員番号|口座番号|予約番号|カード番号|問い?合わ?せ|注文番号|受付番号|管理番号|お客様番号|整理番号|伝票番号|サポート|窓口|末尾|下[4四]桁|〒|reference|order|invoice|booking|ticket|case|\bid\b|\bno\.|ending|last 4|account (?:number|no)|provider code|post(?:al)? ?code|zip|coupon|promo|discount|クーポン|request id/i;
// Meeting invitations carry passcodes to join, not codes that confirm a sign-in.
const MEETING =
  /\bmeeting (?:id|passcode)\b|ミーティングID|会議ID|\bjoin (?:the |a |this |our )?meeting\b|ミーティングに参加|会議に参加/i;
// Toll-free and navigation-dial numbers written without separators.
const SERVICE_NUMBER = /^(?:0120|0570)\d{6}$/;
// Candidates: digit groups (`123 456`, `1234-5678`), 4 to 10 digits, each with an
// optional short letter prefix (`L-236213`), two groups of three capital letters or digits
// (`ABC-D1E`, `7AB-C2D`), and 5 to 10 letters and digits with at least one of each.
// Neighbouring letters, digits, URL and address characters, dates, times, amounts and
// longer digit runs (`03 1234 5678`) exclude it.
const CANDIDATE =
  /(?<![A-Za-z0-9@#&=/._+-]|\d[ -])((?:[A-Za-z]{1,4}-)?\d{3,5}[ -]\d{3,5}|(?:[A-Za-z]{1,4}-)?\d{4,10}|[A-Z0-9]{3}-[A-Z0-9]{3}|(?=[A-Za-z0-9]{5,10}(?![A-Za-z0-9]))(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]{5,10})(?![A-Za-z0-9@/_-]|\.\w|[ -]\d|[年月日時分秒円%件回名人個枚点]|,\d)/g;
// What may stand between a code word and a code right after it: `：`, `は`, `is`,
// brackets and spaces.
const LABEL_GAP = /^[\s:：は是=\-–—『「【[(（"'`*]*(?:is|was|:)?[\s:：『「【[(（"'`*]*$/i;
// `7AB-C2D`: a digit in the first half and a letter anywhere.
const DIGIT_FIRST_GROUP = /^(?=.{0,2}\d)(?=.*[A-Z])[A-Z0-9]{3}-[A-Z0-9]{3}$/;
const YEAR = /^(?:19|20)\d\d$/;
const DATE = /^(?:19|20)\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/;

interface Candidate extends VerificationCode {
  /** 1 (strongest) to 4. */
  rank: number;
  /** Found next to a word that also names booking numbers, such as `確認番号`. */
  weak: boolean;
  /** A group with a digit in its first half, alone on its line without a label. Product
   * names look the same (`PS5-PRO`), so it counts only when nothing else is a candidate. */
  fallback: boolean;
}

function plausible(token: string, before: string): boolean {
  if (/[¥$€£]\s*$/.test(before)) return false; // an amount
  if (/#\s*$/.test(before)) return false; // a ticket or item number, not `<#>` of an SMS
  if (/(?:tel|phone|電話|fax|call us)[^\n]{0,20}$/i.test(before)) return false;
  // Lower-case letters and digits alone are user names such as `abc123`.
  if (/^[a-z0-9]+$/.test(token) && /[a-z]/.test(token)) return false;
  return !SERVICE_NUMBER.test(token);
}

function value(display: string): string {
  // A letter prefix is shown, not copied: `L-236213` copies `236213`.
  const digits = /^[A-Za-z]{1,4}-(\d[\d -]*)$/.exec(display)?.[1] ?? display;
  return /^[\d -]+$/.test(digits) ? digits.replace(/[ -]/g, "") : digits;
}

function ownLine(text: string, start: number, end: number): boolean {
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const lineEnd = text.indexOf("\n", end);
  return (
    /^[ \t『「【[(（*-]*$/.test(text.slice(lineStart, start)) &&
    /^[ \t』」】\])）*.-]*$/.test(text.slice(end, lineEnd < 0 ? text.length : lineEnd))
  );
}

function candidates(text: string, inSubject: boolean): Candidate[] {
  const found: Candidate[] = [];
  const tokens = [...text.matchAll(CANDIDATE)].map((match) => ({
    token: match[1]!,
    start: match.index,
    end: match.index + match[1]!.length,
  }));
  for (const word of text.matchAll(CODE_WORD)) {
    const wordStart = word.index;
    const wordEnd = wordStart + word[0].length;
    // A bare "code" or a word that also names booking numbers is weaker evidence.
    const weak = WEAK_HEAD.test(word[0]);
    const penalty = weak || /^code$/i.test(word[0]) ? 1 : 0;
    for (const { token, start, end } of tokens) {
      // Skip far pairs before any slicing: the text is untrusted, and pairs grow with
      // the square of its length.
      if (
        start >= wordEnd
          ? start - wordEnd > VERIFICATION_CODE_LIMITS.ownLineAfter
          : wordStart - end > VERIFICATION_CODE_LIMITS.ownLineBefore
      )
        continue;
      const before = text.slice(Math.max(0, start - VERIFICATION_CODE_LIMITS.before), start);
      if (OTHER_NUMBER.test(before.split("\n").at(-1) ?? "") || !plausible(token, before)) continue;
      let rank = 0;
      if (start >= wordEnd) {
        const gap = text.slice(wordEnd, start);
        if (OTHER_NUMBER.test(gap)) continue;
        if (
          (LABEL_GAP.test(gap) && gap.length <= VERIFICATION_CODE_LIMITS.labelGap) ||
          /^[^\n]{0,20}[:：]\s*$/.test(gap)
        )
          rank = inSubject ? 1 : 2;
        else if (ownLine(text, start, end)) rank = 3;
        else if (gap.length <= VERIFICATION_CODE_LIMITS.sentenceAfter && !gap.includes("\n\n"))
          rank = 4;
      } else {
        const gap = text.slice(end, wordStart);
        // "123456 is your Example code": a verb links the code to the code word.
        if (
          inSubject &&
          gap.length <= VERIFICATION_CODE_LIMITS.subjectGap &&
          /^\s*(?:is\b|は|が)[^.;!?。]*$/i.test(gap)
        )
          rank = 1;
        else if (ownLine(text, start, end)) rank = 3;
        else if (
          !inSubject &&
          !gap.includes("\n") &&
          gap.length <= VERIFICATION_CODE_LIMITS.sentenceBefore
        )
          rank = 4;
      }
      if (!rank) continue;
      // Groups with a letter and mixed case need a label or a line of their own.
      if (
        (/^(?=.*[A-Z])[A-Z0-9]{3}-/.test(token) || (/[a-z]/.test(token) && /[A-Z]/.test(token))) &&
        rank > 3
      )
        continue;
      const fallback = rank === 3 && DIGIT_FIRST_GROUP.test(token);
      rank += penalty;
      if (rank > 4) continue;
      // A year or a date counts only right after its label.
      if ((YEAR.test(token) || DATE.test(token)) && rank > 2) continue;
      found.push({ value: value(token), display: token, rank, weak, fallback });
    }
  }
  return found;
}

function best(found: Candidate[]): VerificationCode | null | undefined {
  if (!found.length) return undefined;
  const top = Math.min(...found.map((candidate) => candidate.rank));
  const winners = found.filter((candidate) => candidate.rank === top);
  if (new Set(winners.map((candidate) => candidate.value)).size !== 1) return null;
  const [winner] = winners as [Candidate, ...Candidate[]];
  // A weak word's candidate loses its lead to a near-equal other value: "Confirmation
  // code: K7XQ2P" may be a booking next to the real code.
  if (
    winners.every((candidate) => candidate.weak) &&
    found.some(
      (candidate) =>
        !candidate.weak && candidate.value !== winner.value && candidate.rank <= top + 1,
    )
  )
    return null;
  return { value: winner.value, display: winner.display };
}

// A standalone password field is only evidence with a specific subject or transaction.
// Keep it out of CODE_WORD: it must never select a nearby number, even on its own line.
const PASSWORD_FIELD = /^[ \t■◆◇●]*(?:【パスワード】|パスワード)[ \t]{0,8}:?[ \t]{0,8}(\d+)/gm;
// The prefixes in attachment-passwords.ts. NFKC already folded full-width colons.
const REPLY_OR_FORWARD = /^\s*(?:re|fwd?|返信|転送)\s*:/i;
const PASSWORD_CHANGE = /(?:パスワード|アカウント)[^\n\d]{0,12}(?:変更|更新|設定|登録|リセット)/;
const AMOUNT =
  /^(?:(?:ご)?(?:利用|決済|取引|購入)?金額 ?:? ?)?(?:(?:JPY|¥) ?)?(?:\d{1,3}(?:,\d{3})+|\d+)(?: ?(?:円|JPY))? /i;
const MERCHANT = /^(?:ご)?(?:利用先|利用店舗?|加盟店|店舗?|購入先)名?(?: ?: ?| )[^: ]/;

// A missing field leaves the ordinary candidates alone. A conflicting field or
// change notice must also stop a nearby code word from selecting its digits.
function passwordCode(
  title: string,
  text: string,
  channel: "mail" | "sms",
): VerificationCode | null | undefined {
  // HTML flattened to text can put an old quoted field on a line of its own.
  // Skip only this pattern, leaving ordinary verification cues unchanged.
  if (
    channel === "mail" &&
    (!title.includes("ワンタイムパスワード") || REPLY_OR_FORWARD.test(title))
  )
    return undefined;
  const [field, other] = text.matchAll(PASSWORD_FIELD);
  if (!field) return undefined;
  if (other || PASSWORD_CHANGE.test(title) || PASSWORD_CHANGE.test(text)) return null;
  const digits = field[1]!;
  const after = text.slice(field.index + field[0].length);
  if (channel === "mail") {
    // At the read limit we cannot tell whether a field continues with more digits.
    if (text.length === VERIFICATION_CODE_LIMITS.bodyCharacters && !after.includes("\n"))
      return null;
    if (digits.length !== 8 || !/^[ \t]*(?:\n|$)/.test(after)) return null;
  } else {
    if (
      digits.length !== 6 ||
      field.index + field[0].length > VERIFICATION_CODE_LIMITS.headCharacters ||
      !/^\s/.test(after)
    )
      return null;
    // Require an amount (including zero), identified by its label or currency,
    // then a named merchant. SMS senders may separate these fields with spaces.
    const fields = after.trim().replace(/\s+/g, " ");
    const amount = AMOUNT.exec(fields)?.[0];
    if (!amount || !/金額|JPY|¥|円/i.test(amount) || !MERCHANT.test(fields.slice(amount.length)))
      return null;
  }
  return { value: digits, display: digits };
}

function normalize(text: string): string {
  // NFKC turns full-width digits and letters into ASCII.
  return text.normalize("NFKC").replace(/\r\n?/g, "\n");
}

/** The part of a subject examined. */
function subjectTitle(subject: string): string {
  return normalize(subject.slice(0, VERIFICATION_CODE_LIMITS.subjectCharacters * 2)).slice(
    0,
    VERIFICATION_CODE_LIMITS.subjectCharacters,
  );
}

/**
 * Whether a mail's subject names a one-time code (`【ANA】ワンタイムパスワードのお知らせ`), for
 * mail whose code is not in its text, such as one drawn as a picture (ADR 0014, amendment
 * of 2026-12-30). A word that also names booking numbers does not count, nor does a reply,
 * a forward or a notice about codes, also with a remark in the middle
 * (`パスコード登録(変更)完了`).
 */
export function subjectNamesCode(subject: string): boolean {
  const title = subjectTitle(subject);
  return (
    STRONG_HEAD.test(title) &&
    !REPLY_OR_FORWARD.test(title) &&
    !NOTICE_SUBJECT.test(title) &&
    !NOTICE_SUBJECT.test(title.replace(/\([^()]*\)/g, "")) &&
    !MEETING.test(title)
  );
}

/** An SMS passes an empty subject and "sms". A mail may have an empty subject too. */
export function extractVerificationCode(
  subject: string,
  body: string,
  channel: "mail" | "sms" = "mail",
): VerificationCode | null {
  const title = subjectTitle(subject);
  const text = normalize(body.slice(0, VERIFICATION_CODE_LIMITS.bodyCharacters * 2)).slice(
    0,
    VERIFICATION_CODE_LIMITS.bodyCharacters,
  );
  const head = `${title}\n${text.slice(0, VERIFICATION_CODE_LIMITS.headCharacters)}`;
  if (NOTICE_SUBJECT.test(title) || MEETING.test(head)) return null;
  const password = passwordCode(title, text, channel);
  if (password === null) return null;
  if (!password && !STRONG_HEAD.test(head) && !(WEAK_HEAD.test(head) && TYPING_CUE.test(head)))
    return null;
  // An SMS has no subject; its first line plays that part ("<#> 482913 is your code").
  const newline = text.indexOf("\n");
  const first = title || (newline < 0 ? text : text.slice(0, newline));
  // Subject and body compete on rank; different values at the best rank give no code.
  const found = [...candidates(first, true), ...candidates(text, false)];
  const firm = found.filter((candidate) => !candidate.fallback);
  const code = best(firm.length ? firm : found);
  // A conflicting or ambiguous explicit code rules out the password field too.
  if (password && code !== undefined && code?.value !== password.value) return null;
  return code ?? password ?? null;
}
