import { describe, expect, it } from "vitest";
import { routingRpcOptions, routingRpcOwners } from "../routing-rpc-options.ts";

describe("optional trusted routing RPC binding", () => {
  it("omits the capability when both deployment values are absent or empty", () => {
    expect(routingRpcOptions({})).toBeNull();
    expect(
      routingRpcOptions({ FUMI_ROUTING_RPC_WORKER: "", FUMI_ROUTING_RPC_ENTRYPOINT: "" }),
    ).toBeNull();
  });
  it("selects only the administrator-named worker and entrypoint", () => {
    expect(
      routingRpcOptions({
        FUMI_ROUTING_RPC_WORKER: "synthetic-routing-owner",
        FUMI_ROUTING_RPC_ENTRYPOINT: "SyntheticOffer",
      }),
    ).toEqual({ worker: "synthetic-routing-owner", exportName: "SyntheticOffer" });
  });
  it.each([
    { FUMI_ROUTING_RPC_WORKER: "synthetic-routing-owner" },
    { FUMI_ROUTING_RPC_ENTRYPOINT: "SyntheticOffer" },
    {
      FUMI_ROUTING_RPC_WORKER: "https://untrusted.invalid",
      FUMI_ROUTING_RPC_ENTRYPOINT: "SyntheticOffer",
    },
    {
      FUMI_ROUTING_RPC_WORKER: "synthetic-routing-owner",
      FUMI_ROUTING_RPC_ENTRYPOINT: "Owner/Offer",
    },
    {
      FUMI_ROUTING_RPC_WORKER: " synthetic-routing-owner",
      FUMI_ROUTING_RPC_ENTRYPOINT: "SyntheticOffer",
    },
    { FUMI_ROUTING_RPC_WORKER: "x".repeat(64), FUMI_ROUTING_RPC_ENTRYPOINT: "SyntheticOffer" },
    {
      FUMI_ROUTING_RPC_WORKER: "synthetic-routing-owner",
      FUMI_ROUTING_RPC_ENTRYPOINT: "X".repeat(129),
    },
  ])("rejects partial or invalid configuration %#", (values) => {
    expect(() => routingRpcOptions(values)).toThrow("Invalid paired routing RPC configuration");
  });
});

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
    JSON.stringify([{ ...entry, ref: "default" }]),
    JSON.stringify([{ ...entry, ref: "Synthetic" }]),
    JSON.stringify([{ ...entry, ref: "x".repeat(33) }]),
    JSON.stringify([{ ...entry, ref: "__proto__" }]),
    JSON.stringify([entry, { ...entry, worker: "synthetic-other" }]),
    JSON.stringify([{ ...entry, worker: "https://untrusted.invalid" }]),
    JSON.stringify([{ ...entry, entrypoint: "Owner/Offer" }]),
    JSON.stringify([{ ...entry, extra: true }]),
    JSON.stringify([{ ref: "synthetic", worker: "synthetic-owner" }]),
    JSON.stringify(
      Array.from({ length: 17 }, (_, index) => ({ ...entry, ref: `synthetic-${index}` })),
    ),
  ])("rejects malformed owner configuration %#", (value) => {
    expect(() => routingRpcOwners(value)).toThrow("Invalid routing RPC owner configuration");
  });
});
