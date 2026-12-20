// /api/parcool/* and /api/bonapp/*: Tal's own apps (parcool.ai, bon-app.ai) on the glasses.
//
// The glasses screens live here (public/parcool, public/bonapp); this Worker calls each app's API
// for Tal with a shared secret (header X-Glasses-Token), which the apps accept only for the few
// routes these screens use (Parcool: server/lib/glasses-access.ts, Bon App: lib/glassesAccess.js).
// The glasses pair once with the same 10-digit laptop code as WhatsApp, Maps and Mail and get a
// device cookie per app (parcool_device, bonapp_device; 180 days). The tokens never reach the browser.
//
// Parcool (glasses, paired):
//   POST /api/parcool/pair             {code}
//   GET  /api/parcool/bays?lat=&lng=   bays near a point, judged for Tal's default car
//   (place search is /api/maps/search; navigation hands the bay to /maps/?to=lat,lng)
// Bon App (glasses, paired):
//   POST /api/bonapp/pair              {code}
//   GET  /api/bonapp/home?date=YYYY-MM-DD   tonight's dinner + how many items are left to buy
//   GET  /api/bonapp/shopping          the household list, by aisle
//   POST /api/bonapp/tick              {id, checked}
//   GET  /api/bonapp/recipes?q=        saved recipes (tonight's first is the screen's job)
//   GET  /api/bonapp/recipe?id=        one recipe: ingredients and the method as steps
//   POST /api/bonapp/ask               {id, question, step?, servings?} a quick question while cooking
//   POST /api/bonapp/menu              {images: [base64 JPEG, up to 6]} a restaurant menu, every dish
//                                      explained in English and sorted like / ask / skip for Tal
//                                      (Bon App's POST /api/menu/read; nothing is saved)
//   GET  /api/bonapp/photo?q=          a typical photo of a dish, from Wikipedia (not the restaurant's)
//
// Settings (Cloudflare > Workers > glasses-app-hub > Settings > Variables and Secrets):
//   PARCOOL_GLASSES_TOKEN  secret, same value as Parcool's GLASSES_TOKEN Fly secret
//   BONAPP_GLASSES_TOKEN   secret, same value as Bon App's GLASSES_TOKEN Fly secret
//   PARCOOL_URL, BONAPP_URL  optional, default https://parcool.ai and https://bon-app.ai
//   WA_BRIDGE_TOKEN        (already set) keys the pairing codes and device cookies

import { codeIsValid, signedDeviceCookie, deviceIsPaired } from "./whatsapp.js";
import { fromThisSite } from "./maps.js";

const APPS = {
  parcool: { name: "Parcool", tokenVar: "PARCOOL_GLASSES_TOKEN", urlVar: "PARCOOL_URL", base: "https://parcool.ai", cookie: "parcool_device" },
  bonapp: { name: "Bon App", tokenVar: "BONAPP_GLASSES_TOKEN", urlVar: "BONAPP_URL", base: "https://bon-app.ai", cookie: "bonapp_device" },
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

class Upstream extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// Calls the app's own API with the glasses token. Errors become a short message for the screen.
async function callApp(app, env, fetcher, path, init = {}) {
  const res = await fetcher(`${env[app.urlVar] || app.base}${path}`, {
    ...init,
    headers: { ...(init.headers || {}), "x-glasses-token": env[app.tokenVar], accept: "application/json" },
  });
  if (res.status === 401 || res.status === 403) throw new Upstream(502, `${app.name} refused the glasses. Check GLASSES_TOKEN on both sides.`);
  if (!res.ok) throw new Upstream(502, `${app.name} answered ${res.status}`);
  return res.json();
}

// ---------- Parcool ----------

// The same driver details the phone app sends (client/src/lib/driver-params.ts): the default car.
export function driverParams(cars) {
  const car = (Array.isArray(cars) ? cars : []).find((c) => c.isDefault) || (Array.isArray(cars) ? cars[0] : undefined);
  if (!car) return {};
  const p = {};
  if (car.residentPermitZone) p.permitZone = car.residentPermitZone;
  if (car.isEV) p.isEV = "true";
  if (car.vehicleHeight) p.vehicleHeight = String(car.vehicleHeight);
  if (car.vehicleClass) p.vehicleClass = car.vehicleClass;
  if (car.hasBlueBadge) p.blueBadge = "true";
  if (car.isCarClubMember) p.carClub = "true";
  return p;
}

// What the glasses show of a bay; the verdict itself is Parcool's.
export function slimBay(b) {
  const e = b.eligibility;
  return {
    id: String(b.id), name: b.name, location: b.location, lat: b.lat, lng: b.lng,
    distance: typeof b.distance === "number" ? Math.round(b.distance) : null,
    spotType: b.spotType, price: b.price ?? null, standardPrice: b.standardPrice ?? null,
    priceIsEstimate: !!b.priceIsEstimate, maxStay: b.maxStay ?? null,
    parkingZoneCode: b.parkingZoneCode ?? null, suspendedUntil: b.suspendedUntil,
    paymentProvider: b.paymentProvider ?? null, paymentZoneCode: b.paymentZoneCode ?? null,
    controlHours: b.controlHours ?? null, spaces: b.spaces ?? null, source: b.source,
    eligibility: e ? {
      verdict: e.verdict, canPark: e.canPark, category: e.category, headline: e.headline,
      detail: e.detail, bayLabel: e.bayLabel, changesAt: e.changesAt,
      next: e.next ? { verdict: e.next.verdict, headline: e.next.headline } : undefined,
    } : undefined,
  };
}

const MAX_BAYS = 40;

async function parcool(route, url, env, fetcher) {
  if (route === "bays") {
    const lat = Number(url.searchParams.get("lat"));
    const lng = Number(url.searchParams.get("lng"));
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return json({ error: "need lat and lng" }, 400);
    }
    const cars = await callApp(APPS.parcool, env, fetcher, "/api/vehicle-profiles").catch(() => []);
    const q = new URLSearchParams({ lat: String(lat), lng: String(lng), progressive: "true", ...driverParams(cars) });
    const data = await callApp(APPS.parcool, env, fetcher, `/api/parking/search?${q}`);
    const all = (data.recommendations || []).map(slimBay);
    const car = (Array.isArray(cars) ? cars : []).find((c) => c.isDefault) || cars[0];
    return json({
      bays: all.slice(0, MAX_BAYS),
      total: all.length,
      car: car ? { name: car.vehicleName || car.registrationNumber || "Your car", permit: car.residentPermitZone || null } : null,
      radius: data.metadata?.radiusUsed ?? null,
    });
  }
  return json({ error: "not found" }, 404);
}

// ---------- Bon App ----------

// public/js/recipeMethod.js in Bon App, so the glasses split a method the way the recipe page does.
export function methodSteps(text) {
  const lines = String(text || "").replace(/\r/g, "").split("\n").map((l) => l.trim()).filter(Boolean);
  const out = [];
  for (const line of lines) {
    const m = line.match(/^(?:step|שלב)\s*\d{1,2}\s*[.:)\-–]?\s*(.+)$/i)
      || line.match(/^\d{1,2}[.)](?:\s+|(?=\D))(.+)$/)
      || line.match(/^[•*\-–]\s+(.+)$/);
    const body = (m ? m[1] : line).trim();
    if (!m && body.length <= 60 && /[:：]$/.test(body)) out.push({ heading: body.replace(/\s*[:：]$/, "") });
    else out.push({ step: body });
  }
  return out;
}

// One step per glasses screen. A method that is a single paragraph is cut into a sentence or two
// per screen, so it can still be followed from the hob; headings go on the step after them.
export function cookSteps(text) {
  const parts = methodSteps(text);
  const steps = [];
  let heading = null;
  for (const p of parts) {
    if (p.heading != null) { heading = p.heading; continue; }
    steps.push({ heading, text: p.step });
    heading = null;
  }
  if (steps.length === 1 && steps[0].text.length > 220) {
    const sentences = steps[0].text.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) || [steps[0].text];
    const chunks = [];
    let cur = "";
    for (const s of sentences) {
      if (cur && (cur + s).length > 200) { chunks.push(cur.trim()); cur = ""; }
      cur += s;
    }
    if (cur.trim()) chunks.push(cur.trim());
    return chunks.map((t, i) => ({ heading: i === 0 ? steps[0].heading : null, text: t }));
  }
  return steps;
}

function amount(i) {
  return [i.quantity, i.unit].filter((x) => x != null && String(x).trim() !== "").join(" ");
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

// ---------- Bon App: menu reading ----------

const MENU_MAX_PAGES = 6;
const MENU_MAX_CHARS = 7_000_000; // per page, base64 (about 5 MB of JPEG)
const VERDICTS = new Set(["like", "ask", "skip"]);
const cut = (v, n) => String(v ?? "").trim().slice(0, n);

// Only what the glasses screens show, with every field bounded.
export function slimMenu(r) {
  const dishes = (Array.isArray(r?.dishes) ? r.dishes : []).slice(0, 80).map((d) => ({
    name: cut(d.name, 120),
    english: cut(d.english_name, 120),
    line: cut(d.one_line, 140),
    explanation: cut(d.explanation, 500),
    price: cut(d.price, 20),
    usually: (Array.isArray(d.usually_in) ? d.usually_in : []).slice(0, 10).map((x) => cut(x, 40)).filter(Boolean),
    verdict: VERDICTS.has(d.verdict) ? d.verdict : "skip",
    reason: cut(d.reason, 160),
    photo: cut(d.photo_query || d.english_name || d.name, 100),
  })).filter((d) => d.name);
  // Overlapping shots of one menu: keep each dish once (Bon App is asked to, this makes sure).
  const seen = new Set();
  const unique = dishes.filter((d) => {
    const k = d.name.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/\W+/g, " ").trim();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  // Tal wants only what he can eat on the glasses: "skip" dishes are counted, not listed.
  return {
    cuisine: cut(r?.cuisine, 40),
    language: cut(r?.language, 40),
    read: Number.isInteger(r?.read) ? r.read : unique.length,
    unreadable: Number.isInteger(r?.unreadable) ? r.unreadable : 0,
    skipped: unique.filter((d) => d.verdict === "skip").length,
    dishes: unique.filter((d) => d.verdict !== "skip"),
  };
}

const WIKI_UA = "metappss-glasses/1.0 (https://metappss.com)";

// The lead image of the English Wikipedia article that best matches the dish, as a URL on
// upload.wikimedia.org, or null.
export async function wikipediaDishImage(q, fetcher) {
  const api = new URL("https://en.wikipedia.org/w/api.php");
  for (const [k, v] of Object.entries({ action: "query", format: "json", formatversion: "2", generator: "search", gsrsearch: q, gsrlimit: "3", gsrnamespace: "0", prop: "pageimages", piprop: "thumbnail", pithumbsize: "640" })) api.searchParams.set(k, v);
  const res = await fetcher(api.toString(), { headers: { "user-agent": WIKI_UA, accept: "application/json" } });
  if (!res.ok) return null;
  const pages = ((await res.json())?.query?.pages || []).slice().sort((a, b) => (a.index ?? 9) - (b.index ?? 9));
  for (const p of pages) {
    const src = p.thumbnail?.source;
    if (src && new URL(src).hostname === "upload.wikimedia.org" && !/\.svg/i.test(src)) return src;
  }
  return null;
}

async function dishPhoto(url, fetcher) {
  const q = cut(url.searchParams.get("q"), 100);
  if (!q) return json({ error: "need q" }, 400);
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const key = new Request(`https://metappss.com/cache/bonapp-photo?q=${encodeURIComponent(q.toLowerCase())}`);
  const hit = cache && (await cache.match(key));
  if (hit) return hit;
  const src = await wikipediaDishImage(q, fetcher);
  let res;
  if (!src) {
    res = new Response(null, { status: 404, headers: { "cache-control": "public, max-age=86400" } });
  } else {
    const img = await fetcher(src, { headers: { "user-agent": WIKI_UA } });
    const type = img.headers.get("content-type") || "";
    if (!img.ok || !type.startsWith("image/")) return new Response(null, { status: 404 });
    res = new Response(img.body, { headers: { "content-type": type, "cache-control": "public, max-age=604800" } });
  }
  if (cache) await cache.put(key, res.clone());
  return res;
}

async function bonapp(route, url, request, env, fetcher) {
  if (route === "home" && request.method === "GET") {
    const date = url.searchParams.get("date");
    if (!DATE.test(date || "")) return json({ error: "need date" }, 400);
    const [plan, list] = await Promise.all([
      callApp(APPS.bonapp, env, fetcher, `/api/meal-plan?start=${date}&end=${date}`),
      callApp(APPS.bonapp, env, fetcher, "/api/shopping?scope=household"),
    ]);
    const order = { dinner: 0, lunch: 1, breakfast: 2, snack: 3 };
    const meals = (plan || []).filter((m) => m.recipe_id).sort((a, b) => (order[a.meal_slot] ?? 9) - (order[b.meal_slot] ?? 9));
    return json({
      tonight: meals.map((m) => ({ id: m.recipe_id, title: m.recipe_title, slot: m.meal_slot })),
      left: (list || []).filter((i) => !i.checked).length,
    });
  }
  if (route === "shopping" && request.method === "GET") {
    const list = await callApp(APPS.bonapp, env, fetcher, "/api/shopping?scope=household");
    return json({
      items: (list || []).map((i) => ({ id: i.id, name: i.name, amount: amount(i), aisle: i.aisle || "Other", checked: !!i.checked, by: i.checked_by || null })),
    });
  }
  if (route === "tick" && request.method === "POST") {
    if (request.headers.get("origin") !== url.origin) return json({ error: "forbidden" }, 403);
    const { id, checked } = await request.json().catch(() => ({}));
    if (!Number.isInteger(id) || id <= 0 || typeof checked !== "boolean") return json({ error: "need id and checked" }, 400);
    const me = await callApp(APPS.bonapp, env, fetcher, "/api/auth/me");
    const item = await callApp(APPS.bonapp, env, fetcher, `/api/shopping/${id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ checked, checked_by: String(me.name || "").toLowerCase() || undefined }),
    });
    return json({ id: item.id, checked: !!item.checked, by: item.checked_by || null });
  }
  if (route === "recipes" && request.method === "GET") {
    const q = (url.searchParams.get("q") || "").trim().slice(0, 80);
    const list = await callApp(APPS.bonapp, env, fetcher, `/api/recipes${q ? `?q=${encodeURIComponent(q)}` : ""}`);
    const rows = Array.isArray(list) ? list : list.recipes || [];
    return json({
      recipes: rows.slice(0, 60).map((r) => ({ id: r.id, title: r.title, minutes: r.total_minutes ?? null, favorite: !!r.is_favorited })),
    });
  }
  if (route === "recipe" && request.method === "GET") {
    const id = Number(url.searchParams.get("id"));
    if (!Number.isInteger(id) || id <= 0) return json({ error: "need id" }, 400);
    const r = await callApp(APPS.bonapp, env, fetcher, `/api/recipes/${id}`);
    return json({
      id: r.id, title: r.title, minutes: r.total_minutes ?? null, servings: r.servings ?? null,
      // qty and unit too, so the glasses can scale amounts to the servings chosen (public/bonapp/cook.js).
      ingredients: (r.ingredients || []).map((i) => ({ name: i.name, amount: amount(i), qty: i.quantity ?? null, unit: i.unit ?? null })),
      steps: cookSteps(r.method),
    });
  }
  if (route === "menu" && request.method === "POST") {
    if (request.headers.get("origin") !== url.origin) return json({ error: "forbidden" }, 403);
    const { images } = await request.json().catch(() => ({}));
    if (!Array.isArray(images) || !images.length || images.length > MENU_MAX_PAGES) return json({ error: `Snap 1 to ${MENU_MAX_PAGES} pages` }, 400);
    if (images.some((i) => typeof i !== "string" || !i || i.length > MENU_MAX_CHARS)) return json({ error: "A photo is too large" }, 400);
    const r = await callApp(APPS.bonapp, env, fetcher, "/api/menu/read", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ images }),
    });
    return json(slimMenu(r));
  }
  if (route === "ask" && request.method === "POST") {
    if (request.headers.get("origin") !== url.origin) return json({ error: "forbidden" }, 403);
    const b = await request.json().catch(() => ({}));
    const id = Number(b.id);
    const question = cut(b.question, 500);
    if (!Number.isInteger(id) || id <= 0) return json({ error: "need id" }, 400);
    if (!question) return json({ error: "Ask a question" }, 400);
    const servings = Number(b.servings);
    const r = await callApp(APPS.bonapp, env, fetcher, `/api/recipes/${id}/ask`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question, step: cut(b.step, 1500), servings: Number.isInteger(servings) && servings > 0 ? servings : undefined }),
    });
    return json({ answer: cut(r.answer, 600) });
  }
  if (route === "photo" && request.method === "GET") return dishPhoto(url, fetcher);
  return json({ error: "not found" }, 404);
}

// ---------- shared entry ----------

export async function handleOwnApp(request, env, which, route, deps = {}) {
  const app = APPS[which];
  const fetcher = deps.fetch || fetch;
  const url = new URL(request.url);
  if (!env.WA_BRIDGE_TOKEN) return json({ error: "Pairing isn't set up (WA_BRIDGE_TOKEN)" }, 503);

  if (route === "pair" && request.method === "POST") {
    if (request.headers.get("origin") !== url.origin) return json({ error: "forbidden" }, 403);
    const { code } = await request.json().catch(() => ({}));
    if (!(await codeIsValid(env, code))) return json({ error: "That code didn't match. Check it on your laptop and try again." }, 400);
    const res = json({ ok: true });
    res.headers.append("set-cookie", await signedDeviceCookie(env, app.cookie, `/api/${which}`));
    return res;
  }

  if (!(await deviceIsPaired(request, env, Date.now(), app.cookie))) {
    return json({ error: `Pair these glasses to use ${app.name}`, pair: true }, 401);
  }
  if (!fromThisSite(request)) return json({ error: "forbidden" }, 403);
  if (!env[app.tokenVar]) return json({ error: `${app.name} isn't connected yet (${app.tokenVar})`, setup: true }, 503);

  try {
    return which === "parcool" ? await parcool(route, url, env, fetcher) : await bonapp(route, url, request, env, fetcher);
  } catch (e) {
    if (e instanceof Upstream) return json({ error: e.message }, e.status);
    return json({ error: `${app.name} can't be reached` }, 502);
  }
}
