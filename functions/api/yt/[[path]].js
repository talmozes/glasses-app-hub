// YouTube Data API proxy. Keeps the API key on the server and returns a small,
// glasses-friendly shape. Cached at the edge to save quota
// (10,000 units a day; trending costs 1, a search costs 100).
//
//   GET /api/yt/trending          most popular embeddable videos
//   GET /api/yt/search?q=cats     search embeddable videos
//
// Needs the secret YT_API_KEY (Cloudflare Pages > Settings > Variables,
// or .dev.vars for local development). Optional var YT_REGION (default IL).

const API = "https://www.googleapis.com/youtube/v3";

function iso8601ToSeconds(d) {
  const m = /P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(d || "");
  if (!m) return 0;
  const [, days, h, min, s] = m.map((x) => Number(x || 0));
  return days * 86400 + h * 3600 + min * 60 + s;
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
      title: i.snippet.title,
      channel: i.snippet.channelTitle,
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

export async function onRequestGet({ request, env, params, waitUntil }) {
  if (!env.YT_API_KEY) return json({ error: "YT_API_KEY is not set" }, 500);

  const route = (params.path || []).join("/");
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

  waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}
