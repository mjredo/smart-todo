// node test/run.mjs — exercises the connector against an in-memory fake of the Smart To Do Cloud API.
import assert from "node:assert/strict";
import worker from "../src/index.js";

const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
const d = n => { const x = new Date(today + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const due = ymd => ({ dateTime: ymd + "T00:00:00.0000000", timeZone: "UTC" });

const lists = [{ id: "L1811", displayName: "1811" }, { id: "L2406", displayName: "2406" }, { id: "LP", displayName: "Personal" }];
let n = 0;
const tasks = {
  L1811: [
    { id: "t1", num: ++n, title: "Site visit — steel beam #site", status: "notStarted", dueDateTime: due(today), body: { contentType: "html", content: "<p>Dec 3 · 👤 Claude</p><p>Check crane</p>" } },
    { id: "t2", num: ++n, title: "Call Neri re #5238 #call", status: "notStarted", dueDateTime: due(d(-1)) },
  ],
  L2406: [
    { id: "t3", num: ++n, title: "Review Casner invoices", status: "notStarted", dueDateTime: due(today), importance: "high" },
    { id: "t4", num: ++n, title: "Email Raul proposal #email", status: "notStarted", dueDateTime: due(today) },
    { id: "t5", num: ++n, title: "Future thing", status: "notStarted", dueDateTime: due(d(3)) },
  ],
  LP: [{ id: "t6", num: ++n, title: "Old done", status: "completed", dueDateTime: due(d(-2)) }],
};
const focus = { lists: [{ name: "Claude", taskIds: ["t3", "t5"] }, { name: "Focus", taskIds: ["t1"] }, { name: "Site Visit Tasks", taskIds: ["t3"] }] };
const log = [];

const ST = {
  async fetch(url, init) {
    const u = new URL(url), p = u.pathname, m = init.method;
    assert.equal(init.headers.authorization, "Bearer st_test_token_abcdefghijklmnop");
    const body = init.body ? JSON.parse(init.body) : undefined;
    log.push(`${m} ${p}`);
    const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s });
    let r;
    if (p === "/api/me/todo/lists") return J({ value: lists });
    if ((r = p.match(/^\/api\/me\/todo\/lists\/([^/]+)\/tasks$/))) {
      const L = decodeURIComponent(r[1]);
      if (m === "GET") return J({ value: tasks[L] });
      const t = { ...body, id: "new" + (++n), num: n, status: "notStarted" }; tasks[L].push(t); return J(t, 201);
    }
    if ((r = p.match(/^\/api\/me\/todo\/lists\/([^/]+)\/tasks\/([^/]+)$/)) && m === "PATCH") {
      const t = tasks[decodeURIComponent(r[1])].find(x => x.id === decodeURIComponent(r[2]));
      for (const [k, v] of Object.entries(body)) v === null ? delete t[k] : (t[k] = v);
      return J(t);
    }
    if ((r = p.match(/^\/api\/tasks\/by-num\/(\d+)$/))) {
      for (const [L, ts] of Object.entries(tasks)) { const t = ts.find(x => x.num === +r[1]); if (t) return J({ ...t, listId: L }); }
      return J({ error: "no task with that number" }, 404);
    }
    if ((r = p.match(/^\/api\/tasks\/([^/]+)\/notes$/))) {
      const t = Object.values(tasks).flat().find(x => x.id === decodeURIComponent(r[1]));
      t.body = { contentType: "text", content: `Dec 4 · ${body.text}\n────\n` + ((t.body && t.body.content) || "") };
      return J({ ok: true }, 201);
    }
    if (/\/history$/.test(p)) return J({ value: [{ kind: "created" }] });
    if (p === "/api/me/drive/special/approot:/focus.json:/content") return J(focus);
    if (p === "/api/notes") return J({ value: [], more: false, q: u.searchParams.get("list") });
    if (p === "/api/daily") return J({ date: u.searchParams.get("date"),
      notes: [{ taskId: "t1", listId: "L1811", at: Date.parse(today + "T17:05:00Z"), stamp: "x", who: "Brian", place: null, kind: "note", text: "Beam is set.", title: "Site visit — steel beam #site", num: 1, status: "notStarted", list: "1811" },
              { taskId: "t1", listId: "L1811", at: Date.parse(today + "T18:00:00Z"), stamp: "y", who: null, place: null, kind: "time", text: "⏱ 0h 30m", title: "Site visit — steel beam #site", num: 1, status: "notStarted", list: "1811" },
              { taskId: "t3", listId: "L2406", at: Date.parse(today + "T19:00:00Z"), stamp: "z", who: null, place: null, kind: "note", text: "Casner invoices reviewed.", title: "Review Casner invoices", num: 3, status: "notStarted", list: "2406" }],
      events: [{ at: today + "T20:00:00Z", kind: "completed", taskId: "t6", title: "Old done", num: 6, list: "Personal" }, { at: today + "T20:05:00Z", kind: "created", taskId: "t9", title: "New thing", num: 9, list: "2406" }],
      dueOpen: [{ taskId: "t3", title: "Review Casner invoices", num: 3, list: "2406" }] });
    return J({ error: "not found" }, 404);
  },
};
const env = { ST, ST_TOKEN: "st_test_token_abcdefghijklmnop", MCP_KEY: "k".repeat(40) };
const base = "https://x.workers.dev/mcp/" + env.MCP_KEY;
let id = 0;
async function rpc(method, params) {
  const res = await worker.fetch(new Request(base, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) }), env);
  return res.json();
}
const call = async (name, args) => {
  const r = await rpc("tools/call", { name, arguments: args });
  const text = r.result.content[0].text;
  let data; try { data = JSON.parse(text); } catch (_) { data = null; }
  return { err: r.result.isError, data, text };
};

// auth
assert.equal((await worker.fetch(new Request("https://x/mcp/wrong", { method: "POST", body: "{}" }), env)).status, 404);
assert.equal((await worker.fetch(new Request("https://x/", {}), env)).status, 200);

// handshake
const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t" } });
assert.equal(init.result.serverInfo.name, "smart-todo");
const note = await worker.fetch(new Request(base, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) }), env);
assert.equal(note.status, 202);
const tl = await rpc("tools/list");
assert.deepEqual(tl.result.tools.map(t => t.name), ["get_day", "list_lists", "find_tasks", "get_task", "add_note", "update_task", "create_task", "daily_log", "recent_notes"]);
assert.ok(tl.result.tools.every(t => !("run" in t)));

// get_day: order site → comms → other; overdue included; future excluded; Claude list
let r = await call("get_day", {});
assert.ok(!r.err, r.text);
assert.deepEqual(r.data.calls_emails_texts.map(t => t.num), [2, 4]);
assert.deepEqual(r.data.site_visits.map(t => t.num), [3, 1]);  // high first; t3 via the Site Visit Tasks focus list
assert.deepEqual(r.data.other.map(t => t.num), []);
assert.deepEqual(r.data.claude_focus_list.map(t => t.num), [3, 5]);
assert.equal(r.data.site_visits[0].notes_preview, undefined);
r = await call("get_day", { previews: true });
assert.match(r.data.site_visits.find(t => t.num === 1).notes_preview, /Check crane/);

// find_tasks
r = await call("find_tasks", { list: "2406" }); assert.equal(r.data.count, 3);
r = await call("find_tasks", { focus: "claude" }); assert.equal(r.data.count, 2);
r = await call("find_tasks", { query: "crane" }); assert.deepEqual(r.data.tasks.map(t => t.id), ["t1"]);
r = await call("find_tasks", { include_completed: true, list: "personal" }); assert.equal(r.data.count, 1);

// get_task by num, id, title; ambiguous; missing
r = await call("get_task", { task: "3" }); assert.equal(r.data.id, "t3"); assert.equal(r.data.list, "2406");
r = await call("get_task", { task: "t2" }); assert.equal(r.data.title, "Call Neri re #5238 #call");
r = await call("get_task", { task: "casner" }); assert.equal(r.data.id, "t3");
r = await call("get_task", { task: "e" }); assert.ok(r.err); assert.match(r.text, /matches \d+ open tasks/);
r = await call("get_task", { task: "zzz" }); assert.ok(r.err);

// add_note: **CL prefix + #Claude once
r = await call("add_note", { task: "4", text: "Drafted reply" }); assert.ok(!r.err, r.text);
const t4 = tasks.L2406.find(t => t.id === "t4");
assert.match(t4.body.content, /\*\*CL Drafted reply/);
assert.equal(t4.title, "Email Raul proposal #email #Claude");
await call("add_note", { task: "4", text: "**CL second" });
assert.equal(t4.title, "Email Raul proposal #email #Claude");
assert.ok(!/\*\*CL \*\*CL/.test(t4.body.content));

// update_task
r = await call("update_task", { task: "4", due_date: d(1), reminder: d(1) + "T09:00", importance: "high" }); assert.ok(!r.err, r.text);
assert.equal(t4.dueDateTime.dateTime.slice(0, 10), d(1));
assert.equal(t4.reminderDateTime.dateTime, d(1) + "T09:00:00.0000000");
assert.equal(t4.isReminderOn, true);
r = await call("update_task", { task: "4", reminder: null, status: "completed" }); assert.equal(t4.isReminderOn, false); assert.equal(t4.status, "completed");
r = await call("update_task", { task: "3", due_date: "12/5" }); assert.ok(r.err);
r = await call("update_task", { task: "3" }); assert.ok(r.err);

// create_task
r = await call("create_task", { list: "2406", title: "Get Francis COI", due_date: today, note: "from briefing" }); assert.ok(!r.err, r.text);
assert.equal(r.data.task.list, "2406");
const nt = tasks.L2406.at(-1); assert.match(nt.body.content, /\*\*CL from briefing/);
r = await call("create_task", { list: "nope", title: "x" }); assert.ok(r.err);

// recent_notes
r = await call("recent_notes", { list: "1811" }); assert.equal(r.data.q, "L1811");

// daily_log: defaults to yesterday, groups by project and task
r = await call("daily_log", {});
assert.ok(!r.err, r.text);
assert.equal(r.data.date, d(-1));
assert.equal(r.data.note_entries, 3);
assert.deepEqual(Object.keys(r.data.projects), ["1811", "2406"]);
assert.equal(r.data.projects["1811"][0].entries.length, 2);
assert.equal(r.data.projects["1811"][0].entries[0].who, "Brian");
assert.equal(r.data.projects["1811"][0].entries[1].kind, "time");
assert.equal(r.data.completed[0].title, "Old done");
assert.equal(r.data.created[0].list, "2406");
assert.equal(r.data.still_open_and_due[0].num, 3);
r = await call("daily_log", { date: "2026-12-03" }); assert.equal(r.data.date, "2026-12-03");
r = await call("daily_log", { date: "12/3" }); assert.ok(r.err);

// unknown method / tool
assert.equal((await rpc("bogus")).error.code, -32601);
assert.equal((await rpc("tools/call", { name: "nope" })).error.code, -32602);

console.log("all connector tests passed (" + log.length + " API calls)");
