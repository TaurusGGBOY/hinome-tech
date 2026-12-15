CREATE TABLE codex_repairs (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('review', 'plan')),
  message_id TEXT NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  actor TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  requested_at INTEGER NOT NULL,
  claimed_at INTEGER,
  finished_at INTEGER,
  lease_until INTEGER,
  summary TEXT,
  error TEXT
);

CREATE INDEX codex_repairs_status ON codex_repairs(status, requested_at);
CREATE INDEX codex_repairs_submission ON codex_repairs(submission_id, requested_at DESC);
