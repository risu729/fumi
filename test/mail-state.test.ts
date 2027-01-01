import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import * as v from "valibot";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchMailTool, handleMcp } from "../src/mcp/mcp.ts";
import type { McpEnvironment } from "../src/mcp/mcp-tool.ts";
import { readMailState, setMailStates } from "../src/mail/mail-state.ts";
import { toolOutputSchemas } from "../src/mcp/mcp-schemas.ts";
import type { MailPrincipal } from "../src/shared/principal.ts";
import { clearMail, insertMail, insertSms } from "./synthetic-live-mail.ts";

// Synthetic rows only.
const base = "https://fumi.example.invalid";
const context = () => env as unknown as McpEnvironment;
const marker: MailPrincipal = {
  id: "user:synthetic-marker",
  scopes: ["mail:read", "mail:state"],
  fromAddresses: [],
};
const smsMarker: MailPrincipal = { ...marker, scopes: ["mail:read", "mail:state", "sms:read"] };
const reader: MailPrincipal = { ...marker, id: "user:synthetic-reader", scopes: ["mail:read"] };
const LIVE = "mail_00000000-0000-4000-8000-00000000a001";
const OTHER = "mail_00000000-0000-4000-8000-00000000a002";
const IMPORTED = "mail_00000000-0000-4000-8000-00000000a003";

async function setStart(at: string | null) {
  await env.MAIL_CATALOG.exec("DELETE FROM mail_state_start");
  if (at !== null)
    await env.MAIL_CATALOG.prepare("INSERT INTO mail_state_start(id,start_at) VALUES(1,?)")
      .bind(at)
      .run();
}
const rawKey = (id: string) => `ingest/2026-12-11/${id.slice(5)}/raw.eml`;
const set = (input: Record<string, unknown>, p: MailPrincipal = marker) =>
  dispatchMailTool("set_mail_state", input, context(), p, base);

beforeAll(async () => {
  await applyD1Migrations(env.MAIL_CATALOG, env.TEST_MIGRATIONS);
});
beforeEach(async () => {
  await clearMail(env.MAIL_CATALOG);
  await env.MAIL_CATALOG.exec("DELETE FROM mail_states; DELETE FROM mail_state_changes;");
  await setStart(null);
  await insertMail(env.MAIL_CATALOG, LIVE.slice(5), { receivedAt: "2026-12-11T03:00:00.000Z" });
  await insertMail(env.MAIL_CATALOG, OTHER.slice(5), { receivedAt: "2026-12-12T03:00:00.000Z" });
  await insertMail(env.MAIL_CATALOG, IMPORTED.slice(5), {
    sourceKind: "gmail",
    receivedAt: "2026-12-11T03:00:00.000Z",
  });
});

describe("mail state", () => {
  it("has no state before the start time and new after it", async () => {
    expect(await readMailState(env, rawKey(LIVE), "2026-12-11T03:00:00.000Z")).toBeNull();
    await setStart("2026-12-12T00:00:00.000Z");
    expect(await readMailState(env, rawKey(LIVE), "2026-12-11T03:00:00.000Z")).toBeNull();
    expect(await readMailState(env, rawKey(OTHER), "2026-12-12T03:00:00.000Z")).toEqual({
      value: "new",
      at: null,
      actor: null,
      note: null,
      changes: [],
    });
  });

  it("marks done and kept, keeps history and returns it from read_email", async () => {
    let now = Date.UTC(2026, 11, 12, 4);
    const tick = () => (now += 1000);
    expect(
      await setMailStates(
        env,
        marker,
        { ids: [LIVE], state: "kept", actor: "grok-inbox", note: "owner must reply" },
        { now: tick },
      ),
    ).toEqual({ results: [{ id: LIVE, state: "kept", changed: true }] });
    await setMailStates(
      env,
      marker,
      { ids: [LIVE], state: "done", expected_state: "kept", actor: "claude" },
      { now: tick },
    );
    const mail = await dispatchMailTool(
      "read_email",
      { message_id: LIVE, format: "metadata" },
      context(),
      marker,
      base,
    );
    expect(mail["mail_state"]).toEqual({
      value: "done",
      at: "2026-12-12T04:00:02.000Z",
      actor: "claude",
      note: null,
      changes: [
        { at: "2026-12-12T04:00:02.000Z", from: "kept", to: "done", actor: "claude", note: null },
        {
          at: "2026-12-12T04:00:01.000Z",
          from: null,
          to: "kept",
          actor: "grok-inbox",
          note: "owner must reply",
        },
      ],
      copies: [],
      copies_truncated: false,
    });
    const row = await env.MAIL_CATALOG.prepare(
      "SELECT principal,kind FROM mail_states WHERE raw_key=?",
    )
      .bind(rawKey(LIVE))
      .first();
    expect(row).toEqual({ principal: "user:synthetic-marker", kind: "mail" });
  });

  it("changes nothing when the state is the same, whatever the note", async () => {
    await set({ ids: [LIVE], state: "done", actor: "claude", note: "why" });
    expect(await set({ ids: [LIVE], state: "done", actor: "other" })).toEqual({
      results: [{ id: LIVE, state: "done", changed: false }],
    });
    const row = await env.MAIL_CATALOG.prepare("SELECT actor,note FROM mail_states").first();
    expect(row).toEqual({ actor: "claude", note: "why" });
    const changes = await env.MAIL_CATALOG.prepare(
      "SELECT COUNT(*) AS n FROM mail_state_changes",
    ).first<{ n: number }>();
    expect(changes?.n).toBe(1);
  });

  it("matches expected_state new for undecided mail before the start time", async () => {
    expect(
      await set({ ids: [LIVE], state: "done", expected_state: "new", actor: "grok-inbox" }),
    ).toEqual({ results: [{ id: LIVE, state: "done", changed: true }] });
    expect(
      await set({
        ids: [LIVE],
        state: "kept",
        expected_state: "new",
        actor: "grok-inbox",
        note: "x",
      }),
    ).toEqual({ results: [{ id: LIVE, state: "done", changed: false, error: "state_mismatch" }] });
  });

  it("refuses a write when the row changed after it was read, even back to the same state", async () => {
    await setMailStates(
      env,
      marker,
      { ids: [LIVE], state: "kept", actor: "first", note: "one" },
      { now: () => 1000 },
    );
    let fired = false;
    // Between this writer's read and its write, another writer closes and reopens the mail.
    const racing = {
      MAIL_CATALOG: {
        withSession: (mode: "first-primary") => {
          const session = env.MAIL_CATALOG.withSession(mode);
          return {
            batch: (statements: D1PreparedStatement[]) => session.batch(statements),
            prepare: (sql: string) => {
              const statement = session.prepare(sql);
              if (fired || !sql.startsWith("SELECT state,changed_at")) return statement;
              return {
                bind: (...values: unknown[]) => ({
                  first: async () => {
                    const row = await statement.bind(...values).first();
                    fired = true;
                    await setMailStates(
                      env,
                      marker,
                      { ids: [LIVE], state: "done", actor: "second" },
                      { now: () => 2000 },
                    );
                    await setMailStates(
                      env,
                      marker,
                      { ids: [LIVE], state: "kept", actor: "second", note: "two" },
                      { now: () => 3000 },
                    );
                    return row;
                  },
                }),
              };
            },
          };
        },
      },
    } as unknown as typeof env;
    expect(
      await setMailStates(
        racing,
        marker,
        { ids: [LIVE], state: "done", expected_state: "kept", actor: "late" },
        { now: () => 4000 },
      ),
    ).toEqual({ results: [{ id: LIVE, state: "kept", changed: false, error: "state_mismatch" }] });
    const row = await env.MAIL_CATALOG.prepare("SELECT state,actor,note FROM mail_states").first();
    expect(row).toEqual({ state: "kept", actor: "second", note: "two" });
    const changes = await env.MAIL_CATALOG.prepare(
      "SELECT COUNT(*) AS n FROM mail_state_changes",
    ).first<{ n: number }>();
    expect(changes?.n).toBe(3);
  });

  it("returns mail_state from batch_read_email", async () => {
    await set({ ids: [LIVE], state: "done", actor: "claude" });
    const batch = await dispatchMailTool(
      "batch_read_email",
      { message_ids: [LIVE], format: "metadata" },
      context(),
      marker,
      base,
    );
    const items = batch["emails"] as Array<{ data?: { mail_state?: { value: string } } }>;
    expect(items[0]?.data?.mail_state?.value).toBe("done");
  });

  it("refuses a change when the state is not the expected one", async () => {
    await setStart("2026-12-01T00:00:00.000Z");
    await set({ ids: [LIVE], state: "kept", actor: "owner-review", note: "reply" });
    expect(
      await set({ ids: [LIVE, OTHER], state: "done", expected_state: "new", actor: "grok-inbox" }),
    ).toEqual({
      results: [
        { id: LIVE, state: "kept", changed: false, error: "state_mismatch" },
        { id: OTHER, state: "done", changed: true },
      ],
    });
  });

  it("marks only the original named, and refuses imported mail and unknown IDs", async () => {
    expect(
      await set({
        ids: [IMPORTED, "mail_00000000-0000-4000-8000-00000000a0ff", "draft_1"],
        state: "done",
        actor: "claude",
      }),
    ).toEqual({
      results: [
        { id: IMPORTED, state: null, changed: false, error: "not_live_mail" },
        {
          id: "mail_00000000-0000-4000-8000-00000000a0ff",
          state: null,
          changed: false,
          error: "message_not_found",
        },
        { id: "draft_1", state: null, changed: false, error: "invalid_id" },
      ],
    });
    await set({ ids: [LIVE], state: "done", actor: "claude" });
    const other = await dispatchMailTool(
      "read_email",
      { message_id: OTHER, format: "metadata" },
      context(),
      marker,
      base,
    );
    expect(other["mail_state"]).toBeNull();
  });

  it("keeps without a note, and takes a decision back to new", async () => {
    await setStart("2026-12-12T00:00:00.000Z");
    let now = Date.UTC(2026, 11, 12, 5);
    const at = () => (now += 1000);
    const mark = (state: string, expected?: string, id = OTHER) =>
      setMailStates(
        env,
        marker,
        {
          ids: [id],
          state: state as never,
          actor: "owner-swipe",
          ...(expected ? { expected_state: expected as never } : {}),
        },
        { now: at },
      );
    // Kept needs no note (owner, 2026-12-12 17:30 UTC).
    expect((await mark("kept", "new")).results).toEqual([
      { id: OTHER, state: "kept", changed: true },
    ]);
    // Back to new: the row goes, the history keeps the change.
    expect((await mark("new", "kept")).results).toEqual([
      { id: OTHER, state: "new", changed: true },
    ]);
    const state = await readMailState(env, rawKey(OTHER), "2026-12-12T03:00:00.000Z");
    expect(state).toMatchObject({ value: "new", at: null, actor: null, note: null });
    expect(state?.changes.map((c) => [c.from, c.to])).toEqual([
      ["kept", "new"],
      [null, "kept"],
    ]);
    // read_email's output schema takes the change to new.
    const read = await dispatchMailTool(
      "read_email",
      { message_id: OTHER, format: "metadata" },
      context(),
      marker,
      base,
    );
    expect(v.is(toolOutputSchemas.read_email, read)).toBe(true);
    // New again on an item nobody decided changes nothing.
    expect((await mark("new")).results).toEqual([{ id: OTHER, state: "new", changed: false }]);
    // A stale expected state is refused, and nothing is deleted.
    await mark("done", "new");
    expect((await mark("new", "kept")).results).toEqual([
      { id: OTHER, state: "done", changed: false, error: "state_mismatch" },
    ]);
    // A mail received before the start time cannot be taken back: it would have no state.
    await mark("done", undefined, LIVE);
    expect((await mark("new", "done", LIVE)).results).toEqual([
      { id: LIVE, state: "done", changed: false, error: "before_start" },
    ]);
    expect(await readMailState(env, rawKey(LIVE), "2026-12-11T03:00:00.000Z")).toMatchObject({
      value: "done",
    });
  });

  it("refuses reserved actors and controls in a note", async () => {
    await expect(set({ ids: [LIVE], state: "done", actor: "web" })).rejects.toMatchObject({
      code: "reserved_actor",
    });
    await expect(set({ ids: [LIVE], state: "done", actor: "model" })).rejects.toMatchObject({
      code: "reserved_actor",
    });
    await expect(set({ ids: [LIVE], state: "done", actor: "rule:x" })).rejects.toMatchObject({
      code: "invalid_arguments",
    });
    await expect(
      set({ ids: [LIVE], state: "done", actor: "claude", note: "a‮b" }),
    ).rejects.toMatchObject({ code: "invalid_note" });
  });

  it("needs mail:state, and sms:read for an SMS", async () => {
    await expect(
      set({ ids: [LIVE], state: "done", actor: "claude" }, reader),
    ).rejects.toMatchObject({ code: "forbidden" });
    const [sms] = await insertSms(env.MAIL_CATALOG, [{ at: "2026-12-12T05:00:00.000Z" }]);
    expect(await set({ ids: [sms!.id], state: "done", actor: "claude" })).toEqual({
      results: [{ id: sms!.id, state: null, changed: false, error: "forbidden" }],
    });
    expect(await set({ ids: [sms!.id], state: "done", actor: "claude" }, smsMarker)).toEqual({
      results: [{ id: sms!.id, state: "done", changed: true }],
    });
    const read = await dispatchMailTool(
      "read_sms",
      { sms_id: sms!.id },
      context(),
      smsMarker,
      base,
    );
    expect((read["mail_state"] as { value: string }).value).toBe("done");
  });

  it("lists set_mail_state over MCP only with mail:state, and sets the state through it", async () => {
    async function connect(principal: MailPrincipal) {
      const client = new Client(
        { name: "synthetic-agent", version: "1" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
          fetch: async (url, init) => handleMcp(new Request(url, init), context(), principal),
        }),
      );
      return client;
    }
    const plain = await connect(reader);
    try {
      const names = (await plain.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain("read_email");
      expect(names).not.toContain("set_mail_state");
    } finally {
      await plain.close();
    }
    const client = await connect(marker);
    try {
      const tool = (await client.listTools()).tools.find((t) => t.name === "set_mail_state");
      expect(tool?.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: true });
      const result = await client.callTool({
        name: "set_mail_state",
        arguments: { ids: [LIVE], state: "done", actor: "claude" },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({
        results: [{ id: LIVE, state: "done", changed: true }],
      });
    } finally {
      await client.close();
    }
  });
});
