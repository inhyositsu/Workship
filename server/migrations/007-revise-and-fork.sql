-- Iteration support: revise (same branch) + fork (new task off parent's branch).
--
-- Changes:
--   * tasks: add iteration (int, default 1) and parent_task_id (for forks)
--   * task_revisions: feedback history per iteration (revise only — fork
--     starts fresh)

ALTER TABLE tasks ADD COLUMN iteration INTEGER NOT NULL DEFAULT 1;
ALTER TABLE tasks ADD COLUMN parent_task_id TEXT REFERENCES tasks(id);

CREATE TABLE task_revisions (
    task_id      TEXT    NOT NULL,
    iteration    INTEGER NOT NULL,
    feedback_md  TEXT    NOT NULL,
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (task_id, iteration),
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE INDEX idx_tasks_parent ON tasks(parent_task_id);
