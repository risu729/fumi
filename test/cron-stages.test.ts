import { expect, it } from "vitest";
import entry from "../src/index.ts?raw";

/**
 * What each cron may do. Work that an event starts, its retries included, is not added here:
 * it is a task of the Queue or a Workflow step (docs/mail-tasks.md#adding-a-task). A stage
 * leaves REPAIR_CRON, the five-minute one, when its retries have such a task (#775, #776).
 */
const ALLOWED = {
  DAILY_CRON: ["attachment_upload_cleanup"],
  HOURLY_CRON: ["outbound_reconcile", "send_failure_push", "sent_body_search", "resumeBulkImports"],
  REPAIR_CRON: [
    "scheduled_sends",
    "archive_reconcile",
    "processing_repair",
    "mail_identity",
    "attachment_conversion_repair",
    "mail_preview_repair",
    "mail_sign_in_links",
    "mail_reply_links",
    "mail_correspondents",
    "content_search_repair",
    "repinOwners",
    "routing_dispatch",
    "mail_list_items",
    "sms_reconcile",
    "plugin_deliveries",
    "mail_bimi",
    "mail_smime",
  ],
};

it("runs only the allowed stages in the crons (#776)", () => {
  const list = entry.slice(entry.indexOf("const CRON_STAGES"), entry.indexOf("\n};\n"));
  // Nothing but the three lists, which would show below.
  const outer = list.split("\n").filter((line) => /^ {2}\S/.test(line) && !/^ {2}\/\//.test(line));
  expect(outer.filter((line) => line !== "  ],")).toEqual(
    Object.keys(ALLOWED).map((cron) => `  [${cron}]: [`),
  );
  const crons = list.split(/^ {2}\[(\w+)\]: \[$/m).slice(1);
  const stages: Record<string, string[]> = {};
  for (let index = 0; index < crons.length; index += 2)
    stages[crons[index]!] = [
      // A stage by its event or its function; anything else at this depth by its text.
      ...crons[index + 1]!.matchAll(/^ {4}(?! |\/\/|[)}\]])(?:stage\(\s*"(\w+)"|(\w+),$|(.+))/gm),
    ].map(([, event, name, other]) => (event ?? name ?? other)!);
  expect(stages).toEqual(ALLOWED);
  // The handler itself only runs that list.
  expect(entry).not.toContain("waitUntil");
  const handler = entry.slice(entry.indexOf("async scheduled("), entry.indexOf("  email:"));
  expect(handler.match(/\bawait [^;{]+/g)).toEqual(["await run(env))) complete = false"]);
});
