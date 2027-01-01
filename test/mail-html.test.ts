import { describe, expect, it } from "vitest";
import { cleanMailHtml, mailDocumentHeaders, textDocument } from "../src/mail/mail-html.ts";
import { imageKey } from "../src/mail/mail-image.ts";
import { hostileMailHtml } from "./hostile-mail.mjs";

const own = "mail.example.invalid";

/** The cleaned document's elements and attributes, as HTMLRewriter reads them back. */
async function parts(html: string) {
  const found: { name: string; attributes: Record<string, string> }[] = [];
  const texts: string[] = [];
  await new HTMLRewriter()
    .on("*", {
      element(element) {
        found.push({
          name: element.tagName,
          attributes: Object.fromEntries([...element.attributes].map(([n = "", v = ""]) => [n, v])),
        });
      },
      text(text) {
        texts.push(text.text);
      },
    })
    .transform(new Response(html))
    .text();
  return { found, text: texts.join("") };
}

describe("mail HTML cleaner", () => {
  it("keeps the allowed elements and attributes of a hostile mail, and nothing else", async () => {
    const { document: cleaned, images } = await cleanMailHtml(
      hostileMailHtml(own),
      own,
      "mail_synthetic-hostile",
      new Map([["hostile-stamp@example.invalid", 0]]),
    );
    const { found, text } = await parts(cleaned);
    const names = new Set(found.map((element) => element.name));
    for (const removed of [
      "script",
      "base",
      "link",
      "title",
      "svg",
      "math",
      "noscript",
      "template",
      "xmp",
      "iframe",
      "object",
      "embed",
      "video",
      "audio",
      "form",
      "input",
      "button",
      "marquee",
      "custom-element",
      "o:p",
      "textarea",
    ])
      expect(names.has(removed), removed).toBe(false);
    // One meta: the preface's charset; the mail's refresh and charset are gone.
    expect(found.filter((element) => element.name === "meta")).toEqual([
      { name: "meta", attributes: { charset: "utf-8" } },
    ]);
    for (const element of found)
      for (const attribute of Object.keys(element.attributes)) {
        expect(attribute.startsWith("on"), `${element.name} ${attribute}`).toBe(false);
        expect(["srcset", "ping", "download", "formaction", "action"]).not.toContain(attribute);
        if (attribute === "background")
          expect(element.attributes[attribute]).toMatch(
            /^\/api\/web\/mail\/mail_synthetic-hostile\/image\/[0-9a-f]{32}$/,
          );
      }
    // Links: other hosts and mail stay and open outside the frame; the rest lose href.
    const links = found.filter((element) => element.name === "a").map((a) => a.attributes);
    expect(links.map((a) => a["href"] ?? null)).toEqual([
      "https://shop.example.invalid/item?id=1",
      "mailto:someone@example.invalid",
      "tel:+81-3-0000-0000",
      "#kept",
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      // Written with character references, these name fumi's own host to a browser.
      null,
      null,
      null,
      // Decoded to check, written back with `&` escaped.
      "https://shop.example.invalid/?a=1&amp;b=2",
      "https://shop.example.invalid/",
    ]);
    // A `<` that HTMLRewriter read as text stays text, also where removing the comment,
    // script or unknown element after it brings it next to a tag name.
    for (const joined of [
      "&lt;img src=x onerror=\"parent.pwnedBy='joined'\">",
      '&lt;a href="https://mail.example.invalid/joined">Joined own link',
      '&lt;meta http-equiv="refresh"',
      "a &lt; b",
    ])
      expect(cleaned).toContain(joined);
    // A place in the mail moves within the frame; nothing else is opened in it.
    expect(links[3]).toEqual({ href: "#kept" });
    for (const link of links.filter((a) => a["href"] !== "#kept")) {
      expect(link["target"]).toBe("_blank");
      expect(link["rel"]).toBe("noopener noreferrer");
    }
    // Images: remote ones on another public host load through fumi's image route, one
    // written into the mail as PNG stays, and the rest lose their source. Those plainly
    // there to report the opening (1 px, hidden, an open-tracking path) are gone. The
    // noscript trick's image: HTMLRewriter ends `noscript` inside the attribute, as a
    // parser with scripting does, and the image it then reads loses its handler and
    // source. The last is inside an unwrapped element, cleaned like any other.
    const evil = (path: string) => `https://evil.example/${path}`;
    const remote = [
      "photo.png",
      "protocol-relative.png",
      "divider.png",
      "a.png?x=1&y=2",
      "confirm.png",
      "dup-first.png",
      "mobile.png",
      "body.png",
      "table.png",
      "inline.png",
      "quoted.png",
    ].map(evil);
    const paths = new Map(
      await Promise.all(
        remote.map(
          async (url) =>
            [url, `/api/web/mail/mail_synthetic-hostile/image/${await imageKey(url)}`] as const,
        ),
      ),
    );
    const proxied = (url: string) => paths.get(url)!;
    // The image route finds each address by its key, and only these.
    expect(new Map([...images].map(([key, url]) => [url, key]))).toEqual(
      new Map([...paths].map(([url, path]) => [url, path.slice(-32)])),
    );
    const sources = found.filter((element) => element.name === "img").map((img) => img.attributes);
    const stamp = "/api/web/mail/mail_synthetic-hostile/inline/0";
    expect(sources.map((img) => img["src"] ?? null)).toEqual([
      proxied(evil("photo.png")),
      proxied(evil("protocol-relative.png")),
      // fumi's own host, a private address, a port.
      null,
      null,
      null,
      proxied(evil("divider.png")),
      proxied(evil("a.png?x=1&y=2")),
      // An action word stops a link, not an image.
      proxied(evil("confirm.png")),
      // A browser reads the first of two sources.
      proxied(evil("dup-first.png")),
      // Hidden by its inline style but with a class: the style sheet may show it.
      proxied(evil("mobile.png")),
      expect.stringMatching(/^data:image\/png;base64,/),
      null,
      null,
      // Attached to the mail: as references and percent-encoding spell it, also hidden;
      // not an SVG part, nor one the mail does not have.
      stamp,
      stamp,
      null,
      stamp,
      null,
      null,
      null,
    ]);
    // A remote image waits until it is about to be seen; one written in does not.
    expect(sources.map((img) => img["loading"] ?? null)).toEqual(
      sources.map((img) => (img["src"]?.startsWith("/") ? "lazy" : null)),
    );
    for (const tracker of [
      "t1",
      "t2",
      "t3",
      "t4",
      "t5",
      "t6",
      "t7",
      "t8",
      "t9",
      "wf/open",
      "open.gif",
      // The style of an attached image that is hidden.
      "hidden-attached",
    ])
      expect(
        [...images.values()].some((url) => url.includes(tracker)),
        tracker,
      ).toBe(false);
    expect(cleaned).toContain(`<body background="${proxied(evil("body.png"))}">`);
    expect(cleaned).toContain(`<table background="${proxied(evil("table.png"))}">`);
    // Inline CSS images go through fumi too; the mail's style sheet keeps its address,
    // which the frame's policy refuses, as it does any other remote address.
    expect(cleaned).toContain(
      `style="background: url(&quot;${proxied(evil("inline.png"))}&quot;)"`,
    );
    expect(cleaned).toContain(
      `style="background-image: url(&quot;${proxied(evil("quoted.png"))}&quot;), none, url(&quot;data:image/png;base64,iVBORw0KGgo=&quot;)"`,
    );
    // Of two styles, the first is kept, once.
    expect(cleaned).toContain('<div style="color: red">Duplicate style</div>');
    // No address is left in an attribute: only in the style sheet and in text.
    expect(cleaned.match(/https?:\/\/evil\.example[^\s"')]*/g)).toEqual([
      "https://evil.example/style.png",
      "https://evil.example/joined",
    ]);
    expect(cleaned).toContain("url(https://evil.example/style.png)");
    // Only once, as the text of the joined trick below.
    expect(cleaned.split("pwnedBy")).toHaveLength(2);
    // What a reader sees stays.
    for (const kept of [
      "Kept paragraph",
      "External link",
      "Kept cell",
      "Styled division",
      "Kept summary",
      // Unwrapped: the tags go, the text stays.
      "Moving text",
      "Custom element text",
      "Outlook paragraph",
      "Listing text",
      "Sign in",
    ])
      expect(text).toContain(kept);
    expect(found.find((element) => element.name === "p")?.attributes).toEqual({
      id: "kept",
      class: "kept",
      style: "color: #333",
    });
    expect(found.find((element) => element.attributes["role"] === "note")?.attributes).toEqual({
      "data-row": "1",
      "aria-label": "Labelled",
      role: "note",
    });
    // The password field and the textarea's markup-looking text are gone.
    expect(cleaned).not.toContain("password");
    expect(text).not.toContain("textarea");
    // The mail's CSS stays (its remote image is the frame policy's to refuse).
    expect(cleaned).toContain("p.kept { font-family: serif; }");
  });

  it("serves at most 100 remote addresses of one mail, counted in the document", async () => {
    // Images in a removed element are not counted: 100 of them come first here.
    const hidden = Array.from(
      { length: 100 },
      (_, index) => `<img src="https://img.example.com/object-${index}.png">`,
    ).join("");
    const shown = Array.from(
      { length: 102 },
      (_, index) => `<img src="https://img.example.com/${index % 101}.png">`,
    ).join("");
    const { images } = await cleanMailHtml(
      `<object>${hidden}</object>${shown}`,
      own,
      "mail_synthetic",
    );
    expect(images.size).toBe(100);
    expect([...images.values()].every((url) => /\/\d+\.png$/.test(url))).toBe(true);
    // The 101st address is not served; the first again is.
    expect(images.has(await imageKey("https://img.example.com/0.png"))).toBe(true);
    expect(images.has(await imageKey("https://img.example.com/99.png"))).toBe(true);
    expect(images.has(await imageKey("https://img.example.com/100.png"))).toBe(false);
  });

  it("shows the mail's own image parts (cid:) from fumi's route for them", async () => {
    const { document, images } = await cleanMailHtml(
      `<img src="cid:logo@example.invalid" width="1" height="1"><img src="cid:missing@example.invalid" alt="Missing"><td background="cid:logo@example.invalid">Cell</td><div style="background: url(cid:logo@example.invalid)">Box</div>`,
      own,
      "mail_synthetic",
      new Map([["logo@example.invalid", 2]]),
    );
    // Even at 1 px: a part of the mail tells nobody anything.
    expect(document).toContain(
      '<img src="/api/web/mail/mail_synthetic/inline/2" width="1" height="1" loading="lazy">',
    );
    expect(document).toContain('<img alt="Missing">');
    expect(document).toContain('background="/api/web/mail/mail_synthetic/inline/2"');
    expect(document).toContain(
      'style="background: url(&quot;/api/web/mail/mail_synthetic/inline/2&quot;)"',
    );
    expect(images.size).toBe(0);
    expect(
      mailDocumentHeaders("https://fumi.example", "mail_synthetic")["Content-Security-Policy"],
    ).toContain(
      "img-src data: https://fumi.example/api/web/mail/mail_synthetic/image/ https://fumi.example/api/web/mail/mail_synthetic/inline/;",
    );
  });

  it("asks for no remote image through a tracking image that stays, nor a tracking path", async () => {
    const { document, images } = await cleanMailHtml(
      [
        // Hidden or tiny, with a source in the mail or none: it stays, its style's image does not.
        `<img src="cid:logo@example.invalid" hidden style="background:url(https://img.example.com/a.png)">`,
        `<img src="data:image/gif;base64,R0lGOD" width="1" height="1" style="background:url(https://img.example.com/b.png)">`,
        `<img style="display:none;background:url(https://img.example.com/c.png)">`,
        // A tracking path is refused wherever it is named.
        `<div style="background:url(https://t.example.com/wf/open?u=1)">Open</div>`,
        `<td background="https://t.example.com/pixel.gif">Cell</td>`,
        // A shown image keeps its style's image.
        `<img src="cid:logo@example.invalid" style="background:url(https://img.example.com/d.png)">`,
      ].join(""),
      own,
      "mail_synthetic",
      new Map([["logo@example.invalid", 2]]),
    );
    expect([...images.values()]).toEqual(["https://img.example.com/d.png"]);
    expect(document).toContain(
      '<img src="/api/web/mail/mail_synthetic/inline/2" hidden style="background:none" loading="lazy">',
    );
    expect(document).toContain('<img style="display:none;background:none">');
    expect(document).toContain('<div style="background:none">Open</div>');
    expect(document).toContain("<td>Cell</td>");
    expect(document).not.toContain("t.example.com");
  });

  it("starts the document with its own doctype, charset and white page", async () => {
    const { document: cleaned } = await cleanMailHtml("<p>Hello</p>", own, "mail_synthetic");
    expect(cleaned.startsWith('<!DOCTYPE html><meta charset="utf-8"><style>')).toBe(true);
    expect(cleaned.endsWith("<p>Hello</p>")).toBe(true);
    expect(cleaned).toContain("color-scheme:light");
  });

  it("writes text as text when the HTML cannot be cleaned", () => {
    const document = textDocument("a < b & c > d\n<script>x</script>");
    expect(document).toContain("a &lt; b &amp; c &gt; d\n&lt;script&gt;x&lt;/script&gt;");
    expect(document).not.toContain("<script>");
  });

  it("names a refused image's own address when it looks shared", async () => {
    const shared = "https://img.example.com/mail/logo.png";
    const cell = "https://img.example.com/mail/cell.png";
    const personal = "https://img.example.com/logo.png?u=1";
    const served = "https://img.example.com/mail/served.png";
    const gone = "https://img.example.com/mail/gone.png";
    const html = `<table background="${shared}"><tr><td style="background:url('${cell}')"><img src="${shared}"><img src="${personal}"><img src="${served}"><img src="${shared}" width="1" height="1"><object><img src="${gone}"></object></td></tr></table>`;
    const refused = new Set(await Promise.all([shared, cell, personal, gone].map(imageKey)));
    const prefix = "/api/web/mail/mail_synthetic/image/";
    const clean = (remote: "load" | "held" | "shown") =>
      cleanMailHtml(html, own, "mail_synthetic", new Map(), remote, refused);

    const { document, images, direct } = await clean("load");
    expect(document).toContain(`<table background="${shared}">`);
    expect(document).toContain(`background:url(&quot;${cell}&quot;)`);
    expect(document).toContain(`<img src="${shared}" loading="lazy">`);
    expect(document).not.toContain('width="1"');
    // One that may name the recipient stays with fumi's route, as one not refused does.
    expect(document).toContain(`<img src="${prefix}${await imageKey(personal)}" loading="lazy">`);
    expect([...images.values()].toSorted()).toEqual([personal, served].toSorted());
    // Only what the document names: not the image inside the removed `object`.
    expect(direct.toSorted()).toEqual([cell, shared].toSorted());
    expect(
      mailDocumentHeaders("https://fumi.example", "mail_synthetic", "load", direct)[
        "Content-Security-Policy"
      ],
    ).toContain(
      `img-src data: https://fumi.example${prefix} https://fumi.example/api/web/mail/mail_synthetic/inline/ ${direct.join(" ")};`,
    );

    // Spam never loads from its sender, also once the owner asked for its images.
    for (const remote of ["held", "shown"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- Two small cases.
      const spam = await clean(remote);
      expect(spam.direct).toEqual([]);
      expect(spam.document).not.toContain("https://img.example.com");
    }
  });

  it("names at most 40 addresses in one frame's policy", async () => {
    const addresses = Array.from(
      { length: 41 },
      (_, index) => `https://img.example.com/mail/a${index}.png`,
    );
    const { direct, images } = await cleanMailHtml(
      addresses.map((address) => `<img src="${address}">`).join(""),
      own,
      "mail_synthetic",
      new Map(),
      "load",
      new Set(await Promise.all(addresses.map(imageKey))),
    );
    expect(direct).toHaveLength(40);
    expect(images.size).toBe(1);
  });

  it("gives the document a policy without scripts, forms or remote loads but fumi's images", () => {
    const headers = mailDocumentHeaders(`https://${own}`, "mail_synthetic-1");
    expect(headers["Content-Security-Policy"]).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; img-src data: https://mail.example.invalid/api/web/mail/mail_synthetic-1/image/ https://mail.example.invalid/api/web/mail/mail_synthetic-1/inline/; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox",
    );
    expect(headers["Cache-Control"]).toBe("no-store");
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["Referrer-Policy"]).toBe("no-referrer");
  });
});
