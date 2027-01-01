import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DraftRevision, SaveDraftResult, Written } from "../src/web/web-context.ts";
import { draftKeeper, type Keeping } from "../web/draft-keeper.ts";
import { lastTyped, typedAddresses, withLast } from "../web/typed-addresses.ts";

describe("the addresses typed in a field", () => {
  it("reads them however they are separated, each once", () => {
    expect(
      typedAddresses(
        'a@one.example, "Doe, Jane" <Jane@Two.Example>;b@one.example\nA@one.example\u3001c@one.example,',
      ),
    ).toEqual({
      found: ["a@one.example", "Jane@two.example", "b@one.example", "c@one.example"],
      wrong: [],
    });
  });

  it("tells what is no address", () => {
    expect(typedAddresses("Jane, a@one, b@one.example")).toEqual({
      found: ["b@one.example"],
      wrong: ["Jane", "a@one"],
    });
  });

  it("puts a suggestion in place of the last one alone", () => {
    expect(lastTyped("a@one.example, ja")).toBe("ja");
    expect(withLast("a@one.example, ja", "jane@two.example")).toBe(
      "a@one.example, jane@two.example, ",
    );
    expect(withLast("ja", "jane@two.example")).toBe("jane@two.example, ");
  });
});

describe("keeping a draft", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const written = (text: string) => ({ text }) as Written;

  /** A keeper whose saves answer when told to. */
  function kept(draft: DraftRevision | null = null) {
    const asked: { draft: DraftRevision; text: string; lost: string[] }[] = [];
    const answers: ((answer: SaveDraftResult) => void)[] = [];
    const said: Keeping["status"][] = [];
    const keeper = draftKeeper({
      draft,
      save: (current, next, lost) => {
        asked.push({ draft: current, text: next.text, lost: lost.map(({ text }) => text) });
        return new Promise((resolve) => {
          answers.push(resolve);
        });
      },
      onChange: ({ status }) => said.push(status),
    });
    const answer = async (result: SaveDraftResult) => {
      answers.shift()!(result);
      await vi.advanceTimersByTimeAsync(0);
    };
    return { keeper, asked, said, answer };
  }
  const saved = (revision: number): SaveDraftResult => ({
    status: "saved",
    draft: { id: "draft_a", revision },
  });

  it("saves once the writing pauses, and what came meanwhile on the revision it got", async () => {
    const { keeper, asked, said, answer } = kept();
    keeper.change(written("a"));
    await vi.advanceTimersByTimeAsync(1000);
    keeper.change(written("ab"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(asked).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    expect(asked).toMatchObject([
      { draft: { id: expect.stringMatching(/^draft_/), revision: 0 }, text: "ab" },
    ]);
    // On its way, it is not kept yet.
    expect(keeper.unsaved()).toBe(true);
    keeper.change(written("abc"));
    await answer(saved(1));
    expect(asked[1]).toMatchObject({ draft: { id: "draft_a", revision: 1 }, text: "abc" });
    await answer(saved(2));
    expect(keeper.unsaved()).toBe(false);
    expect(said.at(-1)).toBe("saved");
  });

  it("answers a flush with the draft that holds all of it", async () => {
    const { keeper, asked, answer } = kept({ id: "draft_a", revision: 3 });
    expect(await keeper.flush()).toEqual({ id: "draft_a", revision: 3 });
    keeper.change(written("a"));
    const flushed = keeper.flush();
    await vi.advanceTimersByTimeAsync(0);
    keeper.change(written("ab"));
    await answer(saved(4));
    await answer(saved(5));
    expect(await flushed).toEqual({ id: "draft_a", revision: 5 });
    expect(asked.map(({ text }) => text)).toEqual(["a", "ab"]);
  });

  it("asks for a new draft by the same ID until it has an answer", async () => {
    const { keeper, asked, answer } = kept();
    keeper.change(written("a"));
    void keeper.flush();
    await answer({ status: "unavailable" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(asked[1]!.draft).toEqual(asked[0]!.draft);
  });

  it("names the saves without an answer, the oldest and the last two", async () => {
    const { keeper, asked, answer } = kept({ id: "draft_a", revision: 3 });
    for (const text of ["a", "ab", "ab", "abc", "abcd", "abcde"]) {
      if (text !== asked.at(-1)?.text) keeper.change(written(text));
      const flushed = keeper.flush();
      // oxlint-disable-next-line no-await-in-loop -- One save after another.
      await answer(text === "abcde" ? saved(5) : { status: "unavailable" });
      // oxlint-disable-next-line no-await-in-loop -- See above.
      await flushed;
    }
    expect(asked.at(-1)!.lost).toEqual(["a", "abc", "abcd"]);
    keeper.change(written("b"));
    void keeper.flush();
    expect(asked.at(-1)!.lost).toEqual([]);
  });

  it("vouches for nothing while a save goes on that another flush began", async () => {
    const { keeper, asked, answer } = kept({ id: "draft_a", revision: 3 });
    keeper.change(written("a"));
    // A save runs, the app goes to the background, and Send is pressed.
    void keeper.flush();
    const hidden = keeper.flush();
    const send = keeper.flush();
    await answer({ status: "unavailable" });
    // One of the two has begun the next save, which the other waits for too.
    expect(asked).toHaveLength(2);
    await answer(saved(4));
    const draft = { id: "draft_a", revision: 4 };
    expect([await hidden, await send]).toEqual([draft, draft]);
  });

  it("tries again what did not reach fumi, but not a draft that was changed elsewhere", async () => {
    const { keeper, asked, answer } = kept({ id: "draft_a", revision: 1 });
    keeper.change(written("a"));
    const flushed = keeper.flush();
    await answer({ status: "unavailable" });
    expect(await flushed).toBeNull();
    expect(keeper.unsaved()).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(asked).toHaveLength(2);
    await answer({ status: "conflict" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked).toHaveLength(2);
    // Kept as a draft of its own instead.
    keeper.fork();
    const forked = keeper.flush();
    await answer(saved(1));
    expect(await forked).toEqual({ id: "draft_a", revision: 1 });
    expect(asked[2]).toMatchObject({
      draft: { id: expect.not.stringMatching(/^draft_a$/), revision: 0 },
      text: "a",
    });
  });

  it("saves nothing more once it is stopped", async () => {
    const { keeper, asked, answer } = kept();
    keeper.change(written("a"));
    void keeper.flush();
    keeper.change(written("ab"));
    const stopped = keeper.stop();
    await answer(saved(1));
    expect(await stopped).toEqual({ id: "draft_a", revision: 1 });
    // Nor does it vouch for what is written after that.
    keeper.change(written("abc"));
    expect(await keeper.flush()).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked).toHaveLength(1);
    expect(keeper.unsaved()).toBe(false);
  });
});
