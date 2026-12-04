/* Sign-in with passkeys (fingerprint / face / Windows Hello / phone screen lock).
 *
 * No outside identity provider: the passkey's public key lives in D1 and the
 * private key never leaves your device (Google Password Manager / Windows Hello
 * sync it between your own devices). Sign-in happens inside the page, so the
 * installed app never has to leave for a login site and come back.
 *
 * - The very first passkey needs the SETUP_CODE secret (wrangler secret put SETUP_CODE).
 *   The same code can add a passkey on a new device later; a signed-in device can
 *   add one without it.
 * - A session is an HttpOnly cookie that lasts SESSION_DAYS and renews itself while used.
 */
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import { json, httpErr, nowIso, newId, sha256b64u, safeEqual, b64u, unb64u } from "./util.js";

const COOKIE = "st_sess";
const SESSION_DAYS = 180;
const CHALLENGE_MS = 5 * 60_000;

export function rp(req, env) {
  const u = new URL(req.url);
  return { id: env.RP_ID || u.hostname, origin: u.origin };
}

/* Local dev only: DEV_NO_AUTH=1 in .dev.vars AND a localhost request. Both must hold,
   so a stray variable in production can't open the API. */
export function devBypass(req, env) {
  const h = new URL(req.url).hostname;
  return env.DEV_NO_AUTH === "1" && (h === "localhost" || h === "127.0.0.1");
}

function readCookie(req) {
  const m = (req.headers.get("cookie") || "").match(new RegExp("(?:^|;\\s*)" + COOKIE + "=([^;]+)"));
  return m ? m[1] : null;
}

function cookieHeader(req, value, maxAgeSec) {
  const secure = new URL(req.url).protocol === "https:" ? "; Secure" : "";
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
}

/* Returns {ok, setCookie?}. Renews the session once a day while it is being used. */
export async function checkSession(req, env) {
  if (devBypass(req, env)) return { ok: true, via: "dev" };
  // Automations (daily briefing, scripts, MCP) use a bearer token made in Passkeys & backup.
  const bearer = (req.headers.get("authorization") || "").match(/^Bearer\s+(st_[A-Za-z0-9_-]{20,})$/);
  if (bearer) {
    const id = await sha256b64u(bearer[1]);
    const t = await env.DB.prepare("SELECT id,last_used FROM api_tokens WHERE id=?").bind(id).first();
    if (!t) return { ok: false };
    if (!t.last_used || Date.now() - Date.parse(t.last_used) > 3600_000) await env.DB.prepare("UPDATE api_tokens SET last_used=? WHERE id=?").bind(nowIso(), id).run();
    return { ok: true, via: "token" };
  }
  const raw = readCookie(req);
  if (!raw) return { ok: false };
  const id = await sha256b64u(raw);
  const s = await env.DB.prepare("SELECT expires_at FROM sessions WHERE id=?").bind(id).first();
  if (!s || s.expires_at < Date.now()) return { ok: false };
  const full = SESSION_DAYS * 864e5;
  if (s.expires_at - Date.now() < full - 864e5) {
    await env.DB.prepare("UPDATE sessions SET expires_at=? WHERE id=?").bind(Date.now() + full, id).run();
    return { ok: true, via: "cookie", setCookie: cookieHeader(req, raw, SESSION_DAYS * 86400) };
  }
  return { ok: true, via: "cookie" };
}

async function startSession(req, env) {
  const raw = newId(32);
  await env.DB.prepare("INSERT INTO sessions(id,created_at,expires_at,ua) VALUES(?,?,?,?)")
    .bind(await sha256b64u(raw), nowIso(), Date.now() + SESSION_DAYS * 864e5, (req.headers.get("user-agent") || "").slice(0, 160))
    .run();
  await env.DB.prepare("DELETE FROM sessions WHERE expires_at<?").bind(Date.now()).run();
  return cookieHeader(req, raw, SESSION_DAYS * 86400);
}

async function saveChallenge(env, kind, challenge) {
  const id = newId();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM challenges WHERE expires_at<?").bind(Date.now()),
    env.DB.prepare("INSERT INTO challenges(id,challenge,kind,expires_at) VALUES(?,?,?,?)").bind(id, challenge, kind, Date.now() + CHALLENGE_MS),
  ]);
  return id;
}
async function takeChallenge(env, id, kind) {
  const c = await env.DB.prepare("SELECT challenge,kind,expires_at FROM challenges WHERE id=?").bind(String(id || "")).first();
  await env.DB.prepare("DELETE FROM challenges WHERE id=?").bind(String(id || "")).run();
  if (!c || c.kind !== kind || c.expires_at < Date.now()) throw httpErr(400, "That sign-in attempt expired. Try again.");
  return c.challenge;
}

export async function authRoute(path, req, env) {
  const { id: rpID, origin } = rp(req, env);
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};

  if (path === "/api/auth/status") {
    const sess = await checkSession(req, env);
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM credentials").first();
    return json({ signedIn: sess.ok, hasPasskeys: (n && n.n) > 0, dev: devBypass(req, env) });
  }

  if (path === "/api/auth/register/options") {
    const sess = await checkSession(req, env);
    if (!sess.ok || sess.via === "token") {   // a token can never add a passkey
      if (!env.SETUP_CODE) throw httpErr(503, "SETUP_CODE isn't set on the server yet.");
      if (!safeEqual(String(body.setupCode || "").trim(), String(env.SETUP_CODE).trim())) throw httpErr(403, "That setup code isn't right.");
    }
    const existing = (await env.DB.prepare("SELECT id,transports FROM credentials").all()).results;
    const opts = await generateRegistrationOptions({
      rpName: "Smart To Do",
      rpID,
      userName: env.OWNER_NAME || "Smart To Do owner",
      userDisplayName: env.OWNER_NAME || "Smart To Do",
      userID: new TextEncoder().encode("smart-todo-owner"),
      attestationType: "none",
      excludeCredentials: existing.map((c) => ({ id: c.id, transports: c.transports ? JSON.parse(c.transports) : undefined })),
      authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
    });
    // The setup code was checked above; the verify step only needs the challenge it issued.
    return json({ options: opts, challengeId: await saveChallenge(env, "reg", opts.challenge) });
  }

  if (path === "/api/auth/register/verify") {
    const expectedChallenge = await takeChallenge(env, body.challengeId, "reg");
    let v;
    try {
      v = await verifyRegistrationResponse({ response: body.response, expectedChallenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: false });
    } catch (e) {
      throw httpErr(400, "Passkey couldn't be verified: " + (e.message || e));
    }
    if (!v.verified || !v.registrationInfo) throw httpErr(400, "Passkey couldn't be verified.");
    const c = v.registrationInfo.credential;
    await env.DB.prepare("INSERT OR REPLACE INTO credentials(id,public_key,counter,transports,name,created_at) VALUES(?,?,?,?,?,?)")
      .bind(c.id, b64u(c.publicKey), c.counter || 0, JSON.stringify(c.transports || []), String(body.name || "").slice(0, 80) || null, nowIso())
      .run();
    return json({ ok: true }, 200, { "set-cookie": await startSession(req, env) });
  }

  if (path === "/api/auth/login/options") {
    const opts = await generateAuthenticationOptions({ rpID, userVerification: "preferred", allowCredentials: [] });
    return json({ options: opts, challengeId: await saveChallenge(env, "auth", opts.challenge) });
  }

  if (path === "/api/auth/login/verify") {
    const expectedChallenge = await takeChallenge(env, body.challengeId, "auth");
    const credId = body.response && body.response.id;
    const row = await env.DB.prepare("SELECT * FROM credentials WHERE id=?").bind(String(credId || "")).first();
    if (!row) throw httpErr(401, "This passkey isn't registered with Smart To Do.");
    let v;
    try {
      v = await verifyAuthenticationResponse({
        response: body.response,
        expectedChallenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: false,
        credential: { id: row.id, publicKey: unb64u(row.public_key), counter: row.counter, transports: row.transports ? JSON.parse(row.transports) : undefined },
      });
    } catch (e) {
      throw httpErr(401, "Sign-in failed: " + (e.message || e));
    }
    if (!v.verified) throw httpErr(401, "Sign-in failed.");
    await env.DB.prepare("UPDATE credentials SET counter=?, last_used=? WHERE id=?").bind(v.authenticationInfo.newCounter || 0, nowIso(), row.id).run();
    return json({ ok: true }, 200, { "set-cookie": await startSession(req, env) });
  }

  if (path === "/api/auth/logout") {
    const raw = readCookie(req);
    if (raw) await env.DB.prepare("DELETE FROM sessions WHERE id=?").bind(await sha256b64u(raw)).run();
    return json({ ok: true }, 200, { "set-cookie": cookieHeader(req, "", 0) });
  }

  // ---- below here: signed-in only ----
  const sess = await checkSession(req, env);
  if (!sess.ok) throw httpErr(401, "Sign in first.");

  if (sess.via === "token") throw httpErr(403, "Sign in with a passkey to manage sign-in.");

  if (path === "/api/auth/tokens" && req.method === "GET") {
    return json({ value: (await env.DB.prepare("SELECT id,name,created_at,last_used FROM api_tokens ORDER BY created_at").all()).results });
  }
  if (path === "/api/auth/tokens" && req.method === "POST") {
    const name = String(body.name || "").trim().slice(0, 60) || "Automation";
    const token = "st_" + newId(32);
    await env.DB.prepare("INSERT INTO api_tokens(id,name,created_at) VALUES(?,?,?)").bind(await sha256b64u(token), name, nowIso()).run();
    return json({ token, name }, 201); // shown once; only its hash is stored
  }
  const tm = path.match(/^\/api\/auth\/tokens\/(.+)$/);
  if (tm && req.method === "DELETE") {
    await env.DB.prepare("DELETE FROM api_tokens WHERE id=?").bind(decodeURIComponent(tm[1])).run();
    return json({ ok: true });
  }

  if (path === "/api/auth/passkeys" && req.method === "GET") {
    const rows = (await env.DB.prepare("SELECT id,name,created_at,last_used FROM credentials ORDER BY created_at").all()).results;
    return json({ value: rows });
  }
  const m = path.match(/^\/api\/auth\/passkeys\/(.+)$/);
  if (m && req.method === "DELETE") {
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM credentials").first();
    if (n.n <= 1) throw httpErr(400, "That's your only passkey. Add another before removing it.");
    await env.DB.prepare("DELETE FROM credentials WHERE id=?").bind(decodeURIComponent(m[1])).run();
    return json({ ok: true });
  }
  if (path === "/api/auth/signout-everywhere") {
    await env.DB.prepare("DELETE FROM sessions").run();
    return json({ ok: true }, 200, { "set-cookie": cookieHeader(req, "", 0) });
  }
  throw httpErr(404, "not found");
}
