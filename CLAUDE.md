# Glasses app hub: notes for Claude

Web apps for Meta Ray-Ban Display, hosted as a Cloudflare Worker with static assets
(static files in `public/`, API routes in `src/worker.js`, config in `wrangler.jsonc`).

## Rules for every glasses screen
- Fixed 600×600 viewport, no page scroll. Black = see-through: dark backgrounds, bright text.
- Input is only ArrowUp/Down/Left/Right, Enter, Escape. Every control gets class `focusable`
  and is reachable by arrows. Targets at least 88 px tall where possible.
- Include `/kit/glasses.css` and `/kit/nav.js`.
- The glasses' Back button is browser history Back (not an Escape key). Every nested view
  (player, full screen, detail page) must `history.pushState` when it opens and close on
  `popstate`; make `Glasses.onBack` call `history.back()`. Otherwise Back closes the whole app.
- The glasses composer commits text via `input`/`change` events, not Enter: act on those.
- Keep focus off embedded iframes (`tabindex=-1`, `pointer-events:none`) or pinches go to them.
- `<meta name="mrbd-web-app-capable" content="yes">` in every app's head. Icons are PNG ≥ 52 px; no SVG icons.
- Text entry: `type="search"` or `text` inputs only (the on-glasses composer doesn't work on password fields).
- The glasses keep apps alive (paused), so `nav.js` reloads an app when `/api/version` (deploy id) changed:
  on return to screen or the first input after a quiet minute, only on the first view (history depth 0, tracked by wrapping pushState) and not while typing.
- Never navigate to another domain; fetch outside data through `/api/*` routes in `src/worker.js`.

## Site lock (whole site is Tal's only)
`src/sitelock.js` wraps every request: pages and APIs need the site cookie `glasses_device`
(Path=/, signed with `WA_BRIDGE_TOKEN`, 180 days, renewed once a day while used) or a Cloudflare
Access sign-in; otherwise pages get `/kit/locked.html` (pair with the /pair code) and APIs a 401
`{pair:true}`. Public: `/kit/`, `/icons/`, `manifest.json` files, privacy, terms, `/api/device/pair`,
each app's `/api/<app>/pair` (also hands out the site cookie) and `/api/<app>/_migrate` (old per-app
cookie -> site cookie). "Sign out all devices" on /pair writes KV `auth:revoked_at`. A new public file
must be added to `isPublic()`. Keep the workers.dev address off in Cloudflare.

## Adding an app
1. `public/<name>/index.html` built from the kit, plus `public/<name>/manifest.json`
   (`start_url` and `scope` = `/<name>/`). Every app must work opened directly at
   `metappss.com/<name>/`, not only from the hub: show a hub button only when
   `Glasses.cameFromThisSite()`.
2. An entry in `public/apps.json` (`name`, `path`, `icon`, `kind`).
3. Any outside data goes through an `/api/<name>/` route in `src/worker.js`; secrets as Worker secrets.

## YouTube
Official IFrame player and Data API v3 only. No stream extraction or ad blocking (YouTube API terms).

## WhatsApp
`/whatsapp/` reads Tal's WA Bridge (repo talmozes/whatsapp-mcp, Fly app talmozes-bonapp-whatsapp)
through `/api/whatsapp/*` (`src/whatsapp.js`) → the bridge's `/api/glasses` routes. The Worker
holds `WA_BRIDGE_TOKEN` (= the bridge's `GLASSES_TOKEN`) and fails closed without it.
- The glasses can't use Cloudflare Access: its sign-in is on another domain and the glasses
  web app bounces back instead of going there. Never put an Access (or any off-site) login in
  front of a glasses app (only laptop pages like `/pair/` and `*-setup/` go in Access: an app path such as
  `food` in Access opens on the Mac, which is signed in, but does nothing on the glasses). Instead the glasses pair once: Access protects only the laptop page
  `/pair/` (+ `/api/pair/`; old `/whatsapp-pair/` redirects there and `/api/whatsapp-pair/` is an
  alias, keep both in Access too), which shows a 10-digit code; typed or spoken on the
  glasses, it gets a signed HttpOnly device cookie (180 days, keyed by `WA_BRIDGE_TOKEN`).
- Every send goes through the confirm screen. Other apps use the bridge all the time: bridge
  changes must be additive, and a bridge deploy restarts its WhatsApp link, so ask Tal first.

## Maps
`/maps/` uses Google Maps Platform through `/api/maps/*` (`src/maps.js`): Routes API (walk, bike,
drive, transit), Places API (New) Text Search, Maps Static API (dark style, proxied as an image).
Worker secret `MAPS_API_KEY`, restricted in Google Cloud to those three APIs; it never goes to the browser.
- Google's terms: Google route data only on a Google map, no text-to-speech of Google content.
- The glasses have no GPS: `navigator.geolocation` comes from the phone; heading is often null.
  `/maps/` has a Location check screen (tap the location badge) for testing on the glasses.
- Maps must stay dark (additive display).
- Tal's Google places (no Google API for saved lists): Google Takeout zip read in the browser on
  the laptop page `/maps-setup/` (Access: paths `maps-setup`, `api/maps-setup`), stored in KV
  binding `PLACES` (key `places`) by `src/places.js`. List places are stored as Google place ID +
  name; the position is fetched on open (Place Details). The glasses pair once for `/api/maps/places`
  with the same 10-digit code as WhatsApp (cookie `maps_device`, path `/api/maps`).
- Location blocked on the glasses although the phone allows it: restart the Meta AI app on the phone.
  Ask for location only from a pinch, never on page load.
- Guidance map: walking (and transit) stays north-up so street names stay readable, and the arrow on you
  points the way ahead; bike and drive turn the map (only on changes of 25°+). "Way ahead" = bearing from
  your position snapped to the route to the route point 30/60/120 m further on (tracked forward only);
  off route, GPS course or the bearing between fixes (never the compass, which follows your head).
  The walked part of the route is drawn grey (`done` param of `/api/maps/map`). The glasses pause web apps while the display is off,
  so no voice then; the "Dark" button (a pinch, when driving) blanks the screen and keeps guiding.

## Mail
`/mail/` shows all of Tal's Google mail accounts (KP-AI, Ferocity Capital, Equrent Workspace + personal
Gmail) in one inbox through `/api/mail/*` (`src/mail.js`) and the Gmail API. Outlook is only the app he
reads them in; Microsoft has no API to accounts added to Outlook, so go to Google directly.
- One Google OAuth Web client (same Cloud project as YouTube/Maps), scope `gmail.modify`; consent
  screen External + In production (Testing kills refresh tokens after 7 days); unverified personal app.
  Worker: `GOOGLE_CLIENT_ID` var, `GOOGLE_CLIENT_SECRET` secret. Redirect URI
  `https://metappss.com/api/mail-setup/callback`.
- Accounts are connected on the laptop page `/mail-setup/` (Access: paths `mail-setup`, `api/mail-setup`).
  Refresh tokens are AES-GCM encrypted (key derived from `WA_BRIDGE_TOKEN`) in KV `PLACES`, key
  `mail:accounts`. Glasses pair with the same 10-digit code (cookie `mail_device`, path `/api/mail`).
- Inbox headers come through Gmail's batch endpoint so all accounts fit in a few subrequests.
- Trash is Gmail Trash, never a permanent delete.
- Reply (`POST /api/mail/reply`): to the sender only (Reply-To, else From), from the account the mail
  came to, same thread; sent as plain text + HTML with the original quoted (inline cid: images dropped); only from the glasses confirm screen. `gmail.modify` covers
  sending, so no extra scope. No new mail, forward or reply-all unless Tal asks.

## Parcool and Bon App
Tal's own apps (parcool.ai, repo talmozes/Parcool; bon-app.ai, repo talmozes/bonapp) as glasses
screens here: `/parcool/` and `/bonapp/`, through `/api/parcool/*` and `/api/bonapp/*` (`src/ownapps.js`).
- The Worker calls each app's own API with header `X-Glasses-Token` (Worker secrets
  `PARCOOL_GLASSES_TOKEN`, `BONAPP_GLASSES_TOKEN` = each app's `GLASSES_TOKEN` Fly secret). The apps accept
  it only for the few routes these screens use, as the one account in their `GLASSES_USER_EMAIL` /
  `GLASSES_PERSON_EMAIL`. Adding a screen that needs another route means adding it to the app's list too
  (Parcool `server/lib/glasses-access.ts`, Bon App `lib/glassesAccess.js`). Off when unset, both sides.
- Glasses pair with the same 10-digit code (cookies `parcool_device`, `bonapp_device`).
- Parcool: place search is `/api/maps/search`; "Navigate" opens `/maps/?to=lat,lng&name=&mode=drive`,
  which shows that place as Maps' first screen so Back returns to Parcool. Bay tiles are a copy of
  Parcool's `bay-presentation.ts` / `day-strip.ts` in `public/parcool/present.js`: keep them in step.
- Bon App: shopping list (tick only, never delete) and recipes in cook mode. Method steps are split
  like Bon App's `public/js/recipeMethod.js`.
- Cook mode (2026-12-20): servings stepper scales amounts on the glasses (`public/bonapp/cook.js`, from
  each ingredient's `qty` + `unit`; non-numeric amounts stay as written; step text is not rescaled). A step
  naming a time offers a timer; timers store an end time in localStorage (the glasses pause apps with the
  display off, so no chime then: the alert waits for the display). Chime is Web Audio, woken on the Start pinch.
  Screen Wake Lock is requested in cook views where allowed. "Ask" (`POST /api/bonapp/ask`) -> Bon App
  `POST /api/recipes/:id/ask` (Claude, short answer, Tal's prefs; saves nothing). No hands-free voice: a web
  app can't listen all the time, so swipe turns pages and Ask uses the composer.
- Bon App "Read a menu": the glasses camera (`getUserMedia`, Developer Mode, max 720×1280; a still is a
  video frame drawn to a canvas, `ImageCapture.takePhoto` doesn't work) snaps up to 6 overlapping shots (the camera sees only part of a menu), asked for only
  from a pinch. `POST /api/bonapp/menu` → Bon App `POST /api/menu/read` (Claude vision + Tal's food
  preferences; no photo saved) in two steps: transcribe only lines read with certainty, then sort those
  lines as text, each dish tied to its line, so no dish can be made up (one-step reading invented dishes
  on Tal's first real menu). Allergies and dislikes are re-checked in code. Only like / ask dishes are
  shown (Tal: "only what to eat"); skip is just counted. A snap keeps the sharpest of 5 frames. The camera view says live whether the text is big enough (`textPitch`: line spacing in camera pixels, under 26 = too far; a whole menu in one shot is ~20 and unreadable, a close-up section ~40). Dish photos come from Wikipedia (`GET /api/bonapp/photo?q=`, proxied and cached) and are
  labelled as a typical look, not the restaurant's. Every result screen says to check allergies with staff.
  Google's Custom Search API is closed to new customers (shuts 1 Jan 2027): don't use it for photos.
- Both apps have other users: changes there must be additive, and Parcool deploys by hand from Tal's Mac.

## Travel
`/travel/` shows Tal's next flight (gate, seat, boarding, live status) through `/api/travel/*` (`src/travel.js`).
- Bookings: the Gmail accounts connected for Mail (reuses `src/mail.js` tokens, no new scope). The scan reads
  schema.org FlightReservation JSON-LD first, else the text (flight number + date; seat, boarding, gate,
  booking code only when the email is about one flight). Later emails fill in fields. Only flight details are
  stored, in KV `PLACES` key `travel:data` (found, manual, Tal's edits); a scan runs on first open, every 6 h
  in the background, or from "Check mail" / the laptop page.
- Each booking (booking code) is settled by its emails in time order: a cancellation email (subject says
  cancel/refund; a second Gmail query finds them even in Promotions, El Al sends them from its marketing address)
  drops the flights it names, or the whole booking; a newer full itinerary drops flights only older emails had.
  Dropped trips stay on the laptop page greyed ("Cancelled" / "Changed"), off the glasses. Partial emails
  (check-in, boarding pass) never drop anything. Emails whose subject names another passenger ("YANG/QIAN: ...")
  are skipped; the traveller is set on the laptop page, else the name most emails carry.
- Text formats seen: El Al receipt (flight, departure time, then "23Dec2026"; "Seat :" per segment), Virgin
  (flight, "08 JAN", airport, time; seats listed together after the flights in order).
- Route and flight length come from the email too: airport codes on their own lines (Virgin) or airport names
  before the flight number (El Al), matched in `src/airports.js` (IATA, city, time zone, name keywords; add rows
  for new airports). Length: the email's "Duration", else departure and arrival local times across the two time
  zones; live status replaces both when it has them.
- Live status: FlightAware AeroAPI (`/flights/{ident}?ident_type=designator`), Worker secret `FLIGHTAWARE_API_KEY`,
  Personal tier (personal use, $5/month free). Only when a screen asks, from 2 days before departure; cached in KV
  (`travel:fa:<flight>:<date>`) 3 min near departure, else 30 min. Don't add polling that spends calls with no screen open.
- Alerts (gate change, delay +15 min, cancelled, boarding now) are worked out on the glasses against localStorage.
- Lounges (`GET /api/travel/lounges?id=&near=`, `src/lounges.js`): terminal from FlightAware (`terminal_origin`), else the
  email; Places (New) Text Search with `MAPS_API_KEY`, kept to that terminal, cached in KV `travel:lounges:<IATA>:<T>` 7 days;
  open/closed worked out per request from cached periods in the airport's time zone. Entry tags by lounge name: the
  airline's own/alliance lounges (Business/First), Amex Platinum and Priority Pass brand lists (no API says who gets in:
  anything else is "Check entry"). Memberships ticked on `/travel-setup/` (KV `travel:data.memberships`; default Priority
  Pass + Amex Platinum, Tal has both). Google gives indoor turn-by-turn only in its own app: the glasses show a dark static
  map (you + lounge), a straight-line walk estimate, the address and summary. Location asked only from the Lounges pinch.
- Laptop page `/travel-setup/` (Access: paths `travel-setup`, `api/travel-setup`): fix seat/boarding, hide,
  add by hand, test live status, lounge memberships. Glasses pair with the same 10-digit code (cookie `travel_device`, path `/api/travel`).

## Food log
`/food/` logs what Tal eats through `/api/food/*` (`src/food.js`). Snap a plate: it is read and logged at once
(Tal: the default is photo only, e.g. a glance in a restaurant); details are optional: voice note, the Bon App
recipe he cooked + how many people it fed, leftovers snap, left/right portion fixes, quick add without a photo.
- Bon App does the reading (`POST /api/plate/read`, modes plate | details | leftovers; Claude vision with his
  vegetarian profile) and holds the daily targets (`GET /api/plate/goals` from his fitness goal; empty ones are
  worked out like Bon App's "Calculate from stats", `lib/fitnessTargets.js`) and recipe nutrition per serving.
  Both routes are in Bon App's `lib/glassesAccess.js`. Nothing is saved on the Bon App side, photos never stored.
- Claude names foods + grams + an estimate; USDA FoodData Central (Worker secret `USDA_API_KEY`, free key)
  replaces the estimate per food only when plausible (0.5-2x the estimate's kcal/g). Without the key everything
  works on estimates. USDA lookups cached in KV 90 days (`food:usda:<query>`).
- Log in the Durable Object `FoodLog` (`src/foodstore.js`, binding `FOOD_LOG`, one instance "tal"), key
  `day:<YYYY-MM-DD>` (the glasses' local date), nutrients stored per gram per food so portion fixes scale. Not KV:
  KV reads can be stale right after a write (a deleted meal stayed in today's macros, and an edit from a stale
  day would bring it back). Days in KV `food:day:<date>` from before the move are copied over on first read. Targets cached 15 min (`food:goals`).
- Branded foods go by brand ("Oreo cookies"; the USDA query is the generic food). Foods in pieces carry one piece's
  weight (`pieceGrams`); pieces on a shared tray or in a packet are logged as ONE piece and the meal screen asks
  "How many did you eat?" (Tal's first snap, a tray of Oreos, was logged whole). `portion` takes `count`; left/right
  on a piece food steps one piece.
- A recipe replaces the biggest food on the plate: macros from Bon App x (servings / people), fibre and
  vitamins from the photo's reading scaled to the recipe's calories (Bon App has none per recipe).

## Star map
`/stars/`: names and constellations where they really are. Everything runs on the glasses (no API, no Worker route).
- Life-size (14°, sits on the real stars) opens first (Tal's choice); swipe up = wide (62°), down = back, sideways = Find,
  pinch = facts about the star in the ring. By day: names only, no lines. Within 16° of the Sun: warning, no star names; Find never
  leads to anything within 20° of the Sun.
- `sky-data.js` is built by `scripts/build-sky-data.py` (d3-celestial BSD-3; distances from HYG, CC BY-SA 4.0: keep the credit).
- Birthday: sign, and the star whose light is as old as you (distance in light years = age), else the year the light arrives.
- Not lined up yet: opens the line-up screen first. The line-up also fixes the height (display vs sensor).
- `/compass/` has an indoor option: face 0/90/180/270° by the iPhone's Compass app.

## Plants
`/plants/` (Maya's idea): look at a plant, pinch, get its name and one fun fact, 2-3 lines at most (`src/plants.js`).
- Pl@ntNet (Worker secret `PLANTNET_API_KEY`, free, 500 a day) names it with a match score. 404 from Pl@ntNet = no plant in the photo.
  Only the aiming square is read (middle 60% of the camera's short side), so one plant is picked out of several.
- On every snap Claude also gets the square, its middle enlarged, the whole view and Pl@ntNet's guesses, lists up to 3
  different plants (front one first; the glasses then show "2 plants here") and may answer with the genus ("Mint") or "too blurry". Still unsure: two guesses. From Tal's first try (22 Dec 2026): mint at 5 cm gave
  spearmint 7% / peppermint 6%, and mixed plants gave a random one. Second try: better, but only from ~5 cm.
  Third: Pl@ntNet was sure of the sweet basil behind and missed the lemon basil in front, so Claude no longer only
  looks at weak matches. `combine()` merges the two answers.
- Glasses camera (Meta's docs): `{video: true}` is 480×640 at 30 fps; ask for 720×1280 (the most) by width AND height,
  and 15 fps, which leaves less compression blur. Stills are video frames. The square is then ~430 px, so it is
  enlarged before sending. The size really given shows top right on the camera screen.
- Claude (Worker secret `ANTHROPIC_API_KEY`, official SDK) picks the fact from the plant's Wikipedia article only, so
  it isn't made up. Kept in KV `plants:fact:<latin>` 90 days. No key: the glasses say so instead of a fact, and one plant per snap.
- The camera starts by itself only when it is already allowed; otherwise the first pinch asks. Photos are never stored.

## Head direction and the sky
`public/kit/head.js` (which way the head points) and `public/kit/sky.js` (Sun, Moon, planets, star positions) are
shared by every app that puts things in their real direction; don't write a second one.
- Meta doesn't promise a true compass: `deviceorientationabsolute` when it fires, else `deviceorientation`, whose zero is
  random each start. The glasses' angles aren't the web standard's (two runs on Tal's pair, 2 Jan 2027): alpha is a
  clockwise compass heading of the face that doesn't change with a lean; beta and gamma are standard; level reads 14° down. `Head.lineUp(az)` corrects it from one known direction. Display view is 14° x 14° (about 42 px a degree).
- `/compass/` is the on-glasses test: heading absolute or not, error against a known direction (own shadow, Moon, planet,
  bright star), change after a full turn and after a minute, location accuracy. Tal's third run: absolute, each way within about 6° of the iPhone, location ±8 m. Each run is saved in KV `compass:last`
  (`src/compass.js`); Tal copies it on the Mac from `/compass/result`. He can't screenshot the glasses.
- Never ask anyone to look at the Sun: to line up by day, face your own shadow (Sun's azimuth + 180°).

## Street places
`/street/` (`src/street.js`, `public/street/`): look at a shop and see what it is in English ("Italian food", "Shoe shop").
Tal chose labels that follow the gaze, with the list as backup.
- Needs `kit/head.js` for direction; position is the phone's. Either can put a label a door or more off, so "Read the sign"
  (camera, Claude) finds the sign among Google's places by name and corrects the position or the heading (`geo.js` `lineUp`).
  The heading correction stays in this app: it can hold some of the phone's position error, so it must not go into head.js's shared line-up.
- Google Places Nearby Search: max 20 places a call, so "all" is 3 calls (food, shops, the rest); asked again every 35 m walked,
  only on the street or list screen. Range picker (30/50/100/500 m, kept in localStorage `street.range`): from 100 m a second
  layer asks for the best-known places (`by=popular`), because the 20 nearest end long before that. 5,000 calls a month free. Hours and rating cost more (1,000 free): only when a place is opened.
- Google's terms: places stay in memory, never in KV; "Google Maps" is shown with them. Claude gets the photo only, never Google's data.
- An unknown place type in `includedTypes` makes Google refuse the whole call: check Table A before adding one.

## Hub menu
`/` lists the apps one per line, scrolling up/down. Order and hidden apps are set on the laptop page
`/hub-setup/` (Access: paths `hub-setup`, `api/hub-setup`), stored in KV `PLACES` key `hub:layout`
by `src/hub.js`; `/api/apps` applies it. Apps missing from the saved order (new ones) go last.
