// Airport lounges for the Travel app: the lounges in the terminal Tal flies from, which ones his ticket or
// memberships get him into, and where they are. Called from /api/travel/lounges (src/travel.js).
//
// - Terminal: FlightAware's terminal_origin, else the email's. Lounges come from Google Places (New) Text
//   Search with the Maps key (MAPS_API_KEY), kept to that terminal, cached in KV PLACES
//   (`travel:lounges:<IATA>:<terminal>`) for a week, so a trip costs a search or two.
// - Open now / until when is worked out at request time from the cached opening periods.
// - Entry: Google doesn't say who gets in. Tags come from the lounge's name: the airline's own lounges
//   (Business/First, or "your airline" when the cabin isn't known), and brands that Amex Platinum and
//   Priority Pass are known to cover. Anything else says "Check entry". Memberships are set on
//   /travel-setup/.
// - Google gives indoor turn-by-turn only inside its own Maps app, so the glasses get a map with you and
//   the lounge, a straight-line walk estimate, and the listing's address and summary.

import { airport } from "./airports.js";

const PLACES = "https://places.googleapis.com/v1/places:searchText";
const FIELDS = [
  "places.id", "places.displayName", "places.location", "places.formattedAddress",
  "places.shortFormattedAddress", "places.regularOpeningHours.periods", "places.editorialSummary",
  "places.businessStatus",
].join(",");
const CACHE_FOR = 7 * 86400_000;

export const MEMBERSHIPS = {
  priority_pass: "Priority Pass",
  amex_platinum: "Amex Platinum",
};
export const DEFAULT_MEMBERSHIPS = ["priority_pass", "amex_platinum"]; // what Tal told us, 20 Dec 2026

// The airline's own lounges, by IATA code: words in the lounge's name.
const AIRLINE_LOUNGES = {
  LY: ["el al", "king david"],
  VS: ["virgin", "clubhouse"],
  BA: ["british airways", "galleries", "concorde room"],
  LH: ["lufthansa"],
  LX: ["swiss"],
  OS: ["austrian"],
  AF: ["air france"],
  KL: ["klm", "crown lounge"],
  UA: ["united club", "united polaris"],
  AA: ["admirals club", "flagship lounge"],
  DL: ["delta sky club", "delta one"],
  EK: ["emirates"],
  EY: ["etihad"],
  QR: ["qatar", "al mourjan"],
  TK: ["turkish airlines"],
  IB: ["iberia", "velazquez"],
  AY: ["finnair"],
  SQ: ["singapore airlines", "silverkris"],
  CX: ["cathay"],
  AC: ["maple leaf"],
  A3: ["aegean"],
};
// Alliance lounges count for the alliance's airlines in Business/First.
const ALLIANCE = {
  "star alliance": ["LH", "LX", "OS", "UA", "AC", "TK", "A3", "SQ", "LO", "SK", "TP", "ET", "MS", "NH"],
  skyteam: ["AF", "KL", "DL", "KE", "AZ", "SV", "MU", "VS"],
  oneworld: ["BA", "AA", "IB", "AY", "QR", "CX", "JL", "QF", "RJ", "AS"],
};
// Brands each membership is known to cover. Not a full list: Google has no field for this.
const AMEX = ["centurion", "plaza premium", "escape lounge", "airspace lounge", "delta sky club", "lufthansa", "aspire"];
const PRIORITY_PASS = ["plaza premium", "aspire", "no1 lounge", "no.1 lounge", "clubrooms", "club aspire", "escape lounge", "dan lounge", "primeclass", "marhaba", "airport dimensions", "minute suites", "the club ", "sala vip", "pearl lounge", "airspace lounge"];

export function entryFor(name, { airline = "", cabin = "", memberships = DEFAULT_MEMBERSHIPS } = {}) {
  const n = ` ${String(name || "").toLowerCase()} `;
  const has = (words) => words.some((w) => n.includes(w));
  const premium = /business|first|upper|premium/i.test(cabin);
  const own = AIRLINE_LOUNGES[airline] && has(AIRLINE_LOUNGES[airline]);
  const alliance = Object.entries(ALLIANCE).some(([a, members]) => n.includes(a) && members.includes(airline));
  if (own || alliance) {
    if (premium) return { tag: "Your ticket", kind: "ok" };
    return { tag: cabin ? "Business/First only" : "Your airline", kind: cabin ? "no" : "maybe" };
  }
  if (memberships.includes("amex_platinum") && has(AMEX)) {
    if (n.includes("lufthansa") && airline !== "LH") return { tag: "Lufthansa flights", kind: "no" };
    if (n.includes("delta sky club") && airline !== "DL") return { tag: "Delta flights", kind: "no" };
    return { tag: "Amex Platinum", kind: "ok" };
  }
  if (memberships.includes("priority_pass") && has(PRIORITY_PASS)) return { tag: "Priority Pass", kind: "ok" };
  return { tag: "Check entry", kind: "maybe" };
}

// "4", "T4", "Terminal 4" -> "4".
export const termNum = (t) => String(t || "").replace(/^\s*(terminal|term\.?|t)\s*/i, "").trim().toUpperCase();

// The terminal a listing names, or "".
export function terminalIn(text) {
  const m = /\b(?:terminal|term\.?)\s*([0-9]{1,2}[A-Z]?|[A-Z])\b/i.exec(text) || /\bT([0-9]{1,2}[A-Z]?)\b/.exec(text);
  return m ? m[1].toUpperCase() : "";
}

const LOUNGE_WORDS = /lounge|club|clubhouse|sala vip|salon|galleries|concorde|centurion|suite|טרקלין/i;

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
}

// Places results -> lounges at this airport and terminal (or with no terminal named), others dropped.
export function pickLounges(places, terminal) {
  let list = (places || [])
    .filter((p) => p.location && p.businessStatus !== "CLOSED_PERMANENTLY")
    .map((p) => {
      const name = (p.displayName && p.displayName.text) || "";
      const address = p.formattedAddress || "";
      return {
        id: p.id,
        name,
        address: p.shortFormattedAddress || address,
        terminal: terminalIn(`${name} ${address}`),
        about: (p.editorialSummary && p.editorialSummary.text) || "",
        lat: p.location.latitude,
        lng: p.location.longitude,
        periods: (p.regularOpeningHours && p.regularOpeningHours.periods) || null,
      };
    })
    .filter((l) => LOUNGE_WORDS.test(l.name));
  // Drop listings far from the rest (a lounge bar in town that shares the name).
  if (list.length > 2) {
    const lat = median(list.map((l) => l.lat)), lng = median(list.map((l) => l.lng));
    list = list.filter((l) => metres(lat, lng, l.lat, l.lng) < 6000);
  }
  const t = termNum(terminal);
  if (t) list = list.filter((l) => !l.terminal || l.terminal === t);
  return list;
}

export function metres(lat1, lng1, lat2, lng2) {
  const r = Math.PI / 180;
  const x = (lng2 - lng1) * r * Math.cos(((lat1 + lat2) / 2) * r);
  const y = (lat2 - lat1) * r;
  return Math.round(Math.sqrt(x * x + y * y) * 6371000);
}

// Opening periods (Google's day 0 = Sunday) -> { open, text } at this moment in the airport's time zone.
export function openState(periods, tz, now = Date.now()) {
  if (!periods || !periods.length) return { open: null, text: "" };
  if (periods.length === 1 && periods[0].open && !periods[0].close) return { open: true, text: "open 24 h" };
  let wd, hm;
  try {
    const parts = new Intl.DateTimeFormat("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: tz || "UTC" }).formatToParts(new Date(now));
    const get = (t) => (parts.find((p) => p.type === t) || {}).value;
    wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
    hm = (Number(get("hour")) % 24) * 60 + Number(get("minute"));
  } catch {
    return { open: null, text: "" };
  }
  const WEEK = 7 * 1440;
  const at = wd * 1440 + hm;
  const fmt = (m) => `${String(Math.floor((m % 1440) / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  let nextOpen = null;
  for (const p of periods) {
    if (!p.open) continue;
    const o = p.open.day * 1440 + (p.open.hour || 0) * 60 + (p.open.minute || 0);
    let c = p.close ? p.close.day * 1440 + (p.close.hour || 0) * 60 + (p.close.minute || 0) : o + 1440;
    if (c <= o) c += WEEK;
    for (const shift of [-WEEK, 0]) {
      if (at >= o + shift && at < c + shift) return { open: true, text: `open till ${fmt(c)}` };
    }
    const wait = (o - at + WEEK) % WEEK;
    if (nextOpen == null || wait < nextOpen.wait) nextOpen = { wait, at: o };
  }
  if (!nextOpen) return { open: false, text: "closed" };
  return { open: false, text: nextOpen.wait < 1440 ? `opens ${fmt(nextOpen.at)}` : "closed today" };
}

async function search(env, query, fetcher) {
  const res = await fetcher(PLACES, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": env.MAPS_API_KEY, "x-goog-fieldmask": FIELDS },
    body: JSON.stringify({ textQuery: query, languageCode: "en", pageSize: 20 }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data.error && data.error.message) || `Places API ${res.status}`);
  return data.places || [];
}

// The lounges at this airport and terminal, cached a week.
export async function loungesAt(env, fetcher, code, terminal, now = Date.now()) {
  const t = termNum(terminal);
  const key = `travel:lounges:${code}:${t || "all"}`;
  const cached = await env.PLACES.get(key, "json").catch(() => null);
  if (cached && now - cached.at < CACHE_FOR) return cached.lounges;
  const a = airport(code);
  const named = a && a.name && !a.city.toUpperCase().includes(a.name) ? ` ${a.name[0]}${a.name.slice(1).toLowerCase()}` : "";
  const where = a ? `${a.city}${named} airport (${code})` : `${code} airport`;
  let places = await search(env, `lounges ${where}${t ? ` terminal ${t}` : ""}`, fetcher);
  let lounges = pickLounges(places, t);
  if (t && lounges.length < 2) {
    // Some airports don't name terminals in listings: search the whole airport and keep what fits.
    places = await search(env, `lounges ${where}`, fetcher);
    const more = pickLounges(places, t).filter((l) => !lounges.some((x) => x.id === l.id));
    lounges = lounges.concat(more);
  }
  await env.PLACES.put(key, JSON.stringify({ at: now, lounges }));
  return lounges;
}

// What the glasses get: nearest first when the phone gave a location, else entry first.
export function present(lounges, { airline, cabin, memberships, tz, near, now = Date.now() }) {
  const rank = { ok: 0, maybe: 1, no: 2 };
  return lounges
    .map((l) => {
      const entry = entryFor(l.name, { airline, cabin, memberships });
      const open = openState(l.periods, tz, now);
      const dist = near ? metres(near.lat, near.lng, l.lat, l.lng) : null;
      // Straight line x 1.4 for corridors, at 80 m a minute; only when you're plausibly in the airport.
      const walk = dist != null && dist < 4000 ? Math.max(1, Math.round((dist * 1.4) / 80)) : null;
      const { periods, ...rest } = l;
      return { ...rest, entry, open: open.open, hours: open.text, dist, walk };
    })
    .sort((a, b) =>
      (a.open === false) - (b.open === false) ||
      (a.walk != null && b.walk != null ? a.walk - b.walk : 0) ||
      rank[a.entry.kind] - rank[b.entry.kind] ||
      a.name.localeCompare(b.name));
}
