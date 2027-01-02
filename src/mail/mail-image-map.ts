// The remote images of recently opened mails, address by key (ADR 0019 decision 1). The
// frame route cleans a mail once; the image requests of the same opening reuse its map,
// and when they arrive before it (another isolate served the frame), they share one clean
// instead of cleaning once each. Without this, a mail with 20 images was cleaned 20 times
// at once and the copies queued on the Worker's CPU (measured 2026-12-11: 3.9 s).
//
// Only this isolate's memory holds the maps: a deploy empties it, so a change to the
// cleaner or the tracking rules applies at once, and nothing outside the Worker can write
// to it (the zone's Cache API is shared by every Worker in the zone).

export const IMAGE_MAP_LIMITS = {
  /** How many mails' maps are kept; the least recently used goes first.
   * Choice: one person opens a few mails at a time, and a map is at most 100 addresses. */
  mails: 16,
} as const;

export type ImageMap = ReadonlyMap<string, string>;

const maps = new Map<string, Promise<ImageMap>>();

/**
 * Which map a request needs: the mail, the object key of the HTML part it serves
 * (content-addressed, so a new extraction is a new map) and fumi's host, which decides
 * which addresses the cleaner keeps.
 */
export function imageMapKey(mailId: string, htmlKey: string, host: string): string {
  return `${mailId}\n${htmlKey}\n${host}`;
}

function keep(key: string, map: Promise<ImageMap>): void {
  maps.delete(key);
  maps.set(key, map);
  for (const oldest of maps.keys()) {
    if (maps.size <= IMAGE_MAP_LIMITS.mails) break;
    maps.delete(oldest);
  }
}

/**
 * The map under `key`, or the one `clean` makes. Requests that ask while `clean` runs wait
 * for the same promise. A failed clean is forgotten, so the next request tries again;
 * `clean` should resolve to an empty map for a mail whose frame shows text, so that is
 * kept like any other answer.
 */
export function imageMap(key: string, clean: () => Promise<ImageMap>): Promise<ImageMap> {
  const kept = maps.get(key);
  if (kept !== undefined) {
    keep(key, kept);
    return kept;
  }
  const made = (async () => clean())();
  keep(key, made);
  made.catch(() => {
    if (maps.get(key) === made) maps.delete(key);
  });
  return made;
}

/** Keep a map the frame route has just made, for the image requests that follow. */
export function keepImageMap(key: string, map: ImageMap): void {
  keep(key, Promise.resolve(map));
}

/** Forget every map. For tests. */
export function clearImageMaps(): void {
  maps.clear();
}
