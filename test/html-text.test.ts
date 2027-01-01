import { describe, expect, it } from "vitest";
import { htmlToText } from "../src/extraction/html-text.ts";

describe("htmlToText", () => {
  it("keeps visible text with one line per block and drops markup", () => {
    expect(
      htmlToText(
        `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Title</title>
        <style>p { color: red }</style></head><body>
        <!-- a comment -->
        <div>First   line<br>second
        line</div><p>Para &amp; more</p>
        <table><tr><td>Cell 1</td><td>Cell 2</td></tr><tr><td>Cell 3</td></tr></table>
        <a href="https://example.invalid/hidden-target">Link text</a>
        <script>if (a < b) document.write("<p>no</p>")</script>
        </body></html>`,
      ),
    ).toBe("First line\nsecond line\n\nPara & more\n\nCell 1 Cell 2\nCell 3\nLink text");
  });
  it("decodes named, numeric and legacy references once", () => {
    expect(
      htmlToText(
        "<p>&rarr; &minus;1 &eacute;&#x3042;&#12354; &copy &amp;lt; &nbsp;x &unknown;</p>",
      ),
    ).toBe("→ −1 éああ © &lt; x &unknown;");
  });
  it("keeps Japanese text and ignores a charset declaration in stored UTF-8", () => {
    expect(
      htmlToText(
        '<html><head><meta http-equiv="Content-Type" content="text/html; charset=shift_jis"></head><body><p>面接のご案内</p><p>明日 11:30～</p></body></html>',
      ),
    ).toBe("面接のご案内\n\n明日 11:30～");
  });
  it("keeps image alt text and removes format characters", () => {
    expect(
      htmlToText(
        '<p>Sale\u200b\u200c\u00ad\u034f\ufeff ends</p><img src="x.png" alt="Your code: 123456"><img alt="">',
      ),
    ).toBe("Sale ends\n\nYour code: 123456");
  });
  it("ends a head without an end tag at body content", () => {
    expect(htmlToText("<html><head><meta charset=utf-8><style>x{}</style><p>Body text</p>")).toBe(
      "Body text",
    );
    expect(htmlToText("<head><link rel=stylesheet>Visible text")).toBe("Visible text");
  });
  it("ends unclosed svg at HTML content but keeps template content hidden", () => {
    expect(htmlToText("<svg><g><text>icon</text></g><p>After svg</p>")).toBe("After svg");
    expect(htmlToText("<svg><svg></svg>inner</svg>After nested")).toBe("After nested");
    expect(htmlToText("<p>Before</p><svg/><p>After self-closing</p>")).toBe(
      "Before\n\nAfter self-closing",
    );
    expect(htmlToText("<p>Before</p><template><p>Inert</p>")).toBe("Before");
    expect(htmlToText("<template><p>Inert</p></template><p>Shown</p>")).toBe("Shown");
  });
  it("merges nested block boundaries and keeps an empty line for two br", () => {
    expect(
      htmlToText("<div><div><table><tr><td>A</td></tr></table></div></div><div>B<br><br>C</div>"),
    ).toBe("A\nB\n\nC");
    expect(htmlToText("<p>x\ue001y</p>")).toBe("xy");
  });
  it("ends empty comments where HTML does", () => {
    expect(htmlToText("a<!-->Visible")).toBe("aVisible");
    expect(htmlToText("a<!--->Visible")).toBe("aVisible");
    expect(htmlToText("a<!---->Visible<!-- hidden -->!")).toBe("aVisible!");
  });
  it("ends raw text only at its own end tag", () => {
    expect(htmlToText("a<style>x</styles>y</style>b")).toBe("ab");
    expect(htmlToText("a<script>x</scriptx></SCRIPT >b")).toBe("ab");
    expect(htmlToText("a<title>x</title")).toBe("a");
  });
  it("shows the content of noscript, textarea, xmp and plaintext", () => {
    expect(htmlToText("<noscript><p>Shown <b>text</b></p></noscript>")).toBe("Shown text");
    expect(htmlToText("<textarea>a &amp; <b></textarea>b")).toBe("a & <b> b");
    expect(htmlToText("<xmp>a &amp; <b></xmp>")).toBe("a &amp; <b>");
    expect(htmlToText("x<plaintext>a <b> &amp;")).toBe("x\na <b> &amp;");
    expect(htmlToText("word<xmp>next</xmp>after")).toBe("word\nnext\nafter");
  });
  it("ends svg at font and keeps a self-closing template open", () => {
    expect(htmlToText("<svg><font color=red>Visible</font>")).toBe("Visible");
    expect(htmlToText("<svg><font>t</font></svg>after")).toBe("after");
    expect(htmlToText("<template/>secret")).toBe("");
    expect(htmlToText("<template><template/></template>hidden")).toBe("");
  });
  it("treats raw-text tags inside svg as ordinary elements", () => {
    expect(htmlToText("<svg><xmp></svg>Visible")).toBe("Visible");
    expect(htmlToText("<svg><style>x</style><plaintext></svg>Visible")).toBe("Visible");
  });
  it("removes boundary markers from text and alt text", () => {
    expect(htmlToText('<span>a&#xE001;&#xE000;b</span><img alt="c&#xE001;&#xE001;d">')).toBe(
      "ab cd",
    );
  });
  it("keeps line breaks inside pre", () => {
    expect(htmlToText("<pre>line 1\r\n  line 2</pre><p>a\n b</p>")).toBe("line 1\nline 2\n\na b");
  });
  it("treats stray brackets as text and drops a tag cut off by the end of input", () => {
    expect(htmlToText("<p>1 < 2 and 3 <> 4</p><a href='x")).toBe("1 < 2 and 3 <> 4");
    expect(htmlToText("Unclosed comment <!-- rest")).toBe("Unclosed comment");
    expect(htmlToText("")).toBe("");
  });
});
