import { createCsrfMiddleware, createStart } from "@tanstack/react-start";

// A file named start.ts replaces Start's defaults, so its check that a server function
// call comes from this origin is listed here. src/web-app.ts checks the same requests
// before Start sees them.
const sameOriginCalls = createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" });

export const startInstance = createStart(() => ({
  requestMiddleware: [sameOriginCalls],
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
