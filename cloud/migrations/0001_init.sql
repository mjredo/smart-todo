-- Smart To Do Cloud — initial schema.
-- Tasks keep their full To Do-shaped JSON in `data` (title, body, dueDateTime,
-- recurrence, checklistItems, ...) so nothing from the import is lost. The other
-- columns are copies of the fields the server itself filters or sorts on.

CREATE TABLE lists (
  id           TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  position     INTEGER NOT NULL DEFAULT 0,
  data         TEXT NOT NULL DEFAULT '{}',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE tasks (
  id          TEXT PRIMARY KEY,
  list_id     TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  title       TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'notStarted',
  due_date    TEXT,                -- YYYY-MM-DD
  reminder_at INTEGER,             -- epoch ms, only while the reminder is on and the task open
  data        TEXT NOT NULL,       -- the To Do-shaped task, without id
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX tasks_list     ON tasks(list_id);
CREATE INDEX tasks_reminder ON tasks(reminder_at) WHERE reminder_at IS NOT NULL;
CREATE INDEX tasks_due      ON tasks(due_date)    WHERE status <> 'completed';

-- Links (OneDrive, Google Drive, SharePoint, any URL) and uploaded files.
CREATE TABLE attachments (
  id          TEXT PRIMARY KEY,
  task_id     TEXT NOT NULL,
  kind        TEXT NOT NULL,       -- 'link' | 'file'
  name        TEXT NOT NULL,
  url         TEXT,                -- for links
  mime        TEXT,
  size        INTEGER,
  created_at  TEXT NOT NULL
);
CREATE INDEX attachments_task ON attachments(task_id);

-- What used to be JSON files in OneDrive's app folder: focus.json, smart-lists.json,
-- time-log.json, task-order.json, sidebar.json.
CREATE TABLE prefs (
  name       TEXT PRIMARY KEY,
  content    TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- A light history of what happened to each task (created, completed, moved, deleted...).
CREATE TABLE events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      TEXT NOT NULL,
  task_id TEXT,
  list_id TEXT,
  kind    TEXT NOT NULL,
  title   TEXT,
  detail  TEXT
);
CREATE INDEX events_task ON events(task_id);
CREATE INDEX events_at   ON events(at);

-- ---------- sign-in (passkeys) ----------
CREATE TABLE credentials (
  id          TEXT PRIMARY KEY,    -- base64url credential id
  public_key  TEXT NOT NULL,       -- base64url COSE key
  counter     INTEGER NOT NULL DEFAULT 0,
  transports  TEXT,
  name        TEXT,
  created_at  TEXT NOT NULL,
  last_used   TEXT
);
CREATE TABLE sessions (
  id          TEXT PRIMARY KEY,    -- sha-256 of the cookie value
  created_at  TEXT NOT NULL,
  expires_at  INTEGER NOT NULL,
  ua          TEXT
);
CREATE TABLE challenges (
  id          TEXT PRIMARY KEY,
  challenge   TEXT NOT NULL,
  kind        TEXT NOT NULL,
  expires_at  INTEGER NOT NULL
);

-- ---------- reminder push ----------
CREATE TABLE push_subs (
  endpoint   TEXT PRIMARY KEY,
  keys       TEXT NOT NULL,
  ua         TEXT,
  added_at   INTEGER NOT NULL
);
CREATE TABLE push_fired (
  key      TEXT PRIMARY KEY,       -- taskId|reminderMs
  at       INTEGER NOT NULL
);
