/** What every push about a mail shares: the devices it goes to and how mail's own text is
 * shown in it. */
import { resolveGrant } from "../shared/auth.ts";
import { hasScope, type MailPrincipal } from "../shared/principal.ts";
import { pushDevices, type StoredSubscription, type WebPushEnvironment } from "./web-push.ts";

export interface MailPushEnvironment extends WebPushEnvironment {
  MAIL_ARCHIVE: R2Bucket;
  MAIL_GRANTS: string;
}

export const PUSH_TEXT_LIMITS = {
  /** Characters of an address in the title.
   * Choice: a phone shows some 40. What the service encrypts has to stay below its 4 KB. */
  titleCharacters: 120,
  /** Characters of the subject in the text. Choice: three lines, as for the title. */
  subjectCharacters: 120,
} as const;

/** Control, direction and invisible characters, removed from notification text: the
 * sender and subject are untrusted. */
const HIDDEN =
  // oxlint-disable-next-line no-control-regex -- Removing them is the point.
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\ufff9-\ufffb]/g;

export function clip(value: string, characters: number): string {
  const all = Array.from(value.replace(HIDDEN, ""));
  return all.length > characters ? `${all.slice(0, characters - 1).join("")}…` : all.join("");
}

export function subjectText(subject: unknown): string {
  return typeof subject === "string"
    ? subject.replace(HIDDEN, " ").replace(/\s+/g, " ").trim()
    : "";
}

export type PushRecipient = { principal: MailPrincipal; devices: StoredSubscription[] };

/** The devices to push to: of every principal with a subscription whose grant still reads
 * mail (a revoked grant gets nothing). */
export async function readRecipients(
  env: MailPushEnvironment,
  db: D1DatabaseSession,
): Promise<PushRecipient[]> {
  const { results } = await db
    .prepare("SELECT DISTINCT principal_id FROM web_push_subscriptions ORDER BY principal_id")
    .all<{ principal_id: string }>();
  const principals = results.flatMap(({ principal_id }) => {
    const principal = resolveGrant(env.MAIL_GRANTS, principal_id);
    return principal && hasScope(principal, "mail:read") ? [principal] : [];
  });
  return Promise.all(
    principals.map(async (principal) => ({
      principal,
      devices: await pushDevices(env, principal),
    })),
  );
}
