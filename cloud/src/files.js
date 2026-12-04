/* Task attachments: links (OneDrive, Google Drive, SharePoint, any web address) and
 * uploaded files (photos, PDFs...). File bytes go to R2 if a FILES bucket is bound,
 * otherwise to the FILE_KV namespace (25 MB per file on KV).
 */
import { json, httpErr, nowIso, newId } from "./util.js";

const KV_MAX = 25 * 1024 * 1024;

function store(env) {
  if (env.FILES) return { put: (k, body, mime) => env.FILES.put(k, body, { httpMetadata: { contentType: mime } }), get: async (k) => { const o = await env.FILES.get(k); return o && o.body; }, del: (k) => env.FILES.delete(k), max: 100 * 1024 * 1024 };
  if (env.FILE_KV) return { put: (k, body) => env.FILE_KV.put(k, body), get: (k) => env.FILE_KV.get(k, { type: "stream" }), del: (k) => env.FILE_KV.delete(k), max: KV_MAX };
  return null;
}

/* Nice default name for a pasted link. */
export function linkName(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "");
    const last = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "");
    if (/docs\.google\.com|drive\.google\.com/.test(host)) return "Google Drive file";
    if (/1drv\.ms|onedrive\.live\.com|sharepoint\.com/.test(host)) return last && /\.\w{2,5}$/.test(last) ? last : (/sharepoint/.test(host) ? "SharePoint file" : "OneDrive file");
    return last && last.length < 80 ? last : host;
  } catch (_) {
    return "Link";
  }
}

export async function deleteFilesForTasks(env, where, ...binds) {
  const s = store(env);
  const rows = (await env.DB.prepare(`SELECT id FROM attachments WHERE kind='file' AND task_id IN (${where})`).bind(...binds).all()).results;
  if (s) for (const r of rows) await s.del("att:" + r.id).catch(() => {});
}

export async function filesRoute(path, req, env) {
  const m = req.method;
  let p;

  if ((p = path.match(/^\/api\/tasks\/([^/]+)\/attachments$/))) {
    const taskId = decodeURIComponent(p[1]);
    const task = await env.DB.prepare("SELECT id,list_id FROM tasks WHERE id=?").bind(taskId).first();
    if (!task) throw httpErr(404, "task not found");
    if (m === "GET") {
      const rows = (await env.DB.prepare("SELECT * FROM attachments WHERE task_id=? ORDER BY created_at").bind(taskId).all()).results;
      return json({ value: rows.map(out) });
    }
    if (m === "POST") {
      const ct = req.headers.get("content-type") || "";
      const id = newId();
      if (ct.startsWith("application/json")) {
        const b = await req.json();
        let url;
        try { url = new URL(String(b.url || "").trim()); } catch (_) { throw httpErr(400, "That doesn't look like a web address."); }
        if (!/^https?:$/.test(url.protocol)) throw httpErr(400, "Only http(s) links can be attached.");
        const name = String(b.name || "").trim().slice(0, 200) || linkName(url.href);
        await env.DB.batch([
          env.DB.prepare("INSERT INTO attachments(id,task_id,kind,name,url,created_at) VALUES(?,?,?,?,?,?)").bind(id, taskId, "link", name, url.href, nowIso()),
          ev(env, taskId, task.list_id, "attached", { name, kind: "link" }),
        ]);
        return json(out({ id, kind: "link", name, url: url.href, created_at: nowIso() }), 201);
      }
      // raw upload: body = file bytes, X-File-Name header = name
      const s = store(env);
      if (!s) throw httpErr(503, "File storage isn't set up on the server.");
      const size = +req.headers.get("content-length") || 0;
      if (size > s.max) throw httpErr(413, `Files up to ${Math.round(s.max / 1048576)} MB can be attached.`);
      const name = decodeURIComponent(req.headers.get("x-file-name") || "file").slice(0, 200);
      const mime = ct || "application/octet-stream";
      const bytes = await req.arrayBuffer();
      if (bytes.byteLength > s.max) throw httpErr(413, `Files up to ${Math.round(s.max / 1048576)} MB can be attached.`);
      await s.put("att:" + id, bytes, mime);
      await env.DB.batch([
        env.DB.prepare("INSERT INTO attachments(id,task_id,kind,name,mime,size,created_at) VALUES(?,?,?,?,?,?,?)").bind(id, taskId, "file", name, mime, bytes.byteLength, nowIso()),
        ev(env, taskId, task.list_id, "attached", { name, kind: "file", size: bytes.byteLength }),
      ]);
      return json(out({ id, kind: "file", name, mime, size: bytes.byteLength, created_at: nowIso() }), 201);
    }
  }

  if ((p = path.match(/^\/api\/attachments\/([^/]+)(\/content)?$/))) {
    const id = decodeURIComponent(p[1]);
    const a = await env.DB.prepare("SELECT * FROM attachments WHERE id=?").bind(id).first();
    if (!a) throw httpErr(404, "attachment not found");
    if (p[2] && m === "GET") {
      if (a.kind !== "file") return Response.redirect(a.url, 302);
      const s = store(env);
      const body = s && (await s.get("att:" + id));
      if (!body) throw httpErr(404, "file content missing");
      const safe = a.name.replace(/["\\\r\n]/g, "_");
      // Only types a browser can show safely are opened in place; everything else downloads.
      const inline = /^(image\/(png|jpeg|gif|webp|heic)|application\/pdf|text\/plain|audio\/|video\/)/.test(a.mime || "");
      return new Response(body, {
        headers: {
          "content-type": inline ? a.mime : "application/octet-stream",
          "content-disposition": `${inline ? "inline" : "attachment"}; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(a.name)}`,
          "x-content-type-options": "nosniff",
          // PDFs need Chrome's viewer, which a sandboxed page can't load; the rest are locked down.
          ...(a.mime === "application/pdf" ? {} : { "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox" }),
          "cache-control": "private, max-age=86400",
        },
      });
    }
    if (!p[2] && m === "PATCH") {
      const b = await req.json();
      const name = String(b.name || "").trim().slice(0, 200);
      if (!name) throw httpErr(400, "name required");
      await env.DB.prepare("UPDATE attachments SET name=? WHERE id=?").bind(name, id).run();
      return json(out({ ...a, name }));
    }
    if (!p[2] && m === "DELETE") {
      if (a.kind === "file") { const s = store(env); if (s) await s.del("att:" + id).catch(() => {}); }
      await env.DB.batch([
        env.DB.prepare("DELETE FROM attachments WHERE id=?").bind(id),
        ev(env, a.task_id, null, "detached", { name: a.name, kind: a.kind }),
      ]);
      return new Response(null, { status: 204 });
    }
  }
  return null;
}

function out(a) {
  return { id: a.id, kind: a.kind, name: a.name, url: a.kind === "file" ? `/api/attachments/${a.id}/content` : a.url, mime: a.mime || null, size: a.size || null, createdDateTime: a.created_at };
}
function ev(env, taskId, listId, kind, detail) {
  return env.DB.prepare("INSERT INTO events(at,task_id,list_id,kind,detail) VALUES(?,?,?,?,?)").bind(nowIso(), taskId, listId, kind, JSON.stringify(detail));
}
