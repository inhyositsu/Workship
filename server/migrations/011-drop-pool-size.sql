-- Retire the `pool_size` setting.
--
-- Migration 010 introduced the credential pool; the pool itself is the
-- natural concurrency ceiling (one idle slot = one spawnable CT). The
-- legacy `pool_size` setting, seeded at value '2' by migration 001, was
-- still being honored as an extra cap in dispatcher._processQueueImpl —
-- meaning any install with 10 filled slots was silently throttled to 2
-- concurrent tasks. Delete the row so getSetting('pool_size', '') falls
-- back to empty and the cap disappears.

DELETE FROM settings WHERE key = 'pool_size';
