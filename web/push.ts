import { createServerFn } from "@tanstack/react-start";
import type { PushSubscriptionInput } from "../src/web-context.ts";
import { requestContext } from "./request-context.ts";

/** Whether notifications can be used, and if so the key to subscribe with and the device count. */
export const getPushState = createServerFn({ method: "GET" }).handler(() =>
  requestContext().push.state(),
);

/** Stores this browser's subscription for the signed-in principal. */
export const savePushSubscription = createServerFn({ method: "POST" })
  // The Worker checks the value (src/web-push.ts); this only states its shape.
  .validator((subscription: PushSubscriptionInput) => subscription)
  .handler(({ data }) => requestContext().push.save(data));

/** Whether this browser's subscription is still stored for the principal. */
export const pushRegistered = createServerFn({ method: "POST" })
  // The Worker checks the value (src/web-push.ts); this only states its shape.
  .validator((endpoint: string) => endpoint)
  .handler(({ data }) => requestContext().push.registered(data));

/** Sends one test notification to each of the principal's devices. */
export const sendTestPush = createServerFn({ method: "POST" }).handler(() =>
  requestContext().push.sendTest(),
);
