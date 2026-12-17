// /api/whatsapp/*: the glasses WhatsApp app's only way to Tal's WA Bridge (Fly.io).
//
//   GET  /api/whatsapp/chats
//   GET  /api/whatsapp/chats/<chatId>/messages?before=<unix seconds>
//   GET  /api/whatsapp/media/<messageId>
//   POST /api/whatsapp/send   {chatId, text, clientId}
//
// Private messages on a public domain, so two locks:
// 1. Cloudflare Access must protect metappss.com/whatsapp and metappss.com/api/whatsapp.
//    Every request here must carry a valid Access token for this app (checked below), so the
//    workers.dev address or a missing Access policy fails closed instead of leaking messages.
// 2. The bridge token (WA_BRIDGE_TOKEN) stays in the Worker; the browser never sees it.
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

async function bridge(env, path, init = {}) {
  const base = (env.WA_BRIDGE_URL || DEFAULT_BRIDGE).replace(/\/$/, "");
  const headers = new Headers(init.headers || {});
  headers.set("authorization", `Bearer ${env.WA_BRIDGE_TOKEN}`);
  return fetch(`${base}/api/glasses${path}`, { ...init, headers });
}

export async function handleWhatsApp(request, env, route, deps = {}) {
  if (!env.WA_BRIDGE_TOKEN) return json({ error: "WhatsApp isn't set up yet (WA_BRIDGE_TOKEN)" }, 503);
  const who = await (deps.verify || verifyAccess)(request, env);
  if (!who) return json({ error: "Sign-in required" }, 401);

  const url = new URL(request.url);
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
