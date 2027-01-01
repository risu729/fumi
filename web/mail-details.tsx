// The details a tap opens on a mail (docs/web-client.md, "Details"): who sent it, and how
// fumi handled it. The owner asked for these behind icons and the sender, not on the page
// itself, and for no policy IDs (2026-12-11 16:05 UTC), then for all of a mail's metadata
// folded behind one tap on its page (2026-12-11 17:13 UTC), but the addresses and the
// outcome line as the list shows it on the page (2026-12-12 03:15 UTC).
import BadgeCheck from "lucide-react/icons/badge-check";
import CircleAlert from "lucide-react/icons/circle-alert";
import CircleCheck from "lucide-react/icons/circle-check";
import CircleMinus from "lucide-react/icons/circle-minus";
import LoaderCircle from "lucide-react/icons/loader-circle";
import Inbox from "lucide-react/icons/inbox";
import Mail from "lucide-react/icons/mail";
import Reply from "lucide-react/icons/reply";
import Server from "lucide-react/icons/server";
import ShieldAlert from "lucide-react/icons/shield-alert";
import ShieldCheck from "lucide-react/icons/shield-check";
import Signature from "lucide-react/icons/signature";
import { useRef, useState } from "react";
import type { MailAuth, MailDetailsResult, MailSender } from "../src/web/web-context.ts";
import type { MailBimi, MailSmime } from "../src/shared/mail-facts.ts";
import { HandlingRows, ROWS, Row } from "./mail-handling.tsx";
import { getMailDetails } from "./mail.ts";
import { SenderLogo } from "./sender-logo.tsx";
import { receivedTime } from "./time.ts";

/**
 * The details of a mail or an SMS, which its page opens over it: read when first opened, once, and
 * kept while the page is open; a failed read is tried again on the next `show`.
 */
export function useMailDetails(id: string) {
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState<MailDetailsResult | null>(null);
  const reading = useRef(false);
  const show = () => {
    setOpen(true);
    if (reading.current || (details && details.status !== "unavailable")) return;
    reading.current = true;
    // A failed read shows as loading again while it is tried.
    setDetails(null);
    void getMailDetails({ data: { id } })
      .catch((): MailDetailsResult => ({ status: "unavailable" }))
      .then((answer) => {
        setDetails(answer);
        reading.current = false;
        return undefined;
      });
  };
  return { open, show, close: () => setOpen(false), details };
}

/**
 * What the page does not show of a mail, behind one tap: whether its sender is verified,
 * how fumi handled it, and folded below, how it arrived. Of an SMS, how fumi handled it
 * alone: its page shows the rest. Read when first opened.
 */
export function MailInfo(props: { state: ReturnType<typeof useMailDetails> }) {
  const { details, show } = props.state;
  return (
    <div className="flex flex-col gap-5 px-5 pt-1 pb-6">
      {details?.status === "ready" ? (
        <>
          {details.sender ? <Verified sender={details.sender} /> : null}
          <section>
            {/* The sheet of an SMS has these words as its title. */}
            {details.sender ? (
              <h3 className="mb-3 text-[13px] font-semibold text-muted">How fumi handled it</h3>
            ) : null}
            {details.handling ? (
              <HandlingRows
                handling={details.handling}
                now={details.now}
                timeZone={details.timeZone}
              />
            ) : (
              <p className="text-sm text-muted">
                {/* Without `mail:routing` the answer holds none either. */}
                fumi recorded nothing more on how it handled this message, or this sign-in may not
                see it.
              </p>
            )}
          </section>
          {details.sender ? (
            <details className="border-y border-line">
              <summary className="flex min-h-12 cursor-pointer items-center text-[15px] font-semibold">
                Authentication and delivery
              </summary>
              <div className="pt-1 pb-4">
                <Sender sender={details.sender} at={details} />
              </div>
            </details>
          ) : null}
        </>
      ) : (
        // Loading, or why it could not be shown.
        <NotReady details={details} retry={show} />
      )}
    </div>
  );
}

/**
 * Whether the mail's sending domain is who it says, in one sentence: Cloudflare's DMARC
 * result, of the sender's own delivery alone (a forwarded mail's is Gmail's).
 */
function Verified({ sender }: { sender: MailSender }) {
  const { auth } = sender;
  if (sender.relayed || !auth?.found) return null;
  const dmarc = auth.results.find((item) => item.method === "dmarc");
  const domain = dmarc?.properties["header.from"];
  const passed = dmarc?.result === "pass";
  const Icon = passed ? ShieldCheck : ShieldAlert;
  return (
    <p className="flex gap-2.5 text-sm text-muted">
      <Icon
        aria-hidden="true"
        size={19}
        strokeWidth={1.8}
        className={`mt-px shrink-0 ${passed ? "text-text" : "text-warn"}`}
      />
      <span className="min-w-0 wrap-anywhere">
        {passed ? (
          <>
            {domain ? (
              <>
                <span className="font-semibold text-text">{domain}</span> is verified as the sending
                domain
              </>
            ) : (
              "The sending domain is verified"
            )}{" "}
            (DMARC pass).
          </>
        ) : (
          `The sending domain is not verified (DMARC ${dmarc?.result ?? "none"}).`
        )}
      </span>
    </p>
  );
}

function NotReady(props: {
  details: Exclude<MailDetailsResult, { status: "ready" }> | null;
  retry: () => void;
}) {
  const { details, retry } = props;
  if (details === null)
    return (
      <p className="flex justify-center py-6 text-muted">
        <LoaderCircle aria-hidden="true" size={22} strokeWidth={1.8} className="animate-spin" />
        <span className="sr-only">Loading</span>
      </p>
    );
  if (details.status === "unavailable")
    return (
      <p className="flex items-center gap-3 text-sm text-muted">
        The details could not be loaded.
        <button
          type="button"
          onClick={retry}
          className="-my-2 flex h-11 items-center rounded-full px-3 font-semibold text-text hover:bg-hover"
        >
          Try again
        </button>
      </p>
    );
  return (
    <p className="text-sm text-muted">
      {details.status === "not_allowed"
        ? "This sign-in may not read this message."
        : "There is no such message."}
    </p>
  );
}

/**
 * Who sent the mail: the header fields, the envelope, the server, Cloudflare's verdict and
 * the BIMI check. `at`: the time and zone the details were read in, for the check's time.
 */
function Sender({ sender, at }: { sender: MailSender; at: { now: number; timeZone: string } }) {
  const { auth } = sender;
  return (
    <>
      <dl className={ROWS}>
        {sender.replyTo.length > 0 ? (
          <Row icon={Reply} word="Reply-To">
            {sender.replyTo.join(", ")}
          </Row>
        ) : null}
        {sender.envelopeFrom === null ? null : (
          <Row icon={Mail} word="Envelope from">
            {sender.envelopeFrom === "" ? (
              <span className="text-muted">none, as a bounce has</span>
            ) : (
              sender.envelopeFrom
            )}
            <span className="block text-[13px] text-muted">
              {sender.relayed
                ? "Gmail's forwarding address"
                : "The address the sending server gave for replies about delivery"}
            </span>
          </Row>
        )}
        {sender.envelopeTo === null ? null : (
          <Row icon={Inbox} word="Envelope to">
            {sender.envelopeTo}
            <span className="block text-[13px] text-muted">
              {sender.relayed
                ? "fumi's address Gmail forwarded it to"
                : "The address fumi received it at, whatever its To says"}
            </span>
          </Row>
        )}
        {auth?.server ? (
          <Row icon={Server} word="Sent by">
            {auth.server.ip}
            <ServerNames server={auth.server} />
            <span className="block text-[13px] text-muted">
              {sender.relayed
                ? "The Gmail server that forwarded it to fumi"
                : "The server that handed the mail to Cloudflare"}
            </span>
          </Row>
        ) : null}
        {auth ? <Verdict auth={auth} /> : null}
      </dl>
      <p className="mt-4 text-[13px] text-muted">
        {auth === null
          ? sender.live
            ? "The original of this mail could not be read, so Cloudflare's record is not shown."
            : "fumi did not receive this mail itself, so it holds no record of its delivery."
          : sender.relayed
            ? "Cloudflare's record at receipt, of the delivery Gmail forwarded, not the sender's own."
            : "Cloudflare's record at receipt."}
      </p>
      {sender.bimi ? (
        // fumi's own check, apart from Cloudflare's record above.
        <dl className={`${ROWS} mt-4`}>
          <Bimi bimi={sender.bimi} at={at} />
        </dl>
      ) : null}
      {sender.smime ? (
        // fumi's own check of the body's signature, live or imported mail alike.
        <dl className={`${ROWS} mt-4`}>
          <Smime smime={sender.smime} at={at} />
        </dl>
      ) : null}
    </>
  );
}

/** The names the server goes by, under its address, when it has any. */
function ServerNames({ server }: { server: NonNullable<MailAuth["server"]> }) {
  const names = [
    // The PTR record: whoever holds the address names it. Cloudflare's own field
    // usually records none, so its absence says nothing.
    server.host ? `reverse DNS ${server.host}` : null,
    server.helo && server.helo !== server.host ? `called itself ${server.helo}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return names ? <span className="block text-[13px] text-muted">{names}</span> : null;
}

const METHOD_WORDS = { dkim: "DKIM", spf: "SPF", dmarc: "DMARC", arc: "ARC" } as const;
const GOOD = new Set(["pass"]);
const BAD = new Set(["fail", "softfail", "permerror"]);

/** `pass` with a check, `fail` with a mark of alarm, others plain. */
function Result({ result }: { result: string }) {
  const [Icon, tone] = GOOD.has(result)
    ? [CircleCheck, "text-text"]
    : BAD.has(result)
      ? [CircleAlert, "text-warn"]
      : [CircleMinus, "text-muted"];
  return (
    <span className={`inline-flex items-center gap-1 font-medium ${tone}`}>
      <Icon aria-hidden="true" size={15} strokeWidth={2} />
      {result}
    </span>
  );
}

/**
 * Cloudflare's verdict, one line per result: "DKIM pass linear.app", "DMARC pass
 * linear.app, policy reject". An SPF result of the HELO name alone is left out beside one
 * of the envelope sender.
 */
function Verdict({ auth }: { auth: MailAuth }) {
  if (!auth.found)
    return (
      <Row icon={ShieldCheck} word="Authentication">
        <span className="text-muted">This mail holds no result from Cloudflare.</span>
      </Row>
    );
  const mailFrom = auth.results.some(
    (item) => item.method === "spf" && item.properties["smtp.mailfrom"] !== undefined,
  );
  const shown = auth.results.filter(
    (item) =>
      !(mailFrom && item.method === "spf" && item.properties["smtp.mailfrom"] === undefined),
  );
  if (shown.length === 0)
    return (
      <Row icon={ShieldCheck} word="Authentication">
        <span className="text-muted">Cloudflare recorded no DKIM, SPF, DMARC or ARC result.</span>
      </Row>
    );
  return shown.map((item, index) => {
    const what =
      item.method === "dkim"
        ? (item.properties["header.d"] ?? item.properties["header.i"])
        : item.method === "spf"
          ? (item.properties["smtp.mailfrom"] ?? item.properties["smtp.helo"])
          : item.method === "dmarc"
            ? item.properties["header.from"]
            : undefined;
    const policy = item.properties["policy.dmarc"];
    return (
      // Results repeat (two DKIM signatures); their order never changes.
      // oxlint-disable-next-line react/no-array-index-key
      <Row key={index} icon={ShieldCheck} word={METHOD_WORDS[item.method]}>
        <span className="flex flex-wrap items-center gap-x-2">
          <Result result={item.result} />
          {what ? <span>{what}</span> : null}
        </span>
        {policy ? <span className="block text-[13px] text-muted">{`policy ${policy}`}</span> : null}
      </Row>
    );
  });
}

/** Why a certificate did not count, after "the certificate". */
const CERTIFICATE_FAILURES: Record<string, string> = {
  certificate_unavailable: "could not be fetched",
  certificate_unreadable: "could not be read",
  certificate_untrusted: "does not lead to a BIMI root",
  certificate_expired: "has expired",
  certificate_not_yet_valid: "is not valid yet",
  certificate_constraints: "breaks its issuers' constraints",
  certificate_algorithm: "uses a key or signature BIMI does not allow",
  certificate_usage: "is not issued for BIMI",
  certificate_critical_extension: "has an extension fumi does not know",
  certificate_mark_type: "names no known mark type",
  certificate_domain: "is for other domains",
  certificate_not_logged: "is not logged (no SCTs)",
  certificate_logo: "holds a logo that does not check",
};

/** Why no logo shows, as one line. */
const NO_LOGO: Record<string, string> = {
  forwarded: "Gmail forwarded it, so Cloudflare checked Gmail's delivery, not the sender's.",
  no_authentication: "The mail holds no result from Cloudflare.",
  from_unusable: "The From field does not name exactly one sender.",
  dmarc_not_pass: "DMARC did not pass for the From domain.",
  not_aligned: "No DKIM signature or SPF result of the From domain passed.",
  dmarc_not_enforced: "The From domain's DMARC policy is not quarantine or reject.",
  no_record: "The sender publishes no BIMI record.",
  declined: "The sender's BIMI record declines to show a logo.",
  ambiguous_record: "The sender publishes more than one BIMI record.",
  no_logo: "The BIMI record names no logo fumi could use.",
  certificate_revoked: "Its issuer revoked the mark certificate.",
  logo_unavailable: "The logo could not be fetched.",
  logo_not_svg: "The logo is not an SVG image.",
  logo_not_tiny_ps: "The logo is not SVG Tiny PS, the format BIMI asks for.",
  logo_unsafe: "The logo holds a script, a link or an animation.",
  logo_too_complex: "The logo is too complex to draw.",
  logo_render: "The logo could not be drawn.",
};

/** What the logo rests on, as the first line of the BIMI row. */
function bimiKind(bimi: MailBimi) {
  if (bimi.kind === "vmc") return "Verified mark (VMC)";
  if (bimi.kind === "cmc") return "Common mark (CMC)";
  if (bimi.kind === "self_asserted")
    return bimi.certificateFailure
      ? `Self-asserted: the certificate ${CERTIFICATE_FAILURES[bimi.certificateFailure] ?? "did not check"}`
      : "Self-asserted, no certificate";
  return null;
}

/**
 * The sender's BIMI logo and what it rests on (ADR 0018 decision 4), as fumi checked it:
 * the logo at 64 px, its kind, the record's domain and the time of the check, then the
 * mark certificate's facts. Without a logo, one line with the reason.
 */
function Bimi({ bimi, at }: { bimi: MailBimi; at: { now: number; timeZone: string } }) {
  const kind = bimiKind(bimi);
  const checked = receivedTime(bimi.checkedAt, at.now, at.timeZone);
  const certificate = bimi.certificate;
  const note = "block text-[13px] text-muted";
  return (
    <Row icon={BadgeCheck} word="BIMI">
      {kind ? (
        <span className="flex items-start gap-3">
          <SenderLogo logo={bimi.logo} large />
          <span className="min-w-0">
            <span className="block font-medium">{kind}</span>
            {bimi.recordDomain ? (
              <span className={note}>{`Record of ${bimi.recordDomain}`}</span>
            ) : null}
          </span>
        </span>
      ) : (
        <span className="text-muted">
          {NO_LOGO[bimi.result] ?? "No logo."}
          {/* Why the certificate, which would have given the logo, did not count. */}
          {bimi.certificateFailure && bimi.result !== "certificate_revoked"
            ? ` The certificate ${CERTIFICATE_FAILURES[bimi.certificateFailure] ?? "did not check"}.`
            : null}
        </span>
      )}
      {certificate ? (
        <span className="mt-2 block">
          {certificate.holder ? (
            <span className="block">
              {certificate.country
                ? `${certificate.holder}, ${certificate.country}`
                : certificate.holder}
            </span>
          ) : null}
          <span className={note}>
            {[
              certificate.markType,
              certificate.trademarkOffice,
              certificate.trademarkNumber ? `No. ${certificate.trademarkNumber}` : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
          {certificate.priorUseEvidence ? (
            // Shown as text, never as a link: the certificate's own words.
            <span className={note}>{`Prior use: ${certificate.priorUseEvidence}`}</span>
          ) : null}
          <span className={note}>{`Issued by ${certificate.issuer} · ${certificate.root}`}</span>
          <span className={note}>
            {`Valid until ${receivedTime(certificate.notAfter, at.now, at.timeZone)?.full ?? certificate.notAfter}`}
          </span>
          <span className={note}>
            {certificate.moreDomains > 0
              ? `For ${certificate.domains.join(", ")} and ${certificate.moreDomains} more`
              : `For ${certificate.domains.join(", ")}`}
          </span>
          {bimi.revocation ? (
            <span className={note}>
              {bimi.revocation === "good"
                ? "Not revoked (its CRLs checked)"
                : bimi.revocation === "revoked"
                  ? "Revoked"
                  : "Revocation not checked: a CRL could not be read"}
            </span>
          ) : null}
          <span className={note}>Logged (SCTs present; not verified)</span>
        </span>
      ) : null}
      {checked ? (
        <span className={`${note} mt-2`}>
          {bimi.afterReceipt
            ? `Checked ${checked.full}, after the mail arrived`
            : `Checked ${checked.full}, on arrival`}
        </span>
      ) : null}
    </Row>
  );
}

/** Why the body's signature does not count, as one line. */
const SMIME_FAILURES: Record<string, string> = {
  address_mismatch: "The certificate is for another address than the From address.",
  revoked: "A certificate of the signature was revoked before the mail arrived.",
  expired: "A certificate of the signature was not valid when the mail arrived.",
  untrusted: "The certificate does not lead to a root trusted for email.",
  weak_algorithm: "The signature uses an algorithm too weak to trust (SHA-1, MD5 or a small key).",
  bad_signature: "The signature does not verify with the certificate's key.",
  content_changed: "The body was changed after it was signed.",
  bad_structure: "The signed mail is malformed, so fumi did not read its signature.",
};

/** The validation type of the S/MIME Baseline Requirements, as words. */
const VALIDATION: Record<string, string> = {
  mailbox: "Mailbox validated",
  organization: "Organization validated",
  sponsor: "Sponsor validated",
  individual: "Individual validated",
};

/**
 * The body's S/MIME signature as fumi checked it (ADR 0024 decision 5): who signed the
 * body, from the signer certificate, its issuer, validity and revocation, then the
 * sender's signing time and the check. A failure is one line with its reason, with the
 * rest only when the certificate itself passed (`address_mismatch`).
 */
function Smime({ smime, at }: { smime: MailSmime; at: { now: number; timeZone: string } }) {
  const note = "block text-[13px] text-muted";
  const signer = smime.signer;
  const time = (iso: string | null) =>
    iso ? (receivedTime(iso, at.now, at.timeZone)?.full ?? iso) : null;
  const checked = time(smime.checkedAt);
  // The organization the CA validated, else the address: a common name may be unvalidated.
  const name = signer
    ? signer.organization
      ? [signer.organization, signer.country].filter(Boolean).join(", ")
      : (signer.emails[0] ?? null)
    : null;
  return (
    <Row icon={Signature} word="S/MIME">
      {smime.result === "signed" ? (
        <span className="block font-medium">{`Body signed by ${name || "an unnamed signer"}`}</span>
      ) : (
        <span className="block text-muted">
          {SMIME_FAILURES[smime.result] ?? "The signature did not check."}
        </span>
      )}
      {signer ? (
        <span className="mt-2 block">
          {smime.result !== "signed" && signer.organization ? (
            <span className="block">{name}</span>
          ) : null}
          {signer.emails.length > 0 ? (
            <span className={note}>{signer.emails.join(", ")}</span>
          ) : null}
          {signer.validation ? <span className={note}>{VALIDATION[signer.validation]}</span> : null}
          {signer.issuer || signer.root ? (
            <span className={note}>
              {`Issued by ${[signer.issuer, signer.root].filter(Boolean).join(" · ")}`}
            </span>
          ) : null}
          <span className={note}>
            {`Valid ${time(signer.notBefore)} to ${time(signer.notAfter)}`}
          </span>
          {smime.revocation ? (
            <span className={note}>
              {smime.revocation === "good"
                ? "Not revoked (its CRLs checked)"
                : "Revocation not checked: a CRL could not be read, or the certificate has expired"}
            </span>
          ) : null}
          {smime.keyCompromiseLater ? (
            <span className={note}>
              Revoked after the mail arrived because its key was compromised
            </span>
          ) : null}
        </span>
      ) : null}
      {signer && smime.signedAt ? (
        <span className={`${note} mt-2`}>{`Signed ${time(smime.signedAt)} (sender's clock)`}</span>
      ) : null}
      {signer && checked ? (
        <span className={note}>
          {smime.afterReceipt
            ? `Checked ${checked}, after the mail arrived`
            : `Checked ${checked}, on arrival`}
        </span>
      ) : null}
      {signer || smime.result === "signed" ? (
        <span className={note}>Subject, From, To and Date are not covered by the signature.</span>
      ) : null}
    </Row>
  );
}
