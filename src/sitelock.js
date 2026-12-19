// Site lock: every page and API on metappss.com is for Tal's own devices only.
//
// A device is let in when it carries one of:
//   - the site cookie `glasses_device` (Path=/, HttpOnly, signed with WA_BRIDGE_TOKEN), or
//   - a valid Cloudflare Access sign-in (the laptop pages under Access).
// The glasses pair once with the 10-digit code from /pair (POST /api/device/pair, or any
// app's own /api/<app>/pair). The cookie renews itself at most once a day while the device
// is used, so it only lapses after 180 days without opening the site.
// Older per-app cookies (wa_device on /api/whatsapp, ...) are traded for the site cookie by
// GET /api/<app>/_migrate, which the lock screen calls before asking for a code.
// "Sign out all devices" on /pair stores a time in KV (PLACES, key auth:revoked_at): any
// cookie issued before it is refused. No WA_BRIDGE_TOKEN = everything stays locked.
//
//   GET  /api/device/status        {paired}
//   POST /api/device/pair  {code}  glasses: trade a pairing code for the site cookie
//   POST /api/pair/signout-all     laptop (Access): sign out every device, keep this laptop

import { codeIsValid, verifyAccess, tooManyMisses, recordMiss } from "./whatsapp.js";

export const SITE_COOKIE = "glasses_device";
const DAYS = 180;
const RENEW_AFTER = 86400; // seconds
const enc = new TextEncoder();

// Old per-app cookies, by the API path they were set on.
const APP_COOKIES = {
  whatsapp: "wa_device", maps: "maps_device", mail: "mail_device",
  travel: "travel_device", parcool: "parcool_device", bonapp: "bonapp_device",
};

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

function readCookie(request, name) {
  const m = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=(\\d+)\\.([0-9a-f]{64})`));
  return m ? { exp: Number(m[1]), sig: m[2] } : null;
}

let revokedCache = { at: 0, value: 0 };
export async function revokedAt(env, now = Date.now()) {
  if (!env.PLACES) return 0;
  if (now - revokedCache.at < 60_000) return revokedCache.value;
  const value = Number(await env.PLACES.get("auth:revoked_at")) || 0;
  revokedCache = { at: now, value };
  return value;
}
export function _resetRevokedCache() { revokedCache = { at: 0, value: 0 }; }

export async function siteCookie(env, now = Date.now()) {
  const exp = Math.floor(now / 1000) + DAYS * 86400;
  const sig = await hmacHex(env.WA_BRIDGE_TOKEN, `site:${exp}`);
  return `${SITE_COOKIE}=${exp}.${sig}; Max-Age=${DAYS * 86400}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

// Seconds since the cookie was issued, or null when it is missing, forged, expired or revoked.
async function cookieAge(env, c, message, now) {
  if (!c || !env.WA_BRIDGE_TOKEN) return null;
  const nowS = Math.floor(now / 1000);
  if (c.exp < nowS) return null;
  if (!sameString(c.sig, await hmacHex(env.WA_BRIDGE_TOKEN, message(c.exp)))) return null;
  const issued = c.exp - DAYS * 86400;
  if (issued <= (await revokedAt(env, now))) return null;
  return nowS - issued;
}

export async function siteCookieAge(request, env, now = Date.now()) {
  return cookieAge(env, readCookie(request, SITE_COOKIE), (exp) => `site:${exp}`, now);
}

// Paths anyone may load: what the lock screen itself needs, what Meta and Google read
// without a cookie (manifests, icons, privacy, terms), and the pairing endpoints.
export function isPublic(pathname) {
  if (pathname.startsWith("/kit/") || pathname.startsWith("/icons/")) return true;
  if (pathname === "/privacy.html" || pathname === "/terms.html" || pathname === "/favicon.ico") return true;
  if (/^\/([a-z0-9-]+\/)?manifest\.json$/.test(pathname)) return true;
  if (pathname === "/api/device/pair" || pathname === "/api/device/status") return true;
  if (/^\/api\/[a-z]+\/pair$/.test(pathname)) return true;      // each app's own pairing (rate limited there)
  if (/^\/api\/[a-z]+\/_migrate$/.test(pathname)) return true;  // old per-app cookie -> site cookie
  return false;
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

async function lockedPage(request, env) {
  const page = await env.ASSETS.fetch(new URL("/kit/locked.html", request.url));
  return new Response(page.body, {
    status: 401,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" },
  });
}

// The site's own routes: /api/device/*, /api/<app>/_migrate, /api/pair/signout-all.
async function ownRoute(request, env, url, deps) {
  const p = url.pathname;
  if (p === "/api/device/status") {
    return json({ paired: (await siteCookieAge(request, env)) !== null });
  }
  if (p === "/api/device/pair") {
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
    if (!env.WA_BRIDGE_TOKEN) return json({ error: "Pairing isn't set up yet" }, 503);
    if (request.headers.get("origin") !== url.origin) return json({ error: "forbidden" }, 403);
    const ip = request.headers.get("cf-connecting-ip") || "local";
    if (tooManyMisses(ip)) return json({ error: "Too many wrong codes, wait 10 minutes" }, 429);
    const { code } = await request.json().catch(() => ({}));
    if (!(await codeIsValid(env, code))) {
      recordMiss(ip);
      return json({ error: "That code didn't match. Check it on your laptop and try again." }, 400);
    }
    return json({ ok: true }, 200, { "set-cookie": await siteCookie(env) });
  }
  const mig = p.match(/^\/api\/([a-z]+)\/_migrate$/);
  if (mig) {
    const name = APP_COOKIES[mig[1]];
    const age = name ? await cookieAge(env, readCookie(request, name), (exp) => `device:${exp}`, Date.now()) : null;
    if (age === null) return json({ ok: false });
    return json({ ok: true }, 200, { "set-cookie": await siteCookie(env) });
  }
  if (p === "/api/pair/signout-all") {
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
    if (request.headers.get("origin") !== url.origin) return json({ error: "forbidden" }, 403);
    if (!(await (deps.verify || verifyAccess)(request, env))) return json({ error: "Sign-in required" }, 401);
    if (!env.PLACES) return json({ error: "KV PLACES is missing" }, 503);
    const now = Date.now();
    await env.PLACES.put("auth:revoked_at", String(Math.floor(now / 1000)));
    revokedCache = { at: now, value: Math.floor(now / 1000) };
    // Keep this laptop signed in: its new cookie is issued a second after the cut-off.
    return json({ ok: true }, 200, { "set-cookie": await siteCookie(env, now + 1000) });
  }
  return null;
}

// Wraps the site's handler. Returns the response to send.
export async function withSiteLock(request, env, handler, deps = {}) {
  const url = new URL(request.url);
  const own = await ownRoute(request, env, url, deps);
  if (own) return own;

  let age = await siteCookieAge(request, env);
  let viaAccess = false;
  if (age === null && !isPublic(url.pathname) && request.headers.get("cf-access-jwt-assertion")) {
    viaAccess = !!(await (deps.verify || verifyAccess)(request, env));
  }
  if (age === null && !viaAccess && !isPublic(url.pathname)) {
    if (url.pathname.startsWith("/api/")) return json({ error: "This device isn't paired yet", pair: true }, 401);
    return lockedPage(request, env);
  }

  const res = await handler();
  // Hand out or renew the site cookie: after any app's own pairing succeeds, for the laptop
  // under Access, and once a day for a paired device so it never lapses while in use.
  const pairedNow = /^\/api\/[a-z]+\/pair$/.test(url.pathname) && request.method === "POST" && res.status === 200;
  const renew = (age !== null && age > RENEW_AFTER) || (age === null && (viaAccess || pairedNow));
  if (!renew || !env.WA_BRIDGE_TOKEN) return res;
  const out = new Response(res.body, res);
  out.headers.append("set-cookie", await siteCookie(env));
  return out;
}
