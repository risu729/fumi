import * as v from "valibot";

const body = v.optional(v.nullable(v.string()), null);
const bodyJson = v.pipe(v.string(), v.parseJson(), v.object({ text: body, html: body }));

/** The bodies of a mail as its extraction stored them in R2 (`body_json_key`), or null when
 * the object holds something else. */
export function readBodyJson(json: string): { text: string | null; html: string | null } | null {
  const parsed = v.safeParse(bodyJson, json);
  return parsed.success ? parsed.output : null;
}
