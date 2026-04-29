-- Drafts = reusable task templates. Each submit clones draft → new task.
-- See SPEC §6 (task state machine) — 'draft' is removed from tasks.status;
-- new tasks now start directly at 'queued'.

CREATE TABLE IF NOT EXISTS drafts (
    id           TEXT PRIMARY KEY,
    user         TEXT NOT NULL,
    title        TEXT NOT NULL,
    role         TEXT NOT NULL,
    repos_json   TEXT NOT NULL,
    mounts_json  TEXT NOT NULL,
    plan_md      TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_drafts_updated ON drafts(updated_at DESC);

-- Track which draft a task was dispatched from (nullable for legacy tasks)
ALTER TABLE tasks ADD COLUMN draft_id TEXT;
CREATE INDEX IF NOT EXISTS idx_tasks_draft ON tasks(draft_id);
