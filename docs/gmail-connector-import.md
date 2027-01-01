# Import from an already connected Gmail account (retired)

Status: retired on 2026-12-31 in
[#792](https://github.com/risu729/fumi/issues/792).

The connector Gmail import transport (`src/gmail-connector-transport.ts`), the
direct OAuth Gmail API transport (`src/gmail-transport.ts`), the
`/api/admin/gmail-import/*` HTTP routes (`src/gmail-import-http.ts`), and
`GMAIL_IMPORT_CONFIG` / `GMAIL_IMPORT_ACCESS_TOKEN` were removed after Google
Takeout superseded them
([ADR 0004](adr/0004-gmail-takeout-import-and-copy-grouping.md)).

Historical Gmail originals imported before retirement remain in `MAIL_ARCHIVE`
and `gmail_messages` (parsed by `src/catalog/gmail-provenance.ts`). For ongoing
historical Gmail imports, see
[historical Gmail import](gmail-import.md#google-takeout-transport).
