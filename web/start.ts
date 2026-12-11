import { createCsrfMiddleware, createMiddleware, createStart } from "@tanstack/react-start";
import { scriptCallRefusal } from "./script-call.ts";

// A file named start.ts replaces Start's defaults, so its check that a server function
// call comes from this origin is listed here. src/web-app.ts checks the same requests
// before Start sees them.
const sameOriginCalls = createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" });

// The header check for everything Start runs as a server function, whatever spelling of
// the path reached it (web/script-call.ts).
const scriptCalls = createMiddleware().server(({ request, handlerType, next }) => {
  const refusal = handlerType === "serverFn" ? scriptCallRefusal(request) : undefined;
  if (refusal) throw Response.json({ error: { code: refusal.code } }, { status: refusal.status });
  return next();
});

export const startInstance = createStart(() => ({
  requestMiddleware: [sameOriginCalls, scriptCalls],
  serverFns: {
    // A page navigation cannot send this header, so a link (also one in a mail frame,
    // which has fumi's origin) cannot call a server function.
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("X-Requested-With", "XMLHttpRequest");
      return fetch(input, { ...init, headers });
    },
  },
}));
