/* Small helpers shared by every module. */

export function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

export function httpErr(status, msg) {
  const e = new Error(msg);
  e.status = status;
  return e;
}

export const nowIso = () => new Date().toISOString();

/* Graph-style UTC wall clock: "2026-11-19T17:05:00.0000000" */
export function graphUtc(ms = Date.now()) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, ".0000000");
}

export function b64u(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function unb64u(s) {
  const b = atob(String(s).replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "="));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

export function newId(bytes = 16) {
  return b64u(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256b64u(text) {
  return b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

/* Constant-time string compare, for secrets. */
export function safeEqual(a, b) {
  a = String(a || "");
  b = String(b || "");
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg))));
}

/* Graph dateTimeTimeZone → epoch ms. The app always writes UTC, and the import asks
   Graph for UTC, so a named zone is rare; it is honoured with Intl when it happens. */
export function dtzMs(dtz) {
  if (!dtz || !dtz.dateTime) return null;
  const m = String(dtz.dateTime).match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const utc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  const zone = String(dtz.timeZone || "UTC").trim();
  if (!zone || /^(utc|gmt|z|etc\/utc|etc\/gmt|coordinated universal time)$/i.test(zone)) return utc;
  try {
    const shift = (ms) => {
      const p = {};
      for (const x of new Intl.DateTimeFormat("en-US", { timeZone: zone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms))) p[x.type] = x.value;
      return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - ms;
    };
    const first = utc - shift(utc);
    return utc - shift(first);
  } catch (_) {
    return utc; // unknown (e.g. Windows) zone name — treat as UTC rather than fail
  }
}

/* Run D1 statements in chunks (one batch is one transaction per chunk). */
export async function batchAll(db, stmts, size = 50) {
  for (let i = 0; i < stmts.length; i += size) await db.batch(stmts.slice(i, i + size));
}
