import { createServerFn } from "@tanstack/react-start";
import { requestContext } from "./request-context.ts";

/** One page of live mail, newest first; `page` is the `older` value of the page before. */
export const getMailList = createServerFn({ method: "GET" })
  // The Worker checks the position (src/web-mail.ts); this only keeps its type honest.
  .validator((input: { page: string | null }) => ({
    page: typeof input?.page === "string" ? input.page : null,
  }))
  .handler(({ data }) => requestContext().mail.list(data.page));
