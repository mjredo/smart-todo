/* End-to-end tests against two local `wrangler dev` servers:
 *   AUTH = :8788 with real passkey checks (a software authenticator stands in for the phone)
 *   DEV  = :8787 with DEV_NO_AUTH=1, for the task API itself
 * Run:  npm test   (both servers must be running — see .claude/launch.json)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";

const AUTH = process.env.AUTH_URL || "http://localhost:8788";
const DEV = process.env.DEV_URL || "http://localhost:8787";
const vars = Object.fromEntries(fs.readFileSync(new URL("../.dev.vars", import.meta.url), "utf8").split(/\r?\n/).filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

/* ---------- tiny CBOR encoder (enough for WebAuthn) ---------- */
function cborHead(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b;
}
function cbor(v) {
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.concat([cborHead(2, v.length), Buffer.from(v)]);
  if (typeof v === "number") return v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v);
  if (typeof v === "string") { const b = Buffer.from(v, "utf8"); return Buffer.concat([cborHead(3, b.length), b]); }
  if (v instanceof Map) return Buffer.concat([cborHead(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  if (typeof v === "object") return cbor(new Map(Object.entries(v)));
  throw new Error("cbor: unsupported");
}
const b64u = (b) => Buffer.from(b).toString("base64url");
const sha = (b) => crypto.createHash("sha256").update(b).digest();

class SoftAuthenticator {
  constructor(origin) {
    this.origin = origin;
    this.rpId = new URL(origin).hostname;
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.priv = privateKey;
    const jwk = publicKey.export({ format: "jwk" });
    this.x = Buffer.from(jwk.x, "base64url");
    this.y = Buffer.from(jwk.y, "base64url");
    this.credId = crypto.randomBytes(16);
    this.count = 0;
  }
  create(opts) {
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: opts.challenge, origin: this.origin, crossOrigin: false }));
    const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, this.x], [-3, this.y]]));
    const len = Buffer.alloc(2); len.writeUInt16BE(this.credId.length);
    const authData = Buffer.concat([sha(this.rpId), Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), len, this.credId, cose]);
    const att = cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
    this.userId = opts.user.id;
    return { id: b64u(this.credId), rawId: b64u(this.credId), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64u(clientData), attestationObject: b64u(att), transports: ["internal"] } };
  }
  get(opts) {
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: opts.challenge, origin: this.origin, crossOrigin: false }));
    const cnt = Buffer.alloc(4); cnt.writeUInt32BE(++this.count);
    const authData = Buffer.concat([sha(this.rpId), Buffer.from([0x05]), cnt]);
    const signature = crypto.sign("sha256", Buffer.concat([authData, sha(clientData)]), this.priv);
    return { id: b64u(this.credId), rawId: b64u(this.credId), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(signature), userHandle: this.userId } };
  }
}

async function call(base, path, { method = "GET", body, cookie, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  if (body !== undefined && !raw) h["content-type"] = "application/json";
  const r = await fetch(base + path, { method, headers: h, body: raw ? body : body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch (_) {}
  const sc = r.headers.get("set-cookie");
  return { status: r.status, j, text, cookie: sc ? sc.split(";")[0] : null, headers: r.headers };
}

/* ======================= passkey sign-in ======================= */
test("passkeys: first setup, sign-in, session, logout", async () => {
  const s0 = await call(AUTH, "/api/auth/status");
  assert.equal(s0.status, 200);
  assert.equal(s0.j.signedIn, false);
  assert.equal(s0.j.dev, false, "auth server must not be in dev-bypass mode");

  assert.equal((await call(AUTH, "/api/me/todo/lists")).status, 401, "API locked without a session");
  assert.equal((await call(AUTH, "/api/auth/register/options", { method: "POST", body: { setupCode: "WRONG" } })).status, 403);

  const dev = new SoftAuthenticator(AUTH);
  const o = await call(AUTH, "/api/auth/register/options", { method: "POST", body: { setupCode: vars.SETUP_CODE } });
  assert.equal(o.status, 200, o.text);
  const v = await call(AUTH, "/api/auth/register/verify", { method: "POST", body: { challengeId: o.j.challengeId, response: dev.create(o.j.options), name: "test device" } });
  assert.equal(v.status, 200, v.text);
  assert.ok(v.cookie, "session cookie set");
  assert.equal((await call(AUTH, "/api/me/todo/lists", { cookie: v.cookie })).status, 200);

  // a challenge can't be replayed
  assert.equal((await call(AUTH, "/api/auth/register/verify", { method: "POST", body: { challengeId: o.j.challengeId, response: dev.create(o.j.options) } })).status, 400);

  // sign in again from scratch with the passkey
  const lo = await call(AUTH, "/api/auth/login/options", { method: "POST", body: {} });
  const lv = await call(AUTH, "/api/auth/login/verify", { method: "POST", body: { challengeId: lo.j.challengeId, response: dev.get(lo.j.options) } });
  assert.equal(lv.status, 200, lv.text);
  const ck = lv.cookie;
  assert.equal((await call(AUTH, "/api/auth/status", { cookie: ck })).j.signedIn, true);

  // a forged signature fails
  const lo2 = await call(AUTH, "/api/auth/login/options", { method: "POST", body: {} });
  const bad = dev.get(lo2.j.options);
  bad.response.signature = b64u(crypto.randomBytes(70));
  assert.equal((await call(AUTH, "/api/auth/login/verify", { method: "POST", body: { challengeId: lo2.j.challengeId, response: bad } })).status, 401);

  // an unknown passkey fails
  const other = new SoftAuthenticator(AUTH);
  other.userId = dev.userId;
  const lo3 = await call(AUTH, "/api/auth/login/options", { method: "POST", body: {} });
  assert.equal((await call(AUTH, "/api/auth/login/verify", { method: "POST", body: { challengeId: lo3.j.challengeId, response: other.get(lo3.j.options) } })).status, 401);

  // writes from another site are refused even with the cookie
  assert.equal((await call(AUTH, "/api/me/todo/lists", { method: "POST", cookie: ck, body: { displayName: "x" }, headers: { origin: "https://evil.example" } })).status, 403);

  // a signed-in device may add a passkey without the setup code
  assert.equal((await call(AUTH, "/api/auth/register/options", { method: "POST", cookie: ck, body: {} })).status, 200);
  // the last passkey can't be removed
  const pk = await call(AUTH, "/api/auth/passkeys", { cookie: ck });   // earlier runs leave passkeys: keep only this one
  for (const k of pk.j.value.filter((k) => k.id !== dev.create({ challenge: "x", user: { id: dev.userId } }).id))
    assert.equal((await call(AUTH, "/api/auth/passkeys/" + encodeURIComponent(k.id), { method: "DELETE", cookie: ck })).status, 200);
  const left = (await call(AUTH, "/api/auth/passkeys", { cookie: ck })).j.value;
  assert.equal(left.length, 1);
  assert.equal((await call(AUTH, "/api/auth/passkeys/" + encodeURIComponent(left[0].id), { method: "DELETE", cookie: ck })).status, 400);

  // automation token: made from a passkey session, works as Bearer, can't manage sign-in
  const tk = await call(AUTH, "/api/auth/tokens", { method: "POST", cookie: ck, body: { name: "briefing" } });
  assert.equal(tk.status, 201, tk.text);
  const bearer = { authorization: "Bearer " + tk.j.token };
  assert.equal((await call(AUTH, "/api/suggestions", { headers: bearer })).status, 200);
  assert.equal((await call(AUTH, "/api/auth/tokens", { method: "POST", headers: bearer, body: { name: "x" } })).status, 403);
  assert.equal((await call(AUTH, "/api/auth/register/options", { method: "POST", headers: bearer, body: {} })).status, 403, "token can't add a passkey");
  const toks = (await call(AUTH, "/api/auth/tokens", { cookie: ck })).j.value;
  await call(AUTH, "/api/auth/tokens/" + encodeURIComponent(toks[0].id), { method: "DELETE", cookie: ck });
  assert.equal((await call(AUTH, "/api/suggestions", { headers: bearer })).status, 401, "revoked");

  const out = await call(AUTH, "/api/auth/logout", { method: "POST", cookie: ck });
  assert.equal(out.status, 200);
  assert.equal((await call(AUTH, "/api/me/todo/lists", { cookie: ck })).status, 401, "session gone after logout");
  // the app shell itself stays public (it holds no data)
  assert.equal((await call(AUTH, "/")).status, 200);
});

/* ======================= task API ======================= */
const today = new Date().toISOString().slice(0, 10);
const EXPORT = {
  format: "todo-export",
  version: 1,
  lists: [
    { id: "LIST-A==", displayName: "627 Broadway", wellknownListName: "defaultList", tasks: [
      { id: "TASK-1==", title: "Pay water bill #bills #627", status: "notStarted", importance: "high", createdDateTime: "2026-10-01T10:00:00Z", lastModifiedDateTime: "2026-10-02T10:00:00Z",
        body: { content: "Oct 6, 2026, 9:14 AM\nCalled the city.", contentType: "text" }, dueDateTime: { dateTime: today + "T00:00:00.0000000", timeZone: "UTC" },
        checklistItems: [{ id: "S1", displayName: "Find account #", isChecked: true }] },
      { id: "TASK-2==", title: "Weekly walk-through", status: "notStarted", importance: "normal", createdDateTime: "2026-10-01T10:00:00Z",
        dueDateTime: { dateTime: "2026-11-18T00:00:00.0000000", timeZone: "UTC" }, isReminderOn: true, reminderDateTime: { dateTime: "2026-11-18T15:00:00.0000000", timeZone: "UTC" },
        recurrence: { pattern: { type: "weekly", interval: 1, daysOfWeek: ["wednesday"] }, range: { type: "noEnd", startDate: "2026-11-18" } } },
      { id: "TASK-3==", title: "Old done thing", status: "completed", createdDateTime: "2026-09-01T10:00:00Z", completedDateTime: { dateTime: "2026-09-02T00:00:00.0000000", timeZone: "UTC" } },
    ] },
    { id: "LIST-B==", displayName: "Personal", tasks: [] },
  ],
  prefs: { "focus.json": { version: 2, lists: [{ id: "f1", name: "Morning", taskIds: ["TASK-1=="] }] }, "time-log.json": [{ taskId: "TASK-1==", ms: 60000, start: 1, end: 60001 }] },
};

test("task API: import, read, edit, repeat, steps, prefs, move, history, export", async () => {
  const imp = await call(DEV, "/api/import?mode=replace", { method: "POST", body: EXPORT });
  assert.equal(imp.status, 200, imp.text);
  assert.deepEqual([imp.j.lists, imp.j.tasks], [2, 3]);

  const lists = (await call(DEV, "/api/me/todo/lists")).j.value;
  assert.deepEqual(lists.map((l) => l.displayName), ["627 Broadway", "Personal"]);
  const A = encodeURIComponent("LIST-A==");
  let tasks = (await call(DEV, `/api/me/todo/lists/${A}/tasks?$top=100&$expand=checklistItems`)).j.value;
  assert.equal(tasks.length, 3);
  const t1 = tasks.find((t) => t.id === "TASK-1==");
  assert.equal(t1.body.content, "Oct 6, 2026, 9:14 AM\nCalled the city.");
  assert.equal(t1.checklistItems[0].displayName, "Find account #");
  assert.equal(t1.createdDateTime, "2026-10-01T10:00:00Z", "original dates kept");
  assert.deepEqual(t1.attachments, []);

  // prefs (was OneDrive app folder)
  const f = await call(DEV, "/api/me/drive/special/approot:/focus.json:/content");
  assert.equal(f.j.lists[0].taskIds[0], "TASK-1==");
  assert.equal((await call(DEV, "/api/me/drive/special/approot:/sidebar.json:/content")).status, 404, "missing file 404s like OneDrive");
  assert.equal((await call(DEV, "/api/me/drive/special/approot:/sidebar.json:/content", { method: "PUT", body: { favs: [] } })).status, 200);
  assert.deepEqual((await call(DEV, "/api/me/drive/special/approot:/sidebar.json:/content")).j, { favs: [] });

  // create + patch
  const c = await call(DEV, `/api/me/todo/lists/${A}/tasks`, { method: "POST", body: { title: "New #627", dueDateTime: { dateTime: today + "T00:00:00.0000000", timeZone: "UTC" } } });
  assert.equal(c.status, 201);
  assert.equal(c.j.status, "notStarted");
  const T = (id) => `/api/me/todo/lists/${A}/tasks/${encodeURIComponent(id)}`;
  const p = await call(DEV, T(c.j.id), { method: "PATCH", body: { title: "Renamed #627", dueDateTime: { dateTime: "2026-12-01T00:00:00.0000000", timeZone: "UTC" } } });
  assert.equal(p.j.title, "Renamed #627");
  assert.ok(p.j.lastModifiedDateTime);
  assert.equal((await call(DEV, T(c.j.id), { method: "PATCH", body: { dueDateTime: null } })).j.dueDateTime, undefined, "null clears a field");

  // complete / reopen
  const done = await call(DEV, T(c.j.id), { method: "PATCH", body: { status: "completed" } });
  assert.ok(done.j.completedDateTime && done.j.completedDateTime.dateTime);
  assert.equal((await call(DEV, T(c.j.id), { method: "PATCH", body: { status: "notStarted" } })).j.completedDateTime, undefined);

  // completing a repeating task creates the next one (Wed 18 Nov → Wed 25 Nov, reminder shifted too)
  await call(DEV, T("TASK-2=="), { method: "PATCH", body: { status: "completed" } });
  tasks = (await call(DEV, `/api/me/todo/lists/${A}/tasks`)).j.value;
  const nexts = tasks.filter((t) => t.title === "Weekly walk-through" && t.status !== "completed");
  assert.equal(nexts.length, 1, "one new occurrence");
  assert.equal(nexts[0].dueDateTime.dateTime.slice(0, 10), "2026-11-25");
  assert.equal(nexts[0].reminderDateTime.dateTime.slice(0, 16), "2026-11-25T15:00");
  assert.ok(nexts[0].recurrence, "series continues on the new copy");
  assert.equal(tasks.find((t) => t.id === "TASK-2==").recurrence, undefined);

  // steps
  const sp = await call(DEV, T("TASK-1==") + "/checklistItems", { method: "POST", body: { displayName: "Pay online" } });
  assert.equal(sp.status, 201);
  assert.equal((await call(DEV, T("TASK-1==") + "/checklistItems/" + sp.j.id, { method: "PATCH", body: { isChecked: true } })).j.isChecked, true);
  assert.equal((await call(DEV, T("TASK-1==") + "/checklistItems/" + sp.j.id, { method: "DELETE" })).status, 204);
  assert.equal((await call(DEV, T("TASK-1=="))).j.checklistItems.length, 1);

  // a PATCH never wipes steps
  await call(DEV, T("TASK-1=="), { method: "PATCH", body: { importance: "normal", checklistItems: [] } });
  assert.equal((await call(DEV, T("TASK-1=="))).j.checklistItems.length, 1);

  // real move keeps the id
  const mv = await call(DEV, "/api/tasks/" + encodeURIComponent("TASK-1==") + "/move", { method: "POST", body: { listId: "LIST-B==" } });
  assert.equal(mv.status, 200, mv.text);
  assert.equal((await call(DEV, `/api/me/todo/lists/${encodeURIComponent("LIST-B==")}/tasks`)).j.value[0].id, "TASK-1==");

  // history
  const h = (await call(DEV, "/api/tasks/" + encodeURIComponent("TASK-1==") + "/history")).j.value;
  assert.ok(h.some((e) => e.kind === "moved"));
  const h2 = (await call(DEV, "/api/tasks/" + encodeURIComponent(c.j.id) + "/history")).j.value.map((e) => e.kind);
  for (const k of ["created", "due", "completed", "reopened"]) assert.ok(h2.includes(k), k);

  // lists
  const nl = await call(DEV, "/api/me/todo/lists", { method: "POST", body: { displayName: "Temp" } });
  assert.equal((await call(DEV, "/api/me/todo/lists/" + nl.j.id, { method: "PATCH", body: { displayName: "Temp 2" } })).j.displayName, "Temp 2");
  assert.equal((await call(DEV, "/api/me/todo/lists/" + nl.j.id, { method: "DELETE" })).status, 204);

  // delete task
  assert.equal((await call(DEV, T(c.j.id), { method: "DELETE" })).status, 204);
  assert.equal((await call(DEV, T(c.j.id))).status, 404);

  // backup round-trip
  const ex = await call(DEV, "/api/export");
  assert.equal(ex.j.format, "smart-todo-backup");
  assert.equal(ex.j.lists.reduce((s, L) => s + L.tasks.length, 0), 4);
  assert.ok(ex.j.prefs["focus.json"]);
});

test("attachments: links, file upload/download, delete", async () => {
  const id = encodeURIComponent("TASK-3==");
  const l = await call(DEV, `/api/tasks/${id}/attachments`, { method: "POST", body: { url: "https://mjproperty.sharepoint.com/:x:/s/Projects/Budget.xlsx" } });
  assert.equal(l.status, 201, l.text);
  assert.equal(l.j.kind, "link");
  const g = await call(DEV, `/api/tasks/${id}/attachments`, { method: "POST", body: { url: "https://drive.google.com/file/d/abc/view", name: "Quote PDF" } });
  assert.equal(g.j.name, "Quote PDF");
  assert.equal((await call(DEV, `/api/tasks/${id}/attachments`, { method: "POST", body: { url: "javascript:alert(1)" } })).status, 400, "only http(s)");

  const pdf = Buffer.from("%PDF-1.4 test file");
  const up = await call(DEV, `/api/tasks/${id}/attachments`, { method: "POST", raw: true, body: pdf, headers: { "content-type": "application/pdf", "x-file-name": encodeURIComponent("Invoice 12.pdf") } });
  assert.equal(up.status, 201, up.text);
  assert.equal(up.j.size, pdf.length);
  const dl = await fetch(DEV + up.j.url);
  assert.equal(dl.headers.get("content-type"), "application/pdf");
  assert.equal(Buffer.from(await dl.arrayBuffer()).toString(), pdf.toString());

  const html = await call(DEV, `/api/tasks/${id}/attachments`, { method: "POST", raw: true, body: "<script>alert(1)</script>", headers: { "content-type": "text/html", "x-file-name": "x.html" } });
  const hd = await fetch(DEV + html.j.url);
  assert.equal(hd.headers.get("content-type"), "application/octet-stream", "risky types download instead of rendering");

  const A = encodeURIComponent("LIST-A==");
  const t = (await call(DEV, `/api/me/todo/lists/${A}/tasks/${id}`)).j;
  assert.equal(t.attachments.length, 4, "attachments come with the task");

  assert.equal((await call(DEV, "/api/attachments/" + up.j.id, { method: "DELETE" })).status, 204);
  assert.equal((await fetch(DEV + up.j.url)).status, 404);
  // deleting the task removes the rest
  await call(DEV, `/api/me/todo/lists/${A}/tasks/${id}`, { method: "DELETE" });
  assert.equal((await call(DEV, "/api/attachments/" + l.j.id + "/content")).status, 404);
});

test("reminders: status, notification Done/Snooze buttons, cron", async () => {
  const A = encodeURIComponent("LIST-A==");
  const soon = new Date(Date.now() + 3600_000).toISOString().replace(/\.\d{3}Z$/, ".0000000");
  const c = await call(DEV, `/api/me/todo/lists/${A}/tasks`, { method: "POST", body: { title: "Call plumber", isReminderOn: true, reminderDateTime: { dateTime: soon, timeZone: "UTC" } } });
  const st = await call(DEV, "/api/push/status", { method: "POST", body: {} });
  assert.ok(st.j.upcoming.some((u) => u.title === "Call plumber"));

  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(vars.ACTION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const tok = b64u(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("LIST-A==|" + c.j.id))));
  assert.equal((await call(DEV, "/api/push/action", { method: "POST", body: { action: "done", listId: "LIST-A==", taskId: c.j.id, tok: "forged" } })).status, 403);
  assert.equal((await call(DEV, "/api/push/action", { method: "POST", body: { action: "snooze", listId: "LIST-A==", taskId: c.j.id, tok } })).status, 200);
  const snoozed = (await call(DEV, `/api/me/todo/lists/${A}/tasks/${encodeURIComponent(c.j.id)}`)).j;
  const at = Date.parse(snoozed.reminderDateTime.dateTime.slice(0, 19) + "Z");
  assert.ok(Math.abs(at - (Date.now() + 15 * 60_000)) < 60_000, "snoozed ~15 min");
  assert.equal((await call(DEV, "/api/push/action", { method: "POST", body: { action: "done", listId: "LIST-A==", taskId: c.j.id, tok } })).status, 200);
  assert.equal((await call(DEV, `/api/me/todo/lists/${A}/tasks/${encodeURIComponent(c.j.id)}`)).j.status, "completed");

  const cron = await fetch(DEV + "/__scheduled?cron=*+*+*+*+*");
  assert.equal(cron.status, 200, "cron tick runs");
});
