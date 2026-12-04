/* Note entries, the daily log and project pages.
 *
 * The app keeps writing a task's notes as one text log (newest first, blocks split by
 * a ──── line). That keeps offline editing simple. Every save also splits the log into
 * one row per entry here, which is what timelines, the daily log, project pages and a
 * future SharePoint sync read.
 */
import { json, httpErr, dtzMs } from "./util.js";

export const NOTE_DIV = "────────────────────";
const STAMP = /^([A-Z][a-z]{2,8}\.? \d{1,2}, \d{4},? \d{1,2}:\d{2}(?::\d{2})?[\s ]?[AaPp]\.?[Mm]\.?)(.*)$/;
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

export const tz = (env) => env.TIMEZONE || "America/Los_Angeles";

/* "Nov 19, 2026, 9:14 AM" (wall clock in tz) → epoch ms */
export function stampMs(stamp, zone) {
  const m = String(stamp).match(/^([A-Za-z]{3})[a-z]*\.? (\d{1,2}), (\d{4}),? (\d{1,2}):(\d{2})(?::\d{2})?[\s ]?([AaPp])/);
  if (!m || !MONTHS[m[1].toLowerCase()]) return null;
  let h = +m[4] % 12;
  if (/p/i.test(m[6])) h += 12;
  const p = (n) => String(n).padStart(2, "0");
  return dtzMs({ dateTime: `${m[3]}-${p(MONTHS[m[1].toLowerCase()])}-${p(+m[2])}T${p(h)}:${m[5]}:00`, timeZone: zone });
}

/* Split a note log into entries, newest first (as written). */
export function parseNoteLog(text) {
  const raw = String(text || "").replace(/\r\n/g, "\n").trim();
  if (!raw) return [];
  const blocks = raw.split(/\n[ \t]*─{6,}[ \t]*\n/).map((b) => b.trim()).filter(Boolean);
  return blocks.map((b) => {
    const nl = b.indexOf("\n");
    const first = nl < 0 ? b : b.slice(0, nl);
    const m = first.match(STAMP);
    if (!m) return { stamp: null, who: null, place: null, text: b, kind: "legacy" };
    let who = null, place = null;
    for (const part of m[2].split(/\s+·\s+/)) {
      const s = part.trim();
      if (s.startsWith("👤")) who = s.replace(/^👤\s*/, "");
      else if (s.startsWith("📍")) place = s.replace(/^📍\s*/, "");
    }
    const body = nl < 0 ? "" : b.slice(nl + 1).trim();
    return { stamp: m[1], who, place, text: body, kind: /^⏱/.test(body) ? "time" : "note" };
  });
}

/* Current time as the app writes a note header, in the owner's time zone. */
export function stampNow(env, ms = Date.now()) {
  return new Date(ms).toLocaleString("en-US", { timeZone: tz(env), month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}
export function prependEntry(data, env, text, who) {
  const head = [stampNow(env)];
  if (who) head.push("👤 " + who);
  const block = head.join("  ·  ") + "\n" + String(text).trim();
  const ex = data.body && data.body.content ? String(data.body.content).trim() : "";
  data.body = { content: ex ? block + "\n\n" + NOTE_DIV + "\n\n" + ex : block, contentType: "text" };
  return data;
}

/* D1 statements that rebuild one task's note rows from its log. */
export function notesStmts(env, taskId, listId, data) {
  const entries = parseNoteLog(data.body && data.body.content).reverse(); // oldest first → stable seq
  const zone = tz(env);
  const created = Date.parse(data.createdDateTime || "") || null;
  const out = [env.DB.prepare("DELETE FROM notes WHERE task_id=?").bind(taskId)];
  entries.forEach((e, seq) => {
    const at = e.stamp ? stampMs(e.stamp, zone) : created; // unstamped legacy text: date it by the task's creation
    out.push(env.DB.prepare("INSERT INTO notes(id,task_id,list_id,seq,at,stamp,who,place,kind,text) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .bind(taskId + ":" + seq, taskId, listId, seq, at, e.stamp, e.who, e.place, e.kind, e.text));
  });
  return out;
}

/* Start/end of a calendar day in the owner's time zone, as epoch ms. */
export function dayRange(env, ymd) {
  const start = dtzMs({ dateTime: ymd + "T00:00:00", timeZone: tz(env) });
  const d = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10) + 1));
  const end = dtzMs({ dateTime: d.toISOString().slice(0, 10) + "T00:00:00", timeZone: tz(env) });
  return [start, end];
}
export function todayYmd(env) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz(env), year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

const NOTE_COLS = "n.id,n.task_id taskId,n.list_id listId,n.at,n.stamp,n.who,n.place,n.kind,n.text,t.title,t.num,t.status,l.display_name list";
const NOTE_FROM = "FROM notes n JOIN tasks t ON t.id=n.task_id LEFT JOIN lists l ON l.id=n.list_id";

export async function notesRoute(path, req, env, url) {
  if (req.method !== "GET") return null;
  const q = url.searchParams;
  let p;

  // Timeline: ?task= | ?list= | ?tag=  · paged with ?before=<ms>&limit=
  if (path === "/api/notes") {
    const where = [], binds = [];
    if (q.get("task")) { where.push("n.task_id=?"); binds.push(q.get("task")); }
    if (q.get("list")) { where.push("n.list_id=?"); binds.push(q.get("list")); }
    if (q.get("tag")) { where.push("(' '||lower(t.title)||' ') LIKE ?"); binds.push("%#" + q.get("tag").toLowerCase().replace(/[%_]/g, "") + "%"); }
    if (q.get("q")) { where.push("lower(n.text) LIKE ?"); binds.push("%" + q.get("q").toLowerCase().replace(/[%_]/g, "") + "%"); }
    if (q.get("before")) { where.push("COALESCE(n.at,0)<?"); binds.push(+q.get("before")); }
    const limit = Math.min(200, Math.max(1, +q.get("limit") || 30));
    const rows = (await env.DB.prepare(`SELECT ${NOTE_COLS} ${NOTE_FROM} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY COALESCE(n.at,0) DESC, n.seq DESC LIMIT ?`).bind(...binds, limit + 1).all()).results;
    return json({ value: rows.slice(0, limit), more: rows.length > limit });
  }

  // Daily log: everything that happened on one day, grouped by list on the client.
  if (path === "/api/daily") {
    const ymd = /^\d{4}-\d{2}-\d{2}$/.test(q.get("date") || "") ? q.get("date") : todayYmd(env);
    const [a, b] = dayRange(env, ymd);
    const [ia, ib] = [new Date(a).toISOString(), new Date(b).toISOString()];
    const [notes, events, due] = await Promise.all([
      env.DB.prepare(`SELECT ${NOTE_COLS} ${NOTE_FROM} WHERE n.at>=? AND n.at<? ORDER BY n.at`).bind(a, b).all(),
      env.DB.prepare("SELECT e.at,e.kind,e.task_id taskId,e.list_id listId,COALESCE(t.title,e.title) title,t.num,l.display_name list,e.detail FROM events e LEFT JOIN tasks t ON t.id=e.task_id LEFT JOIN lists l ON l.id=COALESCE(t.list_id,e.list_id) WHERE e.at>=? AND e.at<? AND e.kind IN ('created','completed','reopened','moved','attached','deleted') ORDER BY e.at").bind(ia, ib).all(),
      env.DB.prepare("SELECT t.id taskId,t.title,t.num,t.list_id listId,l.display_name list FROM tasks t LEFT JOIN lists l ON l.id=t.list_id WHERE t.status<>'completed' AND t.due_date=? ORDER BY l.position").bind(ymd).all(),
    ]);
    return json({
      date: ymd,
      notes: notes.results,
      events: events.results.map((e) => ({ ...e, detail: e.detail ? (() => { const d = JSON.parse(e.detail); delete d.snapshot; return d; })() : null })),
      dueOpen: due.results,
    });
  }

  // Project page: one list's open work, waiting items, latest notes, files and recent wins.
  if ((p = path.match(/^\/api\/projects\/([^/]+)$/))) {
    const listId = decodeURIComponent(p[1]);
    const L = await env.DB.prepare("SELECT id,display_name FROM lists WHERE id=?").bind(listId).first();
    if (!L) throw httpErr(404, "list not found");
    const today = todayYmd(env);
    const weekAgo = new Date(Date.now() - 14 * 864e5).toISOString();
    const [counts, notes, atts, done] = await Promise.all([
      env.DB.prepare(`SELECT SUM(status<>'completed') open, SUM(status<>'completed' AND due_date<?) overdue, SUM(status<>'completed' AND due_date=?) today,
        SUM(status<>'completed' AND json_extract(data,'$.waitingOn') IS NOT NULL AND json_extract(data,'$.waitingOn')<>'') waiting,
        SUM(status='completed' AND updated_at>=?) done14 FROM tasks WHERE list_id=?`).bind(today, today, weekAgo, listId).first(),
      env.DB.prepare(`SELECT ${NOTE_COLS} ${NOTE_FROM} WHERE n.list_id=? ORDER BY COALESCE(n.at,0) DESC, n.seq DESC LIMIT 31`).bind(listId).all(),
      env.DB.prepare("SELECT a.id,a.kind,a.name,a.url,a.mime,a.size,a.created_at,a.task_id taskId,t.title FROM attachments a JOIN tasks t ON t.id=a.task_id WHERE t.list_id=? ORDER BY a.created_at DESC LIMIT 40").bind(listId).all(),
      env.DB.prepare("SELECT id taskId,title,num,updated_at FROM tasks WHERE list_id=? AND status='completed' AND updated_at>=? ORDER BY updated_at DESC LIMIT 20").bind(listId, weekAgo).all(),
    ]);
    return json({
      list: { id: L.id, displayName: L.display_name },
      counts,
      notes: notes.results.slice(0, 30),
      moreNotes: notes.results.length > 30,
      attachments: atts.results.map((a) => ({ ...a, url: a.kind === "file" ? `/api/attachments/${a.id}/content` : a.url })),
      recentlyDone: done.results,
    });
  }
  return null;
}
