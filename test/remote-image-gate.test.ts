import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  mayFetchAtReceipt,
  mayLoadRemoteImages,
  SPAM_BOOLEAN_READY,
} from "../src/remote-image-gate.ts";

describe("remote image gate (ADR 0019)", () => {
  it("loads at opening but fetches nothing at receipt until the spam boolean exists", async () => {
    // Fetching spam's images at receipt would tell its sender the address is live (owner,
    // 2026-12-12 04:51 UTC), so the receipt side fails closed.
    expect(SPAM_BOOLEAN_READY).toBe(false);
    expect(await mayLoadRemoteImages(env, "mail_synthetic")).toBe(true);
    expect(await mayFetchAtReceipt(env, "mail_synthetic")).toBe(false);
  });
});
