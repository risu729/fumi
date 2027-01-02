// The receipt Workflow's image steps behind one request, for test/remote-image-timings.mjs.
import {
  IMAGE_PREFETCH_LIMITS,
  type ImagePrefetchEnvironment,
  planImagePrefetch,
  prefetchImages,
} from "../src/processing/mail-image-prefetch.ts";

export default {
  async fetch(request: Request, env: ImagePrefetchEnvironment): Promise<Response> {
    const { rawKey, fetch } = await request.json<{ rawKey: string; fetch: boolean }>();
    const { keys } = await planImagePrefetch(env, rawKey);
    let stored = 0;
    if (fetch)
      for (let start = 0; start < keys.length; start += IMAGE_PREFETCH_LIMITS.batch) {
        const batch = keys.slice(start, start + IMAGE_PREFETCH_LIMITS.batch);
        // oxlint-disable-next-line no-await-in-loop -- Batch after batch, as the Workflow does.
        stored += (await prefetchImages(env, rawKey, batch)).stored;
      }
    return Response.json({ planned: keys.length, stored });
  },
};
