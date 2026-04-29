-- Workship v0.1 initial schema
-- See docs/SPEC.md §8 for the canonical definition.

CREATE TABLE IF NOT EXISTS tasks (
    id                TEXT PRIMARY KEY,        -- uuid
    user              TEXT NOT NULL,
    title             TEXT NOT NULL,
    role              TEXT NOT NULL,           -- FK to roles.name (soft, no constraint)
    repos_json        TEXT NOT NULL,           -- JSON array
    mounts_json       TEXT NOT NULL,           -- JSON array
    plan_md           TEXT NOT NULL,
    status            TEXT NOT NULL,           -- see SPEC §6
    token             TEXT,                    -- TASK_TOKEN, NULL after task terminal
    token_expires_at  INTEGER,
    vm_id             TEXT,                    -- PVE VMID
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    started_at        INTEGER,
    completed_at      INTEGER,
    error             TEXT
);

CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at DESC);

CREATE TABLE IF NOT EXISTS task_prs (
    task_id   TEXT NOT NULL,
    repo      TEXT NOT NULL,
    pr_url    TEXT NOT NULL,
    pr_state  TEXT NOT NULL,           -- open / merged / closed
    PRIMARY KEY (task_id, repo),
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS task_events (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id      TEXT NOT NULL,
    timestamp    INTEGER NOT NULL,
    type         TEXT NOT NULL,        -- state-change / callback / error / log
    payload_json TEXT,
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_events_task ON task_events(task_id, timestamp DESC);

CREATE TABLE IF NOT EXISTS roles (
    name        TEXT PRIMARY KEY,
    prompt_md   TEXT NOT NULL,
    updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS assets (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT UNIQUE NOT NULL,
    host_path       TEXT NOT NULL,          -- /exports/<name>
    size_bytes      INTEGER,
    last_synced_at  INTEGER
);

CREATE TABLE IF NOT EXISTS settings (
    key     TEXT PRIMARY KEY,
    value   TEXT
);

-- Seed default settings (upsert)
-- Note: github_pat NOT included; Workship never persists GitHub credentials.
-- See docs/SPEC.md §10 for the security model.
INSERT OR IGNORE INTO settings (key, value) VALUES
    ('pool_size',            '2'),
    ('pve_host',             ''),
    ('pve_user',             'root'),
    ('pve_template_id',      ''),
    ('workship_nfs_base',    '/exports'),
    ('git_mirror_port',      '9418'),
    ('workship_base_url',    'http://127.0.0.1:3000');
