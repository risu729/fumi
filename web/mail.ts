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
