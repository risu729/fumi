-- Links of a live mail selected by a model and downloaded at receipt (ADR 0023).
--
-- One `mail_link_selections` row per mail the selection step settled: the model's answer
-- or a failure that would repeat. A failure that may pass (an HTTP error, a timeout) is
-- retried by the step and not recorded, so these rows count answered calls, not every
-- call. Selection calls are kept apart from routing's `routing_model_budget`, with no
-- cap (ADR 0023). A row is written once, so the model is never asked again for the mail.
CREATE TABLE mail_link_selections (
  raw_key TEXT PRIMARY KEY,
  -- `selected`, or the fixed code that ended it: `no_candidates`, `model_timeout`…
  status TEXT NOT NULL,
  -- The model asked; null when no model was called.
  model TEXT,
  -- Extracted candidates, and the ones the model chose.
  candidates INTEGER NOT NULL,
  selected INTEGER NOT NULL,
  -- The expiry the model read in the mail, UTC ISO 8601: a claim from untrusted text.
  expires_at TEXT,
  -- How long the model call took, in milliseconds; null when no model was called.
  elapsed_ms INTEGER,
  -- Milliseconds since the epoch.
  created_at INTEGER NOT NULL
);

-- One row per selected link. The full URL is kept, even when it holds a token (ADR 0023
-- decision 5), so an agent can open a link fumi could not fetch. A fetched file is in R2
-- under `mail-downloads/<raw_key>/<sha256>`.
CREATE TABLE mail_link_downloads (
  raw_key TEXT NOT NULL,
  -- The candidate's index in the mail's extracted list.
  link_index INTEGER NOT NULL,
  url TEXT NOT NULL,
  -- `pending` until its step ran, `fetching` while an attempt holds it; then `fetched`,
  -- `pending_login` or `pending_html` (waiting for an agent with a browser), `blocked`
  -- (the link policy refused a hop) or `failed`.
  state TEXT NOT NULL CHECK (
    state IN (
      'pending', 'fetching', 'fetched', 'pending_login', 'pending_html', 'blocked', 'failed'
    )
  ),
  -- The fetcher's outcome code for a state other than `fetched`: `http_404`, `timeout`…;
  -- for a link never fetched, `late`, `held` (spam or not decided), `skipped` (the mail's
  -- current extraction is gone) or `step_error`.
  outcome TEXT,
  -- For `fetched`: the URL that returned the file, the object, its hash, size, declared
  -- media type and the file name the response or the URL gave.
  final_url TEXT,
  object_key TEXT,
  sha256 TEXT,
  size INTEGER,
  mime_type TEXT,
  filename TEXT,
  -- Copied from the selection, for the list of pending downloads.
  expires_at TEXT,
  -- Milliseconds since the epoch: when the link was settled, or claimed while `fetching`.
  fetched_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (raw_key, link_index)
);
CREATE INDEX mail_link_downloads_waiting ON mail_link_downloads (state, created_at)
WHERE state IN ('pending_login', 'pending_html');
