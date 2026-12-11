import { createServerFn } from "@tanstack/react-start";
import { requestContext } from "./request-context.ts";

/** Who the Access JWT of this request names, and what fumi lets them do. */
export const getSession = createServerFn({ method: "GET" }).handler(() => {
  const { principal } = requestContext();
  return { id: principal.id, scopes: principal.scopes.toSorted() };
});
