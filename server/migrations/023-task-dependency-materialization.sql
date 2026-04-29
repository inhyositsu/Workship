-- Add materialization tracking columns for merged dependency PRs.
--
-- mark-done may include merge commits and merged timestamps; this keeps
-- task_prs rows backward-compatible for existing tasks (existing rows stay null).

ALTER TABLE task_prs ADD COLUMN merge_commit TEXT;
ALTER TABLE task_prs ADD COLUMN merged_at INTEGER;
