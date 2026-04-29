-- Per-iteration snapshot so UI can show history across revises.
--
-- Before this, revising a task wiped summary_md / findings_json /
-- reviewer_transcript_md from tasks, losing iter N's output forever.
-- Now: on /complete callback the server writes a task_iterations row
-- with the current iteration's outputs. /revise still nulls tasks.*
-- (those are "current iteration" fields) — history lives here.

CREATE TABLE task_iterations (
    task_id                 TEXT    NOT NULL,
    iteration               INTEGER NOT NULL,
    feedback_md             TEXT,                -- what triggered this iteration (null for iter 1)
    summary_md              TEXT,
    findings_json           TEXT,
    reviewer_transcript_md  TEXT,
    prs_json                TEXT,                -- snapshot of task_prs at complete-time
    completed_at            INTEGER NOT NULL,
    PRIMARY KEY (task_id, iteration),
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

-- Backfill iteration 1 for any task that already has summary / findings
-- from its first run (iter 1 output still in tasks.*, not yet wiped by
-- a revise — or never revised). For tasks that HAVE been revised, iter 1
-- data is already gone and we can't recover it.
INSERT INTO task_iterations
    (task_id, iteration, feedback_md, summary_md, findings_json,
     reviewer_transcript_md, prs_json, completed_at)
SELECT
    t.id,
    1,
    NULL,
    t.summary_md,
    t.findings_json,
    t.reviewer_transcript_md,
    (SELECT json_group_array(json_object(
        'repo', tp.repo,
        'feature_branch', tp.feature_branch,
        'commits', tp.commits,
        'pr_url', tp.pr_url,
        'pr_state', tp.pr_state
    )) FROM task_prs tp WHERE tp.task_id = t.id),
    COALESCE(t.completed_at, t.updated_at)
FROM tasks t
WHERE t.iteration = 1
  AND (t.summary_md IS NOT NULL OR t.findings_json IS NOT NULL
       OR t.reviewer_transcript_md IS NOT NULL);
