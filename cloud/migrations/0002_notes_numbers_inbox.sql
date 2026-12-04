-- Task numbers, note entries, suggestions inbox, API tokens.

-- Short task numbers ("task 312") that people, briefings and voice can refer to.
ALTER TABLE tasks ADD COLUMN num INTEGER;
UPDATE tasks SET num = (SELECT COUNT(*) FROM tasks t2 WHERE t2.created_at < tasks.created_at OR (t2.created_at = tasks.created_at AND t2.id <= tasks.id));
CREATE UNIQUE INDEX tasks_num ON tasks(num);

-- Every note-log entry as its own row (derived from the task's note text on each save,
-- which stays the app's offline-friendly source). Feeds timelines, the daily log,
-- project pages and, later, SharePoint.
CREATE TABLE notes (
  id       TEXT PRIMARY KEY,        -- <taskId>:<seq>, seq 0 = oldest entry
  task_id  TEXT NOT NULL,
  list_id  TEXT NOT NULL,
  seq      INTEGER NOT NULL,
  at       INTEGER,                 -- epoch ms from the entry's stamp; NULL for unstamped legacy text
  stamp    TEXT,                    -- the header exactly as written
  who      TEXT,
  place    TEXT,
  kind     TEXT NOT NULL DEFAULT 'note',   -- note | time | legacy
  text     TEXT NOT NULL
);
CREATE INDEX notes_task ON notes(task_id);
CREATE INDEX notes_at   ON notes(at);
CREATE INDEX notes_list ON notes(list_id, at);

-- Proposed changes waiting for a tap: from the daily briefing, Claude, or later MCP.
CREATE TABLE suggestions (
  id         TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  source     TEXT,                  -- e.g. "briefing 2026-11-19"
  kind       TEXT NOT NULL,         -- note | task | due | complete
  task_id    TEXT,                  -- for note / due / complete
  list_id    TEXT,                  -- for task
  title      TEXT,                  -- new task title, or a short label
  text       TEXT,                  -- note text
  who        TEXT,
  due        TEXT,                  -- YYYY-MM-DD
  status     TEXT NOT NULL DEFAULT 'pending',   -- pending | accepted | dismissed
  decided_at TEXT,
  result     TEXT
);
CREATE INDEX suggestions_status ON suggestions(status, created_at);

-- Bearer tokens for automations (daily briefing, scripts, later the MCP server).
CREATE TABLE api_tokens (
  id         TEXT PRIMARY KEY,      -- sha-256 of the token
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used  TEXT
);
