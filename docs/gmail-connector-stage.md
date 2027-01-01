# Native staging for connected Gmail originals (retired)

Status: retired on 2026-12-31 in
[#792](https://github.com/risu729/fumi/issues/792).

`POST /api/admin/gmail-import/stage` (`src/gmail-connector-stage.ts`) was
removed along with the connector Gmail import transport after Google Takeout
superseded it
([ADR 0004](adr/0004-gmail-takeout-import-and-copy-grouping.md)).

For ongoing historical Gmail imports, see
[historical Gmail import](gmail-import.md#google-takeout-transport).
