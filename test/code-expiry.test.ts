import { describe, expect, it } from "vitest";
import { codeExpiresAt, codeView } from "../src/extraction/code-expiry.ts";

const RECEIVED = Date.parse("2026-12-11T03:00:00.000Z");
const MINUTE = 60_000;
const after = (minutes: number) => RECEIVED + minutes * MINUTE;

describe("code expiry", () => {
  it.each([
    ["Your code will expire in 10 minutes.", 10],
    [
      "Use this code to activate your account:\n 9312514\n This code will expire in 30 minutes.",
      30,
    ],
    ["This code can only be\nused once. It expires in 15 minutes.", 15],
    ["The code will only work for 10 minutes.", 10],
    ["It's valid within 5 minutes.", 5],
    ["This code is valid for the next 10 minutes. Enter it on the sign-in page.", 10],
    ["This code expires after 10 minutes or if you request a new code.", 10],
    ["please enter your One-Time Password abcd-123456, before it expires in 3 minutes.", 3],
    ["このワンタイム パスワードは 10 分後に使えなくなります。", 10],
    ["認証コードの有効期間は2時間です。", 120],
    ["ワンタイムパスワードの有効期限は10分です。", 10],
    ["有効期限は発行から2分間です。", 2],
    ["このコードは10分間有効です。", 10],
    ["以下の認証コードを30分以内にご入力ください。", 30],
    ["認証コードはセキュリティ保持のため10分間の有効期限を設けています。", 10],
    ["有効時間は5分間です。", 5],
    ["Please confirm your address. The code expires after 48 hours.", 24 * 60],
  ])("reads %j", (text, minutes) => {
    expect(codeExpiresAt("Your verification code", `482913\n${text}\nThanks`, RECEIVED)).toBe(
      after(minutes),
    );
  });

  it("reads a time of day after a Japanese expiry label as Japan time", () => {
    // 2026-12-11 03:00 UTC is 12:00 in Japan.
    expect(
      codeExpiresAt("", "ワンタイムパスワード：380085\n有効期限：2026/12/11 12:09:37", RECEIVED),
    ).toBe(after(9));
    expect(codeExpiresAt("", "L-236213\n\n有効期間： 12月11日12時19分まで", RECEIVED)).toBe(
      after(19),
    );
    expect(codeExpiresAt("", "セキュリティコード：1234\n有効期限：12/11 12:05", RECEIVED)).toBe(
      after(5),
    );
    expect(codeExpiresAt("", "[有効期限] 12/11 12:30", RECEIVED)).toBe(after(30));
    expect(
      codeExpiresAt("", "■確認番号\n『123456』\n\n■有効期限\n2026年12月11日 12:07\n", RECEIVED),
    ).toBe(after(7));
    // Full-width digits and colon.
    expect(codeExpiresAt("", "有効期限：１２／１１ １２：１５", RECEIVED)).toBe(after(15));
  });

  it("takes the next year for a date without one that has passed", () => {
    const newYearsEve = Date.parse("2026-12-31T14:55:00.000Z"); // 23:55 in Japan
    expect(codeExpiresAt("", "有効期限：1/1 00:05", newYearsEve)).toBe(
      Date.parse("2026-12-31T15:05:00.000Z"),
    );
  });

  it("takes the year before for a date without one read just after New Year", () => {
    const newYear = Date.parse("2026-12-31T15:05:00.000Z"); // 00:05 on 1 January in Japan
    // Expired 15 minutes before it arrived: skipped, not read as next year's.
    expect(codeExpiresAt("", "有効期限：12/31 23:50", newYear)).toBeNull();
    // A few minutes before is taken as it is (clocks differ): already expired.
    expect(codeExpiresAt("", "有効期限：12/31 23:58", newYear)).toBe(newYear - 7 * MINUTE);
    expect(codeExpiresAt("", "有効期限：12/31 23:59", newYear + 5 * MINUTE)).toBeNull();
  });

  it("refuses times that are no date, past or far ahead", () => {
    expect(codeExpiresAt("", "有効期限：2/31 12:00", RECEIVED)).toBeNull();
    expect(codeExpiresAt("", "有効期限：2026/12/10 12:00", RECEIVED)).toBeNull();
    // Without a year too: an hour before receipt, or the day before.
    expect(codeExpiresAt("", "有効期限：12/11 11:00", RECEIVED)).toBeNull();
    expect(codeExpiresAt("", "有効期限：12/10 18:00", RECEIVED)).toBeNull();
    // A time more than 25 hours ahead is about something else: skipped, not capped.
    expect(codeExpiresAt("", "有効期限：2027/06/01 12:00", RECEIVED)).toBeNull();
    expect(codeExpiresAt("", "パスワードの有効期限：2027/03/12 10:00", RECEIVED)).toBeNull();
    expect(codeExpiresAt("", "有効期限：25:00", RECEIVED)).toBeNull();
  });

  it("reads a weekday after the date and a colon before a line break", () => {
    expect(codeExpiresAt("", "有効期限：2026年12月11日(金) 12:10", RECEIVED)).toBe(after(10));
    expect(codeExpiresAt("", "有効期限：\n2026/12/11 12:20", RECEIVED)).toBe(after(20));
  });

  it("reads the earliest when the text states several", () => {
    expect(
      codeExpiresAt(
        "",
        "認証コードの有効期限は15分です。\nThe code is valid for 10 minutes.",
        RECEIVED,
      ),
    ).toBe(after(10));
  });

  it("reads nothing from sentences about something else or another period", () => {
    for (const text of [
      "Your verification code: 482913",
      "お送りしましたワンタイムパスワードは、一定時間経過後、無効となります",
      "This link expires in 10 minutes.",
      "クーポンは24時間有効です。",
      "24時間以内に発送します。",
      "チャットボットが24時間自動応答で回答いたします。",
      "営業時間：10:00-18:00",
      "If it expires, request a new one within 24 hours.",
      "最初の操作から30分以内に入力が完了しない場合、認証コードは無効になります。",
      "Offer valid for 24 hours.",
      "受付時間 9:00-18:00",
      "18時30分に有効になります",
      "Our support team works for 24 hours a day.",
      "お問い合わせ窓口は24時間以内に回答します。",
    ])
      expect(codeExpiresAt("", `482913\n${text}`, RECEIVED), text).toBeNull();
  });

  it("reads the subject too, and only the start of the text", () => {
    expect(codeExpiresAt("Code 482913 (valid for 5 minutes)", "Hello", RECEIVED)).toBe(after(5));
    expect(codeExpiresAt("", `${"x ".repeat(5000)}It expires in 10 minutes.`, RECEIVED)).toBeNull();
  });
});

describe("code view", () => {
  const code = { value: "482913", display: "482-913" };
  const received = new Date(RECEIVED).toISOString();

  it("shows a code until it expires, then 12 hours as expired, then not", () => {
    expect(codeView(code, after(10), true, received, after(9))).toEqual({
      value: "482913",
      display: "482-913",
      expires_at: new Date(after(10)).toISOString(),
      stated: true,
      expired: false,
    });
    expect(codeView(code, after(10), true, received, after(10))).toMatchObject({ expired: true });
    expect(codeView(code, after(10), true, received, after(10 + 12 * 60) - 1)).toMatchObject({
      expired: true,
    });
    expect(codeView(code, after(10), true, received, after(10 + 12 * 60))).toBeNull();
  });

  it("takes receipt plus 30 minutes for a row stored before expiry was read", () => {
    expect(codeView(code, null, false, received, after(29))).toMatchObject({
      expires_at: new Date(after(30)).toISOString(),
      stated: false,
      expired: false,
    });
    expect(codeView(code, null, true, received, after(30))).toMatchObject({
      stated: false,
      expired: true,
    });
    expect(codeView(code, null, false, null, after(1))).toBeNull();
    expect(codeView(null, after(10), true, received, after(1))).toBeNull();
  });
});
