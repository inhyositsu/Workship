-- Planner mode — separate CT writes plan.md, user reviews, approve spawns
-- implementer task in its own context. See CLAUDE.md §4.x (planner mode).
--
-- Changes:
--   * tasks.mode ('implement' default | 'plan') — drives worker bootstrap
--     branch and git.js push gating.
--   * tasks.brief_md — planner input (short requirement); implementer=NULL.
--   * tasks.planner_task_id — implementer task points back to the planner
--     task it was born from. Orthogonal to parent_task_id (fork).
--
-- No new tables: revise-plan reuses task_revisions; completion snapshot
-- reuses task_iterations (summary_md column stores the plan_md snapshot
-- for mode='plan' rows).

ALTER TABLE tasks ADD COLUMN mode TEXT NOT NULL DEFAULT 'implement';
ALTER TABLE tasks ADD COLUMN brief_md TEXT;
ALTER TABLE tasks ADD COLUMN planner_task_id TEXT REFERENCES tasks(id);

CREATE INDEX idx_tasks_planner ON tasks(planner_task_id);
