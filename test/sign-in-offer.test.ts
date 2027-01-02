import { describe, expect, it, vi } from "vitest";
import { signInFields } from "../src/routing/sign-in-offer.ts";
import type { SignInSource } from "../src/routing/sign-in-offer.ts";
import { readSignIn } from "../src/extraction/sign-in-reading.ts";
import type { SignInMessage } from "../src/extraction/sign-in-reading.ts";

// Synthetic values only. The sender check itself is tested in dkim.test.ts and through
// the owner offer in routing-dispatch.test.ts; here `original` returns nothing.

const signInHtml =
  '<p>Use the button below to finish signing in.</p><p><a href="https://example.com/login?token=a1b2a1b2a1b2a1b2">Sign in</a></p>';

function message(
  channel: SignInSource["channel"],
  body: Pick<SignInMessage, "text" | "html" | "complete"> | null,
  subject = "Sign in to Example",
) {
  const original = vi.fn(async () => null);
  const read = vi.fn(async () => body && readSignIn({ channel, subject, ...body }));
  const source: SignInSource = { channel, reading: read, original };
  return { source, original, read };
}

const mail = message.bind(null, "mail");

describe("signInFields", () => {
  it("offers a code without reading the original when authenticatedDomain is not granted", async () => {
    const { source, original } = mail({
      text: "Your verification code is 482913.",
      html: null,
      complete: true,
    });
    await expect(
      signInFields(source, { signIn: true, authenticatedDomain: false }),
    ).resolves.toEqual({ signIn: { codes: [{ value: "482913", display: "482913" }], links: [] } });
    expect(original).not.toHaveBeenCalled();
  });

  it("checks no signature for a mail with neither a code nor a sign-in link", async () => {
    const { source, original } = mail(
      { text: "Synthetic newsletter.", html: null, complete: true },
      "Synthetic news",
    );
    await expect(
      signInFields(source, { signIn: true, authenticatedDomain: true }),
    ).resolves.toBeNull();
    expect(original).not.toHaveBeenCalled();
  });

  it("drops links when the domain is not verified, and offers nothing without a code", async () => {
    const { source, original } = mail({ text: null, html: signInHtml, complete: true });
    await expect(
      signInFields(source, { signIn: true, authenticatedDomain: true }),
    ).resolves.toBeNull();
    expect(original).toHaveBeenCalledOnce();
  });

  it("reads no link from a part that was cut", async () => {
    const { source, original } = mail({ text: null, html: signInHtml, complete: false });
    await expect(
      signInFields(source, { signIn: true, authenticatedDomain: true }),
    ).resolves.toBeNull();
    expect(original).not.toHaveBeenCalled();
  });

  it.each(["Sign in to Example", "Your Example verification code"])(
    "offers nothing when the body cannot be read, with the subject %s",
    async (subject) => {
      const { source } = mail(null, subject);
      await expect(
        signInFields(source, { signIn: true, authenticatedDomain: false }),
      ).resolves.toBeNull();
    },
  );

  it("offers empty lists and checks the sender when only the subject names a code", async () => {
    const { source, original } = mail(
      {
        text: null,
        html: '<p>画像の数字を入力してください。</p><img src="https://example.com/otp.png">',
        complete: true,
      },
      "【サンプル航空】ワンタイムパスワードのお知らせ",
    );
    await expect(
      signInFields(source, { signIn: true, authenticatedDomain: true }),
    ).resolves.toEqual({ signIn: { codes: [], links: [] }, authenticatedDomain: null });
    expect(original).toHaveBeenCalledOnce();
  });

  it("offers empty lists when the sender check drops the links of a mail whose subject names a code", async () => {
    const { source } = mail(
      { text: null, html: signInHtml, complete: true },
      "Your Example sign-in code",
    );
    await expect(
      signInFields(source, { signIn: true, authenticatedDomain: true }),
    ).resolves.toEqual({ signIn: { codes: [], links: [] }, authenticatedDomain: null });
  });

  it("does not count a code word in the body alone", async () => {
    const { source } = mail(
      { text: "ワンタイムパスワードによる認証に成功しました。", html: null, complete: true },
      "サインオン認証成功のお知らせ",
    );
    await expect(
      signInFields(source, { signIn: true, authenticatedDomain: false }),
    ).resolves.toBeNull();
  });

  it("gives an owner granted authenticatedDomain alone the domain, without reading the body", async () => {
    const { source, read, original } = mail({ text: "x", html: null, complete: true });
    await expect(
      signInFields(source, { signIn: false, authenticatedDomain: true }),
    ).resolves.toEqual({ authenticatedDomain: null });
    expect(read).not.toHaveBeenCalled();
    expect(original).toHaveBeenCalledOnce();
  });

  it("uses the transaction pattern for SMS only and only with the signIn grant", async () => {
    const digits = "09".repeat(3);
    const body = {
      text: `パスワード：${digits}\nご利用金額：0円\n加盟店：サンプル商店`,
      html: null,
      complete: true,
    };
    const { source: sms, read } = message("sms", body, "");
    await expect(signInFields(sms, { signIn: false, authenticatedDomain: false })).resolves.toEqual(
      {},
    );
    expect(read).not.toHaveBeenCalled();
    const granted = { signIn: true, authenticatedDomain: false };
    await expect(signInFields(mail(body, "").source, granted)).resolves.toBeNull();
    await expect(signInFields(sms, granted)).resolves.toEqual({
      signIn: { codes: [{ value: digits, display: digits }], links: [] },
    });
  });

  it("offers empty lists to an owner whose match chose the message itself", async () => {
    const granted = { signIn: true, authenticatedDomain: false, chosen: true };
    const notice = { text: "Synthetic card notice.", html: null, complete: true };
    await expect(signInFields(mail(notice).source, granted)).resolves.toEqual({
      signIn: { codes: [], links: [] },
    });
    // A body that cannot be read says nothing about a code.
    await expect(signInFields(mail(null).source, granted)).resolves.toBeNull();
  });

  it("offers nothing for a mail with neither a text nor an HTML part, whatever the subject", async () => {
    const { source } = mail(
      { text: null, html: null, complete: true },
      "Your Example verification code",
    );
    await expect(
      signInFields(source, { signIn: true, authenticatedDomain: true }),
    ).resolves.toBeNull();
  });

  it("offers no SMS that names a code without one", async () => {
    // An SMS has no subject; the channel alone must decide.
    const { source } = message(
      "sms",
      { text: "ワンタイムパスワードのお知らせ", html: null, complete: true },
      "Your Example verification code",
    );
    await expect(
      signInFields(source, { signIn: true, authenticatedDomain: true }),
    ).resolves.toBeNull();
  });

  it("gives an SMS a code and a null domain, and never reads a link from it", async () => {
    const { source, original } = message(
      "sms",
      {
        text: "Your verification code is 482913. https://example.com/login?token=a1b2a1b2a1b2a1b2",
        html: null,
        complete: true,
      },
      "",
    );
    await expect(
      signInFields(source, { signIn: true, authenticatedDomain: true }),
    ).resolves.toEqual({
      authenticatedDomain: null,
      signIn: { codes: [{ value: "482913", display: "482913" }], links: [] },
    });
    expect(original).not.toHaveBeenCalled();
  });
});
