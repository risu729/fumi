import { describe, expect, it } from "vitest";
import { htmlAnchors, textLinks } from "../src/extraction/link-extraction.ts";
import { ACTION_STEMS } from "../src/extraction/link-policy.ts";
import {
  readSignInLinks,
  SIGN_IN_ACTION_STEMS,
  SIGN_IN_LINK_LIMITS,
} from "../src/extraction/sign-in-link.ts";

/** The links that owners and the mail list get. */
const extractSignInLinks = (...message: Parameters<typeof readSignInLinks>) =>
  readSignInLinks(...message).links;

// Synthetic senders and tokens only.
const token = "a1".repeat(10);
const otherToken = "b2".repeat(10);
const html = (body: string) => extractSignInLinks("Sign in to Example", { text: null, html: body });
const text = (body: string, subject = "Your login link") =>
  extractSignInLinks(subject, { text: body, html: null });

const anchorLabels = (body: string) =>
  [...htmlAnchors(body)].map((anchor) => ({
    href: anchor.href,
    labels: anchor.labels()?.own ?? null,
  }));

describe("anchor text and text-line labels", () => {
  it("reads an anchor's text, image alts and label attributes, with references decoded", () => {
    expect(
      anchorLabels(
        '<p><a title="Go" href="https://a.example.com/x?t=1&amp;u=2"> <b>Sign&nbsp;in</b>\n<!-- c --> now&rsquo;s </a>' +
          '<area href="https://a.example.com/map" alt="Log in">' +
          '<a aria-label="Open &#x41;pp" href="https://a.example.com/i"><img src=x alt=\'Wasn&rsquo;t me\'></a>',
      ),
    ).toEqual([
      { href: "https://a.example.com/x?t=1&u=2", labels: ["Sign in now&rsquo;s", "Go"] },
      { href: "https://a.example.com/map", labels: ["Log in"] },
      { href: "https://a.example.com/i", labels: ["Open App", "Wasn&rsquo;t me"] },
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
    [
      "a title element inside",
      '<a href="https://a.example.com/"><svg><title>Lock</title></svg></a>',
    ],
    [
      "an overlong label attribute",
      `<area href="https://a.example.com/" alt="${"x".repeat(4100)}">`,
    ],
  ])("cannot read the labels of an anchor with %s", (_label, body) => {
    expect(anchorLabels(body)[0]!.labels).toBeNull();
  });
  it("reads past an end tag inside an attribute value", () => {
    expect(
      anchorLabels('<a href="https://a.example.com/"><span title="x></a>">Freeze</span></a>'),
    ).toEqual([{ href: "https://a.example.com/", labels: ["Freeze", "x></a>"] }]);
  });
  it("keeps an ampersand without a semicolon", () => {
    expect(anchorLabels('<a href="https://a.example.com/">Secure&lock</a>')[0]!.labels).toEqual([
      "Secure&lock",
    ]);
  });
  it("skips an end tag inside a comment", () => {
    expect(anchorLabels('<a href="https://a.example.com/"><!-- </a> -->Sign in</a>')).toEqual([
      { href: "https://a.example.com/", labels: ["Sign in"] },
    ]);
  });
  it("gives an anchor the text around it and its image names", () => {
    expect(
      [
        ...htmlAnchors(
          `<style>${"y".repeat(3000)}</style><p style="${"z".repeat(3000)}">Hello,<br>to continue, ` +
            '<a href="https://a.example.com/">click <img src="/i/b%20x.png?v=1">here</a> now ' +
            "<b>please</b>. Thanks</p><p>Bye</p>",
        ),
      ].map((anchor) => anchor.labels()),
    ).toEqual([
      {
        own: ["click here"],
        images: ["b%20x.png"],
        before: "Hello, to continue,",
        after: "now please . Thanks",
      },
    ]);
  });
  it("keeps the last 200 characters of text before an anchor, past long markup", () => {
    const body = `<p>Freeze ${"blah ".repeat(420)}</p><table${' style="x"'.repeat(500)}><tr><td><a href="https://a.example.com/">Sign in</a>`;
    const before = [...htmlAnchors(body)][0]!.labels()!.before;
    expect(before.length).toBeLessThanOrEqual(200);
    expect(before.length).toBeGreaterThan(190);
    expect(before.endsWith("blah")).toBe(true);
  });
  it("gives a text URL its line, the two non-empty lines before it and the one after", () => {
    expect(
      [
        ...textLinks(
          "One\nTwo\n\nLog in:\n\nhttps://a.example.com/l (valid 10 minutes)\n\nBye\nEnd",
        ),
      ].map((link) => ({ href: link.href, labels: link.labels() })),
    ).toEqual([
      {
        href: "https://a.example.com/l",
        labels: { own: "  (valid 10 minutes)", before: ["Log in:", "Two"], after: ["Bye"] },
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
  ])("offers a sign-in link by its label, not by its path: %s", (url) => {
    expect(
      html(`<a href="${url}"><img src="https://cdn.example.com/b.png" alt="Log in"></a>`),
    ).toEqual([{ url, host: new URL(url).hostname }]);
    expect(html(`<a href="${url}"><img src="https://cdn.example.com/b.png"></a>`)).toEqual([]);
    expect(html(`<a href="${url}">Click here</a>`)).toEqual([]);
  });
  it("offers a text URL whose line is a sign-in phrase, in Japanese too", () => {
    expect(
      text(`ログインはこちら：https://app.example.com/a/${token}\n`, "ログインリンクのお知らせ"),
    ).toEqual([{ url: `https://app.example.com/a/${token}`, host: "app.example.com" }]);
    expect(
      text(`ログインはこちら\nhttps://app.example.com/a/${token}\n`, "ログインリンクのお知らせ"),
    ).toEqual([]);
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
    ["a fragment token of letters only", "https://app.example.com/login#abcdefghijklmnopqrstu"],
    ["plain http", `http://app.example.com/login/${token}`],
    ["a port", `https://app.example.com:8443/login/${token}`],
    ["a private address", `https://10.0.0.1/login/${token}`],
    ["a single-label host", `https://intranet/login/${token}`],
    ["an overlong URL", `https://app.example.com/login/${token}?p=${"a".repeat(2048)}`],
  ])("refuses %s", (_label, url) => {
    expect(html(`<a href="${url}">Sign in</a>`)).toEqual([]);
  });
  it("keeps a fragment that holds the only token, and reads it for exclusion words", () => {
    // As claude.ai's magic links: `/magic-link#<32 hex>:<20 hex>`.
    const url = `https://app.example.com/magic-link#${token}:${otherToken}`;
    expect(html(`<a href="${url}">Sign in</a>`)).toEqual([{ url, host: "app.example.com" }]);
    expect(
      html(`<a href="https://app.example.com/magic-link?client=web#${token}">Sign in</a>`),
    ).toEqual([
      { url: `https://app.example.com/magic-link?client=web#${token}`, host: "app.example.com" },
    ]);
    expect(html(`<a href="https://app.example.com/magic-link#deny-${token}">Sign in</a>`)).toEqual(
      [],
    );
    // A token in the path or query: the fragment is dropped, as before.
    expect(html(`<a href="https://app.example.com/l/${token}#${otherToken}">Sign in</a>`)).toEqual([
      { url: `https://app.example.com/l/${token}`, host: "app.example.com" },
    ]);
    // Another occurrence of the same path refuses it, whatever its fragment.
    expect(
      html(
        `<a href="${url}">Sign in</a><a href="https://app.example.com/magic-link#${otherToken}">Not me</a>`,
      ),
    ).toEqual([]);
    // So does one without a token: it shares the key.
    for (const other of ["", "#x"])
      expect(
        html(
          `<a href="${url}">Sign in</a><a href="https://app.example.com/magic-link${other}">This wasn't me</a>`,
        ),
      ).toEqual([]);
    expect(
      extractSignInLinks("Sign in", {
        html: `<a href="${url}">Sign in</a>`,
        text: "Not you? https://app.example.com/magic-link",
      }),
    ).toEqual([]);
    // Only the URL as written: `##<token>` would be offered as `#<token>`.
    expect(html(`<a href="https://app.example.com/magic-link##${token}">Sign in</a>`)).toEqual([]);
  });
  it("needs a sign-in label besides the token", () => {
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
    `<a href="https://app.example.com/login/${token}"><span title="x></a>">Freeze account</span></a>`,
    `<a href="https://app.example.com/login/${token}"><style>/*</a>*/</style>Freeze account</a>`,
    `<a href="https://app.example.com/login/${token}"><img src=x title="Lock account"></a>`,
    `<a href="https://app.example.com/login/${token}"><svg><title>Lock account</title></svg></a>`,
    `<a href="https://app.example.com/login/${token}">This w&#x301;asn't me</a>`,
    `<a href="https://app.example.com/login/${token}">&#x202E;em t'nsaw sihT</a>`,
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
  it.each([
    "This isn&rsquo;t me",
    "Not my account",
    "Yes, that was me",
    "I don't recognize this",
    "End all sessions",
    "Open the app",
    "私ではありません",
    "はい、私です",
  ])("refuses a link whose label is neither a sign-in phrase nor neutral: %j", (label) => {
    expect(html(`<a href="https://app.example.com/login/${token}">${label}</a>`)).toEqual([]);
  });
  it.each([
    "Click here",
    "Continue to Example",
    "こちら",
    `https://app.example.com/login/${token}`,
    '<img src="https://cdn.example.com/button.png">',
  ])("refuses a link whose only label is neutral: %j", (label) => {
    expect(html(`<a href="https://app.example.com/login/${token}">${label}</a>`)).toEqual([]);
  });
  it.each(["Continue to Example", "Continue", `https://app.example.com/login/${token}`])(
    "offers a sign-in phrase beside the neutral label %j",
    (label) => {
      expect(
        html(`<a title="${label}" href="https://app.example.com/login/${token}">Sign in</a>`),
      ).toHaveLength(1);
    },
  );
  it("refuses a text URL beside an exclusion word on its line or the lines around it", () => {
    const url = `https://app.example.com/login/${token}`;
    expect(
      text(`Hello,\nUse the link below to sign in.\nSign in: ${url}\nIt expires soon.`),
    ).toHaveLength(1);
    expect(text(`If this wasn't you, ignore this mail.\nSign in: ${url}`)).toEqual([]);
    expect(
      text(`本人確認のため、以下からログインしてください。\nログイン ${url}`, "ログイン"),
    ).toEqual([]);
    expect(text(`Sign in: ${url}\nUse the link above to lock your account.`)).toEqual([]);
    expect(text(`Sign in: ${url} or report it`)).toEqual([]);
  });
  it("offers a URL when one occurrence qualifies and none is excluded", () => {
    const url = `https://accounts.example.com/login/${token}`;
    expect(html(`<a href="${url}">Let me in</a><p>Or: <a href="${url}">Sign in</a>`)).toEqual([
      { url, host: "accounts.example.com" },
    ]);
    expect(html(`<a href="${url}">Sign in</a><a href="${url}">Lock my account</a>`)).toEqual([]);
  });
  it("reads only a text URL's own line as its label", () => {
    const url = `https://app.example.com/a/${token}`;
    expect(text(`${url}\nLog in`)).toEqual([]);
    expect(text(`Log in\n${url}`)).toEqual([]);
    expect(text(`Log in: ${url}`)).toHaveLength(1);
  });
  it("decides a URL that is also an HTML hyperlink by the hyperlink only", () => {
    const url = `https://app.example.com/login/${token}`;
    expect(
      extractSignInLinks("Sign in", {
        html: `<a href="${url}">Freeze account</a>`,
        text: `Log in:\n${url}`,
      }),
    ).toEqual([]);
  });
  it("keeps at most three distinct links, HTML first, then text, in document order", () => {
    const links = [token, otherToken, `${token}x1`, `${token}x2`].map(
      (value) => `https://app.example.com/login/${value}`,
    );
    const result = extractSignInLinks("Sign-in code", {
      html: `<a href="${links[0]}">Sign in</a><a href="${links[0]}">Sign in</a><a href="${links[1]}">Log in</a>`,
      text: `Log in: ${links[2]}\nLog in: ${links[3]}`,
    });
    expect(result.map((link) => link.url)).toEqual(links.slice(0, SIGN_IN_LINK_LIMITS.links));
  });
  it("reads a service name in a label only when the subject names it", () => {
    const url = `https://app.example.com/view/${token}`;
    expect(html(`<a href="${url}">Sign in to Example</a>`)).toHaveLength(1);
    expect(html(`<a href="${url}">Sign in to Example now and get a discount</a>`)).toEqual([]);
    expect(html(`<a href="${url}">Log in to approve</a>`)).toEqual([]);
    const login = `https://app.example.com/login/${token}`;
    expect(html(`<a title="Continue to Example" href="${login}">Sign in</a>`)).toHaveLength(1);
    expect(html(`<a title="Continue to the next page" href="${login}">Sign in</a>`)).toEqual([]);
  });
  it("refuses a sign-in phrase beside any other label", () => {
    expect(
      html(`<a title="View details" href="https://app.example.com/login/${token}">Sign in</a>`),
    ).toEqual([]);
  });
  it.each([
    "Accept invitation",
    "Sign in to recover your account",
    "Remember this device",
    "Unlink this device",
    "Log off everywhere",
    "Restore access",
  ])("refuses %j", (label) => {
    expect(
      extractSignInLinks(`${label} (sign in)`, {
        text: null,
        html: `<a href="https://app.example.com/login/${token}">${label}</a>`,
      }),
    ).toEqual([]);
  });
  it("refuses a hyperlink beside an exclusion word in the text around it", () => {
    const url = `https://app.example.com/login/${token}`;
    expect(
      html(
        `<p>Click the button below to sign in.</p><p><a href="${url}">Sign in</a></p>` +
          "<p>This link expires in 15 minutes.</p>",
      ),
    ).toHaveLength(1);
    expect(html(`<p>To freeze your account, <a href="${url}">sign in</a>.</p>`)).toEqual([]);
    expect(html(`<p><a href="${url}">Sign in</a> to reset your password.</p>`)).toEqual([]);
    expect(html(`<p><a href="${url}">Sign in</a> if this wasn&rsquo;t you</p>`)).toEqual([]);
    expect(html(`<p>Fr&shyeeze it: <a href="${url}">sign in</a></p>`)).toEqual([]);
  });
  it.each([
    `<p>If you didn't request this, ignore this mail.</p><p><a href="URL">Sign in</a></p>`,
    `<p><a href="URL">Sign in</a></p><p>If you didn&rsquo;t request this email, you can safely ignore it.</p>`,
    `<p><a href="URL">Sign in</a></p><p>If you did not try to sign in to Example.com, please disregard this email.</p>`,
    `<p>お心当たりがない場合は、このメールを破棄してください。</p><a href="URL">ログイン</a>`,
    `<p>身に覚えのない場合は、お手数ですが本メールを削除してください。</p><a href="URL">ログイン</a>`,
  ])("lets the notice to ignore an unrequested mail stand beside a link: %s", (layout) => {
    const url = `https://app.example.com/login/${token}`;
    expect(html(layout.replace("URL", url))).toEqual([{ url, host: "app.example.com" }]);
  });
  it.each([
    "'",
    String.fromCodePoint(0x2019),
    String.fromCodePoint(0x2018),
    "&rsquo;",
    "&#8217;",
    "&#x2019;",
    "&#39;",
    "&apos;",
  ])("reads the notice with the apostrophe %s", (apostrophe) => {
    const url = `https://app.example.com/login/${token}`;
    expect(
      html(
        `<p><a href="${url}">Sign in</a></p><p>If you didn${apostrophe}t request this email, you can safely ignore it.</p>`,
      ),
    ).toEqual([{ url, host: "app.example.com" }]);
  });
  it('does not read a tablet into "not able to"', () => {
    const url = `https://app.example.com/login/${token}`;
    expect(
      html(
        `<p><a href="${url}">Sign in</a></p><p>If you're not able to click the button, paste the link into the address bar.</p>`,
      ),
    ).toEqual([{ url, host: "app.example.com" }]);
  });
  it("reads a notice wrapped over lines of the text part", () => {
    const url = `https://app.example.com/login/${token}`;
    // Only the nearest line after a text URL is read, so a notice wrapped past it still
    // refuses the link (and its hyperlink): a false refusal, on the safe side.
    expect(
      extractSignInLinks("Sign in to Example", {
        html: `<a href="${url}">Sign in</a>`,
        text: `Sign in: ${url}\n\nIf you didn't request this email, you can safely\nignore it.\n`,
      }),
    ).toEqual([]);
    expect(
      text(`If you didn't request this email,\nyou can safely ignore it.\nSign in: ${url}\n`),
    ).toEqual([{ url, host: "app.example.com" }]);
  });
  it.each([
    "Finish signing in on your TV.",
    "Continue on your smart TV.",
    "Finish signing in on your tablet.",
    "テレビでログインを完了してください。",
  ])("offers no link in a mail about signing in elsewhere: %s", (line) => {
    const url = `https://app.example.com/login/${token}`;
    expect(
      html(
        `<p>${line} If you didn't try to sign in, ignore this email.</p><p><a href="${url}">Sign in</a></p>`,
      ),
    ).toEqual([]);
  });
  it.each([
    `<p>If you didn't request this, reset your password.</p><p><a href="URL">Sign in</a></p>`,
    `<p>If you didn't request this, ignore it and lock your account.</p><a href="URL">Sign in</a>`,
    `<p>If you didn't request this, ignore this. Not you? <a href="URL">Sign in</a></p>`,
    `<p>If you didn't request this, <a href="URL">sign in</a></p>`,
    `<p>If you didn't make this request, contact us.</p><a href="URL">Sign in</a>`,
    `<p>心当たりがない場合は、パスワードを変更してください。</p><a href="URL">ログイン</a>`,
    `<p>If you didn't try to sign in to Reset-Password-Freeze, ignore it.</p><a href="URL">Sign in</a>`,
    `<p>If you didn't try to sign in to this-was-not-me-report, ignore this email.</p><a href="URL">Sign in</a>`,
    `<p>If you didn't try to sign in to パスワードをリセット, ignore it.</p><a href="URL">Sign in</a>`,
    // Look-alike letters with a combining mark, which NFKC would merge into a letter the
    // homoglyph map does not list.
    `<p>Change your pass\u0077\u03bf\u0301rd: <a href="URL">Sign in</a></p>`,
    `<p>Lo\u0441\u043a\u0301 your account: <a href="URL">Sign in</a></p>`,
    `<p>If you didn't request this, ignore it. Rep\u043e\u0308rt it: <a href="URL">Sign in</a></p>`,
  ])("still refuses a link beside any other identity wording: %s", (layout) => {
    expect(html(layout.replace("URL", `https://app.example.com/login/${token}`))).toEqual([]);
  });
  it("offers a secure link mail (subject without a sign-in word)", () => {
    const url = `https://app.example.com/magic-link#${token}:${otherToken}`;
    expect(
      extractSignInLinks("Your secure link to Example is here | 2026-12-12 00:54:27", {
        text: null,
        html:
          "<h1>Sign in to Example</h1><p>Click the button below to finish signing in. This link" +
          ` expires in 10 minutes.</p><table><tr><td><a href="${url}">Sign in</a></td></tr></table>` +
          "<p>If you didn&#39;t request this email, you can safely ignore it.</p>" +
          '<p>Need a hand? Contact <a href="https://example.com/help">Example Support</a>.</p>',
      }),
    ).toEqual([{ url, host: "app.example.com" }]);
  });
  it("lets a text occurrence refuse a hyperlinked URL but not qualify it", () => {
    const url = `https://app.example.com/login/${token}`;
    expect(
      extractSignInLinks("Sign in", {
        html: `<a href="${url}">Sign in</a>`,
        text: `Not you? Lock your account:\n${url}`,
      }),
    ).toEqual([]);
    expect(
      extractSignInLinks("Sign in", {
        html: `<a href="${url}">Open the app</a>`,
        text: `Log in:\n${url}`,
      }),
    ).toEqual([]);
  });
  it("refuses a URL excluded under another spelling", () => {
    expect(
      html(
        `<a href="https://app.example.com/login/${token}">Sign in</a>` +
          `<a href="https://APP.example.com./LOGIN/%${"61"}${token.slice(1)}">Freeze account</a>`,
      ),
    ).toEqual([]);
  });
  it("offers nothing in a mail with more URL occurrences than it examines", () => {
    const filler = Array.from(
      { length: SIGN_IN_LINK_LIMITS.candidates },
      (_, index) => `<a href="https://news.example.com/${index}">Item</a>`,
    ).join("");
    expect(html(`<a href="https://app.example.com/login/${token}">Sign in</a>${filler}`)).toEqual(
      [],
    );
    expect(
      html(`<a href="https://app.example.com/login/${token}">Sign in</a>${filler.slice(60)}`),
    ).toHaveLength(1);
  });
  it("stays fast with many URLs on one line", () => {
    const started = performance.now();
    extractSignInLinks("Sign in", {
      text: `${"x\n".repeat(50_000)}${`https://app.example.com/login/${token} `.repeat(20_000)}`,
      html: null,
    });
    expect(performance.now() - started).toBeLessThan(2000);
  });
  it.each([
    `<p>Not you? <a href="L">Sign in</a></p>`,
    `<p>If this wasn't you, use the button below.</p><a href="L">Sign in</a>`,
    `<p>Don't recognize this sign-in? Let us know below.</p><p><a href="L">Sign in</a></p>`,
    `<p>身に覚えがない場合は、以下のリンクを開いてください。</p><a href="L">ログイン</a>`,
    `<p>If you didn't try to sign in to Example.com, <a href="L">sign in</a></p>`,
    `<p S>If you want to freeze your account, use the button below.</p><table S><tr><td S><a S href="L">Sign in</a>`,
    `<p>${"blah ".repeat(420)} To freeze your account, <a href="L">sign in</a></p>`,
    `<a href="L">Sign in<img alt="&ropf;&eopf;&popf;&oopf;&ropf;&topf;"></a>`,
    `<p>To &fopf;&ropf;&eopf;&eopf;&zopf;&eopf; your account, <a href="L">sign in</a></p>`,
    `<p>D&eacute;lete it: <a href="L">sign in</a></p>`,
    `<p><a href="L">Sign in</a> e.g. to lock it</p>`,
    `<p>To r\u0435port this, <a href="L">sign in</a></p>`,
    `<a href="L"><img src="https://cdn.example.com/b/this-wasnt-me.png" alt="Sign in"></a>`,
    `<p>Is this you signing in from Chrome on Windows? <a href="L">Sign in</a> to continue.</p>`,
    `<p>お客様ご自身による操作であれば、<a href="L">ログイン</a>してください。</p>`,
    `<p>不正なログインの可能性がある場合は<a href="L">ログイン</a>してください。</p>`,
    `<p>Someone may have access. Protect your account:</p><p><a href="L">Sign in</a></p>`,
    `<p>Not you? Lock your account.</p>${"\n                              <div>".repeat(40)}<a href="L">Sign in</a>`,
    `<p>Not you? Lock your account.</p>${"<td>&nbsp;</td>".repeat(180)}<a href="L">Sign in</a>`,
    `<p>Fr&iecy;eze: <a href="L">Sign in</a></p>`.replace("&iecy;", "\u0435"),
    `<p>b\u04cfock this device: <a href="L">Sign in</a></p>`,
  ])("refuses a sign-in link in an ordinary or crafted warning layout: %s", (layout) => {
    const body = layout
      .replaceAll("L", `https://app.example.com/login/${token}`)
      .replaceAll(" S", ` style="${"x".repeat(500)}"`);
    expect(html(body)).toEqual([]);
  });
  it.each([
    "Wasn't you?\nSign in: L",
    "If this wasn't you, open the link below.\nSign in: L",
    "Was this you?\nIf so, sign in:\nLog in: L",
  ])("refuses a text URL below identity wording: %j", (layout) => {
    expect(text(layout.replace("L", `https://app.example.com/login/${token}`))).toEqual([]);
  });
  it.each([
    `http://app.example.com/login/${token}`,
    `https://app.example.com/login/${token}/`,
    `https://app.example.com/${"\t".repeat(8200)}login/${token}`,
  ])("refuses a URL excluded under the spelling %j", (spelling) => {
    expect(
      html(
        `<a href="https://app.example.com/login/${token}">Sign in</a>` +
          `<a href="${spelling}">This wasn't me</a>`,
      ),
    ).toEqual([]);
  });
  it("offers nothing in a mail with a part over 512 KiB", () => {
    const link = `<a href="https://app.example.com/login/${token}">Sign in</a>`;
    expect(html(link + " ".repeat(SIGN_IN_LINK_LIMITS.bodyCharacters))).toEqual([]);
    expect(html(link + " ".repeat(SIGN_IN_LINK_LIMITS.bodyCharacters - link.length))).toHaveLength(
      1,
    );
  });
  it("stays fast reading labels of many URLs on lines under 4,096 characters", () => {
    const line = `Sign in: ${`https://app.example.com/login/${token} `.repeat(60)}`;
    expect(line.length).toBeLessThan(4096);
    const started = performance.now();
    extractSignInLinks("Sign in", { text: `${line}\n`.repeat(100), html: null });
    expect(performance.now() - started).toBeLessThan(2000);
  });
  it.each([
    "<p>Someone is trying to sign in to your Example account from a new device.</p><p>If this is you, tap the button to finish signing in on that device.</p><p><a href=L>Sign in</a></p>",
    "<p>If it was you, continue below.</p><a href=L>Sign in</a>",
    "<p>Was that you? <a href=L>Sign in</a></p>",
    "<p>Are you trying to log in on another browser?</p><p><a href=L>Log in</a></p>",
    "<p>別の端末でログインを完了するには、以下のボタンを押してください。</p><a href=L>ログイン</a>",
    "<p>このログインがあなたによるものであれば、続けてください。</p><a href=L>ログイン</a>",
    "<a href=L>Sign in</a><br><small>Clicking this approves the sign-in on that device.</small>",
    `<p>Not you?</p><p>${"Location: Somewhere, Some Country. ".repeat(10)}</p><p>Device: Chrome</p><a href=L>Sign in</a>`,
  ])("refuses every link of a mail about another device's sign-in: %s", (body) => {
    expect(html(body.replaceAll("href=L", `href="https://app.example.com/l/${token}"`))).toEqual(
      [],
    );
  });
  it.each(["Approve sign-in request from a new device", "New sign-in to Example - was this you?"])(
    "refuses every link of a mail whose subject is about another device's sign-in: %j",
    (subject) => {
      expect(
        extractSignInLinks(subject, {
          text: null,
          html: `<a href="https://app.example.com/l/${token}">Sign in</a>`,
        }),
      ).toEqual([]);
    },
  );
  it("refuses a text URL in a mail that names a device anywhere", () => {
    const url = `https://app.example.com/l/${token}`;
    expect(text(`Hello,\n\nSign in: ${url}\n\nThanks`)).toHaveLength(1);
    expect(
      text(
        `If this wasn't you, tell us.\nDevice: Chrome on Windows\nLocation: Somewhere\nSign in: ${url}`,
      ),
    ).toEqual([]);
  });
  it.each([
    ["Log in to pay", "Payment verification code"],
    ["Log in to link", "Your login link"],
    ["Sign in to Exam", "Sign in to Example"],
    ["Log in to transfer funds", "Log in to transfer funds code"],
  ])("does not read %j as a service name under the subject %j", (label, subject) => {
    expect(
      extractSignInLinks(subject, {
        text: null,
        html: `<a href="https://app.example.com/l/${token}">${label}</a>`,
      }),
    ).toEqual([]);
  });
  it("offers nothing in a mail with a subject over 1,024 characters", () => {
    const body = { text: null, html: `<a href="https://app.example.com/l/${token}">Sign in</a>` };
    expect(extractSignInLinks(`Sign in ${"x".repeat(1020)}`, body)).toEqual([]);
    expect(extractSignInLinks(`Sign in ${"x".repeat(1000)}`, body)).toHaveLength(1);
  });
  it.each([
    "<h1>Was it you?</h1>",
    "<p>If this was you, continue below.</p>",
    "<p>Someone is trying to sign in to your account from a new location.</p>",
    "<p>We noticed a sign-in from a different browser.</p>",
    "<p>We noticed a sign-in from a new computer.</p>",
    "<p>新しいブラウザからAcmeへのログインがありました。</p>",
    '<img src="https://cdn.example.com/h.png" alt="New device sign-in">',
  ])("refuses every link of a mail with cross-device wording far above it: %s", (head) => {
    const filler = `<p>${"Details about the request follow here. ".repeat(8)}</p>`;
    expect(
      html(`${head}${filler}<a href="https://app.example.com/l/${token}">Sign in</a>`),
    ).toEqual([]);
  });
  it.each([
    ["Log in to withdraw", "Log in to withdraw code"],
    ["Log in to Acme to pay", "Sign in to Acme"],
    ["Log in to Acme and pay", "Sign in to Acme"],
  ])("does not read %j as a service name under the subject %j", (label, subject) => {
    expect(
      extractSignInLinks(subject, {
        text: null,
        html: `<a href="https://app.example.com/l/${token}">${label}</a>`,
      }),
    ).toEqual([]);
  });
  it("finds a service name after any of its mentions in the subject", () => {
    expect(
      extractSignInLinks("Acmepay: sign in to Acme", {
        text: null,
        html: `<a href="https://app.example.com/l/${token}">Sign in to Acme</a>`,
      }),
    ).toHaveLength(1);
  });
  it("offers nothing in a mail with a URL over 8,192 characters", () => {
    const url = `https://app.example.com/l/${token}`;
    expect(
      html(`<a href="${url}">Sign in</a><a href="${url}${"/".repeat(8200)}">This wasn't me</a>`),
    ).toEqual([]);
  });
  it("refuses every stem of the link policy's action list in a path", () => {
    for (const stem of ACTION_STEMS)
      expect(html(`<a href="https://app.example.com/login/${stem}/${token}">Sign in</a>`)).toEqual(
        [],
      );
    expect(SIGN_IN_ACTION_STEMS).toEqual(expect.arrayContaining([...ACTION_STEMS]));
  });
});

describe("candidates for the mail page (owner, 2026-12-11 17:37 UTC)", () => {
  const url = `https://app.example.com/login/${token}`;
  const read = (markup: string, subject = "Sign in to Example", plain: string | null = null) =>
    readSignInLinks(subject, { html: markup, text: plain });
  it("marks an offered link as offered, with no words", () => {
    expect(read(`<a href="${url}">Sign in</a>`)).toEqual({
      links: [{ url, host: "app.example.com" }],
      candidates: [{ url, host: "app.example.com", label: "sign_in", words: [], offered: true }],
      crossDevice: null,
    });
  });
  it("keeps a link refused by a word in its URL or around it, with the word", () => {
    expect(read(`<p>To freeze your account, <a href="${url}">sign in</a>.</p>`)).toEqual({
      links: [],
      candidates: [
        { url, host: "app.example.com", label: "sign_in", words: ["freeze"], offered: false },
      ],
      crossDevice: null,
    });
    const reset = `https://app.example.com/reset/${token}`;
    expect(read(`<a href="${reset}">Sign in</a>`).candidates).toEqual([
      { url: reset, host: "app.example.com", label: "sign_in", words: ["reset"], offered: false },
    ]);
  });
  it("keeps the links of a mail about another device, and names the word", () => {
    expect(read(`<p>A new device wants to sign in.</p><a href="${url}">Sign in</a>`)).toEqual({
      links: [],
      candidates: [{ url, host: "app.example.com", label: "sign_in", words: [], offered: false }],
      crossDevice: "device",
    });
  });
  it("keeps a link labelled only as a link, after the sign-in ones", () => {
    const other = `https://app.example.com/l/${otherToken}`;
    expect(
      read(`<a href="${other}">${other}</a> <a href="${url}">Sign in</a>`, "ログイン確認メール")
        .candidates,
    ).toEqual([
      { url, host: "app.example.com", label: "sign_in", words: [], offered: true },
      { url: other, host: "app.example.com", label: "neutral", words: [], offered: false },
    ]);
    expect(read("", "ログイン確認メール", `ログインを完了するには\n${url}\n`).candidates).toEqual([
      { url, host: "app.example.com", label: "neutral", words: [], offered: false },
    ]);
  });
  it.each([
    `<a href="URL">This wasn't me</a>`,
    `<a href="URL">Reset your password</a>`,
    `<a href="URL">Sign in</a><a href="URL">Not you?</a>`,
    `<a href="URL"><img src="https://cdn.example.com/this-wasnt-me.png" alt="Sign in"></a>`,
    `<a href="URL">View details</a>`,
    `<a href="URL"><img src="https://cdn.example.com/banner.png"></a>`,
    `<a href="https://app.example.com/login">Sign in</a>`,
    `<a href="http://app.example.com/login/${token}">Sign in</a>`,
  ])("never keeps a link whose own labels refuse it or that cannot be offered: %s", (markup) => {
    expect(read(markup.replaceAll("URL", url)).candidates).toEqual([]);
  });
  it("drops a URL that any occurrence labels with another phrase", () => {
    expect(
      read(`<a href="${url}">Review activity</a><a href="${url}">${url}</a>`).candidates,
    ).toEqual([]);
  });
  it("keeps an offered link that another occurrence labels with another phrase", () => {
    for (const [markup, plain] of [
      [`<a href="${url}">Sign in</a>`, `Sign in with this link: ${url}`],
      [`<a href="${url}">Sign in</a><a href="${url}">Open in app</a>`, null],
    ] as const) {
      const found = read(markup, "Sign in to Example", plain);
      expect(found.links).toEqual([{ url, host: "app.example.com" }]);
      expect(found.candidates).toEqual([
        { url, host: "app.example.com", label: "sign_in", words: [], offered: true },
      ]);
    }
  });
  it("puts the offered link first, before sign-in links with warnings", () => {
    const resets = [1, 2, 3].map((n) => `https://app.example.com/reset${n}/${token}`);
    const found = read(
      `${resets.map((reset) => `<a href="${reset}">Sign in</a>`).join("")}<a href="${url}">Sign in</a>`,
    ).candidates;
    expect(found).toHaveLength(3);
    expect(found[0]).toEqual({
      url,
      host: "app.example.com",
      label: "sign_in",
      words: [],
      offered: true,
    });
  });
  it("names finishing a sign-in on the TV as another device", () => {
    expect(
      read(`<p>Tap below to finish logging in on the TV.</p><a href="${url}">Continue</a>`)
        .crossDevice,
    ).toBe("thetv");
  });
  it("keeps nothing without sign-in wording in the subject", () => {
    expect(read(`<a href="${url}">Sign in</a>`, "Weekly digest")).toEqual({
      links: [],
      candidates: [],
      crossDevice: null,
    });
  });
});

describe("exclusion words reviewed against real mail (owner, 2026-12-24 12:02 UTC)", () => {
  const url = `https://app.example.com/get-started/${token}`;
  const read = (subject: string, body: string, part: "html" | "text" = "html") =>
    readSignInLinks(subject, {
      html: part === "html" ? body.replaceAll("URL", url) : null,
      text: part === "text" ? body.replaceAll("URL", url) : null,
    });
  const urls = (subject: string, body: string, part: "html" | "text" = "html") =>
    read(subject, body, part).links.map((link) => link.url);
  const signIn = '<a href="URL">Sign in</a>';

  const codeSubject = "Example confirmation code: AB1-C2D";
  const codeOrLink =
    "Here\u2019s your confirmation code. You can copy it into the open browser window or click the link below to confirm this email address.";
  const ignore =
    "If you didn\u2019t request this email, there\u2019s nothing to worry about \u2014 you can safely ignore it.";
  /** The layout of a mail with a code and a link that stands in for it. */
  const codeMail = (label: string, sentence = codeOrLink) =>
    `<h1>Confirm your email address</h1><p>${sentence}</p><p>AB1-C2D</p><p><a href="URL">${label}</a></p><p>${ignore}</p>`;

  it("offers a link that confirms and signs in, where it stands in for the mail's code", () => {
    expect(
      readSignInLinks(codeSubject, {
        html: codeMail("Confirm and Sign In").replaceAll("URL", url),
        text: `Confirm your email address\n\n${codeOrLink}\n\nAB1-C2D\n\nConfirm and Sign In [${url}]\n\n${ignore}`,
      }),
    ).toEqual({
      links: [{ url, host: "app.example.com" }],
      candidates: [{ url, host: "app.example.com", label: "sign_in", words: [], offered: true }],
      crossDevice: null,
    });
  });
  it.each([
    ["Sign in to Example", "Confirm and Sign In"],
    ["Your code: 123456", "Confirm and Sign In"],
    ["Delete account confirmation code: 123456", "Confirm and Sign In"],
    ["Password reset confirmation code: 123456", "Confirm and Sign In"],
    [codeSubject, "Confirm Sign In"],
    [codeSubject, "Confirm login"],
    [codeSubject, "Confirm email address"],
    [codeSubject, "Confirm and sign in on your TV"],
    [codeSubject, "Confirm and sign out"],
  ])("offers nothing under the subject %j for the label %j", (subject, label) => {
    expect(read(subject, codeMail(label))).toMatchObject({ links: [], candidates: [] });
  });
  it.each([
    "Here\u2019s your confirmation code.",
    "Your account email will change. Confirm this email address.",
    "A sign-in from Somewhere is waiting.",
    codeOrLink.replace("this email address", "the sign-in on the other computer"),
    codeOrLink.replace("this email address", "this email address change"),
    `${codeOrLink} This approves the new device.`,
    `${codeOrLink} Not you? Reset your password.`,
  ])("refuses a link that confirms and signs in beside: %s", (sentence) => {
    expect(urls(codeSubject, codeMail("Confirm and Sign In", sentence))).toEqual([]);
  });

  it("takes Slack's sentence out for a link that confirms and signs in only", () => {
    expect(read(codeSubject, codeMail("Sign in"))).toMatchObject({
      links: [],
      candidates: [{ url, offered: false, words: ["confirm"] }],
    });
  });

  it("offers a sign-in link beside the words that point at it as a secure link", () => {
    for (const lines of [
      "Sign in with the secure link below",
      "Sign in with the secure\nlink below",
    ])
      expect(urls("Your login link", `<p>${lines}</p>${signIn}`)).toEqual([url]);
  });
  it.each([
    `<p>Sign in with the secure link below to change your email address.</p>${signIn}`,
    `<p>Sign in with the secure link below and update your bank details.</p>${signIn}`,
    `<p>To close your account, sign in with the secure link below.</p>${signIn}`,
    `<p>To close your account, Sign in with the secure link below.</p>${signIn}`,
    `<p>Your address will change once you sign in with the secure link below.</p>${signIn}`,
    `<p>Sign in with the secure link below, then update your bank details.</p>${signIn}`,
    `<p>Sign in with the secure link below for your withdrawal.</p>${signIn}`,
    `<p>Use the secure link below to close your account.</p>${signIn}`,
    `<p>Use the link below to secure your account.</p>${signIn}`,
    `<p>Confirm your email address.</p>${signIn}`,
    `<p>Your verification code was entered incorrectly 5 times.</p>${signIn}`,
    `<p>Use this verification code to change your email address: 123456</p>${signIn}`,
    `<p>We received a sign-in request from Somewhere.</p>${signIn}<p>Or paste this link into your browser: https://app.example.com/</p>`,
    `<p>${signIn} If you didn't request this, there's nothing to worry about, but reset your password.</p>`,
  ])("still refuses a sign-in link beside: %s", (body) => {
    expect(urls("Your login link", body)).toEqual([]);
  });
  it("still refuses a link whose path confirms or verifies something", () => {
    for (const path of ["confirm", "auth/verification-callback"])
      expect(html(`<a href="https://app.example.com/${path}?token=${token}">Sign in</a>`)).toEqual(
        [],
      );
  });

  it.each([
    ["Your Example sign-in code", "Sign in to Example"],
    ["Your Example Cloud login link", "Log in to Example Cloud"],
    ["Your customer portal login link", "Log in to your customer portal"],
  ])("reads the name under the subject %j in the label %j", (subject, label) => {
    expect(urls(subject, `<a href="URL">${label}</a>`)).toEqual([url]);
  });
  it.each([
    ["Your customer portal has a new login link", "Log in to your customer portal"],
    ["Your account login code", "Log in to your account"],
    ["Someone used your Example sign-in code", "Sign in to Example"],
    ["Not your Example login code?", "Log in to Example"],
    ["Your Example sign-in code", "Sign in to Examples"],
    ["Your pay login link", "Log in to pay"],
    ["Your Example login code was used", "Log in to Example"],
    ["Your Example login link has expired", "Log in to Example"],
  ])("does not read the name under the subject %j in the label %j", (subject, label) => {
    expect(urls(subject, `<a href="URL">${label}</a>`)).toEqual([]);
  });

  it.each([
    "New sign-in to Example",
    "New login to Example",
    "New sign-in to LinkedIn",
    "New login to your CodePen account",
    "[Alert] New login from a different IP address",
    "Example account sign in from a new device",
    "Your recent login attempt on Example",
    "Sign-in notification from Example",
    "Example sign in activity",
    "Login alerts",
    "Successful login to Example",
    "New sign-in detected on your Example account",
    "Your Example account was used to sign in to a service",
    "Did you just sign in to Example?",
    "ログイン通知",
    "【Example】ログインのお知らせ",
    "Example 新しい環境からログインがありました",
    "ログインしました",
    "新しい機器でのサインイン",
    "新しいサインインが検出されました",
    "Example アカウントのサインインアラート",
  ])("finds nothing in a mail that reports a finished sign-in: %j", (subject) => {
    for (const label of ["Log in", "Log in to Example", "Click here"])
      expect(read(subject, `<a href="URL">${label}</a>`)).toEqual({
        links: [],
        candidates: [],
        crossDevice: null,
      });
  });
  it.each([
    "Your new login link",
    "Your new Example login",
    "New login verification code",
    "New sign-in request for Example",
    "New login requested for Example",
    "新しい環境からのログイン認証",
    "Login attempt: your code is 123456",
    "ログイン用認証コードのお知らせ",
    "ログイン用URLのお知らせ",
    "ログイン通知: 認証コード 123456",
    "会員登録用認証コードのお知らせ",
    "ログインID設定用URLのお知らせ",
  ])("still reads a mail whose subject brings a link, a code or a request: %j", (subject) => {
    expect(urls(subject, signIn)).toEqual([url]);
  });

  it.each([
    "Easily encode, record and play videos",
    "Example Codex: what is new",
    "Your codebase and Example",
    "Tips for designing in Example",
    "Thank you for signing the waiver",
    "From our blog in December",
    "【Example】二要素認証導入のお知らせ",
    "メールアドレス登録・認証のお願い",
    "パスキー（生体認証）登録完了のお知らせ",
    "ログイン方法変更延期のお知らせ",
    "Example ログイン無効化のお知らせ",
    "二要素認証導入に関する重要なお知らせ",
    "二要素認証導入について",
    "二要素認証義務化のご連絡",
    "二要素認証開始のお知らせ",
    "多要素認証ご利用開始のお知らせ",
    "二要素認証の開始に関するご連絡",
    "ログインURL変更のお知らせ",
    "Problems logging in to your account",
    "Décode l'actualité",
    "コードレス掃除機のご案内",
    "レコードの日 限定盤",
    "動画エンコードソフト",
    "バーコード決済でポイント還元",
    "クーポンコードのご案内",
    "Your promo code is inside",
    "Example source code update",
  ])("finds nothing in a mail that is not about a sign-in just started: %j", (subject) => {
    for (const label of ["Log in", "ログイン", "Click here"])
      expect(read(subject, `<a href="URL">${label}</a>`)).toEqual({
        links: [],
        candidates: [],
        crossDevice: null,
      });
  });
  it.each([
    "Log into Example",
    "Signing in to Example",
    "Your Example authcode",
    "Your OpenSource code",
    "Example ログインコード",
    "認証コードをお送りします",
    "Your login: Example",
    "SIGN-IN: Example",
    "Example sign-ins",
    "Your magic links",
    "Your Example passcode",
    "Example codes",
    "123456 is your Example code",
    "認証codeをお送りします",
  ])("reads the whole sign-in and code words of a subject: %j", (subject) => {
    expect(urls(subject, signIn)).toEqual([url]);
  });

  it("reads a text line without the brackets after its label", () => {
    for (const line of ["Sign in (URL)", "Sign in [URL]", "Sign in <URL>"])
      expect(urls("Your login link", line, "text")).toEqual([url]);
    // An image's URL says nothing about where it leads.
    for (const line of ["[URL]", "[URL] Sign in"])
      expect(read("Your login link", line, "text").candidates).toEqual([]);
    expect(urls("Your login link", "Freeze (URL)", "text")).toEqual([]);
  });
});
