-- Skill library — reusable claude skills injected into every worker CT.
-- Body is SKILL.md content; worker bootstrap writes to
--   ~/.claude/skills/<name>/SKILL.md
-- so claude auto-discovers them on launch.

CREATE TABLE IF NOT EXISTS skills (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT UNIQUE NOT NULL,
    body_md     TEXT NOT NULL,
    updated_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_skills_updated ON skills(updated_at DESC);
