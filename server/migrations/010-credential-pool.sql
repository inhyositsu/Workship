-- Per-CT credential pool — replace the single-file Claude OAuth broker
-- (server/credentials.js) with N independent slots, one handed out to
-- each running CT. Root cause for this schema: Anthropic OAuth
-- refreshToken is single-use. Concurrent CTs sharing one credential file
-- race each other on rotate → one wins, the loser's refreshToken is
-- already consumed → 401.
--
-- Slot lifecycle:
--   empty        → admin hasn't uploaded a credentials JSON yet
--   idle         → credentials present, free to hand out
--   in-use       → currently loaned to a task (task_id non-null)
--   dead         → known broken (admin-marked, or later automatic)
--
-- Allocation is dispatcher-driven: processQueue picks a queued task and
-- does an atomic checkout (SELECT idle + UPDATE to in-use + task_id) in
-- one transaction before spawning the CT. CT destroy path reads the CT's
-- current .credentials.json back into the slot and flips status→idle.

CREATE TABLE credential_slots (
  id INTEGER PRIMARY KEY,               -- 1..10 (sparse OK; UI just counts)
  status TEXT NOT NULL DEFAULT 'empty', -- 'empty' | 'idle' | 'in-use' | 'dead'
  task_id TEXT,                         -- non-null iff status='in-use'
  credentials_json TEXT,                -- full raw JSON string; NULL when empty
  expires_at INTEGER,                   -- cached claudeAiOauth.expiresAt (ms)
  last_used_at INTEGER,                 -- updated at checkout time (s)
  last_rotated_at INTEGER,              -- updated when checkin writes new cred (s)
  note TEXT,                            -- human-readable reason when dead
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE SET NULL
);

-- A single task can only hold one slot at a time. Also a slot can only be
-- owned by one task at a time (enforced by the checkout transaction), but
-- this unique index catches any stray doubled assignment.
CREATE UNIQUE INDEX credential_slots_task_id_uniq
  ON credential_slots(task_id) WHERE task_id IS NOT NULL;

-- Pre-seed 10 empty slots. User fills them via /credentials UI one by one.
INSERT INTO credential_slots (id, status, created_at, updated_at)
SELECT n, 'empty', strftime('%s','now'), strftime('%s','now')
FROM (SELECT 1 AS n UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5
      UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9 UNION SELECT 10);
