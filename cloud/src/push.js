/* Reminder notifications. Every minute the cron tick reads due reminders straight
 * from D1 (no more polling Microsoft) and sends a Web Push to every device that turned
 * reminders on. Done / Snooze on the notification post to /api/push/action, signed
 * per task so they work without the app open.
 */
import { buildPushPayload } from "@block65/webcrypto-web-push";
import { json, httpErr, hmac, safeEqual, graphUtc, nowIso } from "./util.js";
import { todoRoute } from "./todo.js";

const GRACE_MS = 30 * 60_000;      // a reminder up to this late still fires
const LOOKAHEAD_MS = 48 * 3600_000;
const SNOOZE_MIN = { snooze: 15, snooze60: 60 };

export async function pushPublicRoute(path, req, env) {
  if (path === "/api/push/vapid") return json({ key: env.VAPID_PUBLIC_KEY });
  if (path === "/api/push/action" && req.method === "POST") return action(await req.json().catch(() => ({})), env);
  return null;
}

export async function pushRoute(path, req, env) {
  if (req.method !== "POST") return null;
  const body = await req.json().catch(() => ({}));
  if (path === "/api/push/subscribe") {
    const s = body.subscription;
    if (!s || !s.endpoint || !s.keys || !s.keys.p256dh || !s.keys.auth) throw httpErr(400, "bad subscription");
    if (!/^https:\/\//.test(s.endpoint)) throw httpErr(400, "endpoint must be https");
    await env.DB.prepare("INSERT OR REPLACE INTO push_subs(endpoint,keys,ua,added_at) VALUES(?,?,?,?)")
      .bind(s.endpoint, JSON.stringify(s.keys), String(body.ua || "").slice(0, 120), Date.now()).run();
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM push_subs").first();
    return json({ ok: true, devices: n.n });
  }
  if (path === "/api/push/unsubscribe") {
    await env.DB.prepare("DELETE FROM push_subs WHERE endpoint=?").bind(String(body.endpoint || "")).run();
    return json({ ok: true });
  }
  if (path === "/api/push/refresh") return json({ ok: true }); // reminders are read live now; kept for older app builds
  if (path === "/api/push/status") {
    const subs = (await env.DB.prepare("SELECT endpoint,ua,added_at FROM push_subs ORDER BY added_at").all()).results;
    const now = Date.now();
    const up = (await env.DB.prepare("SELECT title,reminder_at FROM tasks WHERE reminder_at BETWEEN ? AND ? ORDER BY reminder_at LIMIT 10").bind(now, now + LOOKAHEAD_MS).all()).results;
    return json({
      devices: subs.map((x) => ({ ua: x.ua, addedAt: x.added_at, mine: x.endpoint === body.endpoint })),
      refreshedAt: now,
      upcoming: up.map((u) => ({ title: u.title, due: u.reminder_at })),
    });
  }
  if (path === "/api/push/test") {
    const subs = await allSubs(env);
    const target = body.endpoint ? subs.filter((x) => x.endpoint === body.endpoint) : subs;
    if (!target.length) throw httpErr(404, "this device isn't subscribed");
    const sent = await pushAll(env, target, { title: "Smart To Do reminders are on", body: "This is a test. Your task reminders will show up like this.", tag: "test" }, origin(req, env));
    return json({ ok: true, sent });
  }
  return null;
}

const origin = (req, env) => env.PUBLIC_URL || new URL(req.url).origin;

async function allSubs(env) {
  return (await env.DB.prepare("SELECT endpoint,keys FROM push_subs").all()).results.map((r) => ({ endpoint: r.endpoint, keys: JSON.parse(r.keys) }));
}

/* ---------------- cron ---------------- */
export async function tick(env) {
  const subs = await allSubs(env);
  if (!subs.length) return;
  const now = Date.now();
  const due = (await env.DB.prepare("SELECT id,list_id,title,reminder_at,(SELECT display_name FROM lists WHERE lists.id=tasks.list_id) list FROM tasks WHERE reminder_at BETWEEN ? AND ?")
    .bind(now - GRACE_MS, now + 20_000).all()).results;
  if (!due.length) return;
  const keys = due.map((d) => d.id + "|" + d.reminder_at);
  const fired = new Set((await env.DB.prepare(`SELECT key FROM push_fired WHERE key IN (${keys.map(() => "?").join(",")})`).bind(...keys).all()).results.map((r) => r.key));
  for (const d of due) {
    const k = d.id + "|" + d.reminder_at;
    if (fired.has(k)) continue;
    // mark first: a slow push must never make the next tick send it twice
    await env.DB.prepare("INSERT OR IGNORE INTO push_fired(key,at) VALUES(?,?)").bind(k, now).run();
    await pushAll(env, subs, {
      title: d.title || "(untitled task)",
      body: d.list ? "⏰ Reminder · " + d.list : "⏰ Reminder",
      tag: "task-" + d.id,
      taskId: d.id,
      listId: d.list_id,
      tok: await hmac(env.ACTION_SECRET, d.list_id + "|" + d.id),
    }, env.PUBLIC_URL);
  }
  if (Math.random() < 0.05) await env.DB.prepare("DELETE FROM push_fired WHERE at<?").bind(now - 3 * 864e5).run();
}

/* ---------------- notification buttons ---------------- */
async function action(body, env) {
  const { listId, taskId, tok } = body;
  if (!listId || !taskId || !tok) throw httpErr(400, "missing fields");
  if (!safeEqual(tok, await hmac(env.ACTION_SECRET, listId + "|" + taskId))) throw httpErr(403, "bad token");
  const r = await env.DB.prepare("SELECT data FROM tasks WHERE id=? AND list_id=?").bind(taskId, listId).first();
  if (!r) throw httpErr(404, "task not found");
  let patch;
  if (body.action === "done") patch = { status: "completed" };
  else if (SNOOZE_MIN[body.action]) patch = { isReminderOn: true, reminderDateTime: { dateTime: graphUtc(Date.now() + SNOOZE_MIN[body.action] * 60_000), timeZone: "UTC" } };
  else throw httpErr(400, "unknown action");
  // Go through the normal task API so completion repeats and logs exactly like the app.
  const fake = new Request(`https://local/api/me/todo/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  await todoRoute(new URL(fake.url).pathname, fake, env, new URL(fake.url));
  return json({ ok: true, at: nowIso() });
}

/* ---------------- web push ---------------- */
async function pushAll(env, targets, data, base) {
  const vapid = { subject: env.VAPID_SUBJECT, publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY };
  data.api = (base || "") + "/api/push"; // the service worker posts Done / Snooze to <api>/action
  const gone = [];
  let sent = 0;
  await Promise.all(targets.map(async (sub) => {
    try {
      const payload = await buildPushPayload({ data, options: { ttl: 86400, urgency: "high", topic: (data.tag || "t").replace(/[^A-Za-z0-9_-]/g, "").slice(-32) } }, sub, vapid);
      const r = await fetch(sub.endpoint, payload);
      if (r.status === 404 || r.status === 410) gone.push(sub.endpoint);
      else if (r.ok) sent++;
      else console.warn("push", r.status, await r.text().catch(() => ""));
    } catch (e) {
      console.error("push error", e.stack || e);
    }
  }));
  for (const ep of gone) await env.DB.prepare("DELETE FROM push_subs WHERE endpoint=?").bind(ep).run();
  return sent;
}
