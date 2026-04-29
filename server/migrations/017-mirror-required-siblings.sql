-- Per-mirror declaration of sibling mirrors that MUST appear in a task's
-- resources when this mirror is primary. Enforced at dispatch time
-- (admin_api + tasks routes) — Workship-side ground truth that the Mac
-- AI orchestrator cannot forget or bypass via prompt.
--
-- Empty default ('[]') means "no required siblings" — opt-in per mirror.
-- The UI presents a comma/newline-separated editor; storage is JSON array
-- of mirror name strings.

ALTER TABLE mirrors ADD COLUMN required_siblings_json TEXT NOT NULL DEFAULT '[]';
