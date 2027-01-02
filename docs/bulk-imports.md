# Bulk imports

How fumi imports a whole mailbox export: the code that the Google Takeout and
Outlook PST imports share, how an operator runs either one, and what a new
importer has to follow
([#793](https://github.com/risu729/fumi/issues/793)). What is particular to one
format is in its own page: [Google Takeout](gmail-import.md) and
[Outlook PST](outlook-pst-import.md).

## How a run works

All of it is in [`src/importers/`](../src/importers/), which only `src/index.ts`
loads ([`test/module-layout.test.ts`](../test/module-layout.test.ts)):

- [`import-run.ts`](../src/importers/import-run.ts): the configuration in a
  Worker secret, the run's row, the ten-minute lease that keeps one runner at a
  time, and the checkpoint. The checkpoint moves only in the D1 batch that
  records the item's outcome: `imported`, `verified` (already stored, the same),
  `conflict` (already stored, different; the stored original is kept) or
  `skipped`. That batch also queues the `mime-v1` job of an imported item,
  which [indexes the mail](processing-workflows.md#imported-mail) and runs none
  of the live mail's stages.
- [`import-workflow.ts`](../src/importers/import-workflow.ts): the Workflow
  steps, each one chunk of the run with five retries, and the start of an
  instance.
- [`archive-original.ts`](../src/importers/archive-original.ts): the raw object
  and its receipt with conditional writes, so nothing stored is replaced, then
  the catalog row in one fenced commit.
- [`imports.ts`](../src/importers/imports.ts): the two Workflow classes, which
  load their importer when an instance runs.
- [`resume-imports.ts`](../src/importers/resume-imports.ts): the hourly
  check.

| | Google Takeout | Outlook PST |
| --- | --- | --- |
| Code | `gmail-takeout-import.ts`, `gmail-takeout-mbox.ts`, `gmail-archive-store.ts` | `pst-import.ts`, `pst-manifest.ts`, `pst-archive-store.ts` |
| Secret | `GMAIL_TAKEOUT_CONFIG` | `PST_IMPORT_CONFIG` |
| Workflow | `fumi-gmail-takeout` | `fumi-pst-import` |
| Tables | `gmail_takeout_runs`, `gmail_takeout_items` | `pst_import_runs`, `pst_import_items` |
| An item's position | stream offset | manifest line |

The [hourly sweep](mail-tasks.md#the-hourly-sweep) looks at an import only while
its secret is set. Without the secret it reads and logs nothing. With it, a run
that is `complete` or `stopped` costs one D1 read each time, and a `running` one
gets a new Workflow instance when its last one ended. There is no route that
starts a run: the secret is the only way to choose an export, and an HTTP
request could only start what the sweep starts within an hour.

A run waits for a sweep only to be started, and after an instance that died or
did its 2,000 steps. The run starts the processing of the mail it stored itself,
25 at a time, which indexes each one
([imported mail](processing-workflows.md#imported-mail)).

## Running an import

Import one mailbox at a time, after the owner's go for that mailbox.

1. **Prepare the export.** Takeout: extract the account's `.mbox` files. PST:
   run the [converter](outlook-pst-import.md#steps). Count the messages, to
   compare at the end.

2. **Upload it** to the private bucket `fumi-takeout`, under
   `<namespace>/<export date>/`. For a PST, upload the manifest last. Read each
   object back and compare its size and SHA-256. The namespace is `gmail-` or
   `outlook-` and the first 24 hex digits of the SHA-256 of the address in lower
   case.

3. **Check that no run is going on**: the previous run of the same kind is
   `complete` in the run table. One secret holds one run.

4. **Set the secret** as in
   [Worker secrets](repository-conventions.md#worker-secrets), with a new
   `runId`. The fields are in
   [Google Takeout](gmail-import.md#google-takeout-transport) and
   [Outlook PST](outlook-pst-import.md#configuration). The next hourly
   sweep, at minute 41, starts the Workflow.

5. **Follow it** in D1, here for Takeout:

   ```sql
   SELECT status,stop_code,stop_offset,next_offset,total_bytes
   FROM gmail_takeout_runs WHERE run_id=?;
   SELECT outcome,COUNT(*) FROM gmail_takeout_items WHERE run_id=? GROUP BY outcome;
   ```

   A `stopped` run names a fixed code and the item's position. Correct the
   cause, then raise `attempt`; or add a reviewed item's position to `skip`; or
   set `onConflict` to `record`. The run goes on from its checkpoint. It refuses
   any other account or export (`takeout_config_conflict`,
   `pst_config_conflict`): that is a new `runId`.

## Verifying and cleaning up

When the run is `complete`:

1. Compare the outcomes' total with the count from step 1.
2. Every `imported` item has a `mime-v1` extraction and a processing job that
   are complete, or a reason such as `input_too_large`: join the items'
   `raw_key` to `mail_extractions` and `processing_jobs`.
3. None has a row in `routing_dispatch_jobs`: imported mail is never notified.
4. Record the run in the format's page, without addresses.
5. Remove the secret, in GitHub and then on the Worker
   ([Worker secrets](repository-conventions.md#worker-secrets)). The run's row
   keeps its configuration (`config_json`).
6. Delete the export's objects from `fumi-takeout` once the owner approves it.
   The originals are in `fumi-mail`. A deleted export cannot be imported or
   compared again from R2, so check first that the owner still has it elsewhere.

## Adding an importer

- Describe the format as an `Importer` (see `TAKEOUT` and `PST`) and write only
  how its export is read. Take the configuration, lease, checkpoint, storage and
  Workflow from the shared files.
- Add it to `resumeImports`. Do not add a stage to a cron: the processing of an
  imported mail is started by the import.
- Keep original bytes and provenance as in
  [ADR 0004](adr/0004-gmail-takeout-import-and-copy-grouping.md) and
  [ADR 0006](adr/0006-outlook-pst-import.md): a receipt schema that the
  reconciler can restore the rows from, and `notify_events=0`.
- Test it with a synthetic export from upload to `complete`, as
  [`test/gmail-takeout-import.test.ts`](../test/gmail-takeout-import.test.ts)
  and [`test/pst-import.test.ts`](../test/pst-import.test.ts) do.
