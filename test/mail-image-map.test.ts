import { beforeEach, describe, expect, it } from "vitest";
import {
  IMAGE_MAP_LIMITS,
  clearImageMaps,
  imageMap,
  imageMapKey,
  keepImageMap,
} from "../src/mail/mail-image-map.ts";

describe("image maps of recently opened mails", () => {
  beforeEach(() => clearImageMaps());

  it("shares one clean between requests that ask while it runs", async () => {
    let cleans = 0;
    let finish!: (map: Map<string, string>) => void;
    const clean = () => {
      cleans++;
      return new Promise<Map<string, string>>((resolve) => {
        finish = resolve;
      });
    };
    const key = imageMapKey("mail_a", "html/a", "fumi.example.invalid");
    const asked = [imageMap(key, clean), imageMap(key, clean), imageMap(key, clean)];
    finish(new Map([["k", "https://img.example.com/a.png"]]));
    const maps = await Promise.all(asked);
    expect(cleans).toBe(1);
    expect(maps.map((map) => map.get("k"))).toEqual(Array(3).fill("https://img.example.com/a.png"));
  });

  it("forgets a failed clean so the next request tries again", async () => {
    const key = imageMapKey("mail_a", "html/a", "fumi.example.invalid");
    await expect(imageMap(key, () => Promise.reject(new Error("synthetic")))).rejects.toThrow();
    await expect(
      imageMap(key, () => {
        throw new Error("synthetic, thrown before a promise");
      }),
    ).rejects.toThrow();
    const map = await imageMap(key, async () => new Map([["k", "v"]]));
    expect(map.get("k")).toBe("v");
  });

  it("keys on the mail, its HTML part and the host", async () => {
    keepImageMap(imageMapKey("mail_a", "html/a", "fumi.example.invalid"), new Map([["k", "a"]]));
    let cleans = 0;
    const clean = async () => {
      cleans++;
      return new Map<string, string>();
    };
    await imageMap(imageMapKey("mail_a", "html/b", "fumi.example.invalid"), clean);
    await imageMap(imageMapKey("mail_b", "html/a", "fumi.example.invalid"), clean);
    await imageMap(imageMapKey("mail_a", "html/a", "other.example.invalid"), clean);
    expect(cleans).toBe(3);
    const kept = await imageMap(imageMapKey("mail_a", "html/a", "fumi.example.invalid"), clean);
    expect([cleans, kept.get("k")]).toEqual([3, "a"]);
  });

  it(`keeps the ${IMAGE_MAP_LIMITS.mails} most recently used maps`, async () => {
    const key = (index: number) => imageMapKey(`mail_${index}`, "html", "fumi.example.invalid");
    for (let index = 0; index < IMAGE_MAP_LIMITS.mails; index++)
      keepImageMap(key(index), new Map());
    let cleans = 0;
    const clean = async () => {
      cleans++;
      return new Map<string, string>();
    };
    // Using the oldest makes the second oldest the one to go.
    await imageMap(key(0), clean);
    keepImageMap(key(IMAGE_MAP_LIMITS.mails), new Map());
    await imageMap(key(0), clean);
    expect(cleans).toBe(0);
    await imageMap(key(1), clean);
    expect(cleans).toBe(1);
  });
});
