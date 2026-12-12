import { describe, expect, it } from "vitest";
import { textLinks } from "../web/text-links.ts";

const HOST = "fumi.example";

describe("textLinks", () => {
  it("turns web addresses into links and keeps the text around them", () => {
    expect(textLinks("Open https://example.com/a?b=1&c=2#d now.", HOST)).toEqual([
      "Open ",
      { text: "https://example.com/a?b=1&c=2#d", href: "https://example.com/a?b=1&c=2#d" },
      " now.",
    ]);
    expect(textLinks("http://example.org", HOST)).toEqual([
      { text: "http://example.org", href: "http://example.org/" },
    ]);
  });

  it("returns text without addresses as it is", () => {
    expect(textLinks("No address here.", HOST)).toEqual(["No address here."]);
    expect(textLinks("", HOST)).toEqual([]);
  });

  it("ends an address where the sentence or a Japanese word goes on", () => {
    expect(textLinks("See https://example.com/a.", HOST)[1]).toMatchObject({
      text: "https://example.com/a",
    });
    expect(textLinks("詳細はhttps://example.com/aをご覧ください", HOST)).toEqual([
      "詳細は",
      { text: "https://example.com/a", href: "https://example.com/a" },
      "をご覧ください",
    ]);
    expect(textLinks("<https://example.com/a>", HOST)[1]).toMatchObject({
      text: "https://example.com/a",
    });
    expect(textLinks('"https://example.com/a", then', HOST)[1]).toMatchObject({
      text: "https://example.com/a",
    });
    expect(textLinks("(see https://example.com/a).", HOST)).toEqual([
      "(see ",
      { text: "https://example.com/a", href: "https://example.com/a" },
      ").",
    ]);
    expect(textLinks("Text [https://example.com/a]", HOST)[1]).toMatchObject({
      text: "https://example.com/a",
    });
  });

  it("keeps brackets the address opened", () => {
    expect(textLinks("https://example.com/wiki/A_(b) and", HOST)[0]).toMatchObject({
      text: "https://example.com/wiki/A_(b)",
    });
    expect(textLinks("https://example.com/?q[]=1!", HOST)[0]).toMatchObject({
      text: "https://example.com/?q[]=1",
    });
  });

  it("links only http and https addresses on another host than fumi's own", () => {
    for (const text of [
      "javascript:alert(1)",
      "ftp://example.com/a",
      "https://fumi.example/api/web/mail/mail_x/attachment/0",
      "https://FUMI.example./m/mail_x",
      "https://",
      "https://[bad/",
    ])
      expect(textLinks(text, HOST).filter((part) => typeof part !== "string")).toEqual([]);
    // Another host, and the same host on another port, are other sites.
    expect(textLinks("https://sub.fumi.example/", HOST)[0]).toMatchObject({
      href: "https://sub.fumi.example/",
    });
    expect(textLinks("https://fumi.example:8443/", HOST)[0]).toMatchObject({
      href: "https://fumi.example:8443/",
    });
  });

  it("takes time in step with the text, and links no address longer than 2,048", () => {
    // Closing brackets and punctuation are characters an address may hold, so one address
    // can run on for the whole text.
    const started = performance.now();
    for (const tail of [")", "]", ".)", "!"]) {
      // A run that ends the address is trimmed; one before its end is not.
      for (const text of [
        `See https://a.example/x${tail.repeat(200_000)}`,
        `See https://a.example/${tail.repeat(200_000)}x ${tail.repeat(200_000)}`,
      ])
        expect(textLinks(text, HOST).length).toBeGreaterThan(0);
    }
    expect(performance.now() - started).toBeLessThan(2_000);
    const long = `https://a.example/${"a".repeat(2_048 - 18)}`;
    expect(textLinks(long, HOST)).toEqual([{ text: long, href: long }]);
    expect(textLinks(`${long}a`, HOST)).toEqual([`${long}a`]);
  });

  it("does not start an address inside a word", () => {
    expect(textLinks("xhttps://example.com", HOST)).toEqual(["xhttps://example.com"]);
  });

  it("finds every address, and the text joins back to the input", () => {
    const text = "a https://one.example/ b\nhttps://two.example/x, c https://fumi.example/ d";
    const parts = textLinks(text, HOST);
    expect(parts.filter((part) => typeof part !== "string")).toEqual([
      { text: "https://one.example/", href: "https://one.example/" },
      { text: "https://two.example/x", href: "https://two.example/x" },
    ]);
    expect(parts.map((part) => (typeof part === "string" ? part : part.text)).join("")).toBe(text);
  });
});
