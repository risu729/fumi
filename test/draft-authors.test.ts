import { describe, expect, it } from "vitest";
import type { DraftAuthor } from "../src/web/web-context.ts";
import { authorsText } from "../web/draft-authors.ts";

const draft = { id: "draft_synthetic", revision: 2 };
const text = (created: DraftAuthor, changed: DraftAuthor, now = draft) =>
  authorsText({ draft, authors: { created, changed } }, now);

describe("who wrote a draft", () => {
  it("names somebody else, and says nothing of one's own draft", () => {
    expect(authorsText({ draft: null, authors: null }, draft)).toBeNull();
    expect(text("you", "you")).toBeNull();
    expect(text("agent", "agent")).toBe("Written by an agent.");
    expect(text("you", "agent")).toBe("Last changed by an agent.");
    expect(text("other", "agent")).toBe("Begun by another sign-in, last changed by an agent.");
  });

  it("follows a change made here", () => {
    const saved = { ...draft, revision: 3 };
    expect(text("agent", "agent", saved)).toBe("Begun by an agent, last changed by you.");
    expect(text("you", "agent", saved)).toBeNull();
  });

  it("says nothing of the new draft that was kept in its place", () => {
    for (const revision of [1, 2])
      expect(text("agent", "agent", { id: "draft_own", revision })).toBeNull();
  });
});
