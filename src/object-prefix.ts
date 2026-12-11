// Its own module: the mail preview and the web client's mail page both read body parts
// this way, and src/mail-preview.ts imports from src/mail-read.ts.

/** The first bytes of an object as text; a cut multi-byte character is dropped. */
export async function objectPrefix(bucket: R2Bucket, key: string, length: number) {
  let object: R2ObjectBody | null;
  try {
    object = await bucket.get(key, { range: { offset: 0, length } });
  } catch (error) {
    // A range on an empty object can be refused as unsatisfiable: an empty part is "".
    if ((await bucket.head(key))?.size === 0) return { text: "", truncated: false };
    throw error;
  }
  if (!object) return null;
  const text = new TextDecoder().decode(await object.arrayBuffer());
  // `size` is the whole object's, also for a range.
  const truncated = object.size > length;
  return { text: truncated ? text.replace(/�+$/, "") : text, truncated };
}
