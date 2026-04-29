-- Persist full worker delivery alongside per-iteration snapshots.
-- Keep the column nullable so old tasks / old callbacks continue to work.

ALTER TABLE task_iterations ADD COLUMN worker_transcript_md TEXT;
ALTER TABLE tasks ADD COLUMN worker_transcript_md TEXT;
