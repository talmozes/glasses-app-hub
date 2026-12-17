# Glasses app hub

Web apps for Meta Ray-Ban Display glasses, served from one domain:
the hub at `/`, each app at `/<name>/`.

## What's here

| Path | What it is |
| --- | --- |
| `public/index.html` | The hub: a 2×2 grid of app tiles, paged with left/right |
| `public/kit/` | Glasses UI kit: 600×600 black canvas, focus ring, arrow-key navigation |
| `public/youtube/` | YouTube app: trending, search, official embed player |
| `public/apps.json` | The app list the hub shows (moves to Cloudflare KV in week 3) |
| `functions/api/yt/` | YouTube Data API proxy; keeps the key on the server, caches results |
| `functions/api/apps.js` | App registry endpoint for the hub |

## Run it on your computer

1. Install Node.js 20 or newer.
2. `npm install`
3. `cp .dev.vars.example .dev.vars` and put your YouTube Data API key in it.
4. `npm run dev`, then open http://localhost:8788.
5. Use the arrow keys, Enter and Escape to act like the Neural Band.
   Meta's Chrome extension simulator also works.

## Put it online (Cloudflare Pages)

1. In Cloudflare: Workers & Pages > Create > Pages > Connect to Git, pick this repo.
   Build command: none. Output directory: `public`.
2. Settings > Variables and Secrets: add `YT_API_KEY` as a secret.
3. Custom domains: add your domain.
4. In the Meta AI app: Devices > your glasses > Display glasses >
   App connections > Web apps > add `https://<your domain>/`.

## Controls on the glasses

| Gesture | Key | Does |
| --- | --- | --- |
| Swipe | Arrow keys | Move focus |
| Pinch | Enter | Open / press |
| Back | Escape | Player → list → hub |
