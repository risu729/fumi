/**
 * The verification code a mail or SMS asks the reader to type, such as `482913` in
 * "Your verification code is 482913." The owner's web client shows it with a copy
 * button ([verification codes](../docs/verification-codes.md)).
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
 * patterns of src/code-expiry.ts count too: 2 added the code's expiry.
 */
export const VERIFICATION_CODE_VERSION = 2;
/** Body characters examined, after the subject. */
export const VERIFICATION_CODE_BODY_CHARACTERS = 3500;
/** Subject characters examined. */
export const VERIFICATION_CODE_SUBJECT_CHARACTERS = 300;
/** Subject and body characters that must name a code. */
const HEAD_CHARACTERS = 800;
/** Most characters between a code word and a code on its own line. */
const OWN_LINE_AFTER = 300;
const OWN_LINE_BEFORE = 200;
/** Most characters between a code word and a code in the same sentence. */
const SENTENCE_AFTER = 120;
const SENTENCE_BEFORE = 40;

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
// optional short letter prefix (`L-236213`), letter groups such as `ABC-D1E`, and 5 to 10 letters
// and digits with at least one of each. Neighbouring letters, digits, URL and address
// characters, dates, times, amounts and longer digit runs (`03 1234 5678`) exclude it.
const CANDIDATE =
  /(?<![A-Za-z0-9@#&=/._+-]|\d[ -])((?:[A-Za-z]{1,4}-)?\d{3,5}[ -]\d{3,5}|(?:[A-Za-z]{1,4}-)?\d{4,10}|[A-Z]{3}-[A-Z0-9]{3}|(?=[A-Za-z0-9]{5,10}(?![A-Za-z0-9]))(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]{5,10})(?![A-Za-z0-9@/_-]|\.\w|[ -]\d|[年月日時分秒円%件回名人個枚点]|,\d)/g;
// What may stand between a code word and a code right after it: `：`, `は`, `is`,
// brackets and spaces.
const LABEL_GAP = /^[\s:：は是=\-–—『「【[(（"'`*]*(?:is|was|:)?[\s:：『「【[(（"'`*]*$/i;
const YEAR = /^(?:19|20)\d\d$/;
const DATE = /^(?:19|20)\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/;

interface Candidate extends VerificationCode {
  /** 1 (strongest) to 4. */
  rank: number;
  /** Found next to a word that also names booking numbers, such as `確認番号`. */
  weak: boolean;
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
      if (start >= wordEnd ? start - wordEnd > OWN_LINE_AFTER : wordStart - end > OWN_LINE_BEFORE)
        continue;
      const before = text.slice(Math.max(0, start - 30), start);
      if (OTHER_NUMBER.test(before.split("\n").at(-1) ?? "") || !plausible(token, before)) continue;
      let rank = 0;
      if (start >= wordEnd) {
        const gap = text.slice(wordEnd, start);
        if (OTHER_NUMBER.test(gap)) continue;
        if ((LABEL_GAP.test(gap) && gap.length <= 12) || /^[^\n]{0,20}[:：]\s*$/.test(gap))
          rank = inSubject ? 1 : 2;
        else if (ownLine(text, start, end)) rank = 3;
        else if (gap.length <= SENTENCE_AFTER && !gap.includes("\n\n")) rank = 4;
      } else {
        const gap = text.slice(end, wordStart);
        // "123456 is your Example code": a verb links the code to the code word.
        if (inSubject && gap.length <= 25 && /^\s*(?:is\b|は|が)[^.;!?。]*$/i.test(gap)) rank = 1;
        else if (ownLine(text, start, end)) rank = 3;
        else if (!inSubject && !gap.includes("\n") && gap.length <= SENTENCE_BEFORE) rank = 4;
      }
      if (!rank) continue;
      // Letter-only groups and mixed case need a label or a line of their own.
      if ((/^[A-Z]{3}-/.test(token) || (/[a-z]/.test(token) && /[A-Z]/.test(token))) && rank > 3)
        continue;
      rank += penalty;
      if (rank > 4) continue;
      // A year or a date counts only right after its label.
      if ((YEAR.test(token) || DATE.test(token)) && rank > 2) continue;
      found.push({ value: value(token), display: token, rank, weak });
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

function normalize(text: string): string {
  // NFKC turns full-width digits and letters into ASCII.
  return text.normalize("NFKC").replace(/\r\n?/g, "\n");
}

/** The code in a mail (subject and text body) or an SMS (empty subject, its text). */
export function extractVerificationCode(subject: string, body: string): VerificationCode | null {
  const title = normalize(subject.slice(0, VERIFICATION_CODE_SUBJECT_CHARACTERS * 2)).slice(
    0,
    VERIFICATION_CODE_SUBJECT_CHARACTERS,
  );
  const text = normalize(body.slice(0, VERIFICATION_CODE_BODY_CHARACTERS * 2)).slice(
    0,
    VERIFICATION_CODE_BODY_CHARACTERS,
  );
  const head = `${title}\n${text.slice(0, HEAD_CHARACTERS)}`;
  if (!STRONG_HEAD.test(head) && !(WEAK_HEAD.test(head) && TYPING_CUE.test(head))) return null;
  if (NOTICE_SUBJECT.test(title) || MEETING.test(head)) return null;
  // An SMS has no subject; its first line plays that part ("<#> 482913 is your code").
  const newline = text.indexOf("\n");
  const first = title || (newline < 0 ? text : text.slice(0, newline));
  // Subject and body compete on rank; different values at the best rank give no code.
  return best([...candidates(first, true), ...candidates(text, false)]) ?? null;
}
