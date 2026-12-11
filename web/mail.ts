import { createServerFn } from "@tanstack/react-start";
import { requestContext } from "./request-context.ts";

/**
 * One page of live mail, newest first; `page` is the `older` value of the page before,
 * and `notNotified` leaves out mail that was notified or taken by an owner plugin.
 */
export const getMailList = createServerFn({ method: "GET" })
  // The Worker checks the position (src/web-mail.ts); this only keeps the types honest.
  .validator((input: { page: string | null; notNotified?: boolean }) => ({
    page: typeof input?.page === "string" ? input.page : null,
    notNotified: input?.notNotified === true,
  }))
  .handler(({ data }) =>
    requestContext().mail.list(data.page, data.notNotified ? "not_notified" : "all"),
  );

/** One mail for its page; `id` is the `mail_<id>` of the page's address. */
export const getMail = createServerFn({ method: "GET" })
  // The Worker checks the ID (src/mail-read.ts); this only keeps its type honest.
  .validator((input: { id: string }) => ({ id: typeof input?.id === "string" ? input.id : "" }))
  .handler(({ data }) => requestContext().mail.read(data.id));
