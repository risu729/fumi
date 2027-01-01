import { describe, expect, it } from "vitest";
import { checkTinyPs, renderLogo } from "../src/security/bimi-logo.ts";
import { TINY_PS_LOGO } from "./bimi-fixtures.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const svg = (body: string, root = 'baseProfile="tiny-ps" version="1.2"') =>
  `<svg xmlns="http://www.w3.org/2000/svg" ${root}><title>Example</title>${body}</svg>`;

describe("checkTinyPs", () => {
  it("accepts an SVG Tiny PS logo and writes it out again", () => {
    const result = checkTinyPs(
      bytes(`<?xml version="1.0" encoding="UTF-8"?>\n<!-- logo -->\n${TINY_PS_LOGO}`),
    );
    expect(result).toEqual({ ok: true, svg: expect.stringContaining('<rect width="10"') });
  });

  it.each([
    ["a script", svg("<script>alert(1)</script>"), "logo_unsafe"],
    ["a foreignObject", svg("<foreignObject><p>x</p></foreignObject>"), "logo_unsafe"],
    ["an image", svg('<image href="https://example.com/x.png"/>'), "logo_unsafe"],
    ["an animation", svg('<rect><set attributeName="fill" to="red"/></rect>'), "logo_unsafe"],
    ["an event attribute", svg('<rect onclick="x()"/>'), "logo_unsafe"],
    ["a DOCTYPE", `<!DOCTYPE svg [<!ENTITY x "y">]>${TINY_PS_LOGO}`, "logo_unsafe"],
    ["an unknown entity", svg("<title>&x;</title>"), "logo_unsafe"],
    ["a processing instruction", svg('<?xml-stylesheet href="x.css"?>'), "logo_unsafe"],
    ["another profile", svg("", 'baseProfile="tiny" version="1.2"'), "logo_not_tiny_ps"],
    [
      "no title",
      '<svg xmlns="http://www.w3.org/2000/svg" baseProfile="tiny-ps"></svg>',
      "logo_not_tiny_ps",
    ],
    ["a non-SVG root", "<html></html>", "logo_not_svg"],
    ["broken XML", "<svg", "logo_not_svg"],
  ])("refuses %s", (_, text, reason) => {
    expect(checkTinyPs(bytes(text))).toEqual({ ok: false, reason });
  });

  it("drops addresses other than references inside the logo", () => {
    const result = checkTinyPs(
      bytes(
        svg(
          '<defs><linearGradient id="g"><stop offset="0" stop-color="#000"/></linearGradient></defs>' +
            '<rect fill="url(#g)" stroke="url(https://example.com/x)"/><use href="https://example.com/x#a"/><use href="#g" style="x"/>',
        ),
      ),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.svg).toContain('fill="url(#g)"');
    expect(result.svg).not.toContain("example.com");
    expect(result.svg).not.toContain("style");
    expect(result.svg).toContain('<use href="#g">');
  });

  it("keeps a namespace on the root only", () => {
    const result = checkTinyPs(
      bytes(svg('<g xmlns="http://www.w3.org/1999/xhtml"><rect width="1"/></g>')),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.svg).not.toContain("xhtml");
  });

  it("refuses nested or circular use that would draw too much", () => {
    let body = '<defs><rect id="g0" width="1" height="1"/>';
    for (let level = 1; level <= 6; level++)
      body += `<g id="g${level}">${`<use href="#g${level - 1}"/>`.repeat(7)}</g>`;
    body += '</defs><use href="#g6"/>';
    expect(checkTinyPs(bytes(svg(body)))).toEqual({ ok: false, reason: "logo_too_complex" });
    expect(checkTinyPs(bytes(svg('<g id="a"><use href="#a"/></g>')))).toEqual({
      ok: false,
      reason: "logo_too_complex",
    });
    // A few references stay fine.
    expect(
      checkTinyPs(bytes(svg('<rect id="r" width="1"/><use href="#r"/><use href="#r"/>'))).ok,
    ).toBe(true);
  });
});

describe("renderLogo", () => {
  it("draws a 256 px PNG", async () => {
    const checked = checkTinyPs(bytes(TINY_PS_LOGO));
    if (!checked.ok) throw new Error(checked.reason);
    const png = await renderLogo(checked.svg);
    expect(png).not.toBeNull();
    expect([...png!.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // IHDR width and height.
    const view = new DataView(png!.buffer, png!.byteOffset);
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([256, 256]);
  });

  it("fits the longer side of a tall logo into 256 px", async () => {
    const checked = checkTinyPs(
      bytes(
        svg(
          '<rect width="100" height="1000" fill="#000"/>',
          'baseProfile="tiny-ps" viewBox="0 0 100 1000"',
        ),
      ),
    );
    if (!checked.ok) throw new Error(checked.reason);
    const png = await renderLogo(checked.svg);
    expect(png).not.toBeNull();
    const view = new DataView(png!.buffer, png!.byteOffset);
    expect(view.getUint32(20)).toBe(256);
    expect(view.getUint32(16)).toBeLessThanOrEqual(26);
  });
});
