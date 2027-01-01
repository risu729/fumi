import { createServerFn } from "@tanstack/react-start";
import type { MailListResult, MailListRow, MailStateAsk } from "../src/web/web-context.ts";
import { requestContext } from "./request-context.ts";

type Ready = Extract<MailListResult, { status: "ready" }>;
/** A page of the list; To do's newest page also has the mail that is kept. */
export type ListAnswer =
  | Exclude<MailListResult, Ready>
  | (Ready & { kept?: MailListRow[]; moreKept?: boolean });

/**
 * One page of live mail, newest first; `page` is the `older` value of the page below,
 * or with `newer` the `newer` value of the page above. `show` narrows it: `not-notified`
 * leaves out mail that was notified or taken by an owner plugin, `todo` keeps mail and
 * SMS still to do (docs/mail-state.md).
 */
export const getMailList = createServerFn({ method: "GET" })
  // The Worker checks the position (src/web/web-mail.ts); this only keeps the types honest.
  .validator(
    (input: {
      page: string | null;
      /** The list's operators (`is:todo`, `-outcome:notified`, …); empty for all of it. */
      query?: string;
      /** What a page opened before the list and the search became one screen sends. */
      show?: "not-notified" | "todo" | null;
      newer?: boolean;
      kind?: "mail" | "sms" | null;
    }) => ({
      page: typeof input?.page === "string" ? input.page : null,
      query:
        typeof input?.query === "string"
          ? input.query
          : input?.show === "not-notified"
            ? "-outcome:notified"
            : input?.show === "todo"
              ? "is:todo"
              : "",
      newer: input?.newer === true,
      kind: input?.kind === "mail" || input?.kind === "sms" ? input.kind : ("all" as const),
    }),
  )
  .handler(({ data }) =>
    requestContext().mail.list(data.page, data.query, data.newer ? "newer" : "older", data.kind),
  );

/**
 * What is still to do, for the home screen (docs/web-client.md, "To do"): the new mail and
 * SMS a page at a time, as the list reads `is:new`, and with its newest page the kept ones,
 * at most one page of them.
 */
export const getToDo = createServerFn({ method: "GET" })
  // The Worker checks the position (src/web/web-mail.ts); this only keeps the types honest.
  .validator((input: { page: string | null; newer?: boolean }) => ({
    page: typeof input?.page === "string" ? input.page : null,
    newer: input?.newer === true,
  }))
  .handler(async ({ data }): Promise<ListAnswer> => {
    const { mail } = requestContext();
    const [fresh, kept] = await Promise.all([
      mail.list(data.page, "is:new", data.newer ? "newer" : "older", "all"),
      data.page === null ? mail.list(null, "is:kept", "older", "all") : null,
    ]);
    if (fresh.status !== "ready" || kept === null) return fresh;
    if (kept.status !== "ready") return kept;
    return { ...fresh, kept: kept.rows, moreKept: kept.older !== null };
  });

/** One mail for its page; `id` is the `mail_<id>` of the page's address. */
export const getMail = createServerFn({ method: "GET" })
  // The Worker checks the ID (src/mail/mail-rows.ts); this only keeps its type honest.
  .validator((input: { id: string }) => ({ id: typeof input?.id === "string" ? input.id : "" }))
  .handler(({ data }) => requestContext().mail.read(data.id));

/** The files of one mail for the list's viewer, or null when they cannot be read. */
export const getMailFiles = createServerFn({ method: "GET" })
  // The Worker checks the ID (src/mail/mail-rows.ts); this only keeps its type honest.
  .validator((input: { id: string }) => ({ id: typeof input?.id === "string" ? input.id : "" }))
  // As the mail's page lists them, without the images its HTML shows.
  .handler(async ({ data }) => {
    const read = await requestContext().mail.read(data.id);
    return read.status === "ready" ? read.mail.attachments : null;
  });

/** One page of what `query` finds; `page` is the `older` value of the page before. */
export const searchMail = createServerFn({ method: "GET" })
  // The Worker checks both (src/web/web-mail.ts); this only keeps their types honest.
  .validator((input: { query: string; page: string | null }) => ({
    query: typeof input?.query === "string" ? input.query : "",
    page: typeof input?.page === "string" ? input.page : null,
  }))
  .handler(({ data }) => requestContext().mail.search(data.query, data.page));

/** The senders (`from`) or To addresses (`to`) the filters suggest, most mails first. */
export const getCorrespondents = createServerFn({ method: "GET" })
  // Only these two fields exist; anything else asks for senders.
  .validator((input: { field: "from" | "to" }) => ({
    field: input?.field === "to" ? ("to" as const) : ("from" as const),
  }))
  .handler(({ data }) => requestContext().mail.correspondents(data.field));

/** The sender and handling details of one mail or SMS, read when a tap opens them. */
export const getMailDetails = createServerFn({ method: "GET" })
  // The Worker checks the ID (src/web/web-mail.ts); this only keeps its type honest.
  .validator((input: { id: string }) => ({ id: typeof input?.id === "string" ? input.id : "" }))
  .handler(({ data }) => requestContext().mail.details(data.id));

/** One page of sent mail, newest first; `page` is the `older` value of the page before. */
export const getSentList = createServerFn({ method: "GET" })
  // The Worker checks the position (src/web/web-mail.ts); this only keeps its type honest.
  .validator((input: { page: string | null }) => ({
    page: typeof input?.page === "string" ? input.page : null,
  }))
  .handler(({ data }) => requestContext().mail.sent(data.page));

/** One mail sent through fumi; `id` is the `sent_<id>` of the page's address. */
export const getSentMail = createServerFn({ method: "GET" })
  // The Worker checks the ID (src/web/web-mail.ts); this only keeps its type honest.
  .validator((input: { id: string }) => ({ id: typeof input?.id === "string" ? input.id : "" }))
  .handler(({ data }) => requestContext().mail.readSent(data.id));

/** The conversation of a `mail_<id>` or a `sent_<id>`: what it answers and what answers it. */
export const getConversation = createServerFn({ method: "GET" })
  // The Worker checks the ID (src/web/web-mail.ts); this only keeps its type honest.
  .validator((input: { id: string }) => ({ id: typeof input?.id === "string" ? input.id : "" }))
  .handler(({ data }) => requestContext().mail.conversation(data.id));

/** One SMS; `id` is the `sms_<uuid>` of the page's address. Needs `sms:read`. */
export const getSms = createServerFn({ method: "GET" })
  // The Worker checks the ID (src/sms/sms-read.ts); this only keeps its type honest.
  .validator((input: { id: string }) => ({ id: typeof input?.id === "string" ? input.id : "" }))
  .handler(({ data }) => requestContext().mail.readSms(data.id));

// The Worker checks every value (src/mail/mail-state.ts); this only keeps the types honest.
const askOf = (input: MailStateAsk): MailStateAsk => ({
  id: typeof input?.id === "string" ? input.id : "",
  state: input?.state === "kept" || input?.state === "new" ? input.state : "done",
  expected: input?.expected === "kept" || input?.expected === "done" ? input.expected : "new",
  note: typeof input?.note === "string" ? input.note : null,
});

/**
 * Done, Keep or Back to To do on a mail or SMS page (docs/mail-state.md#the-web-client).
 * `expected` is the state the page showed; `note` is optional.
 */
export const setMailState = createServerFn({ method: "POST" })
  .validator(askOf)
  .handler(({ data }) =>
    requestContext().mail.setState(data.id, data.state, data.expected, data.note),
  );

/** The same for several rows of a list, at most 50; each has its answer, in their order. */
export const setMailStates = createServerFn({ method: "POST" })
  .validator((input: { asks: MailStateAsk[] }) => ({
    asks: Array.isArray(input?.asks) ? input.asks.map(askOf) : [],
  }))
  .handler(({ data }) => requestContext().mail.setStates(data.asks));
