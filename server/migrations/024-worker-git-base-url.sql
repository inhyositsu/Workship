-- Add configurable base URL for worker git transport.
--
-- If set (e.g. `http://192.168.1.11:9418`), task payloads will emit
-- this URL for workship_mirror_url and git_rewrites.
-- If empty, payload keeps previous behavior using workship_base_url + "/git".
INSERT OR IGNORE INTO settings (key, value) VALUES
    ('worker_git_base_url', '');
