// The receipt Workflow's image steps behind one request, for test/remote-image-timings.mjs.
import {
  IMAGE_PREFETCH,
  type ImagePrefetchEnvironment,
  planImagePrefetch,
  prefetchImages,
} from "../src/mail-image-prefetch.ts";

export default {
  async fetch(request: Request, env: ImagePrefetchEnvironment): Promise<Response> {
    const { rawKey, fetch } = await request.json<{ rawKey: string; fetch: boolean }>();
    const { keys } = await planImagePrefetch(env, rawKey);
    let stored = 0;
    for (let start = 0; fetch && start < keys.length; start += IMAGE_PREFETCH.batch)
      stored +=
        // oxlint-disable-next-line no-await-in-loop -- Batch after batch, as the Workflow does.
        (await prefetchImages(env, rawKey, keys.slice(start, start + IMAGE_PREFETCH.batch))).stored;
    return Response.json({ planned: keys.length, stored });
  },
};
