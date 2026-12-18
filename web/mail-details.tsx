// The details a tap opens on a mail (docs/web-client.md, "Details"): who sent it, and how
// fumi handled it. The owner asked for these behind icons and the sender, not on the page
// itself, and for no policy IDs (2026-12-11 16:05 UTC), then for all of a mail's metadata
// folded behind one tap on its page (2026-12-11 17:13 UTC), but the addresses and the
// outcome line as the list shows it on the page (2026-12-12 03:15 UTC).
import AtSign from "lucide-react/icons/at-sign";
import BadgeCheck from "lucide-react/icons/badge-check";
import CircleAlert from "lucide-react/icons/circle-alert";
import CircleCheck from "lucide-react/icons/circle-check";
import CircleMinus from "lucide-react/icons/circle-minus";
import LoaderCircle from "lucide-react/icons/loader-circle";
import Inbox from "lucide-react/icons/inbox";
import Mail from "lucide-react/icons/mail";
import Reply from "lucide-react/icons/reply";
import Server from "lucide-react/icons/server";
import ShieldCheck from "lucide-react/icons/shield-check";
import Signature from "lucide-react/icons/signature";
import X from "lucide-react/icons/x";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type {
  MailAuth,
  MailBimi,
  MailDetailsResult,
  MailSender,
  MailSmime,
} from "../src/web-context.ts";
import { HandlingRows, ROWS, Row } from "./mail-handling.tsx";
import { getMailDetails } from "./mail.ts";
import { SenderLogo } from "./sender-logo.tsx";
import { receivedTime } from "./time.ts";

export type DetailsKind = "sender" | "handling";

/**
 * What a mail's details show, and `show`, which opens them on what was tapped (the mail
 * page opens all of them in place, so its kind is always "sender"). Where one sheet
 * serves many mails (the list), the hook is given no ID and `show` takes the tapped
 * mail's, with what the row showed of it (`seen`): the details are read again once that
 * changed, as a row that was pending when first opened may be notified now. The details
 * are read when first opened, once for each mail and `seen`; a failed read is tried
 * again on the next opening, or on `show` while open.
 */
export function useMailDetails(id?: string) {
  const [open, setOpen] = useState<{ kind: DetailsKind; id: string } | null>(null);
  // The answers read so far, by mail, and the mails being read now: an answer that comes
  // late is kept under its own mail, never shown for another.
  const [loaded, setLoaded] = useState<Readonly<Record<string, MailDetailsResult>>>({});
  const reading = useRef(new Set<string>());
  const show = (kind: DetailsKind, mail: string | undefined = id, seen = "") => {
    if (mail === undefined) return;
    // The key of the answer: the mail, and what its row showed when it was read.
    const of = `${mail}\n${seen}`;
    setOpen({ kind, id: of });
    if (reading.current.has(of)) return;
    const known = Object.hasOwn(loaded, of) ? loaded[of] : undefined;
    if (known && known.status !== "unavailable") return;
    reading.current.add(of);
    // A failed read shows as loading again while it is tried.
    if (known)
      setLoaded((before) =>
        Object.fromEntries(Object.entries(before).filter(([key]) => key !== of)),
      );
    void getMailDetails({ data: { id: mail } })
      .catch((): MailDetailsResult => ({ status: "unavailable" }))
      .then((details) => {
        setLoaded((before) => ({ ...before, [of]: details }));
        reading.current.delete(of);
        return undefined;
      });
  };
  const shown = open?.id ?? (id === undefined ? undefined : `${id}\n`);
  return {
    open: open?.kind ?? null,
    show,
    close: () => setOpen(null),
    details: shown !== undefined && Object.hasOwn(loaded, shown) ? loaded[shown]! : null,
  };
}

/**
 * A mail's details over the window: a sheet from the bottom on a phone, a box in the
 * middle on a wider window. Escape, the back gesture on Android, the close button and a
 * tap beside the sheet close it.
 */
export function MailDetails(props: {
  state: ReturnType<typeof useMailDetails>;
  /** The sheet's title and the line below it, as the mail's page shows them. */
  heading: Record<DetailsKind, { title: ReactNode; label: string; sub?: ReactNode }>;
}) {
  const { open, close, details } = props.state;
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) element.showModal();
    if (!open && element.open) element.close();
  }, [open]);
  const heading = open ? props.heading[open] : null;
  return (
    <dialog
      ref={dialog}
      onClose={close}
      aria-label={heading?.label}
      // A tap beside the sheet closes it too.
      closedby="any"
      className="m-0 mt-auto max-h-[85dvh] w-full max-w-none overflow-y-auto rounded-t-2xl bg-surface p-0 text-text shadow-xl backdrop:bg-black/40 md:m-auto md:max-w-lg md:rounded-2xl"
    >
      {open && heading ? (
        <div className="flex flex-col">
          <div className="flex items-center gap-2 border-b border-line py-2 pr-2 pl-5">
            <div className="min-w-0 flex-1">
              <h2 className="text-[17px] font-semibold wrap-anywhere">{heading.title}</h2>
              {heading.sub ? (
                <p className="text-[13px] text-muted wrap-anywhere">{heading.sub}</p>
              ) : null}
            </div>
            <button
              type="button"
              aria-label="Close"
              title="Close"
              onClick={() => dialog.current?.close()}
              className="flex size-11 shrink-0 items-center justify-center rounded-full hover:bg-hover"
            >
              <X aria-hidden="true" size={20} strokeWidth={1.8} />
            </button>
          </div>
          <div className="px-5 pt-4 pb-6">
            <Content kind={open} details={details} />
          </div>
        </div>
      ) : null}
    </dialog>
  );
}

/**
 * What the page does not show of a mail, opened in place below its sender by a tap on the
 * sender: how fumi handled it and how it arrived, read when first opened. The addresses
 * and the outcome line are on the page itself.
 */
export function MailInfo(props: { id: string; state: ReturnType<typeof useMailDetails> }) {
  const { details, show } = props.state;
  const ready = details?.status === "ready" ? details : null;
  return (
    <section
      id={props.id}
      aria-label="About this mail"
      className="mt-2 flex flex-col gap-5 rounded-xl border border-line px-4 py-4"
    >
      {ready ? (
        <>
          <div>
            <h2 className="mb-3 text-[13px] font-semibold text-muted">How fumi handled it</h2>
            <Content kind="handling" details={ready} />
          </div>
          <div>
            <h2 className="mb-3 text-[13px] font-semibold text-muted">How it arrived</h2>
            <Sender sender={ready.sender} withFrom={false} at={ready} />
          </div>
        </>
      ) : (
        // Loading, or why it could not be shown.
        <Content kind="sender" details={details} retry={() => show("sender")} />
      )}
    </section>
  );
}

function Content(props: {
  kind: DetailsKind;
  details: MailDetailsResult | null;
  /** Reads again in place; without it, closing and opening again does. */
  retry?: () => void;
}) {
  const { kind, details, retry } = props;
  if (details === null)
    return (
      <p className="flex justify-center py-6 text-muted">
        <LoaderCircle aria-hidden="true" size={22} strokeWidth={1.8} className="animate-spin" />
        <span className="sr-only">Loading</span>
      </p>
    );
  if (details.status === "unavailable" && retry)
    return (
      <p className="flex items-center gap-3 text-sm text-muted">
        The details could not be loaded.
        <button
          type="button"
          onClick={retry}
          className="-my-2 flex h-11 items-center rounded-full px-3 font-medium text-accent hover:bg-hover"
        >
          Try again
        </button>
      </p>
    );
  if (details.status !== "ready")
    return (
      <p className="text-sm text-muted">
        {details.status === "not_allowed"
          ? "This sign-in may not read mail."
          : details.status === "not_found"
            ? "There is no such mail."
            : "The details could not be loaded. Close and open them to try again."}
      </p>
    );
  if (kind === "sender") return <Sender sender={details.sender} at={details} />;
  return details.handling ? (
    <HandlingRows handling={details.handling} now={details.now} timeZone={details.timeZone} />
  ) : (
    <p className="text-sm text-muted">
      {/* Without `mail:routing` the answer holds none either. */}
      fumi recorded nothing more on how it handled this mail, or this sign-in may not see it.
    </p>
  );
}

/** `Name <address>`, or whichever of the two is known. */
const named = (from: MailSender["from"]) =>
  from === null
    ? "Unknown"
    : from.name && from.address
      ? `${from.name} <${from.address}>`
      : (from.name ?? from.address ?? "Unknown");

/**
 * Who sent the mail: the header fields, the envelope, the server, Cloudflare's verdict and
 * the BIMI check. `at`: the time and zone the details were read in, for the check's time.
 */
function Sender({
  sender,
  withFrom = true,
  at,
}: {
  sender: MailSender;
  withFrom?: boolean;
  at: { now: number; timeZone: string };
}) {
  const { auth } = sender;
  return (
    <>
      <dl className={ROWS}>
        {withFrom ? (
          <Row icon={AtSign} word="From">
            {named(sender.from)}
          </Row>
        ) : null}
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
    ? [CircleCheck, "text-good"]
    : BAD.has(result)
      ? [CircleAlert, "text-bad"]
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
