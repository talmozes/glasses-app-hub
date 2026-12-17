// App registry for the hub. Week 1 reads the static list in public/apps.json.
// Week 3 moves this to Cloudflare KV (binding APPS) so the admin page can add
// apps without a deploy.
export async function onRequestGet({ env, request }) {
  if (env.APPS) {
    const list = await env.APPS.get("apps", "json");
    if (list) {
      return new Response(JSON.stringify(list), {
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      });
    }
  }
  return env.ASSETS.fetch(new URL("/apps.json", request.url));
}
