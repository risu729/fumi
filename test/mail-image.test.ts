import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../src/shared/auth.ts";
import {
  directImage,
  imageKey,
  imagesInStyle,
  inlineImageResponse,
  inlinePart,
  MAIL_IMAGE_LIMITS,
  MAIL_IMAGE_USER_AGENT,
  remoteImage,
  remoteImageResponse,
  trackingImage,
} from "../src/mail/mail-image.ts";

const own = "mail.example.invalid";
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const ascii = (text: string) => Uint8Array.from([...text], (character) => character.charCodeAt(0));

async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(HttpError);
  const { status, code } = error as HttpError;
  return { status, code };
}

describe("remote images in mail", () => {
  it("lets fumi fetch a public http(s) image and nothing else", async () => {
    expect(remoteImage("https://img.example.com/logo.png", own)).toBe(
      "https://img.example.com/logo.png",
    );
    expect(remoteImage(" //img.example.com/a.png?x=1&y=2 ", own)).toBe(
      "https://img.example.com/a.png?x=1&y=2",
    );
    expect(remoteImage("http://IMG.example.com/a.png#x", own)).toBe("http://img.example.com/a.png");
    // fumi's own host, also where the link policy would not refuse it.
    for (const refused of [
      "https://fumi.example.com/api/web/fn/x",
      "https://FUMI.example.com./x.png",
    ])
      expect(remoteImage(refused, "fumi.example.com"), refused).toBeNull();
    expect(remoteImage("https://img.example.com/x.png", "fumi.example.com")).not.toBeNull();
    // Words that stop a link stop no image: `logo-new` compacts to `logonew`.
    for (const kept of [
      "https://img.example.com/login/banner.png",
      "https://img.example.com/logo-new2024.png",
      "https://img.example.com/confirm.png",
      "https://img.example.com/a.png?verified=1",
    ])
      expect(remoteImage(kept, own), kept).toBe(kept);
    expect(await imageKey("https://img.example.com/logo.png")).toMatch(/^[0-9a-f]{32}$/);
    expect(await imageKey("https://img.example.com/logo.png")).not.toBe(
      await imageKey("https://img.example.com/logo.png?x"),
    );
    for (const refused of [
      "/relative.png",
      "relative.png",
      "cid:part1@example.com",
      "data:image/svg+xml,<svg/>",
      "javascript:alert(1)",
      `https://${own}/api/web/fn/x`,
      `https://${own}./x.png`,
      "https://MAIL.EXAMPLE.INVALID/x.png",
      "https://10.0.0.1/x.png",
      "https://localhost/x.png",
      "https://img.example.com:8443/x.png",
      "https://user@img.example.com/x.png",
      "https://worker.example.workers.dev/x.png",
    ])
      expect(remoteImage(refused, own), refused).toBeNull();
  });

  it("lets the browser ask a sender only for an image that looks shared", () => {
    for (const shared of [
      "https://www.example.com/htmlmail_img/smc/rm/img/logo.png",
      "https://www.example.com/mailmaga/limit_notice_240112/img/btn_01.png",
      "https://www.example.com/mail/2026/1226_ol.jpg",
      "https://img.example.com/logo-new2024.png",
    ])
      expect(directImage(shared), shared).toBe(true);
    for (const refused of [
      "http://img.example.com/logo.png",
      "https://img.example.com/logo.png?u=1",
      "https://img.example.com/logo.png?",
      "https://img.example.com/logo.png#x",
      // As a policy source these would allow everything under them.
      "https://img.example.com/",
      "https://img.example.com",
      "https://img.example.com/mail/",
      `https://img.example.com/${"mail/".repeat(40)}logo.png`,
      "https://u8f3c9e1b2d4f6a7c8d9.example.com/logo.png",
      "https://user@img.example.com/logo.png",
      // One recipient's number, a hash, a UUID, a token.
      "https://img.example.com/u/1234567890/logo.png",
      "https://img.example.com/191459bfef508f36.png",
      "https://img.example.com/0f3e3589-881f-40cf-b251-a6858f2e878d/logo.png",
      "https://img.example.com/ABl7ImQiOjUxMDAsInQiOjM2NSwicyI6MTF9/logo.png",
      "https://img.example.com/%6Cogo.png",
      "https://img.example.com/a;b.png",
      "https://img.example.com/a,b.png",
      "https://img.example.com/open.gif",
      "https://img.example.com/wf/open",
      // The site's cookies may go with it: words that act stay out.
      "https://img.example.com/logout/confirm.png",
      "https://img.example.com/login.png",
      "https://10.0.0.1/logo.png",
      "https://img.example.com:8443/logo.png",
      "https://fumi.takuk.me/logo.png",
      "not an address",
    ])
      expect(directImage(refused), refused).toBe(false);
  });

  it("finds the image part a cid: address names", () => {
    const inline = new Map([
      ["logo@example.invalid", 0],
      ["Stamp.Part@Example.invalid", 3],
      ["a b/c@example.invalid", 5],
    ]);
    expect(inlinePart("cid:logo@example.invalid", inline)).toBe(0);
    expect(inlinePart(" CID:logo@example.invalid ", inline)).toBe(0);
    // Percent-encoded, as RFC 2392 writes it, and in another case.
    expect(inlinePart("cid:a%20b%2Fc@example.invalid", inline)).toBe(5);
    expect(inlinePart("cid:stamp.part@example.INVALID", inline)).toBe(3);
    // Written as the Content-ID is, or with its angle brackets.
    expect(inlinePart("cid:a b/c@example.invalid", inline)).toBe(5);
    expect(inlinePart("cid:<logo@example.invalid>", inline)).toBe(0);
    expect(inlinePart("cid:%3Clogo@example.invalid%3E", inline)).toBe(0);
    expect(inlinePart("cid:%41@example.invalid", new Map([["%41@example.invalid", 7]]))).toBe(7);
    for (const none of [
      "cid:",
      "cid:other@example.invalid",
      "cid:%E0%A4%A",
      "logo@example.invalid",
      "https://x/cid:logo@example.invalid",
    ])
      expect(inlinePart(none, inline), none).toBeNull();
  });

  it("serves an image part only when its first bytes are a raster image, typed by them", async () => {
    const response = inlineImageResponse(png, false);
    expect(Object.fromEntries(response.headers)).toEqual({
      "cache-control": "no-store",
      "content-disposition": "attachment",
      "content-length": String(png.byteLength),
      "content-security-policy": "default-src 'none'; sandbox",
      "content-type": "image/png",
      "cross-origin-resource-policy": "same-origin",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(png);
    expect(inlineImageResponse(png, true).body).toBeNull();
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
    expect(inlineImageResponse(jpeg, false).headers.get("content-type")).toBe("image/jpeg");
    for (const bytes of [
      ascii("<svg/>"),
      ascii("<html>"),
      ascii("\u0000\u0000\u0000\u001cftypavif\u0000\u0000\u0000\u0000avifmif1"),
      new Uint8Array(),
    ])
      expect(() => inlineImageResponse(bytes, false)).toThrow(
        expect.objectContaining({ status: 404 }),
      );
  });

  it("finds images that are plainly there to report the opening", () => {
    const image = (attributes: Record<string, string>, src = "https://img.example.com/a.png") =>
      trackingImage(new Map(Object.entries(attributes)), src);
    for (const tracker of [
      { width: "1", height: "1" },
      { width: "0", height: "0" },
      { width: "2px", height: " 1 " },
      { width: "1" },
      { height: "1" },
      { style: "width:1px;height:1px" },
      { width: "300", height: "100", style: "WIDTH: 1PX !important; height: 0" },
      { style: "display: none" },
      { style: "display:none !important" },
      { style: "visibility: hidden" },
      { style: "opacity: 0" },
      { style: "opacity: 0.0" },
      { style: "max-height: 0" },
      { hidden: "" },
      { hidden: "", class: "x" },
      { style: "opacity: -1" },
      { style: "opacity: 0e1" },
      { style: "opacity: 0%" },
      { class: " ", style: "display: none" },
      { style: "width: 0; height: auto" },
      { width: "0", height: "100%" },
      { style: "width: .0; height: 40px" },
      { style: "height: -0px; width: 300px" },
      { class: "logo", width: "1", height: "1" },
    ])
      expect(image(tracker), JSON.stringify(tracker)).toBe(true);
    for (const path of [
      "https://u.example.com/wf/open?upn=abc",
      "https://x.list-manage.example.com/track/open.php?u=1",
      "https://t.example.com/trk/open",
      "https://t.example.com/e/open.gif",
      "https://t.example.com/pixel.png",
      "https://t.example.com/open.gif",
      "https://t.example.com/Beacon.GIF",
    ])
      expect(image({}, path), path).toBe(true);
    for (const kept of [
      {},
      { width: "600", height: "1" },
      { width: "1", height: "20" },
      { width: "100%", height: "1" },
      { width: "3", height: "3" },
      { style: "width: 1px; height: 40px" },
      { style: "display: block; opacity: 0.5" },
      { style: "visibility: visible" },
      { style: "opacity:" },
      { style: "opacity: 0.05" },
      // Hidden by its inline style, but the mail's style sheet may show it by its class
      // or ID (images meant for phones only).
      { class: "mobile", style: "display:none;max-height:0" },
      { id: "wide", style: "visibility: hidden" },
      // The usual phone-only pattern: a style sheet sizes it by its class.
      { class: "m", style: "display:none;width:0;max-height:0" },
    ])
      expect(image(kept), JSON.stringify(kept)).toBe(false);
    for (const path of [
      "https://img.example.com/opened-box.png",
      "https://img.example.com/open/now.png",
      "https://img.example.com/pixel-art.png",
      "https://img.example.com/icons/open.png",
      "https://img.example.com/track/opening.jpg",
    ])
      expect(image({}, path), path).toBe(false);
  });

  it("gives every image in inline CSS to fumi", async () => {
    const asked: string[] = [];
    const image = async (address: string) => {
      asked.push(address);
      const remote = remoteImage(address, own);
      return remote === null ? null : `/image/${remote.slice(-5)}`;
    };
    expect(
      await imagesInStyle(
        `background:url(https://img.example.com/a.png) no-repeat; background-image: URL( "//img.example.com/b.png" ), url('/c.png'), url("data:image/gif;base64,R0lG\nODlh"), url(data:image/svg+xml;base64,PHN2Zz4=)`,
        image,
      ),
    ).toBe(
      `background:url("/image/a.png") no-repeat; background-image: url("/image/b.png"), none, url("data:image/gif;base64,R0lGODlh"), none`,
    );
    expect(asked).toEqual([
      "https://img.example.com/a.png",
      "//img.example.com/b.png",
      "/c.png",
      "data:image/svg+xml;base64,PHN2Zz4=",
    ]);
    // What it does not read stays for the frame's policy to refuse.
    expect(await imagesInStyle("background: \\75rl(https://img.example.com/a.png)", image)).toBe(
      "background: \\75rl(https://img.example.com/a.png)",
    );
  });

  it("serves an image fetched without cookies or referrer, typed by its first bytes", async () => {
    const send = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(png, { headers: { "Content-Type": "application/octet-stream" } }),
    );
    const url = "https://img.example.com/logo.png";
    const response = await remoteImageResponse(url, false, { fetch: send as typeof fetch });
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(png);
    expect(Object.fromEntries(response.headers)).toEqual({
      "cache-control": "private, max-age=86400",
      "content-disposition": "attachment",
      "content-length": String(png.byteLength),
      "content-security-policy": "default-src 'none'; sandbox",
      "content-type": "image/png",
      "cross-origin-resource-policy": "same-origin",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
    expect(send).toHaveBeenCalledTimes(1);
    const [asked, init] = send.mock.calls[0]!;
    expect(asked).toBe(url);
    // Only what it accepts and fumi's own name: no cookie, referrer, or anything of the
    // owner's browser.
    expect([...new Headers(init?.headers)]).toEqual([
      ["accept", "image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9"],
      ["user-agent", MAIL_IMAGE_USER_AGENT],
    ]);
    expect(init?.redirect).toBe("manual");

    const head = await remoteImageResponse(url, true, { fetch: send as typeof fetch });
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();

    for (const [bytes, type] of [
      [Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]), "image/jpeg"],
      [ascii("GIF87a\u0001\u0000"), "image/gif"],
      [ascii("RIFF\u0000\u0000\u0000\u0000WEBPVP8 "), "image/webp"],
      [ascii("\u0000\u0000\u0000\u001cftypavif\u0000\u0000\u0000\u0000avifmif1"), "image/avif"],
      // An AVIF whose major brand is the generic one names `avif` as compatible.
      [ascii("\u0000\u0000\u0000\u001cftypmif1\u0000\u0000\u0000\u0000mif1avif"), "image/avif"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- One small case at a time.
      const typed = await remoteImageResponse(url, false, {
        fetch: async () => new Response(bytes, { headers: { "Content-Type": "image/png" } }),
      });
      expect(typed.headers.get("Content-Type")).toBe(type);
    }
  });

  it("follows a redirect to a path with an action word", async () => {
    const asked: string[] = [];
    const response = await remoteImageResponse("http://img.example.com/a.png", false, {
      fetch: async (url) => {
        asked.push(String(url));
        return asked.length === 1
          ? new Response(null, { status: 302, headers: { Location: "/login/a.png" } })
          : new Response(png);
      },
    });
    expect(response.status).toBe(200);
    expect(asked).toEqual(["http://img.example.com/a.png", "http://img.example.com/login/a.png"]);
  });

  it("answers 502 for what is not an image, and logs no address", async () => {
    const url = "https://img.example.com/logo.png";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const answer of [
      () =>
        new Response("<!doctype html><p>Sign in</p>", { headers: { "Content-Type": "image/png" } }),
      () =>
        new Response(`<svg xmlns="http://www.w3.org/2000/svg"/>`, {
          headers: { "Content-Type": "image/svg+xml" },
        }),
      // An `ftyp` box of another kind: a video.
      () => new Response(ascii("\u0000\u0000\u0000\u0018ftypisom\u0000\u0000\u0000\u0000isommp41")),
      () => new Response(null, { status: 404 }),
      () => new Response(null, { status: 302, headers: { Location: "https://10.0.0.1/x.png" } }),
      () =>
        new Response(null, { status: 302, headers: { Location: "https://fumi.takuk.me/x.png" } }),
      () =>
        new Response(new Uint8Array(MAIL_IMAGE_LIMITS.maxBytes + 1), {
          headers: { "Content-Type": "image/png" },
        }),
      () => {
        throw new TypeError("network");
      },
    ])
      expect(
        // oxlint-disable-next-line no-await-in-loop -- One small case at a time.
        await refusal(remoteImageResponse(url, false, { fetch: async () => answer() })),
      ).toEqual({ status: 502, code: "image_unavailable" });
    const logged = warn.mock.calls.map(([line]) => String(line));
    for (const line of logged) expect(line).not.toContain("example");
    expect(logged.map((line) => JSON.parse(line).outcome)).toEqual([
      "pending_html",
      "not_an_image",
      "not_an_image",
      "http_404",
      "blocked_destination",
      "blocked_destination",
      "too_large",
      "network_error",
    ]);
    warn.mockRestore();
  });
});
