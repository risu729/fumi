import { MAIL_READ_LIMITS } from "../mail/mail-read.ts";
import { SEARCH_LIMITS } from "../search/search-limits.ts";
import { PAGE_LIMITS } from "../shared/page-token.ts";
import { OUTBOUND_LIMITS } from "../outbound/outbound-limits.ts";
import * as v from "valibot";
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import { INLINE_ATTACHMENT_LIMITS } from "../outbound/outbound-input.ts";
import {
  routingPolicyConfigSchema,
  SENDER_NOTE_LIMIT,
  senderNoteFields,
} from "../routing/routing-policy.ts";
import { ROUTING_USAGE_LIMITS } from "../routing/routing-rules.ts";
import { MATCH_FIELDS } from "../routing/routing-fields.ts";
import { ROUTING_LIMITS, ruleOutcomeSchema, routingRuleSchema } from "../routing/routing.ts";

import { setMailStateSchema } from "../mail/mail-state.ts";

/** A rule as the tools take it: the validator's own shape with ADR 0017 outcome names,
 * and its expiry as `expires_at`, as the tools name times. JSON Schema cannot say "a
 * real date", so the expiry is the `toISOString` form here and the writer checks the
 * date (invalid_arguments, path add.0.expires_at). */
const { expiresAt: _expiresAt, ...ruleEntries } = routingRuleSchema.entries;
const ruleInput = v.strictObject({
  ...ruleEntries,
  outcome: v.optional(ruleOutcomeSchema),
  expires_at: v.optional(
    v.pipe(v.string(), v.regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)),
  ),
});
/** A sender note as the tools take it: `expires_at` in `toISOString` form; the policy
 * writer checks that it is a real date. */
const { expiresAt: senderNoteExpiry, ...senderNoteEntries } = senderNoteFields.entries;
const senderNoteInput = v.strictObject({ ...senderNoteEntries, expires_at: senderNoteExpiry });
export const identifier = v.pipe(v.string(), v.minLength(1), v.maxLength(200));
const searchQuery = v.pipe(v.string(), v.maxLength(SEARCH_LIMITS.queryCharacters));
const shortText = v.pipe(v.string(), v.maxLength(1000));
const address = v.pipe(v.string(), v.minLength(3), v.maxLength(254));
const addresses = v.pipe(v.array(address), v.maxLength(OUTBOUND_LIMITS.recipients));
const boundedBody = v.pipe(v.string(), v.maxLength(100_000));
const page = {
  max_results: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(PAGE_LIMITS.rows)),
    PAGE_LIMITS.defaultRows,
  ),
  next_page_token: v.optional(v.pipe(v.string(), v.maxLength(PAGE_LIMITS.tokenCharacters))),
};
const sendAt = v.optional(
  v.pipe(
    v.string(),
    v.maxLength(29),
    v.description(
      "Approved send time in RFC 3339 with Z or an explicit UTC offset, up to 30 days ahead. Omit to submit now.",
    ),
  ),
);
const expandCopies = v.optional(v.boolean());
export const payloadSchema = v.strictObject({
  text: v.optional(boundedBody),
  html: v.optional(boundedBody),
  attachments: v.optional(
    v.pipe(
      v.array(
        v.strictObject({
          attachment_id: identifier,
          sha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
        }),
      ),
      v.maxLength(OUTBOUND_LIMITS.attachments),
    ),
  ),
});
/** The mail that a message answers or forwards: one of the two at most. */
const parentEntries = {
  reply_message_id: v.optional(identifier),
  forward_message_id: v.optional(identifier),
  quote: v.optional(v.boolean()),
  include_attachments: v.optional(v.boolean()),
};
export const mailInputEntries = {
  to: addresses,
  cc: v.optional(addresses),
  bcc: v.optional(addresses),
  from_address: v.optional(address),
  subject: v.pipe(v.string(), v.maxLength(998)),
  payload: payloadSchema,
  ...parentEntries,
  reply_to: v.optional(address),
};
export const mailInputSchema = v.strictObject(mailInputEntries);
/** A rule set id: the dispatch revision (ADR 0020). */
const ruleSetId = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const policy = routingPolicyConfigSchema.entries;
/** An attachment of an archived mail, or a file fumi downloaded from its links. */
const archivedAttachmentId = v.pipe(
  v.string(),
  v.regex(/^(?:part_(?:0|[1-9][0-9]?)|link_(?:[0-9]|[1-5][0-9]|6[0-3]))$/),
);
export const toolSchemas = {
  get_mail_health: v.strictObject({}),
  search_mail_content: v.strictObject({
    ...page,
    query: v.pipe(
      v.string(),
      v.minLength(SEARCH_LIMITS.phraseLeast),
      v.maxLength(SEARCH_LIMITS.phraseMost),
    ),
    filters: v.optional(searchQuery),
    expand_copies: expandCopies,
  }),
  get_profile: v.strictObject({}),
  search_messages: v.strictObject({
    ...page,
    query: v.optional(searchQuery),
    format: v.optional(v.picklist(["full", "ids"]), "full"),
    archive_source: v.optional(v.picklist(["all", "gmail", "email_routing", "mailbox_export"])),
    label_ids: v.optional(
      v.nullable(
        v.pipe(
          v.array(v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,128}$/))),
          v.maxLength(SEARCH_LIMITS.labels),
        ),
      ),
    ),
    expand_copies: expandCopies,
  }),
  read_messages: v.strictObject({
    message_ids: v.pipe(
      v.array(identifier),
      v.minLength(1),
      v.maxLength(MAIL_READ_LIMITS.messages),
    ),
    format: v.optional(v.picklist(["full", "metadata", "minimal", "raw"]), "full"),
    conversation: v.optional(v.boolean(), false),
  }),
  read_attachment: v.strictObject({
    message_id: identifier,
    attachment_id: v.optional(identifier),
    filename: v.optional(shortText),
    include_image: v.optional(v.boolean()),
  }),
  create_attachment_download: v.strictObject({
    message_id: identifier,
    attachment_id: archivedAttachmentId,
  }),
  preview_email: mailInputSchema,
  create_draft: mailInputSchema,
  get_draft: v.strictObject({ draft_id: identifier }),
  list_drafts: v.strictObject(page),
  update_draft: v.strictObject({
    draft_id: identifier,
    expected_revision: v.pipe(v.number(), v.integer(), v.minValue(1)),
    to: v.optional(addresses),
    cc: v.optional(addresses),
    bcc: v.optional(addresses),
    from_address: v.optional(address),
    subject: v.optional(v.pipe(v.string(), v.maxLength(998))),
    payload: v.optional(payloadSchema),
    ...parentEntries,
    reply_to: v.optional(address),
  }),
  send_email: v.strictObject({ ...mailInputEntries, idempotency_key: identifier, send_at: sendAt }),
  list_scheduled_sends: v.strictObject(page),
  cancel_scheduled_send: v.strictObject({ operation_id: identifier }),
  send_draft: v.strictObject({
    send_at: sendAt,
    draft_id: identifier,
    expected_revision: v.pipe(v.number(), v.integer(), v.minValue(1)),
    idempotency_key: identifier,
  }),
  get_send_status: v.strictObject({ operation_id: identifier }),
  upload_attachment: v.strictObject({
    filename: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
    content_type: v.pipe(v.string(), v.maxLength(100)),
    // format "byte" is the OpenAPI marker for base64. It did not make the Claude
    // app offer file references (docs/mcp-file-transfer.md), but it is accurate.
    content_base64: v.pipe(
      v.string(),
      v.maxLength(INLINE_ATTACHMENT_LIMITS.base64Characters),
      v.metadata({ format: "byte" }),
      v.description("The base64-encoded content of the attachment."),
    ),
  }),
  create_attachment_upload: v.strictObject({
    filename: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
    content_type: v.pipe(v.string(), v.maxLength(100)),
    size: v.pipe(
      v.number(),
      v.integer(),
      v.minValue(1),
      v.maxValue(OUTBOUND_LIMITS.attachmentBytes),
      v.description("The file's exact size in bytes."),
    ),
    sha256: v.pipe(
      v.string(),
      v.regex(/^[a-f0-9]{64}$/),
      v.description("The file's SHA-256 as 64 lowercase hex digits, as sha256sum prints it."),
    ),
  }),
  copy_attachment: v.strictObject({
    message_id: identifier,
    attachment_id: archivedAttachmentId,
    sha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/)),
  }),
  list_routing_rules: v.strictObject({ rule_set_id: v.optional(ruleSetId) }),
  routing_rule_usage: v.strictObject({
    rule_set_id: v.optional(ruleSetId),
    window_days: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.maxValue(ROUTING_USAGE_LIMITS.maxWindowDays),
      ),
      ROUTING_USAGE_LIMITS.defaultWindowDays,
    ),
    max_decisions: v.optional(
      v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(ROUTING_USAGE_LIMITS.maxDecisions)),
      ROUTING_USAGE_LIMITS.maxDecisions,
    ),
    samples_per_rule: v.optional(
      v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(ROUTING_USAGE_LIMITS.maxSamples)),
      ROUTING_USAGE_LIMITS.defaultSamples,
    ),
  }),
  explain_routing: v.strictObject({
    message_id: v.pipe(v.string(), v.regex(/^(?:mail_[a-zA-Z0-9-]{1,128}|sms_[0-9a-f-]{36})$/)),
  }),
  // The rule shape is the configuration validator's own schema.
  change_routing_rules: v.strictObject({
    expected_rule_set_id: ruleSetId,
    add: v.optional(v.pipe(v.array(ruleInput), v.maxLength(ROUTING_LIMITS.rules))),
    update: v.optional(v.pipe(v.array(ruleInput), v.maxLength(ROUTING_LIMITS.rules))),
    remove: v.optional(
      v.pipe(v.array(routingRuleSchema.entries.id), v.maxLength(ROUTING_LIMITS.rules)),
    ),
  }),
  rollback_routing_rules: v.strictObject({
    expected_rule_set_id: ruleSetId,
    to_rule_set_id: ruleSetId,
  }),
  update_routing_settings: v.strictObject({
    expected_rule_set_id: ruleSetId,
    enabled: v.optional(v.boolean()),
    fallback: v.optional(ruleOutcomeSchema),
    // A UTC instant in toISOString form, the form of received_at; the writer also checks
    // that it is a real date.
    notify_received_after: v.optional(
      v.nullable(v.pipe(v.string(), v.regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/))),
    ),
  }),
  get_routing_policy: v.strictObject({ policy_id: v.optional(ruleSetId) }),
  // Each field is the classifier policy validator's own schema.
  update_routing_policy: v.strictObject({
    expected_policy_id: ruleSetId,
    enabled: v.optional(policy.enabled),
    model: v.optional(policy.model),
    instructions: v.optional(policy.instructions),
    minimum_confidence: v.optional(policy.minimumConfidence),
    max_calls_per_day: v.optional(policy.maxCallsPerDay),
    allow_model_ignore: v.optional(policy.allowModelIgnore),
    allow_spam_ignore: v.optional(v.boolean()),
    close_check_model: v.optional(v.nullable(policy.model)),
    link_selection_enabled: v.optional(v.boolean()),
    // The whole list; the policy validator checks the rest (`senderNoteSchema`, unique ids).
    sender_notes: v.optional(v.pipe(v.array(senderNoteInput), v.maxLength(SENDER_NOTE_LIMIT))),
  }),
  rollback_routing_policy: v.strictObject({
    expected_policy_id: ruleSetId,
    to_policy_id: ruleSetId,
  }),
  set_mail_state: setMailStateSchema,
};

const attachmentOutput = v.looseObject({
  attachment_id: identifier,
  sha256: v.string(),
  size: v.number(),
  filename: v.nullable(v.string()),
});
const inputOutput = v.looseObject({
  to: addresses,
  from_address: address,
  subject: v.string(),
  payload: v.looseObject({
    text: v.optional(v.string()),
    html: v.optional(v.string()),
    attachments: v.optional(
      v.array(v.looseObject({ attachment_id: identifier, sha256: v.string() })),
    ),
  }),
});
const draftOutput = v.looseObject({
  draft_id: identifier,
  revision: v.number(),
  input: inputOutput,
  created_at: v.number(),
  updated_at: v.number(),
  created_by: v.string(),
  updated_by: v.string(),
});
const scheduleFields = {
  send_at: v.pipe(v.string(), v.isoTimestamp()),
  draft_id: v.nullable(identifier),
  draft_revision: v.nullable(v.number()),
};
const sendOutput = v.looseObject({
  operation_id: identifier,
  state: v.picklist([
    "prepared",
    "accepted",
    "rejected",
    "unknown",
    "scheduled",
    "cancelled",
    "needs_review",
  ]),
  send_at: v.optional(scheduleFields.send_at),
  draft_id: v.optional(scheduleFields.draft_id),
  draft_revision: v.optional(scheduleFields.draft_revision),
  provider_message_id: v.nullable(v.string()),
  failure_code: v.nullable(v.string()),
  recipients: v.array(
    v.looseObject({
      address: v.string(),
      kind: v.string(),
      state: v.string(),
      event_timestamp: v.number(),
    }),
  ),
  recipients_omitted: v.optional(v.literal(true)),
  created_at: v.number(),
  updated_at: v.number(),
});
const sentOutput = v.looseObject({
  ...sendOutput.entries,
  /** Null when they could not be read: the send itself stands. */
  attachments: v.nullable(v.array(v.strictObject({ filename: v.string(), size: v.number() }))),
});
const storedState = v.picklist(["kept", "done"]);
const stateValue = v.picklist(["new", "kept", "done"]);
const stateTime = v.pipe(v.string(), v.isoTimestamp());
const mailStateOutput = v.strictObject({
  value: stateValue,
  at: v.nullable(stateTime),
  actor: v.nullable(v.string()),
  note: v.nullable(v.string()),
  changes: v.array(
    v.strictObject({
      at: stateTime,
      from: v.nullable(storedState),
      to: stateValue,
      actor: v.string(),
      note: v.nullable(v.string()),
    }),
  ),
});
/** The message's page in the web client; null for a send that was not submitted or was rejected. */
const webUrl = v.nullable(v.string());
/** What the routing did with a mail or an SMS (`MailOutcome`). */
const routingOutcomeOutput = v.nullable(
  v.looseObject({
    result: v.picklist(["notified", "left", "ignored", "owner", "unknown", "pending", "failed"]),
    by: v.nullable(v.picklist(["rule", "model"])),
    rule: v.nullable(v.string()),
    label: v.nullable(v.string()),
    category: v.nullable(v.string()),
    owner: v.nullable(v.string()),
    reason: v.nullable(v.string()),
    spam: v.boolean(),
  }),
);
const mailOutput = v.looseObject({
  id: identifier,
  web_url: webUrl,
  mail_state: v.optional(
    v.nullable(
      v.strictObject({
        ...mailStateOutput.entries,
        copies: v.array(v.strictObject({ id: identifier, value: v.nullable(stateValue) })),
        copies_truncated: v.boolean(),
      }),
    ),
  ),
  thread_id: identifier,
  label_ids: v.array(v.string()),
  extraction: v.optional(
    v.looseObject({
      status: v.picklist(["pending", "complete", "blocked"]),
      failure_code: v.nullable(v.string()),
    }),
  ),
  content_truncated: v.optional(v.boolean()),
  extraction_file_uri: v.optional(v.string()),
  routing_outcome: v.optional(routingOutcomeOutput),
  conversation: v.optional(
    v.nullable(
      v.looseObject({
        messages: v.array(v.looseObject({ id: identifier, at: v.nullable(v.string()) })),
        truncated: v.boolean(),
      }),
    ),
  ),
});
const sha256 = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/));
const routingId = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,63}$/));
const routingCode = v.nullable(v.pipe(v.string(), v.regex(/^[a-z][a-z0-9_]{0,63}$/)));
const routingCategory = v.nullable(v.pipe(v.string(), v.regex(/^[a-z][a-z0-9_-]{0,63}$/)));
const routingOutcome = v.picklist(["notify", "leave", "ignore", "unknown"]);
const isoTime = v.pipe(v.string(), v.isoTimestamp());
const count = v.pipe(v.number(), v.integer(), v.minValue(0));
const ruleSetStatus = v.picklist([
  "configured",
  "absent",
  "not_found",
  "unreadable",
  "unavailable",
]);
const ruleSetOperation = v.picklist([
  "import",
  "propose",
  "update",
  "retire",
  "change",
  "rollback",
  "settings",
  "manifest",
]);
const ruleSetEntry = {
  id: v.pipe(count, v.minValue(1)),
  created_at: isoTime,
  created_by: v.string(),
  operation: ruleSetOperation,
  rule_id: v.nullable(routingId),
  rolled_back_to: v.nullable(v.pipe(count, v.minValue(1))),
};
const ruleSetOutput = v.strictObject({
  status: ruleSetStatus,
  id: v.nullable(ruleSetEntry.id),
  created_at: v.nullable(isoTime),
  created_by: v.nullable(v.string()),
  operation: v.nullable(ruleSetOperation),
  rule_id: v.nullable(routingId),
  rolled_back_to: ruleSetEntry.rolled_back_to,
  generation: v.nullable(v.pipe(count, v.minValue(1))),
  enabled: v.nullable(v.boolean()),
  activated: v.nullable(v.boolean()),
  notify_received_after: v.nullable(isoTime),
  configuration_sha256: v.nullable(sha256),
  fallback: v.nullable(ruleOutcomeSchema),
  fallback_suppresses_push_only_rules: v.nullable(v.boolean()),
  rules: v.array(
    v.strictObject({
      id: routingId,
      priority: count,
      match: v.string(),
      outcome: v.nullable(ruleOutcomeSchema),
      category: routingCategory,
      urgent: v.nullable(v.boolean()),
      label: v.nullable(v.string()),
      push: v.nullable(v.boolean()),
      suppresses_push_only_rules: v.boolean(),
      spam: v.nullable(v.boolean()),
      expires_at: v.nullable(isoTime),
      expired: v.boolean(),
      added_at: v.nullable(isoTime),
      changed_at: v.nullable(isoTime),
    }),
  ),
  adoptions: v.array(
    v.strictObject({
      plugin_id: routingId,
      mode: v.picklist(["exclusive", "observer"]),
      version: v.string(),
      manifest_sha256: sha256,
      enabled: v.boolean(),
      priority: count,
      input_fields: v.array(v.picklist(MATCH_FIELDS)),
    }),
  ),
});
const ruleOperation = v.picklist(["propose", "update", "retire", "change", "rollback", "settings"]);
const ruleChangeOutput = v.strictObject({
  operation: ruleOperation,
  rule_id: v.nullable(routingId),
  rule_set_id: v.pipe(count, v.minValue(1)),
  previous_rule_set_id: v.pipe(count, v.minValue(1)),
  rolled_back_to: v.nullable(v.pipe(count, v.minValue(1))),
  configuration_sha256: sha256,
  changed_by: v.string(),
  changed_at: isoTime,
  rule_count: count,
  dispatch: v.picklist(["active", "paused", "stale", "disabled", "unknown"]),
});
const ruleEditOutput = v.strictObject({
  ...ruleChangeOutput.entries,
  added: v.array(routingId),
  updated: v.array(routingId),
  removed: v.array(routingId),
  /** The added and updated rules that hold back push-only ones. */
  suppresses_push_only_rules: v.array(routingId),
});
const policyEntry = v.strictObject({
  id: v.pipe(count, v.minValue(1)),
  created_at: isoTime,
  created_by: v.string(),
  operation: v.picklist(["import", "update", "rollback"]),
  rolled_back_to: v.nullable(v.pipe(count, v.minValue(1))),
});
const policyChangeOutput = v.strictObject({
  operation: v.picklist(["update", "rollback"]),
  policy_id: v.pipe(count, v.minValue(1)),
  previous_policy_id: v.pipe(count, v.minValue(1)),
  rolled_back_to: v.nullable(v.pipe(count, v.minValue(1))),
  policy_sha256: sha256,
  changed_by: v.string(),
  changed_at: isoTime,
});
const getPolicyOutput = v.strictObject({
  status: v.picklist(["configured", "absent", "not_found", "unreadable", "unavailable"]),
  policy: v.nullable(
    v.strictObject({
      ...policyEntry.entries,
      enabled: v.boolean(),
      provider: v.literal("anthropic"),
      model: v.string(),
      instructions: v.string(),
      minimum_confidence: v.number(),
      max_calls_per_day: count,
      allow_model_ignore: v.boolean(),
      allow_spam_ignore: v.boolean(),
      close_check_model: v.nullable(v.string()),
      link_selection_enabled: v.nullable(v.boolean()),
      sender_notes: v.array(
        v.strictObject({
          ...senderNoteEntries,
          expires_at: v.nullable(isoTime),
          expired: v.boolean(),
        }),
      ),
      policy_sha256: sha256,
    }),
  ),
  policies: v.nullable(v.array(policyEntry)),
});
const routingOutputs = {
  change_routing_rules: ruleEditOutput,
  rollback_routing_rules: ruleChangeOutput,
  update_routing_settings: ruleChangeOutput,
  get_routing_policy: getPolicyOutput,
  update_routing_policy: policyChangeOutput,
  rollback_routing_policy: policyChangeOutput,
  list_routing_rules: v.strictObject({
    rule_set: ruleSetOutput,
    rule_sets: v.nullable(v.array(v.strictObject(ruleSetEntry))),
  }),
  routing_rule_usage: v.strictObject({
    rule_set_id: v.nullable(v.pipe(count, v.minValue(1))),
    status: ruleSetStatus,
    configuration_sha256: v.nullable(sha256),
    window: v.strictObject({ days: count, start: isoTime, end: isoTime }),
    evaluation: v.strictObject({
      source: v.literal("mail_extractions"),
      max_rows: count,
      scanned: count,
      truncated: v.boolean(),
      oldest_scanned_received_at: v.nullable(v.string()),
      default_outcome: v.nullable(ruleOutcomeSchema),
      default_matches: count,
      not_evaluated: v.array(
        v.strictObject({
          reason: v.picklist([
            "extraction_pending",
            "processing_failed",
            "invalid_metadata",
            "evaluation_error",
            "auth_domain_unread",
          ]),
          count,
        }),
      ),
      rules: v.array(
        v.strictObject({
          rule_id: routingId,
          matches: count,
          first_matched_at: v.nullable(v.string()),
          last_matched_at: v.nullable(v.string()),
          sample_message_ids: v.array(identifier),
        }),
      ),
      unmatched_rule_ids: v.array(routingId),
      unmatched_covers_window: v.boolean(),
      plugin_candidates: v.array(
        v.strictObject({
          plugin_id: routingId,
          mode: v.picklist(["exclusive", "observer"]),
          count,
        }),
      ),
    }),
    classifier: v.strictObject({
      source: v.literal("routing_classifications"),
      max_rows: count,
      scanned: count,
      truncated: v.boolean(),
      outcomes: v.array(
        v.strictObject({
          state: v.picklist(["pending", "complete", "held", "unknown"]),
          outcome: v.nullable(routingOutcome),
          category: routingCategory,
          evidence_code: routingCode,
          count,
        }),
      ),
    }),
    dispatch: v.strictObject({
      source: v.literal("routing_dispatch_jobs"),
      max_rows: count,
      scanned_jobs: count,
      jobs_truncated: v.boolean(),
      jobs: v.array(v.strictObject({ state: v.string(), reason: routingCode, count })),
      scanned_offers: count,
      offers_truncated: v.boolean(),
      offers: v.array(v.strictObject({ lane: v.string(), state: v.string(), count })),
      scanned_deliveries: count,
      deliveries_truncated: v.boolean(),
      deliveries: v.array(v.strictObject({ plugin_id: v.string(), state: v.string(), count })),
    }),
  }),
  explain_routing: v.strictObject({
    message_id: identifier,
    received_at: v.nullable(v.string()),
    provenance: v.picklist(["live", "historical"]),
    decided_by: v.strictObject({
      kind: v.picklist([
        "plugin",
        "rule",
        "rule_or_default",
        "classifier",
        "unresolved",
        "not_evaluated",
      ]),
      plugin_id: v.nullable(routingId),
      rule_id: v.nullable(routingId),
      outcome: v.nullable(v.picklist(["notify", "leave", "ignore", "unknown", "unresolved"])),
      category: routingCategory,
      evidence_code: routingCode,
      revision: v.nullable(count),
    }),
    dispatch: v.strictObject({
      job: v.nullable(
        v.strictObject({
          state: v.string(),
          reason: routingCode,
          outcome: v.nullable(routingOutcome),
          rule_id: v.nullable(routingId),
          revision: count,
          updated_at: isoTime,
        }),
      ),
      offers: v.array(
        v.strictObject({
          lane: v.string(),
          state: v.string(),
          failure_code: routingCode,
          revision: count,
          generation: count,
          attempts: count,
          manifest_version: v.nullable(v.string()),
          updated_at: isoTime,
        }),
      ),
      offers_truncated: v.boolean(),
      deliveries: v.array(
        v.strictObject({
          plugin_id: v.string(),
          state: v.string(),
          failure_code: routingCode,
          attempts: count,
          revision: v.nullable(count),
          category: routingCategory,
          urgent: v.nullable(v.boolean()),
          evidence_code: routingCode,
          rule_id: v.nullable(routingId),
          updated_at: isoTime,
        }),
      ),
      deliveries_truncated: v.boolean(),
    }),
    classifications: v.array(
      v.strictObject({
        policy_sha256: v.string(),
        state: v.string(),
        outcome: v.nullable(routingOutcome),
        category: routingCategory,
        urgent: v.nullable(v.boolean()),
        evidence_code: routingCode,
        failure_code: routingCode,
        updated_at: isoTime,
      }),
    ),
    classifications_truncated: v.boolean(),
    expiring_rules: v.nullable(
      v.array(v.strictObject({ rule_id: routingId, expires_at: isoTime, applied: v.boolean() })),
    ),
    expiring_sender_notes: v.nullable(
      v.array(v.strictObject({ note_id: routingId, expires_at: isoTime, applied: v.boolean() })),
    ),
    rule_id_note: v.string(),
  }),
};
const smsOutput = v.looseObject({
  id: v.string(),
  web_url: webUrl,
  sender: v.string(),
  recipient: v.nullable(v.string()),
  sim_number: v.nullable(v.number()),
  line_number: v.nullable(v.string()),
  received_at: isoTime,
  device_received_at: v.string(),
  text: v.optional(v.string()),
  text_truncated: v.optional(v.boolean()),
  gateway_message_id: v.optional(v.string()),
  raw_sha256: v.optional(sha256),
  routing_outcome: v.optional(routingOutcomeOutput),
  mail_state: v.optional(v.nullable(mailStateOutput)),
});
/** A message that could not be read. */
const unreadOutput = v.strictObject({
  id: identifier,
  error: v.strictObject({ code: v.string() }),
});
export const toolOutputSchemas = {
  ...routingOutputs,
  get_mail_health: v.looseObject({
    observed_at: v.string(),
    status: v.picklist(["observations_available", "partial_observations"]),
    archive_completeness: v.literal("unknown"),
    sections: v.record(v.string(), v.unknown()),
    coverage: v.record(v.string(), v.unknown()),
  }),
  search_mail_content: v.looseObject({
    matches: v.array(
      v.looseObject({
        message_id: identifier,
        web_url: webUrl,
        excerpt: v.string(),
        citation: v.record(v.string(), v.unknown()),
      }),
    ),
    next_page_token: v.nullable(v.string()),
    coverage: v.record(v.string(), v.unknown()),
  }),
  get_profile: v.looseObject({
    principal_id: v.string(),
    scopes: v.array(v.string()),
    from_addresses: v.array(v.string()),
    from_domains: v.array(v.string()),
    sender_policy: v.strictObject({
      new_mail: v.string(),
      reply_default: v.string(),
      override: v.string(),
    }),
    limits: v.record(v.string(), v.number()),
    search_coverage: v.string(),
    mail_content_trust: v.literal("untrusted_data"),
    sms: v.optional(
      v.strictObject({
        status: v.picklist(["observed", "unavailable"]),
        last_received_at: v.nullable(isoTime),
        content_trust: v.literal("untrusted_data"),
      }),
    ),
  }),
  search_messages: v.looseObject({
    messages: v.optional(v.array(v.looseObject({ id: identifier, web_url: webUrl }))),
    /** With format ids, in place of messages. */
    message_ids: v.optional(v.array(identifier)),
    next_page_token: v.nullable(v.string()),
    coverage: v.record(v.string(), v.unknown()),
  }),
  read_messages: v.strictObject({
    messages: v.array(v.union([mailOutput, smsOutput, unreadOutput])),
    /** Of a conversation. */
    truncated: v.optional(v.boolean()),
  }),
  read_attachment: v.looseObject({
    message_id: identifier,
    attachment_id: identifier,
    filename: v.nullable(v.string()),
    mime_type: v.string(),
    image_mime_type: v.optional(v.picklist(["image/png", "image/jpeg", "image/gif", "image/webp"])),
    body_text_part: v.optional(v.literal(true)),
    charset: v.optional(v.nullable(v.string())),
    size: v.number(),
    sha256: v.string(),
    file_uri: v.string(),
    content_truncated: v.literal(false),
  }),
  create_attachment_download: v.looseObject({
    message_id: identifier,
    attachment_id: identifier,
    filename: v.nullable(v.string()),
    mime_type: v.string(),
    size: v.number(),
    sha256: v.string(),
    download: v.looseObject({
      url: v.string(),
      method: v.literal("GET"),
      headers: v.record(v.string(), v.string()),
      expires_at: v.string(),
    }),
  }),
  preview_email: v.looseObject({
    input: inputOutput,
    policy: v.looseObject({ allowed: v.literal(true) }),
    submitted: v.literal(false),
  }),
  create_draft: draftOutput,
  get_draft: draftOutput,
  update_draft: draftOutput,
  list_drafts: v.looseObject({
    drafts: v.array(
      v.looseObject({
        draft_id: identifier,
        revision: v.number(),
        created_at: v.number(),
        updated_at: v.number(),
        created_by: v.string(),
        updated_by: v.string(),
      }),
    ),
    next_page_token: v.nullable(v.string()),
  }),
  send_email: sentOutput,
  send_draft: sentOutput,
  list_scheduled_sends: v.strictObject({
    scheduled_sends: v.array(
      v.strictObject({
        ...scheduleFields,
        operation_id: identifier,
        state: v.picklist(["scheduled", "needs_review"]),
        failure_code: v.nullable(v.string()),
        created_at: v.number(),
        updated_at: v.number(),
      }),
    ),
    next_page_token: v.nullable(v.string()),
  }),
  cancel_scheduled_send: sendOutput,
  get_send_status: sendOutput,
  upload_attachment: attachmentOutput,
  copy_attachment: attachmentOutput,
  create_attachment_upload: v.looseObject({
    attachment_id: identifier,
    sha256: v.string(),
    size: v.number(),
    filename: v.string(),
    content_type: v.string(),
    status: v.literal("pending_upload"),
    upload: v.looseObject({
      url: v.string(),
      method: v.literal("PUT"),
      headers: v.record(v.string(), v.string()),
      expires_at: v.string(),
    }),
  }),
  set_mail_state: v.strictObject({
    results: v.array(
      v.strictObject({
        id: v.string(),
        state: v.nullable(stateValue),
        changed: v.boolean(),
        error: v.optional(v.string()),
      }),
    ),
  }),
};

/** Standard Schema validation and Standard JSON Schema share the same Valibot source.
 * With `inHandler`, the tool handler validates the same schema itself so that its
 * error can carry a structured input path; the advertised JSON Schema is unchanged. */
export function bridge<T extends v.GenericSchema>(schema: T, inHandler = false) {
  const json = toStandardJsonSchema(schema);
  return {
    ...json,
    "~standard": {
      ...json["~standard"],
      validate: (input: unknown) => {
        if (inHandler) return { value: input as v.InferOutput<T> };
        const result = v.safeParse(schema, input);
        return result.success
          ? { value: result.output }
          : { issues: [{ message: "invalid_arguments" }] };
      },
    },
  };
}
