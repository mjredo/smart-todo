/* The task API. It answers the same paths and JSON shapes the app used with Microsoft
 * Graph (/me/todo/lists/..., checklistItems, the OneDrive app-folder files), so the
 * app's data code barely changes. Everything is stored in D1.
 */
import { json, httpErr, nowIso, graphUtc, newId, dtzMs, batchAll } from "./util.js";
import { nextOccurrence } from "./recur.js";
import { deleteFilesForTasks } from "./files.js";
import { notesStmts, prependEntry } from "./notes.js";
import { markDirtyStmt, markListDirtyStmt } from "./sharepoint.js";

const PREF_NAMES = new Set(["focus.json", "smart-lists.json", "time-log.json", "task-order.json", "sidebar.json"]);
const TASK_FIELDS = ["title", "status", "importance", "body", "dueDateTime", "reminderDateTime", "isReminderOn", "recurrence",
  "completedDateTime", "startDateTime", "categories", "linkedResources", "checklistItems", "createdDateTime", "lastModifiedDateTime",
  "hasAttachments", "bodyLastModifiedDateTime",
  "waitingOn", "followUp"]; // Smart To Do additions: who it's waiting on, and when to chase (YYYY-MM-DD)

/* ---------------- row <-> JSON ---------------- */
function listOut(r) {
  return { ...JSON.parse(r.data || "{}"), id: r.id, displayName: r.display_name };
}
function taskOut(r, atts) {
  const d = JSON.parse(r.data);
  d.id = r.id;
  if (r.num != null) d.num = r.num;
  if (!Array.isArray(d.checklistItems)) d.checklistItems = [];
  d.attachments = atts || [];
  return d;
}
function attOut(a) {
  return { id: a.id, kind: a.kind, name: a.name, url: a.kind === "file" ? `/api/attachments/${a.id}/content` : a.url, mime: a.mime, size: a.size, createdDateTime: a.created_at };
}

/* Derived columns kept next to the JSON for the server's own queries. */
function columns(d) {
  const due = d.dueDateTime && d.dueDateTime.dateTime ? String(d.dueDateTime.dateTime).slice(0, 10) : null;
  const rem = d.status !== "completed" && d.isReminderOn && d.reminderDateTime ? dtzMs(d.reminderDateTime) : null;
  return { title: String(d.title || ""), status: d.status || "notStarted", due, rem };
}

/* Accept only To Do's task fields, drop nulls (null means "clear it", as in Graph). */
function clean(body) {
  const out = {};
  for (const k of TASK_FIELDS) if (k in body) out[k] = body[k];
  return out;
}
function merge(data, patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete data[k];
    else data[k] = v;
  }
  return data;
}

export function normalise(data, prevStatus) {
  const t = nowIso();
  if (!data.status) data.status = "notStarted";
  if (!data.importance) data.importance = "normal";
  if (!data.body) data.body = { content: "", contentType: "text" };
  if (!data.createdDateTime) data.createdDateTime = t;
  data.lastModifiedDateTime = t;
  if (data.status === "completed" && prevStatus !== "completed" && !data.completedDateTime) data.completedDateTime = { dateTime: graphUtc(), timeZone: "UTC" };
  if (data.status !== "completed") delete data.completedDateTime;
  if (Array.isArray(data.checklistItems)) {
    data.checklistItems = data.checklistItems.map((s) => ({ id: s.id || newId(), displayName: String(s.displayName || ""), isChecked: !!s.isChecked, createdDateTime: s.createdDateTime || t, ...(s.checkedDateTime ? { checkedDateTime: s.checkedDateTime } : {}) }));
  } else data.checklistItems = [];
  return data;
}

export function insertTaskStmt(env, id, listId, data) {
  const c = columns(data);
  return env.DB.prepare("INSERT INTO tasks(id,list_id,title,status,due_date,reminder_at,data,created_at,updated_at,num) VALUES(?,?,?,?,?,?,?,?,?,(SELECT COALESCE(MAX(num),0)+1 FROM tasks))")
    .bind(id, listId, c.title, c.status, c.due, c.rem, JSON.stringify(data), data.createdDateTime, data.lastModifiedDateTime);
}
export function updateTaskStmt(env, id, listId, data) {
  const c = columns(data);
  return env.DB.prepare("UPDATE tasks SET list_id=?,title=?,status=?,due_date=?,reminder_at=?,data=?,updated_at=? WHERE id=?")
    .bind(listId, c.title, c.status, c.due, c.rem, JSON.stringify(data), data.lastModifiedDateTime, id);
}
export function eventStmt(env, kind, taskId, listId, title, detail) {
  return env.DB.prepare("INSERT INTO events(at,task_id,list_id,kind,title,detail) VALUES(?,?,?,?,?,?)")
    .bind(nowIso(), taskId, listId, kind, title || null, detail == null ? null : JSON.stringify(detail));
}

async function getTask(env, listId, taskId) {
  const r = await env.DB.prepare("SELECT * FROM tasks WHERE id=?").bind(taskId).first();
  if (!r || (listId && r.list_id !== listId)) throw httpErr(404, "task not found");
  return r;
}
async function attsFor(env, taskIds) {
  const by = {};
  if (!taskIds.length) return by;
  for (let i = 0; i < taskIds.length; i += 90) {
    const ids = taskIds.slice(i, i + 90);
    const rows = (await env.DB.prepare(`SELECT * FROM attachments WHERE task_id IN (${ids.map(() => "?").join(",")}) ORDER BY created_at`).bind(...ids).all()).results;
    for (const a of rows) (by[a.task_id] = by[a.task_id] || []).push(attOut(a));
  }
  return by;
}

/* ---------------- routes ---------------- */
export async function todoRoute(path, req, env, url) {
  const m = req.method;
  let p;

  // OneDrive app-folder files → prefs table
  if ((p = path.match(/^\/api\/me\/drive\/special\/approot:\/([^:]+):\/content$/))) {
    const name = decodeURIComponent(p[1]);
    if (!PREF_NAMES.has(name)) throw httpErr(404, "unknown file");
    if (m === "GET") {
      const r = await env.DB.prepare("SELECT content FROM prefs WHERE name=?").bind(name).first();
      if (!r) throw httpErr(404, "itemNotFound");
      return new Response(r.content, { headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    if (m === "PUT") {
      const text = await req.text();
      try { JSON.parse(text); } catch (_) { throw httpErr(400, "not JSON"); }
      await env.DB.prepare("INSERT INTO prefs(name,content,updated_at) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET content=excluded.content, updated_at=excluded.updated_at")
        .bind(name, text, nowIso()).run();
      return json({ name, size: text.length });
    }
  }

  if (path === "/api/me/todo/lists") {
    if (m === "GET") {
      const rows = (await env.DB.prepare("SELECT * FROM lists ORDER BY position, created_at").all()).results;
      return json({ value: rows.map(listOut) });
    }
    if (m === "POST") {
      const b = await req.json();
      const name = String(b.displayName || "").trim();
      if (!name) throw httpErr(400, "displayName required");
      const id = newId(), t = nowIso();
      const pos = ((await env.DB.prepare("SELECT MAX(position) p FROM lists").first()) || {}).p || 0;
      const data = { wellknownListName: "none", isOwner: true, isShared: false };
      await env.DB.prepare("INSERT INTO lists(id,display_name,position,data,created_at,updated_at) VALUES(?,?,?,?,?,?)").bind(id, name, pos + 1, JSON.stringify(data), t, t).run();
      return json({ ...data, id, displayName: name }, 201);
    }
  }

  if ((p = path.match(/^\/api\/me\/todo\/lists\/([^/]+)$/))) {
    const id = decodeURIComponent(p[1]);
    const r = await env.DB.prepare("SELECT * FROM lists WHERE id=?").bind(id).first();
    if (!r) throw httpErr(404, "list not found");
    if (m === "GET") return json(listOut(r));
    if (m === "PATCH") {
      const b = await req.json();
      const name = String(b.displayName || "").trim();
      if (!name) throw httpErr(400, "displayName required");
      await env.DB.prepare("UPDATE lists SET display_name=?, updated_at=? WHERE id=?").bind(name, nowIso(), id).run();
      return json({ ...listOut(r), displayName: name });
    }
    if (m === "DELETE") {
      const n = await env.DB.prepare("SELECT COUNT(*) n FROM tasks WHERE list_id=?").bind(id).first();
      await deleteFilesForTasks(env, "SELECT id FROM tasks WHERE list_id=?", id);
      await env.DB.batch([
        eventStmt(env, "list-deleted", null, id, r.display_name, { tasks: n.n }),
        markListDirtyStmt(env, id), // before the rows go, so SharePoint hears about each task
        env.DB.prepare("DELETE FROM attachments WHERE task_id IN (SELECT id FROM tasks WHERE list_id=?)").bind(id),
        env.DB.prepare("DELETE FROM notes WHERE list_id=?").bind(id),
        env.DB.prepare("DELETE FROM tasks WHERE list_id=?").bind(id),
        env.DB.prepare("DELETE FROM lists WHERE id=?").bind(id),
      ]);
      return new Response(null, { status: 204 });
    }
  }

  if ((p = path.match(/^\/api\/me\/todo\/lists\/([^/]+)\/tasks$/))) {
    const listId = decodeURIComponent(p[1]);
    const L = await env.DB.prepare("SELECT id FROM lists WHERE id=?").bind(listId).first();
    if (!L) throw httpErr(404, "list not found");
    if (m === "GET") {
      const rows = (await env.DB.prepare("SELECT * FROM tasks WHERE list_id=? ORDER BY created_at").bind(listId).all()).results;
      const atts = await attsFor(env, rows.map((r) => r.id));
      return json({ value: rows.map((r) => taskOut(r, atts[r.id])) });
    }
    if (m === "POST") {
      const data = normalise(clean(await req.json()));
      const id = newId();
      await env.DB.batch([insertTaskStmt(env, id, listId, data), eventStmt(env, "created", id, listId, data.title), ...notesStmts(env, id, listId, data), markDirtyStmt(env, id)]);
      const n = await env.DB.prepare("SELECT num FROM tasks WHERE id=?").bind(id).first();
      return json({ ...data, id, num: n && n.num, attachments: [] }, 201);
    }
  }

  if ((p = path.match(/^\/api\/me\/todo\/lists\/([^/]+)\/tasks\/([^/]+)$/))) {
    const listId = decodeURIComponent(p[1]), taskId = decodeURIComponent(p[2]);
    const r = await getTask(env, listId, taskId);
    if (m === "GET") return json(taskOut(r, (await attsFor(env, [taskId]))[taskId]));
    if (m === "PATCH") {
      const prev = JSON.parse(r.data);
      const patch = clean(await req.json());
      delete patch.checklistItems; // steps have their own endpoints, as in Graph
      const data = normalise(merge(JSON.parse(r.data), patch), prev.status);
      const stmts = [updateTaskStmt(env, taskId, listId, data)];
      const prevDue = prev.dueDateTime && String(prev.dueDateTime.dateTime).slice(0, 10);
      const newDue = data.dueDateTime && String(data.dueDateTime.dateTime).slice(0, 10);
      if (prev.status !== "completed" && data.status === "completed") {
        stmts.push(eventStmt(env, "completed", taskId, listId, data.title));
        const next = nextOccurrence(data, newId, nowIso(), graphUtc);
        if (next) {
          const nid = newId();
          delete data.recurrence; // the series continues on the new copy, as in To Do
          stmts[0] = updateTaskStmt(env, taskId, listId, data);
          stmts.push(insertTaskStmt(env, nid, listId, next), eventStmt(env, "repeated", nid, listId, next.title, { from: taskId }), ...notesStmts(env, nid, listId, next), markDirtyStmt(env, nid));
        }
      } else if (prev.status === "completed" && data.status !== "completed") {
        stmts.push(eventStmt(env, "reopened", taskId, listId, data.title));
      }
      if ((prevDue || null) !== (newDue || null)) stmts.push(eventStmt(env, "due", taskId, listId, data.title, { from: prevDue || null, to: newDue || null }));
      if ((prev.waitingOn || "") !== (data.waitingOn || "") || (prev.followUp || "") !== (data.followUp || ""))
        stmts.push(eventStmt(env, "waiting", taskId, listId, data.title, { who: data.waitingOn || null, followUp: data.followUp || null }));
      if (JSON.stringify(prev.body || null) !== JSON.stringify(data.body || null)) stmts.push(...notesStmts(env, taskId, listId, data));
      stmts.push(markDirtyStmt(env, taskId));
      await env.DB.batch(stmts);
      const out = { ...data, id: taskId, num: r.num };
      delete out.checklistItems; // Graph's PATCH reply has no steps; the app keeps its own copy
      return json(out);
    }
    if (m === "DELETE") {
      const d = JSON.parse(r.data);
      await deleteFilesForTasks(env, "?", taskId);
      await env.DB.batch([
        eventStmt(env, "deleted", taskId, listId, d.title, { snapshot: d }),
        env.DB.prepare("DELETE FROM notes WHERE task_id=?").bind(taskId),
        env.DB.prepare("DELETE FROM tasks WHERE id=?").bind(taskId),
        env.DB.prepare("DELETE FROM attachments WHERE task_id=?").bind(taskId),
        markDirtyStmt(env, taskId),
      ]);
      return new Response(null, { status: 204 });
    }
  }

  // steps (checklistItems)
  if ((p = path.match(/^\/api\/me\/todo\/lists\/([^/]+)\/tasks\/([^/]+)\/checklistItems(?:\/([^/]+))?$/))) {
    const listId = decodeURIComponent(p[1]), taskId = decodeURIComponent(p[2]), stepId = p[3] && decodeURIComponent(p[3]);
    const r = await getTask(env, listId, taskId);
    const data = JSON.parse(r.data);
    const steps = Array.isArray(data.checklistItems) ? data.checklistItems : [];
    if (!stepId && m === "GET") return json({ value: steps });
    if (!stepId && m === "POST") {
      const b = await req.json();
      const s = { id: newId(), displayName: String(b.displayName || ""), isChecked: !!b.isChecked, createdDateTime: nowIso() };
      steps.push(s);
      data.checklistItems = steps;
      data.lastModifiedDateTime = nowIso();
      await updateTaskStmt(env, taskId, listId, data).run();
      return json(s, 201);
    }
    const i = steps.findIndex((s) => s.id === stepId);
    if (i < 0) throw httpErr(404, "step not found");
    if (m === "PATCH") {
      const b = await req.json();
      if ("displayName" in b) steps[i].displayName = String(b.displayName || "");
      if ("isChecked" in b) {
        steps[i].isChecked = !!b.isChecked;
        if (steps[i].isChecked) steps[i].checkedDateTime = graphUtc() + "Z"; else delete steps[i].checkedDateTime;
      }
    } else if (m === "DELETE") steps.splice(i, 1);
    else throw httpErr(405, "method not allowed");
    data.checklistItems = steps;
    data.lastModifiedDateTime = nowIso();
    await updateTaskStmt(env, taskId, listId, data).run();
    return m === "DELETE" ? new Response(null, { status: 204 }) : json(steps[i]);
  }

  // Real move: keeps the id, notes, steps, attachments, history and focus-list membership.
  if ((p = path.match(/^\/api\/tasks\/([^/]+)\/move$/)) && m === "POST") {
    const taskId = decodeURIComponent(p[1]);
    const { listId } = await req.json();
    const r = await getTask(env, null, taskId);
    const L = await env.DB.prepare("SELECT id FROM lists WHERE id=?").bind(String(listId || "")).first();
    if (!L) throw httpErr(404, "list not found");
    const data = JSON.parse(r.data);
    data.lastModifiedDateTime = nowIso();
    await env.DB.batch([updateTaskStmt(env, taskId, listId, data), eventStmt(env, "moved", taskId, listId, data.title, { from: r.list_id }),
      env.DB.prepare("UPDATE notes SET list_id=? WHERE task_id=?").bind(listId, taskId), markDirtyStmt(env, taskId)]);
    return json({ ...taskOut({ ...r, data: JSON.stringify(data) }), _listId: listId });
  }

  // Look a task up by its short number ("task 312").
  if ((p = path.match(/^\/api\/tasks\/by-num\/(\d+)$/)) && m === "GET") {
    const r = await env.DB.prepare("SELECT * FROM tasks WHERE num=?").bind(+p[1]).first();
    if (!r) throw httpErr(404, "no task with that number");
    return json({ ...taskOut(r, (await attsFor(env, [r.id]))[r.id]), listId: r.list_id });
  }

  // Add one note entry server-side (automations, accepted suggestions). The app itself
  // still edits the log directly so it keeps working offline.
  if ((p = path.match(/^\/api\/tasks\/([^/]+)\/notes$/)) && m === "POST") {
    const taskId = decodeURIComponent(p[1]);
    const b = await req.json();
    if (!String(b.text || "").trim()) throw httpErr(400, "text required");
    const r = await getTask(env, null, taskId);
    const data = prependEntry(JSON.parse(r.data), env, b.text, b.who);
    data.lastModifiedDateTime = nowIso();
    await env.DB.batch([updateTaskStmt(env, taskId, r.list_id, data), ...notesStmts(env, taskId, r.list_id, data), markDirtyStmt(env, taskId)]);
    return json({ ok: true, body: data.body }, 201);
  }

  if ((p = path.match(/^\/api\/tasks\/([^/]+)\/history$/)) && m === "GET") {
    const rows = (await env.DB.prepare("SELECT at,kind,list_id,title,detail FROM events WHERE task_id=? ORDER BY id DESC LIMIT 200").bind(decodeURIComponent(p[1])).all()).results;
    return json({ value: rows.map((e) => { const d = e.detail ? JSON.parse(e.detail) : null; if (d) delete d.snapshot; return { ...e, detail: d }; }) });
  }

  if (path === "/api/export" && m === "GET") return json(await exportAll(env), 200, { "content-disposition": `attachment; filename="smart-todo-backup-${new Date().toISOString().slice(0, 10)}.json"` });
  if (path === "/api/import" && m === "POST") return json(await importAll(env, await req.json(), url.searchParams.get("mode") || "replace"));

  return null;
}

/* ---------------- backup / import ---------------- */
export async function exportAll(env) {
  const lists = (await env.DB.prepare("SELECT * FROM lists ORDER BY position, created_at").all()).results;
  const tasks = (await env.DB.prepare("SELECT * FROM tasks").all()).results;
  const atts = (await env.DB.prepare("SELECT * FROM attachments").all()).results;
  const prefs = (await env.DB.prepare("SELECT name,content FROM prefs").all()).results;
  const attBy = {};
  for (const a of atts) (attBy[a.task_id] = attBy[a.task_id] || []).push(attOut(a));
  return {
    format: "smart-todo-backup",
    version: 1,
    exportedAt: nowIso(),
    lists: lists.map((L) => ({ ...listOut(L), tasks: tasks.filter((t) => t.list_id === L.id).map((t) => taskOut(t, attBy[t.id])) })),
    prefs: Object.fromEntries(prefs.map((p) => [p.name, p.content])),
  };
}

/* Accepts the To Do export the old app downloads, or a backup from /api/export.
   mode=replace wipes lists, tasks and prefs first (attachments are kept: task ids
   survive the trip, so they still line up). IDs are preserved so focus lists, the
   time log and manual order keep pointing at the right tasks. */
export async function importAll(env, dump, mode) {
  if (!dump || !Array.isArray(dump.lists)) throw httpErr(400, "Not a Smart To Do export (no lists).");
  const stmts = [];
  if (mode === "replace") stmts.push(env.DB.prepare("DELETE FROM notes"), env.DB.prepare("DELETE FROM tasks"), env.DB.prepare("DELETE FROM lists"), env.DB.prepare("DELETE FROM prefs"));
  const t = nowIso();
  let nTasks = 0;
  dump.lists.forEach((L, i) => {
    const meta = { wellknownListName: L.wellknownListName || "none", isOwner: L.isOwner !== false, isShared: !!L.isShared };
    stmts.push(env.DB.prepare("INSERT OR REPLACE INTO lists(id,display_name,position,data,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .bind(L.id, String(L.displayName || "Untitled"), i, JSON.stringify(meta), t, t));
    for (const raw of L.tasks || []) {
      const created = raw.createdDateTime || t;
      const data = normalise({ ...clean(raw), createdDateTime: created }, raw.status);
      if (raw.lastModifiedDateTime) data.lastModifiedDateTime = raw.lastModifiedDateTime;
      if (raw.completedDateTime) data.completedDateTime = raw.completedDateTime;
      // keep a backup's task numbers; new imports are numbered oldest-first after the import
      stmts.push(env.DB.prepare("INSERT OR REPLACE INTO tasks(id,list_id,title,status,due_date,reminder_at,data,created_at,updated_at,num) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .bind(raw.id, L.id, ...Object.values(columns(data)), JSON.stringify(data), data.createdDateTime, data.lastModifiedDateTime, Number.isInteger(raw.num) ? raw.num : null),
        ...notesStmts(env, raw.id, L.id, data));
      nTasks++;
    }
  });
  for (const [name, content] of Object.entries(dump.prefs || {})) {
    if (!PREF_NAMES.has(name) || content == null) continue;
    const text = typeof content === "string" ? content : JSON.stringify(content);
    stmts.push(env.DB.prepare("INSERT OR REPLACE INTO prefs(name,content,updated_at) VALUES(?,?,?)").bind(name, text, t));
  }
  stmts.push(env.DB.prepare("INSERT INTO events(at,kind,detail) VALUES(?,?,?)").bind(t, "import", JSON.stringify({ mode, lists: dump.lists.length, tasks: nTasks, source: dump.format || "todo-export" })));
  // An import never deletes anything in SharePoint: links to tasks or lists that aren't in
  // the imported data are dropped (the items stay as they are), not treated as deletions.
  stmts.push(
    env.DB.prepare("DELETE FROM sp_items WHERE task_id NOT IN (SELECT id FROM tasks) OR list_id NOT IN (SELECT id FROM lists)"),
    env.DB.prepare("DELETE FROM sp_dirty WHERE task_id NOT IN (SELECT id FROM tasks)"),
    env.DB.prepare("DELETE FROM sp_log_rows WHERE list_id NOT IN (SELECT id FROM lists)"),
    env.DB.prepare("DELETE FROM sp_sites WHERE list_id NOT IN (SELECT id FROM lists)"),
  );
  await batchAll(env.DB, stmts, 80);
  // number any task that came in without one, oldest first, after the highest existing number
  const mx = ((await env.DB.prepare("SELECT COALESCE(MAX(num),0) m FROM tasks").first()) || {}).m || 0;
  await env.DB.prepare(`INSERT INTO sp_dirty(task_id,at) SELECT id, ? FROM tasks WHERE EXISTS (SELECT 1 FROM sp_sites WHERE enabled=1)
    ON CONFLICT(task_id) DO UPDATE SET at=excluded.at, attempts=0, next_try=0, last_error=NULL`).bind(Date.now()).run();
  await env.DB.prepare("UPDATE tasks SET num = ? + r.rn FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, id) rn FROM tasks WHERE num IS NULL) r WHERE tasks.id = r.id").bind(mx).run();
  return { ok: true, lists: dump.lists.length, tasks: nTasks, prefs: Object.keys(dump.prefs || {}).length };
}
