/* Smart To Do Cloud — one Cloudflare Worker that
 *   - serves the app itself (public/, as static assets),
 *   - stores lists, tasks, steps, notes, attachments and app settings in D1,
 *   - signs you in with a passkey,
 *   - sends reminder notifications from a once-a-minute cron.
 * Nothing here depends on Microsoft.
 */
import { json, httpErr } from "./util.js";
import { authRoute, checkSession } from "./auth.js";
import { todoRoute } from "./todo.js";
import { filesRoute } from "./files.js";
import { pushRoute, pushPublicRoute, tick } from "./push.js";
import { notesRoute } from "./notes.js";
import { inboxRoute } from "./inbox.js";
import { spRoute, syncPass } from "./sharepoint.js";

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname;
    // A share that arrives before the service worker is installed: just open the app.
    if (path === "/share" && req.method === "POST") return Response.redirect(url.origin + "/?share=0", 303);
    if (!path.startsWith("/api/")) return env.ASSETS.fetch(req);
    try {
      return await api(path, req, env, ctx, url);
    } catch (e) {
      if (!e.status || e.status >= 500) console.error(req.method, path, e.stack || e);
      return json({ error: String(e.message || e) }, e.status || 500);
    }
  },
  async scheduled(ev, env, ctx) {
    // Two crons so each gets its own per-invocation limits: reminders every minute,
    // SharePoint every two minutes.
    if (ev.cron === "*/2 * * * *") ctx.waitUntil(syncPass(env).then((r) => r && r.errors && r.errors.length && console.warn("sharepoint", JSON.stringify(r.errors))).catch((e) => console.error("sharepoint", e.stack || e)));
    else ctx.waitUntil(tick(env).catch((e) => console.error("tick", e.stack || e)));
  },
};

async function api(path, req, env, ctx, url) {
  if (path === "/api/ping") return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });

  // A cookie-authenticated API must refuse writes started by another site.
  if (req.method !== "GET" && req.method !== "HEAD") {
    const o = req.headers.get("origin");
    if (o && o !== url.origin) throw httpErr(403, "cross-site request refused");
  }

  if (path.startsWith("/api/auth/")) return authRoute(path, req, env);
  const pub = await pushPublicRoute(path, req, env);
  if (pub) return pub;

  const sess = await checkSession(req, env);
  if (!sess.ok) throw httpErr(401, "Sign in first.");

  const res = (await todoRoute(path, req, env, url)) || (await notesRoute(path, req, env, url)) || (await inboxRoute(path, req, env, url)) || (await spRoute(path, req, env))
    || (await filesRoute(path, req, env)) || (path.startsWith("/api/push/") && (await pushRoute(path, req, env)));
  if (!res) throw httpErr(404, "not found: " + req.method + " " + path);
  if (sess.setCookie) {
    const r = new Response(res.body, res);
    r.headers.append("set-cookie", sess.setCookie);
    return r;
  }
  return res;
}
