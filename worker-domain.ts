/**
 * The Cloudflare zone of the Worker's hostname, `fumi.takuk.me`, which risu729/infra
 * manages. The link policy refuses this zone and every name under it, because a
 * Worker's fetch to its own zone can reach the origin directly and skip the zone's
 * Access and WAF rules.
 */
export const workerZone = "takuk.me";
