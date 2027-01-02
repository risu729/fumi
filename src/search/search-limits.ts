/** What a search may ask for. The web client takes these from here too. */
export const SEARCH_LIMITS = {
  /** Characters of a search with its filters. Choice: one types some words. */
  queryCharacters: 1000,
  /** The fewest characters of a phrase that is searched for in the text.
   * Platform: the index has the trigrams of the text (SQLite FTS5). */
  phraseLeast: 3,
  /** And the most. Choice: a sentence. `INDEX_TEXT_LIMITS.overlap` follows from it, so
   * changing it needs a new `INDEX_VERSION`. */
  phraseMost: 200,
  /** Labels of one search. Choice: few are ever combined. Each is bound twice
   * (`PARAMETER_LIMITS.caller`). */
  labels: 10,
} as const;
