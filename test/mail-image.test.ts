import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../src/auth.ts";
import {
  MAIL_IMAGE_LIMITS,
  mailImage,
  proxiedImage,
  proxiedStyle,
  trackingImage,
} from "../src/mail-image.ts";
import type { MailPrincipal } from "../src/principal.ts";

const own = "mail.example.invalid";
const reader: MailPrincipal = { id: "user:synthetic", scopes: ["mail:read"], fromAddresses: [] };
const proxied = (url: string) => `/api/web/image?url=${encodeURIComponent(url)}`;
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const ascii = (text: string) => Uint8Array.from([...text], (character) => character.charCodeAt(0));

const imageRequest = (
  url: string,
  init: { method?: string; dest?: string; site?: string } = {},
): Request =>
  new Request(`https://${own}${proxied(url)}`, {
    method: init.method ?? "GET",
    headers: {
      "sec-fetch-dest": init.dest ?? "image",
      "sec-fetch-site": init.site ?? "same-origin",
    },
  });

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
  it("points a public http(s) image at fumi's route and leaves the rest out", () => {
    expect(proxiedImage("https://img.example.com/logo.png", own)).toBe(
      proxied("https://img.example.com/logo.png"),
    );
    expect(proxiedImage(" //img.example.com/a.png?x=1&y=2 ", own)).toBe(
      proxied("https://img.example.com/a.png?x=1&y=2"),
    );
    expect(proxiedImage("http://img.example.com/a.png", own)).toBe(
      proxied("http://img.example.com/a.png"),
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
      "https://img.example.com/unsubscribe.png",
      "https://img.example.com/login/banner.png",
      "https://worker.example.workers.dev/x.png",
    ])
      expect(proxiedImage(refused, own), refused).toBeNull();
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
    ])
      expect(image(tracker), JSON.stringify(tracker)).toBe(true);
    for (const path of [
      "https://u.example.com/wf/open?upn=abc",
      "https://x.list-manage.example.com/track/open.php?u=1",
      "https://t.example.com/trk/open",
      "https://t.example.com/e/open.gif",
      "https://t.example.com/pixel.png",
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
    ])
      expect(image(kept), JSON.stringify(kept)).toBe(false);
    for (const path of [
      "https://img.example.com/opened-box.png",
      "https://img.example.com/open/now.png",
      "https://img.example.com/pixel-art.png",
      "https://img.example.com/track/opening.jpg",
    ])
      expect(image({}, path), path).toBe(false);
  });

  it("points images in inline CSS at fumi's route", () => {
    expect(
      proxiedStyle(
        `background:url(https://img.example.com/a.png) no-repeat; background-image: URL( "//img.example.com/b.png" ), url('/c.png'), url("data:image/gif;base64,R0lG\nODlh"), url(data:image/svg+xml;base64,PHN2Zz4=)`,
        own,
      ),
    ).toBe(
      `background:url("${proxied("https://img.example.com/a.png")}") no-repeat; background-image: url("${proxied("https://img.example.com/b.png")}"), none, url("data:image/gif;base64,R0lGODlh"), none`,
    );
    // What it does not read stays for the frame's policy to refuse.
    expect(proxiedStyle("background: \\75rl(https://img.example.com/a.png)", own)).toBe(
      "background: \\75rl(https://img.example.com/a.png)",
    );
  });

  it("serves an image fetched without cookies or referrer, typed by its first bytes", async () => {
    const send = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(png, { headers: { "Content-Type": "application/octet-stream" } }),
    );
    const response = await mailImage(imageRequest("https://img.example.com/logo.png"), reader, {
      fetch: send as typeof fetch,
    });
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
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe("https://img.example.com/logo.png");
    expect([...new Headers(init?.headers)]).toEqual([]);
    expect(init?.redirect).toBe("manual");

    const head = await mailImage(
      imageRequest("https://img.example.com/logo.png", { method: "HEAD" }),
      reader,
      { fetch: send as typeof fetch },
    );
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();

    for (const [bytes, type] of [
      [Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]), "image/jpeg"],
      [ascii("GIF89a\u0001\u0000"), "image/gif"],
      [ascii("RIFF\u0000\u0000\u0000\u0000WEBPVP8 "), "image/webp"],
      [ascii("\u0000\u0000\u0000\u001cftypavif"), "image/avif"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- One small case at a time.
      const typed = await mailImage(imageRequest("https://img.example.com/x"), reader, {
        fetch: async () => new Response(bytes, { headers: { "Content-Type": "image/png" } }),
      });
      expect(typed.headers.get("Content-Type")).toBe(type);
    }
  });

  it("refuses what is not an image request from fumi, or not an image", async () => {
    const send = vi.fn(async () => new Response(png));
    const options = { fetch: send as typeof fetch };
    const url = "https://img.example.com/logo.png";
    expect(
      await refusal(mailImage(imageRequest(url, { method: "POST" }), reader, options)),
    ).toEqual({ status: 405, code: "method_not_allowed" });
    for (const init of [
      { dest: "document" },
      { dest: "iframe" },
      { dest: "empty" },
      { site: "cross-site" },
      { site: "none" },
    ])
      // oxlint-disable-next-line no-await-in-loop -- One small case at a time.
      expect(await refusal(mailImage(imageRequest(url, init), reader, options))).toEqual({
        status: 403,
        code: "cross_site_request",
      });
    expect(
      await refusal(mailImage(imageRequest(url), { ...reader, scopes: ["mail:draft"] }, options)),
    ).toEqual({ status: 403, code: "forbidden" });
    for (const refused of [
      "",
      "/relative.png",
      `https://${own}/api/web/fn/x`,
      "https://10.0.0.1/x.png",
      "https://img.example.com/unsubscribe.png",
      // Not as the cleaner writes it.
      "HTTPS://IMG.EXAMPLE.COM/logo.png",
    ])
      // oxlint-disable-next-line no-await-in-loop -- One small case at a time.
      expect(await refusal(mailImage(imageRequest(refused), reader, options)), refused).toEqual({
        status: 400,
        code: "invalid_image_url",
      });
    expect(send).not.toHaveBeenCalled();

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const answer of [
      () =>
        new Response("<!doctype html><p>Sign in</p>", { headers: { "Content-Type": "image/png" } }),
      () =>
        new Response(`<svg xmlns="http://www.w3.org/2000/svg"/>`, {
          headers: { "Content-Type": "image/svg+xml" },
        }),
      () => new Response(null, { status: 404 }),
      () => new Response(null, { status: 302, headers: { Location: "https://10.0.0.1/x.png" } }),
      () => new Response(null, { status: 302, headers: { Location: `https://${own}/x.png` } }),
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
        await refusal(mailImage(imageRequest(url), reader, { fetch: async () => answer() })),
      ).toEqual({ status: 502, code: "image_unavailable" });
    // The log names the outcome, never the address.
    const logged = warn.mock.calls.map(([line]) => String(line));
    expect(logged).toHaveLength(7);
    for (const line of logged) expect(line).not.toContain("example");
    expect(logged.map((line) => JSON.parse(line).outcome)).toEqual([
      "pending_html",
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
