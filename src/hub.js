// The hub's app list and the order Tal sets for it on the laptop.
//
//   GET  /api/apps                  apps for the glasses hub, in Tal's order, hidden ones left out
// Laptop, behind Cloudflare Access (paths hub-setup and api/hub-setup):
//   GET  /api/hub-setup/apps        every app plus the saved layout
//   POST /api/hub-setup/layout      {order:[path...], hidden:[path...]}; {} resets to default
//
// The layout is stored in KV binding PLACES, key "hub:layout". Apps not named in the order
// (a new app added to apps.json later) go after the ordered ones, in apps.json order.

import { verifyAccess } from "./whatsapp.js";

const KEY = "hub:layout";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function allApps(request, env) {
  if (env.APPS) {
    const list = await env.APPS.get("apps", "json");
    if (Array.isArray(list)) return list;
  }
  const res = await env.ASSETS.fetch(new URL("/apps.json", request.url));
  return res.ok ? res.json() : [];
}

async function readLayout(env) {
  if (!env.PLACES) return { order: [], hidden: [] };
  const v = await env.PLACES.get(KEY, "json");
  return {
    order: Array.isArray(v?.order) ? v.order : [],
    hidden: Array.isArray(v?.hidden) ? v.hidden : [],
  };
}

export function applyLayout(apps, layout, { keepHidden = false } = {}) {
  const rank = new Map(layout.order.map((p, i) => [p, i]));
  const hidden = new Set(layout.hidden);
  return apps
    .map((app, i) => ({ app, i }))
    .sort((a, b) => (rank.get(a.app.path) ?? 1e6 + a.i) - (rank.get(b.app.path) ?? 1e6 + b.i))
    .map(({ app }) => (keepHidden ? { ...app, hidden: hidden.has(app.path) } : app))
    .filter((app) => keepHidden || !hidden.has(app.path));
}

export async function handleApps(request, env) {
  const [apps, layout] = await Promise.all([allApps(request, env), readLayout(env)]);
  return json(applyLayout(apps, layout));
}

export async function handleHubSetup(request, env, path) {
  if (!(await verifyAccess(request, env))) return json({ error: "sign in through Cloudflare Access" }, 401);
  if (!env.PLACES) return json({ error: "KV binding PLACES is missing" }, 500);

  if (path === "apps" && request.method === "GET") {
    const [apps, layout] = await Promise.all([allApps(request, env), readLayout(env)]);
    return json({ apps: applyLayout(apps, layout, { keepHidden: true }) });
  }

  if (path === "layout" && request.method === "POST") {
    let body;
    try { body = await request.json(); } catch { return json({ error: "bad JSON" }, 400); }
    const known = new Set((await allApps(request, env)).map((a) => a.path));
    const clean = (v) => (Array.isArray(v) ? [...new Set(v.filter((p) => typeof p === "string" && known.has(p)))] : []);
    const layout = { order: clean(body?.order), hidden: clean(body?.hidden) };
    if (!layout.order.length && !layout.hidden.length) await env.PLACES.delete(KEY);
    else await env.PLACES.put(KEY, JSON.stringify(layout));
    return json({ ok: true, layout });
  }

  return json({ error: "not found" }, 404);
}
