import { describe, expect, it } from "vitest";
import {
  MboxrdUnescaper,
  TAKEOUT_READ_LIMITS,
  TakeoutMboxError,
  TakeoutMboxSplitter,
  type TakeoutEntry,
  type TakeoutItem,
  unescapeMboxrd,
} from "../src/importers/gmail-takeout-mbox.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Synthetic = { id: string; thread?: string; date?: string; labels?: string; message: string };

const entry = ({
  id,
  thread = id,
  date = "Tue Jul 08 09:44:28 +0000 2025",
  labels = "Inbox",
  message,
}: Synthetic) =>
  `From ${id}@xxx ${date}\r\nX-GM-THRID: ${thread}\r\nX-Gmail-Labels: ${labels}\r\n${message}\r\n`;

const message = (subject: string, body: string) =>
  `Message-ID: <${subject}@example.invalid>\r\nSubject: ${subject}\r\n\r\n${body}\r\n`;

const split = (mbox: string | Uint8Array, chunk = Number.POSITIVE_INFINITY, limit?: number) => {
  const bytes = typeof mbox === "string" ? encoder.encode(mbox) : mbox;
  const splitter = new TakeoutMboxSplitter(limit);
  const items: TakeoutItem[] = [];
  // A raw view is valid until the next push; keeping it longer needs a copy.
  const keep = (returned: TakeoutItem[]) =>
    items.push(
      ...returned.map((item) =>
        item.kind === "entry" ? { ...item, raw: item.raw.slice() } : item,
      ),
    );
  for (let i = 0; i < bytes.length; i += Math.min(chunk, bytes.length))
    keep(splitter.push(bytes.subarray(i, Math.min(bytes.length, i + chunk))));
  keep(splitter.end());
  return items;
};

const failure = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (error instanceof TakeoutMboxError) return { code: error.code, offset: error.offset };
    throw error;
  }
  throw new Error("expected a TakeoutMboxError");
};

const first = message("first", "Hello.");
const second = message("second", "From the team: thanks.\r\n\r\nFrom here on, reply above.");
const third = message("third", "");
const mbox =
  entry({ id: "1837071459230217940", message: first }) +
  entry({
    id: "1837071459230217941",
    thread: "1837071459230217940",
    date: "Wed Jan 01 00:00:00 +0900 2025",
    labels: "Archived,Unread,=?UTF-8?B?44Op44OZ44Or?=",
    message: second,
  }) +
  entry({ id: "18446744073709551615", labels: "", message: third });

describe("Takeout mbox splitter", () => {
  it("strips the From_ line, Gmail headers and separator and keeps the message bytes", () => {
    const items = split(mbox) as TakeoutEntry[];
    expect(items.map((item) => item.kind)).toEqual(["entry", "entry", "entry"]);
    expect(items.map((item) => decoder.decode(item.raw))).toEqual([first, second, third]);
    expect(items[0]).toMatchObject({
      offset: 0,
      messageId: "197e96c24a6cf6d4",
      threadId: "197e96c24a6cf6d4",
      fromDate: Date.parse("2025-07-08T09:44:28Z"),
      labels: "Inbox",
    });
    expect(items[1]).toMatchObject({
      offset: entry({ id: "1837071459230217940", message: first }).length,
      messageId: "197e96c24a6cf6d5",
      threadId: "197e96c24a6cf6d4",
      fromDate: Date.parse("2024-12-31T15:00:00Z"),
      labels: "Archived,Unread,=?UTF-8?B?44Op44OZ44Or?=",
    });
    expect(items[2]).toMatchObject({ messageId: "ffffffffffffffff", labels: "" });
  });

  it("reports where each entry ends and resumes from a checkpoint", () => {
    const items = split(mbox);
    expect(items.map((item) => item.end)).toEqual([
      items[1]!.offset,
      items[2]!.offset,
      encoder.encode(mbox).length,
    ]);
    const resumed = new TakeoutMboxSplitter(undefined, items[1]!.offset);
    const rest = [
      ...resumed.push(encoder.encode(mbox).subarray(items[1]!.offset)),
      ...resumed.end(),
    ];
    expect(rest).toEqual(items.slice(1));
  });

  it("does not pad message IDs, like the Gmail API", () => {
    expect(split(entry({ id: "255", message: first }))[0]).toMatchObject({ messageId: "ff" });
  });

  it("returns the same entries for every chunk size", () => {
    const whole = split(mbox);
    for (const size of [1, 2, 3, 5, 7, 9, 13, 64, 127])
      expect(split(mbox, size), `chunk ${size}`).toEqual(whole);
  });

  it("keeps a body line that looks like a From_ line but is not one", () => {
    const body = message(
      "quoted",
      "From 123@xxx yesterday\r\n\r\nFrom 1@xxx Tue Jul 08 09:44:28 +0000\r\n\r\n" +
        "From 5@xxx Tue Jul 08 09:44:28 +0000 2025\r\nSubject: quoted mbox\r\n",
    );
    const items = split(entry({ id: "1", message: body }), 4) as TakeoutEntry[];
    expect(items).toHaveLength(1);
    expect(decoder.decode(items[0]!.raw)).toBe(body);
  });

  it("returns raw bytes that do not depend on the pushed chunk and survive end()", () => {
    const splitter = new TakeoutMboxSplitter();
    const bytes = encoder.encode(mbox);
    const raw = (splitter.push(bytes)[0] as TakeoutEntry).raw;
    bytes.fill(0);
    const last = (splitter.end()[0] as TakeoutEntry).raw;
    expect(decoder.decode(raw)).toBe(first);
    expect(decoder.decode(last)).toBe(third);
  });

  it("releases its buffer at the end of the stream and after an error", () => {
    const ended = new TakeoutMboxSplitter();
    ended.push(encoder.encode(mbox));
    expect(ended.capacity).toBeGreaterThan(0);
    ended.end();
    expect(ended.capacity).toBe(0);
    const failed = new TakeoutMboxSplitter();
    const bad = `From 2@xxx Tue Jul 08 09:44:28 +0000 2025\r\nX-GM-THRID: 2\r\nSubject: x\r\n\r\n`;
    const items = failed.push(encoder.encode(entry({ id: "1", message: first }) + bad));
    expect(decoder.decode((items[0] as TakeoutEntry).raw)).toBe(first);
    expect(failed.capacity).toBe(0);
  });

  it("bounds its buffer for an entry at the buffer limit that starts late in a read", () => {
    // The documented bound: the buffer limit, the 149-byte margin a boundary check needs,
    // and one read.
    const bound = TAKEOUT_READ_LIMITS.bufferBytes + 149 + TAKEOUT_READ_LIMITS.readBytes;
    const head = (id: string) =>
      encoder.encode(
        `From ${id}@xxx Tue Jul 08 09:44:28 +0000 2025\r\nX-GM-THRID: ${id}\r\nX-Gmail-Labels: Inbox\r\n`,
      );
    const raw = (subject: string, size: number) => {
      const bytes = new Uint8Array(size).fill(0x62);
      bytes.set(encoder.encode(`Subject: ${subject}\r\n\r\n`));
      bytes.set(encoder.encode("\r\n"), size - 2);
      return bytes;
    };
    // The entry at the limit starts 1000 bytes before the end of the first read, and a
    // full read follows the one where it ends.
    const late = TAKEOUT_READ_LIMITS.readBytes - 1000;
    const leadRaw = raw("lead", late - head("1").length - 2);
    const bigRaw = raw("big", TAKEOUT_READ_LIMITS.bufferBytes);
    const tailRaw = raw("tail", TAKEOUT_READ_LIMITS.readBytes);
    const crlf = encoder.encode("\r\n");
    const parts = [head("1"), leadRaw, crlf, head("2"), bigRaw, crlf, head("3"), tailRaw, crlf];
    const stream = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
      stream.set(part, at);
      at += part.length;
    }

    const same = (a: Uint8Array, b: Uint8Array) =>
      a.length === b.length && a.every((byte, i) => byte === b[i]);
    const splitter = new TakeoutMboxSplitter();
    const capacities: number[] = [];
    const found: [number, boolean][] = [];
    // Each raw is read before the next push, as the runner does.
    const check = (items: TakeoutItem[]) => {
      for (const item of items) {
        const want = [leadRaw, bigRaw, tailRaw][found.length]!;
        found.push([item.offset, item.kind === "entry" && same(item.raw, want)]);
      }
      capacities.push(splitter.capacity);
    };
    for (let from = 0; from < stream.length; from += TAKEOUT_READ_LIMITS.readBytes)
      check(splitter.push(stream.subarray(from, from + TAKEOUT_READ_LIMITS.readBytes)));
    check(splitter.end());
    expect(found).toEqual([
      [0, true],
      [late, true],
      [late + head("2").length + TAKEOUT_READ_LIMITS.bufferBytes + 2, true],
    ]);
    expect(Math.max(...capacities)).toBeLessThanOrEqual(bound);
    // The first full read allocates the bound, so the buffer is never grown by copying.
    const pushes = Math.ceil(stream.length / TAKEOUT_READ_LIMITS.readBytes);
    expect(capacities).toEqual([...Array.from({ length: pushes }, () => bound), 0]);
  });

  it("returns nothing for an empty stream", () => {
    expect(split("")).toEqual([]);
  });

  it("returns an entry over the buffer limit by position, without its bytes, and continues", () => {
    const big = message("big", "x".repeat(2000));
    const small = message("small", "ok");
    const bigEntry = entry({ id: "10", thread: "9", labels: "Inbox,Big", message: big });
    const text = bigEntry + entry({ id: "11", message: small });
    for (const size of [1, 17, 300, 100_000]) {
      const items = split(text, size, 1000);
      expect(items, `chunk ${size}`).toHaveLength(2);
      const rawOffset = bigEntry.indexOf("Message-ID:");
      expect(items[0]).toEqual({
        kind: "large",
        offset: 0,
        messageId: "a",
        threadId: "9",
        fromDate: Date.parse("2025-07-08T09:44:28Z"),
        labels: "Inbox,Big",
        rawOffset,
        size: encoder.encode(big).length,
        end: bigEntry.length,
      });
      // The position names exactly the message bytes.
      expect(text.slice(rawOffset, rawOffset + encoder.encode(big).length)).toBe(big);
      expect(items[1]).toMatchObject({
        kind: "entry",
        offset: bigEntry.length,
        messageId: "b",
      });
      expect(decoder.decode((items[1] as TakeoutEntry).raw)).toBe(small);
    }
  });

  it("returns the bytes of an entry exactly at the buffer limit", () => {
    const body = message("edge", "y".repeat(100));
    const items = split(entry({ id: "12", message: body }), 7, encoder.encode(body).length);
    expect(items[0]?.kind).toBe("entry");
  });

  it("stops at a stream that does not start with a From_ line", () => {
    expect(failure(() => split(`X${mbox}`))).toEqual({ code: "takeout_invalid_start", offset: 0 });
  });

  it("stops at an invalid From_ line with its offset", () => {
    for (const date of [
      "Tue Jul 08 09:44:28 2025",
      "Tue Foo 08 09:44:28 +0000 2025",
      "Tue Feb 30 09:44:28 +0000 2025",
      "Mon Jul 08 09:44:28 +0000 2025",
      "Tue Jul 08 24:00:00 +0000 2025",
      "Tue Jul 08 09:44:28 +9900 2025",
      "Thu Jan 01 00:00:00 +0000 0070",
    ])
      expect(
        failure(() => split(entry({ id: "1", date, message: first }))),
        date,
      ).toEqual({
        code: "takeout_invalid_from_line",
        offset: 0,
      });
    expect(failure(() => split(entry({ id: "18446744073709551616", message: first })))).toEqual({
      code: "takeout_invalid_from_line",
      offset: 0,
    });
    expect(failure(() => split("From 1@xxx Tue Jul"))).toEqual({
      code: "takeout_invalid_from_line",
      offset: 0,
    });
  });

  it("applies a negative zone offset", () => {
    const items = split(entry({ id: "1", date: "Sun Jan 01 00:00:00 -0130 2006", message: first }));
    expect(items[0]).toMatchObject({ fromDate: Date.parse("2006-01-01T01:30:00Z") });
  });

  it("stops when the Gmail headers are missing or malformed", () => {
    const missing = `From 1@xxx Tue Jul 08 09:44:28 +0000 2025\r\n${first}\r\n`;
    expect(failure(() => split(missing))).toEqual({
      code: "takeout_invalid_gmail_headers",
      offset: 0,
    });
    const bad = entry({ id: "1", thread: "abc", message: first });
    expect(failure(() => split(bad))).toEqual({ code: "takeout_invalid_gmail_headers", offset: 0 });
    const invalidUtf8 = new Uint8Array([
      ...encoder.encode(
        "From 1@xxx Tue Jul 08 09:44:28 +0000 2025\r\nX-GM-THRID: 1\r\nX-Gmail-Labels: ",
      ),
      0xff,
      ...encoder.encode(`\r\n${first}\r\n`),
    ]);
    expect(failure(() => split(invalidUtf8))).toEqual({
      code: "takeout_invalid_gmail_headers",
      offset: 0,
    });
  });

  it("unfolds X-Gmail-Labels continued on lines that start with whitespace", () => {
    // Takeout folds a long label list, for example 2026-11-23's export: "…,Category" + CRLF + " updates".
    const text =
      "From 1@xxx Tue Jul 08 09:44:28 +0000 2025\r\nX-GM-THRID: 1\r\n" +
      `X-Gmail-Labels: Inbox,Category\r\n updates,More\r\n\tlabels\r\n${first}\r\n` +
      entry({ id: "2", message: second });
    for (const size of [1, 7, 64, 10_000]) {
      const items = split(text, size) as TakeoutEntry[];
      expect(
        items.map((item) => item.labels),
        `chunk ${size}`,
      ).toEqual(["Inbox,Category updates,More\tlabels", "Inbox"]);
      expect(decoder.decode(items[0]!.raw)).toBe(first);
      expect(items[1]!.offset).toBe(text.length - entry({ id: "2", message: second }).length);
    }
  });

  it("applies the header limit to a folded label header as a whole", () => {
    const fold = `\r\n ${"L".repeat(1000)}`;
    const head = "From 1@xxx Tue Jul 08 09:44:28 +0000 2025\r\nX-GM-THRID: 1\r\n";
    const within = `X-Gmail-Labels: ${fold.repeat(60)}`;
    expect(split(`${head}${within}\r\n${first}\r\n`, 4096)).toHaveLength(1);
    const over = `X-Gmail-Labels: ${fold.repeat(70)}`;
    for (const size of [4096, 1_000_000])
      expect(failure(() => split(`${head}${over}\r\n${first}\r\n`, size))).toEqual({
        code: "takeout_header_limit",
        offset: 0,
      });
  });

  it("stops at a later entry with invalid Gmail headers, at that entry's offset", () => {
    const head = entry({ id: "1", message: first });
    const text = `${head}From 2@xxx Tue Jul 08 09:44:28 +0000 2025\r\nX-GM-THRID: 2\r\nSubject: x\r\n\r\nbody\r\n\r\n`;
    for (const size of [5, 10_000])
      expect(failure(() => split(text, size))).toEqual({
        code: "takeout_invalid_gmail_headers",
        offset: head.length,
      });
  });

  it("returns entries split before an error and throws it on the next call", () => {
    const head = entry({ id: "1", message: first });
    const bad = `From 2@xxx Tue Jul 08 09:44:28 +0000 2025\r\nX-GM-THRID: 2\r\nSubject: x\r\n\r\nbody\r\n\r\n`;
    const splitter = new TakeoutMboxSplitter();
    const items = splitter.push(encoder.encode(head + bad));
    expect(items.map((item) => item.offset)).toEqual([0]);
    expect(decoder.decode((items[0] as TakeoutEntry).raw)).toBe(first);
    const error = failure(() => splitter.end());
    expect(error).toEqual({ code: "takeout_invalid_gmail_headers", offset: head.length });
    expect(failure(() => splitter.push(encoder.encode(mbox)))).toEqual(error);
  });

  it("stops when a message has no final line break before the next entry", () => {
    const head = entry({ id: "1", message: first });
    const text = `${head.slice(0, -2)}${entry({ id: "2", message: second })}`;
    for (const size of [3, 10_000])
      expect(failure(() => split(text, size))).toEqual({
        code: "takeout_missing_separator",
        offset: head.length - 2,
      });
  });

  it("returns the same view when no line is escaped", () => {
    const raw = encoder.encode(first);
    expect(unescapeMboxrd(raw)).toBe(raw);
    expect(decoder.decode(unescapeMboxrd(encoder.encode(">From")))).toBe(">From");
    expect(decoder.decode(unescapeMboxrd(encoder.encode("x\n>From y")))).toBe("x\nFrom y");
  });

  it("accepts a message that ends in a bare LF, which gets only the separator CRLF", () => {
    const lf = "Subject: lf\r\n\r\nbody\n";
    const text =
      `${entry({ id: "1", message: first }).slice(0, -first.length - 2)}${lf}\r\n` +
      entry({ id: "2", message: second }) +
      `${entry({ id: "3", message: first }).slice(0, -first.length - 2)}${lf}\r\n`;
    for (const size of [1, 3, 10_000]) {
      const items = split(text, size) as TakeoutEntry[];
      expect(
        items.map((item) => decoder.decode(item.raw)),
        `chunk ${size}`,
      ).toEqual([lf, second, lf]);
    }
  });

  it("unescapes a message pushed in chunks of any size exactly as unescapeMboxrd does", () => {
    const samples = [
      "",
      ">",
      ">From",
      ">From ",
      "From x\n>From y\n>>From z\n>>>From \n",
      "a\r\n>From b\r\n> From c\r\n>Fro\r\n>>Frum\r\n>From",
      ">F>From x\n>>>>>>>>>>\n>>F\n\n>From \r\n",
      "line\n>From end without newline",
    ];
    // Synthetic noise over the bytes that matter, with a fixed seed.
    let seed = 7;
    const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    const alphabet = [">", "F", "r", "o", "m", " ", "\n", "\r", "x"];
    for (let n = 0; n < 200; n++)
      samples.push(
        Array.from({ length: 1 + Math.floor(random() * 60) }, () =>
          random() < 0.5 ? (random() < 0.5 ? ">From " : "\n>") : alphabet[Math.floor(random() * 9)],
        ).join(""),
      );
    for (const sample of samples) {
      const bytes = encoder.encode(sample);
      const want = decoder.decode(unescapeMboxrd(bytes));
      for (const size of [1, 2, 3, 5, 7, 64]) {
        const unescaper = new MboxrdUnescaper();
        let got = "";
        for (let i = 0; i < bytes.length; i += size)
          got += decoder.decode(unescaper.push(bytes.subarray(i, i + size)));
        got += decoder.decode(unescaper.end());
        expect(got, `${JSON.stringify(sample)} in chunks of ${size}`).toBe(want);
      }
    }
  });

  it("returns mboxrd-escaped bytes that unescapeMboxrd restores, keeping other lines", () => {
    const escaped =
      ">From the start\r\nSubject: x\r\n\r\n>From here\r\n>>From there\n>>>From far\r\n" +
      "> From spaced\r\n>x From\r\nFrom unescaped\r\n>From\r\n";
    const original =
      "From the start\r\nSubject: x\r\n\r\nFrom here\r\n>From there\n>>From far\r\n" +
      "> From spaced\r\n>x From\r\nFrom unescaped\r\n>From\r\n";
    const text = entry({ id: "1", message: escaped }) + entry({ id: "2", message: first });
    for (const size of [1, 5, 10_000]) {
      const items = split(text, size) as TakeoutEntry[];
      expect(
        items.map((item) => decoder.decode(item.raw)),
        `chunk ${size}`,
      ).toEqual([escaped, first]);
      expect(items.map((item) => decoder.decode(unescapeMboxrd(item.raw)))).toEqual([
        original,
        first,
      ]);
      expect(items[1]!.offset).toBe(entry({ id: "1", message: escaped }).length);
    }
  });

  it("stops at a stream cut off inside the last entry", () => {
    const whole = entry({ id: "1", message: first });
    const headers =
      "From 1@xxx Tue Jul 08 09:44:28 +0000 2025\r\nX-GM-THRID: 1\r\nX-Gmail-Labels: Inbox\r\n";
    for (const cut of [
      whole.slice(0, -2),
      whole.slice(0, -3),
      `${headers}Subject: x\r\n\r\nline1\r\n`,
      headers,
    ])
      expect(failure(() => split(cut))).toEqual({ code: "takeout_missing_separator", offset: 0 });
    expect(failure(() => split(headers.slice(0, -2)))).toEqual({
      code: "takeout_invalid_gmail_headers",
      offset: 0,
    });
  });

  it("stops at Gmail headers over the header limit", () => {
    const labels = "L".repeat(64 * 1024 + 10);
    const text = entry({ id: "1", labels, message: first });
    expect(failure(() => split(text, 4096))).toEqual({ code: "takeout_header_limit", offset: 0 });
  });

  it("applies the From_ and Gmail header line limits wherever a read ends", () => {
    // Pushes the stream cut at `cuts` and records every item and the error, if any.
    const outcome = (bytes: Uint8Array, cuts: number[]) => {
      const splitter = new TakeoutMboxSplitter();
      const items: unknown[] = [];
      const keep = (returned: TakeoutItem[]) =>
        items.push(
          ...returned.map((item) =>
            item.kind === "entry" ? { ...item, raw: decoder.decode(item.raw) } : item,
          ),
        );
      try {
        let at = 0;
        for (const cut of [...cuts, bytes.length]) {
          keep(splitter.push(bytes.subarray(at, cut)));
          at = cut;
        }
        keep(splitter.end());
        return { items };
      } catch (error) {
        if (!(error instanceof TakeoutMboxError)) throw error;
        return { items, error: { code: error.code, offset: error.offset } };
      }
    };
    // Line lengths exclude the CRLF: the From_ line may have 128 bytes (a valid one has
    // at most 60) and each Gmail header line 65,536.
    const line = (start: string, length: number, fill: string) => start.padEnd(length, fill);
    const fromLine = (length: number) =>
      line("From 2@xxx Tue Jul 08 09:44:28 +0000 2025", length, "z");
    const thread = (length: number) => line("X-GM-THRID: 2", length, "0");
    const labels = (length: number) => line("X-Gmail-Labels: ", length, "L");
    const cases: [string[], number, TakeoutMboxError["code"] | null][] = [
      [[fromLine(128), thread(13), labels(21)], 0, "takeout_invalid_from_line"],
      [[fromLine(129), thread(13), labels(21)], 0, "takeout_invalid_from_line"],
      [[fromLine(41), thread(65_536), labels(21)], 1, "takeout_invalid_gmail_headers"],
      [[fromLine(41), thread(65_537), labels(21)], 1, "takeout_header_limit"],
      [[fromLine(41), thread(13), labels(65_536)], 2, null],
      [[fromLine(41), thread(13), labels(65_537)], 2, "takeout_header_limit"],
    ];
    const after = entry({ id: "3", message: third });
    for (const [lines, target, code] of cases) {
      // A From_ line is only parsed where the stream starts; an invalid one later is body
      // text of the entry before it.
      const before = target === 0 ? "" : entry({ id: "1", message: first });
      const text = `${before}${lines.join("\r\n")}\r\n${second}\r\n${after}`;
      const bytes = encoder.encode(text);
      const start =
        before.length + lines.slice(0, target).reduce((sum, l) => sum + l.length + 2, 0);
      const cr = start + lines[target]!.length;
      const name = `${lines[target]!.slice(0, 5)}… of ${lines[target]!.length} bytes`;
      const whole = outcome(bytes, []);
      expect(whole.error?.code ?? null, name).toBe(code);
      expect(whole.items, name).toHaveLength((before ? 1 : 0) + (code ? 0 : 2));
      if (code) expect(whole.error?.offset, name).toBe(before.length);
      for (const cuts of [
        [cr + 1],
        [cr],
        [start + Math.floor((cr - start) / 2)],
        [cr + 1, cr + 2],
        [1, cr + 1],
      ])
        expect(outcome(bytes, cuts), `${name}, cut at ${cuts}`).toEqual(whole);
    }
  });

  it("ends once and refuses later pushes", () => {
    const splitter = new TakeoutMboxSplitter();
    splitter.push(encoder.encode(mbox));
    expect(splitter.end()).toHaveLength(1);
    expect(splitter.end()).toEqual([]);
    expect(() => splitter.push(encoder.encode("x"))).toThrow();
  });

  it("throws the first error again on every later call", () => {
    const splitter = new TakeoutMboxSplitter();
    splitter.push(encoder.encode(entry({ id: "1", message: first }).slice(0, -2)));
    const error = failure(() => splitter.end());
    expect(error.code).toBe("takeout_missing_separator");
    expect(failure(() => splitter.end())).toEqual(error);
    expect(failure(() => splitter.push(encoder.encode(mbox)))).toEqual(error);
  });
});
