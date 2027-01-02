// The certificate half of the BIMI check (ADR 0018, docs/bimi.md): a VMC (Verified Mark
// Certificate) or CMC (Common Mark Certificate) at a BIMI record's `a=`, checked by fumi
// itself, and the logo in its logotype extension (RFC 3709). `pkijs` parses and checks
// signatures; every other check of the path is written out here, since no library does
// them for mark certificates. Nothing here fetches: revocation lists come through a
// function the caller gives.

import * as asn1js from "asn1js";
import { readStreamBytes } from "../shared/bounded-io.ts";
import * as pkijs from "pkijs";
import { asciiDomain } from "./dkim.ts";
import { type BimiRoot, BIMI_ROOTS } from "./bimi-roots.ts";
import { RSA_LIMITS } from "./sender-check-limits.ts";

export const BIMI_CERTIFICATE_LIMITS = {
  /** A PEM larger than this is not read.
   * Measured 2027-01-02: 25 KB at most in 85. */
  pemBytes: 64 * 1024,
  /** The logo, decompressed.
   * Standard: a BIMI SVG has at most 32 KB (BIMI draft, section 5.2). */
  svgBytes: 32 * 1024,
  /** Certificates of a path. From: the leaf, at most two CAs, and the root. */
  path: 4,
  /** Certificates in a PEM. From: `path`, and one that is not needed. */
  pemCertificates: 5,
  /** Domains kept of a certificate.
   * Choice: a company's certificate names some dozen; the sender's own is checked before. */
  domainsKept: 100,
  /** Characters kept of a name in a certificate.
   * From: far above the 64 that X.520 allows for a name, which not every CA keeps to. */
  nameCharacters: 512,
} as const;

export const CRL_LIMITS = {
  /** A list of more entries than this is refused.
   * From: an entry has some 40 bytes, so about the 4 MiB that the S/MIME check fetches. */
  entries: 100_000,
} as const;

const OID = {
  bimiEku: "1.3.6.1.5.5.7.3.31",
  logotype: "1.3.6.1.5.5.7.1.12",
  sct: "1.3.6.1.4.1.11129.2.4.2",
  cmcPilot: "1.3.6.1.4.1.53087.4.1",
  markType: "1.3.6.1.4.1.53087.1.13",
  trademarkOffice: "1.3.6.1.4.1.53087.1.2",
  trademarkCountry: "1.3.6.1.4.1.53087.1.3",
  trademarkNumber: "1.3.6.1.4.1.53087.1.4",
  priorUseEvidence: "1.3.6.1.4.1.53087.5.1",
  organization: "2.5.4.10",
  country: "2.5.4.6",
  commonName: "2.5.4.3",
  basicConstraints: "2.5.29.19",
  keyUsage: "2.5.29.15",
  extKeyUsage: "2.5.29.37",
  subjectAltName: "2.5.29.17",
  crlDistributionPoints: "2.5.29.31",
  rsa: "1.2.840.113549.1.1.1",
  ec: "1.2.840.10045.2.1",
  p256: "1.2.840.10045.3.1.7",
  p384: "1.3.132.0.34",
  sha1: "1.3.14.3.2.26",
  sha256: "2.16.840.1.101.3.4.2.1",
} as const;

/** Extensions fumi understands; any other marked critical rejects the certificate. */
const KNOWN_EXTENSIONS = new Set<string>([
  OID.basicConstraints,
  OID.keyUsage,
  OID.extKeyUsage,
  OID.subjectAltName,
  OID.crlDistributionPoints,
  "2.5.29.32", // certificate policies
  "2.5.29.35", // authority key identifier
  "2.5.29.14", // subject key identifier
  "1.3.6.1.5.5.7.1.1", // authority information access
  OID.logotype,
  OID.sct,
  OID.cmcPilot,
]);

/** RSA or ECDSA with SHA-256 or SHA-384 (ADR 0018). */
const SIGNATURE_ALGORITHMS = new Set([
  "1.2.840.113549.1.1.11",
  "1.2.840.113549.1.1.12",
  "1.2.840.10045.4.3.2",
  "1.2.840.10045.4.3.3",
]);

const VMC_MARKS = new Set(["Registered Mark", "Government Mark"]);
const CMC_MARKS = new Set(["Prior Use Mark", "Modified Registered Mark"]);

export type CertificateFailure =
  | "certificate_unreadable"
  | "certificate_untrusted"
  | "certificate_expired"
  | "certificate_not_yet_valid"
  | "certificate_constraints"
  | "certificate_algorithm"
  | "certificate_usage"
  | "certificate_critical_extension"
  | "certificate_mark_type"
  | "certificate_domain"
  | "certificate_not_logged"
  | "certificate_logo";

/** What the details and `read_messages` show of a certificate; kept with its PEM. */
export interface CertificateSummary {
  kind: "vmc" | "cmc";
  markType: string;
  /** Subject organization and country. */
  holder: string | null;
  country: string | null;
  trademarkOffice: string | null;
  trademarkCountry: string | null;
  trademarkNumber: string | null;
  /** A CMC's prior-use evidence URL, as text. */
  priorUseEvidence: string | null;
  /** The issuing CA's common name, and the root's name. */
  issuer: string;
  root: string;
  notBefore: string;
  notAfter: string;
  /** Subject alternative names (DNS), lowercased, at most 100. */
  domains: string[];
  serial: string;
}

export interface CheckedCertificate {
  summary: CertificateSummary;
  /** The logo of the logotype extension, decompressed. */
  svg: Uint8Array;
  /** Leaf first, root last. */
  path: pkijs.Certificate[];
}

export type CertificateResult =
  | { ok: true; certificate: CheckedCertificate }
  | { ok: false; reason: CertificateFailure };

class Refused extends Error {
  readonly reason: CertificateFailure;
  constructor(reason: CertificateFailure) {
    super(reason);
    this.reason = reason;
  }
}

const textEncoder = new TextEncoder();

/** The DER of each `CERTIFICATE` block of a PEM, in order. */
export function pemBlocks(pem: string, label = "CERTIFICATE"): Uint8Array[] {
  const pattern = new RegExp(
    `-----BEGIN ${label}-----([A-Za-z0-9+/=\\s]+?)-----END ${label}-----`,
    "g",
  );
  return [...pem.matchAll(pattern)].map((match) =>
    Uint8Array.from(atob(match[1]!.replace(/\s+/g, "")), (character) => character.charCodeAt(0)),
  );
}

export function parseCertificate(der: Uint8Array): pkijs.Certificate {
  try {
    return pkijs.Certificate.fromBER(der);
  } catch {
    throw new Refused("certificate_unreadable");
  }
}

type TrustedRoot = { name: string; certificate: pkijs.Certificate };
const parsedRoots = new WeakMap<readonly Pick<BimiRoot, "name" | "pem">[], TrustedRoot[]>();
function trustedRoots(list: readonly Pick<BimiRoot, "name" | "pem">[]): TrustedRoot[] {
  let roots = parsedRoots.get(list);
  if (!roots) {
    roots = list.map((root) => ({
      name: root.name,
      certificate: parseCertificate(pemBlocks(root.pem)[0]!),
    }));
    parsedRoots.set(list, roots);
  }
  return roots;
}

export function extension(certificate: pkijs.Certificate, id: string): pkijs.Extension | undefined {
  return certificate.extensions?.find((item) => item.extnID === id);
}

export function attribute(name: pkijs.RelativeDistinguishedNames, id: string): string | null {
  const found = name.typesAndValues.find((item) => item.type === id);
  const value = (found?.value as { valueBlock?: { value?: unknown } } | undefined)?.valueBlock
    ?.value;
  return typeof value === "string" && value.length > 0
    ? value.slice(0, BIMI_CERTIFICATE_LIMITS.nameCharacters)
    : null;
}

export const hex = (bytes: ArrayBuffer | Uint8Array) =>
  Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/** The certificate's DER SHA-256, in hex. */
export async function certificateSha256(certificate: pkijs.Certificate): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", certificate.toSchema().toBER()));
}

export async function issuedBy(child: pkijs.Certificate, issuer: pkijs.Certificate) {
  if (!child.issuer.isEqual(issuer.subject)) return false;
  try {
    return await child.verify(issuer);
  } catch {
    return false;
  }
}

/** Leaf, intermediates and a pinned root, by names and signatures. */
async function buildPath(certificates: pkijs.Certificate[], roots: TrustedRoot[]) {
  const path = [certificates[0]!];
  const unused = certificates.slice(1);
  while (path.length < BIMI_CERTIFICATE_LIMITS.path) {
    const current = path.at(-1)!;
    for (const root of roots) {
      // oxlint-disable-next-line no-await-in-loop -- At most four roots, in order.
      if (await issuedBy(current, root.certificate)) return { path, root };
    }
    let next: pkijs.Certificate | undefined;
    for (const candidate of unused) {
      // oxlint-disable-next-line no-await-in-loop -- At most five certificates.
      if (await issuedBy(current, candidate)) {
        next = candidate;
        break;
      }
    }
    if (!next || next === current) break;
    unused.splice(unused.indexOf(next), 1);
    path.push(next);
  }
  throw new Refused("certificate_untrusted");
}

function checkAlgorithm(certificate: pkijs.Certificate) {
  if (!SIGNATURE_ALGORITHMS.has(certificate.signatureAlgorithm.algorithmId))
    throw new Refused("certificate_algorithm");
  const key = certificate.subjectPublicKeyInfo;
  if (key.algorithm.algorithmId === OID.rsa) {
    const parsed = key.parsedKey as pkijs.RSAPublicKey | undefined;
    const modulus = parsed?.modulus.valueBlock.valueHexView;
    if (!modulus) throw new Refused("certificate_algorithm");
    const bits = (modulus[0] === 0 ? modulus.length - 1 : modulus.length) * 8;
    if (bits < RSA_LIMITS.leastBits || bits > RSA_LIMITS.mostBits)
      throw new Refused("certificate_algorithm");
    return;
  }
  if (key.algorithm.algorithmId === OID.ec) {
    const curve = (
      key.algorithm.algorithmParams as asn1js.ObjectIdentifier | undefined
    )?.valueBlock?.toString();
    if (curve === OID.p256 || curve === OID.p384) return;
  }
  throw new Refused("certificate_algorithm");
}

function checkCriticalExtensions(certificate: pkijs.Certificate) {
  for (const item of certificate.extensions ?? [])
    if (item.critical && !KNOWN_EXTENSIONS.has(item.extnID))
      throw new Refused("certificate_critical_extension");
}

function hasBimiUsage(certificate: pkijs.Certificate) {
  const usage = extension(certificate, OID.extKeyUsage)?.parsedValue as
    | pkijs.ExtKeyUsage
    | undefined;
  return usage?.keyPurposes.includes(OID.bimiEku) ?? false;
}

export function basicConstraints(certificate: pkijs.Certificate) {
  return extension(certificate, OID.basicConstraints)?.parsedValue as
    | pkijs.BasicConstraints
    | undefined;
}

/** `keyCertSign` is bit 5 of the key usage bit string. */
export function canSignCertificates(certificate: pkijs.Certificate) {
  const usage = extension(certificate, OID.keyUsage)?.parsedValue as asn1js.BitString | undefined;
  const bytes = usage?.valueBlock.valueHexView;
  return bytes !== undefined && bytes.length > 0 && (bytes[0]! & 0x04) !== 0;
}

/** `cRLSign` is bit 6; an issuer without a key usage extension may sign CRLs. */
export function canSignCrls(certificate: pkijs.Certificate) {
  const usage = extension(certificate, OID.keyUsage)?.parsedValue as asn1js.BitString | undefined;
  if (!usage) return extension(certificate, OID.keyUsage) === undefined;
  const bytes = usage.valueBlock.valueHexView;
  return bytes.length > 0 && (bytes[0]! & 0x02) !== 0;
}

/** CRL extensions understood; a critical one outside them makes the CRL unusable. */
const CRL_EXTENSIONS = new Set([
  "2.5.29.20", // cRLNumber
  "2.5.29.28", // issuingDistributionPoint, read below
  "2.5.29.35", // authorityKeyIdentifier
]);
const DELTA_CRL_INDICATOR = "2.5.29.27";
const ISSUING_DISTRIBUTION_POINT = "2.5.29.28";

/**
 * Whether a CRL lists every revoked certificate of its issuer: not a delta CRL, no
 * critical extension fumi does not know on the list (an entry's: `CrlListEntry.critical`), and an issuing
 * distribution point, if any, that only names addresses (no scope, reasons or indirect
 * issuers), so a missing serial means not revoked.
 */
export function completeCrl(crl: pkijs.CertificateRevocationList) {
  for (const item of crl.crlExtensions?.extensions ?? []) {
    if (item.extnID === DELTA_CRL_INDICATOR) return false;
    if (item.critical && !CRL_EXTENSIONS.has(item.extnID)) return false;
    if (item.extnID === ISSUING_DISTRIBUTION_POINT) {
      const point = item.parsedValue as pkijs.IssuingDistributionPoint | undefined;
      if (
        !point ||
        point.onlyContainsUserCerts ||
        point.onlyContainsCACerts ||
        point.onlySomeReasons !== undefined ||
        point.indirectCRL ||
        point.onlyContainsAttributeCerts
      )
        return false;
    }
  }
  return true;
}

function checkPath(path: pkijs.Certificate[], rootCertificate: pkijs.Certificate, now: Date) {
  for (const certificate of [...path, rootCertificate]) {
    if (certificate.notBefore.value > now) throw new Refused("certificate_not_yet_valid");
    if (certificate.notAfter.value < now) throw new Refused("certificate_expired");
  }
  for (const certificate of path) {
    checkAlgorithm(certificate);
    checkCriticalExtensions(certificate);
  }
  const [leaf, ...cas] = path;
  // RFC 5280: a certificate without basic constraints is not a CA.
  if (basicConstraints(leaf!)?.cA === true) throw new Refused("certificate_constraints");
  cas.forEach((ca, index) => {
    const constraints = basicConstraints(ca);
    if (constraints?.cA !== true || !canSignCertificates(ca))
      throw new Refused("certificate_constraints");
    // The CAs below this one in the path, the leaf not counted.
    const below = index;
    const limit = constraints.pathLenConstraint;
    if (typeof limit === "number" && below > limit) throw new Refused("certificate_constraints");
  });
  // The BIMI usage on the leaf and on the CA that issued it (VMC validation draft 4.4).
  if (!hasBimiUsage(leaf!)) throw new Refused("certificate_usage");
  if (cas[0] && !hasBimiUsage(cas[0])) throw new Refused("certificate_usage");
}

function dnsNames(certificate: pkijs.Certificate): string[] {
  const names = (
    extension(certificate, OID.subjectAltName)?.parsedValue as pkijs.AltName | undefined
  )?.altNames;
  return (names ?? [])
    .filter((name) => name.type === 2 && typeof name.value === "string")
    .map((name) => String(name.value).toLowerCase().replace(/\.$/, ""));
}

/** IDNs compared in punycode; a name that is no host name compares as itself. */
const canonical = (name: string) => asciiDomain(name) ?? name;

/**
 * VMC validation draft 4.3 and 5.2: a DNS name equal to one of the domains, or to
 * `default._bimi.` before one of them.
 */
function coversDomain(names: string[], domains: string[]) {
  const wanted = new Set<string>();
  for (const domain of domains) {
    const ascii = canonical(domain);
    wanted.add(ascii);
    wanted.add(`default._bimi.${ascii}`);
  }
  return names.some((name) => {
    const ascii = name.startsWith("default._bimi.")
      ? `default._bimi.${canonical(name.slice("default._bimi.".length))}`
      : canonical(name);
    return wanted.has(ascii);
  });
}

// --- The logotype extension (RFC 3709) ---

type Asn = asn1js.AsnType;
const children = (node: Asn | undefined): Asn[] =>
  ((node as { valueBlock?: { value?: unknown } } | undefined)?.valueBlock?.value as
    | Asn[]
    | undefined) ?? [];
const contextTag = (node: Asn | undefined, number: number) =>
  node !== undefined && node.idBlock.tagClass === 3 && node.idBlock.tagNumber === number;
const isUniversal = (node: Asn | undefined, number: number) =>
  node !== undefined && node.idBlock.tagClass === 1 && node.idBlock.tagNumber === number;
const ia5 = (node: Asn | undefined): string | null =>
  isUniversal(node, 22) ? ((node as asn1js.IA5String).valueBlock.value ?? null) : null;

interface Logotype {
  uri: string;
  hashes: { algorithm: string; value: Uint8Array }[];
}

/**
 * `subjectLogo [2] EXPLICIT LogotypeInfo`, `direct [0] IMPLICIT LogotypeData`, its
 * `image SEQUENCE OF LogotypeImage`, and the first image of type `image/svg+xml`:
 * `LogotypeDetails ::= SEQUENCE { mediaType IA5String, logotypeHash SEQUENCE OF
 * HashAlgAndValue, logotypeURI SEQUENCE OF IA5String }`.
 */
export function subjectLogotype(extensionValue: Uint8Array): Logotype | null {
  const parsed = asn1js.fromBER(extensionValue);
  if (parsed.offset === -1) return null;
  const subject = children(parsed.result).find((node) => contextTag(node, 2));
  const direct = children(subject).find((node) => contextTag(node, 0));
  const images = children(direct).find((node) => isUniversal(node, 16));
  for (const image of children(images)) {
    const details = children(image)[0];
    const [mediaType, hashList, uriList] = children(details);
    if (ia5(mediaType) !== "image/svg+xml") continue;
    const hashes = children(hashList).flatMap((pair) => {
      const [algorithm, value] = children(pair);
      const id = children(algorithm)[0];
      if (!isUniversal(id, 6) || !isUniversal(value, 4)) return [];
      return [
        {
          algorithm: (id as asn1js.ObjectIdentifier).valueBlock.toString(),
          value: (value as asn1js.OctetString).valueBlock.valueHexView,
        },
      ];
    });
    const uri = children(uriList)
      .map(ia5)
      .find((value) => value !== null);
    if (uri) return { uri, hashes };
  }
  return null;
}

/** Gunzip at most `maxBytes`; null when the output would be larger or the data is bad. */
export async function gunzipCapped(
  bytes: Uint8Array,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  try {
    return await readStreamBytes(stream, { maxBytes });
  } catch {
    return null;
  }
}

const DATA_SVG = /^data:image\/svg\+xml(?:;[a-z-]+=[^;,]*)*;base64,([A-Za-z0-9+/=\s]+)$/i;

/** The decompressed logo, its hashes (SHA-1 or SHA-256) all checked; null otherwise. */
async function logotypeSvg(certificate: pkijs.Certificate): Promise<Uint8Array | null> {
  const item = extension(certificate, OID.logotype);
  const logotype = item && subjectLogotype(item.extnValue.valueBlock.valueHexView);
  const match = logotype && DATA_SVG.exec(logotype.uri);
  if (!logotype || !match) return null;
  let raw: Uint8Array;
  try {
    raw = Uint8Array.from(atob(match[1]!.replace(/\s+/g, "")), (character) =>
      character.charCodeAt(0),
    );
  } catch {
    return null;
  }
  const svg =
    raw[0] === 0x1f && raw[1] === 0x8b
      ? await gunzipCapped(raw, BIMI_CERTIFICATE_LIMITS.svgBytes)
      : raw.byteLength <= BIMI_CERTIFICATE_LIMITS.svgBytes
        ? raw
        : null;
  if (!svg) return null;
  const supported = logotype.hashes.filter(
    (hash) => hash.algorithm === OID.sha1 || hash.algorithm === OID.sha256,
  );
  if (supported.length === 0) return null;
  for (const hash of supported) {
    // oxlint-disable-next-line no-await-in-loop -- One or two hashes.
    const digest = await crypto.subtle.digest(
      hash.algorithm === OID.sha1 ? "SHA-1" : "SHA-256",
      svg,
    );
    if (hex(digest) !== hex(hash.value)) return null;
  }
  return svg;
}

/**
 * Checks a mark certificate PEM against the domains it may name (the From domain, the
 * record's domain and the organizational domain) at `now`. Revocation is checked apart,
 * by {@link checkRevocation}. `roots` defaults to the pinned {@link BIMI_ROOTS}; tests give
 * their own.
 */
export async function checkMarkCertificate(
  pem: string,
  domains: string[],
  now: Date,
  roots: readonly Pick<BimiRoot, "name" | "pem">[] = BIMI_ROOTS,
): Promise<CertificateResult> {
  try {
    if (textEncoder.encode(pem).byteLength > BIMI_CERTIFICATE_LIMITS.pemBytes)
      throw new Refused("certificate_unreadable");
    const blocks = pemBlocks(pem);
    if (blocks.length === 0 || blocks.length > BIMI_CERTIFICATE_LIMITS.pemCertificates)
      throw new Refused("certificate_unreadable");
    const certificates = blocks.map(parseCertificate);
    const { path, root } = await buildPath(certificates, trustedRoots(roots));
    checkPath(path, root.certificate, now);
    const leaf = path[0]!;
    const markType = attribute(leaf.subject, OID.markType);
    const pilot = extension(leaf, OID.cmcPilot) !== undefined;
    let kind: "vmc" | "cmc";
    if (markType && VMC_MARKS.has(markType) && !pilot) kind = "vmc";
    else if (markType && CMC_MARKS.has(markType)) kind = "cmc";
    else throw new Refused("certificate_mark_type");
    const names = dnsNames(leaf);
    if (!coversDomain(names, domains)) throw new Refused("certificate_domain");
    if (!extension(leaf, OID.sct)) throw new Refused("certificate_not_logged");
    const svg = await logotypeSvg(leaf);
    if (!svg) throw new Refused("certificate_logo");
    const issuer = path[1] ?? root.certificate;
    return {
      ok: true,
      certificate: {
        svg,
        path: [...path, root.certificate],
        summary: {
          kind,
          markType: markType!,
          holder: attribute(leaf.subject, OID.organization),
          country: attribute(leaf.subject, OID.country),
          trademarkOffice: attribute(leaf.subject, OID.trademarkOffice),
          trademarkCountry: attribute(leaf.subject, OID.trademarkCountry),
          trademarkNumber: attribute(leaf.subject, OID.trademarkNumber),
          priorUseEvidence: attribute(leaf.subject, OID.priorUseEvidence),
          issuer: attribute(issuer.subject, OID.commonName) ?? root.name,
          root: root.name,
          notBefore: leaf.notBefore.value.toISOString(),
          notAfter: leaf.notAfter.value.toISOString(),
          domains: names.slice(0, BIMI_CERTIFICATE_LIMITS.domainsKept),
          serial: hex(leaf.serialNumber.valueBlock.valueHexView),
        },
      },
    };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.reason };
    return { ok: false, reason: "certificate_unreadable" };
  }
}

// --- Revocation ---

/** The `http(s)` CRL addresses of a certificate's distribution points. */
export function crlAddresses(certificate: pkijs.Certificate): string[] {
  const points = (
    extension(certificate, OID.crlDistributionPoints)?.parsedValue as
      | pkijs.CRLDistributionPoints
      | undefined
  )?.distributionPoints;
  const out: string[] = [];
  for (const point of points ?? []) {
    const names = Array.isArray(point.distributionPoint) ? point.distributionPoint : [];
    for (const name of names)
      if (name.type === 6 && typeof name.value === "string" && /^https?:\/\//i.test(name.value))
        out.push(name.value);
  }
  return out.slice(0, 4);
}

/** A CRL as fumi keeps it once its signature was checked against its issuer. */
export interface CheckedCrl {
  /** The SHA-256 of the issuer certificate that signed it. */
  issuer: string;
  /** Revoked serial numbers, in hex. */
  serials: string[];
  thisUpdate: string;
  nextUpdate: string;
}

/** One DER element: its tag, and where it starts, its content starts and it ends. */
interface DerElement {
  tag: number;
  start: number;
  content: number;
  end: number;
}

/** The DER element at `offset`, which must end by `limit`; definite lengths only. */
function derElement(der: Uint8Array, offset: number, limit: number): DerElement {
  if (offset + 2 > limit) throw new Error("truncated");
  const tag = der[offset]!;
  if ((tag & 0x1f) === 0x1f) throw new Error("long tag");
  let length = der[offset + 1]!;
  let content = offset + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 4 || content + count > limit) throw new Error("length");
    length = 0;
    for (let index = 0; index < count; index++) length = length * 256 + der[content + index]!;
    content += count;
  }
  const end = content + length;
  if (end > limit) throw new Error("truncated");
  return { tag, start: offset, content, end };
}

/** The elements inside a constructed one, in order; throws past `max` of them. */
function derChildren(der: Uint8Array, parent: DerElement, max: number): DerElement[] {
  const out: DerElement[] = [];
  for (let offset = parent.content; offset < parent.end;) {
    if (out.length === max) throw new Error("too many elements");
    const child = derElement(der, offset, parent.end);
    out.push(child);
    offset = child.end;
  }
  return out;
}

/** A DER length's bytes. */
function derLength(length: number): number[] {
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return [0x80 | bytes.length, ...bytes];
}

/** One entry of a CRL, as {@link parseCrl} reads it. */
export interface CrlListEntry {
  /** The serial number's content bytes in hex, as a certificate's `serialNumber` gives. */
  serial: string;
  revokedAt: Date;
  /** The CRLReason code; null without one. */
  reason: number | null;
  /** It has an extension marked critical, which fumi does not read (RFC 5280 5.3). */
  critical: boolean;
}

/** A CRL read for checking, its entries apart; see {@link parseCrl}. */
export interface ParsedCrl {
  /** The list without its entries; `verify` still checks the signed bytes as sent. */
  crl: pkijs.CertificateRevocationList;
  /** Each entry, read one at a time; throws on one that does not parse. */
  entries: () => Generator<CrlListEntry>;
}

/** `2.5.29.21`, CRLReason, as DER content. */
const REASON_OID = [0x55, 0x1d, 0x15];

const digits = (der: Uint8Array, from: number, count: number) => {
  let value = 0;
  for (let index = from; index < from + count; index++) {
    const digit = der[index]! - 0x30;
    if (digit < 0 || digit > 9) throw new Error("time");
    value = value * 10 + digit;
  }
  return value;
};

/** A UTCTime (`YYMMDDHHMMSSZ`) or GeneralizedTime (`YYYYMMDDHHMMSSZ`), as RFC 5280 writes them. */
function derTime(der: Uint8Array, item: DerElement): Date {
  const length = item.end - item.content;
  const utc = item.tag === 0x17;
  if (!(utc ? length === 13 : item.tag === 0x18 && length === 15)) throw new Error("time");
  if (der[item.end - 1] !== 0x5a) throw new Error("time");
  let at = item.content;
  let year = digits(der, at, utc ? 2 : 4);
  if (utc) year += year < 50 ? 2000 : 1900;
  at += utc ? 2 : 4;
  const [month, day, hour, minute, second] = [0, 2, 4, 6, 8].map((offset) =>
    digits(der, at + offset, 2),
  );
  const time = new Date(Date.UTC(year, month! - 1, day, hour, minute, second));
  // Date.UTC rolls 31 February over into March: refuse what does not come back the same.
  if (
    year < 1950 ||
    time.getUTCFullYear() !== year ||
    time.getUTCMonth() !== month! - 1 ||
    time.getUTCDate() !== day ||
    time.getUTCHours() !== hour ||
    time.getUTCMinutes() !== minute ||
    time.getUTCSeconds() !== second
  )
    throw new Error("time");
  return time;
}

/** One `revokedCertificates` entry: serial, date, then its extensions if any. */
function crlEntry(der: Uint8Array, entry: DerElement): CrlListEntry {
  if (entry.tag !== 0x30) throw new Error("entry");
  const [serial, date, extensions] = derChildren(der, entry, 3);
  if (!serial || serial.tag !== 0x02 || serial.end === serial.content || !date)
    throw new Error("entry");
  let reason: number | null = null;
  let critical = false;
  if (extensions) {
    if (extensions.tag !== 0x30) throw new Error("entry");
    const items = derChildren(der, extensions, 32);
    if (items.length === 0) throw new Error("entry");
    for (const item of items) {
      if (item.tag !== 0x30) throw new Error("entry");
      const [id, flag, value] = derChildren(der, item, 3);
      const octets = value ?? flag;
      if (!id || id.tag !== 0x06 || !octets || octets.tag !== 0x04) throw new Error("entry");
      if (value) {
        if (flag!.tag !== 0x01 || flag!.end - flag!.content !== 1) throw new Error("entry");
        if (der[flag!.content] !== 0) critical = true;
      }
      const oid = der.subarray(id.content, id.end);
      if (oid.length === 3 && REASON_OID.every((byte, index) => oid[index] === byte)) {
        const code = derElement(der, octets.content, octets.end);
        if (
          reason !== null ||
          code.tag !== 0x0a ||
          code.end !== octets.end ||
          code.end - code.content !== 1
        )
          throw new Error("entry");
        reason = der[code.content]!;
      }
    }
  }
  return {
    serial: hex(der.subarray(serial.content, serial.end)),
    revokedAt: derTime(der, date),
    reason,
    critical,
  };
}

/**
 * Reads a CRL's DER without building the list as one tree. pkijs reads through asn1js,
 * which stops at 10,000 nodes (about 1,000 entries) and keeps every node of every
 * entry: over 100 MB for the 16,000 entries of an S/MIME CA (2026-12-18). pkijs reads
 * the list here without its `revokedCertificates`, with the original signed bytes put
 * back for `verify`, and the entries are read one by one with a DER walker, only after
 * the caller has checked the signature. Throws when it does not parse.
 */
export function parseCrl(der: Uint8Array): ParsedCrl {
  const outer = derElement(der, 0, der.length);
  if (outer.tag !== 0x30 || outer.end !== der.length) throw new Error("not a CRL");
  const [tbs, ...rest] = derChildren(der, outer, 3);
  if (!tbs || tbs.tag !== 0x30 || rest.length !== 2) throw new Error("not a CRL");
  // version?, signature, issuer, thisUpdate, nextUpdate?, revokedCertificates?, [0]?
  const fields = derChildren(der, tbs, 7);
  const timeAt = fields.findIndex((field) => field.tag === 0x17 || field.tag === 0x18);
  if (timeAt < 2) throw new Error("not a CRL");
  let listAt = timeAt + 1;
  const next = fields[listAt];
  if (next && (next.tag === 0x17 || next.tag === 0x18)) listAt++;
  const list = fields[listAt]?.tag === 0x30 ? fields[listAt]! : null;
  const kept = fields.filter((field) => field !== list);
  // The copy without the list, written into one buffer.
  const tbsContent = kept.reduce((sum, field) => sum + field.end - field.start, 0);
  const tbsHeader = [0x30, ...derLength(tbsContent)];
  const tail = rest.reduce((sum, field) => sum + field.end - field.start, 0);
  const outerHeader = [0x30, ...derLength(tbsHeader.length + tbsContent + tail)];
  const stripped = new Uint8Array(outerHeader.length + tbsHeader.length + tbsContent + tail);
  stripped.set(outerHeader, 0);
  stripped.set(tbsHeader, outerHeader.length);
  let offset = outerHeader.length + tbsHeader.length;
  for (const field of [...kept, ...rest]) {
    stripped.set(der.subarray(field.start, field.end), offset);
    offset += field.end - field.start;
  }
  const crl = pkijs.CertificateRevocationList.fromBER(stripped);
  // RFC 5280 5.1.1.2: the algorithm inside the signed part is the one outside.
  if (!crl.signature.isEqual(crl.signatureAlgorithm)) throw new Error("not a CRL");
  crl.tbsView = der.subarray(tbs.start, tbs.end);
  return {
    crl,
    *entries() {
      if (!list) return;
      let count = 0;
      for (let at = list.content; at < list.end;) {
        if (++count > CRL_LIMITS.entries) throw new Error("too many entries");
        const entry = derElement(der, at, list.end);
        yield crlEntry(der, entry);
        at = entry.end;
      }
    },
  };
}

/**
 * Reads and checks a CRL (DER or PEM) signed by `issuer`, complete and issued by `now`;
 * null when it does not check.
 */
export async function readCrl(
  bytes: Uint8Array,
  issuer: pkijs.Certificate,
  now: Date,
): Promise<CheckedCrl | null> {
  try {
    const text = new TextDecoder().decode(bytes.subarray(0, 64));
    const der = text.includes("-----BEGIN X509 CRL-----")
      ? pemBlocks(new TextDecoder().decode(bytes), "X509 CRL")[0]
      : bytes;
    if (!der) return null;
    const { crl, entries } = parseCrl(der);
    if (!crl.issuer.isEqual(issuer.subject) || !canSignCrls(issuer)) return null;
    if (!(await crl.verify({ issuerCertificate: issuer }))) return null;
    if (!crl.nextUpdate || crl.thisUpdate.value > now || !completeCrl(crl)) return null;
    const serials: string[] = [];
    for (const entry of entries()) {
      if (entry.critical) return null;
      serials.push(entry.serial);
    }
    return {
      issuer: await certificateSha256(issuer),
      serials,
      thisUpdate: crl.thisUpdate.value.toISOString(),
      nextUpdate: crl.nextUpdate.value.toISOString(),
    };
  } catch {
    return null;
  }
}

export type Revocation = "good" | "revoked" | "unchecked";

/**
 * The leaf and each CA below the root against their issuers' CRLs. `crl` returns a
 * checked CRL of the address for that issuer, or null when none could be had; a CRL past
 * its `nextUpdate` counts as none. "unchecked" when any certificate could not be checked.
 */
export async function checkRevocation(
  path: pkijs.Certificate[],
  now: Date,
  crl: (address: string, issuer: pkijs.Certificate) => Promise<CheckedCrl | null>,
): Promise<{ revocation: Revocation; checkedAt: string | null }> {
  let unchecked = false;
  let oldest: string | null = null;
  for (let index = 0; index < path.length - 1; index++) {
    const certificate = path[index]!;
    const issuer = path[index + 1]!;
    const serial = hex(certificate.serialNumber.valueBlock.valueHexView);
    let checked: CheckedCrl | null = null;
    for (const address of crlAddresses(certificate)) {
      // oxlint-disable-next-line no-await-in-loop -- Tried in order until one answers.
      const found = await crl(address, issuer);
      if (found && new Date(found.nextUpdate) > now) {
        checked = found;
        break;
      }
    }
    if (!checked) {
      unchecked = true;
      continue;
    }
    if (checked.serials.includes(serial))
      return { revocation: "revoked", checkedAt: checked.thisUpdate };
    if (oldest === null || checked.thisUpdate < oldest) oldest = checked.thisUpdate;
  }
  return unchecked
    ? { revocation: "unchecked", checkedAt: null }
    : { revocation: "good", checkedAt: oldest };
}
