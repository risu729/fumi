import { createServerFn } from "@tanstack/react-start";
import type { PushSubscriptionInput } from "../src/push/push-types.ts";
import { requestContext } from "./request-context.ts";

// The Worker checks every value (src/push/web-push.ts); the validators here only state their shape.

/** Whether notifications can be used, and if so the key to subscribe with and the devices. */
export const getPushState = createServerFn({ method: "GET" }).handler(() =>
  requestContext().push.state(),
);

/** Stores this browser's subscription for the signed-in principal. */
export const savePushSubscription = createServerFn({ method: "POST" })
  .validator((input: { subscription: PushSubscriptionInput; name: string }) => input)
  .handler(({ data }) => requestContext().push.save(data.subscription, data.name));

/** Whether this browser's subscription is still stored for the principal. */
export const pushRegistered = createServerFn({ method: "POST" })
  // A POST, whose body no request log has: the endpoint is the device's push address.
  .validator((input: { endpoint: string }) => input)
  .handler(({ data }) => requestContext().push.registered(data.endpoint));

/** Removes one of the principal's devices. */
export const removePushDevice = createServerFn({ method: "POST" })
  .validator((input: { device: string }) => input)
  .handler(({ data }) => requestContext().push.remove(data.device));

/** Sends one test notification to one of the principal's devices. */
export const sendTestPush = createServerFn({ method: "POST" })
  .validator((input: { device: string }) => input)
  .handler(({ data }) => requestContext().push.sendTest(data.device));
