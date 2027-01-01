// What fumi found out about one mail, as the web client and MCP show it. No Workers types: the
// browser's program imports this file.

/**
 * What fumi did with a mail's notification (docs/web-client.md, "Outcome"): the job of
 * the routing dispatch and its lanes, read under `mail:read`.
 */
export interface MailOutcome {
  /**
   * `notified`: the notification was accepted by its destination (outcome `notify`).
   * `left`: nobody was woken; the inbox sweep reads it (`leave`: a rule, the classifier,
   * the cutoff or a gate). `ignored`: a rule decided nothing is owed (`ignore`). `owner`:
   * an owner plugin took the mail. `unknown`: no decision yet, retried as things change.
   * `pending`: an offer or notification is still under way. `failed`: the notification
   * was refused for good (ADR 0017 item 7).
   */
  result: "notified" | "left" | "ignored" | "owner" | "unknown" | "pending" | "failed";
  /**
   * Where the outcome came from: a static rule, the classifier step (also when it gave
   * no answer, such as `reason: "budget_exhausted"`), or neither of them.
   */
  by: "rule" | "model" | null;
  /** The ID of the deciding rule; null for the default and for rows from before it was kept. */
  rule: string | null;
  /**
   * The rule's readable name, as the active rules label it now; null for a rule without
   * one, or no longer among them, which the screens name by its ID in words.
   */
  label: string | null;
  /** The category a notification carries, such as `security`. */
  category: string | null;
  /** The owner plugin that took the mail. */
  owner: string | null;
  /** The decision marked the mail as spam: a spam rule or the classifier's spam answer
   * (ADR 0021 decision 4). False for any other decision, and while there is none. */
  spam: boolean;
  /** The symbolic reason otherwise, such as `body_not_supported` or `policy_exclusion`. */
  reason: string | null;
}

/**
 * The BIMI check of one live mail as it held when checked (docs/bimi.md, ADR 0018).
 * `kind` is null when no logo shows, `result` then saying why (`no_record`,
 * `dmarc_not_enforced`, ...). `certificate` is the mark certificate's summary when one
 * was read and passed its checks (also beside a revoked one); every text field in it is
 * the certificate's. `certificateFailure` is why a certificate did not count, beside a
 * self-asserted logo or none. `afterReceipt`: checked later than the mail arrived, with
 * that day's DNS and certificates.
 */
export interface MailBimi {
  result: string;
  kind: "vmc" | "cmc" | "self_asserted" | null;
  logo: string | null;
  recordDomain: string | null;
  checkedAt: string;
  afterReceipt: boolean;
  certificateFailure: string | null;
  revocation: "good" | "revoked" | "unchecked" | null;
  certificate: {
    kind: "vmc" | "cmc";
    markType: string;
    holder: string | null;
    country: string | null;
    trademarkOffice: string | null;
    trademarkCountry: string | null;
    trademarkNumber: string | null;
    /** A CMC's prior-use evidence URL, shown as text, never as a link. */
    priorUseEvidence: string | null;
    issuer: string;
    root: string;
    notAfter: string;
    /** The first ten domains it names; `moreDomains` counts the rest. */
    domains: string[];
    moreDomains: number;
  } | null;
}

/**
 * The S/MIME check of one mail, live or imported, as it held when checked (docs/smime.md,
 * ADR 0024). The signature covers the body only. `result` is `signed`, or why not
 * (`address_mismatch`, `revoked`, `expired`, `untrusted`, `weak_algorithm`,
 * `bad_signature`, `content_changed`, `bad_structure`). `signer` is the signer
 * certificate's facts when its path to a trusted root passed (`signed`,
 * `address_mismatch`); every text field in it is the certificate's. `signedAt` is the
 * sender's own clock. `afterReceipt`: checked later than the mail arrived.
 */
export interface MailSmime {
  result: string;
  signer: {
    organization: string | null;
    country: string | null;
    commonName: string | null;
    emails: string[];
    validation: "mailbox" | "organization" | "sponsor" | "individual" | null;
    issuer: string | null;
    root: string | null;
    notBefore: string;
    notAfter: string;
  } | null;
  signedAt: string | null;
  revocation: "good" | "revoked" | "unchecked" | null;
  revocationCheckedAt: string | null;
  /** A certificate of the path was revoked after the mail arrived, for key compromise. */
  keyCompromiseLater: boolean;
  checkedAt: string;
  afterReceipt: boolean;
}
