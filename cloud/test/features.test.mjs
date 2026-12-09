/* Tests for note entries, daily log, project pages, task numbers, waiting-on, the
 * suggestions inbox and automation tokens. Same two local servers as api.test.mjs. */
import { test } from "node:test";
import assert from "node:assert/strict";

const DEV = process.env.DEV_URL || "http://localhost:8787";
const AUTH = process.env.AUTH_URL || "http://localhost:8788";

async function call(base, path, { method = "GET", body, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["content-type"] = "application/json";
  const r = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch (_) {}
  return { status: r.status, j, text };
}

const fmt = (d) => d.toLocaleString("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
const laToday = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const DIV = "────────────────────";

const LOG = [
  `${fmt(new Date())}  ·  👤 Jose (Interior Doors)\nSaid he'll send the schedule Friday.`,
  `Nov 2, 2026, 4:30 PM\n⏱ 1h 05m  (3:25 PM–4:30 PM)`,
  `Oct 6, 2026, 9:14 AM  ·  👤 Joe (plumber)  ·  📍 https://maps.google.com/?q=41.88,-87.63\nRiser needs replacing; quote by Friday.`,
  `Old To Do note with no stamp.\nSecond line.`,
].join(`\n\n${DIV}\n\n`);

const DUMP = {
  format: "todo-export",
  lists: [
    { id: "P627", displayName: "627 Broadway", tasks: [
      { id: "T-A", title: "Interior doors #627", createdDateTime: "2026-09-01T10:00:00Z", body: { content: LOG, contentType: "text" } },
      { id: "T-B", title: "Kitchman measurement #627", createdDateTime: "2026-09-02T10:00:00Z", dueDateTime: { dateTime: laToday + "T00:00:00.0000000", timeZone: "UTC" } },
    ] },
    { id: "P1811", displayName: "1811 Clark", tasks: [{ id: "T-C", title: "Cabinet layout #1811", createdDateTime: "2026-09-03T10:00:00Z" }] },
  ],
};

test("import numbers tasks and splits notes into entries", async () => {
  const imp = await call(DEV, "/api/import?mode=replace", { method: "POST", body: DUMP });
  assert.equal(imp.status, 200, imp.text);
  const a = (await call(DEV, "/api/me/todo/lists/P627/tasks/T-A")).j;
  const c = (await call(DEV, "/api/me/todo/lists/P1811/tasks/T-C")).j;
  assert.equal(a.num, 1, "oldest task gets number 1");
  assert.equal(c.num, 3);
  assert.equal((await call(DEV, "/api/tasks/by-num/3")).j.id, "T-C");

  const n = (await call(DEV, "/api/notes?task=T-A")).j.value;
  assert.equal(n.length, 4);
  assert.equal(n[0].who, "Jose (Interior Doors)", "newest first");
  assert.equal(n[0].text, "Said he'll send the schedule Friday.");
  const time = n.find((x) => x.kind === "time");
  assert.ok(time && time.text.startsWith("⏱"));
  const oct = n.find((x) => x.who === "Joe (plumber)");
  assert.equal(oct.place, "https://maps.google.com/?q=41.88,-87.63");
  assert.equal(new Date(oct.at).toISOString(), "2026-10-06T16:14:00.000Z", "9:14 AM Pacific");
  assert.equal(n.find((x) => x.kind === "legacy").text, "Old To Do note with no stamp.\nSecond line.");
});

test("editing the log keeps entries in step; server-side note add", async () => {
  const T = "/api/me/todo/lists/P627/tasks/T-A";
  const t = (await call(DEV, T)).j;
  const block = `${fmt(new Date())}\nCalled again, left voicemail.`;
  await call(DEV, T, { method: "PATCH", body: { body: { content: block + `\n\n${DIV}\n\n` + t.body.content, contentType: "text" } } });
  assert.equal((await call(DEV, "/api/notes?task=T-A")).j.value.length, 5);
  const add = await call(DEV, "/api/tasks/T-B/notes", { method: "POST", body: { text: "Vitalii moved to Friday (rain).", who: "Vitalii" } });
  assert.equal(add.status, 201);
  assert.match(add.j.body.content, /👤 Vitalii\nVitalii moved to Friday/);
  const nb = (await call(DEV, "/api/notes?task=T-B")).j.value;
  assert.equal(nb.length, 1);
  assert.ok(Math.abs(nb[0].at - Date.now()) < 120_000, "stamped now, in Pacific time");
  // paging
  const p1 = (await call(DEV, "/api/notes?list=P627&limit=2")).j;
  assert.equal(p1.value.length, 2);
  assert.equal(p1.more, true);
  const p2 = (await call(DEV, `/api/notes?list=P627&limit=50&before=${p1.value[1].at}`)).j;
  assert.ok(p2.value.every((x) => (x.at || 0) < p1.value[1].at));
  // search inside notes
  assert.ok((await call(DEV, "/api/notes?q=voicemail")).j.value.length >= 1);
});

test("daily log and project page", async () => {
  const d = (await call(DEV, "/api/daily")).j;
  assert.equal(d.date, laToday);
  assert.ok(d.notes.some((n) => n.title === "Interior doors #627" && n.list === "627 Broadway"));
  assert.ok(d.notes.some((n) => n.title === "Kitchman measurement #627"));
  assert.ok(d.dueOpen.some((t) => t.taskId === "T-B"));
  const old = (await call(DEV, "/api/daily?date=2026-10-06")).j;
  assert.equal(old.notes.length, 1);
  assert.equal(old.notes[0].who, "Joe (plumber)");

  await call(DEV, "/api/me/todo/lists/P627/tasks/T-B", { method: "PATCH", body: { waitingOn: "Vitalii", followUp: laToday } });
  const p = (await call(DEV, "/api/projects/P627")).j;
  assert.equal(p.list.displayName, "627 Broadway");
  assert.equal(p.counts.open, 2);
  assert.equal(p.counts.today, 1);
  assert.equal(p.counts.waiting, 1);
  assert.ok(p.notes.length >= 6);
  const t = (await call(DEV, "/api/me/todo/lists/P627/tasks/T-B")).j;
  assert.equal(t.waitingOn, "Vitalii");
  assert.equal(t.followUp, laToday);
  const h = (await call(DEV, "/api/tasks/T-B/history")).j.value;
  assert.ok(h.some((e) => e.kind === "waiting" && e.detail.who === "Vitalii"));
  // clearing waiting-on
  assert.equal((await call(DEV, "/api/me/todo/lists/P627/tasks/T-B", { method: "PATCH", body: { waitingOn: null, followUp: null } })).j.waitingOn, undefined);
});

test("new tasks get the next number; moves carry notes", async () => {
  const c = await call(DEV, "/api/me/todo/lists/P1811/tasks", { method: "POST", body: { title: "Steel delivery" } });
  assert.equal(c.j.num, 4);
  await call(DEV, "/api/tasks/T-A/move", { method: "POST", body: { listId: "P1811" } });
  assert.ok((await call(DEV, "/api/notes?list=P1811")).j.value.some((n) => n.taskId === "T-A"));
  await call(DEV, "/api/tasks/T-A/move", { method: "POST", body: { listId: "P627" } });
});

test("suggestions inbox: queue, accept, dismiss", async () => {
  for (const old of (await call(DEV, "/api/suggestions")).j.value) await call(DEV, `/api/suggestions/${old.id}/dismiss`, { method: "POST" }); // leftovers from earlier runs
  const q = await call(DEV, "/api/suggestions", { method: "POST", body: { source: "briefing test", items: [
    { kind: "note", taskNum: 1, text: "Jose confirmed Monday install.", who: "Jose" },
    { kind: "task", listName: "1811", title: "Call Ephraim about steel #1811", due: laToday, text: "Brian says you'd call." },
    { kind: "due", taskNum: 2, due: "2026-12-01" },
    { kind: "complete", taskNum: 3 },
    { kind: "note", taskNum: 999, text: "missing task" },
  ] } });
  assert.equal(q.status, 201, q.text);
  assert.equal(q.j.value[4].error, "task not found");
  const pend = (await call(DEV, "/api/suggestions")).j.value;
  assert.equal(pend.length, 4);
  const by = Object.fromEntries(pend.map((s) => [s.kind, s]));
  assert.equal(by.task.list_name, "1811 Clark", "list matched by partial name");
  assert.equal(by.note.task_num, 1);

  assert.equal((await call(DEV, `/api/suggestions/${by.note.id}/accept`, { method: "POST", body: {} })).status, 200);
  const notes = (await call(DEV, "/api/notes?task=T-A")).j.value;
  assert.equal(notes[0].text, "Jose confirmed Monday install.");
  assert.equal(notes[0].who, "Jose");

  const acc = await call(DEV, `/api/suggestions/${by.task.id}/accept`, { method: "POST", body: { title: "Call Ephraim re steel #1811" } });
  assert.equal(acc.status, 200, acc.text);
  const nt = (await call(DEV, `/api/tasks/by-num/${acc.j.num}`)).j;
  assert.equal(nt.title, "Call Ephraim re steel #1811", "edited title used");
  assert.match(nt.body.content, /Brian says you'd call\./);
  assert.equal(nt.dueDateTime.dateTime.slice(0, 10), laToday);

  await call(DEV, `/api/suggestions/${by.due.id}/accept`, { method: "POST", body: {} });
  assert.equal((await call(DEV, "/api/tasks/by-num/2")).j.dueDateTime.dateTime.slice(0, 10), "2026-12-01");
  assert.equal((await call(DEV, `/api/suggestions/${by.complete.id}/dismiss`, { method: "POST", body: {} })).status, 200);
  assert.equal((await call(DEV, "/api/tasks/by-num/3")).j.status, "notStarted", "dismissed = untouched");
  assert.equal((await call(DEV, `/api/suggestions/${by.complete.id}/accept`, { method: "POST", body: {} })).status, 409, "can't decide twice");
  assert.equal((await call(DEV, "/api/suggestions")).j.value.length, 0);
});

test("automation tokens (real auth server)", async () => {
  // tokens can only be made from a passkey session; without one the API is closed
  assert.equal((await call(AUTH, "/api/auth/tokens", { method: "POST", body: { name: "x" } })).status, 401);
  assert.equal((await call(AUTH, "/api/suggestions", { headers: { authorization: "Bearer st_" + "x".repeat(40) } })).status, 401, "unknown token refused");
});
