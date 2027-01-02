import { EXPIRY_LIMITS } from "../src/extraction/expiry.ts";
import { describe, expect, it } from "vitest";
import { linkLifetimeMinutes } from "../src/extraction/link-expiry.ts";

describe("sign-in link lifetime", () => {
  it.each([
    ["This link expires in 10 minutes.", 10],
    ["This link will expire in 1 hour.", 60],
    ["The link is valid for 15 mins and can be used once.", 15],
    ["The link is only valid for the next 30 minutes", 30],
    ["Link expires after two hours", 120],
    ["This sign-in link works for an hour", 60],
    ["このリンクの有効期限は30分です。", 30],
    ["URLの有効期限：発行から２４時間", EXPIRY_LIMITS.longestMinutes],
    ["URLは60分以内にアクセスしてください。", 60],
    ["このURLは10分で無効になります。", 10],
    ["このリンクは、30分間有効です。", 30],
    ["This link expires in 10 minutes, so if it fails, request a new one.", 10],
    ["The link will only work for 10 minutes.", 10],
    ["このリンクは10分後に使えなくなります。", 10],
    ["このリンクには30分間の有効期限があります。", 30],
  ])("reads %j as %i minutes", (text, expected) => {
    expect(linkLifetimeMinutes(`Sign in to Example\n${text}\nThanks`)).toBe(expected);
  });
  it("takes the shortest of several and caps at 24 hours", () => {
    expect(
      linkLifetimeMinutes("The link is valid for 1 hour. This link expires in 10 minutes."),
    ).toBe(10);
    expect(linkLifetimeMinutes("This link is valid for 72 hours.")).toBe(
      EXPIRY_LIMITS.longestMinutes,
    );
  });
  it.each([
    "Sign in to Example. If you didn't request this email, you can safely ignore it.",
    "Your subscription expires on 2027-01-01.",
    "Valid. Check back in 10 minutes.",
    "Expires in 0 minutes",
    "Delivered in 5 minutes",
    "Offer valid for 24 hours. Use the link below.",
    "クーポンは24時間有効です。\nリンクからどうぞ",
    "24時間以内に発送します。",
    "Your session stays active for 2 hours.",
    "This code works for one hour.",
    "It is only valid for the next 30 minutes",
    "This link is valid once and keeps you signed in for 24 hours.",
    "If the link expires, you can request a new one within 24 hours.",
    "リンクの有効期限が切れた場合は、24時間以内に再発行してください。",
  ])("reads no lifetime from %j", (text) => {
    expect(linkLifetimeMinutes(text)).toBeNull();
  });
  it("does not read a time of day as a lifetime", () => {
    expect(linkLifetimeMinutes("このURLの有効期限は2026年12月11日18時30分です。")).toBeNull();
    expect(linkLifetimeMinutes("このURLの有効期限は18:30分まで")).toBeNull();
    expect(linkLifetimeMinutes("有効期限 12月11日 18時 30分 (このリンク)")).toBeNull();
  });
  it("reads only the start of a long mail", () => {
    expect(linkLifetimeMinutes(`${"x ".repeat(5000)}This link expires in 10 minutes.`)).toBeNull();
  });
});
