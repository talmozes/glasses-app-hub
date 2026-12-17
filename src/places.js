// Tal's own Google Maps places (Home, Work, Starred, his saved lists) for the glasses Maps app.
//
// Google has no API for a user's saved lists, so they come from a Google Takeout export
// ("Maps (your places)" + "Saved"), read in the laptop's browser on /maps-setup/ and stored in
// Workers KV (binding PLACES, key "places").
//
// Laptop, behind Cloudflare Access (paths maps-setup and api/maps-setup):
//   GET  /api/maps-setup/code       pairing code for the glasses (same code as WhatsApp's)
//   GET  /api/maps-setup/places     what is stored now
//   POST /api/maps-setup/resolve    {items:[{title,url,note}]} up to 40: find each on Google
//   POST /api/maps-setup/save       {home, work, lists:[{name, places:[...]}]}
// Glasses, after pairing once (cookie maps_device, 180 days):
//   POST /api/maps/pair             {code}
//   GET  /api/maps/places           the stored places
//   GET  /api/maps/place?id=<id>    a place's position and address (Place Details)
//
// Places from the saved lists are stored by Google place ID and name only; the position is
// fetched when a place is opened (Google allows keeping place IDs, not copies of its content).

import { verifyAccess, codeIsValid, pairingCode, signedDeviceCookie, deviceIsPaired } from "./whatsapp.js";

const COOKIE = "maps_device";
const PLACES = "https://places.googleapis.com/v1/places";
const MAX_LISTS = 60;
const MAX_PER_LIST = 3000;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

const str = (v, max = 200) => (typeof v === "string" ? v.slice(0, max) : "");
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

// Coordinates written in a Google Maps URL, if any: /search/lat,lng  @lat,lng  !3dlat!4dlng  q=lat,lng
export function coordsFromUrl(url) {
  const u = String(url || "");
  const pats = [/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/, /\/search\/(-?\d+\.\d+),\+?(-?\d+\.\d+)/, /[?&](?:q|query|ll)=(-?\d+\.\d+),(-?\d+\.\d+)/, /@(-?\d+\.\d+),(-?\d+\.\d+)/];
  for (const re of pats) {
    const m = re.exec(u);
    if (m) {
      const lat = Number(m[1]), lng = Number(m[2]);
      if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat || lng)) return { lat, lng };
    }
  }
  return null;
}

// A place name from a Google Maps URL (/maps/place/<name>/...), for links pasted without a title.
export function nameFromUrl(url) {
  const m = /\/maps\/place\/([^/@?]+)/.exec(String(url || ""));
  return m ? decodeURIComponent(m[1].replace(/\+/g, " ")) : "";
}

function cleanPlace(p) {
  if (!p || typeof p !== "object") return null;
  const out = { name: str(p.name, 160) || "Place" };
  const id = str(p.id, 300);
  if (id && /^[A-Za-z0-9_-]+$/.test(id)) out.id = id;
  const lat = num(p.lat), lng = num(p.lng);
  if (lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) { out.lat = lat; out.lng = lng; }
  const address = str(p.address, 200);
  if (address) out.address = address;
  const note = str(p.note, 300);
  if (note) out.note = note;
  if (!out.id && out.lat === undefined) return null;
  return out;
}

export function cleanSaved(body) {
  const lists = (Array.isArray(body.lists) ? body.lists : []).slice(0, MAX_LISTS).map((l) => ({
    name: str(l && l.name, 100) || "List",
    places: (Array.isArray(l && l.places) ? l.places : []).slice(0, MAX_PER_LIST).map(cleanPlace).filter(Boolean),
  })).filter((l) => l.places.length);
  return {
    home: cleanPlace(body.home),
    work: cleanPlace(body.work),
    lists,
    updated: new Date().toISOString(),
  };
}

async function textSearchId(env, text, fetcher) {
  const res = await fetcher(`${PLACES}:searchText`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": env.MAPS_API_KEY, "x-goog-fieldmask": "places.id" },
    body: JSON.stringify({ textQuery: text, pageSize: 1 }),
  });
  if (!res.ok) throw new Error(`Places API ${res.status}`);
  const data = await res.json();
  return (data.places && data.places[0] && data.places[0].id) || null;
}

async function resolveItems(env, items, fetcher) {
  return Promise.all(items.slice(0, 40).map(async (it) => {
    const title = str(it && it.title, 160) || nameFromUrl(it && it.url);
    const note = str(it && it.note, 300);
    const at = coordsFromUrl(it && it.url);
    if (at) return { name: title || "Dropped pin", ...at, note };
    if (!title) return null;
    try {
      const id = await textSearchId(env, title, fetcher);
      return id ? { id, name: title, note } : { missing: title };
    } catch {
      return { missing: title };
    }
  }));
}

async function placeDetails(env, id, fetcher) {
  const res = await fetcher(`${PLACES}/${encodeURIComponent(id)}`, {
    headers: { "x-goog-api-key": env.MAPS_API_KEY, "x-goog-fieldmask": "id,displayName,formattedAddress,shortFormattedAddress,location" },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.location) return json({ error: (data.error && data.error.message) || `Places API ${res.status}` }, 502);
  return json({
    place: {
      id: data.id,
      name: (data.displayName && data.displayName.text) || "",
      address: data.shortFormattedAddress || data.formattedAddress || "",
      lat: data.location.latitude,
      lng: data.location.longitude,
    },
  });
}

// Glasses side. Returns null for routes that aren't about saved places.
export async function handlePlacesApi(request, env, route, deps = {}) {
  const fetcher = deps.fetch || fetch;
  const verify = deps.verify || verifyAccess;
  const url = new URL(request.url);

  if (route === "pair" && request.method === "POST") {
    if (!env.WA_BRIDGE_TOKEN) return json({ error: "Pairing isn't set up (WA_BRIDGE_TOKEN)" }, 503);
    if (request.headers.get("origin") !== url.origin) return json({ error: "forbidden" }, 403);
    const { code } = await request.json().catch(() => ({}));
    if (!(await codeIsValid(env, code))) return json({ error: "That code didn't match. Check it on your laptop and try again." }, 400);
    const res = json({ ok: true });
    res.headers.append("set-cookie", await signedDeviceCookie(env, COOKIE, "/api/maps"));
    return res;
  }
  if (route === "places" && request.method === "GET") {
    if (!env.PLACES) return json({ error: "Saved places aren't set up yet (PLACES)" , setup: true }, 503);
    const paired = (env.WA_BRIDGE_TOKEN && (await deviceIsPaired(request, env, Date.now(), COOKIE))) || (await verify(request, env));
    if (!paired) return json({ error: "Pair these glasses to see your places", pair: true }, 401);
    return json((await env.PLACES.get("places", "json")) || { home: null, work: null, lists: [] });
  }
  if (route === "place" && request.method === "GET") {
    const id = url.searchParams.get("id") || "";
    if (!/^[A-Za-z0-9_-]{10,300}$/.test(id)) return json({ error: "bad id" }, 400);
    return placeDetails(env, id, fetcher);
  }
  return null;
}

// Laptop side, /api/maps-setup/*: Cloudflare Access in front, and checked again here.
export async function handleMapsSetup(request, env, route, deps = {}) {
  const fetcher = deps.fetch || fetch;
  const who = await (deps.verify || verifyAccess)(request, env);
  if (!who) return json({ error: "Sign-in required" }, 401);
  const url = new URL(request.url);
  if (request.method === "POST" && request.headers.get("origin") !== url.origin) return json({ error: "forbidden" }, 403);

  if (route === "code" && request.method === "GET") {
    if (!env.WA_BRIDGE_TOKEN) return json({ error: "Pairing isn't set up (WA_BRIDGE_TOKEN)" }, 503);
    return json(await pairingCode(env));
  }
  if (!env.PLACES) return json({ error: "Storage isn't set up yet: the PLACES KV binding is missing" }, 503);
  if (route === "places" && request.method === "GET") {
    return json((await env.PLACES.get("places", "json")) || { home: null, work: null, lists: [] });
  }
  if (route === "resolve" && request.method === "POST") {
    if (!env.MAPS_API_KEY) return json({ error: "MAPS_API_KEY isn't set" }, 503);
    const { items } = await request.json().catch(() => ({}));
    if (!Array.isArray(items)) return json({ error: "need items" }, 400);
    return json({ results: await resolveItems(env, items, fetcher) });
  }
  if (route === "save" && request.method === "POST") {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") return json({ error: "bad body" }, 400);
    const saved = cleanSaved(body);
    await env.PLACES.put("places", JSON.stringify(saved));
    return json({ ok: true, lists: saved.lists.length, places: saved.lists.reduce((n, l) => n + l.places.length, 0) });
  }
  return json({ error: "not found" }, 404);
}
