// The list preview and verification code of an SMS, stored in `mail_previews` beside those of
// mail (#788, docs/verification-codes.md). Its text is in `sms_messages`, so the row is
// written with the SMS itself, and the scheduled fill (src/processing/mail-preview.ts) only
// adds a missing one and renews one of older patterns.
import { codeExpiresAt } from "../extraction/code-expiry.ts";
import { DEFAULT_LIFETIME_MINUTES } from "../extraction/expiry.ts";
import { readSignIn } from "../extraction/sign-in-reading.ts";
import { VERIFICATION_CODE_VERSION } from "../extraction/verification-code.ts";
import { SMS_MANIFEST } from "../shared/mail-record.ts";
import { previewText } from "../shared/preview-text.ts";

/** Characters of an SMS's text a row shows; it holds two lines. */
const SMS_PREVIEW_CHARACTERS = 300;

export interface PreviewedSms {
  raw_key: string;
  body: string;
  received_at: string;
}

/**
 * Writes the preview of one SMS, when its `sms_messages` row exists: a duplicate delivery has
 * none, in the same batch too. A row of current patterns is left as it is.
 */
export function smsPreviewStatement(
  db: Pick<D1DatabaseSession, "prepare">,
  sms: PreviewedSms,
  now: number,
) {
  const { code } = readSignIn({
    channel: "sms",
    subject: "",
    text: sms.body,
    html: null,
    complete: true,
  });
  const received = Date.parse(sms.received_at);
  const receivedAt = Number.isFinite(received) ? received : now;
  const stated = code && codeExpiresAt("", sms.body, receivedAt);
  return db
    .prepare(`INSERT INTO mail_previews
      (raw_key,manifest_key,extractor_version,preview,code_value,code_display,code_expires_at,
        code_lifetime_stated,updated_at)
      SELECT raw_key,?,?,?,?,?,?,?,? FROM sms_messages WHERE raw_key=?
      ON CONFLICT(raw_key) DO UPDATE SET extractor_version=excluded.extractor_version,
        preview=excluded.preview,code_value=excluded.code_value,
        code_display=excluded.code_display,code_expires_at=excluded.code_expires_at,
        code_lifetime_stated=excluded.code_lifetime_stated,updated_at=excluded.updated_at
      WHERE mail_previews.extractor_version<excluded.extractor_version`)
    .bind(
      SMS_MANIFEST,
      VERIFICATION_CODE_VERSION,
      previewText(sms.body, SMS_PREVIEW_CHARACTERS).toWellFormed(),
      code?.value ?? null,
      code?.display ?? null,
      code && (stated ?? receivedAt + DEFAULT_LIFETIME_MINUTES * 60_000),
      code && (stated === null ? 0 : 1),
      now,
      sms.raw_key,
    );
}
