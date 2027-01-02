import { describe, expect, it } from "vitest";
import { htmlToText } from "../src/extraction/html-text.ts";
import {
  extractVerificationCode,
  subjectNamesCode,
  VERIFICATION_CODE_LIMITS,
} from "../src/extraction/verification-code.ts";

// Synthetic texts in the shapes seen in live mail and SMS (2026-11-11 to 2026-12-11).
const code = (subject: string, body: string) => extractVerificationCode(subject, body);

describe("extractVerificationCode", () => {
  it("reads a code from the subject", () => {
    expect(code("482913 is your Example verification code", "Thanks")).toEqual({
      value: "482913",
      display: "482913",
    });
    expect(code("Exampleの認証コードは482913です", "")).toEqual({
      value: "482913",
      display: "482913",
    });
    expect(code("Your one-time verification key is VXN4Y67L", "")).toEqual({
      value: "VXN4Y67L",
      display: "VXN4Y67L",
    });
    expect(
      code(
        "Example confirmation code: 602-417",
        "Please use the code below to validate your email.",
      ),
    ).toEqual({
      value: "602417",
      display: "602-417",
    });
  });

  it("reads a code right after its label in the body", () => {
    expect(
      code("ログインの認証コード", "以下の認証コードを入力してください。\n\n認証コード：710235\n"),
    ).toEqual({ value: "710235", display: "710235" });
    expect(
      code("ワンタイムパスワードのご連絡", "　【ワンタイムパスワード】　　　093117\n"),
    ).toEqual({
      value: "093117",
      display: "093117",
    });
    // Full-width digits.
    expect(code("認証コードのお知らせ", "認証コード：１２３４５６")?.value).toBe("123456");
    // A four-digit code that looks like a year counts right after its label.
    expect(code("", "【Example Hotel】\nお客様の認証コードは次の通りです：1987")?.value).toBe(
      "1987",
    );
  });

  it("reads the password field of a Japanese one-time password mail", () => {
    const digits = "07".repeat(4);
    const subject = "【サンプル】ワンタイムパスワードのお知らせ";
    const body = `ご利用店名：サンプル商店\nパスワード：${digits}`;
    expect(code(subject, body)).toEqual({ value: digits, display: digits });
    expect(
      code(subject, htmlToText(`<p>サンプル商店</p><p>パスワード: ${digits}</p>`))?.value,
    ).toBe(digits);
    expect(code("ご利用のお知らせ", body)).toBeNull();
    for (const prefix of ["Re:", "  FW : ", "Fwd: Re: ", "Ｒｅ：", "返信：", "転送: "])
      expect(code(prefix + subject, body)).toBeNull();
    // Reply prefixes exclude only the new field. An explicit code still works.
    expect(code(`Re: ${subject}`, `認証コード：${digits}`)?.value).toBe(digits);
    expect(code("ワンタイムパスワードの変更", body)).toBeNull();
    expect(code(`${subject} アカウント情報の変更が完了しました`, body)).toBeNull();
    expect(
      code(subject, body.padStart(VERIFICATION_CODE_LIMITS.bodyCharacters, "x") + "9"),
    ).toBeNull();
    expect(code(subject, `パスワードを再設定しました。\n${body}`)).toBeNull();
    expect(code(subject, `ワンタイムパスワードを変更しました。\n${body}`)).toBeNull();
    expect(code(subject, `ワンタイムパスワード\n${body} 円`)).toBeNull();
    expect(code(subject, `${body}円`)).toBeNull();
    expect(code(subject, `${body}-01`)).toBeNull();
    expect(code(subject, `${body}\nパスワード：${"8".repeat(8)}`)).toBeNull();
    expect(code(subject, `${body}\n認証コード：${"9".repeat(6)}`)).toBeNull();
  });

  it("requires both an amount and a merchant after a Japanese transaction SMS password", () => {
    const digits = "09".repeat(3);
    const sms = (text: string) => extractVerificationCode("", text, "sms");
    const fields = "ご利用金額：1,234円\nご利用先：サンプル商店";
    const body = `パスワード：${digits}\n${fields}`;
    expect(sms(body)).toEqual({ value: digits, display: digits });
    expect(sms(`パスワード${digits}\n利用金額：0\n店名：サンプル`)?.value).toBe(digits);
    expect(sms(`パスワード ${digits} 金額: 0円 加盟店名: サンプル`)?.value).toBe(digits);
    expect(sms(`【パスワード】${"０９".repeat(3)}\nJPY 0\n利用店名：サンプル`)?.value).toBe(digits);
    // A mail without a subject is still a mail.
    expect(code("", body)).toBeNull();
    expect(sms(`パスワード：${digits}`)).toBeNull();
    expect(sms(`パスワード：${digits}\nご利用金額：0円`)).toBeNull();
    expect(sms(`パスワード：${digits}\nご利用先：サンプル商店`)).toBeNull();
    expect(sms(`ログインパスワード：${digits}\n${fields}`)).toBeNull();
    expect(sms(`パスワードの変更が完了しました。\n${body}`)).toBeNull();
    expect(sms(`アカウント情報の変更が完了しました。\n${body}`)).toBeNull();
    expect(sms(`パスワード：${digits}円\n${fields}`)).toBeNull();
    expect(sms(`パスワード：${digits} 0000\n${fields}`)).toBeNull();
    expect(sms(`パスワード：${digits} 0000\n加盟店：サンプル`)).toBeNull();
    expect(
      sms(`パスワード：\n電話番号：090-${"0".repeat(4)}-${"1".repeat(4)}\n${fields}`),
    ).toBeNull();
    expect(sms(`パスワード：${"8".repeat(6)}\n${body}`)).toBeNull();
    expect(sms(`${body}\n認証コード：${"9".repeat(6)}`)).toBeNull();
    // Even when the other code falls outside the 800-character head.
    expect(sms(`${body}\n${"x".repeat(801)}\n認証コード：${"9".repeat(6)}`)).toBeNull();
  });

  it("reads a code in the same sentence", () => {
    expect(
      code(
        "Here's your verification code",
        "Your Example verification code is 508126. This code will expire in 5 minutes.",
      )?.value,
    ).toBe("508126");
  });

  it("reads a code alone on its line before or after the code word", () => {
    expect(
      code(
        "ワンタイムパスワード通知",
        "650318\n\nご本人様確認のため、上記のワンタイムパスワードを入力してください。",
      ),
    ).toEqual({ value: "650318", display: "650318" });
    expect(
      code(
        "Your account verification code",
        "Please use the code below.\n\nAccount verification code:\n27118604\n",
      )?.value,
    ).toBe("27118604");
    expect(
      code("確認コードの発行", "メールログインの確認コードが発行されました。\n\n4410-2957\n"),
    ).toEqual({ value: "44102957", display: "4410-2957" });
    expect(
      code(
        "Confirm your email",
        "Enter this code to join.\n\nThe confirmation code is below\n\nQRS-TUV\n",
      ),
    ).toEqual({ value: "QRS-TUV", display: "QRS-TUV" });
    // A digit in the first half.
    const confirm = (token: string) =>
      code(
        `Example confirmation code: ${token}`,
        `Here's your confirmation code. You can copy it into the open browser window.\n\n${token}\n\nConfirm and Sign In`,
      );
    for (const token of ["7QR-S2T", "Q4R-ST9", "482-QRS"])
      expect(confirm(token)).toEqual({ value: token, display: token });
    expect(
      code("One-Time Access Code", "Your one-time access code:\n\nt7YbVQ\nThis email"),
    ).toEqual({
      value: "t7YbVQ",
      display: "t7YbVQ",
    });
  });

  it("shows a letter prefix but copies the digits", () => {
    expect(
      code(
        "ワンタイムパスワードのお知らせ",
        "ログインにあたり、ワンタイムパスワードをお送りします。\n「L-」から始まる6桁の数字を入力してください。\n――――\nL-518204\n\n有効期間： 17時19分まで",
      ),
    ).toEqual({ value: "518204", display: "L-518204" });
  });

  it("accepts weak code words only with a typing cue", () => {
    expect(
      code("確認番号のお知らせ", "■確認番号\n『361904』\n\n確認番号の入力画面で入力してください。")
        ?.value,
    ).toBe("361904");
    expect(code("", "<#> Your Example code: 4821. Never share this code.")?.value).toBe("4821");
    expect(code("Spring sale", "Use code: SAVE2026 at checkout")).toBeNull();
    expect(
      code("Your booking", "Your confirmation code is K7XQ2P. Check in opens soon."),
    ).toBeNull();
    expect(
      code("ご予約確認", "ご予約ありがとうございます。\n確認番号：48213976\nチェックイン 15:00"),
    ).toBeNull();
  });

  it("takes a group with letters only after a label or on its own line", () => {
    expect(
      code("Your verification code", "The verification code for part 7QR-S2T was sent by SMS."),
    ).toBeNull();
    expect(
      code("Your verification code", "The verification code for part QRS-1234 was sent by SMS."),
    ).toBeNull();
  });

  it("prefers any other candidate to a digit-first group on its own line", () => {
    for (const [subject, body] of [
      ["Sign in to Example", "Use 482913 as your verification code.\n\nDevice:\nPS5-PRO\n"],
      [
        "Sign in to Example",
        "Your verification code for Example is 482913.\n\nStart your\n365-DAY\ntrial",
      ],
      [
        "Your verification code",
        "Use this verification code to sign in.\n\n482913\n\nDevice\n\nPS5-PRO\n",
      ],
    ] as const)
      expect(code(subject, body)?.value).toBe("482913");
  });

  it("reads HTML-only mail through its text", () => {
    const body = htmlToText(
      "<table><tr><td><h1>Here's your one time code</h1><p>Your Example one-time verification code is <b>046913</b>.</p><p>Call us on 100 000.</p></td></tr></table>",
    );
    expect(code("Here's your one-time code", body)?.value).toBe("046913");
  });

  it("ignores numbers that are not codes", () => {
    expect(
      code(
        "ネットショッピング認証コードのご案内",
        "◇カード番号下四桁：9999\n◇利用金額：JPY 1,800\n◇認証コード：270815\n",
      )?.value,
    ).toBe("270815");
    expect(
      code("ご利用のお知らせ", "◇承認番号：812006\nワンタイムパスワードは不要です"),
    ).toBeNull();
    expect(code("ワンタイムパスワード", "お問い合わせ先 03 1234 5678")).toBeNull();
    expect(code("Your verification code", "requested on 20261211\nCode: 482913")?.value).toBe(
      "482913",
    );
    expect(code("認証コードのお知らせ", "認証コードの金額 ¥3000 はかかりません")).toBeNull();
    expect(code("Verify your account", "Hi abc123, your verification code is below.")).toBeNull();
    expect(code("Weekly digest", "Your order 123456 has shipped.")).toBeNull();
  });

  it("ignores notices about codes and two-step settings", () => {
    expect(code("Your two-factor authentication recovery codes were viewed", "123456")).toBeNull();
    expect(code("Two-factor verification updated for your account", "Code 123456")).toBeNull();
    expect(code("2段階認証が設定されました", "認証コード：123456")).toBeNull();
    // An expiry note is not a notice.
    expect(code("認証コード 123456（10分後に無効になります）", "")?.value).toBe("123456");
  });

  it("gives no code when the best candidates disagree or none can be typed", () => {
    expect(code("認証コード", "認証コード：111111\n認証コード：222222")).toBeNull();
    expect(
      code(
        "ワンタイムパスワード通知",
        "■ワンタイムパスワード\n＜絵文字＞\nオカネ\nワニ\n＜数字＞\nスウジゼロ\nスウジハチ",
      ),
    ).toBeNull();
    expect(code("Hello", "See you at 10:30 on 2026-12-11.")).toBeNull();
  });

  it("ignores numbers next to other labels", () => {
    expect(
      code("Verification code for account 12345678", "Your verification code: 482913"),
    ).toEqual({
      value: "482913",
      display: "482913",
    });
    expect(code("Re: Ticket 48213 verification code not received", "")).toBeNull();
    expect(code("[Case 01234567] Verification code issue", "")).toBeNull();
    expect(code("Verification code issue #48213", "")).toBeNull();
    expect(code("セキュリティコードのご案内", "Card ending 4321")).toBeNull();
    expect(code("不正利用の警告", "セキュリティコードの不正入力が3200件ありました")).toBeNull();
    expect(code("認証コード", "〒150-0001 東京都")).toBeNull();
    expect(code("ワンタイムパスワード", "お問い合わせ 0120123456")).toBeNull();
  });

  it("lets a weak code word lose to a near-equal other code", () => {
    expect(
      code(
        "Your sign-in code",
        "482913\n\nUse the code above to sign in.\nConfirmation code: K7XQ2P",
      ),
    ).toBeNull();
  });

  it("reads an SMS whose first line names the code", () => {
    expect(code("", "<#> 482913 is your code. Valid 5 min.")?.value).toBe("482913");
    expect(code("", "<#> 482913 is your Example verification code.\nFA+9QCX9VSU")?.value).toBe(
      "482913",
    );
  });

  it("does not take a number that only opens the subject", () => {
    expect(code("2026 verification code changes", "")).toBeNull();
    expect(code("1234 Main St: verification code", "")).toBeNull();
    expect(code("", "Acme 4455: Your verification code is 482913")?.value).toBe("482913");
    expect(code("", "2026: verification code 482913")?.value).toBe("482913");
    expect(code("", "Example: 55555 is your order. Your verification code: 482913")?.value).toBe(
      "482913",
    );
  });

  it("ignores meeting passcodes but not sign-in codes of meeting services", () => {
    expect(
      code("Your Example meeting verification code", "Your verification code is 482913.")?.value,
    ).toBe("482913");
    expect(code("Microsoft Teams verification code", "Code: 482913")?.value).toBe("482913");
    expect(
      code("Example meeting invitation", "Meeting ID: 123 4567 8901\nPasscode: abcDEF1"),
    ).toBeNull();
  });

  it("stays fast on long untrusted text", () => {
    const started = performance.now();
    code("OTP 1234 ".repeat(3000), "OTP 1234 ".repeat(3000));
    code("", "認証コード 123456\n".repeat(400));
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("examines only the start of a long body", () => {
    expect(code("Newsletter", `${"x ".repeat(2000)}\n認証コード：654321`)).toBeNull();
  });
});

describe("subjectNamesCode", () => {
  it.each([
    "【サンプル航空】ワンタイムパスワードのお知らせ",
    "ﾜﾝﾀｲﾑﾊﾟｽﾜｰﾄﾞのご案内",
    "認証コードをお送りします",
    "Your Example verification code",
    "Example: one-time passcode",
  ])("is true for %s", (subject) => {
    expect(subjectNamesCode(subject)).toBe(true);
  });

  it.each([
    ["an empty subject", ""],
    ["another subject", "サインオン認証成功のお知らせ"],
    ["a word that also names booking numbers", "Your confirmation code"],
    ["a notice about codes", "Your recovery codes were viewed: verification code"],
    ["a completed registration", "ワンタイムパスワード登録完了のお知らせ"],
    [
      "a completed registration with remarks",
      "セキュリティパスコード登録（変更）完了のお知らせ（サンプル証券）",
    ],
    ["a meeting passcode", "Example meeting passcode"],
    ["a reply", "Re: Your verification code"],
    ["a forward", "転送: ワンタイムパスワードのお知らせ"],
    ["a word past the part examined", `${"x".repeat(300)} verification code`],
  ])("is false for %s", (_label, subject) => {
    expect(subjectNamesCode(subject)).toBe(false);
  });
});
