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

const anchorLabels = (body: string) =>
  [...htmlAnchors(body)].map((anchor) => ({ href: anchor.href, labels: anchor.labels() }));

describe("anchor text and text-line labels", () => {
  it("reads an anchor's text, image alts and label attributes, with references decoded", () => {
    expect(
      anchorLabels(
        '<p><a title="Go" href="https://a.example.com/x?t=1&amp;u=2"> <b>Sign&nbsp;in</b>\n<!-- c --> now&rsquo;s </a>' +
          '<area href="https://a.example.com/map" alt="Log in">' +
          '<a aria-label="Open &#x41;pp" href="https://a.example.com/i"><img src=x alt=\'Wasn&rsquo;t me\'></a>',
      ),
    ).toEqual([
      { href: "https://a.example.com/x?t=1&u=2", labels: ["Sign in nows", "Go"] },
      { href: "https://a.example.com/map", labels: ["Log in"] },
      { href: "https://a.example.com/i", labels: ["Open App", "Wasnt me"] },
    ]);
  });
  it("does not end an anchor at an element whose name starts with a", () => {
    expect(anchorLabels('<a href="https://a.example.com/">x<abbr>y</abbr>z</a>')).toEqual([
      { href: "https://a.example.com/", labels: ["x y z"] },
    ]);
  });
  it.each([
    ["no end tag", '<a href="https://a.example.com/">Sign in'],
    ["an end tag out of reach", `<a href="https://a.example.com/">${"x".repeat(4100)}</a>`],
    ["an end tag inside an attribute", '<a href="https://a.example.com/"><span title="</a>">x</a>'],
    [
      "an overlong label attribute",
      `<area href="https://a.example.com/" alt="${"x".repeat(4100)}">`,
    ],
  ])("cannot read the labels of an anchor with %s", (_label, body) => {
    expect(anchorLabels(body)[0]!.labels).toBeNull();
  });
  it("skips an end tag inside a comment", () => {
    expect(anchorLabels('<a href="https://a.example.com/"><!-- </a> -->Sign in</a>')).toEqual([
      { href: "https://a.example.com/", labels: ["Sign in"] },
    ]);
  });
  it("gives a text URL its line and the two nearest non-empty lines before it", () => {
    expect(
      [...textLinks("One\nTwo\n\nLog in:\n\nhttps://a.example.com/l (valid 10 minutes)\n")].map(
        (link) => ({ href: link.href, labels: link.labels() }),
      ),
    ).toEqual([
      {
        href: "https://a.example.com/l",
        labels: ["  (valid 10 minutes)", "Log in:", "Two"],
      },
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
  it.each([
    `https://app.example.com/login/凍結/${token}`,
    `https://app.example.com/login/%E3%83%91%E3%82%B9%E3%83%AF%E3%83%BC%E3%83%89/${token}`,
    `https://app.example.com/login/ｒｅｓｅｔ/${token}`,
    `https://app.example.com/login/reset-password-v2/${token}`,
    "https://app.example.com/login/deny-a1b2c3d4e5f6a7b8",
    `https://app.example.com/login?action=revoke_${token}`,
    `https://app.example.com/login/${token}?next=%2Faccount%2Fdelete%2F12345`,
    `https://app.example.com/login/${token}?next=/settings/sessions/revoke-all1`,
  ])("refuses an exclusion word beside or glued to a token: %s", (url) => {
    expect(html(`<a href="${url}">Sign in</a>`)).toEqual([]);
  });
  it.each([
    "This wasn&rsquo;t me",
    "Wasn&rsquo;t you?",
    "Un&shy;subscribe",
    "Yes, it was me",
    "Sign in to trust this browser",
    "Didn't try to sign in?",
  ])("refuses a link labelled %j", (label) => {
    expect(html(`<a href="https://app.example.com/login/${token}">${label}</a>`)).toEqual([]);
  });
  it.each([
    `<a href="https://app.example.com/login/${token}"><img src=x alt="This wasn't me"></a>`,
    `<a aria-label="Deny this sign-in" href="https://app.example.com/login/${token}"><img src=x></a>`,
    `<a href="https://app.example.com/login/${token}"><span style="${"x".repeat(4100)}">This wasn't me</span></a>`,
    `<a href="https://app.example.com/login/${token}"><!-- </a> -->This wasn't me</a>`,
    `<a href="https://app.example.com/login/${token}"><span title="</a>">This wasn't me</a>`,
  ])("refuses a link whose label hides an exclusion or cannot be read: %s", (body) => {
    expect(html(body)).toEqual([]);
  });
  it.each(["本人確認する", "招待に参加する"])("refuses a Japanese label %j", (label) => {
    expect(
      extractSignInLinks("ログイン", {
        text: null,
        html: `<a href="https://app.example.com/login/${token}">${label}</a>`,
      }),
    ).toEqual([]);
  });
  it("reports the host without a trailing dot", () => {
    expect(html(`<a href="https://app.example.com./login/${token}">Sign in</a>`)).toEqual([
      { url: `https://app.example.com./login/${token}`, host: "app.example.com" },
    ]);
  });
  it("stays fast on hostile input", () => {
    const started = performance.now();
    extractSignInLinks("Sign in", {
      text: `Sign in https://app.example.com/login/${token} ${".".repeat(100_000)}x\n${`https://app.example.com/v/${token} `.repeat(10_000)}`,
      html:
        `<area href="https://app.example.com/login/${token}" alt="a${"-".repeat(100_000)}x">` +
        `<a href=https://x.example.com/>${"<".repeat(4000)}</a>`.repeat(250) +
        `<a href="https://app.example.com/v/${token}">a${".".repeat(4000)}x</a>`.repeat(250),
    });
    expect(performance.now() - started).toBeLessThan(2000);
  });
  it("refuses a text URL whose line or two previous lines have an exclusion word", () => {
    expect(
      text(`If this wasn't you, ignore this.\nhttps://app.example.com/login/${token}`),
    ).toEqual([]);
    expect(
      text(
        `Didn't request this? Click below\nand we will stop the sign-in.\nhttps://app.example.com/login/${token}`,
      ),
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
  it("refuses every stem of the link policy's action list in a path", () => {
    for (const stem of ACTION_STEMS)
      expect(html(`<a href="https://app.example.com/login/${stem}/${token}">Sign in</a>`)).toEqual(
        [],
      );
    expect(SIGN_IN_EXCLUSION_STEMS).toEqual(expect.arrayContaining([...ACTION_STEMS]));
  });
});
