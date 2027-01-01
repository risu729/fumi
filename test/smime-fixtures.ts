// A synthetic S/MIME authority for the tests: a root, an issuing CA and signer
// certificates on ECDSA P-256 keys, CMS signatures and `multipart/signed` originals,
// built with pkijs. Nothing here is a real certificate, sender or mail.

import * as asn1js from "asn1js";
import * as pkijs from "pkijs";
import type { SmimeRoot } from "../src/security/smime-roots.ts";

const DAY = 24 * 60 * 60 * 1000;
export const NOW = new Date("2026-12-18T00:00:00Z");
/** When the synthetic mail arrived. */
export const RECEIVED = new Date("2026-12-17T00:00:00Z");

export interface Party {
  certificate: pkijs.Certificate;
  keys: CryptoKeyPair;
}

const utf8 = (value: string) => new asn1js.Utf8String({ value });
const printable = (value: string) => new asn1js.PrintableString({ value });

function name(entries: [string, asn1js.Utf8String | asn1js.PrintableString][]) {
  const result = new pkijs.RelativeDistinguishedNames();
  for (const [type, value] of entries)
    result.typesAndValues.push(new pkijs.AttributeTypeAndValue({ type, value }));
  return result;
}

function extension(extnID: string, critical: boolean, value: asn1js.AsnType) {
  return new pkijs.Extension({ extnID, critical, extnValue: value.toBER(false) });
}

async function keyPair(): Promise<CryptoKeyPair> {
  return (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
}

let serial = 5000;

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
  certificate.notBefore.value = options.notBefore ?? new Date(NOW.getTime() - 100 * DAY);
  certificate.notAfter.value = options.notAfter ?? new Date(NOW.getTime() + 300 * DAY);
  certificate.extensions = options.extensions;
  await certificate.subjectPublicKeyInfo.importKey(keys.publicKey);
  await certificate.sign((options.issuer?.keys ?? keys).privateKey, "SHA-256");
  return { certificate, keys };
}

const caExtensions = (pathLen?: number) => [
  extension(
    "2.5.29.19",
    true,
    new pkijs.BasicConstraints(
      pathLen === undefined ? { cA: true } : { cA: true, pathLenConstraint: pathLen },
    ).toSchema(),
  ),
  // keyCertSign and cRLSign.
  extension(
    "2.5.29.15",
    true,
    new asn1js.BitString({ valueHex: new Uint8Array([0x06]).buffer, unusedBits: 1 }),
  ),
];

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

export interface Authority {
  root: Party;
  ca: Party;
  roots: SmimeRoot[];
}

const base64 = (bytes: Uint8Array) => {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
};

async function sha256(bytes: ArrayBuffer | Uint8Array) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export async function createAuthority(
  options: { caCrl?: string; distrustAfter?: string } = {},
): Promise<Authority> {
  const root = await issue({
    subject: name([["2.5.4.3", utf8("Synthetic Mail Root")]]),
    extensions: caExtensions(),
  });
  const ca = await issue({
    subject: name([["2.5.4.3", utf8("Synthetic SMIME CA")]]),
    issuer: root,
    extensions: [
      ...caExtensions(0),
      extension(
        "2.5.29.37",
        false,
        new pkijs.ExtKeyUsage({ keyPurposes: ["1.3.6.1.5.5.7.3.4"] }).toSchema(),
      ),
      ...(options.caCrl ? [crlPoint(options.caCrl)] : []),
    ],
  });
  const der = new Uint8Array(root.certificate.toSchema().toBER(false));
  return {
    root,
    ca,
    roots: [
      {
        name: "Synthetic Mail Root",
        sha256: await sha256(der),
        distrustAfter: options.distrustAfter ?? null,
        der: base64(der),
      },
    ],
  };
}

export interface SignerOptions {
  emails?: string[];
  usage?: string[] | null;
  notBefore?: Date;
  notAfter?: Date;
  crl?: string;
  organization?: string;
}

export async function createSigner(
  authority: Authority,
  options: SignerOptions = {},
): Promise<Party> {
  const extensions = [
    extension(
      "2.5.29.17",
      false,
      new pkijs.AltName({
        altNames: (options.emails ?? ["notice@example.com"]).map(
          (value) => new pkijs.GeneralName({ type: 1, value }),
        ),
      }).toSchema(),
    ),
    // digitalSignature.
    extension(
      "2.5.29.15",
      true,
      new asn1js.BitString({ valueHex: new Uint8Array([0x80]).buffer, unusedBits: 7 }),
    ),
    extension(
      "2.5.29.32",
      false,
      new pkijs.CertificatePolicies({
        certificatePolicies: [
          new pkijs.PolicyInformation({ policyIdentifier: "2.23.140.1.5.2.3" }),
        ],
      }).toSchema(),
    ),
  ];
  const usage = options.usage === undefined ? ["1.3.6.1.5.5.7.3.4"] : options.usage;
  if (usage)
    extensions.push(
      extension("2.5.29.37", false, new pkijs.ExtKeyUsage({ keyPurposes: usage }).toSchema()),
    );
  if (options.crl) extensions.push(crlPoint(options.crl));
  return issue({
    subject: name([
      ["2.5.4.6", printable("JP")],
      ["2.5.4.10", utf8(options.organization ?? "Example Bank Ltd.")],
      ["2.5.4.3", utf8(options.organization ?? "Example Bank Ltd.")],
    ]),
    issuer: authority.ca,
    extensions,
    notBefore: options.notBefore,
    notAfter: options.notAfter,
  });
}

const attribute = (type: string, value: asn1js.AsnType) =>
  new pkijs.Attribute({ type, values: [value] });

/** A detached CMS signature of `content` by `signer`, carrying `certificates`. */
export async function sign(
  content: Uint8Array,
  signer: Party,
  certificates: pkijs.Certificate[],
  options: { digestOf?: Uint8Array; keys?: CryptoKeyPair } = {},
): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", options.digestOf ?? content);
  const signedAttrs = new pkijs.SignedAndUnsignedAttributes({
    type: 0,
    attributes: [
      attribute(
        "1.2.840.113549.1.9.3",
        new asn1js.ObjectIdentifier({ value: "1.2.840.113549.1.7.1" }),
      ),
      attribute("1.2.840.113549.1.9.5", new asn1js.UTCTime({ valueDate: RECEIVED })),
      attribute("1.2.840.113549.1.9.4", new asn1js.OctetString({ valueHex: digest })),
    ],
  });
  const signedData = new pkijs.SignedData({
    version: 1,
    encapContentInfo: new pkijs.EncapsulatedContentInfo({ eContentType: "1.2.840.113549.1.7.1" }),
    signerInfos: [
      new pkijs.SignerInfo({
        version: 1,
        sid: new pkijs.IssuerAndSerialNumber({
          issuer: signer.certificate.issuer,
          serialNumber: signer.certificate.serialNumber,
        }),
        signedAttrs,
      }),
    ],
    certificates,
  });
  // Sign the attributes as they are encoded (DER, sorted), tagged as a SET (RFC 5652 5.4).
  const attrs = new Uint8Array(signedAttrs.toSchema().toBER(false));
  attrs[0] = 0x31;
  const signerInfo = signedData.signerInfos[0]!;
  signerInfo.digestAlgorithm = new pkijs.AlgorithmIdentifier({
    algorithmId: "2.16.840.1.101.3.4.2.1",
  });
  signerInfo.signatureAlgorithm = new pkijs.AlgorithmIdentifier({
    algorithmId: "1.2.840.10045.4.3.2",
  });
  const raw = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      (options.keys ?? signer.keys).privateKey,
      attrs,
    ),
  );
  // WebCrypto's r || s as CMS's DER SEQUENCE.
  const integer = (bytes: Uint8Array) => {
    let value = bytes;
    while (value.length > 1 && value[0] === 0 && value[1]! < 0x80) value = value.subarray(1);
    if (value[0]! >= 0x80) value = Uint8Array.from([0, ...value]);
    return new asn1js.Integer({ valueHex: value });
  };
  signerInfo.signature = new asn1js.OctetString({
    valueHex: new asn1js.Sequence({
      value: [integer(raw.subarray(0, 32)), integer(raw.subarray(32))],
    }).toBER(false),
  });
  signedData.digestAlgorithms = [signerInfo.digestAlgorithm];
  const info = new pkijs.ContentInfo({
    contentType: "1.2.840.113549.1.7.2",
    content: signedData.toSchema(true),
  });
  return new Uint8Array(info.toSchema().toBER(false));
}

const encoder = new TextEncoder();
export const BODY =
  "Content-Type: text/plain; charset=us-ascii\r\nContent-Transfer-Encoding: 7bit\r\n\r\nSynthetic notice.\r\n";
const BOUNDARY = "----=_Part_1_2.3";

/** A `multipart/signed` original whose first part is `body`. */
export function signedMail(
  signature: Uint8Array,
  options: {
    from?: string | undefined;
    body?: string;
    extraPart?: boolean;
    boundary?: string;
  } = {},
): string {
  const boundary = options.boundary ?? BOUNDARY;
  const wrapped = base64(signature).replace(/.{76}/g, "$&\r\n");
  return [
    `From: ${options.from ?? "notice@example.com"}\r\n`,
    "To: me@example.invalid\r\nSubject: Synthetic\r\nMIME-Version: 1.0\r\n",
    `Content-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256;\r\n\tboundary="${boundary}"\r\n`,
    "\r\nThis is a cryptographically signed message in MIME format.\r\n\r\n",
    `--${boundary}\r\n`,
    options.body ?? BODY,
    `\r\n--${boundary}\r\n`,
    ...(options.extraPart
      ? [`Content-Type: text/plain\r\n\r\nExtra\r\n\r\n--${boundary}\r\n`]
      : []),
    "Content-Type: application/pkcs7-signature; name=smime.p7s; smime-type=signed-data\r\n",
    "Content-Transfer-Encoding: base64\r\n",
    'Content-Disposition: attachment; filename="smime.p7s"\r\n\r\n',
    `${wrapped}\r\n`,
    `--${boundary}--\r\n`,
  ].join("");
}

export const bytes = (text: string) => encoder.encode(text);

/**
 * A CRL of the issuing CA (or of the root) listing `revoked` at the given times and reasons;
 * `reasons` writes the reason extension that many times (0: an empty extension list).
 */
export async function createCrl(
  authority: Authority,
  revoked: { party: Party; at: Date; reason?: number; critical?: boolean; reasons?: number }[] = [],
  options: { signer?: "ca" | "root"; distributionPoint?: string; others?: number } = {},
): Promise<Uint8Array> {
  const signer = options.signer === "root" ? authority.root : authority.ca;
  const crl = new pkijs.CertificateRevocationList();
  crl.version = 1;
  crl.issuer = signer.certificate.subject;
  crl.thisUpdate = new pkijs.Time({ type: 0, value: new Date(NOW.getTime() - DAY) });
  crl.nextUpdate = new pkijs.Time({ type: 0, value: new Date(NOW.getTime() + 6 * DAY) });
  if (revoked.length)
    crl.revokedCertificates = revoked.map(
      (item) =>
        new pkijs.RevokedCertificate({
          userCertificate: item.party.certificate.serialNumber,
          revocationDate: new pkijs.Time({ type: 0, value: item.at }),
          ...(item.reason === undefined
            ? {}
            : {
                crlEntryExtensions: new pkijs.Extensions({
                  extensions: Array.from({ length: item.reasons ?? 1 }, () =>
                    extension(
                      "2.5.29.21",
                      item.critical ?? false,
                      new asn1js.Enumerated({ value: item.reason! }),
                    ),
                  ),
                }),
              }),
        }),
    );
  // Entries of other certificates, as a CA's long list has (with a reason, as most do).
  for (let index = 0; index < (options.others ?? 0); index++)
    (crl.revokedCertificates ??= []).push(
      new pkijs.RevokedCertificate({
        userCertificate: new asn1js.Integer({ value: 1_000_000 + index }),
        revocationDate: new pkijs.Time({ type: 0, value: new Date(NOW.getTime() - 2 * DAY) }),
        crlEntryExtensions: new pkijs.Extensions({
          extensions: [extension("2.5.29.21", false, new asn1js.Enumerated({ value: 4 }))],
        }),
      }),
    );
  if (options.distributionPoint)
    crl.crlExtensions = new pkijs.Extensions({
      extensions: [
        extension(
          "2.5.29.28",
          true,
          new pkijs.IssuingDistributionPoint({
            distributionPoint: [
              new pkijs.GeneralName({ type: 6, value: options.distributionPoint }),
            ],
          }).toSchema(),
        ),
      ],
    });
  await crl.sign(signer.keys.privateKey, "SHA-256");
  return new Uint8Array(crl.toSchema(true).toBER(false));
}

export function sha256Hex(data: Uint8Array) {
  return sha256(data);
}
