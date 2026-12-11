import { describe, expect, it } from "vitest";
import { htmlAnchors, textLinks } from "../src/link-extraction.ts";
import { ACTION_STEMS } from "../src/link-policy.ts";
import {
  extractSignInLinks,
  SIGN_IN_EXCLUSION_STEMS,
  SIGN_IN_LINK_LIMITS,
} from "../src/sign-in-link.ts";

// Synthetic senders and tokens only.
const token = "a1".repeat(10);
const otherToken = "b2".repeat(10);
const html = (body: string) => extractSignInLinks("Sign in to Example", { text: null, html: body });
const text = (body: string, subject = "Your login link") =>
  extractSignInLinks(subject, { text: body, html: null });

describe("anchor text and text-line labels", () => {
  it("reads an anchor's visible text without tags, references or extra space", () => {
    expect([
      ...htmlAnchors(
        '<p><a href="https://a.example.com/x?t=1&amp;u=2"> <b>Sign&nbsp;in</b>\n<!-- c --> now </a>' +
          '<area href="https://a.example.com/map" alt="Log in"><a href="https://a.example.com/y">',
      ),
    ]).toEqual([
      { href: "https://a.example.com/x?t=1&u=2", label: "Sign in now" },
      { href: "https://a.example.com/map", label: "Log in" },
      // No end tag within reach: no label.
      { href: "https://a.example.com/y", label: "" },
    ]);
  });
  it("does not end an anchor at an element whose name starts with a", () => {
    expect([...htmlAnchors('<a href="https://a.example.com/">x<abbr>y</abbr>z</a>')]).toEqual([
      { href: "https://a.example.com/", label: "x y z" },
    ]);
  });
  it("gives a text URL its line and the nearest non-empty line before it", () => {
    expect([...textLinks("Log in:\n\nhttps://a.example.com/l (valid 10 minutes)\n")]).toEqual([
      { href: "https://a.example.com/l", line: "  (valid 10 minutes)", previous: "Log in:" },
    ]);
  });
});

describe("sign-in links (ADR 0014)", () => {
  it("offers a magic link labelled as a sign-in, with its host", () => {
    expect(
      html(`<a href="https://app.example.com/auth?token=${token}#x">Sign in to Example</a>`),
    ).toEqual([{ url: `https://app.example.com/auth?token=${token}`, host: "app.example.com" }]);
  });
  it.each([
    `https://app.example.com/login/${token}`,
    `https://app.example.com/magic_links/redirect?token=${token}`,
    `https://team.example.com/cdn-cgi/access/callback?nonce=${token}`,
    `https://app.example.com/signin/otp?token=${token}`,
  ])("offers an unlabelled link whose path names a sign-in endpoint: %s", (url) => {
    expect(html(`<a href="${url}"><img src="https://cdn.example.com/b.png"></a>`)).toEqual([
      { url, host: new URL(url).hostname },
    ]);
  });
  it("offers a text URL whose previous line is the sign-in label, in Japanese too", () => {
    expect(
      text(`ログインはこちら\nhttps://app.example.com/a/${token}\n`, "ログインリンクのお知らせ"),
    ).toEqual([{ url: `https://app.example.com/a/${token}`, host: "app.example.com" }]);
  });
  it("offers nothing without sign-in or code wording in the subject", () => {
    expect(
      extractSignInLinks("Weekly digest", {
        text: null,
        html: `<a href="https://app.example.com/login/${token}">Sign in</a>`,
      }),
    ).toEqual([]);
  });
  it.each([
    ["a link without a token", "https://app.example.com/login"],
    ["a short token", "https://app.example.com/login/Ab12Cd34"],
    ["a token of letters only", "https://app.example.com/login/abcdefghijklmnopqrstu"],
    ["a token only in the fragment", `https://app.example.com/login#${token}`],
    ["plain http", `http://app.example.com/login/${token}`],
    ["a port", `https://app.example.com:8443/login/${token}`],
    ["a private address", `https://10.0.0.1/login/${token}`],
    ["a single-label host", `https://intranet/login/${token}`],
    ["an overlong URL", `https://app.example.com/login/${token}?p=${"a".repeat(2048)}`],
  ])("refuses %s", (_label, url) => {
    expect(html(`<a href="${url}">Sign in</a>`)).toEqual([]);
  });
  it("needs a sign-in label or path segment besides the token", () => {
    expect(html(`<a href="https://app.example.com/view/${token}">Open the app</a>`)).toEqual([]);
    // "Sign in" inside a longer label is not the whole phrase.
    expect(
      html(`<a href="https://app.example.com/view/${token}">Did you just sign in? Read more</a>`),
    ).toEqual([]);
  });
  it.each([
    // A "this wasn't me" reset link beside a sign-in code.
    [`https://app.example.com/login/${token}`, "This wasn't me"],
    [`https://app.example.com/login/${token}`, "Not you?"],
    // An account-freeze link in a sign-in confirmation mail.
    [`https://bank.example.com/AccountFrozenNoLogin?token=${token}`, "ログイン"],
    // An approve-this-sign-in link.
    [`https://app.example.com/login/approve?request=${token}`, "Sign in"],
    [`https://app.example.com/device?request=${token}`, "Approve sign-in"],
    [`https://app.example.com/login/${token}?next=%252Fsettings`, "Sign in"],
    [`https://app.example.com/login/${token}`, "ログアウト"],
    [`https://app.example.com/ログイン/${token}?理由=身に覚えがない`, "Sign in"],
    [`https://app.example.com/login/${token}?action=un-subscribe`, "Sign in"],
    [`https://app.example.com/password/reset/${token}`, "Log in"],
  ])("refuses %s labelled %j", (url, label) => {
    expect(html(`<a href="${url}">${label}</a>`)).toEqual([]);
  });
  it("ignores exclusion stems that a random token spells by chance", () => {
    const lucky = "a1helpXXlock9resetZZ";
    expect(html(`<a href="https://app.example.com/login/${lucky}">Sign in</a>`)).toEqual([
      { url: `https://app.example.com/login/${lucky}`, host: "app.example.com" },
    ]);
  });
  it("refuses a text URL whose line or previous line has an exclusion word", () => {
    expect(
      text(`If this wasn't you, ignore this.\nhttps://app.example.com/login/${token}`),
    ).toEqual([]);
    expect(text(`Sign in: https://app.example.com/login/${token} or report it`)).toEqual([]);
  });
  it("keeps at most three distinct links, HTML first, then text, in document order", () => {
    const links = [token, otherToken, `${token}x1`, `${token}x2`].map(
      (value) => `https://app.example.com/login/${value}`,
    );
    const result = extractSignInLinks("Sign-in code", {
      html: `<a href="${links[0]}">Sign in</a><a href="${links[0]}">Sign in</a><a href="${links[1]}">Log in</a>`,
      text: `Log in\n${links[2]}\n${links[3]}`,
    });
    expect(result.map((link) => link.url)).toEqual(links.slice(0, SIGN_IN_LINK_LIMITS.links));
  });
  it("excludes every stem of the link policy's action list", () => {
    for (const stem of ACTION_STEMS) expect(SIGN_IN_EXCLUSION_STEMS).toContain(stem);
  });
});
