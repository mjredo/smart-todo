-- SharePoint sync: Smart To Do writes each project's task list and Contact Log itself,
-- replacing the To Do-triggered Power Automate flows.

-- One row per Smart To Do list that is linked to a project site.
CREATE TABLE sp_sites (
  list_id       TEXT PRIMARY KEY,
  label         TEXT NOT NULL,            -- short name shown on task pills, e.g. "627"
  site_url      TEXT NOT NULL,            -- https://<tenant>.sharepoint.com/sites/627
  task_list     TEXT NOT NULL,            -- display name of the task list, e.g. "Task List"
  log_list      TEXT,                     -- display name of the Contact Log list (NULL = don't write notes)
  site_id       TEXT,                     -- resolved by "Check"
  task_list_id  TEXT,
  log_list_id   TEXT,
  fields        TEXT NOT NULL DEFAULT '{}',   -- task column mapping (JSON)
  log_fields    TEXT NOT NULL DEFAULT '{}',   -- Contact Log column mapping (JSON)
  on_complete   TEXT NOT NULL DEFAULT 'mark', -- mark | delete
  on_delete     TEXT NOT NULL DEFAULT 'delete', -- delete | mark
  match_by      TEXT NOT NULL DEFAULT 'todoId', -- how existing items are found at link time: todoId | title | none
  notes_from    INTEGER,                  -- epoch ms: only note entries at/after this go to Contact Log
  enabled       INTEGER NOT NULL DEFAULT 0,
  link_state    TEXT NOT NULL DEFAULT 'pending', -- pending | running | done
  link_next     TEXT,                     -- Graph nextLink while linking existing items
  updated_at    TEXT NOT NULL
);

-- Each task's SharePoint item, and a hash of what was last written.
CREATE TABLE sp_items (
  task_id    TEXT PRIMARY KEY,
  list_id    TEXT NOT NULL,               -- the Smart To Do list (site) it lives on
  item_id    TEXT NOT NULL,               -- SharePoint item ID (the "task 392" number)
  hash       TEXT,
  state      TEXT NOT NULL DEFAULT 'open',  -- open | marked (completed/cancelled kept in SharePoint)
  synced_at  TEXT
);
CREATE INDEX sp_items_list ON sp_items(list_id, item_id);

-- Each note entry's Contact Log row.
CREATE TABLE sp_log_rows (
  key        TEXT PRIMARY KEY,            -- <taskId>|<stamp>|<n>  (stable when entries are added or edited)
  task_id    TEXT NOT NULL,
  list_id    TEXT NOT NULL,
  item_id    TEXT NOT NULL,
  hash       TEXT,
  synced_at  TEXT
);
CREATE INDEX sp_log_task ON sp_log_rows(task_id);

-- Work queue: a task that changed and needs SharePoint brought up to date.
CREATE TABLE sp_dirty (
  task_id    TEXT PRIMARY KEY,
  at         INTEGER NOT NULL,            -- ms of the latest change (a row is cleared only if unchanged since)
  attempts   INTEGER NOT NULL DEFAULT 0,
  next_try   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
CREATE INDEX sp_dirty_next ON sp_dirty(next_try);

-- Small key/value state (cached Graph token).
CREATE TABLE sp_state (
  name  TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
