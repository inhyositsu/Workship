-- Enforce Reviewer phase + tmux log persistence.
ALTER TABLE tasks ADD COLUMN reviewer_transcript_md TEXT;
ALTER TABLE tasks ADD COLUMN tmux_log_saved INTEGER DEFAULT 0;
