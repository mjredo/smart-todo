/* Suggestions inbox: proposed changes (from the daily briefing, Claude, later MCP) that
 * wait for one tap to accept or dismiss. Nothing touches a task until you accept.
 *
 *   POST /api/suggestions          {source, items:[{kind, taskNum|spRef|taskId, listName|listId, title, text, who, due}]}
 *   GET  /api/suggestions          pending ones (?status=all for everything recent)
 *   POST /api/suggestions/:id/accept   optional overrides {title,text,who,due,listId,taskId}
 *   POST /api/suggestions/:id/dismiss
 *
 * kind: note (add a note entry) · task (new task) · due (move the due date) · complete
 */
import { json, httpErr, nowIso, newId } from "./util.js";
import { todoRoute } from "./todo.js";
import { taskBySpRef } from "./sharepoint.js";

const KINDS = new Set(["note", "task", "due", "complete"]);

async function resolveTask(env, it) {
  if (it.taskId) return (await env.DB.prepare("SELECT id FROM tasks WHERE id=?").bind(String(it.taskId)).first()) ? String(it.taskId) : null;
  // "627-312": SharePoint task 312 on the 627 site, as the briefing writes it
  if (it.spRef) return taskBySpRef(env, it.spRef);
  if (it.taskNum != null && /\D/.test(String(it.taskNum).trim())) return taskBySpRef(env, it.taskNum);
  if (it.taskNum != null) {
    const r = await env.DB.prepare("SELECT id FROM tasks WHERE num=?").bind(+it.taskNum).first();
    return r ? r.id : null;
  }
  return null;
}
async function resolveList(env, it) {
  if (it.listId) return String(it.listId);
  if (!it.listName) return null;
  const name = String(it.listName).toLowerCase().trim();
  const lists = (await env.DB.prepare("SELECT id,display_name FROM lists").all()).results;
  const exact = lists.find((l) => l.display_name.toLowerCase() === name);
  if (exact) return exact.id;
  const part = lists.filter((l) => l.display_name.toLowerCase().includes(name) || name.includes(l.display_name.toLowerCase()));
  return part.length === 1 ? part[0].id : null;
}

/* Call the task API internally so accepted suggestions behave exactly like app edits. */
async function inner(env, method, path, body) {
  const req = new Request("https://local" + path, { method, headers: { "content-type": "application/json" }, body: body == null ? undefined : JSON.stringify(body) });
  const url = new URL(req.url);
  const r = await todoRoute(url.pathname, req, env, url);
  if (!r) throw httpErr(500, "internal route missing: " + path);
  return r.status === 204 ? null : r.json();
}

export async function inboxRoute(path, req, env, url) {
  const m = req.method;
  let p;
  if (path === "/api/suggestions" && m === "GET") {
    const all = url.searchParams.get("status") === "all";
    const rows = (await env.DB.prepare(`SELECT s.*, t.title task_title, t.num task_num, t.status task_status, l.display_name list_name
      FROM suggestions s LEFT JOIN tasks t ON t.id=s.task_id LEFT JOIN lists l ON l.id=COALESCE(s.list_id,t.list_id)
      ${all ? "WHERE s.created_at>=?" : "WHERE s.status='pending' AND ?=?"} ORDER BY s.created_at DESC LIMIT 200`)
      .bind(...(all ? [new Date(Date.now() - 30 * 864e5).toISOString()] : [1, 1])).all()).results;
    return json({ value: rows });
  }
  if (path === "/api/suggestions" && m === "POST") {
    const b = await req.json();
    const items = Array.isArray(b.items) ? b.items : [b];
    if (items.length > 100) throw httpErr(400, "100 suggestions at most per call");
    const out = [], stmts = [];
    for (const it of items) {
      const kind = String(it.kind || "");
      if (!KINDS.has(kind)) { out.push({ error: "unknown kind " + kind }); continue; }
      const taskId = kind === "task" ? null : await resolveTask(env, it);
      if (kind !== "task" && !taskId) { out.push({ error: "task not found", taskNum: it.taskNum ?? null }); continue; }
      const listId = kind === "task" ? await resolveList(env, it) : null;
      if (kind === "task" && !String(it.title || "").trim()) { out.push({ error: "title required" }); continue; }
      if (kind === "note" && !String(it.text || "").trim()) { out.push({ error: "text required" }); continue; }
      const id = newId();
      stmts.push(env.DB.prepare("INSERT INTO suggestions(id,created_at,source,kind,task_id,list_id,title,text,who,due) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .bind(id, nowIso(), String(b.source || it.source || "").slice(0, 80) || null, kind, taskId, listId,
          it.title ? String(it.title).slice(0, 300) : null, it.text ? String(it.text).slice(0, 4000) : null,
          it.who ? String(it.who).slice(0, 80) : null, /^\d{4}-\d{2}-\d{2}$/.test(it.due || "") ? it.due : null));
      out.push({ id, kind });
    }
    if (stmts.length) await env.DB.batch(stmts);
    return json({ value: out }, 201);
  }
  if ((p = path.match(/^\/api\/suggestions\/([^/]+)\/(accept|dismiss)$/)) && m === "POST") {
    const s = await env.DB.prepare("SELECT * FROM suggestions WHERE id=?").bind(decodeURIComponent(p[1])).first();
    if (!s) throw httpErr(404, "suggestion not found");
    if (s.status !== "pending") throw httpErr(409, "already " + s.status);
    const o = await req.json().catch(() => ({}));
    let result = null;
    if (p[2] === "accept") {
      const taskId = o.taskId || s.task_id;
      const t = taskId ? await env.DB.prepare("SELECT list_id FROM tasks WHERE id=?").bind(taskId).first() : null;
      const T = t && `/api/me/todo/lists/${encodeURIComponent(t.list_id)}/tasks/${encodeURIComponent(taskId)}`;
      const due = o.due !== undefined ? o.due : s.due;
      const dueObj = due ? { dateTime: due + "T00:00:00.0000000", timeZone: "UTC" } : null;
      if (s.kind === "note") {
        if (!t) throw httpErr(404, "that task no longer exists");
        await inner(env, "POST", `/api/tasks/${encodeURIComponent(taskId)}/notes`, { text: o.text || s.text, who: o.who !== undefined ? o.who : s.who });
        result = { taskId };
      } else if (s.kind === "task") {
        const listId = o.listId || s.list_id || ((await env.DB.prepare("SELECT id FROM lists ORDER BY position LIMIT 1").first()) || {}).id;
        if (!listId) throw httpErr(400, "pick a list");
        const body = { title: o.title || s.title };
        if (dueObj) body.dueDateTime = dueObj;
        const c = await inner(env, "POST", `/api/me/todo/lists/${encodeURIComponent(listId)}/tasks`, body);
        const text = o.text !== undefined ? o.text : s.text;
        if (text) await inner(env, "POST", `/api/tasks/${encodeURIComponent(c.id)}/notes`, { text, who: s.who });
        result = { taskId: c.id, num: c.num, listId };
      } else if (s.kind === "due") {
        if (!t) throw httpErr(404, "that task no longer exists");
        await inner(env, "PATCH", T, { dueDateTime: dueObj });
        result = { taskId };
      } else if (s.kind === "complete") {
        if (!t) throw httpErr(404, "that task no longer exists");
        await inner(env, "PATCH", T, { status: "completed" });
        result = { taskId };
      }
    }
    await env.DB.prepare("UPDATE suggestions SET status=?, decided_at=?, result=? WHERE id=?")
      .bind(p[2] === "accept" ? "accepted" : "dismissed", nowIso(), result ? JSON.stringify(result) : null, s.id).run();
    return json({ ok: true, ...(result || {}) });
  }
  return null;
}
