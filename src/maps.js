// /api/maps/*: Google Maps Platform for the glasses Maps app (/maps/).
//
//   GET /api/maps/search?q=cafe&near=32.08,34.78      Places API (New) Text Search
//   GET /api/maps/route?from=lat,lng&to=lat,lng&mode=walk|bike|drive|transit
//                                                      Routes API computeRoutes
//   GET /api/maps/map?w=600&h=600&path=<encoded polyline>&from=lat,lng&to=lat,lng
//   GET /api/maps/map?w=544&h=200&center=lat,lng&zoom=17&path=...
//                                                      Maps Static API, dark style, as an image
//   POST /api/maps/pair, GET /api/maps/places, GET /api/maps/place?id=   saved places (src/places.js)
//
// The key (Worker secret MAPS_API_KEY) never reaches the browser: every Google call, the map
// image included, goes through here. Restrict the key in Google Cloud to Routes API,
// Places API (New) and Maps Static API, and set a budget alert.
//
// Abuse guard: only pages of this site may call these routes (Sec-Fetch-Site / Origin), and
// each address gets at most RATE_MAX calls per 10 minutes (best effort, per Worker instance).

import { handlePlacesApi } from "./places.js";

const ROUTES = "https://routes.googleapis.com/directions/v2:computeRoutes";
const PLACES = "https://places.googleapis.com/v1/places:searchText";
const STATIC = "https://maps.googleapis.com/maps/api/staticmap";

const MODES = { walk: "WALK", bike: "BICYCLE", drive: "DRIVE", transit: "TRANSIT" };

const ROUTE_FIELDS = [
  "routes.duration",
  "routes.distanceMeters",
  "routes.polyline.encodedPolyline",
  "routes.warnings",
  "routes.legs.steps.distanceMeters",
  "routes.legs.steps.staticDuration",
  "routes.legs.steps.polyline.encodedPolyline",
  "routes.legs.steps.startLocation",
  "routes.legs.steps.endLocation",
  "routes.legs.steps.navigationInstruction",
  "routes.legs.steps.travelMode",
  "routes.legs.steps.transitDetails",
].join(",");

const PLACE_FIELDS = "places.id,places.displayName,places.formattedAddress,places.shortFormattedAddress,places.location";

// Dark map for an additive display: black land, dim roads, grey labels, no POI icons.
const DARK_STYLE = [
  "element:geometry|color:0x000000",
  "element:labels.icon|visibility:off",
  "element:labels.text.fill|color:0x8a979f",
  "element:labels.text.stroke|color:0x000000",
  "feature:poi|visibility:off",
  "feature:administrative|element:geometry|visibility:off",
  "feature:road|element:geometry|color:0x26343a",
  "feature:road.highway|element:geometry|color:0x34464e",
  "feature:transit|element:geometry|color:0x1e2a2f",
  "feature:water|element:geometry|color:0x06141c",
  "feature:landscape.natural|element:geometry|color:0x030807",
];

function json(body, status = 200, maxAge = 0) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": maxAge ? `private, max-age=${maxAge}` : "no-store",
    },
  });
}

// "32.0853,34.7818" -> {latitude, longitude}, or null.
export function parseLatLng(text) {
  const m = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(text || "");
  if (!m) return null;
  const latitude = Number(m[1]);
  const longitude = Number(m[2]);
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return { latitude, longitude };
}

function fmt(p) {
  return `${p.latitude.toFixed(6)},${p.longitude.toFixed(6)}`;
}

const seconds = (d) => Number(String(d || "0s").replace("s", "")) || 0;

const hits = new Map();
export function rateLimited(ip, now = Date.now(), max = 240) {
  if (hits.size > 5000) hits.clear();
  const list = (hits.get(ip) || []).filter((t) => now - t < 10 * 60_000);
  list.push(now);
  hits.set(ip, list);
  return list.length > max;
}

export function fromThisSite(request) {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const origin = request.headers.get("origin");
  const referer = request.headers.get("referer");
  const own = new URL(request.url).origin;
  if (origin) return origin === own;
  return !!referer && referer.startsWith(own + "/");
}

// Trims Google's route to what the glasses need.
export function slimRoute(route) {
  const steps = [];
  for (const leg of route.legs || []) {
    for (const s of leg.steps || []) {
      const nav = s.navigationInstruction || {};
      const step = {
        mode: s.travelMode || "",
        maneuver: nav.maneuver || "",
        text: nav.instructions || "",
        meters: s.distanceMeters || 0,
        seconds: seconds(s.staticDuration),
        start: s.startLocation && s.startLocation.latLng,
        end: s.endLocation && s.endLocation.latLng,
        polyline: (s.polyline && s.polyline.encodedPolyline) || "",
      };
      const t = s.transitDetails;
      if (t) {
        const line = t.transitLine || {};
        const stops = t.stopDetails || {};
        step.transit = {
          line: line.nameShort || line.name || "",
          lineName: line.name || "",
          color: line.color || "",
          textColor: line.textColor || "",
          vehicle: (line.vehicle && line.vehicle.type) || "",
          headsign: t.headsign || "",
          stops: t.stopCount || 0,
          from: (stops.departureStop && stops.departureStop.name) || "",
          to: (stops.arrivalStop && stops.arrivalStop.name) || "",
          departs: stops.departureTime || "",
          arrives: stops.arrivalTime || "",
        };
      }
      steps.push(step);
    }
  }
  return {
    seconds: seconds(route.duration),
    meters: route.distanceMeters || 0,
    polyline: (route.polyline && route.polyline.encodedPolyline) || "",
    warnings: route.warnings || [],
    steps,
  };
}

async function computeRoute(env, from, to, mode, fetcher) {
  const body = {
    origin: { location: { latLng: from } },
    destination: { location: { latLng: to } },
    travelMode: MODES[mode],
    languageCode: "en",
    units: "METRIC",
  };
  if (mode === "drive") body.routingPreference = "TRAFFIC_AWARE";
  if (mode === "transit") body.departureTime = new Date(Date.now() + 60_000).toISOString();
  const res = await fetcher(ROUTES, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": env.MAPS_API_KEY, "x-goog-fieldmask": ROUTE_FIELDS },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (data.error && data.error.message) || `Routes API ${res.status}`;
    return json({ error: msg }, res.status === 400 ? 400 : 502);
  }
  const route = (data.routes || [])[0];
  if (!route) return json({ route: null });
  return json({ route: slimRoute(route) });
}

async function searchPlaces(env, q, near, fetcher) {
  const body = { textQuery: q, languageCode: "en", pageSize: 8 };
  if (near) body.locationBias = { circle: { center: near, radius: 20000 } };
  const res = await fetcher(PLACES, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": env.MAPS_API_KEY, "x-goog-fieldmask": PLACE_FIELDS },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return json({ error: (data.error && data.error.message) || `Places API ${res.status}` }, 502);
  const places = (data.places || []).filter((p) => p.location).map((p) => ({
    id: p.id,
    name: (p.displayName && p.displayName.text) || p.formattedAddress || "Place",
    address: p.shortFormattedAddress || p.formattedAddress || "",
    lat: p.location.latitude,
    lng: p.location.longitude,
  }));
  return json({ places }, 200, 300);
}

export function staticMapUrl(env, params) {
  const url = new URL(STATIC);
  const w = Math.min(640, Math.max(100, Number(params.get("w")) || 600));
  const h = Math.min(640, Math.max(100, Number(params.get("h")) || 600));
  url.searchParams.set("size", `${w}x${h}`);
  url.searchParams.set("scale", params.get("scale") === "2" ? "2" : "1");
  url.searchParams.set("format", "png");
  for (const s of DARK_STYLE) url.searchParams.append("style", s);
  // `done`: the part of the route already walked, drawn dim under the rest.
  const done = params.get("done") || "";
  if (done && /^[\x3f-\x7e]+$/.test(done)) {
    url.searchParams.append("path", `color:0x4a5a60ff|weight:6|enc:${done}`);
  }
  const path = params.get("path") || "";
  if (path && /^[\x3f-\x7e]+$/.test(path)) {
    url.searchParams.append("path", `color:0x38d6ffff|weight:7|enc:${path}`);
  }
  const center = parseLatLng(params.get("center"));
  if (center) {
    url.searchParams.set("center", fmt(center));
    url.searchParams.set("zoom", String(Math.min(20, Math.max(3, Number(params.get("zoom")) || 16))));
  }
  const from = parseLatLng(params.get("from"));
  const to = parseLatLng(params.get("to"));
  if (from) url.searchParams.append("markers", `size:small|color:0x7dffb0|${fmt(from)}`);
  if (to) url.searchParams.append("markers", `color:0xff8a5c|${fmt(to)}`);
  if (!path && !center && !from && !to) return null;
  url.searchParams.set("key", env.MAPS_API_KEY);
  return url;
}

export async function handleMaps(request, env, ctx, route, deps = {}) {
  const fetcher = deps.fetch || fetch;
  // Saved places: pairing and the stored list have their own checks (src/places.js).
  if (route === "pair" || route === "places") return handlePlacesApi(request, env, route, deps);
  if (!env.MAPS_API_KEY) return json({ error: "Maps isn't set up yet (MAPS_API_KEY)" }, 503);
  if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
  if (!fromThisSite(request)) return json({ error: "forbidden" }, 403);
  if (rateLimited(request.headers.get("cf-connecting-ip") || "local")) {
    return json({ error: "Too many requests, wait a few minutes" }, 429);
  }
  const url = new URL(request.url);
  const p = url.searchParams;

  if (route === "place") return handlePlacesApi(request, env, route, deps);

  try {
    if (route === "search") {
      const q = (p.get("q") || "").trim().slice(0, 120);
      if (!q) return json({ error: "missing q" }, 400);
      return await searchPlaces(env, q, parseLatLng(p.get("near")), fetcher);
    }
    if (route === "route") {
      const from = parseLatLng(p.get("from"));
      const to = parseLatLng(p.get("to"));
      const mode = p.get("mode") || "walk";
      if (!from || !to || !MODES[mode]) return json({ error: "need from, to and mode" }, 400);
      return await computeRoute(env, from, to, mode, fetcher);
    }
    if (route === "map") {
      const target = staticMapUrl(env, p);
      if (!target) return json({ error: "need path, center or markers" }, 400);
      const res = await fetcher(target.toString());
      if (!res.ok) return json({ error: `Maps Static API ${res.status}` }, 502);
      return new Response(res.body, {
        status: 200,
        headers: { "content-type": res.headers.get("content-type") || "image/png", "cache-control": "private, max-age=600" },
      });
    }
  } catch {
    return json({ error: "Google Maps can't be reached" }, 502);
  }
  return json({ error: "not found" }, 404);
}
