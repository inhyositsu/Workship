-- v0.2 security model:
--   * Workship 不持 GitHub credential(移除 settings.github_pat seed)
--   * Worker VM 不接觸 GitHub(無 github_url field in worker payload)
--   * 新 mirrors table:登錄 Workship 鏡像的 GitHub repos
--   * 新狀態 waiting-to-publish / publishing / publish-failed

CREATE TABLE IF NOT EXISTS mirrors (
    name             TEXT PRIMARY KEY,
    github_url       TEXT NOT NULL,
    local_path       TEXT NOT NULL,
    default_branch   TEXT DEFAULT 'main',
    last_fetched_at  INTEGER
);

-- Drop the seeded github_pat if it exists; Workship must not persist it.
DELETE FROM settings WHERE key = 'github_pat';

-- Seed github_owner (who 擁有 publish 用的 GitHub org / user)
INSERT OR IGNORE INTO settings (key, value) VALUES
    ('github_owner', '');
