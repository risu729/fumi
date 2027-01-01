import { describe, expect, it } from "vitest";
import {
  formatSafeError,
  safeErrorSummary,
  safeRawKeyContext,
} from "../src/shared/error-summary.ts";
import { HttpError } from "../src/shared/auth.ts";

describe("safeErrorSummary", () => {
  it("strips sensitive message text while keeping errorName, code, httpStatus, and sanitized frames", () => {
    const error = Object.assign(
      new TypeError(
        "Failed for recipient@example.invalid with token=super-secret-value and password=hunter2",
      ),
      { code: "ECONNRESET", status: 503 },
    );
    error.stack = [
      "TypeError: Failed for recipient@example.invalid with token=super-secret-value and password=hunter2",
      "    at fetchProvider (file:///C:/Users/owner/secret-dir/fumi/src/provider.ts:42:13)",
      "    at async MailProcessing.run (https://user:pass@example.invalid/bundle/src/mail-processing.ts?secret=1#frag:108:7)",
      "    at src/index.ts:273:9",
    ].join("\n");

    const summary = safeErrorSummary(error);
    expect(summary).toEqual({
      errorName: "TypeError",
      errorCode: "ECONNRESET",
      httpStatus: 503,
      stack: [
        "at fetchProvider (fumi/src/provider.ts:42:13)",
        "at async MailProcessing.run (bundle/src/mail-processing.ts:108:7)",
        "at src/index.ts:273:9",
      ],
    });
    const serialized = JSON.stringify(summary);
    for (const secret of [
      "recipient@example.invalid",
      "super-secret-value",
      "hunter2",
      "user:pass",
      "secret=1",
      "secret-dir",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("extracts allowlisted D1 and SQLite error codes from messages without leaking untrusted tokens", () => {
    const error = new Error(
      "D1_ERROR: SQLITE_BUSY: database is locked while binding ('alice@example.invalid', 'OTP 123456')",
    );
    const summary = safeErrorSummary(error);
    expect(summary.errorName).toBe("Error");
    expect(summary.errorCode).toBe("SQLITE_BUSY");
    expect(JSON.stringify(summary)).not.toContain("alice@example.invalid");
    expect(JSON.stringify(summary)).not.toContain("123456");

    const d1Only = new Error("D1_ERROR: internal error while binding 'secret'");
    expect(safeErrorSummary(d1Only).errorCode).toBe("D1_ERROR");

    const sqliteOnly = new Error("SQLITE_CONSTRAINT_UNIQUE: mail_extractions.raw_key 'secret'");
    expect(safeErrorSummary(sqliteOnly).errorCode).toBe("SQLITE_CONSTRAINT_UNIQUE");

    // Untrusted uppercase text in mail/error messages must never be scraped as an errorCode.
    const untrusted = new Error(
      "Body echoed DO_NOT_SHARE_123456, KV_SECRET_999, R2_TOKEN, and : SQLITE_FAKE_CODE:",
    );
    expect(safeErrorSummary(untrusted).errorCode).toBeUndefined();
  });

  it("reads code and httpStatus from HttpError and nested cause chains without infinite loops", () => {
    const http = new HttpError(429, "rate_limited");
    expect(safeErrorSummary(http)).toMatchObject({
      errorName: "HttpError",
      errorCode: "rate_limited",
      httpStatus: 429,
    });

    const root = Object.assign(new Error("upstream body secret"), {
      code: "SQLITE_BUSY",
      statusCode: 502,
    });
    const outer = new Error("wrapper secret", { cause: root });
    expect(safeErrorSummary(outer)).toMatchObject({
      errorName: "Error",
      errorCode: "SQLITE_BUSY",
      httpStatus: 502,
    });

    const cyclic: Record<string, unknown> = { name: "CyclicError" };
    cyclic["cause"] = cyclic;
    expect(safeErrorSummary(cyclic)).toEqual({ errorName: "CyclicError" });
  });

  it("rejects untrusted or free-form error.name and error.code values", () => {
    const forged = Object.assign(new Error("sensitive body"), {
      name: "Error for secret@example.invalid",
      code: "SELECT * FROM mail WHERE body='secret'",
    });
    const summary = safeErrorSummary(forged);
    expect(summary.errorName).toBe("Error");
    expect(summary.errorCode).toBeUndefined();
    expect(JSON.stringify(summary)).not.toContain("secret");
  });

  it("never leaks multi-line error.message lines starting with 'at' into stack frames", () => {
    const cases = [
      "line1\nat hunter2",
      "line1\nat token:sk-secret123",
      "line1\nat https://example.invalid/reset-password/secret-token-12345",
      "line1\n    at secretToken (a/b/c:1:1)",
    ];
    for (const message of cases) {
      const error = new Error(message);
      error.stack = [
        `Error: ${message}`,
        "    at realTop (src/a.ts:10:5)",
        "    at realCaller (src/b.ts:20:3)",
      ].join("\n");
      const summary = safeErrorSummary(error);
      expect(summary.stack).toEqual([
        "at realTop (src/a.ts:10:5)",
        "at realCaller (src/b.ts:20:3)",
      ]);
      const serialized = JSON.stringify(summary);
      for (const secret of ["hunter2", "sk-secret123", "secret-token-12345", "secretToken"]) {
        expect(serialized).not.toContain(secret);
      }
    }
  });

  it("parses V8 [as alias], private #method, constructor, and <anonymous> frames and caps length", () => {
    const error = new Error("sensitive");
    error.stack = [
      "Error: sensitive",
      "    at Object.scheduled [as scheduled] (src/index.ts:289:11)",
      "    at async MailProcessing.#runStep (src/processing/mail-processing.ts:120:7)",
      "    at new HelperClass (src/helper.ts:14:3)",
      "    at Object.<anonymous> (<anonymous>)",
      "    at frame5 (src/e.ts:5:5)",
      "    at frame6 (src/f.ts:6:6)",
      "    at frame7 (src/g.ts:7:7)",
    ].join("\n");

    const summary = safeErrorSummary(error);
    expect(summary.stack).toEqual([
      "at Object.scheduled [as scheduled] (src/index.ts:289:11)",
      "at async MailProcessing.#runStep (src/processing/mail-processing.ts:120:7)",
      "at new HelperClass (src/helper.ts:14:3)",
      "at Object.<anonymous> (<anonymous>)",
      "at frame5 (src/e.ts:5:5)",
      "at frame6 (src/f.ts:6:6)",
    ]);
  });

  it("handles pathological whitespace stack lines in linear time without ReDoS", () => {
    const pathological = `    at ${" ".repeat(2000)}(`;
    const error = new Error("boom");
    error.stack = ["Error: boom", pathological, "    at ok (src/a.ts:1:1)"].join("\n");
    const started = performance.now();
    const summary = safeErrorSummary(error);
    const elapsed = performance.now() - started;
    expect(summary.stack).toEqual(["at ok (src/a.ts:1:1)"]);
    expect(elapsed).toBeLessThan(100);
  });

  it("handles non-Error thrown values and formats safe error messages", () => {
    expect(safeErrorSummary("secret string thrown")).toEqual({ errorName: "string" });
    expect(safeErrorSummary(null)).toEqual({ errorName: "null" });
    expect(safeErrorSummary(undefined)).toEqual({ errorName: "undefined" });
    expect(
      formatSafeError("Mail processing step failed", {
        errorName: "Error",
        errorCode: "SQLITE_BUSY",
        httpStatus: 503,
      }),
    ).toBe("Mail processing step failed (Error: SQLITE_BUSY, HTTP 503)");
    expect(formatSafeError("Mail processing step failed", { errorName: "TypeError" })).toBe(
      "Mail processing step failed (TypeError)",
    );
  });

  it("extracts safe rawKey context without leaking arbitrary filenames", () => {
    expect(safeRawKeyContext("ingest/2026-11-12/synthetic-0001/raw.eml")).toEqual({
      rawKeyPrefix: "ingest",
      ingestId: "synthetic-0001",
    });
    expect(safeRawKeyContext("import/takeout/secret-filename@example.invalid.mbox")).toEqual({
      rawKeyPrefix: "import",
    });
    expect(safeRawKeyContext("sms/2026-11-12/abc/raw.json")).toEqual({
      rawKeyPrefix: "sms",
    });
  });
});
