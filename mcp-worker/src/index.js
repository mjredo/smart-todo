// Smart To Do — Claude connector (remote MCP server)
//
// A small Cloudflare Worker that lets Claude read and update Smart To Do Cloud
// directly, with no browser. It talks to the `smart-todo` Worker over a service
// binding (env.ST) using an API token made in Smart To Do Cloud, so every change
// goes through the app's own API: notes, events and the SharePoint sync queue all
// behave exactly as if the change was made in the app.
//
// Endpoint:  POST https://<this worker>/mcp/<MCP_KEY>   (MCP streamable HTTP, JSON responses)
// Secrets:   ST_TOKEN  (an st_… API token from Smart To Do Cloud → Passkeys & backup → API tokens)
//            MCP_KEY   (a long random string; it is the "password" in the connector URL)

const TZ = "America/Los_Angeles";
const PROTOCOL = "2025-06-18";
const NOTE_MARK = "**CL";

/* ---------------- Smart To Do API ---------------- */

function api(env) {
  const call = async (method, path, body) => {
    const r = await env.ST.fetch("https://smart-todo.internal" + path, {
      method,
      headers: { authorization: "Bearer " + env.ST_TOKEN, "content-type": "application/json", accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (r.status === 204) return null;
    const text = await r.text();
    let j; try { j = text ? JSON.parse(text) : null; } catch (_) { j = text; }
    if (!r.ok) throw new Error(`Smart To Do ${method} ${path} → ${r.status}: ${(j && j.error) || text}`.slice(0, 400));
    return j;
  };
  return {
    get: p => call("GET", p),
    post: (p, b) => call("POST", p, b),
    patch: (p, b) => call("PATCH", p, b),
  };
}

const enc = encodeURIComponent;

/* Every list with its tasks. ~100 open tasks, so one pass per request is cheap. */
async function loadAll(st) {
  const lists = (await st.get("/api/me/todo/lists")).value || [];
  const per = await Promise.all(lists.map(L => st.get(`/api/me/todo/lists/${enc(L.id)}/tasks`)));
  const tasks = [];
  lists.forEach((L, i) => { for (const t of (per[i].value || [])) tasks.push({ ...t, _listId: L.id, _listName: L.displayName }); });
  return { lists, tasks };
}

async function focusLists(st) {
  try {
    const f = await st.get("/api/me/drive/special/approot:/focus.json:/content");
    return (f && f.lists) || [];
  } catch (e) { if (/→ 404/.test(e.message)) return []; throw e; }
}

/* ---------------- helpers ---------------- */

const todayYmd = () => new Date().toLocaleDateString("en-CA", { timeZone: TZ });
const dueOf = t => (t.dueDateTime && String(t.dueDateTime.dateTime || "").slice(0, 10)) || null;
const isOpen = t => t.status !== "completed";

function htmlToText(h) {
  return String(h || "")
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h\d)>/gi, "\n").replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n").trim();
}
const notesOf = t => {
  const b = t.body || {};
  return b.contentType === "html" ? htmlToText(b.content) : String(b.content || "").trim();
};

/* Manoj's order: site visits, then calls / emails / texts, then everything else. */
const SITE_RE = /#(site|visit|walk|inspect(ion)?)(\s|$)|\bsite visit\b|\bwalk[- ]?through\b|\binspection\b|\bmeet\b.*\b(at|on) (site|the site)\b/i;
const PHONE_RE = /#(call|email|text|whatsapp)(\s|$)/i;
const SITE_FOCUS_RE = /site/i;   // a focus list such as "Site Visit Tasks" marks its tasks as site visits
function category(t, focusNames) {
  const f = focusNames || t._focus || [];
  if (SITE_RE.test(t.title) || f.some(n => SITE_FOCUS_RE.test(n))) return "site";
  if (PHONE_RE.test(t.title)) return "comms";
  return "other";
}
const CAT_ORDER = { site: 0, comms: 1, other: 2 };

function brief(t, focusNames, previewChars = 300) {
  const out = {
    id: t.id, num: t.num ?? null, title: t.title, list: t._listName, status: t.status,
    due: dueOf(t), importance: t.importance || "normal", category: category(t, focusNames),
  };
  if (t.isReminderOn && t.reminderDateTime) out.reminder = t.reminderDateTime;
  if (focusNames && focusNames.length) out.focus = focusNames;
  const n = notesOf(t);
  if (n && previewChars > 0) out.notes_preview = n.slice(0, previewChars);
  return out;
}

function focusIndex(focus) {
  const by = {};
  for (const L of focus) for (const id of (L.taskIds || [])) (by[id] = by[id] || []).push(L.name);
  return by;
}

async function resolveTask(st, ref, all) {
  const s = String(ref ?? "").trim().replace(/^#/, "");
  if (!s) throw new Error("task is required (id, number, or a title fragment)");
  if (/^\d+$/.test(s)) {
    const t = await st.get(`/api/tasks/by-num/${s}`);
    const A = all || await loadAll(st);
    const L = A.lists.find(l => l.id === t.listId);
    return { ...t, _listId: t.listId, _listName: L ? L.displayName : "" };
  }
  const A = all || await loadAll(st);
  const byId = A.tasks.find(t => t.id === s);
  if (byId) return byId;
  const q = s.toLowerCase();
  const m = A.tasks.filter(t => isOpen(t) && t.title.toLowerCase().includes(q));
  if (m.length === 1) return m[0];
  if (m.length === 0) throw new Error(`No open task matches "${s}".`);
  throw new Error(`"${s}" matches ${m.length} open tasks: ` + m.slice(0, 8).map(t => `#${t.num} ${t.title}`).join(" | ") + ". Use the task number.");
}

function resolveList(lists, ref) {
  const s = String(ref || "").trim().toLowerCase();
  const L = lists.find(l => l.id === ref) || lists.find(l => l.displayName.toLowerCase() === s)
    || lists.filter(l => l.displayName.toLowerCase().includes(s)).sort((a, b) => a.displayName.length - b.displayName.length)[0];
  if (!L) throw new Error(`No list matches "${ref}". Lists: ${lists.map(l => l.displayName).join(", ")}`);
  return L;
}

const dateField = ymd => ({ dateTime: `${ymd}T00:00:00.0000000`, timeZone: "UTC" });
function checkYmd(v, name) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v))) throw new Error(`${name} must be YYYY-MM-DD`);
  return v;
}
function withClaudeTag(title) { return /#Claude(\s|$)/i.test(title) ? title : `${title.trim()} #Claude`; }

/* ---------------- tools ---------------- */

const TOOLS = [
  {
    name: "get_day",
    description: "Manoj's task plan for a day (default today, Los Angeles time): open tasks due that day plus anything overdue, sorted the way he works — site visits first (#site tag or the 'Site Visit Tasks' focus list), then calls/emails/texts, then everything else — plus his Claude focus list. Each task lists the focus lists it is on. Start here for 'what's on today'.",
    inputSchema: { type: "object", properties: {
      date: { type: "string", description: "YYYY-MM-DD; defaults to today" },
      include_overdue: { type: "boolean", description: "default true" },
      previews: { type: "boolean", description: "include a short note preview per task (default false; use get_task for full notes)" },
    } },
    annotations: { readOnlyHint: true },
    async run(st, a) {
      const day = a.date ? checkYmd(a.date, "date") : todayYmd();
      const [A, focus] = await Promise.all([loadAll(st), focusLists(st)]);
      const fi = focusIndex(focus);
      const over = a.include_overdue !== false;
      for (const t of A.tasks) t._focus = fi[t.id] || [];
      const due = A.tasks.filter(t => isOpen(t) && dueOf(t) && (dueOf(t) === day || (over && dueOf(t) < day)));
      due.sort((x, y) => CAT_ORDER[category(x)] - CAT_ORDER[category(y)] || String(dueOf(x)).localeCompare(String(dueOf(y))) || (x.importance === "high" ? -1 : 0) - (y.importance === "high" ? -1 : 0));
      const claude = focus.find(l => /^claude$/i.test(l.name));
      const claudeTasks = claude ? A.tasks.filter(t => isOpen(t) && claude.taskIds.includes(t.id)) : [];
      const pv = a.previews ? 160 : 0;
      const slim = t => { const b = brief(t, fi[t.id], pv); delete b.id; if (b.importance === "normal") delete b.importance; if (b.status === "notStarted") delete b.status; return b; };
      const group = c => due.filter(t => category(t) === c).map(slim);
      return {
        date: day,
        site_visits: group("site"),
        calls_emails_texts: group("comms"),
        other: group("other"),
        claude_focus_list: claudeTasks.map(slim),
        note: "Site visits = tasks tagged #site/#visit or in the 'Site Visit Tasks' focus list; comms = #call/#email/#text/#whatsapp. Focus lists (e.g. Claude, Focus, Site Visit Tasks) are Manoj's workable lists for the day. Read a task's full notes with get_task.",
      };
    },
  },
  {
    name: "list_lists",
    description: "All Smart To Do lists (projects such as 1811, 2406, 627, Personal) with open-task counts, plus the focus lists (including 'Claude').",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    async run(st) {
      const [A, focus] = await Promise.all([loadAll(st), focusLists(st)]);
      return {
        lists: A.lists.map(L => ({ id: L.id, name: L.displayName, open: A.tasks.filter(t => t._listId === L.id && isOpen(t)).length })),
        focus_lists: focus.map(f => ({ name: f.name, tasks: (f.taskIds || []).length })),
      };
    },
  },
  {
    name: "find_tasks",
    description: "Search tasks by words in the title or notes, optionally within one list, a focus list (e.g. 'Claude'), a due-date range, or including completed ones.",
    inputSchema: { type: "object", properties: {
      query: { type: "string", description: "words to match in title or notes (all must match)" },
      list: { type: "string", description: "list name or id, e.g. '2406'" },
      focus: { type: "string", description: "focus list name, e.g. 'Claude'" },
      due_from: { type: "string", description: "YYYY-MM-DD" },
      due_to: { type: "string", description: "YYYY-MM-DD" },
      include_completed: { type: "boolean" },
      limit: { type: "integer", description: "default 40" },
    } },
    annotations: { readOnlyHint: true },
    async run(st, a) {
      const [A, focus] = await Promise.all([loadAll(st), focusLists(st)]);
      const fi = focusIndex(focus);
      let ts = A.tasks.filter(t => a.include_completed || isOpen(t));
      if (a.list) { const L = resolveList(A.lists, a.list); ts = ts.filter(t => t._listId === L.id); }
      if (a.focus) {
        const F = focus.find(f => f.name.toLowerCase() === String(a.focus).toLowerCase());
        if (!F) throw new Error(`No focus list "${a.focus}". Focus lists: ${focus.map(f => f.name).join(", ")}`);
        ts = ts.filter(t => (F.taskIds || []).includes(t.id));
      }
      if (a.due_from) ts = ts.filter(t => dueOf(t) && dueOf(t) >= checkYmd(a.due_from, "due_from"));
      if (a.due_to) ts = ts.filter(t => dueOf(t) && dueOf(t) <= checkYmd(a.due_to, "due_to"));
      if (a.query) {
        const words = String(a.query).toLowerCase().split(/\s+/).filter(Boolean);
        ts = ts.filter(t => { const h = (t.title + "\n" + notesOf(t)).toLowerCase(); return words.every(w => h.includes(w)); });
      }
      const lim = Math.min(200, a.limit || 40);
      return { count: ts.length, tasks: ts.slice(0, lim).map(t => brief(t, fi[t.id], 160)), more: ts.length > lim };
    },
  },
  {
    name: "get_task",
    description: "One task in full: notes (newest entry first — Manoj's instructions to Claude are entries marked '👤 Claude' or starting with 'Claude'), steps, attachments, reminder and recent history.",
    inputSchema: { type: "object", required: ["task"], properties: {
      task: { type: "string", description: "task number (e.g. 412), id, or a unique title fragment" },
      max_note_chars: { type: "integer", description: "default 6000" },
    } },
    annotations: { readOnlyHint: true },
    async run(st, a) {
      const t = await resolveTask(st, a.task);
      const hist = await st.get(`/api/tasks/${enc(t.id)}/history`).catch(() => ({ value: [] }));
      const n = notesOf(t), max = a.max_note_chars || 6000;
      return {
        ...brief(t), notes: n.slice(0, max), notes_truncated: n.length > max,
        steps: (t.checklistItems || []).map(s => ({ text: s.displayName, done: !!s.isChecked })),
        attachments: (t.attachments || []).map(x => ({ name: x.name, kind: x.kind, url: x.kind === "link" ? x.url : undefined })),
        recurrence: t.recurrence || undefined,
        history: (hist.value || []).slice(0, 15),
      };
    },
  },
  {
    name: "add_note",
    description: "Add a dated note to the top of a task (the app stamps the date and time). Notes are Claude's progress log, so the text is prefixed with '**CL' if it doesn't already start that way, and ' #Claude' is added to the title unless tag_title is false. Goes to the project's SharePoint Contact Log when that site's sync is on.",
    inputSchema: { type: "object", required: ["task", "text"], properties: {
      task: { type: "string", description: "task number, id, or unique title fragment" },
      text: { type: "string" },
      tag_title: { type: "boolean", description: "default true" },
    } },
    async run(st, a) {
      const t = await resolveTask(st, a.task);
      let text = String(a.text || "").trim();
      if (!text) throw new Error("text is required");
      if (!text.startsWith(NOTE_MARK)) text = `${NOTE_MARK} ${text}`;
      await st.post(`/api/tasks/${enc(t.id)}/notes`, { text });
      let title = t.title;
      if (a.tag_title !== false && !/#Claude(\s|$)/i.test(title)) {
        title = withClaudeTag(title);
        await st.patch(`/api/me/todo/lists/${enc(t._listId)}/tasks/${enc(t.id)}`, { title });
      }
      return { ok: true, task: { num: t.num, title, list: t._listName } };
    },
  },
  {
    name: "update_task",
    description: "Change a task: title, due date, reminder, importance, or status (complete / reopen). Only the fields given are changed.",
    inputSchema: { type: "object", required: ["task"], properties: {
      task: { type: "string", description: "task number, id, or unique title fragment" },
      title: { type: "string" },
      due_date: { type: ["string", "null"], description: "YYYY-MM-DD, or null to clear" },
      reminder: { type: ["string", "null"], description: "local Los Angeles time 'YYYY-MM-DDTHH:MM', or null to turn off" },
      importance: { type: "string", enum: ["low", "normal", "high"] },
      status: { type: "string", enum: ["notStarted", "inProgress", "completed"] },
    } },
    async run(st, a) {
      const t = await resolveTask(st, a.task);
      const p = {};
      if (a.title !== undefined) p.title = String(a.title);
      if (a.due_date !== undefined) p.dueDateTime = a.due_date === null ? null : dateField(checkYmd(a.due_date, "due_date"));
      if (a.reminder !== undefined) {
        if (a.reminder === null) p.isReminderOn = false;
        else {
          if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(a.reminder)) throw new Error("reminder must be YYYY-MM-DDTHH:MM (Los Angeles time)");
          p.isReminderOn = true;
          p.reminderDateTime = { dateTime: `${a.reminder}:00.0000000`, timeZone: "Pacific Standard Time" };
        }
      }
      if (a.importance) p.importance = a.importance;
      if (a.status) p.status = a.status;
      if (!Object.keys(p).length) throw new Error("nothing to change");
      const out = await st.patch(`/api/me/todo/lists/${enc(t._listId)}/tasks/${enc(t.id)}`, p);
      return { ok: true, task: brief({ ...out, _listName: t._listName }) };
    },
  },
  {
    name: "create_task",
    description: "Create a task in a list (by name, e.g. '2406' or 'Personal'), with an optional due date, importance and first note.",
    inputSchema: { type: "object", required: ["list", "title"], properties: {
      list: { type: "string" },
      title: { type: "string" },
      due_date: { type: "string", description: "YYYY-MM-DD" },
      importance: { type: "string", enum: ["low", "normal", "high"] },
      note: { type: "string", description: "first note (prefixed with **CL)" },
    } },
    async run(st, a) {
      const lists = (await st.get("/api/me/todo/lists")).value || [];
      const L = resolveList(lists, a.list);
      const body = { title: String(a.title).trim() };
      if (!body.title) throw new Error("title is required");
      if (a.due_date) body.dueDateTime = dateField(checkYmd(a.due_date, "due_date"));
      if (a.importance) body.importance = a.importance;
      const t = await st.post(`/api/me/todo/lists/${enc(L.id)}/tasks`, body);
      if (a.note && String(a.note).trim()) {
        let text = String(a.note).trim();
        if (!text.startsWith(NOTE_MARK)) text = `${NOTE_MARK} ${text}`;
        await st.post(`/api/tasks/${enc(t.id)}/notes`, { text });
      }
      return { ok: true, task: { id: t.id, num: t.num, title: t.title, list: L.displayName, due: a.due_date || null } };
    },
  },
  {
    name: "daily_log",
    description: "Everything that happened in Smart To Do on a day (default yesterday, Los Angeles time): every note entry, grouped by project and task in time order, plus tasks completed, created, reopened or moved, and what is still open and due that day. This replaces the OneNote daily activity page (CreateDailyNotes) as the daily briefing's task-activity input.",
    inputSchema: { type: "object", properties: {
      date: { type: "string", description: "YYYY-MM-DD; defaults to yesterday" },
      max_note_chars: { type: "integer", description: "per entry, default 1500" },
    } },
    annotations: { readOnlyHint: true },
    async run(st, a) {
      let day = a.date;
      if (day) checkYmd(day, "date");
      else { const d = new Date(todayYmd() + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() - 1); day = d.toISOString().slice(0, 10); }
      const r = await st.get("/api/daily?date=" + day);
      const max = a.max_note_chars || 1500;
      const time = (ms) => ms ? new Date(ms).toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }) : null;
      const projects = {};
      for (const n of r.notes || []) {
        const P = (projects[n.list || "(no list)"] = projects[n.list || "(no list)"] || {});
        const key = `#${n.num} ${n.title}`;
        const T = (P[key] = P[key] || { num: n.num, title: n.title, status: n.status, entries: [] });
        T.entries.push({ time: time(n.at), who: n.who || undefined, place: n.place || undefined, kind: n.kind === "time" ? "time" : undefined, text: String(n.text || "").slice(0, max) });
      }
      const byKind = (k) => (r.events || []).filter((e) => e.kind === k).map((e) => ({ num: e.num ?? null, title: e.title, list: e.list, time: new Date(e.at).toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }) }));
      const out = {
        date: r.date,
        note_entries: (r.notes || []).length,
        projects: Object.fromEntries(Object.entries(projects).map(([list, tasks]) => [list, Object.values(tasks)])),
        completed: byKind("completed"),
        created: byKind("created"),
        reopened: byKind("reopened"),
        moved: byKind("moved"),
        still_open_and_due: (r.dueOpen || []).map((t) => ({ num: t.num, title: t.title, list: t.list })),
      };
      return out;
    },
  },
  {
    name: "recent_notes",
    description: "Newest note entries across all tasks (or one list / a search word) — useful to see what happened lately on a project.",
    inputSchema: { type: "object", properties: {
      list: { type: "string", description: "list name or id" },
      query: { type: "string" },
      limit: { type: "integer", description: "default 30, max 200" },
    } },
    annotations: { readOnlyHint: true },
    async run(st, a) {
      const q = new URLSearchParams();
      if (a.list) { const lists = (await st.get("/api/me/todo/lists")).value || []; q.set("list", resolveList(lists, a.list).id); }
      if (a.query) q.set("q", a.query);
      q.set("limit", String(Math.min(200, a.limit || 30)));
      return await st.get("/api/notes?" + q);
    },
  },
];
const BY_NAME = Object.fromEntries(TOOLS.map(t => [t.name, t]));

/* ---------------- MCP (JSON-RPC over streamable HTTP, stateless) ---------------- */

async function handleRpc(msg, env) {
  const { id, method, params } = msg || {};
  const ok = result => ({ jsonrpc: "2.0", id, result });
  const err = (code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== "2.0" || typeof method !== "string") return err(-32600, "Invalid Request");
  const isNote = id === undefined || id === null;
  switch (method) {
    case "initialize":
      return ok({
        protocolVersion: (params && params.protocolVersion) || PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "smart-todo", version: "1.0.0" },
        instructions: "Manoj's Smart To Do tasks. Start with get_day for today's plan. Log progress with add_note (it adds the **CL marker and #Claude tag). Never use Microsoft To Do.",
      });
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS.map(({ run, ...t }) => t) });
    case "tools/call": {
      const tool = BY_NAME[params && params.name];
      if (!tool) return err(-32602, "Unknown tool: " + (params && params.name));
      try {
        const res = await tool.run(api(env), (params && params.arguments) || {});
        // Text only (no structuredContent copy) and compact, so a full day fits in one reply.
        return ok({ content: [{ type: "text", text: JSON.stringify(res) }], isError: false });
      } catch (e) {
        return ok({ content: [{ type: "text", text: String(e.message || e) }], isError: true });
      }
    }
    default:
      return isNote ? null : err(-32601, "Method not found: " + method);
  }
}

function safeEqual(a, b) {
  a = String(a || ""); b = String(b || "");
  if (!a || !b || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const J = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/" || url.pathname === "/health") return J({ ok: true, service: "smart-todo-mcp" });
    const m = url.pathname.match(/^\/mcp\/([^/]+)\/?$/);
    if (!m || !safeEqual(m[1], env.MCP_KEY)) return J({ error: "not found" }, 404);
    if (!env.ST_TOKEN) return J({ error: "ST_TOKEN secret isn't set" }, 503);
    if (req.method === "GET") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });  // no server-initiated stream
    if (req.method === "DELETE") return new Response(null, { status: 204 });
    if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
    let body;
    try { body = await req.json(); } catch (_) { return J({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map(x => handleRpc(x, env)))).filter(Boolean);
      return out.length ? J(out) : new Response(null, { status: 202 });
    }
    const out = await handleRpc(body, env);
    return out ? J(out) : new Response(null, { status: 202 });
  },
};

export { TOOLS, handleRpc, category };
