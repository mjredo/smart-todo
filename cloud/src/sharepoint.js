/* SharePoint sync. Replaces the three To Do-triggered Power Automate flows per property
 * ({prop}new, {prop}update, {prop}_DeleteTask) and the OneNote daily page.
 *
 * Every change to a task drops its id into sp_dirty (see markDirtyStmt, called from the
 * task API). A cron pass then brings SharePoint up to date for those tasks:
 *
 *   task created   → new item in that project site's task list (its item ID is the "task 392" number)
 *   task changed   → the item's mapped columns are updated
 *   task completed → item marked Completed (or deleted, per site)
 *   task deleted   → item deleted (or marked, per site)
 *   note entries   → one Contact Log row each; edits update the row, removed entries remove it
 *
 * And back the other way, so SharePoint works as a fallback when the app is down
 * (pullPass, every pass, only changes made by people — never this app's own writes):
 *   item edited       → title, due date, status (done / reopened), waiting on, follow up copied to the task;
 *                       text added at the top of Description becomes a new note entry
 *   item added        → a new task in that list (items created after sync was turned on)
 *   Contact Log row   → a note entry on the task named by its task number; not sent back again
 *
 * It compares what SharePoint should hold with a hash of what was last written, so a
 * retry never writes twice and a failure simply leaves the task queued with a back-off.
 * Graph is called with the app's own identity (client credentials) and the
 * Sites.Selected permission, which only reaches the sites granted to it.
 */
import { json, httpErr, nowIso, sha256b64u, batchAll, newId } from "./util.js";
import { parseNoteLog, prependEntry, notesStmts, stampMs, tz } from "./notes.js";
import { normalise, insertTaskStmt, updateTaskStmt, eventStmt } from "./todo.js";

const GRAPH = (env) => (env.GRAPH_BASE || "https://graph.microsoft.com/v1.0").replace(/\/$/, "");
const LOGIN = (env) => (env.LOGIN_BASE || "https://login.microsoftonline.com").replace(/\/$/, "");
const PER_PASS = 10;        // tasks per pass
const MAX_CALLS = 30;       // Graph requests per pass (free plan: 50 subrequests per invocation)

export const configured = (env) => !!(env.TENANT_ID && env.CLIENT_ID && env.CLIENT_SECRET);

/* ---------------- queue ---------------- */

/* Statement that queues a task for sync. Cheap no-op while no site is enabled. */
export function markDirtyStmt(env, taskId) {
  return env.DB.prepare(`INSERT INTO sp_dirty(task_id,at) SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM sp_sites WHERE enabled=1)
    ON CONFLICT(task_id) DO UPDATE SET at=excluded.at, attempts=0, next_try=0, last_error=NULL`).bind(taskId, Date.now());
}
export function markListDirtyStmt(env, listId) {
  return env.DB.prepare(`INSERT INTO sp_dirty(task_id,at) SELECT id, ?2 FROM tasks WHERE list_id=?1 AND EXISTS (SELECT 1 FROM sp_sites WHERE enabled=1)
    ON CONFLICT(task_id) DO UPDATE SET at=excluded.at, attempts=0, next_try=0, last_error=NULL`).bind(listId, Date.now());
}

/* ---------------- Graph ---------------- */

async function appToken(env) {
  const row = await env.DB.prepare("SELECT value FROM sp_state WHERE name='token'").first();
  if (row) {
    const t = JSON.parse(row.value);
    if (t.exp > Date.now() + 120_000) return t.v;
  }
  const r = await fetch(`${LOGIN(env)}/${env.TENANT_ID}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.CLIENT_ID,
      client_secret: String(env.CLIENT_SECRET || "").trim(),
      scope: "https://graph.microsoft.com/.default",
      grant_type: "client_credentials",
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw httpErr(502, "Microsoft sign-in for SharePoint failed: " + (j.error_description || j.error || r.status));
  await env.DB.prepare("INSERT OR REPLACE INTO sp_state(name,value) VALUES('token',?)").bind(JSON.stringify({ v: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 })).run();
  return j.access_token;
}

async function graph(env, tok, path, opts = {}) {
  const r = await fetch(path.startsWith("http") ? path : GRAPH(env) + path, {
    method: opts.method || "GET",
    headers: { authorization: "Bearer " + tok, "content-type": "application/json", accept: "application/json", ...(opts.headers || {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await r.text();
  let j = null;
  try { j = text ? JSON.parse(text) : null; } catch (_) {}
  if (r.status === 401) await env.DB.prepare("DELETE FROM sp_state WHERE name='token'").run(); // fetch a fresh one next time
  if (!r.ok) throw httpErr(r.status === 404 ? 404 : 502, `SharePoint ${r.status}: ${(j && j.error && j.error.message) || text.slice(0, 200)}`);
  return j;
}

/* Up to 20 requests in one call (counts as one subrequest). Returns [{status, body}] in order. */
async function graphBatch(env, tok, reqs) {
  const out = [];
  for (let i = 0; i < reqs.length; i += 20) {
    const chunk = reqs.slice(i, i + 20);
    const j = await graph(env, tok, "/$batch", {
      method: "POST",
      body: { requests: chunk.map((q, k) => ({ id: String(k), method: q.method, url: q.url, headers: { "content-type": "application/json", ...(q.headers || {}) }, ...(q.body !== undefined ? { body: q.body } : {}) })) },
    });
    const by = {};
    for (const r of (j && j.responses) || []) by[r.id] = r;
    chunk.forEach((_, k) => out.push(by[String(k)] || { status: 599, body: { error: { message: "no response in batch" } } }));
  }
  return out;
}
const errText = (r) => `SharePoint ${r.status}: ${(r.body && r.body.error && r.body.error.message) || "error"}`;

/* ---------------- column mapping ---------------- */

const TASK_KEYS = {
  title: ["Title"],
  due: ["DueDate", "Due Date", "Due", "TaskDueDate"],
  status: ["Status", "TaskStatus"],
  completed: ["CompletedDate", "DateCompleted", "Completed Date", "Completed On", "CompletionDate"],
  waitingOn: ["WaitingOn", "Waiting On"],
  followUp: ["FollowUp", "Follow Up", "FollowUpDate"],
  fullNotes: ["Description", "TaskNotes", "Task Notes", "Body"],   // the whole note log, newest first (what the old flows wrote)
  lastNote: ["LastNote", "Last Note", "LatestNote", "Notes"],
  smartTodoId: ["SmartTodoId", "Smart To Do Id"],
  todoId: ["TodoId", "ToDoID", "To Do ID", "TodoTaskId", "TaskId"],
};
const LOG_KEYS = {
  title: ["Title"],
  date: ["Date of Entry", "DateofEntry", "Date", "EntryDate", "Entry Date", "ContactDate", "Contact Date", "LogDate", "Log Date"],
  text: ["Notes", "Note", "Comments", "Comment", "Details", "Description", "Entry", "Body"],
  taskNo: ["TaskNo", "Task No", "TaskNumber", "Task Number", "TaskID", "Task ID"],
  taskTitle: ["TaskTitle", "Task Title", "Task"],
  entryType: ["EntryType", "Entry Type", "Category", "Type"],
  person: ["Person", "Contact", "ContactName", "Contact Name", "Who"],
  place: ["Location", "Place"],
  source: ["Source"],
  smartTodoId: ["SmartTodoId", "Smart To Do Id"],
};

function colInfo(c) {
  const type = c.text ? "text" : c.choice ? "choice" : c.dateTime ? "dateTime" : c.number ? "number" : c.boolean ? "boolean" : c.personOrGroup ? "person" : c.lookup ? "lookup" : c.calculated ? "calculated" : "other";
  return { name: c.name, displayName: c.displayName, type, choices: (c.choice && c.choice.choices) || undefined, dateOnly: c.dateTime ? c.dateTime.format === "dateOnly" : undefined, multi: c.text ? !!c.text.allowMultipleLines : undefined, readOnly: !!c.readOnly, required: !!c.required };
}

/* Pick a column for each key by name or display name (writable text/choice/date/number only). */
function autoMap(cols, keys) {
  const usable = cols.filter((c) => !c.readOnly && ["text", "choice", "dateTime", "number"].includes(c.type));
  const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const map = {};
  for (const [k, names] of Object.entries(keys)) {
    for (const n of names) {
      const c = usable.find((x) => norm(x.name) === norm(n) || norm(x.displayName) === norm(n));
      if (c && !Object.values(map).includes(c.name)) { map[k] = c.name; break; }
    }
  }
  const choice = (k, re, fallback) => {
    const c = usable.find((x) => x.name === map[k]);
    if (!c) return undefined;
    if (c.type !== "choice") return fallback;
    return (c.choices || []).find((v) => re.test(v));
  };
  if (map.status) {
    map.statusOpen = choice("status", /not ?started|open|in ?progress|active|pending/i, "Open");
    map.statusDone = choice("status", /complete|done|closed|finished/i, "Completed");
    map.statusCancelled = choice("status", /cancel|deleted|void/i, undefined) || map.statusDone;
    if (!map.statusOpen || !map.statusDone) delete map.status;
  }
  if (map.entryType) {
    map.entryTypeNote = choice("entryType", /note|update|general|daily|activity|progress/i, "Note");
    map.entryTypeTime = choice("entryType", /time/i, "Time") || map.entryTypeNote;
    if (!map.entryTypeNote) delete map.entryType;
  }
  if (map.source) {
    map.sourceValue = choice("source", /smart|app|to ?do/i, "Smart To Do");
    if (!map.sourceValue) delete map.source;
  }
  for (const k of ["taskNo"]) { const c = usable.find((x) => x.name === map[k]); if (c) map[k + "Type"] = c.type; }
  const dateOnly = (k) => { const c = usable.find((x) => x.name === map[k]); return c && c.type === "dateTime" ? !!c.dateOnly : undefined; };
  for (const k of ["due", "followUp", "date", "completed"]) if (map[k]) map[k + "DateOnly"] = dateOnly(k);
  return map;
}

const ymdOf = (dt) => (dt && dt.dateTime ? String(dt.dateTime).slice(0, 10) : null);
const noonUtc = (ymd) => (ymd ? ymd + "T12:00:00Z" : null); // a calendar date that shows as that date in any US zone
const cap = (s, n) => (s == null ? null : String(s).slice(0, n));

/* A task's whole note log as plain text (To Do bodies can be HTML). */
function htmlText(h) {
  return String(h || "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h\d)>/gi, "\n").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
function noteText(data) {
  const b = data.body || {};
  return b.contentType === "html" ? htmlText(b.content) : String(b.content || "").trim();
}
const squash = (t) => String(t || "").replace(/\s+/g, " ").trim();

function stripTags(t) { return String(t || "").replace(/#\w[\w-]*/g, "").replace(/\s{2,}/g, " ").trim(); }
/* Loose title key: "1811 - Get check to Manny #bills" ≈ "1811- get check to Manny". */
const titleKey = (t) => stripTags(t).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/* Which column links an item to a task. "todoId" falls back to the title when the list
   has no To Do id column (the old flows matched by title), so turning sync on never
   re-creates tasks that are already there. */
function matchPlan(s, map) {
  if (s.match_by === "none") return { mode: "none", col: null };
  if (s.match_by === "todoId" && (map.todoId || map.smartTodoId)) return { mode: "todoId", col: map.todoId || map.smartTodoId };
  return map.title ? { mode: "title", col: map.title } : { mode: "none", col: null };
}
const isDone = (map, it) => !!(map.status && it.fields && it.fields[map.status] === map.statusDone);

/* Pair items with tasks by title: one task per item, open items first, and only when the
   title is unique among the tasks (two tasks with one title stay unmatched). */
function titleMatches(map, col, items, tasks) {
  const byKey = {};
  for (const t of tasks) (byKey[titleKey(t.title)] = byKey[titleKey(t.title)] || []).push(t);
  const used = new Set(), out = [];
  const ordered = [...items].sort((a, b) => isDone(map, a) - isDone(map, b));
  for (const it of ordered) {
    const c = byKey[titleKey(it.fields && it.fields[col])];
    if (!c || c.length !== 1 || used.has(c[0].id)) continue;
    used.add(c[0].id);
    out.push({ task: c[0], item: it });
  }
  return out;
}

/* Status: Completed when the task is done. While it's open, the item's own status
   (In Progress, Waiting on someone else, …) is left alone — it's only set to the open
   value on create, or when reopening an item this sync marked Completed. */
function taskFields(map, task, data, isCreate, reopen = false) {
  const f = {};
  const set = (k, v) => { if (map[k]) f[map[k]] = v; };
  set("title", cap(String(data.title || "").trim() || "(untitled)", 255)); // as typed, #tags included (the old flows kept them)
  set("due", noonUtc(ymdOf(data.dueDateTime)));
  if (map.status) {
    if (data.status === "completed") f[map.status] = map.statusDone;
    else if (isCreate || reopen) f[map.status] = map.statusOpen;
  }
  set("completed", data.status === "completed" && data.completedDateTime ? String(data.completedDateTime.dateTime).replace(/(\.\d+)?Z?$/, "Z") : null);
  set("waitingOn", cap(data.waitingOn || null, 255));
  set("followUp", noonUtc(data.followUp || null));
  const latest = parseNoteLog(data.body && data.body.content)[0];
  set("fullNotes", cap(noteText(data) || null, 60000));
  set("lastNote", latest ? cap((latest.stamp ? latest.stamp + (latest.who ? " · " + latest.who : "") + "\n" : "") + latest.text, 60000) : null);
  set("smartTodoId", task.id);
  if (isCreate) set("todoId", task.id);
  return f;
}

function logFields(map, site, task, data, itemId, e) {
  const f = {};
  const set = (k, v) => { if (map[k] && v != null && v !== "") f[map[k]] = v; };
  const title = String(data.title || "").trim() || "(untitled)";
  set("title", cap(map.text ? title : (e.text.split("\n")[0] || title), 255));
  if (map.date) f[map.date] = map.dateDateOnly ? new Date(e.at).toISOString().slice(0, 10) + "T12:00:00Z" : new Date(e.at).toISOString().replace(/\.\d{3}Z$/, "Z");
  set("text", e.text + (e.place && !map.place ? "\n📍 " + e.place : ""));
  if (map.taskNo) f[map.taskNo] = map.taskNoType === "number" ? Number(itemId) : String(itemId);
  set("taskTitle", cap(title, 255));
  if (map.entryType) f[map.entryType] = e.kind === "time" ? map.entryTypeTime : map.entryTypeNote;
  set("person", cap(e.who, 255));
  set("place", cap(e.place, 255));
  if (map.source) f[map.source] = map.sourceValue;
  set("smartTodoId", e.key);
  return f;
}

/* Note rows for a task, each with a key that survives new entries and edits. */
function entriesFor(noteRows, taskId) {
  const seen = {};
  return noteRows
    .filter((n) => n.task_id === taskId && n.stamp && n.at != null)
    .sort((a, b) => a.seq - b.seq)
    .map((n) => {
      const k = (seen[n.stamp] = (seen[n.stamp] || 0) + 1);
      return { key: `${taskId}|${n.stamp}|${k}`, at: n.at, who: n.who, place: n.place, kind: n.kind, text: n.text };
    });
}

/* ---------------- site setup ---------------- */

function siteOut(s) {
  return {
    listId: s.list_id, label: s.label, siteUrl: s.site_url, taskList: s.task_list, logList: s.log_list,
    resolved: !!(s.site_id && s.task_list_id), logResolved: !!s.log_list_id,
    fields: JSON.parse(s.fields || "{}"), logFields: JSON.parse(s.log_fields || "{}"),
    onComplete: s.on_complete, onDelete: s.on_delete, matchBy: s.match_by,
    notesFrom: s.notes_from ? new Date(s.notes_from).toISOString() : null,
    enabled: !!s.enabled, linkState: s.link_state, updatedAt: s.updated_at,
  };
}

async function resolveSite(env, tok, s) {
  const u = new URL(s.site_url);
  const site = await graph(env, tok, `/sites/${u.hostname}:${u.pathname.replace(/\/$/, "")}`);
  const lists = (await graph(env, tok, `/sites/${site.id}/lists?$select=id,displayName,name&$top=200`)).value || [];
  const find = (n) => n && lists.find((l) => l.displayName.toLowerCase() === n.toLowerCase() || (l.name || "").toLowerCase() === n.toLowerCase());
  const tl = find(s.task_list);
  if (!tl) throw httpErr(400, `No list called "${s.task_list}" on ${s.site_url}. Lists there: ${lists.map((l) => l.displayName).join(", ")}`);
  const ll = s.log_list ? find(s.log_list) : null;
  if (s.log_list && !ll) throw httpErr(400, `No list called "${s.log_list}" on ${s.site_url}. Lists there: ${lists.map((l) => l.displayName).join(", ")}`);
  const cols = async (lid) => ((await graph(env, tok, `/sites/${site.id}/lists/${lid}/columns?$top=300`)).value || []).map(colInfo).filter((c) => !c.name.startsWith("_"));
  const taskCols = await cols(tl.id);
  const logCols = ll ? await cols(ll.id) : [];
  return { siteId: site.id, taskListId: tl.id, logListId: ll ? ll.id : null, taskCols, logCols };
}

async function checkSite(env, listId) {
  const s = await env.DB.prepare("SELECT * FROM sp_sites WHERE list_id=?").bind(listId).first();
  if (!s) throw httpErr(404, "This list isn't linked to a site yet.");
  if (!configured(env)) throw httpErr(400, "SharePoint isn't set up on the server yet (TENANT_ID, CLIENT_ID and the CLIENT_SECRET secret).");
  const tok = await appToken(env);
  const r = await resolveSite(env, tok, s);
  const sugTask = autoMap(r.taskCols, TASK_KEYS);
  const sugLog = autoMap(r.logCols, LOG_KEYS);
  const curTask = JSON.parse(s.fields || "{}"), curLog = JSON.parse(s.log_fields || "{}");
  const fields = Object.keys(curTask).length ? curTask : sugTask;
  const logF = Object.keys(curLog).length ? curLog : sugLog;
  await env.DB.prepare("UPDATE sp_sites SET site_id=?, task_list_id=?, log_list_id=?, fields=?, log_fields=?, updated_at=? WHERE list_id=?")
    .bind(r.siteId, r.taskListId, r.logListId, JSON.stringify(fields), JSON.stringify(logF), nowIso(), listId).run();
  const after = await env.DB.prepare("SELECT * FROM sp_sites WHERE list_id=?").bind(listId).first();
  return { site: siteOut(after), taskColumns: r.taskCols, logColumns: r.logCols, suggested: { fields: sugTask, logFields: sugLog } };
}

function itemsUrl(s, map, col) {
  const sel = [...new Set([col, map.smartTodoId, map.title, map.status].filter(Boolean))].join(",");
  return `/sites/${s.site_id}/lists/${s.task_list_id}/items?$expand=fields($select=${sel})&$top=200`;
}

/* Dry run of linking: what would be linked, created, or left alone. Writes nothing. */
async function previewSite(env, listId) {
  const s = await env.DB.prepare("SELECT * FROM sp_sites WHERE list_id=?").bind(listId).first();
  if (!s) throw httpErr(404, "This list isn't linked to a site yet.");
  if (!s.site_id || !s.task_list_id) throw httpErr(400, "Run Check site first.");
  const map = JSON.parse(s.fields || "{}");
  const { mode, col } = matchPlan(s, map);
  const tok = await appToken(env);
  const items = [];
  let url = col ? itemsUrl(s, map, col) : null;
  for (let i = 0; url && i < 15; i++) { const j = await graph(env, tok, url); items.push(...(j.value || [])); url = j["@odata.nextLink"] || null; }
  const truncated = !!url;
  const tasks = (await env.DB.prepare("SELECT id,title,status FROM tasks WHERE list_id=?").bind(listId).all()).results;
  const already = (await env.DB.prepare("SELECT task_id,item_id FROM sp_items WHERE list_id=?").bind(listId).all()).results;
  const linked = new Map(already.map((r) => [r.task_id, r.item_id]));
  const linkedItems = new Set(already.map((r) => r.item_id));
  let pairs = [];
  if (mode === "todoId") {
    const byId = new Map(tasks.map((t) => [t.id, t]));
    for (const it of items) { const tid = it.fields && (it.fields[map.smartTodoId] || it.fields[col]); if (tid && byId.has(tid) && !linked.has(tid)) pairs.push({ task: byId.get(tid), item: it }); }
  } else if (mode === "title") {
    pairs = titleMatches(map, col, items.filter((it) => !linkedItems.has(String(it.id))), tasks.filter((t) => !linked.has(t.id)));
  }
  const paired = new Set([...pairs.map((p) => p.task.id), ...linked.keys()]);
  const itemTitle = (it) => (it.fields && map.title && it.fields[map.title]) || "";
  const dupKeys = {};
  for (const t of tasks) dupKeys[titleKey(t.title)] = (dupKeys[titleKey(t.title)] || 0) + 1;
  return {
    mode, spItems: items.length, truncated, alreadyLinked: linked.size,
    link: pairs.map((p) => ({ task: p.task.title, itemId: String(p.item.id), itemTitle: itemTitle(p.item), itemDone: isDone(map, p.item) })),
    create: tasks.filter((t) => t.status !== "completed" && !paired.has(t.id)).map((t) => ({ task: t.title, sameTitleTwice: dupKeys[titleKey(t.title)] > 1 })),
    skipCompleted: tasks.filter((t) => t.status === "completed" && !paired.has(t.id)).length,
    untouchedItems: items.length - pairs.length - linkedItems.size,
  };
}

/* Link existing SharePoint items to imported tasks so nothing is created twice at switch-over.
   One page per pass; when done, queue the list so every item is brought up to date. */
async function linkPage(env, tok, s) {
  const map = JSON.parse(s.fields || "{}");
  const { mode, col } = matchPlan(s, map);
  if (!col) {
    await env.DB.batch([env.DB.prepare("UPDATE sp_sites SET link_state='done', link_next=NULL WHERE list_id=?").bind(s.list_id), queueListAfterLink(env, s)]);
    return 0;
  }
  const url = s.link_next || itemsUrl(s, map, col);
  const j = await graph(env, tok, url);
  const items = j.value || [];
  const stmts = [];
  if (mode === "todoId") {
    const ids = items.map((it) => it.fields && (it.fields[map.smartTodoId] || it.fields[col])).filter(Boolean);
    const have = new Set();
    for (let i = 0; i < ids.length; i += 90) {
      const part = ids.slice(i, i + 90);
      for (const r of (await env.DB.prepare(`SELECT id FROM tasks WHERE id IN (${part.map(() => "?").join(",")})`).bind(...part).all()).results) have.add(r.id);
    }
    for (const it of items) {
      const tid = it.fields && (it.fields[map.smartTodoId] || it.fields[col]);
      if (tid && have.has(tid)) stmts.push(env.DB.prepare("INSERT OR IGNORE INTO sp_items(task_id,list_id,item_id,hash,state,synced_at) VALUES(?,?,?,NULL,?,?)").bind(tid, s.list_id, String(it.id), isDone(map, it) ? "done" : "open", nowIso()));
    }
  } else {
    const tasks = (await env.DB.prepare("SELECT id,title FROM tasks WHERE list_id=? AND id NOT IN (SELECT task_id FROM sp_items)").bind(s.list_id).all()).results;
    const linkedItems = new Set((await env.DB.prepare("SELECT item_id FROM sp_items WHERE list_id=?").bind(s.list_id).all()).results.map((r) => r.item_id));
    for (const { task, item } of titleMatches(map, col, items.filter((it) => !linkedItems.has(String(it.id))), tasks))
      stmts.push(env.DB.prepare("INSERT OR IGNORE INTO sp_items(task_id,list_id,item_id,hash,state,synced_at) VALUES(?,?,?,NULL,?,?)").bind(task.id, s.list_id, String(item.id), isDone(map, item) ? "done" : "open", nowIso()));
  }
  const next = j["@odata.nextLink"] || null;
  stmts.push(env.DB.prepare("UPDATE sp_sites SET link_state=?, link_next=? WHERE list_id=?").bind(next ? "running" : "done", next, s.list_id));
  if (!next) stmts.push(queueListAfterLink(env, s));
  await batchAll(env.DB, stmts, 80);
  return items.length;
}
/* After linking: queue linked tasks and open ones (completed tasks that never reached
   SharePoint stay out of it, as the old flows left them). */
function queueListAfterLink(env, s) {
  // ...plus items whose task was deleted or moved away while sync was paused
  return env.DB.prepare(`INSERT INTO sp_dirty(task_id,at) SELECT id, ?1 FROM (
      SELECT id FROM tasks WHERE list_id=?2 AND (status<>'completed' OR id IN (SELECT task_id FROM sp_items))
      UNION SELECT task_id FROM sp_items WHERE list_id=?2 AND task_id NOT IN (SELECT id FROM tasks WHERE list_id=?2)) WHERE 1
    ON CONFLICT(task_id) DO UPDATE SET at=excluded.at, attempts=0, next_try=0, last_error=NULL`).bind(Date.now(), s.list_id);
}

/* ---------------- SharePoint → Smart To Do (fallback edits) ----------------
 * Each pass asks every linked site for items changed since the last pass (one $batch
 * call for all sites). Changes this app made are recognised by lastModifiedBy and
 * skipped, so nothing echoes. A cursor per site (sp_state "pull:<listId>") starts at
 * the moment sync was turned on, so history before that is never pulled. */
const PULL_PAGES = 3;
const PREFER = { prefer: "HonorNonIndexedQueriesWarningMayFailRandomly" };
const isOurs = (env, it) => {
  const b = (it && it.lastModifiedBy) || {};
  return !!(b.application && String(b.application.id || "").toLowerCase() === String(env.CLIENT_ID || "").toLowerCase());
};
/* A SharePoint date (dateOnly comes back as local midnight in UTC) → YYYY-MM-DD in the owner's zone. */
function spYmd(env, v) {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d) ? null : d.toLocaleDateString("en-CA", { timeZone: tz(env) });
}
/* Changed after the cursor? The query asks for "ge" (Graph has no "gt" on fields), so the item
   at the cursor itself comes back every pass; it was handled already, so skip it. */
const modMs = (it) => Date.parse((it.fields && it.fields.Modified) || it.lastModifiedDateTime || "") || 0;
const after = (it, since) => modMs(it) > (Date.parse(since) || 0);
const isoSec = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
function pullUrl(siteId, listId, cols, since) {
  const sel = [...new Set([...cols.filter(Boolean), "Created", "Modified"])].join(",");
  return `/sites/${siteId}/lists/${listId}/items?$expand=fields($select=${sel})&$filter=${encodeURIComponent(`fields/Modified ge '${since}'`)}&$top=100`;
}

/* Rebuild the note rows the way notesStmts does, to find the Contact Log key of new entries. */
function noteRowsOf(env, taskId, data) {
  const zone = tz(env);
  return parseNoteLog(data.body && data.body.content).reverse()
    .map((e, seq) => ({ task_id: taskId, seq, at: e.stamp ? stampMs(e.stamp, zone) : null, stamp: e.stamp, who: e.who, place: e.place, kind: e.kind, text: e.text }));
}

export async function pullPass(env, tok, sites, report, budget = 10) {
  const ready = sites.filter((s) => s.link_state === "done" && s.site_id && s.task_list_id);
  if (!ready.length || budget < 1) return 0;
  const cur = Object.fromEntries((await env.DB.prepare("SELECT name,value FROM sp_state WHERE name LIKE 'pull:%'").all()).results.map((r) => [r.name.slice(5), r.value]));
  const qs = [];
  for (const s of ready) {
    const since = cur[s.list_id] || isoSec(s.notes_from || Date.now());
    const map = JSON.parse(s.fields || "{}"), lmap = JSON.parse(s.log_fields || "{}");
    qs.push({ s, kind: "task", since, map, lmap, req: { method: "GET", headers: PREFER,
      url: pullUrl(s.site_id, s.task_list_id, [map.title, map.due, map.status, map.waitingOn, map.followUp, map.fullNotes, map.smartTodoId, map.todoId], since) } });
    if (s.log_list_id && lmap.text && lmap.taskNo)
      qs.push({ s, kind: "log", since, map, lmap, req: { method: "GET", headers: PREFER,
        url: pullUrl(s.site_id, s.log_list_id, [lmap.title, lmap.text, lmap.taskNo, lmap.person, lmap.smartTodoId], since) } });
  }
  let calls = 1;
  const res = await graphBatch(env, tok, qs.map((q) => q.req));
  for (let i = 0; i < qs.length; i++) {
    const r = res[i], q = qs[i];
    if (!(r.status >= 200 && r.status < 300)) { q.failed = true; report.errors.push({ site: q.s.label, error: "reading changes: " + errText(r) }); continue; }
    q.items = (r.body && r.body.value) || [];
    let next = r.body && r.body["@odata.nextLink"];
    for (let p = 0; next && p < PULL_PAGES && calls < budget; p++) {
      const j = await graph(env, tok, next, { headers: PREFER });
      calls++;
      q.items.push(...(j.value || []));
      next = j["@odata.nextLink"] || null;
    }
    q.truncated = !!next;   // more than we could read this pass: keep the cursor, read again next pass
  }

  // Every task touched this pass, changed in memory and written once at the end.
  const touched = new Map();
  const load = async (taskId) => {
    if (touched.has(taskId)) return touched.get(taskId);
    const row = await env.DB.prepare("SELECT * FROM tasks WHERE id=?").bind(taskId).first();
    const t = row ? { row, data: JSON.parse(row.data), prevStatus: JSON.parse(row.data).status, events: [], fieldsChanged: false, notesChanged: false, newEntries: [], isNew: false } : null;
    touched.set(taskId, t);
    return t;
  };
  const stmts = [];
  const pulled = report.pulled = report.pulled || { edited: 0, created: 0, notes: 0, unmatched: 0 };

  for (const q of qs.filter((x) => x.kind === "task" && !x.failed)) {
    const { s, map } = q;
    const links = new Map((await env.DB.prepare("SELECT task_id,item_id FROM sp_items WHERE list_id=?").bind(s.list_id).all()).results.map((r) => [String(r.item_id), r.task_id]));
    for (const it of q.items) {
      if (isOurs(env, it) || !after(it, q.since)) continue;
      const f = it.fields || {};
      const taskId = links.get(String(it.id));
      if (taskId) {
        const t = await load(taskId);
        if (!t || t.row.list_id !== s.list_id) continue;      // deleted or moved in the app: the push side handles it
        const d = t.data, ch = {};
        const title = map.title && typeof f[map.title] === "string" ? f[map.title].trim() : "";
        if (title && title !== String(d.title || "").trim()) { ch.title = { from: d.title, to: title }; d.title = title; }
        if (map.due) {
          const was = ymdOf(d.dueDateTime), now = spYmd(env, f[map.due]);
          if (was !== now) { ch.due = { from: was, to: now }; if (now) d.dueDateTime = { dateTime: now + "T00:00:00.0000000", timeZone: "UTC" }; else delete d.dueDateTime; }
        }
        if (map.status && f[map.status] != null) {
          const v = f[map.status], doneThere = v === map.statusDone || v === map.statusCancelled;
          if (doneThere && d.status !== "completed") { ch.status = { from: d.status, to: "completed" }; d.status = "completed"; }
          else if (!doneThere && d.status === "completed") { ch.status = { from: "completed", to: "notStarted" }; d.status = "notStarted"; delete d.completedDateTime; }
        }
        if (map.waitingOn) {
          const now = String(f[map.waitingOn] || "").trim();
          if (now !== String(d.waitingOn || "")) { ch.waitingOn = { from: d.waitingOn || null, to: now || null }; if (now) d.waitingOn = now; else delete d.waitingOn; }
        }
        if (map.followUp) {
          const now = spYmd(env, f[map.followUp]);
          if (now !== (d.followUp || null)) { ch.followUp = { from: d.followUp || null, to: now }; if (now) d.followUp = now; else delete d.followUp; }
        }
        // Notes typed into the Description column: text added above the existing log becomes
        // a new entry; any other edit replaces the log with what's in SharePoint.
        if (map.fullNotes) {
          const there = htmlText(f[map.fullNotes]), here = noteText(d);
          if (squash(there) !== squash(here)) {
            const sq = squash(there), sh = squash(here);
            if (sh && sq.endsWith(sh)) {
              const added = there.slice(0, Math.max(0, there.length - here.length)).replace(/[\s─]+$/, "").trim() || sq.slice(0, sq.length - sh.length).replace(/[\s─]+$/, "").trim();
              if (added) { prependEntry(d, env, added, null); ch.notes = { added: added.slice(0, 200) }; }
            } else if (there) {
              d.body = { content: there, contentType: "text" };
              ch.notes = { replaced: true };
            }
            if (ch.notes) t.notesChanged = true;
          }
        }
        if (!Object.keys(ch).length) continue;
        t.fieldsChanged = true;
        t.events.push({ kind: "sharepoint-edit", detail: { item: String(it.id), changes: ch } });
        pulled.edited++;
      } else {
        // An item someone added in SharePoint (after sync began) becomes a task.
        const created = Date.parse(f.Created || "") || 0;
        if (created < (s.notes_from || 0)) continue;
        if (map.smartTodoId && f[map.smartTodoId]) continue;     // belonged to a task deleted in the app
        const title = map.title && typeof f[map.title] === "string" ? f[map.title].trim() : "";
        if (!title) continue;
        const id = newId();
        const data = { title };
        const due = map.due ? spYmd(env, f[map.due]) : null;
        if (due) data.dueDateTime = { dateTime: due + "T00:00:00.0000000", timeZone: "UTC" };
        if (map.status && (f[map.status] === map.statusDone || f[map.status] === map.statusCancelled)) data.status = "completed";
        if (map.waitingOn && f[map.waitingOn]) data.waitingOn = String(f[map.waitingOn]).trim();
        if (map.followUp && spYmd(env, f[map.followUp])) data.followUp = spYmd(env, f[map.followUp]);
        normalise(data);
        const notes = map.fullNotes ? htmlText(f[map.fullNotes]) : "";
        if (notes) data.body = { content: notes, contentType: "text" };
        const t = { row: { id, list_id: s.list_id }, data, prevStatus: data.status, events: [{ kind: "created", detail: { from: "sharepoint", item: String(it.id) } }], fieldsChanged: true, notesChanged: !!notes, newEntries: [], isNew: true, itemId: String(it.id) };
        touched.set(id, t);
        links.set(String(it.id), id);
        pulled.created++;
      }
    }
  }

  for (const q of qs.filter((x) => x.kind === "log" && !x.failed)) {
    const { s, lmap } = q;
    const known = new Set((await env.DB.prepare("SELECT item_id FROM sp_log_rows WHERE list_id=?").bind(s.list_id).all()).results.map((r) => String(r.item_id)));
    for (const it of q.items) {
      if (isOurs(env, it) || !after(it, q.since) || known.has(String(it.id))) continue;
      const f = it.fields || {};
      if ((Date.parse(f.Created || "") || 0) < (s.notes_from || 0)) continue;
      const text = String(f[lmap.text] || "").trim();
      const no = f[lmap.taskNo];
      if (!text || no == null || no === "") continue;
      const link = await env.DB.prepare("SELECT task_id FROM sp_items WHERE list_id=? AND item_id=?").bind(s.list_id, String(Math.trunc(Number(no)) || no)).first();
      if (!link) { pulled.unmatched++; continue; }
      const t = await load(link.task_id);
      if (!t || t.row.list_id !== s.list_id) { pulled.unmatched++; continue; }
      const who = lmap.person && f[lmap.person] ? String(f[lmap.person]).trim() : null;
      prependEntry(t.data, env, text, who);
      t.newEntries.push({ logItemId: String(it.id), itemNo: String(Math.trunc(Number(no)) || no), site: s, lmap });
      known.add(String(it.id));
      pulled.notes++;
    }
  }

  for (const [taskId, t] of touched) {
    if (!t || (!t.fieldsChanged && !t.newEntries.length && !t.notesChanged)) continue;
    const { row, data } = t;
    if (!t.isNew) normalise(data, t.prevStatus);
    if (t.prevStatus !== "completed" && data.status === "completed" && !t.isNew) t.events.push({ kind: "completed" });
    if (t.prevStatus === "completed" && data.status !== "completed") t.events.push({ kind: "reopened" });
    if (t.isNew) {
      stmts.push(insertTaskStmt(env, taskId, row.list_id, data));
      // linked now; the push side fills in its SmartTodoId column next
      stmts.push(env.DB.prepare("INSERT OR REPLACE INTO sp_items(task_id,list_id,item_id,hash,state,synced_at) VALUES(?,?,?,NULL,?,?)").bind(taskId, row.list_id, t.itemId, data.status === "completed" ? "done" : "open", nowIso()));
      stmts.push(markDirtyStmt(env, taskId));
    } else stmts.push(updateTaskStmt(env, taskId, row.list_id, data));
    for (const e of t.events) stmts.push(eventStmt(env, e.kind, taskId, row.list_id, data.title, { via: "sharepoint", ...(e.detail || {}) }));
    if (t.newEntries.length || t.notesChanged) stmts.push(...notesStmts(env, taskId, row.list_id, data));
    if (t.notesChanged && !t.isNew) stmts.push(markDirtyStmt(env, taskId));   // new entries go to Contact Log; Description is rewritten in the app's format
    if (t.newEntries.length) {
      // The newest entries are this pass's rows, in order: record them as already in Contact Log.
      const entries = entriesFor(noteRowsOf(env, taskId, data), taskId);
      const mine = entries.slice(-t.newEntries.length);
      for (let i = 0; i < mine.length; i++) {
        const n = t.newEntries[i], e = mine[i];
        const h = await sha256b64u(JSON.stringify(logFields(n.lmap, n.site, { id: taskId }, data, n.itemNo, e)));
        stmts.push(env.DB.prepare("INSERT OR REPLACE INTO sp_log_rows(key,task_id,list_id,item_id,hash,synced_at) VALUES(?,?,?,?,?,?)").bind(e.key, taskId, row.list_id, n.logItemId, h, nowIso()));
      }
      if (!t.isNew && !t.notesChanged) stmts.push(markDirtyStmt(env, taskId));   // its Last Note / Description columns follow
    } else if (!t.isNew && !t.notesChanged) {
      // SharePoint already holds these values: record that, so the push side doesn't rewrite them.
      const site = ready.find((x) => x.list_id === row.list_id);
      const map = JSON.parse(site.fields || "{}");
      const hash = await sha256b64u(JSON.stringify(taskFields(map, { id: taskId }, data, false)) + (data.status === "completed" ? "|done" : "|open"));
      stmts.push(env.DB.prepare("UPDATE sp_items SET hash=?, state=?, synced_at=? WHERE task_id=?").bind(hash, data.status === "completed" ? "done" : "open", nowIso(), taskId));
    }
  }

  // Move each site's cursor to the newest change it saw.
  // (Both lists of a site share one cursor; if either read failed or was cut short, it stays put.)
  const newest = {}, hold = new Set();
  for (const q of qs) {
    if (q.failed || q.truncated) { hold.add(q.s.list_id); continue; }
    let m = newest[q.s.list_id] || Date.parse(q.since) || 0;
    for (const it of q.items) m = Math.max(m, Date.parse((it.fields && it.fields.Modified) || it.lastModifiedDateTime || "") || 0);
    newest[q.s.list_id] = m;
  }
  for (const [listId, m] of Object.entries(newest)) if (m && !hold.has(listId)) stmts.push(env.DB.prepare("INSERT OR REPLACE INTO sp_state(name,value) VALUES(?,?)").bind("pull:" + listId, isoSec(m)));
  if (stmts.length) await batchAll(env.DB, stmts, 80);
  return calls;
}

/* ---------------- the sync pass ---------------- */

export async function syncPass(env, { force = false } = {}) {
  if (!configured(env)) return { skipped: "not configured" };
  const sites = (await env.DB.prepare("SELECT * FROM sp_sites WHERE enabled=1 AND site_id IS NOT NULL AND task_list_id IS NOT NULL").all()).results;
  if (!sites.length) return { skipped: "no sites enabled" };
  const now = Date.now();
  const linking = sites.filter((s) => s.link_state !== "done");

  const tok = await appToken(env);
  let calls = 1;
  const report = { tasks: 0, created: 0, updated: 0, removed: 0, logRows: 0, errors: [] };
  for (const s of linking) {
    if (calls >= MAX_CALLS) break;
    try { report.linked = (report.linked || 0) + (await linkPage(env, tok, s)); } catch (e) { report.errors.push({ site: s.label, error: e.message }); }
    calls++;
  }
  // SharePoint → app first, so this pass's push already carries what people changed there.
  try { calls += await pullPass(env, tok, sites, report, Math.min(10, MAX_CALLS - calls - 5)); }
  catch (e) { report.errors.push({ error: "reading SharePoint changes: " + (e.message || e) }); }
  const dirty = (await env.DB.prepare(`SELECT * FROM sp_dirty WHERE next_try<=? ORDER BY at LIMIT ${PER_PASS}`).bind(force ? Number.MAX_SAFE_INTEGER : now).all()).results;
  if (!dirty.length) return report;

  const siteBy = Object.fromEntries(sites.map((s) => [s.list_id, { ...s, map: JSON.parse(s.fields || "{}"), lmap: JSON.parse(s.log_fields || "{}") }]));
  const allSites = Object.fromEntries((await env.DB.prepare("SELECT * FROM sp_sites").all()).results.map((s) => [s.list_id, { ...s, map: JSON.parse(s.fields || "{}") }]));
  const ids = dirty.map((d) => d.task_id);
  const qs = ids.map(() => "?").join(",");
  const [tasks, items, notes, logs] = await Promise.all([
    env.DB.prepare(`SELECT id,list_id,num,status,data FROM tasks WHERE id IN (${qs})`).bind(...ids).all(),
    env.DB.prepare(`SELECT * FROM sp_items WHERE task_id IN (${qs})`).bind(...ids).all(),
    env.DB.prepare(`SELECT task_id,seq,at,stamp,who,place,kind,text FROM notes WHERE task_id IN (${qs})`).bind(...ids).all(),
    env.DB.prepare(`SELECT * FROM sp_log_rows WHERE task_id IN (${qs})`).bind(...ids).all(),
  ]);
  const taskBy = Object.fromEntries(tasks.results.map((t) => [t.id, t]));
  const itemBy = Object.fromEntries(items.results.map((r) => [r.task_id, r]));

  const writes = [];          // D1 statements to apply at the end
  const failed = {};          // taskId → error text
  const done = new Set();     // tasks fully handled this pass
  const needNotes = [];       // tasks whose Contact Log rows to reconcile (after item ids are known)
  const phase1 = [];          // {taskId, req, onOk(resp)}

  for (const d of dirty) {
    const t = taskBy[d.task_id];
    const item = itemBy[d.task_id];
    const data = t ? JSON.parse(t.data) : null;
    const site = t ? siteBy[t.list_id] : null;
    if (site && site.link_state !== "done") continue; // wait until existing items are linked
    const oldSite = item ? allSites[item.list_id] : null;
    // The item's site is paused: leave SharePoint alone until it's turned back on.
    if (item && oldSite && !oldSite.enabled) { done.add(d.task_id); continue; }

    // Leaving a site: deleted, moved to another list, or completed with on_complete=delete.
    const leaving = item && (!t || item.list_id !== t.list_id);
    const completedDelete = t && site && data.status === "completed" && site.on_complete === "delete";
    if (item && (leaving || completedDelete)) {
      const os = oldSite && oldSite.site_id ? oldSite : null;
      const markInstead = os && (completedDelete ? false : os.on_delete === "mark") && os.map.status;
      if (!os) writes.push(env.DB.prepare("DELETE FROM sp_items WHERE task_id=?").bind(d.task_id));
      else if (markInstead) {
        if (item.state !== "marked") phase1.push({ taskId: d.task_id, req: { method: "PATCH", url: `/sites/${os.site_id}/lists/${os.task_list_id}/items/${item.item_id}/fields`, body: { [os.map.status]: os.map.statusCancelled } },
          ok: () => { writes.push(env.DB.prepare("DELETE FROM sp_items WHERE task_id=?").bind(d.task_id)); report.removed++; }, gone: () => writes.push(env.DB.prepare("DELETE FROM sp_items WHERE task_id=?").bind(d.task_id)) });
        else writes.push(env.DB.prepare("DELETE FROM sp_items WHERE task_id=?").bind(d.task_id));
      } else {
        phase1.push({ taskId: d.task_id, req: { method: "DELETE", url: `/sites/${os.site_id}/lists/${os.task_list_id}/items/${item.item_id}` },
          ok: () => { writes.push(env.DB.prepare("DELETE FROM sp_items WHERE task_id=?").bind(d.task_id)); report.removed++; }, gone: () => writes.push(env.DB.prepare("DELETE FROM sp_items WHERE task_id=?").bind(d.task_id)) });
      }
      if (!t || completedDelete || !site) { done.add(d.task_id); continue; }
    }
    if (!t || !site) { done.add(d.task_id); continue; }
    if (completedDelete) { done.add(d.task_id); continue; }

    const current = item && !leaving ? item : null;
    if (!current && data.status === "completed") {
      // never re-create history the old flows already removed; only tasks finished after sync began
      const fin = Date.parse(String((data.completedDateTime && data.completedDateTime.dateTime) || "").replace(/(\.\d+)?Z?$/, "Z")) || 0;
      if (fin < (site.notes_from || 0)) { done.add(d.task_id); continue; }
    }
    const isDoneNow = data.status === "completed";
    const fields = taskFields(site.map, t, data, !current, !!current && current.state === "done" && !isDoneNow);
    const hash = await sha256b64u(JSON.stringify(taskFields(site.map, t, data, false)) + (isDoneNow ? "|done" : "|open"));
    const stateNow = isDoneNow ? "done" : "open";
    const base = `/sites/${site.site_id}/lists/${site.task_list_id}/items`;
    if (!current) {
      phase1.push({ taskId: d.task_id, req: { method: "POST", url: base, body: { fields } },
        ok: (r) => { const id = String(r.body.id); writes.push(env.DB.prepare("INSERT OR REPLACE INTO sp_items(task_id,list_id,item_id,hash,state,synced_at) VALUES(?,?,?,?,?,?)").bind(d.task_id, t.list_id, id, hash, stateNow, nowIso())); report.created++; needNotes.push({ d, t, data, site, itemId: id }); } });
    } else if (current.hash !== hash) {
      phase1.push({ taskId: d.task_id, req: { method: "PATCH", url: `${base}/${current.item_id}/fields`, body: fields },
        ok: () => { writes.push(env.DB.prepare("UPDATE sp_items SET hash=?, state=?, synced_at=? WHERE task_id=?").bind(hash, stateNow, nowIso(), d.task_id)); report.updated++; needNotes.push({ d, t, data, site, itemId: current.item_id }); },
        gone: () => { writes.push(env.DB.prepare("DELETE FROM sp_items WHERE task_id=?").bind(d.task_id)); failed[d.task_id] = null; } }); // deleted in SharePoint: created again next pass
    } else needNotes.push({ d, t, data, site, itemId: current.item_id });
  }

  // Phase 1: task items
  const run = async (ops) => {
    const budget = Math.max(0, MAX_CALLS - calls) * 20;
    const now_ = ops.slice(0, budget), later = ops.slice(budget);
    for (const op of later) failed[op.taskId] = failed[op.taskId] || null; // not attempted; stays queued
    if (!now_.length) return;
    calls += Math.ceil(now_.length / 20);
    const res = await graphBatch(env, tok, now_.map((o) => o.req));
    res.forEach((r, i) => {
      const op = now_[i];
      if (r.status >= 200 && r.status < 300) op.ok(r);
      else if (r.status === 404 && op.gone) op.gone();
      else failed[op.taskId] = errText(r);
    });
  };
  await run(phase1);

  // Phase 2: Contact Log rows
  const logBy = {};
  for (const r of logs.results) (logBy[r.task_id] = logBy[r.task_id] || []).push(r);
  const phase2 = [];
  for (const n of needNotes) {
    if (failed[n.d.task_id] !== undefined) continue;
    const { site, t, data, itemId } = n;
    if (!site.log_list_id) continue;
    const want = entriesFor(notes.results, t.id).filter((e) => e.at >= (site.notes_from || 0));
    const have = Object.fromEntries((logBy[t.id] || []).filter((r) => r.list_id === site.list_id).map((r) => [r.key, r]));
    const lbase = `/sites/${site.site_id}/lists/${site.log_list_id}/items`;
    for (const e of want) {
      const f = logFields(site.lmap, site, t, data, itemId, e);
      const h = await sha256b64u(JSON.stringify(f));
      const ex = have[e.key];
      delete have[e.key];
      if (!ex) phase2.push({ taskId: t.id, req: { method: "POST", url: lbase, body: { fields: f } },
        ok: (r) => { writes.push(env.DB.prepare("INSERT OR REPLACE INTO sp_log_rows(key,task_id,list_id,item_id,hash,synced_at) VALUES(?,?,?,?,?,?)").bind(e.key, t.id, site.list_id, String(r.body.id), h, nowIso())); report.logRows++; } });
      else if (ex.hash !== h) phase2.push({ taskId: t.id, req: { method: "PATCH", url: `${lbase}/${ex.item_id}/fields`, body: f },
        ok: () => { writes.push(env.DB.prepare("UPDATE sp_log_rows SET hash=?, synced_at=? WHERE key=?").bind(h, nowIso(), e.key)); report.logRows++; },
        gone: () => writes.push(env.DB.prepare("DELETE FROM sp_log_rows WHERE key=?").bind(e.key)) });
    }
    for (const gone of Object.values(have)) phase2.push({ taskId: t.id, req: { method: "DELETE", url: `${lbase}/${gone.item_id}` },
      ok: () => { writes.push(env.DB.prepare("DELETE FROM sp_log_rows WHERE key=?").bind(gone.key)); report.logRows++; },
      gone: () => writes.push(env.DB.prepare("DELETE FROM sp_log_rows WHERE key=?").bind(gone.key)) });
  }
  await run(phase2);

  // Settle the queue
  for (const d of dirty) {
    const t = taskBy[d.task_id];
    if (t && siteBy[t.list_id] && siteBy[t.list_id].link_state !== "done") continue;
    if (d.task_id in failed) {
      const err = failed[d.task_id];
      if (err === null) continue; // ran out of budget; next pass
      const attempts = d.attempts + 1;
      const wait = Math.min(60, 2 ** Math.min(attempts, 6)) * 60_000;
      writes.push(env.DB.prepare("UPDATE sp_dirty SET attempts=?, next_try=?, last_error=? WHERE task_id=? AND at=?").bind(attempts, Date.now() + wait, err, d.task_id, d.at));
      report.errors.push({ taskId: d.task_id, error: err });
    } else {
      writes.push(env.DB.prepare("DELETE FROM sp_dirty WHERE task_id=? AND at=?").bind(d.task_id, d.at));
      report.tasks++;
    }
  }
  if (writes.length) await batchAll(env.DB, writes, 80);
  return report;
}

/* ---------------- routes ---------------- */

const LABEL_RE = /^[A-Za-z0-9][\w .-]{0,19}$/;

export async function spRoute(path, req, env) {
  if (!path.startsWith("/api/sharepoint")) return null;
  const m = req.method;
  let p;

  if (path === "/api/sharepoint" && m === "GET") {
    const sites = (await env.DB.prepare("SELECT s.*, l.display_name list FROM sp_sites s LEFT JOIN lists l ON l.id=s.list_id ORDER BY l.position").all()).results;
    const q = await env.DB.prepare("SELECT COUNT(*) pending, SUM(last_error IS NOT NULL) failing FROM sp_dirty").first();
    const fails = (await env.DB.prepare("SELECT d.task_id taskId, t.title, d.attempts, d.next_try nextTry, d.last_error error FROM sp_dirty d LEFT JOIN tasks t ON t.id=d.task_id WHERE d.last_error IS NOT NULL ORDER BY d.at DESC LIMIT 20").all()).results;
    const counts = Object.fromEntries((await env.DB.prepare("SELECT list_id, COUNT(*) n FROM sp_items GROUP BY list_id").all()).results.map((r) => [r.list_id, r.n]));
    return json({ configured: configured(env), sites: sites.map((s) => ({ ...siteOut(s), listName: s.list, items: counts[s.list_id] || 0 })), queue: { pending: q.pending || 0, failing: q.failing || 0, errors: fails } });
  }

  // task id → "627-312"
  if (path === "/api/sharepoint/refs" && m === "GET") {
    const rows = (await env.DB.prepare("SELECT i.task_id, i.item_id, s.label FROM sp_items i JOIN sp_sites s ON s.list_id=i.list_id").all()).results;
    return json({ value: Object.fromEntries(rows.map((r) => [r.task_id, { label: r.label, itemId: r.item_id }])) });
  }

  if (path === "/api/sharepoint/run" && m === "POST") return json(await syncPass(env, { force: true }));

  if (path === "/api/sharepoint/retry" && m === "POST") {
    await env.DB.prepare("UPDATE sp_dirty SET next_try=0").run();
    return json(await syncPass(env, { force: true }));
  }

  if ((p = path.match(/^\/api\/sharepoint\/sites\/([^/]+)(\/check|\/resync|\/preview)?$/))) {
    const listId = decodeURIComponent(p[1]);
    const L = await env.DB.prepare("SELECT id, display_name FROM lists WHERE id=?").bind(listId).first();
    // unlinking works even after the list itself is gone (deleted, or replaced by an import)
    if (!L && !(!p[2] && m === "DELETE")) throw httpErr(404, "list not found");
    if (p[2] === "/check" && m === "POST") return json(await checkSite(env, listId));
    if (p[2] === "/preview" && m === "GET") return json(await previewSite(env, listId));
    if (p[2] === "/resync" && m === "POST") {
      await markListDirtyStmt(env, listId).run();
      return json({ ok: true });
    }
    if (!p[2] && m === "PUT") {
      const b = await req.json();
      const ex = await env.DB.prepare("SELECT * FROM sp_sites WHERE list_id=?").bind(listId).first();
      const v = (k, d) => (k in b ? b[k] : d);
      const siteUrl = String(v("siteUrl", ex && ex.site_url) || "").trim().replace(/\/$/, "");
      // /sites/627, or a subsite like /2412
      if (!/^https:\/\/[a-z0-9-]+\.sharepoint\.com(\/[^/?#]+)+$/i.test(siteUrl)) throw httpErr(400, "Site URL should look like https://yourcompany.sharepoint.com/sites/627");
      const label = String(v("label", (ex && ex.label) || siteUrl.split("/").pop()) || "").trim();
      if (!LABEL_RE.test(label)) throw httpErr(400, "Label: up to 20 letters, digits, spaces, dots or dashes.");
      const taskList = String(v("taskList", (ex && ex.task_list) || "Tasks") || "").trim();
      const logList = String(v("logList", ex ? ex.log_list : "Contact Log") || "").trim() || null;
      const oneOf = (k, val, opts) => { if (!opts.includes(val)) throw httpErr(400, `${k} must be ${opts.join(" or ")}`); return val; };
      const onComplete = oneOf("onComplete", v("onComplete", (ex && ex.on_complete) || "mark"), ["mark", "delete"]);
      const onDelete = oneOf("onDelete", v("onDelete", (ex && ex.on_delete) || "delete"), ["delete", "mark"]);
      const matchBy = oneOf("matchBy", v("matchBy", (ex && ex.match_by) || "todoId"), ["todoId", "title", "none"]);
      const obj = (k, cur) => { const x = v(k, cur ? JSON.parse(cur) : {}); if (!x || typeof x !== "object" || Array.isArray(x)) throw httpErr(400, k + " must be an object"); return JSON.stringify(x); };
      const fields = obj("fields", ex && ex.fields), logF = obj("logFields", ex && ex.log_fields);
      const enabled = v("enabled", ex ? !!ex.enabled : false) ? 1 : 0;
      // where things live changed → resolve again and re-link
      const moved = !ex || ex.site_url !== siteUrl || ex.task_list !== taskList || (ex.log_list || null) !== logList;
      const turningOn = enabled && !(ex && ex.enabled);
      // note stamps have minute resolution, so start at the top of this minute
      const notesFrom = turningOn && !(ex && ex.notes_from) ? Math.floor(Date.now() / 60_000) * 60_000 : ex ? ex.notes_from : null;
      await env.DB.prepare(`INSERT INTO sp_sites(list_id,label,site_url,task_list,log_list,fields,log_fields,on_complete,on_delete,match_by,notes_from,enabled,link_state,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?, 'pending', ?)
        ON CONFLICT(list_id) DO UPDATE SET label=excluded.label, site_url=excluded.site_url, task_list=excluded.task_list, log_list=excluded.log_list,
          fields=excluded.fields, log_fields=excluded.log_fields, on_complete=excluded.on_complete, on_delete=excluded.on_delete, match_by=excluded.match_by,
          notes_from=excluded.notes_from, enabled=excluded.enabled, updated_at=excluded.updated_at
          ${turningOn && !moved ? ", link_state='pending', link_next=NULL" : ""}
          ${moved ? ", site_id=NULL, task_list_id=NULL, log_list_id=NULL, link_state='pending', link_next=NULL" : ""}`)
        .bind(listId, label, siteUrl, taskList, logList, fields, logF, onComplete, onDelete, matchBy, notesFrom, enabled, nowIso()).run();
      if (moved && ex) await env.DB.prepare("DELETE FROM sp_items WHERE list_id=?").bind(listId).run();
      let check = null;
      const row = await env.DB.prepare("SELECT * FROM sp_sites WHERE list_id=?").bind(listId).first();
      if (enabled && !row.site_id) {
        try { check = await checkSite(env, listId); } catch (e) {
          await env.DB.prepare("UPDATE sp_sites SET enabled=0 WHERE list_id=?").bind(listId).run();
          throw httpErr(e.status || 502, "Couldn't reach the site, so sync stays off: " + e.message);
        }
      }
      const out = await env.DB.prepare("SELECT * FROM sp_sites WHERE list_id=?").bind(listId).first();
      return json({ site: siteOut(out), ...(check ? { taskColumns: check.taskColumns, logColumns: check.logColumns } : {}) });
    }
    if (!p[2] && m === "DELETE") {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM sp_sites WHERE list_id=?").bind(listId),
        env.DB.prepare("DELETE FROM sp_items WHERE list_id=?").bind(listId),
        env.DB.prepare("DELETE FROM sp_log_rows WHERE list_id=?").bind(listId),
      ]);
      return new Response(null, { status: 204 });
    }
  }
  return null;
}

/* "627-312" / "627 312" / "627:312" → task id, for the inbox and lookups. */
export async function taskBySpRef(env, ref) {
  const m = String(ref || "").trim().match(/^(.+?)[\s:#-]+(\d+)$/);
  if (!m) return null;
  const r = await env.DB.prepare("SELECT i.task_id FROM sp_items i JOIN sp_sites s ON s.list_id=i.list_id WHERE lower(s.label)=lower(?) AND i.item_id=?").bind(m[1].trim(), m[2]).first();
  return r ? r.task_id : null;
}
