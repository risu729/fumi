-- Backfill/cleanup for #811 after R1 deployment:
-- 1. Invalidate lexical search documents (queuing mail_search_pending via trigger) and
--    their chunks for mail whose blocked conversion rows are removed or that carry
--    Markdown / generic-MIME plain-text attachments or fetched downloads newly indexed natively.
-- 2. Remove wasted blocked attachment_conversions rows for non-document transport parts
--    (S/MIME signatures, TLS-RPT reports), natively indexed plain-text/Markdown parts,
--    and unsupported_format rows that now resolve to a convertible format via MIME alias,
--    legacy Office extension repair, or generic MIME extension fallback.

WITH
  candidate_conversions AS (
    SELECT
      a.raw_key,
      a.part_index,
      a.failure_code,
      TRIM(
        LOWER(
          CASE
            WHEN instr(COALESCE(a.source_mime, ''), ';') > 0
              THEN substr(COALESCE(a.source_mime, ''), 1, instr(COALESCE(a.source_mime, ''), ';') - 1)
            ELSE COALESCE(a.source_mime, '')
          END
        ),
        ' ' || char(9) || char(10) || char(11) || char(12) || char(13)
      ) AS base_mime,
      TRIM(
        LOWER(
          COALESCE(
            CASE
              WHEN a.part_index < 1000 THEN (
                SELECT json_extract(p.value, '$.filename')
                FROM mail_extractions e, json_each(e.attachments_json) p
                WHERE e.raw_key = a.raw_key
                  AND e.extractor_version = 'mime-v1'
                  AND e.manifest_key = a.manifest_key
                  AND json_extract(p.value, '$.index') = a.part_index
                LIMIT 1
              )
              ELSE (
                SELECT d.filename
                FROM mail_link_downloads d
                WHERE d.raw_key = a.raw_key
                  AND d.link_index = a.part_index - 1000
                LIMIT 1
              )
            END,
            ''
          )
        ),
        ' ' || char(9) || char(10) || char(11) || char(12) || char(13)
      ) AS norm_name
    FROM attachment_conversions a
    WHERE a.state = 'blocked'
      AND a.failure_code IN ('unsupported_format', 'native_text_indexed')
  ),
  stale_conversions AS (
    SELECT raw_key, part_index
    FROM candidate_conversions
    WHERE failure_code = 'native_text_indexed'
      -- Excluded non-document transport parts, native-text parts, and convertible aliases.
      OR base_mime IN (
        'application/pkcs7-signature',
        'application/x-pkcs7-signature',
        'application/tlsrpt+gzip',
        'text/plain',
        'text/markdown',
        'text/x-markdown',
        'text/md',
        'image/jpg',
        'image/pjpeg',
        'application/x-pdf',
        'application/x-zip-compressed',
        'application/x-zip'
      )
      -- Legacy Office MIME mismatches paired with convertible OOXML extensions.
      OR (base_mime = 'application/msword' AND norm_name LIKE '%.docx' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
      OR (
        base_mime = 'application/vnd.ms-excel'
        AND (
          (norm_name LIKE '%.xlsx' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.xlsm' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.xlsb' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
        )
      )
      -- Generic declared MIME types whose filename resolves to a supported or native-text extension.
      OR (
        base_mime IN (
          '',
          'application/octet-stream',
          'binary/octet-stream',
          'application/binary',
          'application/download',
          'application/force-download',
          'application/x-download',
          'application/unknown'
        )
        AND (
          (norm_name LIKE '%.pdf' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.zip' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.png' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.jpg' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.jpeg' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.webp' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.docx' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.xlsx' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.odt' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.ods' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.xls' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.xlsm' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.xlsb' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.csv' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.htm' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.html' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.txt' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.md' AND length(norm_name) > 3 AND substr(norm_name, length(norm_name) - 3, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.markdown' AND length(norm_name) > 9 AND substr(norm_name, length(norm_name) - 9, 1) NOT IN ('/', '\'))
        )
      )
  ),
  native_text_candidates AS (
    SELECT
      e.raw_key,
      TRIM(
        LOWER(
          CASE
            WHEN instr(COALESCE(json_extract(p.value, '$.mimeType'), ''), ';') > 0
              THEN substr(
                COALESCE(json_extract(p.value, '$.mimeType'), ''),
                1,
                instr(COALESCE(json_extract(p.value, '$.mimeType'), ''), ';') - 1
              )
            ELSE COALESCE(json_extract(p.value, '$.mimeType'), '')
          END
        ),
        ' ' || char(9) || char(10) || char(11) || char(12) || char(13)
      ) AS base_mime,
      TRIM(
        LOWER(COALESCE(json_extract(p.value, '$.filename'), '')),
        ' ' || char(9) || char(10) || char(11) || char(12) || char(13)
      ) AS norm_name
    FROM mail_extractions e, json_each(e.attachments_json) p
    WHERE e.extractor_version = 'mime-v1'
      AND e.status = 'complete'
      AND e.attachment_count > 0
      -- Cheap case-insensitive pre-filter so SQLite skips json_each() on non-matching rows.
      AND (
        e.attachments_json LIKE '%markdown%'
        OR e.attachments_json LIKE '%text/md%'
        OR e.attachments_json LIKE '%.txt%'
        OR e.attachments_json LIKE '%.md%'
      )
    UNION ALL
    SELECT
      d.raw_key,
      TRIM(
        LOWER(
          CASE
            WHEN instr(COALESCE(d.mime_type, ''), ';') > 0
              THEN substr(COALESCE(d.mime_type, ''), 1, instr(COALESCE(d.mime_type, ''), ';') - 1)
            ELSE COALESCE(d.mime_type, '')
          END
        ),
        ' ' || char(9) || char(10) || char(11) || char(12) || char(13)
      ) AS base_mime,
      TRIM(
        LOWER(COALESCE(d.filename, '')),
        ' ' || char(9) || char(10) || char(11) || char(12) || char(13)
      ) AS norm_name
    FROM mail_link_downloads d
    WHERE d.state = 'fetched'
  ),
  newly_native_text_mail AS (
    SELECT DISTINCT raw_key
    FROM native_text_candidates
    WHERE base_mime IN ('text/markdown', 'text/x-markdown', 'text/md')
      OR (
        base_mime IN (
          '',
          'application/octet-stream',
          'binary/octet-stream',
          'application/binary',
          'application/download',
          'application/force-download',
          'application/x-download',
          'application/unknown'
        )
        AND (
          (norm_name LIKE '%.txt' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.md' AND length(norm_name) > 3 AND substr(norm_name, length(norm_name) - 3, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.markdown' AND length(norm_name) > 9 AND substr(norm_name, length(norm_name) - 9, 1) NOT IN ('/', '\'))
        )
      )
  ),
  affected_mail AS (
    SELECT DISTINCT raw_key FROM stale_conversions
    UNION
    SELECT raw_key FROM newly_native_text_mail
  )
DELETE FROM mail_search_documents
WHERE raw_key IN (SELECT raw_key FROM affected_mail);

-- Deleting mail_search_documents above queued each affected raw_key into mail_search_pending
-- via mail_search_document_removed; remove orphaned chunks without rescanning mail_extractions.
DELETE FROM mail_search_chunks
WHERE raw_key IN (SELECT raw_key FROM mail_search_pending)
  AND NOT EXISTS (
    SELECT 1 FROM mail_search_documents d
    WHERE d.raw_key = mail_search_chunks.raw_key
  );

WITH
  candidate_conversions AS (
    SELECT
      a.raw_key,
      a.part_index,
      a.failure_code,
      TRIM(
        LOWER(
          CASE
            WHEN instr(COALESCE(a.source_mime, ''), ';') > 0
              THEN substr(COALESCE(a.source_mime, ''), 1, instr(COALESCE(a.source_mime, ''), ';') - 1)
            ELSE COALESCE(a.source_mime, '')
          END
        ),
        ' ' || char(9) || char(10) || char(11) || char(12) || char(13)
      ) AS base_mime,
      TRIM(
        LOWER(
          COALESCE(
            CASE
              WHEN a.part_index < 1000 THEN (
                SELECT json_extract(p.value, '$.filename')
                FROM mail_extractions e, json_each(e.attachments_json) p
                WHERE e.raw_key = a.raw_key
                  AND e.extractor_version = 'mime-v1'
                  AND e.manifest_key = a.manifest_key
                  AND json_extract(p.value, '$.index') = a.part_index
                LIMIT 1
              )
              ELSE (
                SELECT d.filename
                FROM mail_link_downloads d
                WHERE d.raw_key = a.raw_key
                  AND d.link_index = a.part_index - 1000
                LIMIT 1
              )
            END,
            ''
          )
        ),
        ' ' || char(9) || char(10) || char(11) || char(12) || char(13)
      ) AS norm_name
    FROM attachment_conversions a
    WHERE a.state = 'blocked'
      AND a.failure_code IN ('unsupported_format', 'native_text_indexed')
  ),
  stale_conversions AS (
    SELECT raw_key, part_index
    FROM candidate_conversions
    WHERE failure_code = 'native_text_indexed'
      OR base_mime IN (
        'application/pkcs7-signature',
        'application/x-pkcs7-signature',
        'application/tlsrpt+gzip',
        'text/plain',
        'text/markdown',
        'text/x-markdown',
        'text/md',
        'image/jpg',
        'image/pjpeg',
        'application/x-pdf',
        'application/x-zip-compressed',
        'application/x-zip'
      )
      OR (base_mime = 'application/msword' AND norm_name LIKE '%.docx' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
      OR (
        base_mime = 'application/vnd.ms-excel'
        AND (
          (norm_name LIKE '%.xlsx' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.xlsm' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.xlsb' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
        )
      )
      OR (
        base_mime IN (
          '',
          'application/octet-stream',
          'binary/octet-stream',
          'application/binary',
          'application/download',
          'application/force-download',
          'application/x-download',
          'application/unknown'
        )
        AND (
          (norm_name LIKE '%.pdf' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.zip' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.png' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.jpg' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.jpeg' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.webp' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.docx' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.xlsx' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.odt' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.ods' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.xls' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.xlsm' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.xlsb' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.csv' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.htm' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.html' AND length(norm_name) > 5 AND substr(norm_name, length(norm_name) - 5, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.txt' AND length(norm_name) > 4 AND substr(norm_name, length(norm_name) - 4, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.md' AND length(norm_name) > 3 AND substr(norm_name, length(norm_name) - 3, 1) NOT IN ('/', '\'))
          OR (norm_name LIKE '%.markdown' AND length(norm_name) > 9 AND substr(norm_name, length(norm_name) - 9, 1) NOT IN ('/', '\'))
        )
      )
  )
DELETE FROM attachment_conversions
WHERE EXISTS (
  SELECT 1
  FROM stale_conversions sc
  WHERE sc.raw_key = attachment_conversions.raw_key
    AND sc.part_index = attachment_conversions.part_index
);
