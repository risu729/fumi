import { env } from "cloudflare:workers";
import { afterAll, vi } from "vitest";

// The local Queue hands a task to the Worker a moment later, so a task that one test queued
// would run in the middle of the next. Tests call the consumer themselves, and
// test/artifact.mjs has the real Queue.
env.MAIL_TASKS.send = async () => ({}) as never;

// A Workflow or a Durable Object that a test started may still be loading a module with
// `import()` when the file ends. The runner then closes the file's socket, and a late
// request for a module can stop the whole run with "Message received from Worker before
// initialisation". This waits for the imports that have started, not for later ones: a
// test should wait for the work that it starts.
afterAll(() => vi.dynamicImportSettled());
