/* SharePoint sync against the mock Graph server (test/mock-graph.mjs). Needs the
 * cloud-dev server started with GRAPH_BASE / LOGIN_BASE / CLIENT_SECRET from .dev.vars. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startMockGraph } from "./mock-graph.mjs";

const DEV = process.env.DEV_URL || "http://localhost:8787";
let mock;

async function call(path, { method = "GET", body } = {}) {
  const r = await fetch(DEV + path, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch (_) {}
  return { status: r.status, j, text };
}
/* Run passes until the queue is empty (linking takes a few pages). */
async function drain(max = 12) {
  let last;
  for (let i = 0; i < max; i++) {
    last = (await call("/api/sharepoint/run", { method: "POST" })).j;
    const st = (await call("/api/sharepoint")).j;
    if (!st.queue.pending && st.sites.every((s) => !s.enabled || s.linkState === "done")) return last;
  }
  return last;
}
const task = () => mock.state.lists["L-task"].items;
const log = () => Object.values(mock.state.lists["L-log"].items);
const byTodo = (id) => Object.values(task()).find((it) => it.fields.SmartTodoId === id);

before(async () => { mock = await startMockGraph(8790); });
after(async () => { await mock.close(); });

test("SharePoint sync: link, create, notes to Contact Log, retry, complete, delete", async () => {
  await call("/api/sharepoint/sites/P627", { method: "DELETE" }); // clean slate from earlier runs (404 is fine)
  const imp = await call("/api/import?mode=replace", { method: "POST", body: { format: "todo-export", lists: [
    { id: "P627", displayName: "627 Broadway", tasks: [
      { id: "T-OLD", title: "Interior doors #627", createdDateTime: "2026-09-01T10:00:00Z", body: { content: "Oct 6, 2026, 9:14 AM\nOld note, before sync.", contentType: "text" } },
      { id: "T-DONE", title: "Finished long ago", status: "completed", createdDateTime: "2026-08-01T10:00:00Z", completedDateTime: { dateTime: "2026-08-02T10:00:00.0000000", timeZone: "UTC" } },
      { id: "T-NEW", title: "Kitchen measurement", createdDateTime: "2026-09-02T10:00:00Z", dueDateTime: { dateTime: "2026-12-01T00:00:00.0000000", timeZone: "UTC" } },
    ] },
    { id: "PHOME", displayName: "Home", tasks: [{ id: "T-HOME", title: "Not a project", createdDateTime: "2026-09-03T10:00:00Z" }] },
  ] } });
  assert.equal(imp.status, 200, imp.text);

  // link the list to the site; Check runs automatically and maps the columns
  const put = await call("/api/sharepoint/sites/P627", { method: "PUT", body: { siteUrl: "https://mjtest.sharepoint.com/sites/627", label: "627", taskList: "Task List", logList: "Contact Log", enabled: true } });
  assert.equal(put.status, 200, put.text);
  const f = put.j.site.fields, lf = put.j.site.logFields;
  assert.equal(f.title, "Title");
  assert.equal(f.due, "DueDate");
  assert.equal(f.status, "Status");
  assert.equal(f.statusOpen, "Not Started");
  assert.equal(f.statusDone, "Completed");
  assert.equal(f.todoId, "TodoId");
  assert.equal(f.smartTodoId, "SmartTodoId");
  assert.ok(!Object.values(f).includes("Created"), "read-only columns are never mapped");
  assert.equal(lf.text, "Notes");
  assert.equal(lf.taskNo, "TaskNo");
  assert.equal(lf.taskNoType, "number");
  assert.equal(lf.entryTypeNote, "Note");
  assert.equal(lf.sourceValue, "Smart To Do");

  const r1 = await drain();
  assert.ok(!r1.errors || !r1.errors.length, JSON.stringify(r1));

  // the existing item was linked and updated, not duplicated
  assert.equal(task()["312"].fields.SmartTodoId, "T-OLD");
  assert.equal(task()["312"].fields.Title, "Interior doors #627", "title as typed, #tags kept");
  assert.equal(task()["312"].fields.Status, "In Progress", "an open item's own status is left alone");
  assert.equal(task()["313"].fields.Title, "Someone else's item", "items that aren't ours are untouched");
  // the open task without an item was created; the long-finished one was not
  const nw = byTodo("T-NEW");
  assert.ok(nw, "T-NEW created");
  assert.equal(nw.fields.TodoId, "T-NEW");
  assert.equal(nw.fields.DueDate, "2026-12-01T12:00:00Z");
  assert.ok(!byTodo("T-DONE"), "completed history isn't re-created");
  assert.ok(!byTodo("T-HOME"), "unlinked lists stay out");
  assert.equal(log().length, 0, "notes from before sync started aren't copied");

  const refs = (await call("/api/sharepoint/refs")).j.value;
  assert.deepEqual(refs["T-OLD"], { label: "627", itemId: "312" });

  // a new note → one Contact Log row with the SharePoint task number
  await call("/api/tasks/T-OLD/notes", { method: "POST", body: { text: "Jose will send the door schedule Friday.", who: "Jose" } });
  await drain();
  assert.equal(log().length, 1);
  const row = log()[0].fields;
  assert.equal(row.TaskNo, 312);
  assert.equal(row.Notes, "Jose will send the door schedule Friday.");
  assert.equal(row.Person, "Jose");
  assert.equal(row.EntryType, "Note");
  assert.equal(row.Source, "Smart To Do");
  assert.match(row.SmartTodoId, /^T-OLD\|/);
  assert.match(task()["312"].fields.LastNote, /door schedule Friday/);

  // editing that entry updates the same row
  const t = (await call("/api/me/todo/lists/P627/tasks/T-OLD")).j;
  const edited = t.body.content.replace("Friday.", "Friday, plus hardware list.");
  await call("/api/me/todo/lists/P627/tasks/T-OLD", { method: "PATCH", body: { body: { content: edited, contentType: "text" } } });
  await drain();
  assert.equal(log().length, 1, "edit doesn't duplicate");
  assert.equal(log()[0].fields.Notes, "Jose will send the door schedule Friday, plus hardware list.");

  // SharePoint is down for one write: the task stays queued with the error, then a retry sends it once
  mock.state.failWrites = 1;
  await call("/api/tasks/T-NEW/notes", { method: "POST", body: { text: "⏱ 0h 45m  (2:00 PM–2:45 PM)" } });
  const failRun = (await call("/api/sharepoint/run", { method: "POST" })).j;
  assert.ok(failRun.errors.some((e) => e.taskId === "T-NEW" && /503/.test(e.error)), JSON.stringify(failRun));
  const st = (await call("/api/sharepoint")).j;
  assert.equal(st.queue.failing, 1);
  assert.match(st.queue.errors[0].error, /503/);
  const retry = (await call("/api/sharepoint/retry", { method: "POST" })).j;
  assert.ok(!retry.errors.length, JSON.stringify(retry));
  await drain();
  const timeRows = log().filter((r) => r.fields.EntryType === "Time");
  assert.equal(timeRows.length, 1, "sent exactly once after the retry");
  assert.equal(timeRows[0].fields.TaskNo, Number(nw.id));
  assert.equal((await call("/api/sharepoint")).j.queue.pending, 0);

  // nothing changed → nothing written
  const before = mock.state.calls.length;
  await call("/api/me/todo/lists/P627/tasks/T-NEW", { method: "PATCH", body: { importance: "high" } }); // not a mapped field
  await drain();
  assert.equal(mock.state.calls.filter((c, i) => i >= before && !c.startsWith("GET")).length, 0, "unchanged item isn't rewritten");

  // inbox can name a task the way the briefing does: "627-<SharePoint id>"
  const sug = await call("/api/suggestions", { method: "POST", body: { source: "test", items: [{ kind: "note", spRef: "627-" + nw.id, text: "From the briefing" }] } });
  assert.equal(sug.status, 201, sug.text);
  assert.ok(!sug.j.value[0].error, JSON.stringify(sug.j));
  await call(`/api/suggestions/${sug.j.value[0].id}/dismiss`, { method: "POST" });

  // completed → marked Completed, kept
  await call("/api/me/todo/lists/P627/tasks/T-NEW", { method: "PATCH", body: { status: "completed" } });
  await drain();
  assert.equal(byTodo("T-NEW").fields.Status, "Completed");
  // reopened → back to the open status
  await call("/api/me/todo/lists/P627/tasks/T-NEW", { method: "PATCH", body: { status: "notStarted" } });
  await drain();
  assert.equal(byTodo("T-NEW").fields.Status, "Not Started");
  await call("/api/me/todo/lists/P627/tasks/T-NEW", { method: "PATCH", body: { status: "completed" } });
  await drain();
  assert.equal(byTodo("T-NEW").fields.Status, "Completed");

  // deleted → item removed; its Contact Log rows (project history) stay
  await call("/api/me/todo/lists/P627/tasks/T-OLD", { method: "DELETE" });
  await drain();
  assert.ok(!task()["312"], "item 312 deleted");
  assert.equal(log().length, 2, "history rows kept");

  // moved into the project list → created there
  await call("/api/tasks/T-HOME/move", { method: "POST", body: { listId: "P627" } });
  await drain();
  assert.ok(byTodo("T-HOME"), "moved task created on the site");

  // someone deletes the item in SharePoint → it's created again, with no error
  const homeId = byTodo("T-HOME").id;
  delete task()[homeId];
  await call("/api/me/todo/lists/P627/tasks/T-HOME", { method: "PATCH", body: { title: "Not a project, renamed" } });
  const again = await drain();
  assert.ok(!again.errors || !again.errors.length, JSON.stringify(again));
  assert.equal(byTodo("T-HOME").fields.Title, "Not a project, renamed");
  assert.equal((await call("/api/sharepoint")).j.queue.failing, 0);

  // pausing a site leaves SharePoint alone
  await call("/api/sharepoint/sites/P627", { method: "PUT", body: { enabled: false } });
  const n0 = Object.keys(task()).length;
  await call("/api/me/todo/lists/P627/tasks/T-HOME", { method: "DELETE" });
  await call("/api/sharepoint/run", { method: "POST" });
  assert.equal(Object.keys(task()).length, n0, "paused: nothing deleted");
  // ...and turning it back on catches up on what happened meanwhile
  await call("/api/sharepoint/sites/P627", { method: "PUT", body: { enabled: true } });
  await drain();
  assert.ok(!byTodo("T-HOME"), "deleted while paused → removed after resuming");
});

test("SharePoint sync: list without a To Do id column matches by title (no duplicates)", async () => {
  // P627 is still linked and on from the test above. Replacing everything by import must
  // drop those links, not delete their SharePoint items.
  await call("/api/sharepoint/sites/P1811", { method: "DELETE" });
  const before = mock.state.calls.length;
  const imp = await call("/api/import?mode=replace", { method: "POST", body: { format: "todo-export", lists: [
    { id: "P1811", displayName: "1811", tasks: [
      { id: "T-A", title: "Another #site", createdDateTime: "2026-09-01T10:00:00Z" },
      { id: "T-B", title: "someone ELSE's item!", createdDateTime: "2026-09-01T10:00:00Z" },
      { id: "T-C", title: "Brand new task", createdDateTime: "2026-09-01T10:00:00Z" },
      { id: "T-D", title: "Done long ago", status: "completed", createdDateTime: "2026-08-01T10:00:00Z" },
    ] },
  ] } });
  assert.equal(imp.status, 200, imp.text);
  await call("/api/sharepoint/run", { method: "POST" });
  assert.ok(!mock.state.calls.slice(before).some((c) => c.startsWith("DELETE")), "import deletes nothing in SharePoint");
  assert.ok(!(await call("/api/sharepoint")).j.sites.some((x) => x.listId === "P627"), "link for the vanished list dropped");
  // the real Tasks list has no To Do id column: map only title + status
  const fields = { title: "Title", status: "Status", statusOpen: "Not Started", statusDone: "Completed" };
  const put = await call("/api/sharepoint/sites/P1811", { method: "PUT", body: { siteUrl: "https://mjtest.sharepoint.com/sites/627", label: "1811", taskList: "Task List", logList: "", fields } });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.j.site.matchBy, "todoId");
  assert.equal((await call("/api/sharepoint/sites/P1811/check", { method: "POST" })).status, 200);

  const pv = (await call("/api/sharepoint/sites/P1811/preview")).j;
  assert.equal(pv.mode, "title", "falls back to the title");
  assert.deepEqual(pv.link.map((x) => x.itemId).sort(), ["313", "314"]);
  assert.deepEqual(pv.create.map((x) => x.task), ["Brand new task"]);
  assert.equal(pv.skipCompleted, 1);

  const n0 = Object.keys(task()).length;
  await call("/api/sharepoint/sites/P1811", { method: "PUT", body: { enabled: true } });
  const r = await drain();
  assert.ok(!r.errors || !r.errors.length, JSON.stringify(r));
  assert.equal(Object.keys(task()).length, n0 + 1, "only the missing task was created");
  assert.equal(task()["314"].fields.Title, "Another #site");
  assert.equal(task()["313"].fields.Title, "someone ELSE's item!");
  assert.ok(Object.values(task()).some((it) => it.fields.Title === "Brand new task"));
  assert.ok(!Object.values(task()).some((it) => it.fields.Title === "Done long ago"));
});

test("SharePoint → app: edits, new items and Contact Log rows made in SharePoint come back (fallback)", async () => {
  await call("/api/sharepoint/sites/P1811", { method: "DELETE" });
  const imp = await call("/api/import?mode=replace", { method: "POST", body: { format: "todo-export", lists: [
    { id: "P900", displayName: "900 Pull", tasks: [
      { id: "T-X", title: "Pull test task", createdDateTime: "2026-09-01T10:00:00Z", dueDateTime: { dateTime: "2026-12-10T00:00:00.0000000", timeZone: "UTC" } },
    ] },
  ] } });
  assert.equal(imp.status, 200, imp.text);
  const put = await call("/api/sharepoint/sites/P900", { method: "PUT", body: { siteUrl: "https://mjtest.sharepoint.com/sites/627", label: "900", taskList: "Task List", logList: "Contact Log", enabled: true } });
  assert.equal(put.status, 200, put.text);
  let r = await drain();
  assert.ok(!r.errors || !r.errors.length, JSON.stringify(r));
  const item = byTodo("T-X");
  assert.ok(item, "pushed first");
  const get = async () => (await call("/api/me/todo/lists/P900/tasks/T-X")).j;
  const writesTo = (from, id) => mock.state.calls.slice(from).filter((c) => !c.startsWith("GET") && c.includes("/items/" + id)).length;

  // our own writes never come back as "edits"
  await drain();
  assert.equal((await get()).title, "Pull test task");

  // someone edits the item in SharePoint: title, due date, done
  mock.state.userEdit("L-task", item.id, { Title: "Pull test task (edited in SharePoint)", DueDate: "2026-12-15T08:00:00Z", Status: "Completed" });
  let mark = mock.state.calls.length;
  r = await drain();
  assert.ok(!r.errors || !r.errors.length, JSON.stringify(r));
  let t = await get();
  assert.equal(t.title, "Pull test task (edited in SharePoint)");
  assert.equal(t.dueDateTime.dateTime.slice(0, 10), "2026-12-15");
  assert.equal(t.status, "completed");
  assert.ok(t.completedDateTime, "completed date set");
  assert.equal(writesTo(mark, item.id), 0, "the item isn't written back after an edit made there");
  const hist = (await call("/api/tasks/T-X/history")).j.value;
  assert.ok(hist.some((e) => e.kind === "sharepoint-edit"), "history says it came from SharePoint");
  assert.ok(hist.some((e) => e.kind === "completed"));

  // reopened in SharePoint → reopened here
  mock.state.userEdit("L-task", item.id, { Status: "Not Started" });
  await drain();
  t = await get();
  assert.equal(t.status, "notStarted");
  assert.ok(!t.completedDateTime);

  // reading again changes nothing (cursor + idempotent)
  const n0 = (await call("/api/tasks/T-X/history")).j.value.length;
  await drain(); await drain();
  assert.equal((await call("/api/tasks/T-X/history")).j.value.length, n0, "no repeat edits");

  // an item added in SharePoint becomes a task in that list, then gets its SmartTodoId
  const added = mock.state.userAdd("L-task", { Title: "Added in SharePoint", DueDate: "2026-12-20T08:00:00Z", Status: "Not Started" });
  await drain();
  const tasks = (await call("/api/me/todo/lists/P900/tasks")).j.value;
  const nt = tasks.find((x) => x.title === "Added in SharePoint");
  assert.ok(nt, "task created from the SharePoint item");
  assert.equal(nt.dueDateTime.dateTime.slice(0, 10), "2026-12-20");
  assert.equal(task()[added.id].fields.SmartTodoId, nt.id, "linked, not duplicated");
  assert.equal(Object.values(task()).filter((it) => it.fields.Title === "Added in SharePoint").length, 1);
  await drain();
  assert.equal((await call("/api/me/todo/lists/P900/tasks")).j.value.filter((x) => x.title === "Added in SharePoint").length, 1, "not created twice");

  // old items from before sync began are never turned into tasks, even if edited now
  mock.state.userEdit("L-task", "313", { Title: "Someone else's item, edited" });
  await drain();
  assert.ok(!(await call("/api/me/todo/lists/P900/tasks")).j.value.some((x) => /Someone else/.test(x.title)));

  // a Contact Log row typed in SharePoint → a note on the task, not copied back to SharePoint
  const logsBefore = log().length;
  mock.state.userAdd("L-log", { Title: "Brian call", Notes: "Called Brian from SharePoint — inspection moved to Tuesday.", TaskNo: Number(item.id), Person: "Manoj" });
  mark = mock.state.calls.length;
  r = await drain();
  assert.ok(!r.errors || !r.errors.length, JSON.stringify(r));
  t = await get();
  assert.match(t.body.content, /^[A-Z][a-z]{2} \d+, \d{4}.*👤 Manoj\nCalled Brian from SharePoint/, "newest entry, with who");
  assert.equal(log().length, logsBefore + 1, "no duplicate row in Contact Log");
  assert.ok(!mock.state.calls.slice(mark).some((c) => c.startsWith("POST") && c.includes("L-log")), "nothing posted to Contact Log for it");
  assert.match(task()[item.id].fields.LastNote, /Called Brian from SharePoint/, "Last Note column follows");
  await drain();
  assert.equal(log().length, logsBefore + 1);
  assert.equal((t.body.content.match(/Called Brian from SharePoint/g) || []).length, 1, "note added once");

  // Description carries the whole log, newest first, like the old flows wrote it
  assert.match(task()[item.id].fields.Description, /^[A-Z][a-z]{2} \d+, \d{4}.*\nCalled Brian from SharePoint/);
  // typing a note at the top of Description in SharePoint → a new entry, which then gets its own Contact Log row
  const desc = task()[item.id].fields.Description;
  mock.state.userEdit("L-task", item.id, { Description: "Gate code changed to 4471.\n\n────────────────────\n\n" + desc });
  const logs2 = log().length;
  r = await drain();
  assert.ok(!r.errors || !r.errors.length, JSON.stringify(r));
  t = await get();
  assert.match(t.body.content, /^[A-Z][a-z]{2} \d+, \d{4}[^\n]*\nGate code changed to 4471\.\n\n─+\n\n[A-Z][a-z]{2} \d+, \d{4}.*👤 Manoj\nCalled Brian/, "added above the log as its own entry");
  assert.equal((t.body.content.match(/Gate code changed/g) || []).length, 1);
  assert.equal(log().length, logs2 + 1, "the new entry goes to Contact Log once");
  assert.ok(log().some((x) => x.fields.Notes === "Gate code changed to 4471."));
  assert.equal((task()[item.id].fields.Description.match(/Gate code changed/g) || []).length, 1, "Description rewritten in the app's format, no doubling");
  await drain();
  assert.equal(((await get()).body.content.match(/Gate code changed/g) || []).length, 1, "stable on the next pass");

  // a note added in the app afterwards still goes out as its own row
  await call("/api/tasks/T-X/notes", { method: "POST", body: { text: "App note after the fallback." } });
  await drain();
  assert.ok(log().some((x) => x.fields.Notes === "App note after the fallback."));
  assert.match(task()[item.id].fields.Description, /^[A-Z][a-z]{2} \d+, \d{4}[^\n]*\nApp note after the fallback\./);
});
