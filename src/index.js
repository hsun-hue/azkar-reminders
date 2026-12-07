// Azkar reminders: a small Web Push server for the azkar app (https://hsun-hue.github.io/azkar/).
//
// A web app can't wake itself while it is closed, so each phone sends this server the times of its next reminders
// (worked out on the phone from its own prayer times) together with the push address its browser gave it. Every
// minute the server sends the reminders that have come due. It keeps no names and no location: a random id, the push
// address, the language, and the reminder times.
//
//   GET  /vapid   this server's public push key (the phone subscribes with it)
//   POST /sync    { id, sub: { endpoint, keys: { p256dh, auth } }, lang, items: [[t, k], ...] }  -> mirror the list
//   POST /stop    { id }                                                                          -> forget the phone
//   POST /test    { id }                                                                          -> a reminder now

const PRAYER = new Set(["fajr", "dhuhr", "asr", "maghrib", "isha"]);
const PUSH_HOSTS = [/(^|\.)googleapis\.com$/, /(^|\.)google\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)mozilla\.com$/, /\.notify\.windows\.com$/];
const MIN = 60000, DAY = 86400000;
const STALE = 20 * MIN;          // a reminder more than 20 minutes late is dropped, not sent
const TTL = 30 * 60;             // the push service may hold it 30 minutes while the phone is offline

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const allowed = String(env.APP_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
    const cors = allowed.includes(origin)
      ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "86400", Vary: "Origin" }
      : {};
    const out = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors } });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const path = new URL(req.url).pathname;
    try {
      await ensure(env);
      if (req.method === "GET" && path === "/") return new Response("azkar reminders: running\n", { headers: { "Content-Type": "text/plain", ...cors } });
      if (req.method === "GET" && path === "/vapid") return out({ key: (await vapid(env)).pub });
      if (req.method !== "POST") return out({ error: "not found" }, 404);
      const text = await req.text();
      if (text.length > 64000) return out({ error: "too large" }, 413);
      let b;
      try { b = JSON.parse(text); } catch (_) { return out({ error: "bad json" }, 400); }
      if (!b || typeof b.id !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(b.id)) return out({ error: "bad id" }, 400);
      if (path === "/sync") return out(await sync(env, b), 200);
      if (path === "/stop") {
        await env.DB.batch([env.DB.prepare("DELETE FROM due WHERE sub = ?1").bind(b.id), env.DB.prepare("DELETE FROM subs WHERE id = ?1").bind(b.id)]);
        return out({ ok: true });
      }
      if (path === "/test") {
        const s = await env.DB.prepare("SELECT * FROM subs WHERE id = ?1").bind(b.id).first();
        if (!s) return out({ error: "unknown phone" }, 404);
        const status = await sendPush(env, s, { k: "test", t: Date.now() });
        if (status === 404 || status === 410) await forget(env, b.id);
        return out({ ok: status >= 200 && status < 300, status });
      }
      return out({ error: "not found" }, 404);
    } catch (e) {
      if (e instanceof Bad) return out({ error: e.message }, 400);
      console.error(e && e.stack || e);
      return out({ error: "server error" }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendDue(env));
  },
};

class Bad extends Error {}

// ------------------------------------------------------------------ storage
let ready = null;
function ensure(env) {
  ready = ready || env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS subs (id TEXT PRIMARY KEY, endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, lang TEXT NOT NULL DEFAULT 'en', updated INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS due (sub TEXT NOT NULL, t INTEGER NOT NULL, k TEXT NOT NULL, PRIMARY KEY (sub, t, k))"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS due_t ON due (t)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)"),
  ]).catch((e) => { ready = null; throw e; });
  return ready;
}

async function sync(env, b) {
  const sub = b.sub || {}, keys = sub.keys || {};
  checkEndpoint(env, sub.endpoint);
  const p256dh = b64uDec(keys.p256dh || ""), auth = b64uDec(keys.auth || "");
  if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) throw new Bad("bad keys");
  const lang = b.lang === "ar" ? "ar" : "en";
  const now = Date.now();
  if (!Array.isArray(b.items) || b.items.length > 400) throw new Bad("bad items");
  const items = [];
  for (const it of b.items) {
    if (!Array.isArray(it) || !Number.isInteger(it[0]) || !PRAYER.has(it[1])) throw new Bad("bad item");
    if (it[0] > now && it[0] < now + 40 * DAY) items.push([it[0], it[1]]);
  }
  const list = JSON.stringify(items);
  // the phone's list is the truth from a minute ahead on; reminders due sooner are left for the cron to send
  await env.DB.batch([
    env.DB.prepare("INSERT INTO subs (id, endpoint, p256dh, auth, lang, updated) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(id) DO UPDATE SET endpoint = excluded.endpoint, p256dh = excluded.p256dh, auth = excluded.auth, lang = excluded.lang, updated = excluded.updated")
      .bind(b.id, sub.endpoint, keys.p256dh, keys.auth, lang, now),
    env.DB.prepare("DELETE FROM due WHERE sub = ?1 AND t > ?2 AND NOT EXISTS (SELECT 1 FROM json_each(?3) j WHERE json_extract(j.value, '$[0]') = due.t AND json_extract(j.value, '$[1]') = due.k)")
      .bind(b.id, now + MIN, list),
    env.DB.prepare("INSERT OR IGNORE INTO due (sub, t, k) SELECT ?1, json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?2)")
      .bind(b.id, list),
  ]);
  const next = await env.DB.prepare("SELECT t, k FROM due WHERE sub = ?1 ORDER BY t LIMIT 1").bind(b.id).first();
  return { ok: true, n: items.length, next: next ? [next.t, next.k] : null };
}

function checkEndpoint(env, endpoint) {
  let u;
  try { u = new URL(endpoint); } catch (_) { throw new Bad("bad endpoint"); }
  const test = env.TEST_ENDPOINT_PREFIX && endpoint.startsWith(env.TEST_ENDPOINT_PREFIX);    // local testing only
  if (!test && (u.protocol !== "https:" || !PUSH_HOSTS.some((r) => r.test(u.hostname)))) throw new Bad("not a push service");
}

async function forget(env, id) {
  await env.DB.batch([env.DB.prepare("DELETE FROM due WHERE sub = ?1").bind(id), env.DB.prepare("DELETE FROM subs WHERE id = ?1").bind(id)]);
}

// ------------------------------------------------------------------ the minute's reminders
async function sendDue(env) {
  await ensure(env);
  const now = Date.now();
  const { results } = await env.DB.prepare(
    "SELECT d.sub, d.t, d.k, s.endpoint, s.p256dh, s.auth, s.lang FROM due d JOIN subs s ON s.id = d.sub WHERE d.t <= ?1 ORDER BY d.t LIMIT 40",
  ).bind(now).all();
  if (!results.length) return;
  const done = [], gone = new Set();
  await Promise.all(results.map(async (r) => {
    if (now - r.t > STALE) { done.push(r); return; }
    let status = 0;
    try { status = await sendPush(env, r, { k: r.k, t: r.t }); } catch (e) { console.error("push", e && e.message); }
    if (status === 404 || status === 410) gone.add(r.sub);                 // the phone unsubscribed: forget it
    else if ((status >= 200 && status < 300) || (status >= 400 && status < 500 && status !== 429)) done.push(r);
    // 429 / 5xx / network: left for the next minute (until it is stale)
  }));
  const st = done.filter((r) => !gone.has(r.sub)).map((r) => env.DB.prepare("DELETE FROM due WHERE sub = ?1 AND t = ?2 AND k = ?3").bind(r.sub, r.t, r.k));
  for (const id of gone) st.push(env.DB.prepare("DELETE FROM due WHERE sub = ?1").bind(id), env.DB.prepare("DELETE FROM subs WHERE id = ?1").bind(id));
  if (st.length) await env.DB.batch(st);
}

// ------------------------------------------------------------------ Web Push (RFC 8291 payload, RFC 8292 VAPID)
const te = new TextEncoder();
let vapidCache = null;
const jwtCache = new Map();

async function vapid(env) {
  if (vapidCache) return vapidCache;
  let row = await env.DB.prepare("SELECT v FROM meta WHERE k = 'vapid'").first();
  if (!row) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
    const pub = b64uEnc(new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)));
    await env.DB.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('vapid', ?1)").bind(JSON.stringify({ jwk, pub })).run();
    row = await env.DB.prepare("SELECT v FROM meta WHERE k = 'vapid'").first();     // if two made one at once, the first wins
  }
  const { jwk, pub } = JSON.parse(row.v);
  const priv = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  vapidCache = { priv, pub };
  return vapidCache;
}

async function vapidAuth(env, endpoint) {
  const aud = new URL(endpoint).origin, now = Math.floor(Date.now() / 1000);
  const hit = jwtCache.get(aud);
  const v = await vapid(env);
  if (hit && hit.exp - now > 600) return `vapid t=${hit.jwt}, k=${v.pub}`;
  const exp = now + 45 * 60;              // short-lived (Apple's push service wants tokens under an hour)
  const head = b64uEnc(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64uEnc(te.encode(JSON.stringify({ aud, exp, sub: env.VAPID_SUBJECT || "https://hsun-hue.github.io/azkar/" })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, v.priv, te.encode(`${head}.${body}`)));
  const jwt = `${head}.${body}.${b64uEnc(sig)}`;
  jwtCache.set(aud, { jwt, exp });
  return `vapid t=${jwt}, k=${v.pub}`;
}

async function sendPush(env, s, payload) {
  const body = await encrypt(b64uDec(s.p256dh), b64uDec(s.auth), te.encode(JSON.stringify(payload)));
  const res = await fetch(s.endpoint, {
    method: "POST",
    headers: {
      Authorization: await vapidAuth(env, s.endpoint),
      TTL: String(TTL),
      Urgency: "high",
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
    },
    body,
  });
  const text = await res.text();
  if (res.status >= 400) console.log("push", res.status, new URL(s.endpoint).hostname, text.slice(0, 200));
  return res.status;
}

async function encrypt(uaPub, auth, plaintext) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const as = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(auth, shared, cat(te.encode("WebPush: info\0"), uaPub, asPub), 32);
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, cat(plaintext, new Uint8Array([2]))));
  const head = new Uint8Array(86);
  head.set(salt, 0);
  new DataView(head.buffer).setUint32(16, 4096);
  head[20] = 65;
  head.set(asPub, 21);
  return cat(head, ct);
}

async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}

function cat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
}

function b64uEnc(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64uDec(str) {
  try {
    const s = String(str).replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(s + "===".slice((s.length + 3) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch (_) {
    return new Uint8Array(0);
  }
}
