import { offerSmsOwners } from "../routing/routing-dispatch-ingress.ts";
import { routingRuntime } from "../routing/routing-runtime.ts";

/**
 * Offers a newly stored SMS to its exclusive owners in the ingest request's `waitUntil`
 * (ADR 0014). Logs fixed states and milliseconds since receipt only, never the SMS.
 * Anything that fails here is left to the scheduled pass.
 */
export async function offerStoredSms(env: Env, rawKey: string, receivedAt: string) {
  const received = Date.parse(receivedAt);
  // `sms/<date>/<uuid>/raw.json` is the SMS `sms_<uuid>`: an identifier, not content.
  const smsId = `sms_${rawKey.split("/")[2] ?? ""}`;
  try {
    const offered = await offerSmsOwners(env, rawKey, routingRuntime(env));
    if (offered.status === "no_owner" || offered.status === "inactive") return;
    const { firstSentAt, ...outcome } =
      offered.status === "offered" ? offered : { ...offered, firstSentAt: 0 };
    console.log(
      JSON.stringify({
        event: "sms_owner",
        smsId,
        ...outcome,
        ...(firstSentAt ? { firstOfferMs: firstSentAt - received } : {}),
        elapsedMs: Date.now() - received,
      }),
    );
  } catch {
    console.error(JSON.stringify({ event: "sms_owner", status: "deferred", smsId }));
  }
}
