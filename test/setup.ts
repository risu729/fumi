import { afterAll, vi } from "vitest";

// A Workflow or a Durable Object that a test started may still be loading a module with
// `import()` when the file ends. The runner then closes the file's socket, and a late
// request for a module can stop the whole run with "Message received from Worker before
// initialisation". This waits for the imports that have started, not for later ones: a
// test should wait for the work that it starts.
afterAll(() => vi.dynamicImportSettled());
