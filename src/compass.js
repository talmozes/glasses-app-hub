// The last compass test, so Tal can copy it on the Mac instead of typing it from the glasses.
// Behind the site lock like every API; numbers only, no position.
//   POST /api/compass/result   from the glasses, when a test ends
//   GET  /api/compass/result   {result} for /compass/result.html
// Kept in KV binding PLACES, key "compass:last".

const KEY = "compass:last", MAX = 60_000;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

export async function handleCompass(request, env, path) {
  if (path !== "result") return json({ error: "Not found" }, 404);
  if (!env.PLACES) return json({ error: "KV binding PLACES is missing" }, 500);
  if (request.method === "GET") return json({ result: await env.PLACES.get(KEY, "json") });
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!(request.headers.get("content-type") || "").startsWith("application/json")) return json({ error: "Send JSON" }, 415);
  const text = await request.text();
  if (text.length > MAX) return json({ error: "Too long" }, 413);
  let result;
  try { result = JSON.parse(text); } catch { return json({ error: "Not JSON" }, 400); }
  if (!result || typeof result !== "object" || !Number.isFinite(result.at)) return json({ error: "Not a test result" }, 400);
  await env.PLACES.put(KEY, JSON.stringify(result));
  return json({ ok: true });
}
