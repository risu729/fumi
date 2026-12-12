import { describe, expect, it } from "vitest";
import { dropEmptyEscapes, isIso2022Jp } from "../src/iso-2022-jp.ts";

const bytes = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0)).buffer;
const read = (content: ArrayBuffer) => new TextDecoder("iso-2022-jp").decode(content);

describe("ISO-2022-JP escape pairs", () => {
  it("reads an escape that another escape follows as Python does", () => {
    // 合 and 成 in JIS X 0208, with a switch to ASCII and straight back between them,
    // and an empty JIS X 0208 run between two letters.
    const split = bytes("\x1b$B9g\x1b(B\x1b$B@.\x1b(B");
    const empty = bytes("a\x1b$B\x1b(Bb");
    expect(read(split)).toBe("合�成");
    expect(read(dropEmptyEscapes(split))).toBe("合成");
    expect(read(dropEmptyEscapes(empty))).toBe("ab");
    // A run of three keeps only the last one.
    expect(read(dropEmptyEscapes(bytes("\x1b$B9g\x1b(B\x1b(J\x1b$B@.\x1b(B")))).toBe("合成");
  });

  it("leaves other bytes as they are", () => {
    const plain = bytes("\x1b$B9g@.\x1b(B.");
    expect(dropEmptyEscapes(plain)).toBe(plain);
    // An unknown escape is no pair and still reads as U+FFFD.
    const unknown = bytes("\x1b$(D\x1b$B9g\x1b(B");
    expect(new Uint8Array(dropEmptyEscapes(unknown))).toEqual(new Uint8Array(unknown));
    // An escape cut off at the end.
    const cut = bytes("\x1b$B9g\x1b(B\x1b$");
    expect(dropEmptyEscapes(cut)).toBe(cut);
  });

  it("knows the labels postal-mime decodes as ISO-2022-JP", () => {
    for (const label of [
      "ISO-2022-JP",
      "csISO2022JP",
      "iso2022jp",
      "ISO-2022-JP-2",
      "x-junet",
      "cp50220",
      "windows-50221",
      "50222",
    ])
      expect(isIso2022Jp(label), label).toBe(true);
    for (const label of ["utf-8", "shift_jis", "euc-jp", "iso-2022-kr", "50225", undefined, null])
      expect(isIso2022Jp(label), String(label)).toBe(false);
  });
});
