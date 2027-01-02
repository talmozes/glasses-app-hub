// Worker entry: serves the static apps in public/ and the /api routes.
//
//   Site lock (src/sitelock.js): every page and API needs the paired device cookie or Access.
//   /api/device/*                 pair the glasses once for the whole site
//   /api/whatsapp/*               WhatsApp app (see src/whatsapp.js; paired devices only)
//   /api/pair/code                pairing code for the laptop page /pair (behind Cloudflare Access);
//                                 /api/whatsapp-pair/code is the old name, kept as an alias
//   /api/maps/*                   Maps app (see src/maps.js; secret MAPS_API_KEY)
//   /api/maps-setup/*             laptop import of saved Google places (src/places.js; Access only)
//   /api/mail/*                   Mail app: Tal's Google accounts (src/mail.js; paired devices only)
//   /api/mail-setup/*             laptop page that connects Google accounts (src/mail.js; Access only)
//   /api/parcool/*, /api/bonapp/*  Tal's own apps parcool.ai and bon-app.ai (src/ownapps.js; paired devices only)
//   /api/travel/*                 Travel copilot: flights from Gmail + FlightAware, lounges (src/travel.js, src/lounges.js; paired devices only)
//   /api/travel-setup/*           laptop page for the found flights (src/travel.js; Access only)
//   /api/food/*                   Food log: plate photos read by Bon App, nutrients, daily targets (src/food.js)
//   /api/plants/*                 Plant recognizer: Pl@ntNet names it, Claude picks a fun fact (src/plants.js)
//   /api/street/*                 Street places finder: Google places near you, signs read by Claude (src/street.js)
//   /api/compass/result           last compass test, to copy on the Mac (src/compass.js)
//   GET /api/version              id of the deploy, so open glasses apps can reload after one
//   GET /api/apps                 app list for the hub, in Tal's order (src/hub.js)
//   /api/hub-setup/*              laptop page that orders and hides hub apps (src/hub.js; Access only)
//   GET /api/yt/trending          most popular embeddable videos
//   GET /api/yt/search?q=cats     search embeddable videos
//
// Secret: YT_API_KEY (Cloudflare > Workers > glasses-app-hub > Settings >
// Variables and Secrets, or .dev.vars locally). Var: YT_REGION (default IL).
// YouTube quota is 10,000 units a day; trending costs 1, a search costs 100,
// so results are cached at the edge.

import { handleWhatsApp, handlePairing } from "./whatsapp.js";
import { handleMaps } from "./maps.js";
import { handleMapsSetup } from "./places.js";
import { handleMail, handleMailSetup } from "./mail.js";
import { handleOwnApp } from "./ownapps.js";
import { handleTravel, handleTravelSetup } from "./travel.js";
import { handleFood } from "./food.js";
import { handlePlants } from "./plants.js";
import { handleStreet } from "./street.js";
import { handleCompass } from "./compass.js";
import { withSiteLock } from "./sitelock.js";
import { handleApps, handleHubSetup } from "./hub.js";

const API = "https://www.googleapis.com/youtube/v3";

function iso8601ToSeconds(d) {
  const m = /P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(d || "");
  if (!m) return 0;
  const [, days, h, min, s] = m.map((x) => Number(x || 0));
  return days * 86400 + h * 3600 + min * 60 + s;
}

// search.list returns HTML-escaped titles ("&#39;", "&amp;"); undo that.
function unescapeHtml(text) {
  return String(text || "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function thumb(snippet) {
  const t = snippet.thumbnails || {};
  return (t.medium || t.high || t.default || {}).url || "";
}

async function youtube(path, params, key) {
  const url = new URL(`${API}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("key", key);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`YouTube API ${res.status}`);
  return res.json();
}

async function trending(env) {
  const data = await youtube("videos", {
    part: "snippet,contentDetails,status",
    chart: "mostPopular",
    regionCode: env.YT_REGION || "IL",
    maxResults: "24",
  }, env.YT_API_KEY);
  return data.items
    .filter((v) => v.status && v.status.embeddable)
    .map((v) => ({
      id: v.id,
      title: v.snippet.title,
      channel: v.snippet.channelTitle,
      thumb: thumb(v.snippet),
      duration: iso8601ToSeconds(v.contentDetails.duration),
    }));
}

async function search(env, q) {
  const found = await youtube("search", {
    part: "snippet",
    type: "video",
    videoEmbeddable: "true",
    safeSearch: "moderate",
    maxResults: "20",
    q,
  }, env.YT_API_KEY);
  const ids = found.items.map((i) => i.id.videoId).filter(Boolean);
  if (!ids.length) return [];
  // One cheap extra call (1 unit) to get durations.
  const details = await youtube("videos", { part: "contentDetails", id: ids.join(",") }, env.YT_API_KEY);
  const dur = Object.fromEntries(details.items.map((v) => [v.id, iso8601ToSeconds(v.contentDetails.duration)]));
  return found.items
    .filter((i) => i.id.videoId)
    .map((i) => ({
      id: i.id.videoId,
      title: unescapeHtml(i.snippet.title),
      channel: unescapeHtml(i.snippet.channelTitle),
      thumb: thumb(i.snippet),
      duration: dur[i.id.videoId] || 0,
    }));
}

function json(body, status = 200, maxAge = 0) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": maxAge ? `public, max-age=${maxAge}` : "no-store",
    },
  });
}


async function handleYouTube(request, env, ctx, route) {
  if (!env.YT_API_KEY) return json({ error: "YT_API_KEY is not set" }, 500);
  const url = new URL(request.url);

  const cache = caches.default;
  const cacheKey = new Request(url.toString(), { method: "GET" });
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let response;
  try {
    if (route === "trending") {
      response = json({ videos: await trending(env) }, 200, 600);
    } else if (route === "search") {
      const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
      if (!q) return json({ error: "missing q" }, 400);
      response = json({ videos: await search(env, q) }, 200, 3600);
    } else {
      return json({ error: "not found" }, 404);
    }
  } catch (e) {
    return json({ error: "upstream error" }, 502);
  }

  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

// The food log's Durable Object class (wrangler.jsonc binding FOOD_LOG).
export { FoodLog } from "./foodstore.js";

export default {
  // Every page and API is for Tal's paired devices only (src/sitelock.js).
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // One canonical address: www.metappss.com -> metappss.com (keeps each
    // app's saved settings in one place).
    if (url.hostname.startsWith("www.")) {
      url.hostname = url.hostname.slice(4);
      return Response.redirect(url.toString(), 301);
    }
    return withSiteLock(request, env, () => route(request, env, ctx));
  },
};

async function route(request, env, ctx) {
  {
    const url = new URL(request.url);
    // The pairing page started as /whatsapp-pair; it now serves every app at /pair.
    // Old links still work. Both paths must stay behind Cloudflare Access.
    if (url.pathname === "/whatsapp-pair" || url.pathname.startsWith("/whatsapp-pair/")) {
      return Response.redirect(new URL("/pair/", url).toString(), 301);
    }
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    for (const prefix of ["/api/pair/", "/api/whatsapp-pair/"]) {
      if (url.pathname.startsWith(prefix)) {
        return handlePairing(request, env, url.pathname.slice(prefix.length));
      }
    }
    if (url.pathname.startsWith("/api/whatsapp/")) {
      return handleWhatsApp(request, env, url.pathname.slice("/api/whatsapp/".length));
    }
    if (url.pathname.startsWith("/api/mail-setup/")) {
      return handleMailSetup(request, env, url.pathname.slice("/api/mail-setup/".length));
    }
    if (url.pathname.startsWith("/api/mail/")) {
      return handleMail(request, env, url.pathname.slice("/api/mail/".length));
    }
    if (url.pathname.startsWith("/api/travel-setup/")) {
      return handleTravelSetup(request, env, url.pathname.slice("/api/travel-setup/".length));
    }
    if (url.pathname.startsWith("/api/travel/")) {
      return handleTravel(request, env, ctx, url.pathname.slice("/api/travel/".length));
    }
    if (url.pathname.startsWith("/api/food/")) {
      return handleFood(request, env, url.pathname.slice("/api/food/".length));
    }
    if (url.pathname.startsWith("/api/plants/")) {
      return handlePlants(request, env, url.pathname.slice("/api/plants/".length));
    }
    if (url.pathname.startsWith("/api/compass/")) {
      return handleCompass(request, env, url.pathname.slice("/api/compass/".length));
    }
    if (url.pathname.startsWith("/api/street/")) {
      return handleStreet(request, env, url.pathname.slice("/api/street/".length));
    }
    if (url.pathname.startsWith("/api/maps-setup/")) {
      return handleMapsSetup(request, env, url.pathname.slice("/api/maps-setup/".length));
    }
    for (const which of ["parcool", "bonapp"]) {
      if (url.pathname.startsWith(`/api/${which}/`)) {
        return handleOwnApp(request, env, which, url.pathname.slice(`/api/${which}/`.length));
      }
    }
    if (url.pathname.startsWith("/api/maps/")) {
      return handleMaps(request, env, ctx, url.pathname.slice("/api/maps/".length));
    }
    if (url.pathname.startsWith("/api/hub-setup/")) {
      return handleHubSetup(request, env, url.pathname.slice("/api/hub-setup/".length));
    }
    if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
    if (url.pathname === "/api/apps") return handleApps(request, env);
    if (url.pathname === "/api/version") return json({ version: env.CF_VERSION_METADATA?.id || "dev" });
    if (url.pathname.startsWith("/api/yt/")) {
      return handleYouTube(request, env, ctx, url.pathname.slice("/api/yt/".length));
    }
    if (url.pathname.startsWith("/api/")) return json({ error: "not found" }, 404);
    return env.ASSETS.fetch(request);
  }
}
