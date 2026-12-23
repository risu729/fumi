# Remote image timings

Measured on 2026-12-23 at 10:31 UTC for
[issue 479](https://github.com/risu729/fumi/issues/479), with synthetic mail and
the build of
[a8b0b85](https://github.com/risu729/fumi/commit/a8b0b854c4a9786ab83bcb3839b89e758c6936ca).
Fetching images at receipt
([ADR 0019](adr/0019-prefetch-remote-mail-images-at-receipt.md)) made the first
opening of a mail with 22 images faster, 142 ms instead of 531 ms (medians), and
kept the sender out of it. Every later opening within the day used the browser's
cache, in the same tab and in a new one, so fetching at receipt does not matter
there.

## Results

Each value covers 12 openings after a discarded warm-up round. "Images shown" is
the time from the navigation until every image is decoded and two animation
frames have passed.

| Images | Stored at receipt | First opening, median / slowest | Same tab again, median | New tab, median | Sender requests at first opening |
| ---: | --- | ---: | ---: | ---: | ---: |
| 3 | Yes | 99 / 114 ms | 99 ms | 92 ms | 0 of 36 |
| 3 | No | 191 / 215 ms | 83 ms | 89 ms | 36 of 36 |
| 22 | Yes | 142 / 155 ms | 100 ms | 94 ms | 0 of 264 |
| 22 | No | 531 / 546 ms | 83 ms | 103 ms | 264 of 264 |

The first opening was faster with stored images in all 12 rounds at both sizes.
An earlier run on the same machine gave medians within 10 ms of these.
The browser's cache served no image at a first opening and all of them (36 of 36
and 264 of 264) at every later one, with no sender request.

## Method

`mise run measure:images` repeats the measurement
([`test/remote-image-timings.mjs`](../test/remote-image-timings.mjs)). CI does
not run it.

1. The built Worker runs in Miniflare behind a stand-in for Cloudflare Access.
   A synthetic sender answers each image after 100 ms, about what
   [ADR 0019](adr/0019-prefetch-remote-mail-images-at-receipt.md#context) saw
   senders add.
2. Each mail is new, live and decided as not spam, with 3 or 22 image addresses
   of its own and the same 120 × 28 PNG behind each.
3. For both cases a second Worker over the same D1 and R2 calls
   `planImagePrefetch` and checks the number of keys. For the stored case it
   then runs `prefetchImages` in the Workflow's batches, and the script checks
   that every key was stored after one sender request each.
4. Chromium opens the mail page in a fresh browser context, again in the same
   tab, and in a new tab of that context. The order of the cases alternates
   between rounds.

Chromium must trust the local certificate. With `--ignore-certificate-errors`
it wrote no image to its cache in a trial round, so every later opening looked
like a miss.

## Limits

- Everything ran on one machine without network latency. The differences
  between the cases carry over better than the absolute times.
- The browser used HTTP/1.1 here, which allows six connections per host, so 22
  images waited in four turns for the sender. Over HTTP/2 or HTTP/3 the images
  can be requested at once, and the difference at 22 images is likely smaller.
- The time to fetch the images at receipt is not included. Until those steps
  finish, an opening fetches from the sender as before.
- Browsers may drop cached images before the day is over. Phones were not
  measured.
- Production was not measured here. An image the browser's cache answers never
  reaches the Worker, so its logs alone cannot give a cache hit rate.
