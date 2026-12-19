// /api/whatsapp/*: the glasses WhatsApp app's only way to Tal's WA Bridge (Fly.io).
//
//   GET  /api/whatsapp/chats
//   GET  /api/whatsapp/chats/<chatId>/messages?before=<unix seconds>
//   GET  /api/whatsapp/media/<messageId>
//   POST /api/whatsapp/send   {chatId, text, clientId}
//   POST /api/whatsapp/pair   {code}         glasses: trade a pairing code for a device cookie
//   GET  /api/pair/code                      laptop: show the current pairing code (Access only;
//                                            old alias /api/whatsapp-pair/code)
//
// Private messages on a public domain. The glasses can't sign in to Cloudflare Access: its
// login lives on <team>.cloudflareaccess.com and the glasses won't leave this site. So:
// - Cloudflare Access protects only the laptop pairing page (/pair and /api/pair, plus the
//   old /whatsapp-pair and /api/whatsapp-pair). Signed in there, Tal sees a 10-digit code that changes every 5 minutes.
// - He types or speaks it once on the glasses; the Worker checks it and sets a signed,
//   HttpOnly device cookie (180 days). Every /api/whatsapp call needs that cookie or a valid
//   Access token, and fails closed otherwise.
// - The bridge token (WA_BRIDGE_TOKEN) stays in the Worker; the browser never sees it. It also
//   keys the codes and cookies, so changing it signs every device out.
//
// Settings (Cloudflare > Workers > glasses-app-hub > Settings > Variables and Secrets):
//   WA_BRIDGE_TOKEN   secret, same value as the bridge's GLASSES_TOKEN Fly secret
//   CF_ACCESS_TEAM    your Zero Trust team name (<team>.cloudflareaccess.com)
//   CF_ACCESS_AUD     the Access application's "Application Audience (AUD) tag"
//   WA_BRIDGE_URL     optional, default https://talmozes-bonapp-whatsapp.fly.dev

const DEFAULT_BRIDGE = "https://talmozes-bonapp-whatsapp.fly.dev";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function b64urlToBytes(s) {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

let certCache = { team: null, at: 0, keys: [] };
async function accessKeys(team) {
  if (certCache.team === team && Date.now() - certCache.at < 3600_000) return certCache.keys;
  const res = await fetch(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs ${res.status}`);
  const { keys } = await res.json();
  certCache = { team, at: Date.now(), keys };
  return keys;
}

// Verifies the Cf-Access-Jwt-Assertion header: RS256 signature from the team's keys, this
// application's audience, not expired. Returns the signed-in email, or null.
export async function verifyAccess(request, env, keysFor = accessKeys) {
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token || !env.CF_ACCESS_TEAM || !env.CF_ACCESS_AUD) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  let header, payload;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
  } catch {
    return null;
  }
  if (header.alg !== "RS256") return null;
  const jwk = (await keysFor(env.CF_ACCESS_TEAM)).find((k) => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlToBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) return null;
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(env.CF_ACCESS_AUD)) return null;
  const now = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp < now) return null;
  if (payload.iss && payload.iss !== `https://${env.CF_ACCESS_TEAM}.cloudflareaccess.com`) return null;
  return payload.email || payload.sub || "signed-in";
}


// ---------- pairing codes and device cookies ----------
const enc = new TextEncoder();
const CODE_WINDOW = 300;                 // seconds a code is shown for
const DEVICE_DAYS = 180;
const COOKIE = "wa_device";

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

function sameString(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// 10 digits from an HMAC of the 5-minute window: 10^10 possibilities, valid for at most 10 minutes.
export async function pairingCode(env, now = Date.now()) {
  const window = Math.floor(now / 1000 / CODE_WINDOW);
  const hex = await hmacHex(env.WA_BRIDGE_TOKEN, `pair:${window}`);
  const n = BigInt(`0x${hex.slice(0, 16)}`) % 10_000_000_000n;
  return { code: n.toString().padStart(10, "0"), expiresIn: (window + 1) * CODE_WINDOW - Math.floor(now / 1000) };
}

// The glasses composer may write digits, spaced or dashed digits, or spoken number words.
const WORDS = { zero: 0, oh: 0, o: 0, one: 1, two: 2, to: 2, too: 2, three: 3, four: 4, for: 4, five: 5, six: 6, seven: 7, eight: 8, ate: 8, nine: 9 };
export function digitsFrom(text) {
  return String(text || "").toLowerCase().split(/[^a-z0-9]+/).map((w) => (w in WORDS ? String(WORDS[w]) : w.replace(/\D/g, ""))).join("");
}

export async function codeIsValid(env, text, now = Date.now()) {
  const digits = digitsFrom(text);
  if (digits.length !== 10) return false;
  const current = await pairingCode(env, now);
  const previous = await pairingCode(env, now - CODE_WINDOW * 1000);
  return sameString(digits, current.code) || sameString(digits, previous.code);
}

export async function deviceCookie(env, now = Date.now()) {
  const exp = Math.floor(now / 1000) + DEVICE_DAYS * 86400;
  const value = `${exp}.${await hmacHex(env.WA_BRIDGE_TOKEN, `device:${exp}`)}`;
  return `${COOKIE}=${value}; Max-Age=${DEVICE_DAYS * 86400}; Path=/api/whatsapp; HttpOnly; Secure; SameSite=Strict`;
}

// Other apps (Maps) pair with the same laptop code; each gets its own cookie name and path.
export async function signedDeviceCookie(env, name, path, now = Date.now()) {
  const exp = Math.floor(now / 1000) + DEVICE_DAYS * 86400;
  const value = `${exp}.${await hmacHex(env.WA_BRIDGE_TOKEN, `device:${exp}`)}`;
  return `${name}=${value}; Max-Age=${DEVICE_DAYS * 86400}; Path=${path}; HttpOnly; Secure; SameSite=Strict`;
}

export async function deviceIsPaired(request, env, now = Date.now(), name = COOKIE) {
  const m = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=(\\d+)\\.([0-9a-f]{64})`));
  if (!m) return false;
  if (Number(m[1]) < now / 1000) return false;
  return sameString(m[2], await hmacHex(env.WA_BRIDGE_TOKEN, `device:${m[1]}`));
}

// Wrong codes are slowed down per address (best effort: per Worker instance).
const misses = new Map();
export function tooManyMisses(ip, now = Date.now()) {
  const list = (misses.get(ip) || []).filter((t) => now - t < 10 * 60_000);
  misses.set(ip, list);
  return list.length >= 10;
}
export function recordMiss(ip, now = Date.now()) {
  if (misses.size > 5000) misses.clear();
  misses.set(ip, [...(misses.get(ip) || []), now]);
}

export async function handlePairing(request, env, route, deps = {}) {
  if (!env.WA_BRIDGE_TOKEN) return json({ error: "WhatsApp isn't set up yet (WA_BRIDGE_TOKEN)" }, 503);
  if (route === "code" && request.method === "GET") {
    const who = await (deps.verify || verifyAccess)(request, env);
    if (!who) return json({ error: "Sign-in required" }, 401);
    return json({ ...(await pairingCode(env)), email: who });
  }
  return json({ error: "not found" }, 404);
}

async function bridge(env, path, init = {}) {
  const base = (env.WA_BRIDGE_URL || DEFAULT_BRIDGE).replace(/\/$/, "");
  const headers = new Headers(init.headers || {});
  headers.set("authorization", `Bearer ${env.WA_BRIDGE_TOKEN}`);
  return fetch(`${base}/api/glasses${path}`, { ...init, headers });
}

export async function handleWhatsApp(request, env, route, deps = {}) {
  if (!env.WA_BRIDGE_TOKEN) return json({ error: "WhatsApp isn't set up yet (WA_BRIDGE_TOKEN)" }, 503);
  const url = new URL(request.url);

  if (route === "pair" && request.method === "POST") {
    if (request.headers.get("origin") !== url.origin) return json({ error: "forbidden" }, 403);
    const ip = request.headers.get("cf-connecting-ip") || "local";
    if (tooManyMisses(ip)) return json({ error: "Too many wrong codes, wait 10 minutes" }, 429);
    const { code } = await request.json().catch(() => ({}));
    if (!(await codeIsValid(env, code))) {
      recordMiss(ip);
      return json({ error: "That code didn't match. Check it on your laptop and try again." }, 400);
    }
    const res = json({ ok: true });
    res.headers.append("set-cookie", await deviceCookie(env));
    return res;
  }

  const paired = (await deviceIsPaired(request, env)) || (await (deps.verify || verifyAccess)(request, env));
  if (!paired) return json({ error: "This device isn't paired yet", pair: true }, 401);

  let upstream;
  try {
    if (request.method === "GET" && route === "chats") {
      upstream = await bridge(env, "/chats?limit=40");
    } else if (request.method === "GET" && /^chats\/[^/]+\/messages$/.test(route)) {
      const chatId = route.split("/")[1]; // still URL-encoded, passed through as is
      const before = Number(url.searchParams.get("before")) || 0;
      upstream = await bridge(env, `/chats/${chatId}/messages?limit=40${before ? `&before=${before}` : ""}`);
    } else if (request.method === "GET" && /^media\/[A-Za-z0-9._-]+$/.test(route)) {
      const headers = {};
      const range = request.headers.get("range");
      if (range) headers.range = range; // lets audio and video seek
      upstream = await bridge(env, `/${route}`, { headers });
      const out = new Headers();
      for (const h of ["content-type", "content-length", "content-range", "accept-ranges", "last-modified", "etag"]) {
        const v = upstream.headers.get(h);
        if (v) out.set(h, v);
      }
      out.set("cache-control", "private, max-age=3600");
      return new Response(upstream.body, { status: upstream.status, headers: out });
    } else if (request.method === "POST" && route === "send") {
      // Only this site's own page may send (a stray form elsewhere can't ride the Access cookie).
      if (request.headers.get("origin") !== url.origin) return json({ error: "forbidden" }, 403);
      const { chatId, text, clientId } = await request.json().catch(() => ({}));
      upstream = await bridge(env, "/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chatId, text, clientId }),
      });
    } else {
      return json({ error: "not found" }, 404);
    }
  } catch {
    return json({ error: "The WhatsApp bridge can't be reached" }, 502);
  }
  const body = await upstream.text();
  return new Response(body, {
    status: upstream.status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
