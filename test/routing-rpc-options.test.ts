import { describe, expect, it } from "vitest";
import { routingRpcOwners } from "../routing-rpc-options.ts";

describe("named routing RPC owners", () => {
  it("adds nothing when the variable is absent or empty", () => {
    expect(routingRpcOwners(undefined)).toEqual([]);
    expect(routingRpcOwners("")).toEqual([]);
    expect(routingRpcOwners("[]")).toEqual([]);
  });
  it("keeps the administrator's order, references, workers and entrypoints", () => {
    expect(
      routingRpcOwners(
        JSON.stringify([
          { ref: "synthetic-a", worker: "synthetic-owner-a", entrypoint: "SyntheticOffer" },
          { ref: "synthetic-b", worker: "synthetic-owner-b", entrypoint: "OtherOffer" },
        ]),
      ),
    ).toEqual([
      { ref: "synthetic-a", worker: "synthetic-owner-a", exportName: "SyntheticOffer" },
      { ref: "synthetic-b", worker: "synthetic-owner-b", exportName: "OtherOffer" },
    ]);
  });
  const entry = { ref: "synthetic", worker: "synthetic-owner", entrypoint: "SyntheticOffer" };
  it.each([
    "{",
    "{}",
    "null",
    JSON.stringify([null]),
    JSON.stringify([[]]),
    JSON.stringify([{ ...entry, ref: "Synthetic" }]),
    JSON.stringify([{ ...entry, ref: "x".repeat(33) }]),
    JSON.stringify([{ ...entry, ref: "__proto__" }]),
    JSON.stringify([entry, { ...entry, worker: "synthetic-other" }]),
    JSON.stringify([{ ...entry, worker: "https://untrusted.invalid" }]),
    JSON.stringify([{ ...entry, worker: " synthetic-owner" }]),
    JSON.stringify([{ ...entry, worker: "x".repeat(64) }]),
    JSON.stringify([{ ...entry, entrypoint: "Owner/Offer" }]),
    JSON.stringify([{ ...entry, entrypoint: "X".repeat(129) }]),
    JSON.stringify([{ ...entry, extra: true }]),
    JSON.stringify([{ ref: "synthetic", worker: "synthetic-owner" }]),
    JSON.stringify(
      Array.from({ length: 17 }, (_, index) => ({ ...entry, ref: `synthetic-${index}` })),
    ),
  ])("rejects malformed owner configuration %#", (value) => {
    expect(() => routingRpcOwners(value)).toThrow("Invalid routing RPC owner configuration");
  });
});
