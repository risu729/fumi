import { describe, expect, it } from "vitest";
import { attribution, quotedTextAt } from "../web/quoted-reply.ts";

const author = "On Tue, Nov 17, 2026 at 11:13 PM Sender <sender@example.invalid> wrote:";
const reply = "Thank you, that works.";

describe("quoted reply tails", () => {
  it("keeps the exact boundary, including CRLF, indentation and nested quotes", () => {
    const head = `${reply}\r\n\r\n`;
    const quote = `  ${author}\r\n\r\n> Visit https://example.invalid\r\n>\r\n >> Earlier\r\n`;
    const text = head + quote;
    const at = quotedTextAt(text);
    expect(at).toBe(head.length);
    expect(text.slice(at!)).toBe(quote);
  });

  it("recognizes wrapped, undated, Japanese and fallback attributions", () => {
    for (const header of [
      author.replace(" wrote:", "\nwrote:"),
      author.replace(" <sender", "\n<sender"),
      author.replace("<sender", "<\nsender"),
      "Sender <sender@example.invalid> wrote:",
      "sender@example.invalid wrote:",
      "On Tuesday, Alex wrote:",
      "<unknown sender> wrote:",
      "On Tue, Nov 17, 2026 at 11:13 PM <unknown sender> wrote:",
      "2026年12月13日(日) 14:56 差出人 <sender@example.invalid>:",
    ]) {
      expect(quotedTextAt(`${reply}\n${header}\n> A question`)).toBe(reply.length + 1);
    }
  });

  it("does not take a sentence beginning with On for a wrapped attribution", () => {
    for (const head of [
      "Thanks\nOn Friday delivery is fine.\n\n",
      "Thanks\nOn Friday delivery is fine.\n",
      "Thanks\nOn Nov 17, 2026 at 11:13 PM delivery is fine.\n\n",
      "Thanks\nOn Nov 17, 2026 at 11:13 PM delivery is fine.\n",
    ]) {
      expect(quotedTextAt(`${head}<sender@example.invalid> wrote:\n> Earlier`)).toBe(head.length);
    }
  });

  it("leaves inline replies, forwards, unattributed and empty quotes visible", () => {
    for (const text of [
      `${author}\n> No reply here`,
      `${author.replace(" wrote:", "\nwrote:")}\n> No reply here`,
      `${reply}\n${author}\n> First\nMy answer\n> Second`,
      `${reply}\n${author}\n> Question\nP.S. Don't miss this.`,
      `> First\nMy answer\n${author}\n> Second`,
      `${reply}\n> A Markdown quote\n> Another line`,
      `${reply}\n${author}\n>\n>>`,
      `${reply}\n${author}\nAn unquoted note`,
      `${reply}\n-----Original Message-----\nFrom: sender@example.invalid\n\nA note`,
      `${reply}\n---------- Forwarded message ---------\nFrom: sender@example.invalid\n> Text`,
      `${reply}\n${author}\n${">\n".repeat(64_000)}Final answer`,
    ]) {
      expect(quotedTextAt(text)).toBeNull();
    }
  });

  it("keeps ordinary prose, separators and overlong labels out of the attribution", () => {
    for (const prose of [
      "On balance, this is what I wrote:",
      "On Tuesday, I wrote:",
      "On Tuesday, this is what I wrote:",
      "On the back of the form I wrote:",
      "An unknown sender wrote:",
    ])
      expect(quotedTextAt([reply, prose, "> My own words"].join("\n"))).toBeNull();
    expect(attribution("I reviewed what they wrote:")).toBe(false);
    expect(attribution(`One more answer.\n${author}`)).toBe(false);
    expect(attribution(`One more answer. ${author}`)).toBe(false);
    expect(attribution("---------- Forwarded message ---------")).toBe(false);
    expect(attribution(`On ${"a".repeat(512)} wrote:`)).toBe(false);
  });
});
