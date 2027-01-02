import { archivedObject } from "../src/catalog/archive-key.ts";
import { indexArchiveSource } from "../src/catalog/reconcile.ts";

/** Records what R2 holds of every mail in the archive, in the order of their keys. */
export async function observeArchive(env: {
  MAIL_ARCHIVE: R2Bucket;
  MAIL_CATALOG: D1Database;
}): Promise<{ indexed: number; issues: number }> {
  const rawKeys = new Set<string>();
  let cursor: string | undefined;
  do {
    // oxlint-disable-next-line no-await-in-loop -- Pages follow each other.
    const page = await env.MAIL_ARCHIVE.list({ prefix: "ingest/", ...(cursor ? { cursor } : {}) });
    for (const object of page.objects) {
      const part = archivedObject(object.key);
      if (part) rawKeys.add(part.rawKey);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  const total = { indexed: 0, issues: 0 };
  for (const rawKey of rawKeys) {
    // oxlint-disable-next-line no-await-in-loop -- Two observations at once refuse each other.
    const result = await indexArchiveSource(env.MAIL_ARCHIVE, env.MAIL_CATALOG, rawKey);
    total.indexed += result.indexed;
    total.issues += result.issues;
  }
  return total;
}
