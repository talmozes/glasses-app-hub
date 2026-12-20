// /api/food/*: the food log on the glasses (metappss.com/food).
//
// Snap a plate and it is read and logged straight away; everything else is optional (Tal, 19 Dec 2026):
// a voice note of what he cooked with, the Bon App recipe he cooked and how many people it fed, a
// snap of the leftovers, portions fixed with left/right, or a meal added without a photo.
//
// Who does what:
//   - Bon App reads the photo (Claude vision, his vegetarian profile): POST /api/plate/read. It names
//     each food, its grams and a nutrition estimate. Bon App also holds his daily targets (fitness
//     goal, GET /api/plate/goals) and his recipes with nutrition per serving.
//   - USDA FoodData Central replaces the estimate per food when USDA_API_KEY is set and the match is
//     plausible (within 2x the estimate's calories per gram); otherwise the estimate stays and the
//     food is marked "estimate". Lookups are cached in KV for 90 days.
//   - The log lives here, in KV PLACES: food:day:<YYYY-MM-DD> = {meals: [...]}, the glasses' own date.
//     Photos are never stored.
//
//   GET  /api/food/today?date=&hour=   targets, totals, what's left, a heads-up, the day's meals
//   GET  /api/food/day?date=           the day's meals in full, with vitamins and minerals
//   GET  /api/food/week?date=          7 days of totals ending on date (vitamins: daily average)
//   POST /api/food/snap        {date, hour, images: [1-2 base64 JPEG], note?}  read, log, return the meal
//   POST /api/food/say         {date, hour, note}                     a meal said in words, logged
//   POST /api/food/portion     {date, id, index, grams | count}       fix one food's amount (0 = remove); count = pieces eaten
//   POST /api/food/details     {date, id, note}                       revise the meal by what was said
//   POST /api/food/recipe      {date, id, recipe_id, people}          it was this Bon App recipe, for N people
//   POST /api/food/leftovers   {date, id, image}                      take off what is still on the plate
//   POST /api/food/delete      {date, id}
//   POST /api/food/again       {date, hour, from: {date, id}}         log a past meal again
//   POST /api/food/recipe-add  {date, hour, recipe_id, servings}      log servings of a recipe, no photo
//   GET  /api/food/quick?date=  usual and recent meals (last 21 days)
//   GET  /api/food/recipes?q=   Bon App recipes with their nutrition per serving
//
// Settings (Cloudflare > Workers > glasses-app-hub > Settings > Variables and Secrets):
//   BONAPP_GLASSES_TOKEN  (already set) Bon App's GLASSES_TOKEN
//   USDA_API_KEY          optional secret, free from https://fdc.nal.usda.gov/api-key-signup
//   PLACES                (already bound) KV namespace

import { fromThisSite } from "./maps.js";

const BONAPP_DEFAULT = "https://bon-app.ai";
const USDA_SEARCH = "https://api.nal.usda.gov/fdc/v1/foods/search";
const MAX_PHOTO_CHARS = 7_000_000;
const DAY_TTL = 400 * 86400; // keep a log a little over a year
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// The nutrients the app tracks, with US FDA Daily Values (adults) where one applies, and the
// FoodData Central nutrient ids that carry each (first found wins).
export const NUTRIENTS = {
  kcal: { label: "Calories", unit: "kcal", ids: [1008, 2047, 2048] },
  protein_g: { label: "Protein", unit: "g", ids: [1003] },
  carbs_g: { label: "Carbs", unit: "g", ids: [1005] },
  fat_g: { label: "Fat", unit: "g", ids: [1004] },
  fibre_g: { label: "Fibre", unit: "g", ids: [1079] },
  sugar_g: { label: "Sugars", unit: "g", ids: [2000, 1063] },
  sodium_mg: { label: "Sodium", unit: "mg", ids: [1093], dv: 2300, limit: true },
  calcium_mg: { label: "Calcium", unit: "mg", ids: [1087], dv: 1300 },
  iron_mg: { label: "Iron", unit: "mg", ids: [1089], dv: 18 },
  magnesium_mg: { label: "Magnesium", unit: "mg", ids: [1090], dv: 420 },
  potassium_mg: { label: "Potassium", unit: "mg", ids: [1092], dv: 4700 },
  zinc_mg: { label: "Zinc", unit: "mg", ids: [1095], dv: 11 },
  vit_a_ug: { label: "Vitamin A", unit: "µg", ids: [1106], dv: 900 },
  vit_c_mg: { label: "Vitamin C", unit: "mg", ids: [1162], dv: 90 },
  vit_d_ug: { label: "Vitamin D", unit: "µg", ids: [1114], dv: 20 },
  vit_b12_ug: { label: "Vitamin B12", unit: "µg", ids: [1178], dv: 2.4 },
  folate_ug: { label: "Folate", unit: "µg", ids: [1190, 1177], dv: 400 },
};
const KEYS = Object.keys(NUTRIENTS);
const MACROS = ["kcal", "protein_g", "carbs_g", "fat_g", "fibre_g"];

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
class Upstream extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0);

// ---------- Bon App ----------
async function bonapp(env, fetcher, path, body) {
  const res = await fetcher(`${env.BONAPP_URL || BONAPP_DEFAULT}${path}`, {
    method: body ? "POST" : "GET",
    headers: { "x-glasses-token": env.BONAPP_GLASSES_TOKEN, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 || res.status === 403) throw new Upstream(502, "Bon App refused the glasses. It may not have the food log yet.");
  if (res.status === 404) throw new Upstream(502, "Bon App doesn't have the food log yet");
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Upstream(502, data.error || `Bon App answered ${res.status}`);
  }
  return res.json();
}

async function goals(env, fetcher) {
  const cached = await env.PLACES.get("food:goals", "json");
  if (cached && Date.now() - cached.at < 15 * 60_000) return cached.data;
  try {
    const data = await bonapp(env, fetcher, "/api/plate/goals");
    await env.PLACES.put("food:goals", JSON.stringify({ at: Date.now(), data }));
    return data;
  } catch (e) {
    if (cached) return cached.data;
    throw e;
  }
}

// ---------- USDA FoodData Central ----------
// Nutrients per gram for the best match of a search phrase, or null. Foundation and SR Legacy
// foods give values per 100 g.
export function usdaPerGram(food) {
  if (!food || !Array.isArray(food.foodNutrients)) return null;
  const byId = new Map();
  for (const n of food.foodNutrients) {
    const id = Number(n.nutrientId ?? n.nutrient?.id);
    const value = Number(n.value ?? n.amount);
    if (Number.isFinite(id) && Number.isFinite(value) && !byId.has(id)) byId.set(id, { value, unit: String(n.unitName || n.nutrient?.unitName || "").toLowerCase() });
  }
  const out = {};
  for (const k of KEYS) {
    const id = NUTRIENTS[k].ids.find((i) => byId.has(i) && !(k === "kcal" && byId.get(i).unit === "kj"));
    if (id != null) out[k] = byId.get(id).value / 100;
  }
  return out.kcal != null ? out : null;
}

async function usdaLookup(env, fetcher, query) {
  const q = String(query || "").trim().toLowerCase().slice(0, 80);
  if (!q || !env.USDA_API_KEY) return null;
  const key = `food:usda:${q}`;
  const hit = await env.PLACES.get(key, "json");
  if (hit) return hit.none ? null : hit;
  const url = new URL(USDA_SEARCH);
  url.searchParams.set("api_key", env.USDA_API_KEY);
  url.searchParams.set("query", q);
  url.searchParams.set("dataType", "Foundation,SR Legacy");
  url.searchParams.set("pageSize", "3");
  try {
    const res = await fetcher(url.toString(), { headers: { accept: "application/json" } });
    if (!res.ok) return null; // a bad key or a USDA outage: estimates are used, nothing is cached
    const data = await res.json();
    const food = (data.foods || []).find((f) => usdaPerGram(f));
    const value = food ? { fdc: food.fdcId, desc: String(food.description || "").slice(0, 80), perGram: usdaPerGram(food) } : { none: true };
    await env.PLACES.put(key, JSON.stringify(value), { expirationTtl: 90 * 86400 });
    return value.none ? null : value;
  } catch {
    return null;
  }
}

// One food from Bon App's reading -> one logged item, nutrients kept per gram so a portion fix scales them.
export function itemFromEstimate(it) {
  const grams = Math.max(1, num(it.grams));
  const perGram = {};
  for (const k of KEYS) perGram[k] = num(it.nutrients?.[k]) / grams;
  const item = { name: String(it.name || "Food").slice(0, 80), grams: Math.round(grams), confidence: it.confidence || "guess", query: it.usda_query || it.name, perGram, source: "estimate" };
  // Foods in pieces (cookies, slices): keep one piece's weight so the amount can be a count. Pieces on a
  // shared tray or in a packet are logged as one piece until Tal says how many he ate (Tal, 20 Dec: a
  // tray of Oreos was logged whole).
  const pieceGrams = num(it.piece_grams), pieces = Math.round(num(it.pieces));
  if (pieceGrams > 0 && pieces >= 1) {
    item.pieceGrams = Math.round(pieceGrams * 10) / 10;
    item.pieces = pieces;
    if (it.shared && pieces > 1) {
      item.grams = Math.max(1, Math.round(pieceGrams));
      item.ask = true;
    }
  }
  return item;
}

// USDA values replace the estimate when they are plausible for this food: a wrong match (a dish
// matched to one ingredient, say) shows as calories per gram far from what Claude saw.
export function applyUsda(item, usda) {
  if (!usda || !usda.perGram) return item;
  const est = item.perGram.kcal, found = usda.perGram.kcal;
  const plausible = est > 0 ? found / est >= 0.5 && found / est <= 2 : found < 0.5;
  if (!plausible) return item;
  const perGram = { ...item.perGram };
  for (const k of KEYS) if (usda.perGram[k] != null) perGram[k] = usda.perGram[k];
  return { ...item, perGram, source: "usda", fdc: usda.fdc, usda: usda.desc };
}

async function enrich(env, fetcher, items) {
  return Promise.all(items.map(async (raw) => {
    const item = itemFromEstimate(raw);
    if (!env.USDA_API_KEY) return item;
    return applyUsda(item, await usdaLookup(env, fetcher, item.query));
  }));
}

// ---------- the log ----------
export function itemTotals(item) {
  const out = {};
  for (const k of KEYS) out[k] = (item.perGram?.[k] || 0) * item.grams;
  return out;
}
export function mealTotals(meal) {
  const out = Object.fromEntries(KEYS.map((k) => [k, 0]));
  for (const it of meal.items || []) {
    const t = itemTotals(it);
    for (const k of KEYS) out[k] += t[k];
  }
  return out;
}
export function dayTotals(day) {
  const out = Object.fromEntries(KEYS.map((k) => [k, 0]));
  for (const m of day.meals || []) {
    const t = mealTotals(m);
    for (const k of KEYS) out[k] += t[k];
  }
  return out;
}
const rounded = (t) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, round1(v)]));

export function slotFor(hour) {
  const h = Number(hour);
  if (!Number.isFinite(h)) return "snack";
  if (h >= 4 && h < 11) return "breakfast";
  if (h >= 11 && h < 15) return "lunch";
  if (h >= 18 && h < 24) return "dinner";
  return "snack";
}

// A heads-up for the day, in words: what's over, what's nearly used up, protein far behind late in the day.
export function headsUp(totals, targets, hour) {
  const name = { kcal: "calories", protein_g: "protein", carbs_g: "carbs", fat_g: "fat" };
  const over = [], near = [];
  for (const k of ["kcal", "carbs_g", "fat_g"]) {
    if (!targets[k]) continue;
    const share = totals[k] / targets[k];
    if (share > 1) over.push(name[k]);
    else if (share >= 0.85) near.push(name[k]);
  }
  const proteinBehind = targets.protein_g && Number(hour) >= 15 && totals.protein_g / targets.protein_g < 0.5;
  const parts = [];
  if (over.length) parts.push(`over on ${over.join(" and ")}`);
  if (near.length) parts.push(`${near.join(" and ")} nearly used up`);
  if (proteinBehind) parts.push("protein far behind");
  if (!parts.length) return null;
  let tip = "";
  if (proteinBehind && (over.includes("carbs") || near.includes("carbs"))) tip = " A high-protein, low-carb meal fits best.";
  else if (proteinBehind) tip = " Something high in protein fits best.";
  else if (over.includes("calories") || near.includes("calories")) tip = " Keep the next meal light.";
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1) + "." + tip;
}

function left(totals, targets) {
  const out = {};
  for (const k of MACROS) if (targets[k]) out[k] = Math.round(targets[k] - totals[k]);
  return out;
}

// The log lives in a Durable Object (one for Tal), not KV: KV is eventually consistent, so a read right
// after a write could return the old day (Tal, 20 Dec: a deleted meal stayed in today's macros), and a
// change made from that stale day would bring deleted meals back. Days logged in KV before the move are
// copied over the first time they are read. Without the binding (tests) it falls back to KV.
function foodStore(env) {
  return env.FOOD_LOG ? env.FOOD_LOG.get(env.FOOD_LOG.idFromName("tal")) : null;
}
async function loadDay(env, date) {
  const store = foodStore(env);
  if (store) {
    const day = await store.getDay(date);
    if (day) return day;
  }
  const old = await env.PLACES.get(`food:day:${date}`, "json");
  if (store && old) await store.putDay(date, old);
  return old || { meals: [] };
}
async function saveDay(env, date, day) {
  const store = foodStore(env);
  if (store) return store.putDay(date, day);
  await env.PLACES.put(`food:day:${date}`, JSON.stringify(day), { expirationTtl: DAY_TTL });
}

function publicItem(it) {
  const pieces = it.pieceGrams ? { pieceGrams: it.pieceGrams, pieces: it.pieces, count: Math.round((it.grams / it.pieceGrams) * 2) / 2, ask: !!it.ask } : {};
  return { name: it.name, grams: it.grams, confidence: it.confidence, source: it.source, usda: it.usda || null, ...pieces, ...rounded(itemTotals(it)) };
}
function publicMeal(m) {
  return {
    id: m.id, time: m.time, slot: m.slot, title: m.title, note: m.note || "", recipe: m.recipe || null,
    leftovers: m.leftovers || null, how: m.how, items: (m.items || []).map(publicItem), totals: rounded(mealTotals(m)),
  };
}

function shiftDate(date, days) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function newId() {
  return Math.random().toString(36).slice(2, 10);
}

function titleOf(items) {
  return items.map((i) => i.name).slice(0, 2).join(", ") || "Meal";
}

// Read the request body and check the date (the glasses' own local date) and, when needed, the meal.
async function body(request) {
  return request.json().catch(() => ({}));
}

// ---------- entry ----------
export async function handleFood(request, env, route, deps = {}) {
  const fetcher = deps.fetch || fetch;
  const now = deps.now || Date.now();
  const url = new URL(request.url);
  if (!env.PLACES) return json({ error: "Storage isn't set up (KV PLACES)" }, 503);
  if (request.method === "POST" && !fromThisSite(request)) return json({ error: "forbidden" }, 403);
  const needBonApp = () => {
    if (!env.BONAPP_GLASSES_TOKEN) throw new Upstream(503, "Bon App isn't connected yet (BONAPP_GLASSES_TOKEN)");
  };

  try {
    if (request.method === "GET") {
      const date = url.searchParams.get("date") || "";
      if (route === "today") {
        if (!DATE.test(date)) return json({ error: "need date" }, 400);
        needBonApp();
        const [g, day] = await Promise.all([goals(env, fetcher), loadDay(env, date)]);
        const totals = dayTotals(day);
        const targets = g.targets || {};
        return json({
          date, targets, source: g.source || {}, vegetarian: !!g.vegetarian,
          totals: rounded(totals), left: left(totals, targets),
          headsUp: headsUp(totals, targets, url.searchParams.get("hour")),
          meals: day.meals.map((m) => ({ id: m.id, time: m.time, slot: m.slot, title: m.title, kcal: Math.round(mealTotals(m).kcal) })),
          usda: !!env.USDA_API_KEY,
        });
      }
      if (route === "day") {
        if (!DATE.test(date)) return json({ error: "need date" }, 400);
        const day = await loadDay(env, date);
        const g = env.BONAPP_GLASSES_TOKEN ? await goals(env, fetcher).catch(() => null) : null;
        return json({ date, meals: day.meals.map(publicMeal), totals: rounded(dayTotals(day)), targets: g?.targets || null, dv: Object.fromEntries(KEYS.filter((k) => NUTRIENTS[k].dv).map((k) => [k, NUTRIENTS[k].dv])), usda: !!env.USDA_API_KEY });
      }
      if (route === "week") {
        if (!DATE.test(date)) return json({ error: "need date" }, 400);
        const dates = Array.from({ length: 7 }, (_, i) => shiftDate(date, i - 6));
        const days = await Promise.all(dates.map((d) => loadDay(env, d)));
        const logged = days.map((d, i) => ({ date: dates[i], totals: rounded(dayTotals(d)), meals: d.meals.length }));
        const withFood = logged.filter((d) => d.meals);
        const avg = Object.fromEntries(KEYS.map((k) => [k, withFood.length ? round1(withFood.reduce((s, d) => s + d.totals[k], 0) / withFood.length) : 0]));
        return json({ days: logged, average: avg, daysLogged: withFood.length, dv: Object.fromEntries(KEYS.filter((k) => NUTRIENTS[k].dv).map((k) => [k, NUTRIENTS[k].dv])) });
      }
      if (route === "quick") {
        if (!DATE.test(date)) return json({ error: "need date" }, 400);
        const dates = Array.from({ length: 21 }, (_, i) => shiftDate(date, -i));
        const days = await Promise.all(dates.map((d) => loadDay(env, d)));
        const seen = new Map();
        days.forEach((d, i) => {
          for (const m of [...d.meals].reverse()) {
            const key = m.title.toLowerCase();
            const s = seen.get(key) || { title: m.title, count: 0, last: null, kcal: Math.round(mealTotals(m).kcal), slots: {} };
            s.count++;
            s.slots[m.slot] = (s.slots[m.slot] || 0) + 1;
            if (!s.last) s.last = { date: dates[i], id: m.id };
            seen.set(key, s);
          }
        });
        const all = [...seen.values()].map((s) => ({ title: s.title, count: s.count, kcal: s.kcal, from: s.last, slot: Object.entries(s.slots).sort((a, b) => b[1] - a[1])[0][0] }));
        const usual = all.filter((s) => s.count >= 3).sort((a, b) => b.count - a.count).slice(0, 8);
        const recent = all.sort((a, b) => (b.from.date + b.from.id).localeCompare(a.from.date + a.from.id)).slice(0, 10);
        return json({ usual, recent });
      }
      if (route === "recipes") {
        needBonApp();
        const q = (url.searchParams.get("q") || "").trim().slice(0, 80);
        const list = await bonapp(env, fetcher, `/api/recipes${q ? `?q=${encodeURIComponent(q)}` : ""}`);
        const rows = Array.isArray(list) ? list : list.recipes || [];
        return json({
          recipes: rows.slice(0, 60).map((r) => ({ id: r.id, title: r.title, servings: servingsOf(r.servings), kcal: r.calories ?? null, protein_g: r.protein_g ?? null, carbs_g: r.carbs_g ?? null, fat_g: r.fat_g ?? null })),
        });
      }
      return json({ error: "not found" }, 404);
    }

    if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
    const b = await body(request);
    const date = String(b.date || "");
    if (!DATE.test(date)) return json({ error: "need date" }, 400);
    const time = new Date(now).toISOString();

    if (route === "snap") {
      needBonApp();
      const images = Array.isArray(b.images) ? b.images : [];
      if (images.length < 1 || images.length > 2 || images.some((i) => typeof i !== "string" || !i || i.length > MAX_PHOTO_CHARS)) return json({ error: "Snap 1 or 2 photos of the plate" }, 400);
      const note = typeof b.note === "string" ? b.note.slice(0, 1000) : "";
      const plate = await bonapp(env, fetcher, "/api/plate/read", { mode: "plate", images, note: note || undefined });
      if (!plate.items?.length) return json({ error: plate.not_food ? "No food in that photo" : "Couldn't make out the food" }, 422);
      const items = await enrich(env, fetcher, plate.items);
      const meal = { id: newId(), time, slot: slotFor(b.hour), title: plate.title || titleOf(items), note, items, how: "photo" };
      return json(await addMeal(env, fetcher, date, meal, b.hour));
    }
    if (route === "say") {
      needBonApp();
      const note = typeof b.note === "string" ? b.note.trim().slice(0, 1000) : "";
      if (!note) return json({ error: "Say what you ate" }, 400);
      const plate = await bonapp(env, fetcher, "/api/plate/read", { mode: "details", note });
      if (!plate.items?.length) return json({ error: "Couldn't tell what that was" }, 422);
      const items = await enrich(env, fetcher, plate.items);
      const meal = { id: newId(), time, slot: slotFor(b.hour), title: plate.title || titleOf(items), note, items, how: "said" };
      return json(await addMeal(env, fetcher, date, meal, b.hour));
    }
    if (route === "again") {
      const from = b.from || {};
      if (!DATE.test(String(from.date || ""))) return json({ error: "need from" }, 400);
      const src = (await loadDay(env, from.date)).meals.find((m) => m.id === from.id);
      if (!src) return json({ error: "That meal is gone" }, 404);
      const meal = { ...structuredClone(src), id: newId(), time, slot: slotFor(b.hour), leftovers: null, how: "again" };
      for (const it of meal.items) delete it.ask;
      return json(await addMeal(env, fetcher, date, meal, b.hour));
    }
    if (route === "recipe-add") {
      needBonApp();
      const id = Number(b.recipe_id), servings = Number(b.servings);
      if (!Number.isInteger(id) || id <= 0 || !(servings > 0 && servings <= 20)) return json({ error: "need recipe_id and servings" }, 400);
      const r = await bonapp(env, fetcher, `/api/recipes/${id}`);
      const meal = { id: newId(), time, slot: slotFor(b.hour), title: r.title, items: [recipeItem(r, servings)], recipe: { id: r.id, title: r.title, servings: round1(servings) }, how: "recipe" };
      return json(await addMeal(env, fetcher, date, meal, b.hour));
    }

    // The rest change one meal of the day.
    const day = await loadDay(env, date);
    const meal = day.meals.find((m) => m.id === b.id);
    if (!meal) return json({ error: "That meal is gone" }, 404);

    if (route === "delete") {
      day.meals = day.meals.filter((m) => m !== meal);
      await saveDay(env, date, day);
      return json({ ok: true });
    }
    if (route === "portion") {
      const i = Number(b.index), it = meal.items[i];
      const count = b.count == null ? null : Number(b.count);
      if (count != null && !(it?.pieceGrams && count >= 0 && count <= 200 && Number.isInteger(count * 2))) return json({ error: "need a count" }, 400);
      const grams = count != null ? count * it.pieceGrams : Number(b.grams);
      if (!Number.isInteger(i) || !it || !(grams >= 0 && grams < 5000)) return json({ error: "need index and grams" }, 400);
      if (grams === 0) meal.items.splice(i, 1);
      else { it.grams = Math.max(1, Math.round(grams)); delete it.ask; }
      if (!meal.items.length) day.meals = day.meals.filter((m) => m !== meal);
    } else if (route === "details") {
      needBonApp();
      const note = typeof b.note === "string" ? b.note.trim().slice(0, 1000) : "";
      if (!note) return json({ error: "Say what to change" }, 400);
      const plate = await bonapp(env, fetcher, "/api/plate/read", { mode: "details", note, items: meal.items.map((it) => ({ name: it.name, grams: it.grams })) });
      if (!plate.items?.length) return json({ error: "Couldn't use that" }, 422);
      meal.items = await enrich(env, fetcher, plate.items);
      meal.note = [meal.note, note].filter(Boolean).join(" · ").slice(0, 1000);
      if (plate.title) meal.title = plate.title;
    } else if (route === "recipe") {
      needBonApp();
      const id = Number(b.recipe_id), people = Number(b.people);
      if (!Number.isInteger(id) || id <= 0 || !(people >= 1 && people <= 20)) return json({ error: "need recipe_id and people" }, 400);
      const r = await bonapp(env, fetcher, `/api/recipes/${id}`);
      const servings = (servingsOf(r.servings) || people) / people;
      // The recipe replaces the food on the plate that it most likely is (the biggest by calories);
      // sides that are not the recipe stay as they were read.
      let main = 0;
      meal.items.forEach((it, i) => { if (itemTotals(it).kcal > itemTotals(meal.items[main]).kcal) main = i; });
      meal.items[main] = recipeItem(r, servings, meal.items[main]);
      meal.recipe = { id: r.id, title: r.title, servings: round1(servings), people };
      meal.title = r.title;
    } else if (route === "leftovers") {
      needBonApp();
      const image = typeof b.image === "string" ? b.image : "";
      if (!image || image.length > MAX_PHOTO_CHARS) return json({ error: "Snap the plate" }, 400);
      const res = await bonapp(env, fetcher, "/api/plate/read", { mode: "leftovers", images: [image], items: meal.items.map((it) => ({ name: it.name, grams: it.grams })) });
      const before = Math.round(mealTotals(meal).kcal);
      const lefts = [];
      for (const x of res.items || []) {
        const it = meal.items[Number(x.index) - 1];
        const f = Math.min(1, num(x.fraction_left));
        if (!it || f <= 0) continue;
        lefts.push({ name: it.name, share: Math.round(f * 100) });
        it.grams = Math.max(0, Math.round(it.grams * (1 - f)));
      }
      meal.items = meal.items.filter((it) => it.grams > 0);
      meal.leftovers = { left: lefts, kcal: before - Math.round(mealTotals(meal).kcal) };
      if (!meal.items.length) day.meals = day.meals.filter((m) => m !== meal);
    } else {
      return json({ error: "not found" }, 404);
    }
    await saveDay(env, date, day);
    return json(await withAfter(env, fetcher, day, meal, b.hour));
  } catch (e) {
    if (e instanceof Upstream) return json({ error: e.message }, e.status);
    return json({ error: "Something went wrong. Try again." }, 502);
  }
}

// Bon App keeps servings as text ("4", "4-6", "Serves 4").
export function servingsOf(s) {
  const m = String(s ?? "").match(/\d+(?:\.\d+)?/);
  const n = m ? Number(m[0]) : 0;
  return n > 0 && n <= 100 ? n : null;
}

// Servings of a Bon App recipe as one logged item: its own calories, protein, carbs and fat per serving.
// Bon App has no vitamins or fibre per recipe, so those come from the food it replaces (the photo's
// reading of the same dish), scaled to the recipe's calories; with no photo they stay unknown (0).
export function recipeItem(r, servings, replaced) {
  const per = { kcal: num(r.calories), protein_g: num(r.protein_g), carbs_g: num(r.carbs_g), fat_g: num(r.fat_g) };
  const grams = replaced ? replaced.grams : Math.round(350 * servings);
  const totals = Object.fromEntries(KEYS.map((k) => [k, 0]));
  if (replaced) {
    const t = itemTotals(replaced);
    const scale = t.kcal > 0 && per.kcal > 0 ? (per.kcal * servings) / t.kcal : 1;
    for (const k of KEYS) totals[k] = t[k] * scale;
  }
  for (const k of Object.keys(per)) if (per[k] > 0 || !replaced) totals[k] = per[k] * servings;
  const perGram = Object.fromEntries(KEYS.map((k) => [k, totals[k] / Math.max(1, grams)]));
  return { name: r.title, grams, confidence: "sure", query: r.title, perGram, source: "recipe" };
}

async function addMeal(env, fetcher, date, meal, hour) {
  const day = await loadDay(env, date);
  day.meals.push(meal);
  day.meals.sort((a, b) => a.time.localeCompare(b.time));
  await saveDay(env, date, day);
  return withAfter(env, fetcher, day, meal, hour);
}

// The meal, and what's left of the day's targets after it.
async function withAfter(env, fetcher, day, meal, hour) {
  const g = env.BONAPP_GLASSES_TOKEN ? await goals(env, fetcher).catch(() => null) : null;
  const totals = dayTotals(day);
  const targets = g?.targets || {};
  const still = day.meals.includes(meal);
  return { meal: still ? publicMeal(meal) : null, left: left(totals, targets), targets, headsUp: headsUp(totals, targets, hour), usda: !!env.USDA_API_KEY };
}

