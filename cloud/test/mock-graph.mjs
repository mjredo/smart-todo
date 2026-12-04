/* A tiny stand-in for Microsoft Graph's SharePoint list API, enough for the sync:
 * client-credentials token, site by path, lists, columns, items (paged), $batch.
 * Point the worker at it with GRAPH_BASE / LOGIN_BASE in .dev.vars. */
import http from "node:http";

export function startMockGraph(port = 8790) {
  const state = {
    tokens: 0,
    calls: [],
    failWrites: 0,              // the next N item writes answer 503
    lists: {
      "L-task": { displayName: "Task List", next: 1000, items: {} },
      "L-log": { displayName: "Contact Log", next: 5000, items: {} },
    },
  };
  const cols = {
    "L-task": [
      { name: "Title", displayName: "Title", text: {} },
      { name: "DueDate", displayName: "Due Date", dateTime: { format: "dateOnly" } },
      { name: "Status", displayName: "Status", choice: { choices: ["Not Started", "In Progress", "Completed", "Cancelled"] } },
      { name: "WaitingOn", displayName: "Waiting On", text: {} },
      { name: "LastNote", displayName: "Last Note", text: { allowMultipleLines: true } },
      { name: "Description", displayName: "Description", text: { allowMultipleLines: true } },
      { name: "SmartTodoId", displayName: "SmartTodoId", text: {} },
      { name: "TodoId", displayName: "TodoId", text: {} },
      { name: "Created", displayName: "Created", dateTime: {}, readOnly: true },
    ],
    "L-log": [
      { name: "Title", displayName: "Title", text: {} },
      { name: "Date", displayName: "Date", dateTime: { format: "dateTime" } },
      { name: "Notes", displayName: "Notes", text: { allowMultipleLines: true } },
      { name: "TaskNo", displayName: "Task No", number: {} },
      { name: "EntryType", displayName: "Entry Type", choice: { choices: ["Note", "Call", "Site visit", "Time"] } },
      { name: "Person", displayName: "Person", text: {} },
      { name: "Source", displayName: "Source", choice: { choices: ["Smart To Do", "Manual", "Flow"] } },
      { name: "SmartTodoId", displayName: "SmartTodoId", text: {} },
    ],
  };
  // Who changed an item: this app (client credentials) or a person.
  const APP = { application: { id: "cce7b33a-e049-4ee1-9859-a8d6a6b38a0e", displayName: "Smart To Do" } };
  const PERSON = { user: { displayName: "Manoj Narang" } };
  const OLD = "2026-09-01T10:00:00Z";
  const seed = (id, fields) => ({ id, fields: { ...fields, Created: OLD, Modified: OLD }, lastModifiedBy: PERSON });
  // an item the old flows already created for imported task T-OLD
  state.lists["L-task"].items["312"] = seed("312", { Title: "Old title from flow", TodoId: "T-OLD", Status: "In Progress" });
  state.lists["L-task"].items["313"] = seed("313", { Title: "Someone else's item", TodoId: "NOT-OURS" });
  state.lists["L-task"].items["314"] = seed("314", { Title: "Another", TodoId: "" });
  // A person working in SharePoint directly (the fallback): edit an item, or add one.
  state.userEdit = (list, id, fields) => { const it = state.lists[list].items[id]; Object.assign(it.fields, fields, { Modified: new Date().toISOString() }); it.lastModifiedBy = PERSON; return it; };
  state.userAdd = (list, fields) => { const L = state.lists[list], id = String(L.next++), t = new Date().toISOString(); L.items[id] = { id, fields: { ...fields, Created: t, Modified: t }, lastModifiedBy: PERSON }; return L.items[id]; };

  const base = `http://127.0.0.1:${port}`;

  function handle(method, path, body) {
    const u = new URL(path, base);
    const p = u.pathname.replace(/^\/v1\.0/, "");
    state.calls.push(method + " " + p);
    let m;
    if (method === "GET" && /^\/sites\/[^/]+:\/sites\/627$/.test(p)) return [200, { id: "site627", webUrl: "https://mjtest.sharepoint.com/sites/627" }];
    if (method === "GET" && p === "/sites/site627/lists") return [200, { value: Object.entries(state.lists).map(([id, l]) => ({ id, displayName: l.displayName, name: l.displayName.replace(/ /g, "") })) }];
    if (method === "GET" && (m = p.match(/^\/sites\/site627\/lists\/([^/]+)\/columns$/))) return [200, { value: cols[m[1]] }];
    if ((m = p.match(/^\/sites\/site627\/lists\/([^/]+)\/items(?:\/(\d+))?(\/fields)?$/))) {
      const L = state.lists[m[1]];
      if (!L) return [404, { error: { message: "list not found" } }];
      if (method === "GET" && !m[2]) {
        let all = Object.values(L.items);
        const f = (u.searchParams.get("$filter") || "").match(/^fields\/Modified ge '([^']+)'$/);
        if (u.searchParams.get("$filter") && !f) return [400, { error: { message: "mock: unsupported $filter" } }];
        if (f) all = all.filter((it) => Date.parse(it.fields.Modified || "") >= Date.parse(f[1]));
        const skip = +(u.searchParams.get("skip") || 0);
        const page = all.slice(skip, skip + 2); // small pages to exercise nextLink
        const out = { value: page.map((it) => ({ id: it.id, lastModifiedBy: it.lastModifiedBy, fields: { ...it.fields } })) };
        if (skip + 2 < all.length) { const nu = new URL(u); nu.searchParams.set("skip", String(skip + 2)); out["@odata.nextLink"] = `${base}${nu.pathname}${nu.search}`; }
        return [200, out];
      }
      if (method !== "GET" && state.failWrites > 0) { state.failWrites--; return [503, { error: { message: "Service unavailable (mock)" } }]; }
      if (method === "POST" && !m[2]) {
        const id = String(L.next++), t = new Date().toISOString();
        L.items[id] = { id, fields: { ...body.fields, Created: t, Modified: t }, lastModifiedBy: APP };
        return [201, { id, fields: L.items[id].fields }];
      }
      const it = L.items[m[2]];
      if (!it) return [404, { error: { message: "Item does not exist" } }];
      if (method === "PATCH" && m[3]) { Object.assign(it.fields, body, { Modified: new Date().toISOString() }); it.lastModifiedBy = APP; return [200, it.fields]; }
      if (method === "DELETE" && !m[3]) { delete L.items[m[2]]; return [204, null]; }
    }
    return [404, { error: { message: "mock: no route " + method + " " + p } }];
  }

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const send = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(obj == null ? "" : JSON.stringify(obj)); };
      if (req.method === "POST" && /\/oauth2\/v2\.0\/token$/.test(req.url)) {
        const f = new URLSearchParams(raw);
        if (f.get("grant_type") !== "client_credentials" || !f.get("client_secret")) return send(400, { error: "invalid_request" });
        state.tokens++;
        return send(200, { access_token: "mock-token", expires_in: 3600, token_type: "Bearer" });
      }
      if (req.headers.authorization !== "Bearer mock-token") return send(401, { error: { message: "no token" } });
      const body = raw ? JSON.parse(raw) : undefined;
      if (req.method === "POST" && req.url === "/v1.0/$batch") {
        if (body.requests.length > 20) return send(400, { error: { message: "too many requests in batch" } });
        const responses = body.requests.map((r) => {
          const [status, b] = handle(r.method, "/v1.0" + r.url, r.body);
          return { id: r.id, status, body: b };
        });
        return send(200, { responses });
      }
      const [status, b] = handle(req.method, req.url, body);
      send(status, b);
    });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ state, close: () => new Promise((r) => server.close(r)) })));
}
