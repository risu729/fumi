import { describe, expect, it } from "vitest";
import { cleanMailHtml, mailDocumentHeaders, textDocument } from "../src/mail-html.ts";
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
    const cleaned = await cleanMailHtml(hostileMailHtml(own), own);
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
          expect(element.attributes[attribute]).toMatch(/^\/api\/web\/image\?url=https%3A/);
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
    const proxied = (url: string) => `/api/web/image?url=${encodeURIComponent(url)}`;
    expect(
      found.filter((element) => element.name === "img").map((img) => img.attributes["src"] ?? null),
    ).toEqual([
      proxied("https://evil.example/photo.png"),
      proxied("https://evil.example/protocol-relative.png"),
      // fumi's own host, a private address, a port, an action word in the path.
      null,
      null,
      null,
      proxied("https://evil.example/divider.png"),
      proxied("https://evil.example/a.png?x=1&y=2"),
      null,
      expect.stringMatching(/^data:image\/png;base64,/),
      null,
      null,
      null,
      null,
    ]);
    for (const tracker of ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "wf%2Fopen", "open.gif"])
      expect(cleaned).not.toContain(tracker);
    expect(cleaned).toContain(`<body background="${proxied("https://evil.example/body.png")}">`);
    expect(cleaned).toContain(`<table background="${proxied("https://evil.example/table.png")}">`);
    // Inline CSS images go through fumi too; the mail's style sheet keeps its address,
    // which the frame's policy refuses, as it does any other remote address.
    expect(cleaned).toContain(
      `style="background: url(&quot;${proxied("https://evil.example/inline.png")}&quot;)"`,
    );
    expect(cleaned).toContain(
      `style="background-image: url(&quot;${proxied("https://evil.example/quoted.png")}&quot;), none, url(&quot;data:image/png;base64,iVBORw0KGgo=&quot;)"`,
    );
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

  it("starts the document with its own doctype, charset and white page", async () => {
    const cleaned = await cleanMailHtml("<p>Hello</p>", own);
    expect(cleaned.startsWith('<!DOCTYPE html><meta charset="utf-8"><style>')).toBe(true);
    expect(cleaned.endsWith("<p>Hello</p>")).toBe(true);
    expect(cleaned).toContain("color-scheme:light");
  });

  it("writes text as text when the HTML cannot be cleaned", () => {
    const document = textDocument("a < b & c > d\n<script>x</script>");
    expect(document).toContain("a &lt; b &amp; c &gt; d\n&lt;script&gt;x&lt;/script&gt;");
    expect(document).not.toContain("<script>");
  });

  it("gives the document a policy without scripts, forms or remote loads but fumi's images", () => {
    const headers = mailDocumentHeaders(`https://${own}`);
    expect(headers["Content-Security-Policy"]).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; img-src data: https://mail.example.invalid/api/web/image; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox",
    );
    expect(headers["Cache-Control"]).toBe("no-store");
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["Referrer-Policy"]).toBe("no-referrer");
  });
});
