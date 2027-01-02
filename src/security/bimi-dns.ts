// The DNS half of the BIMI check (ADR 0018, docs/bimi.md): whether a From domain's DMARC
// policy is enforced, judged from DNS under RFC 9989, and which BIMI record applies
// (draft-brand-indicators-for-message-identification, section 7.3). Lookups go through
// a `ResolveTxt` (the DNS over HTTPS resolver of `dkim.ts` in production).

import type { ResolveTxt } from "./dkim.ts";

const DMARC_WALK_LIMITS = {
  /** Names that the tree walk asks at most. Standard: RFC 9989, section 4.10. */
  queries: 8,
  /** A name of this many labels or more is cut. Standard: RFC 9989, section 4.10. */
  shortenFrom: 8,
  /** It is cut to its last labels, this many, after the name itself.
   * Standard: RFC 9989, section 4.10. */
  shortenTo: 7,
} as const;

export type DmarcPolicy = "none" | "quarantine" | "reject";

export interface DmarcRecord {
  domain: string;
  p: DmarcPolicy;
  /** Absent when the record has none. */
  sp?: DmarcPolicy;
  /** `t=y`: test mode. */
  testing: boolean;
  /** RFC 7489's `pct` when present (RFC 9989 dropped it). */
  pct?: number;
  /** `psd=y` / `psd=n` when present. */
  psd?: "y" | "n";
}

/** What the DMARC check used, as kept with a mail. */
export interface DmarcFacts {
  /** The domain whose record gave the policy. */
  policyDomain: string;
  /** The policy that applies to the From domain (`p`, or `sp` for a subdomain). */
  policy: DmarcPolicy;
  organizationalDomain: string;
  /** The organizational domain's own `p`. */
  organizationalPolicy: DmarcPolicy;
  enforced: boolean;
}

/** RFC 7489 / RFC 9989 tag list; null for a record that is not DMARC or is malformed. */
export function parseDmarcRecord(domain: string, text: string): DmarcRecord | null {
  const tags = tagList(text);
  if (!tags || tags.get("v") !== "DMARC1") return null;
  const policy = (value: string | undefined): DmarcPolicy | undefined => {
    const lower = value?.toLowerCase();
    return lower === "none" || lower === "quarantine" || lower === "reject" ? lower : undefined;
  };
  // RFC 9989 makes `p` optional (an absent or unknown `p` reads as `none` when the record
  // is otherwise valid).
  const record: DmarcRecord = {
    domain,
    p: policy(tags.get("p")) ?? "none",
    testing: tags.get("t")?.toLowerCase() === "y",
  };
  const sp = policy(tags.get("sp"));
  if (sp) record.sp = sp;
  const pct = tags.get("pct");
  if (pct !== undefined) {
    const value = /^\d{1,3}$/.test(pct) ? Number(pct) : Number.NaN;
    record.pct = value >= 0 && value <= 100 ? value : 0;
  }
  const psd = tags.get("psd")?.toLowerCase();
  if (psd === "y" || psd === "n") record.psd = psd;
  return record;
}

/** `v=BIMI1; l=…; a=…` with the tags BIMI uses. */
export interface BimiRecord {
  domain: string;
  /** Empty string: none (with an empty `a=` too: declined). */
  l: string;
  /** Absent or empty: no certificate. */
  a: string;
}

/** A BIMI assertion record (draft section 4.2); null when it is not one or is malformed. */
export function parseBimiRecord(domain: string, text: string): BimiRecord | null {
  const tags = tagList(text);
  if (!tags || tags.get("v") !== "BIMI1") return null;
  return { domain, l: tags.get("l") ?? "", a: tags.get("a") ?? "" };
}

/** `tag=value` pairs split on `;`, names lowercased; null on a repeated or empty name. */
function tagList(text: string): Map<string, string> | null {
  const tags = new Map<string, string>();
  for (const part of text.split(";")) {
    if (part.trim() === "") continue;
    const equals = part.indexOf("=");
    if (equals < 1) return null;
    const name = part.slice(0, equals).trim().toLowerCase();
    if (!/^[a-z][a-z0-9_]*$/.test(name) || tags.has(name)) return null;
    tags.set(name, part.slice(equals + 1).trim());
  }
  // The version tag must come first.
  const first = text.split(";", 1)[0]?.split("=", 1)[0]?.trim().toLowerCase();
  return first === "v" ? tags : null;
}

/** The names the RFC 9989 tree walk asks, from the From domain up, without the TLD. */
export function walkNames(domain: string): string[] {
  const labels = domain.split(".");
  const names: string[] = [domain];
  let count = labels.length;
  if (count >= DMARC_WALK_LIMITS.shortenFrom) count = DMARC_WALK_LIMITS.shortenTo + 1;
  for (count -= 1; count >= 2 && names.length < DMARC_WALK_LIMITS.queries; count -= 1)
    names.push(labels.slice(-count).join("."));
  return names;
}

/** The DMARC records of one name; more than one, or none, gives null (RFC 9989 4.10). */
async function dmarcAt(resolveTxt: ResolveTxt, domain: string): Promise<DmarcRecord | null> {
  const answer = await resolveTxt(`_dmarc.${domain}`);
  const records = (answer?.txt ?? [])
    .filter((text) => /^v\s*=\s*DMARC1\s*(;|$)/i.test(text))
    .map((text) => parseDmarcRecord(domain, text));
  return records.length === 1 ? (records[0] ?? null) : null;
}

/**
 * The DMARC facts of a From domain under RFC 9989: the policy record is the first one the
 * tree walk finds (its `p` for the From domain itself, else its `sp`, else `p`); the
 * organizational domain is the one with `psd=n`, else one label below one with `psd=y`,
 * else the domain with the fewest labels that has a record. Enforced when that policy and
 * the organizational domain's own `p` are not `none`, neither record is in test mode, and
 * neither carries a `pct` below 100. Null when no record is found (no DMARC).
 */
export async function dmarcFacts(
  resolveTxt: ResolveTxt,
  fromDomain: string,
): Promise<DmarcFacts | null> {
  const names = walkNames(fromDomain);
  const found = await Promise.all(names.map((name) => dmarcAt(resolveTxt, name)));
  const records = found.filter((record) => record !== null);
  const policyRecord = records[0];
  if (!policyRecord) return null;

  let organizational: DmarcRecord | undefined;
  let organizationalDomain: string | undefined;
  const fromLabels = fromDomain.split(".");
  for (const record of records) {
    if (record.psd === "n") {
      organizational = record;
      organizationalDomain = record.domain;
      break;
    }
    // `psd=y` on the From domain's own record is passed over (RFC 9989 4.10.1).
    if (record.psd === "y" && record.domain !== fromDomain) {
      // One label below it on the From domain's side, asked or not by the walk.
      organizationalDomain = fromLabels.slice(-(record.domain.split(".").length + 1)).join(".");
      organizational = records.find((candidate) => candidate.domain === organizationalDomain);
      break;
    }
  }
  // A long name's walk skips labels: the organizational domain is then asked by itself.
  if (organizationalDomain && !names.includes(organizationalDomain))
    organizational = (await dmarcAt(resolveTxt, organizationalDomain)) ?? undefined;
  if (!organizationalDomain) {
    organizational = records.at(-1);
    organizationalDomain = organizational?.domain;
  }
  if (!organizationalDomain) return null;

  const policy =
    policyRecord.domain === fromDomain ? policyRecord.p : (policyRecord.sp ?? policyRecord.p);
  const organizationalPolicy = organizational?.p ?? "none";
  const enforcedRecord = (record: DmarcRecord | undefined) =>
    record !== undefined && !record.testing && (record.pct === undefined || record.pct === 100);
  const enforced =
    policy !== "none" &&
    organizationalPolicy !== "none" &&
    enforcedRecord(policyRecord) &&
    enforcedRecord(organizational);
  return {
    policyDomain: policyRecord.domain,
    policy,
    organizationalDomain,
    organizationalPolicy,
    enforced,
  };
}

export type BimiDiscovery =
  | { kind: "record"; record: BimiRecord }
  | { kind: "none" }
  | { kind: "declined"; domain: string }
  | { kind: "ambiguous"; domain: string };

/** The `v=BIMI1` records at `default._bimi.<domain>`. */
async function bimiAt(resolveTxt: ResolveTxt, domain: string) {
  const answer = await resolveTxt(`default._bimi.${domain}`);
  return (answer?.txt ?? []).filter((text) => /^v\s*=\s*BIMI1\s*(;|$)/i.test(text));
}

/**
 * Draft section 7.3: the record at the From domain, and only when that name holds no
 * `v=BIMI1` record at all, the one at the organizational domain. Two or more records
 * (or a malformed one) end the discovery; empty `l=` and `a=` decline a logo. The
 * `BIMI-Selector` field and `lps=` are not read (ADR 0018), so the selector is `default`.
 */
export async function discoverBimi(
  resolveTxt: ResolveTxt,
  fromDomain: string,
  organizationalDomain: string,
): Promise<BimiDiscovery> {
  let domain = fromDomain;
  let texts = await bimiAt(resolveTxt, domain);
  if (texts.length === 0 && organizationalDomain !== fromDomain) {
    domain = organizationalDomain;
    texts = await bimiAt(resolveTxt, domain);
  }
  if (texts.length === 0) return { kind: "none" };
  const record = texts.length === 1 ? parseBimiRecord(domain, texts[0]!) : null;
  if (!record) return { kind: "ambiguous", domain };
  if (record.l === "" && record.a === "") return { kind: "declined", domain };
  return { kind: "record", record };
}
