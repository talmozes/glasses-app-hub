# Glasses app hub

Web apps for Meta Ray-Ban Display glasses, served from one domain:
the hub at `/`, each app at `/<name>/`.

## What's here

| Path | What it is |
| --- | --- |
| `public/index.html` | The hub: a 2×2 grid of app tiles, paged with left/right |
| `public/kit/` | Glasses UI kit: 600×600 black canvas, focus ring, arrow-key navigation |
| `public/youtube/` | YouTube app: trending, search, official embed player |
| `public/mail/`, `public/mail-setup/` | Mail app: all Google accounts in one inbox; laptop page to connect accounts |
| `public/apps.json` | The app list the hub shows (moves to Cloudflare KV in week 3) |
| `src/worker.js` | Worker: serves `public/` and the `/api` routes (YouTube proxy that keeps the key on the server, app registry) |
| `wrangler.jsonc` | Cloudflare Worker config |

## Run it on your computer

1. Install Node.js 20 or newer.
2. `npm install`
3. `cp .dev.vars.example .dev.vars` and put your YouTube Data API key in it.
4. `npm run dev`, then open http://localhost:8787.
5. Use the arrow keys, Enter and Escape to act like the Neural Band.
   Meta's Chrome extension simulator also works.

## Put it online (Cloudflare Workers)

1. Cloudflare: Workers & Pages > Create > Import a repository > `glasses-app-hub`.
   Build command: empty. Deploy command: `npx wrangler deploy`. Click Deploy.
2. Worker > Settings > Variables and Secrets: add `YT_API_KEY` as a Secret.
3. Worker > Settings > Domains & Routes: add custom domain `metappss.com`.
4. Same page: add `www.metappss.com` too; the Worker redirects it to `metappss.com`.
5. In the Meta AI app: Display glasses > App connections > Web apps > add each app by its own address,
   e.g. `https://metappss.com/youtube/`. Add `https://metappss.com/` too if you want the hub.

## Controls on the glasses

| Gesture | Key | Does |
| --- | --- | --- |
| Swipe | Arrow keys | Move focus |
| Pinch | Enter | Open / press |
| Back | Escape | Player → list → hub (if opened from the hub), otherwise closes the app |
