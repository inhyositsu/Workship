-- v0.8 worker API:worker callback 帶 branches(還沒 publish)+ summary +
-- findings;之後 publish 時才填 pr_url。
--
-- Changes:
--   * tasks:新增 summary_md / findings_json(儲 /complete callback 內容)
--   * task_prs:重建 schema,加 feature_branch / commits,讓 pr_url 可 NULL
--     (pushed-to-mirror 階段還沒有 PR URL)

-- 1. tasks 加新欄位
ALTER TABLE tasks ADD COLUMN summary_md TEXT;
ALTER TABLE tasks ADD COLUMN findings_json TEXT;

-- 2. task_prs 重建(SQLite 不支援 ALTER COLUMN;用新表 → copy → 改名)
CREATE TABLE task_prs_new (
    task_id         TEXT    NOT NULL,
    repo            TEXT    NOT NULL,
    feature_branch  TEXT    NOT NULL,
    commits         INTEGER,
    pr_url          TEXT,                   -- null 直到 publish 成功
    pr_state        TEXT    NOT NULL,       -- pushed / published / merged / closed
    PRIMARY KEY (task_id, repo),
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

-- 舊資料搬過來(pr_url NOT NULL → 先用 placeholder,實務上還沒 task 跑過)
INSERT INTO task_prs_new (task_id, repo, feature_branch, commits, pr_url, pr_state)
SELECT task_id, repo, '' AS feature_branch, NULL AS commits, pr_url, pr_state
FROM task_prs;

DROP TABLE task_prs;
ALTER TABLE task_prs_new RENAME TO task_prs;
