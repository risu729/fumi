// The S/MIME signature check of one original (ADR 0024, docs/smime.md): a top-level
// `multipart/signed` whose second part is a CMS `SignedData` (RFC 8551, RFC 5652),
// checked on the raw bytes: the signature over the first part, the signer certificate's
// path to a root of Mozilla's store with the Email trust bit, the validity of the path
// at the time fumi received the mail, the From address and revocation. Nothing here
// reads storage or fetches: revocation lists come through a function the caller gives.
//
// The signature covers only the first part, the body: the outer Subject, From and Date
// are not signed.

import * as asn1js from "asn1js";
import * as pkijs from "pkijs";
import {
  attribute,
  basicConstraints,
  canSignCertificates,
  certificateSha256,
  crlAddresses,
  extension,
  hex,
  issuedBy,
} from "./bimi-certificate.ts";
import { DKIM_LIMITS, type HeaderField, rawHeaderFields, singleFromMailbox } from "./dkim.ts";
import { RSA_LIMITS } from "./sender-check-limits.ts";
import { type SmimeRoot, SMIME_ROOTS } from "./smime-roots.ts";

export type SmimeResult =
  /** Signature, path, validity, address and revocation all pass. */
  | "signed"
  /** All pass but the From address is not the certificate's. */
  | "address_mismatch"
  | "revoked"
  | "expired"
  | "untrusted"
  | "weak_algorithm"
  | "bad_signature"
  /** The first part's digest is not the signed one: the body changed after signing. */
  | "content_changed"
  | "bad_structure"
  /** Not a top-level `multipart/signed` with a PKCS #7 signature: nothing to check. */
  | "not_signed";

export type SmimeValidation = "mailbox" | "organization" | "sponsor" | "individual";

/** What the details and `read_messages` show of the signer certificate. */
export interface SmimeSigner {
  organization: string | null;
  country: string | null;
  commonName: string | null;
  /** The certificate's addresses, lowercase, at most ten. */
  emails: string[];
  /** From the S/MIME Baseline Requirements policy OID; null without one. */
  validation: SmimeValidation | null;
  /** The issuing CA's common name, and the root's name. */
  issuer: string | null;
  root: string | null;
  notBefore: string;
  notAfter: string;
  serial: string;
  sha256: string;
}

export interface SmimeCheck {
  result: SmimeResult;
  /** The SHA-256 of the signature part's decoded bytes (its `smime.p7s`). */
  signatureSha256: string | null;
  signer: SmimeSigner | null;
  /** `signingTime`, written by the sender. */
  signedAt: string | null;
  revocation: SmimeRevocation | null;
}

export interface SmimeRevocation {
  state: "good" | "revoked" | "unchecked";
  /** The oldest `thisUpdate` of the CRLs read, when `good`. */
  checkedAt: string | null;
  /** A CRL could not be had for now: worth checking again. */
  retry: boolean;
  /** A certificate of the path was revoked after receipt for key compromise. */
  keyCompromiseLater: boolean;
}

/** One revoked serial of a CRL. */
export interface CrlEntry {
  revokedAt: string;
  /** RFC 5280 CRLReason code; null without one. */
  reason: number | null;
}

/**
 * A checked CRL of `address` signed by `issuer` that is current at `now`: `entry` looks up
 * a serial (hex). `null` when none could be had; `temporary` marks a failure worth
 * retrying.
 */
export type CrlLookup = (
  address: string,
  issuer: pkijs.Certificate,
) => Promise<
  | { thisUpdate: string; entry: (serial: string) => Promise<CrlEntry | null> }
  | { temporary: boolean }
>;

export interface SmimeInput {
  /** When fumi received the mail: certificates must be valid then. */
  receivedAt: Date;
  /** The time of the check: an expired certificate is no longer on its CRL. */
  now: Date;
  crl: CrlLookup;
  /** Mozilla's Email roots by default; tests give their own. */
  roots?: readonly SmimeRoot[];
}

const SMIME_LIMITS = {
  /** The largest signature part read.
   * From: `certificates` of some 2 to 4 KB each, and the signature. */
  signatureBytes: 64 * 1024,
  /** Certificates in one signature. From: twice the longest path. */
  certificates: 10,
  /** Certificates of a path. From: the signer, at most three CAs, and the root. */
  path: 5,
  /** Addresses of the signer shown. Choice: a certificate names one or two. */
  emails: 10,
} as const;
const KEY_COMPROMISE = 1;

const OID = {
  signedData: "1.2.840.113549.1.7.2",
  data: "1.2.840.113549.1.7.1",
  contentType: "1.2.840.113549.1.9.3",
  messageDigest: "1.2.840.113549.1.9.4",
  signingTime: "1.2.840.113549.1.9.5",
  emailAddress: "1.2.840.113549.1.9.1",
  sha1: "1.3.14.3.2.26",
  md5: "1.2.840.113549.2.5",
  rsa: "1.2.840.113549.1.1.1",
  rsaPss: "1.2.840.113549.1.1.10",
  ec: "1.2.840.10045.2.1",
  p256: "1.2.840.10045.3.1.7",
  p384: "1.3.132.0.34",
  emailProtection: "1.3.6.1.5.5.7.3.4",
  anyExtendedKeyUsage: "2.5.29.37.0",
  extKeyUsage: "2.5.29.37",
  keyUsage: "2.5.29.15",
  subjectAltName: "2.5.29.17",
  subjectKeyIdentifier: "2.5.29.14",
  certificatePolicies: "2.5.29.32",
  nameConstraints: "2.5.29.30",
  basicConstraints: "2.5.29.19",
  crlDistributionPoints: "2.5.29.31",
  organization: "2.5.4.10",
  country: "2.5.4.6",
  commonName: "2.5.4.3",
} as const;

const DIGESTS: Record<string, "SHA-256" | "SHA-384" | "SHA-512"> = {
  "2.16.840.1.101.3.4.2.1": "SHA-256",
  "2.16.840.1.101.3.4.2.2": "SHA-384",
  "2.16.840.1.101.3.4.2.3": "SHA-512",
};

/** Signature algorithms with their hash; `rsaEncryption` takes the digest algorithm's. */
const SIGNATURE_HASHES: Record<string, "SHA-256" | "SHA-384" | "SHA-512"> = {
  "1.2.840.113549.1.1.11": "SHA-256",
  "1.2.840.113549.1.1.12": "SHA-384",
  "1.2.840.113549.1.1.13": "SHA-512",
  "1.2.840.10045.4.3.2": "SHA-256",
  "1.2.840.10045.4.3.3": "SHA-384",
  "1.2.840.10045.4.3.4": "SHA-512",
};
const WEAK_SIGNATURES = new Set([
  "1.2.840.113549.1.1.4", // md5WithRSAEncryption
  "1.2.840.113549.1.1.5", // sha1WithRSAEncryption
  "1.2.840.10045.4.1", // ecdsa-with-SHA1
]);
/** Certificate signature algorithms accepted on the path. */
const CERTIFICATE_SIGNATURES = new Set([...Object.keys(SIGNATURE_HASHES), OID.rsaPss]);

/** Extensions understood; any other marked critical rejects the certificate. */
const KNOWN_EXTENSIONS = new Set<string>([
  OID.basicConstraints,
  OID.keyUsage,
  OID.extKeyUsage,
  OID.subjectAltName,
  OID.crlDistributionPoints,
  OID.certificatePolicies,
  OID.nameConstraints,
  OID.subjectKeyIdentifier,
  "2.5.29.35", // authority key identifier
  "1.3.6.1.5.5.7.1.1", // authority information access
  "2.5.29.9", // subject directory attributes
]);

/** S/MIME Baseline Requirements 7.1.6.1: 2.23.140.1.5.<type>.<generation>. */
const VALIDATION: Record<string, SmimeValidation> = {
  "1": "mailbox",
  "2": "organization",
  "3": "sponsor",
  "4": "individual",
};

class Failed extends Error {
  readonly result: SmimeResult;
  constructor(result: SmimeResult) {
    super(result);
    this.result = result;
  }
}

const CRLF = "\r\n";

/** Bytes as a string of code units 0-255, so every byte is kept. */
function byteString(bytes: Uint8Array): string {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 8192)
    text += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return text;
}

/** An RFC 2045 token. */
const TOKEN = /^[!#$%&'*+\-.0-9A-Z^_`a-z{|}~]+$/;

/**
 * `type/subtype; name=value; ...`, read strictly: ASCII only, each value exactly one token
 * or one quoted string, no comment, no parameter given twice, and no RFC 2231 form of
 * `boundary` or `protocol`. Null when it does not parse. Anything another MIME parser
 * could read otherwise is refused rather than guessed, so the part checked is always the
 * part the web client shows.
 */
export function contentType(raw: string): { type: string; parameters: Map<string, string> } | null {
  // Unfolded as RFC 5322 and postal-mime do: only the line break goes, the space or tab
  // stays, so a tab folded into a boundary is refused below rather than read as a space.
  const value = raw.slice(raw.indexOf(":") + 1).replace(/\r\n(?=[ \t])/g, "");
  if (/[^\t\x20-\x7e]/.test(value)) return null;
  // Split on `;` outside quoted strings, keeping each piece as written.
  const pieces: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < value.length; index++) {
    const char = value[index]!;
    if (quoted && char === "\\") {
      current += char + (value[index + 1] ?? "");
      index++;
      continue;
    }
    if (char === '"') quoted = !quoted;
    else if (!quoted && (char === "(" || char === ")")) return null;
    else if (!quoted && char === ";") {
      pieces.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (quoted) return null;
  pieces.push(current);
  const type = pieces[0]!.trim().toLowerCase();
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(type)) return null;
  const parameters = new Map<string, string>();
  for (const piece of pieces.slice(1)) {
    if (piece.trim() === "") continue;
    const equals = piece.indexOf("=");
    if (equals <= 0) return null;
    const name = piece.slice(0, equals).trim().toLowerCase();
    if (!TOKEN.test(name)) return null;
    const base = name.split("*")[0]!;
    if (name !== base && (base === "boundary" || base === "protocol")) return null;
    const written = piece.slice(equals + 1).trim();
    let parsed: string;
    if (written.startsWith('"')) {
      // One quoted string and nothing after its closing quote.
      parsed = "";
      let index = 1;
      for (; index < written.length; index++) {
        const char = written[index]!;
        if (char === "\\") {
          parsed += written[index + 1] ?? "";
          index++;
        } else if (char === '"') break;
        else parsed += char;
      }
      if (index !== written.length - 1) return null;
    } else if (TOKEN.test(written)) parsed = written;
    else return null;
    // A parameter given twice is ambiguous between parsers.
    if (parameters.has(name)) return null;
    parameters.set(name, parsed);
  }
  return { type, parameters };
}

/** An RFC 2046 boundary: 1 to 70 `bchars`, not ending in a space. */
const BOUNDARY = /^[0-9A-Za-z'()+_,\-./:=? ]{0,69}[0-9A-Za-z'()+_,\-./:=?]$/;

function only(fields: HeaderField[], name: string): HeaderField | null | undefined {
  const found = fields.filter((field) => field.name === name);
  if (found.length > 1) return null;
  return found[0];
}

const SIGNATURE_TYPES = new Set(["application/pkcs7-signature", "application/x-pkcs7-signature"]);
const IDENTITY_ENCODINGS = new Set(["7bit", "8bit", "binary"]);

function encoding(field: HeaderField | undefined): string {
  return field
    ? field.raw
        .slice(field.raw.indexOf(":") + 1)
        .trim()
        .toLowerCase()
    : "7bit";
}

/** Base64 with whitespace, strictly; null when it is not. */
function base64Bytes(text: string): Uint8Array | null {
  const compact = text.replace(/[\r\n\t ]/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 !== 0) return null;
  try {
    return Uint8Array.from(atob(compact), (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

/**
 * The signed content and the signature of a top-level `multipart/signed`: exactly one
 * `Content-Type`, one `boundary`, a PKCS #7 `protocol`, an identity transfer encoding,
 * and exactly two parts with the closing delimiter. Null when the mail is not one;
 * throws `bad_structure` when it claims to be one but is not well formed.
 */
export function signedParts(
  raw: Uint8Array,
): { content: Uint8Array; signature: Uint8Array } | null {
  const header = rawHeaderFields(raw);
  if (!header) return null;
  const typeField = only(header.fields, "content-type");
  if (typeField === undefined) return null;
  if (typeField === null) throw new Failed("bad_structure");
  const type = contentType(typeField.raw);
  if (!type) throw new Failed("bad_structure");
  if (type.type !== "multipart/signed") return null;
  const protocol = type.parameters.get("protocol")?.toLowerCase();
  if (!protocol || !SIGNATURE_TYPES.has(protocol)) return null;
  const boundary = type.parameters.get("boundary");
  if (!boundary || !BOUNDARY.test(boundary)) throw new Failed("bad_structure");
  const transfer = only(header.fields, "content-transfer-encoding");
  if (transfer === null || !IDENTITY_ENCODINGS.has(encoding(transfer)))
    throw new Failed("bad_structure");

  // The body, line by line with CRLF only: the signed form is canonical (RFC 8551 3.1.1).
  // A bare CR or LF is refused, since MIME parsers end and trim lines differently around
  // one (postal-mime drops every CR before a line's LF).
  const body = byteString(raw.subarray(header.bodyOffset));
  const marker = `--${boundary}`;
  const lines: { start: number; end: number; kind: "open" | "close" }[] = [];
  let start = 0;
  while (start <= body.length) {
    let end = body.indexOf("\n", start);
    if (end === -1) end = body.length;
    else if (body[end - 1] !== "\r") throw new Failed("bad_structure");
    const line = body.slice(start, end === body.length ? end : end - 1);
    if (line.includes("\r")) throw new Failed("bad_structure");
    if (line.startsWith(marker)) {
      const rest = line.slice(marker.length);
      if (/^[ \t]*$/.test(rest)) lines.push({ start, end, kind: "open" });
      else if (/^--[ \t]*$/.test(rest)) lines.push({ start, end, kind: "close" });
      // Anything else after the boundary is no delimiter (RFC 2046 5.1.1), as for the
      // MIME parser that extracts what the web client shows.
    }
    if (end === body.length) break;
    start = end + 1;
  }
  const [first, second, close, ...rest] = lines;
  if (
    !first ||
    !second ||
    !close ||
    rest.length > 0 ||
    first.kind !== "open" ||
    second.kind !== "open" ||
    close.kind !== "close" ||
    // Each delimiter after the first is preceded by its CRLF.
    second.start < 2 ||
    close.start < 2
  )
    throw new Failed("bad_structure");
  const contentStart = header.bodyOffset + first.end + 1;
  const contentEnd = header.bodyOffset + second.start - CRLF.length;
  const partStart = header.bodyOffset + second.end + 1;
  const partEnd = header.bodyOffset + close.start - CRLF.length;
  if (contentEnd < contentStart || partEnd < partStart) throw new Failed("bad_structure");
  const content = raw.subarray(contentStart, contentEnd);

  const part = raw.subarray(partStart, partEnd);
  const partHeader = rawHeaderFields(part);
  if (!partHeader) throw new Failed("bad_structure");
  const partType = only(partHeader.fields, "content-type");
  const parsed = partType ? contentType(partType.raw) : null;
  if (!parsed || !SIGNATURE_TYPES.has(parsed.type)) throw new Failed("bad_structure");
  const partTransfer = only(partHeader.fields, "content-transfer-encoding");
  if (partTransfer === null) throw new Failed("bad_structure");
  const partBody = part.subarray(partHeader.bodyOffset);
  if (partBody.byteLength > SMIME_LIMITS.signatureBytes * 2) throw new Failed("bad_structure");
  const kind = encoding(partTransfer);
  let signature: Uint8Array | null;
  if (kind === "base64") signature = base64Bytes(byteString(partBody));
  else if (kind === "binary" || kind === "8bit") signature = partBody;
  else signature = null;
  if (
    !signature ||
    signature.byteLength === 0 ||
    signature.byteLength > SMIME_LIMITS.signatureBytes
  )
    throw new Failed("bad_structure");
  return { content, signature };
}

function oneAttribute(attributes: pkijs.Attribute[], type: string): unknown {
  const found = attributes.filter((item) => item.type === type);
  if (found.length > 1 || (found[0] && found[0].values.length !== 1))
    throw new Failed("bad_structure");
  return found[0]?.values[0];
}

/** The `SignerInfo`'s `sid` names this certificate (RFC 5652 5.3). */
function namedBySid(sid: unknown, certificate: pkijs.Certificate): boolean {
  if (sid instanceof pkijs.IssuerAndSerialNumber)
    return (
      certificate.issuer.isEqual(sid.issuer) && certificate.serialNumber.isEqual(sid.serialNumber)
    );
  // [0] SubjectKeyIdentifier, implicitly tagged.
  const node = sid as asn1js.Primitive | undefined;
  if (!node || node.idBlock?.tagClass !== 3 || node.idBlock.tagNumber !== 0) return false;
  const wanted = hex(node.valueBlock.valueHexView);
  const own = extension(certificate, OID.subjectKeyIdentifier)?.parsedValue as
    | asn1js.OctetString
    | undefined;
  return own !== undefined && hex(own.valueBlock.valueHexView) === wanted;
}

/** RSA of 2,048 to 8,192 bits, or ECDSA P-256 or P-384. */
function keyStrength(certificate: pkijs.Certificate): "rsa" | "P-256" | "P-384" {
  const key = certificate.subjectPublicKeyInfo;
  if (key.algorithm.algorithmId === OID.rsa) {
    const modulus = (key.parsedKey as pkijs.RSAPublicKey | undefined)?.modulus.valueBlock
      .valueHexView;
    if (!modulus) throw new Failed("bad_signature");
    const bits = (modulus[0] === 0 ? modulus.length - 1 : modulus.length) * 8;
    if (bits < RSA_LIMITS.leastBits || bits > RSA_LIMITS.mostBits)
      throw new Failed("weak_algorithm");
    return "rsa";
  }
  if (key.algorithm.algorithmId === OID.ec) {
    const curve = (
      key.algorithm.algorithmParams as asn1js.ObjectIdentifier | undefined
    )?.valueBlock?.toString();
    if (curve === OID.p256) return "P-256";
    if (curve === OID.p384) return "P-384";
  }
  throw new Failed("weak_algorithm");
}

/** ECDSA's DER `SEQUENCE { r, s }` as WebCrypto's fixed-size `r || s`. */
function ecdsaRaw(der: Uint8Array, size: number): Uint8Array {
  const parsed = asn1js.fromBER(der);
  const values = (parsed.result as asn1js.Sequence).valueBlock?.value as
    | asn1js.Integer[]
    | undefined;
  if (parsed.offset === -1 || values?.length !== 2) throw new Failed("bad_signature");
  const out = new Uint8Array(size * 2);
  values.forEach((value, index) => {
    let bytes = value.valueBlock.valueHexView;
    while (bytes.length > size && bytes[0] === 0) bytes = bytes.subarray(1);
    if (bytes.length > size) throw new Failed("bad_signature");
    out.set(bytes, index * size + (size - bytes.length));
  });
  return out;
}

/** The signature over the signed attributes, with the signer certificate's key. */
async function verifySignature(
  signerInfo: pkijs.SignerInfo,
  certificate: pkijs.Certificate,
  digest: "SHA-256" | "SHA-384" | "SHA-512",
  signedBytes: ArrayBuffer,
) {
  const algorithm = signerInfo.signatureAlgorithm.algorithmId;
  if (WEAK_SIGNATURES.has(algorithm)) throw new Failed("weak_algorithm");
  const key = keyStrength(certificate);
  const spki = certificate.subjectPublicKeyInfo.toSchema().toBER(false);
  const signature = signerInfo.signature.valueBlock.valueHexView;
  let verified: boolean;
  try {
    if (algorithm === OID.rsaPss) {
      if (key !== "rsa") throw new Failed("bad_signature");
      const params = new pkijs.RSASSAPSSParams({
        schema: signerInfo.signatureAlgorithm.algorithmParams,
      });
      const hash = DIGESTS[params.hashAlgorithm.algorithmId];
      const mgfHash = params.maskGenAlgorithm.algorithmParams
        ? new pkijs.AlgorithmIdentifier({ schema: params.maskGenAlgorithm.algorithmParams })
            .algorithmId
        : null;
      if (!hash || hash !== digest || DIGESTS[mgfHash ?? ""] !== hash)
        throw new Failed("weak_algorithm");
      const publicKey = await crypto.subtle.importKey(
        "spki",
        spki,
        { name: "RSA-PSS", hash },
        false,
        ["verify"],
      );
      verified = await crypto.subtle.verify(
        { name: "RSA-PSS", saltLength: params.saltLength },
        publicKey,
        signature,
        signedBytes,
      );
    } else if (key === "rsa") {
      const hash = algorithm === OID.rsa ? digest : SIGNATURE_HASHES[algorithm];
      if (!hash || hash !== digest) throw new Failed("bad_signature");
      const publicKey = await crypto.subtle.importKey(
        "spki",
        spki,
        { name: "RSASSA-PKCS1-v1_5", hash },
        false,
        ["verify"],
      );
      verified = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", publicKey, signature, signedBytes);
    } else {
      const hash = SIGNATURE_HASHES[algorithm];
      if (!hash || hash !== digest || !algorithm.startsWith("1.2.840.10045.4.3."))
        throw new Failed("bad_signature");
      const publicKey = await crypto.subtle.importKey(
        "spki",
        spki,
        { name: "ECDSA", namedCurve: key },
        false,
        ["verify"],
      );
      verified = await crypto.subtle.verify(
        { name: "ECDSA", hash },
        publicKey,
        ecdsaRaw(signature, key === "P-256" ? 32 : 48),
        signedBytes,
      );
    }
  } catch (error) {
    if (error instanceof Failed) throw error;
    throw new Failed("bad_signature");
  }
  if (!verified) throw new Failed("bad_signature");
}

interface ParsedRoot {
  root: SmimeRoot;
  certificate: pkijs.Certificate;
}

const parsedRoots = new WeakMap<readonly SmimeRoot[], ParsedRoot[]>();
function trustedRoots(list: readonly SmimeRoot[]): ParsedRoot[] {
  let roots = parsedRoots.get(list);
  if (!roots) {
    roots = list.flatMap((root) => {
      try {
        const der = Uint8Array.from(atob(root.der), (character) => character.charCodeAt(0));
        return [{ root, certificate: pkijs.Certificate.fromBER(der) }];
      } catch {
        return [];
      }
    });
    parsedRoots.set(list, roots);
  }
  return roots;
}

const selfIssued = (certificate: pkijs.Certificate) =>
  certificate.issuer.isEqual(certificate.subject);

/**
 * Every path from the signer to a trusted root through the signature's other
 * certificates, depth first, trying each candidate issuer: the set is unordered and a CA
 * can be cross-signed. The first path that passes {@link checkPath} wins; the failure of
 * the deepest path tried otherwise.
 */
async function findPath(
  leaf: pkijs.Certificate,
  pool: pkijs.Certificate[],
  roots: ParsedRoot[],
  check: (path: pkijs.Certificate[], root: ParsedRoot) => void,
): Promise<{ path: pkijs.Certificate[]; root: ParsedRoot }> {
  let failure: SmimeResult = "untrusted";
  // Each pair is verified once, however many paths go through it.
  const verified = new Map<pkijs.Certificate, Map<pkijs.Certificate, Promise<boolean>>>();
  const signs = (child: pkijs.Certificate, parent: pkijs.Certificate) => {
    let byParent = verified.get(child);
    if (!byParent) verified.set(child, (byParent = new Map()));
    let result = byParent.get(parent);
    if (!result) byParent.set(parent, (result = issuedBy(child, parent)));
    return result;
  };
  const walk = async (
    path: pkijs.Certificate[],
  ): Promise<{ path: pkijs.Certificate[]; root: ParsedRoot } | null> => {
    const current = path.at(-1)!;
    for (const root of roots) {
      if (!current.issuer.isEqual(root.certificate.subject)) continue;
      // oxlint-disable-next-line no-await-in-loop -- Roots with the issuer's name only.
      if (!(await signs(current, root.certificate))) continue;
      try {
        check(path, root);
        return { path, root };
      } catch (error) {
        if (error instanceof Failed) failure = error.result;
        else throw error;
      }
    }
    if (path.length + 1 >= SMIME_LIMITS.path) return null;
    for (const candidate of pool) {
      if (path.includes(candidate)) continue;
      if (!current.issuer.isEqual(candidate.subject)) continue;
      // oxlint-disable-next-line no-await-in-loop -- At most ten certificates.
      if (!(await signs(current, candidate))) continue;
      // oxlint-disable-next-line no-await-in-loop -- Depth first, at most five deep.
      const found = await walk([...path, candidate]);
      if (found) return found;
    }
    return null;
  };
  const found = await walk([leaf]);
  if (!found) throw new Failed(failure);
  return found;
}

function extKeyUsage(certificate: pkijs.Certificate): string[] | null {
  const usage = extension(certificate, OID.extKeyUsage)?.parsedValue as
    | pkijs.ExtKeyUsage
    | undefined;
  return usage ? usage.keyPurposes : null;
}

/** `digitalSignature` (bit 0) or `nonRepudiation` (bit 1); true without the extension. */
function maySign(certificate: pkijs.Certificate) {
  const item = extension(certificate, OID.keyUsage);
  if (!item) return true;
  const bytes = (item.parsedValue as asn1js.BitString | undefined)?.valueBlock.valueHexView;
  return bytes !== undefined && bytes.length > 0 && (bytes[0]! & 0xc0) !== 0;
}

/** The certificate's addresses: SAN `rfc822Name`, else the subject's `emailAddress`. */
function emailsOf(certificate: pkijs.Certificate): string[] {
  const names = (
    extension(certificate, OID.subjectAltName)?.parsedValue as pkijs.AltName | undefined
  )?.altNames;
  const fromSan = (names ?? [])
    .filter((name) => name.type === 1 && typeof name.value === "string")
    .map((name) => String(name.value).toLowerCase());
  if (fromSan.length > 0) return fromSan;
  const subject = attribute(certificate.subject, OID.emailAddress);
  return subject ? [subject.toLowerCase()] : [];
}

/** RFC 5280 4.2.1.10 for `rfc822Name`: a mailbox, a host, or `.domain` for its subdomains. */
function emailMatches(email: string, constraint: string) {
  const wanted = constraint.toLowerCase();
  if (wanted.includes("@")) return email === wanted;
  const domain = email.slice(email.lastIndexOf("@") + 1);
  if (wanted.startsWith(".")) return domain.endsWith(wanted);
  return domain === wanted;
}

/** A CA's `rfc822Name` name constraints against the signer's addresses. */
function withinNameConstraints(ca: pkijs.Certificate, emails: string[]) {
  const item = extension(ca, OID.nameConstraints);
  if (!item) return true;
  const constraints = item.parsedValue as pkijs.NameConstraints | undefined;
  if (!constraints) return false;
  const rfc822 = (subtrees: pkijs.GeneralSubtree[] | undefined) =>
    (subtrees ?? [])
      .filter((tree) => tree.base.type === 1 && typeof tree.base.value === "string")
      .map((tree) => String(tree.base.value));
  const permitted = rfc822(constraints.permittedSubtrees);
  const excluded = rfc822(constraints.excludedSubtrees);
  return emails.every(
    (email) =>
      (permitted.length === 0 || permitted.some((rule) => emailMatches(email, rule))) &&
      !excluded.some((rule) => emailMatches(email, rule)),
  );
}

/**
 * The path rules of ADR 0024 decision 2.4 and 2.5: algorithms, validity at receipt, CA
 * constraints, extended key usage, name constraints and the root's distrust date.
 */
function checkPath(path: pkijs.Certificate[], root: ParsedRoot, receivedAt: Date) {
  const [leaf, ...cas] = path;
  for (const certificate of path) {
    const algorithm = certificate.signatureAlgorithm.algorithmId;
    if (WEAK_SIGNATURES.has(algorithm)) throw new Failed("weak_algorithm");
    if (!CERTIFICATE_SIGNATURES.has(algorithm)) throw new Failed("untrusted");
    for (const item of certificate.extensions ?? [])
      if (item.critical && !KNOWN_EXTENSIONS.has(item.extnID)) throw new Failed("untrusted");
  }
  for (const certificate of [...path, root.certificate])
    if (certificate.notBefore.value > receivedAt || certificate.notAfter.value < receivedAt)
      throw new Failed("expired");
  if (basicConstraints(leaf!)?.cA === true) throw new Failed("untrusted");
  const leafUsage = extKeyUsage(leaf!);
  if (!leafUsage?.includes(OID.emailProtection) || !maySign(leaf!)) throw new Failed("untrusted");
  const emails = emailsOf(leaf!);
  cas.forEach((ca, index) => {
    const constraints = basicConstraints(ca);
    if (constraints?.cA !== true || !canSignCertificates(ca)) throw new Failed("untrusted");
    // The CAs between this one and the signer.
    const limit = constraints.pathLenConstraint;
    if (typeof limit === "number" && index > limit) throw new Failed("untrusted");
    const usage = extKeyUsage(ca);
    if (usage && !usage.includes(OID.emailProtection) && !usage.includes(OID.anyExtendedKeyUsage))
      throw new Failed("untrusted");
    if (!withinNameConstraints(ca, emails)) throw new Failed("untrusted");
  });
  if (!withinNameConstraints(root.certificate, emails)) throw new Failed("untrusted");
  const rootLimit = basicConstraints(root.certificate)?.pathLenConstraint;
  if (typeof rootLimit === "number" && cas.length > rootLimit) throw new Failed("untrusted");
  if (root.root.distrustAfter && leaf!.notBefore.value > new Date(root.root.distrustAfter))
    throw new Failed("untrusted");
}

function validation(certificate: pkijs.Certificate): SmimeValidation | null {
  const policies = extension(certificate, OID.certificatePolicies)?.parsedValue as
    | pkijs.CertificatePolicies
    | undefined;
  for (const policy of policies?.certificatePolicies ?? []) {
    const match = /^2\.23\.140\.1\.5\.([1-4])\.\d+$/.exec(policy.policyIdentifier);
    if (match) return VALIDATION[match[1]!]!;
  }
  return null;
}

async function signerFacts(
  leaf: pkijs.Certificate,
  issuer: pkijs.Certificate | null,
  root: ParsedRoot | null,
): Promise<SmimeSigner> {
  return {
    organization: attribute(leaf.subject, OID.organization),
    country: attribute(leaf.subject, OID.country),
    commonName: attribute(leaf.subject, OID.commonName),
    emails: emailsOf(leaf).slice(0, SMIME_LIMITS.emails),
    validation: validation(leaf),
    issuer: issuer
      ? (attribute(issuer.subject, OID.commonName) ?? attribute(issuer.subject, OID.organization))
      : null,
    root: root?.root.name ?? null,
    notBefore: leaf.notBefore.value.toISOString(),
    notAfter: leaf.notAfter.value.toISOString(),
    serial: hex(leaf.serialNumber.valueBlock.valueHexView),
    sha256: await certificateSha256(leaf),
  };
}

/**
 * The signer and each CA below the root against their issuers' CRLs. A certificate
 * counts as revoked only when revoked at or before receipt; a later revocation for key
 * compromise is a warning. A certificate already expired at the check is no longer on its
 * CRL: "unchecked", not worth retrying.
 */
async function checkRevocation(
  path: pkijs.Certificate[],
  rootCertificate: pkijs.Certificate,
  input: SmimeInput,
): Promise<{ revoked: boolean; revocation: SmimeRevocation }> {
  const chain = [...path, rootCertificate];
  let unchecked = false;
  let retry = false;
  let keyCompromiseLater = false;
  let oldest: string | null = null;
  for (let index = 0; index < path.length; index++) {
    const certificate = chain[index]!;
    const issuer = chain[index + 1]!;
    if (certificate.notAfter.value < input.now) {
      unchecked = true;
      continue;
    }
    const serial = hex(certificate.serialNumber.valueBlock.valueHexView);
    let found: CrlEntry | null | undefined;
    let thisUpdate: string | null = null;
    let temporary = false;
    for (const address of crlAddresses(certificate)) {
      // A lookup that throws (the catalog, say) failed for now, like a fetch.
      try {
        // oxlint-disable-next-line no-await-in-loop -- Tried in order until one answers.
        const crl = await input.crl(address, issuer);
        if ("temporary" in crl) {
          temporary ||= crl.temporary;
          continue;
        }
        // oxlint-disable-next-line no-await-in-loop -- One lookup.
        found = await crl.entry(serial);
        ({ thisUpdate } = crl);
        break;
      } catch {
        temporary = true;
      }
    }
    if (found === undefined) {
      unchecked = true;
      retry ||= temporary;
      continue;
    }
    if (found) {
      if (new Date(found.revokedAt) <= input.receivedAt)
        return {
          revoked: true,
          revocation: { state: "revoked", checkedAt: thisUpdate, retry: false, keyCompromiseLater },
        };
      if (found.reason === KEY_COMPROMISE) keyCompromiseLater = true;
    }
    if (thisUpdate && (oldest === null || thisUpdate < oldest)) oldest = thisUpdate;
  }
  return {
    revoked: false,
    revocation: unchecked
      ? { state: "unchecked", checkedAt: null, retry, keyCompromiseLater }
      : { state: "good", checkedAt: oldest, retry: false, keyCompromiseLater },
  };
}

const sha256Hex = async (bytes: Uint8Array) => hex(await crypto.subtle.digest("SHA-256", bytes));

/**
 * Checks the S/MIME signature of an original (its whole bytes). Never throws: any
 * unexpected error is `bad_structure`.
 */
export async function checkSmime(raw: Uint8Array, input: SmimeInput): Promise<SmimeCheck> {
  const check: SmimeCheck = {
    result: "not_signed",
    signatureSha256: null,
    signer: null,
    signedAt: null,
    revocation: null,
  };
  try {
    const parts = signedParts(raw);
    if (!parts) return check;
    check.signatureSha256 = await sha256Hex(parts.signature);

    let signedData: pkijs.SignedData;
    try {
      const info = pkijs.ContentInfo.fromBER(parts.signature);
      if (info.contentType !== OID.signedData) throw new Failed("bad_structure");
      signedData = new pkijs.SignedData({ schema: info.content });
    } catch {
      throw new Failed("bad_structure");
    }
    const { encapContentInfo, signerInfos } = signedData;
    if (
      encapContentInfo.eContentType !== OID.data ||
      encapContentInfo.eContent !== undefined ||
      signerInfos.length !== 1
    )
      throw new Failed("bad_structure");
    const certificates = (signedData.certificates ?? []).filter(
      (item): item is pkijs.Certificate => item instanceof pkijs.Certificate,
    );
    if (certificates.length === 0 || certificates.length > SMIME_LIMITS.certificates)
      throw new Failed("bad_structure");
    const signerInfo = signerInfos[0]!;
    const named = certificates.filter((item) => namedBySid(signerInfo.sid, item));
    if (named.length !== 1) throw new Failed("bad_structure");
    const leaf = named[0]!;
    check.signer = await signerFacts(leaf, null, null);

    const attributes = signerInfo.signedAttrs?.attributes;
    if (!attributes) throw new Failed("bad_structure");
    const typeValue = oneAttribute(attributes, OID.contentType);
    if (
      !(typeValue instanceof asn1js.ObjectIdentifier) ||
      typeValue.valueBlock.toString() !== OID.data
    )
      throw new Failed("bad_structure");
    const digestValue = oneAttribute(attributes, OID.messageDigest);
    if (!(digestValue instanceof asn1js.OctetString)) throw new Failed("bad_structure");
    const time = oneAttribute(attributes, OID.signingTime);
    if (time instanceof asn1js.UTCTime || time instanceof asn1js.GeneralizedTime)
      check.signedAt = time.toDate().toISOString();

    const digestId = signerInfo.digestAlgorithm.algorithmId;
    if (digestId === OID.sha1 || digestId === OID.md5) throw new Failed("weak_algorithm");
    const digest = DIGESTS[digestId];
    if (!digest) throw new Failed("bad_signature");
    const computed = hex(await crypto.subtle.digest(digest, parts.content));
    if (computed !== hex(digestValue.valueBlock.valueHexView)) throw new Failed("content_changed");
    await verifySignature(signerInfo, leaf, digest, signerInfo.signedAttrs!.encodedValue);

    const pool = certificates.filter((item) => item !== leaf && !selfIssued(item));
    const { path, root } = await findPath(
      leaf,
      pool,
      trustedRoots(input.roots ?? SMIME_ROOTS),
      (candidate, candidateRoot) => checkPath(candidate, candidateRoot, input.receivedAt),
    );
    check.signer = await signerFacts(leaf, path[1] ?? root.certificate, root);

    const { revoked, revocation } = await checkRevocation(path, root.certificate, input);
    check.revocation = revocation;
    if (revoked) throw new Failed("revoked");

    const from = singleFromMailbox(
      raw.subarray(0, Math.min(raw.byteLength, DKIM_LIMITS.headerBytes)),
    );
    check.result =
      from?.address && emailsOf(leaf).includes(from.address) ? "signed" : "address_mismatch";
    return check;
  } catch (error) {
    check.result = error instanceof Failed ? error.result : "bad_structure";
    return check;
  }
}
