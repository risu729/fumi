// A synthetic mark certificate authority for the BIMI tests: a root, an issuing CA and
// VMC- or CMC-shaped leaves with a logotype extension, built with pkijs on ECDSA P-256
// keys. Nothing here is a real certificate or a real sender.

import * as asn1js from "asn1js";
import * as pkijs from "pkijs";

export const TINY_PS_LOGO = `<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>Example</title><rect width="10" height="10" fill="#1a73e8"/><circle cx="5" cy="5" r="3" fill="#ffffff"/></svg>`;

const DAY = 24 * 60 * 60 * 1000;
export const NOW = new Date("2026-12-12T00:00:00Z");

interface Party {
  certificate: pkijs.Certificate;
  keys: CryptoKeyPair;
}

const utf8 = (value: string) => new asn1js.Utf8String({ value });
const printable = (value: string) => new asn1js.PrintableString({ value });

type AttributeValue = asn1js.Utf8String | asn1js.PrintableString;

function name(entries: [string, AttributeValue][]) {
  const result = new pkijs.RelativeDistinguishedNames();
  for (const [type, value] of entries)
    result.typesAndValues.push(new pkijs.AttributeTypeAndValue({ type, value }));
  return result;
}

function extension(extnID: string, critical: boolean, value: asn1js.AsnType | ArrayBuffer) {
  return new pkijs.Extension({
    extnID,
    critical,
    extnValue: value instanceof ArrayBuffer ? value : value.toBER(false),
  });
}

async function gzip(text: string): Promise<Uint8Array> {
  const stream = new Blob([new TextEncoder().encode(text)])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/** RFC 3709 `subjectLogo [2] direct [0]` with one SVG image and its SHA-256. */
export async function logotypeExtension(svg: string, hashOf = svg) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(hashOf));
  const uri = `data:image/svg+xml;base64,${base64(await gzip(svg))}`;
  const details = new asn1js.Sequence({
    value: [
      new asn1js.IA5String({ value: "image/svg+xml" }),
      new asn1js.Sequence({
        value: [
          new asn1js.Sequence({
            value: [
              new asn1js.Sequence({
                value: [new asn1js.ObjectIdentifier({ value: "2.16.840.1.101.3.4.2.1" })],
              }),
              new asn1js.OctetString({ valueHex: hash }),
            ],
          }),
        ],
      }),
      new asn1js.Sequence({ value: [new asn1js.IA5String({ value: uri })] }),
    ],
  });
  return new asn1js.Sequence({
    value: [
      new asn1js.Constructed({
        idBlock: { tagClass: 3, tagNumber: 2 },
        value: [
          new asn1js.Constructed({
            idBlock: { tagClass: 3, tagNumber: 0 },
            value: [new asn1js.Sequence({ value: [new asn1js.Sequence({ value: [details] })] })],
          }),
        ],
      }),
    ],
  });
}

async function keyPair(): Promise<CryptoKeyPair> {
  return (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
}

let serial = 1000;

async function issue(options: {
  subject: pkijs.RelativeDistinguishedNames;
  issuer?: Party;
  extensions: pkijs.Extension[];
  notBefore?: Date | undefined;
  notAfter?: Date | undefined;
}): Promise<Party> {
  const keys = await keyPair();
  const certificate = new pkijs.Certificate();
  certificate.version = 2;
  certificate.serialNumber = new asn1js.Integer({ value: serial++ });
  certificate.subject = options.subject;
  certificate.issuer = options.issuer?.certificate.subject ?? options.subject;
  certificate.notBefore.value = options.notBefore ?? new Date(NOW.getTime() - 30 * DAY);
  certificate.notAfter.value = options.notAfter ?? new Date(NOW.getTime() + 300 * DAY);
  certificate.extensions = options.extensions;
  await certificate.subjectPublicKeyInfo.importKey(keys.publicKey);
  await certificate.sign((options.issuer?.keys ?? keys).privateKey, "SHA-256");
  return { certificate, keys };
}

function keyCertSign() {
  // keyCertSign (bit 5) and cRLSign (bit 6).
  return extension(
    "2.5.29.15",
    true,
    new asn1js.BitString({ valueHex: new Uint8Array([0x06]).buffer, unusedBits: 1 }),
  );
}

const bimiUsage = () =>
  extension(
    "2.5.29.37",
    false,
    new pkijs.ExtKeyUsage({ keyPurposes: ["1.3.6.1.5.5.7.3.31"] }).toSchema(),
  );

export interface Authority {
  root: Party;
  ca: Party;
  rootPem: string;
}

function crlPoint(url: string) {
  return extension(
    "2.5.29.31",
    false,
    new pkijs.CRLDistributionPoints({
      distributionPoints: [
        new pkijs.DistributionPoint({
          distributionPoint: [new pkijs.GeneralName({ type: 6, value: url })],
        }),
      ],
    }).toSchema(),
  );
}

export async function createAuthority(
  options: { caUsage?: boolean; caCrl?: string } = {},
): Promise<Authority> {
  const root = await issue({
    subject: name([["2.5.4.3", utf8("Synthetic Mark Root")]]),
    extensions: [
      extension("2.5.29.19", true, new pkijs.BasicConstraints({ cA: true }).toSchema()),
      keyCertSign(),
    ],
  });
  const ca = await issue({
    subject: name([["2.5.4.3", utf8("Synthetic Mark CA")]]),
    issuer: root,
    extensions: [
      extension(
        "2.5.29.19",
        true,
        new pkijs.BasicConstraints({ cA: true, pathLenConstraint: 0 }).toSchema(),
      ),
      keyCertSign(),
      ...(options.caUsage === false ? [] : [bimiUsage()]),
      ...(options.caCrl ? [crlPoint(options.caCrl)] : []),
    ],
  });
  return { root, ca, rootPem: toPem(root.certificate) };
}

export interface LeafOptions {
  domains?: string[];
  markType?: string;
  svg?: string;
  /** Hash a different text than the logo. */
  hashOf?: string;
  usage?: boolean;
  sct?: boolean;
  notBefore?: Date;
  notAfter?: Date;
  crl?: string;
  extraCritical?: string;
}

export async function createLeaf(authority: Authority, options: LeafOptions = {}): Promise<Party> {
  const markType = options.markType ?? "Registered Mark";
  const extensions = [
    extension(
      "2.5.29.17",
      false,
      new pkijs.AltName({
        altNames: (options.domains ?? ["example.com"]).map(
          (value) => new pkijs.GeneralName({ type: 2, value }),
        ),
      }).toSchema(),
    ),
    extension(
      "1.3.6.1.5.5.7.1.12",
      false,
      await logotypeExtension(options.svg ?? TINY_PS_LOGO, options.hashOf),
    ),
  ];
  if (options.usage !== false) extensions.push(bimiUsage());
  if (options.sct !== false)
    extensions.push(
      extension(
        "1.3.6.1.4.1.11129.2.4.2",
        false,
        new asn1js.OctetString({ valueHex: new Uint8Array(8).buffer }),
      ),
    );
  if (options.crl) extensions.push(crlPoint(options.crl));
  if (options.extraCritical)
    extensions.push(extension(options.extraCritical, true, new asn1js.Null()));
  return issue({
    subject: name([
      ["2.5.4.6", printable("JP")],
      ["2.5.4.10", utf8("Example Corp")],
      ["1.3.6.1.4.1.53087.1.13", utf8(markType)],
      ...(markType === "Registered Mark"
        ? ([
            ["1.3.6.1.4.1.53087.1.2", utf8("Japan Patent Office")],
            ["1.3.6.1.4.1.53087.1.3", printable("JP")],
            ["1.3.6.1.4.1.53087.1.4", utf8("1234567")],
          ] as [string, AttributeValue][])
        : ([
            [
              "1.3.6.1.4.1.53087.5.1",
              utf8("https://web.archive.org/web/2025/https://example.com/"),
            ],
          ] as [string, AttributeValue][])),
    ]),
    issuer: authority.ca,
    extensions,
    notBefore: options.notBefore,
    notAfter: options.notAfter,
  });
}

export function toPem(certificate: pkijs.Certificate): string {
  const der = new Uint8Array(certificate.toSchema().toBER(false));
  const body = base64(der).replace(/.{64}/g, "$&\n");
  return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
}

/** The PEM a sender publishes: leaf, issuing CA, root. */
export function chainPem(leaf: Party, authority: Authority): string {
  return toPem(leaf.certificate) + toPem(authority.ca.certificate) + authority.rootPem;
}

/** A CRL of the issuing CA (or of the root) listing `revoked`. */
export async function createCrl(
  authority: Authority,
  revoked: Party[] = [],
  options: { nextUpdate?: Date; signer?: "ca" | "root" } = {},
) {
  const signer = options.signer === "root" ? authority.root : authority.ca;
  const nextUpdate = options.nextUpdate;
  const crl = new pkijs.CertificateRevocationList();
  crl.version = 1;
  crl.issuer = signer.certificate.subject;
  crl.thisUpdate = new pkijs.Time({ type: 0, value: new Date(NOW.getTime() - DAY) });
  crl.nextUpdate = new pkijs.Time({
    type: 0,
    value: nextUpdate ?? new Date(NOW.getTime() + 6 * DAY),
  });
  if (revoked.length)
    crl.revokedCertificates = revoked.map(
      (party) =>
        new pkijs.RevokedCertificate({
          userCertificate: party.certificate.serialNumber,
          revocationDate: new pkijs.Time({ type: 0, value: new Date(NOW.getTime() - DAY) }),
        }),
    );
  await crl.sign(signer.keys.privateKey, "SHA-256");
  return new Uint8Array(crl.toSchema(true).toBER(false));
}
