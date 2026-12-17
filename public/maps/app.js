// Maps for the glasses: search or pick a saved place, compare walk / bike / drive / transit,
// see the route on a dark map, then follow it step by step.
// Location comes from the phone (navigator.geolocation through the Meta AI app). All Google
// calls go through /api/maps (src/maps.js), which holds the key.
(function () {
  const $ = (id) => document.getElementById(id);
  const views = ["home-view", "list-view", "place-view", "overview-view", "steps-view", "guide-view", "loc-view"];
  const STORE = "maps.v1";
  const MODE_ICON = { walk: "walk", bike: "bike", drive: "car", transit: "bus" };
  const MODE_NAME = { walk: "Walk", bike: "Bike", drive: "Drive", transit: "Transit" };

  // Static stroke icons (24x24). Only our own markup goes into innerHTML.
  const ICONS = {
    home: '<path d="M3 11l9-7 9 7v9h-6v-6H9v6H3z"/>',
    work: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V4h6v3"/>',
    star: '<path d="M12 3l2.8 5.8 6.2.9-4.5 4.4 1 6.2L12 17.4 6.5 20.3l1-6.2L3 9.7l6.2-.9z"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    pin: '<path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>',
    walk: '<circle cx="13" cy="4" r="2"/><path d="M9 21l2-6 3 2v4M7 12l3-4 4 1 2 4M11 15l-1-4"/>',
    bike: '<circle cx="5.5" cy="17" r="3.5"/><circle cx="18.5" cy="17" r="3.5"/><path d="M5.5 17l4-8h6l3 8M9.5 9L8 6H6M12 17l3.5-8"/>',
    car: '<path d="M4 16v-4l2-5h12l2 5v4zM4 16v2M20 16v2"/><circle cx="7.5" cy="13" r="1"/><circle cx="16.5" cy="13" r="1"/>',
    bus: '<rect x="5" y="3" width="14" height="14" rx="3"/><path d="M5 11h14M8 21l1.5-4M16 21l-1.5-4"/>',
    train: '<rect x="6" y="3" width="12" height="14" rx="3"/><path d="M6 10h12M8 21l2-4M16 21l-2-4"/>',
  };
  const ARROWS = {
    left: '<path d="M30 42V24a6 6 0 0 0-6-6H10"/><path d="M17 10l-8 8 8 8"/>',
    right: '<path d="M18 42V24a6 6 0 0 1 6-6h14"/><path d="M31 10l8 8-8 8"/>',
    slightLeft: '<path d="M30 42V28L18 14"/><path d="M14 22l3-9 9 0"/>',
    slightRight: '<path d="M18 42V28l12-14"/><path d="M22 13h9l-1 9"/>',
    straight: '<path d="M24 42V8"/><path d="M15 17l9-9 9 9"/>',
    uturn: '<path d="M32 42V18a8 8 0 0 0-16 0v14"/><path d="M9 26l7 7 7-7"/>',
    roundabout: '<circle cx="24" cy="20" r="8"/><path d="M24 42V28M30 14l8-8M31 6h7v7"/>',
    arrive: '<path d="M24 44s-12-10.5-12-19a12 12 0 0 1 24 0c0 8.5-12 19-12 19z"/><circle cx="24" cy="25" r="4"/>',
  };
  function icon(name) { return `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ICONS.pin}</svg>`; }
  function arrowSvg(name) { return `<svg viewBox="0 0 48 48" aria-hidden="true">${ARROWS[name] || ARROWS.straight}</svg>`; }
  function fillIcons(root) {
    for (const el of root.querySelectorAll("[data-icon]")) el.innerHTML = icon(el.dataset.icon);
  }

  // ---------- saved data (this device) ----------
  function load() {
    try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; }
  }
  let store = Object.assign({ home: null, work: null, saved: [], recent: [] }, load());
  function persist() { localStorage.setItem(STORE, JSON.stringify(store)); }
  const sameSpot = (a, b) => a && b && (a.id && a.id === b.id || dist(a, b) < 15);
  function remember(place) {
    store.recent = [place, ...store.recent.filter((p) => !sameSpot(p, place))].slice(0, 12);
    persist();
  }

  // ---------- helpers ----------
  async function api(path) {
    let res;
    try { res = await fetch(`/api/maps/${path}`, { credentials: "same-origin" }); }
    catch { throw new Error("No connection"); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  const R = 6371000;
  const rad = (d) => (d * Math.PI) / 180;
  function dist(a, b) {
    const la1 = a.lat ?? a.latitude, lo1 = a.lng ?? a.longitude, la2 = b.lat ?? b.latitude, lo2 = b.lng ?? b.longitude;
    const dLat = rad(la2 - la1), dLng = rad(lo2 - lo1);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(la1)) * Math.cos(rad(la2)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  // Distance from p to segment a-b, metres (flat approximation, fine at street scale).
  function segDist(p, a, b) {
    const k = Math.cos(rad(p.lat));
    const ax = (a.lng - p.lng) * k, ay = a.lat - p.lat, bx = (b.lng - p.lng) * k, by = b.lat - p.lat;
    const dx = bx - ax, dy = by - ay;
    const len = dx * dx + dy * dy;
    let t = len ? -(ax * dx + ay * dy) / len : 0;
    t = Math.max(0, Math.min(1, t));
    const x = ax + t * dx, y = ay + t * dy;
    return Math.sqrt(x * x + y * y) * (Math.PI / 180) * R;
  }
  function lineDist(p, pts) {
    if (!pts.length) return Infinity;
    if (pts.length === 1) return dist(p, pts[0]);
    let best = Infinity;
    for (let i = 1; i < pts.length; i++) best = Math.min(best, segDist(p, pts[i - 1], pts[i]));
    return best;
  }
  // Google encoded polyline -> [{lat, lng}]
  function decode(str) {
    const pts = [];
    let i = 0, lat = 0, lng = 0;
    while (i < (str || "").length) {
      for (const which of [0, 1]) {
        let shift = 0, result = 0, b;
        do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20 && i < str.length);
        const d = result & 1 ? ~(result >> 1) : result >> 1;
        if (which === 0) lat += d; else lng += d;
      }
      pts.push({ lat: lat / 1e5, lng: lng / 1e5 });
    }
    return pts;
  }

  function minutes(s) {
    const m = Math.max(1, Math.round(s / 60));
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
  }
  function meters(m) {
    if (m < 1000) return `${Math.max(10, Math.round(m / 10) * 10)} m`;
    return `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`;
  }
  function clock(date) { return date.toTimeString().slice(0, 5); }
  const ll = (p) => `${(p.lat ?? p.latitude).toFixed(6)},${(p.lng ?? p.longitude).toFixed(6)}`;

  // ---------- views and Back ----------
  // The glasses' Back button is browser Back, so every nested view gets a history entry.
  let current = "home-view";
  function show(id) {
    current = id;
    for (const v of views) $(v).hidden = v !== id;
    // Guidance keeps running behind the full route map (its Map button); anything else ends it.
    if (id !== "guide-view" && id !== "overview-view") stopGuide();
    if (id === "guide-view") {
      if (!guide && routes[mode]) buildGuide(routes[mode]); // came back to guidance after it stopped
      if (guide) onGuideFix();
    }
  }
  function open(id) {
    history.pushState({ view: id }, "");
    show(id);
  }
  window.addEventListener("popstate", (e) => {
    const id = (e.state && e.state.view) || "home-view";
    show(id);
    if (id === "home-view") { $("q").value = ""; renderHome(); }
    if (id === "place-view") Glasses.focus(document.querySelector(`.mode[data-mode="${mode}"]`));
    else Glasses.focusFirst();
  });
  Glasses.onBack(() => {
    if (current === "home-view") return false;
    history.back();
    return true;
  });

  // ---------- location ----------
  let pos = null;          // {lat, lng, acc, heading, speed, at}
  let fixes = 0;
  let locError = "";
  let compass = null;      // degrees from north, from the phone/glasses orientation sensor
  let compassSource = "";

  function onFix(p) {
    const c = p.coords;
    pos = { lat: c.latitude, lng: c.longitude, acc: c.accuracy, heading: c.heading, speed: c.speed, at: Date.now() };
    fixes++;
    locError = "";
    sessionStorage.setItem("maps.pos", JSON.stringify(pos));
    renderBadge();
    if (current === "loc-view") renderLoc();
    if (guide) onGuideFix();
  }
  let lastErr = "";
  let permState = "";
  function onFixError(e) {
    lastErr = `${e.code} ${e.message || ""}`.trim() + ` (${new Date().toTimeString().slice(0, 8)})`;
    locError = e.code === 1 ? "Blocked" : e.code === 3 ? "Timed out" : "Unavailable";
    renderBadge();
    if (current === "loc-view") renderLoc();
  }
  // The glasses ask for location only from a deliberate action (a pinch on "Turn on location"),
  // so we start watching by ourselves only when permission was already granted.
  let watchId = null;
  let locStarted = false;
  function startLocation() {
    if (!("geolocation" in navigator)) { locError = "Not supported"; renderBadge(); return; }
    if (watchId != null) navigator.geolocation.clearWatch(watchId);
    locStarted = true;
    locError = "";
    renderBadge();
    // A one-shot read first: on the glasses it is the call that raises the permission prompt.
    navigator.geolocation.getCurrentPosition(onFix, onFixError, { timeout: 20000 });
    watchId = navigator.geolocation.watchPosition(onFix, onFixError, { enableHighAccuracy: true });
    localStorage.setItem("maps.locOn", "1");
  }
  async function initLocation() {
    try { pos = JSON.parse(sessionStorage.getItem("maps.pos")); } catch { pos = null; }
    let state = "";
    try {
      const st = await navigator.permissions.query({ name: "geolocation" });
      state = st.state;
      st.onchange = () => { permState = st.state; if (current === "loc-view") renderLoc(); };
    } catch { state = ""; }
    permState = state || "unknown";
    if (state === "granted" || (!state && localStorage.getItem("maps.locOn"))) startLocation();
    else renderBadge();
  }
  function freshPos() { return pos && Date.now() - pos.at < 120_000 ? pos : null; }
  function renderBadge() {
    const b = $("loc-badge");
    b.classList.remove("ok", "bad");
    if (freshPos()) { b.classList.add("ok"); $("loc-text").textContent = `±${Math.round(pos.acc)} m`; }
    else if (locError) { b.classList.add("bad"); $("loc-text").textContent = `Location ${locError.toLowerCase()}`; }
    else if (!locStarted) { b.classList.add("bad"); $("loc-text").textContent = "Turn on location"; }
    else $("loc-text").textContent = "Locating…";
  }

  function onOrientation(e) {
    let h = null;
    if (typeof e.webkitCompassHeading === "number") { h = e.webkitCompassHeading; compassSource = "compass"; }
    else if (e.absolute && typeof e.alpha === "number") { h = (360 - e.alpha) % 360; compassSource = "absolute orientation"; }
    if (h != null) { compass = h; if (guide) renderArrowHeading(); }
    if (current === "loc-view") renderLoc();
  }
  function startCompass() {
    if ("ondeviceorientationabsolute" in window) window.addEventListener("deviceorientationabsolute", onOrientation);
    else window.addEventListener("deviceorientation", onOrientation);
  }
  async function askCompass() {
    const D = window.DeviceOrientationEvent;
    try { if (D && typeof D.requestPermission === "function") await D.requestPermission(); } catch {}
    startCompass();
  }
  function heading() {
    const p = freshPos();
    if (p && p.heading != null && !Number.isNaN(p.heading) && (p.speed || 0) > 0.7) return p.heading;
    return compass;
  }

  function renderLoc() {
    const p = pos;
    const rows = [
      ["Status", freshPos() ? "Located" : locError || (locStarted ? "Waiting…" : "Off")],
      ["Updates", String(fixes)],
      ["Accuracy", p ? `±${Math.round(p.acc)} m` : "–"],
      ["Position", p ? `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}` : "–"],
      ["Last fix", p ? `${Math.round((Date.now() - p.at) / 1000)} s ago` : "–"],
      ["GPS heading", p && p.heading != null ? `${Math.round(p.heading)}°` : "none"],
      ["Speed", p && p.speed != null ? `${(p.speed * 3.6).toFixed(1)} km/h` : "none"],
      ["Compass", compass != null ? `${Math.round(compass)}° (${compassSource})` : "none"],
      ["Permission", permState || "unknown"],
      ["Last error", lastErr || "none"],
    ];
    const dl = $("loc-facts");
    dl.textContent = "";
    for (const [k, v] of rows) {
      const dt = document.createElement("dt"); dt.textContent = k;
      const dd = document.createElement("dd"); dd.textContent = v;
      dl.append(dt, dd);
    }
  }

  // ---------- 1. home ----------
  function renderHome() {
    $("home-sub").textContent = store.home ? store.home.name : "Not set";
    $("work-sub").textContent = store.work ? store.work.name : "Not set";
    $("saved-sub").textContent = `${store.saved.length} place${store.saved.length === 1 ? "" : "s"}`;
    $("recent-sub").textContent = store.recent[0] ? store.recent[0].name : "None yet";
    renderBadge();
  }

  let searchTimer = null;
  let lastQuery = "";
  function queueSearch(now) {
    clearTimeout(searchTimer);
    const q = $("q").value.trim();
    if (q.length < 2 || q === lastQuery) return;
    searchTimer = setTimeout(() => runSearch(q), now ? 0 : 1200);
  }
  async function runSearch(q) {
    lastQuery = q;
    $("q").blur();
    openList(`“${q}”`, [], "Searching…", true);
    try {
      const near = freshPos() || pos;
      const data = await api(`search?q=${encodeURIComponent(q)}${near ? `&near=${ll(near)}` : ""}`);
      fillList(data.places, data.places.length ? "" : "Nothing found. Try other words.", true);
    } catch (e) {
      fillList([], `${e.message}. Go back and try again.`, false);
    }
  }

  // ---------- 2. lists ----------
  let listHasGoogle = false;
  function openList(title, places, status, fromGoogle) {
    $("list-title").textContent = title;
    open("list-view");
    fillList(places, status, fromGoogle);
  }
  function fillList(places, status, fromGoogle) {
    listHasGoogle = fromGoogle;
    const list = $("place-list");
    list.textContent = "";
    const here = freshPos();
    for (const p of places) {
      const b = document.createElement("button");
      b.className = "focusable row-btn";
      const ic = document.createElement("span"); ic.className = "ico"; ic.innerHTML = icon("pin");
      const t = document.createElement("span");
      const name = document.createElement("b"); name.textContent = p.name; name.dir = "auto";
      const sub = document.createElement("small"); sub.dir = "auto";
      sub.textContent = [here ? meters(dist(here, p)) : "", p.address].filter(Boolean).join(" · ");
      t.append(name, sub);
      b.append(ic, t);
      b.addEventListener("click", () => openPlace(p));
      list.append(b);
    }
    $("list-note").textContent = fromGoogle && places.length ? "Google" : "";
    $("list-status").hidden = !status;
    $("list-status").textContent = status || "";
    if (places.length) Glasses.focus(list.firstChild);
  }

  // ---------- 3. a place ----------
  let place = null;
  let mode = "walk";
  let routes = {};        // mode -> route | null (none) | undefined (loading)
  let routeErrors = {};

  function openPlace(p) {
    place = p;
    remember(p);
    routes = {};
    routeErrors = {};
    $("place-name").textContent = p.name;
    renderPlaceSub();
    renderSaveButtons();
    $("place-map").removeAttribute("src");
    for (const b of document.querySelectorAll(".mode")) { b.classList.remove("none"); b.querySelector(".t").textContent = "…"; }
    open("place-view");
    Glasses.focus(document.querySelector(`.mode[data-mode="${mode}"]`));
    loadRoutes();
  }
  function renderPlaceSub() {
    const here = freshPos();
    $("place-sub").textContent = [here ? meters(dist(here, place)) : "", place.address].filter(Boolean).join(" · ");
  }
  function renderSaveButtons() {
    const saved = store.saved.some((s) => sameSpot(s, place));
    $("save-btn").textContent = saved ? "★ Saved" : "Save";
    $("save-btn").classList.toggle("on", saved);
    $("set-home-btn").textContent = sameSpot(store.home, place) ? "Is Home" : "Set Home";
    $("set-work-btn").textContent = sameSpot(store.work, place) ? "Is Work" : "Set Work";
  }

  async function waitForPos(ms = 15000) {
    const start = Date.now();
    while (!freshPos() && Date.now() - start < ms) await new Promise((r) => setTimeout(r, 400));
    return freshPos();
  }

  async function loadRoutes() {
    const target = place;
    const from = await waitForPos();
    if (target !== place) return;
    if (!from) {
      for (const b of document.querySelectorAll(".mode .t")) b.textContent = "No location";
      $("place-sub").textContent = locStarted ? "Waiting for your location…" : "Go back and pinch “Turn on location”";
      return;
    }
    renderPlaceSub();
    await Promise.all(Object.keys(MODE_NAME).map(async (m) => {
      try {
        const data = await api(`route?from=${ll(from)}&to=${ll(target)}&mode=${m}`);
        if (target !== place) return;
        routes[m] = data.route;
      } catch (e) {
        if (target !== place) return;
        routes[m] = null;
        routeErrors[m] = e.message;
      }
      const btn = document.querySelector(`.mode[data-mode="${m}"]`);
      btn.classList.toggle("none", !routes[m]);
      btn.querySelector(".t").textContent = routes[m] ? minutes(routes[m].seconds) : "No route";
      const small = btn.querySelector("small");
      small.textContent = MODE_NAME[m];
      if (m === "transit" && routes[m]) {
        const ride = routes[m].steps.find((s) => s.transit);
        if (ride) {
          const dep = ride.transit.departs ? new Date(ride.transit.departs) : null;
          const wait = dep ? Math.round((dep - Date.now()) / 60000) : null;
          small.textContent = `${ride.transit.line || "Ride"}${wait != null ? ` in ${Math.max(0, wait)} min` : ""}`;
        }
      }
      if (m === mode) renderPlaceMap();
    }));
    if (!routes[mode]) {
      const first = Object.keys(MODE_NAME).find((m) => routes[m]);
      if (first) { mode = first; renderPlaceMap(); }
    }
  }
  function mapUrl(w, h, route, extra = "") {
    const parts = [`w=${w}`, `h=${h}`];
    if (route && route.polyline) parts.push(`path=${encodeURIComponent(route.polyline)}`);
    const from = freshPos();
    if (from) parts.push(`from=${ll(from)}`);
    if (place) parts.push(`to=${ll(place)}`);
    return `/api/maps/map?${parts.join("&")}${extra}`;
  }
  function renderPlaceMap() {
    $("place-map").src = mapUrl(544, 130, routes[mode]);
  }

  for (const b of document.querySelectorAll(".mode")) {
    b.addEventListener("focus", () => { if (routes[b.dataset.mode]) { mode = b.dataset.mode; renderPlaceMap(); } });
    b.addEventListener("click", () => {
      const m = b.dataset.mode;
      if (routes[m] === undefined) return;
      if (!routes[m]) { b.querySelector("small").textContent = routeErrors[m] ? "Error" : "Not available here"; return; }
      mode = m;
      if (m === "transit") openSteps(); else openOverview();
    });
  }
  $("save-btn").addEventListener("click", () => {
    if (store.saved.some((s) => sameSpot(s, place))) store.saved = store.saved.filter((s) => !sameSpot(s, place));
    else store.saved = [place, ...store.saved];
    persist();
    renderSaveButtons();
  });
  $("set-home-btn").addEventListener("click", () => { store.home = place; persist(); renderSaveButtons(); });
  $("set-work-btn").addEventListener("click", () => { store.work = place; persist(); renderSaveButtons(); });

  // ---------- 4. route on the map ----------
  function openOverview() {
    const r = routes[mode];
    $("ov-icon").innerHTML = icon(MODE_ICON[mode]);
    $("ov-time").textContent = minutes(r.seconds);
    $("ov-sub").textContent = `${meters(r.meters)} · arrive ${clock(new Date(Date.now() + r.seconds * 1000))}`;
    const warn = (r.warnings || []).join(" ");
    $("ov-warn").hidden = !warn;
    $("ov-warn").textContent = warn;
    $("overview-map").src = mapUrl(600, 600, r);
    open("overview-view");
    Glasses.focus($("start-btn"));
  }
  $("start-btn").addEventListener("click", () => {
    if (guide) history.back(); // opened from guidance: go back to it
    else startGuide();
  });
  $("steps-btn").addEventListener("click", () => openSteps());

  // ---------- 5. steps / transit itinerary ----------
  // Consecutive walking steps of a transit trip read better as one "Walk 4 min" line.
  function itinerary(r) {
    const out = [];
    r.steps.forEach((s, i) => {
      if (s.transit) { out.push({ kind: "ride", step: s, first: i }); return; }
      const last = out[out.length - 1];
      if (r.steps.some((x) => x.transit) && last && last.kind === "walk") { last.seconds += s.seconds; last.meters += s.meters; return; }
      out.push({ kind: r.steps.some((x) => x.transit) ? "walk" : "step", step: s, first: i, seconds: s.seconds, meters: s.meters });
    });
    return out;
  }
  function vehicleIcon(t) { return /RAIL|TRAIN|SUBWAY|TRAM|METRO/.test(t.vehicle) ? "train" : "bus"; }

  function stepRow(item, r, isNow) {
    const row = document.createElement("div");
    row.className = "focusable step" + (isNow ? " now" : "");
    row.tabIndex = 0;
    const ic = document.createElement("span");
    const text = document.createElement("span");
    const b = document.createElement("b"); b.dir = "auto";
    const small = document.createElement("small"); small.dir = "auto";
    if (item.kind === "ride") {
      const t = item.step.transit;
      ic.className = "badge";
      ic.textContent = t.line || "•";
      if (t.color) { ic.style.background = t.color; ic.style.color = t.textColor || "#000"; }
      b.textContent = `${t.line ? `${t.line} ` : ""}towards ${t.headsign || t.to}`;
      const dep = t.departs ? clock(new Date(t.departs)) : "";
      small.textContent = [dep && `${dep} from ${t.from}`, `${t.stops} stops`, `get off at ${t.to}`].filter(Boolean).join(" · ");
    } else if (item.kind === "walk") {
      ic.className = "ico"; ic.innerHTML = icon("walk");
      const next = r.steps.slice(item.first).find((s) => s.transit);
      b.textContent = `Walk ${minutes(item.seconds)}`;
      small.textContent = meters(item.meters) + (next ? ` · to ${next.transit.from}` : ` · to ${place.name}`);
    } else {
      ic.className = "ico"; ic.innerHTML = icon(MODE_ICON[mode]);
      b.textContent = item.step.text || "Continue";
      small.textContent = `${meters(item.step.meters)} · ${minutes(item.step.seconds)}`;
    }
    text.append(b, small);
    row.append(ic, text);
    return row;
  }

  function openSteps() {
    const r = routes[mode];
    $("steps-title").textContent = mode === "transit" ? "Public transport" : "Steps";
    $("steps-sub").textContent = `${minutes(r.seconds)} · arrive ${clock(new Date(Date.now() + r.seconds * 1000))}`;
    const list = $("steps-list");
    list.textContent = "";
    for (const item of itinerary(r)) list.append(stepRow(item, r, false));
    const go = document.createElement("button");
    go.className = "focusable big-btn primary";
    go.textContent = mode === "transit" ? "Start: walk to the stop" : "Start";
    go.addEventListener("click", () => startGuide());
    list.append(go);
    if (mode === "transit") {
      const m = document.createElement("button");
      m.className = "focusable big-btn";
      m.textContent = "Route on the map";
      m.addEventListener("click", () => openOverview());
      list.append(m);
    }
    open("steps-view");
    Glasses.focus(go);
  }

  // ---------- 6. guidance ----------
  let guide = null;   // { route, steps:[{...pts}], i, off, lastMap, arrived }

  function maneuverArrow(m) {
    if (!m) return "straight";
    if (/UTURN/.test(m)) return "uturn";
    if (/ROUNDABOUT/.test(m)) return "roundabout";
    if (/SLIGHT_LEFT|KEEP_LEFT|FORK_LEFT|RAMP_LEFT/.test(m)) return "slightLeft";
    if (/SLIGHT_RIGHT|KEEP_RIGHT|FORK_RIGHT|RAMP_RIGHT/.test(m)) return "slightRight";
    if (/LEFT/.test(m)) return "left";
    if (/RIGHT/.test(m)) return "right";
    return "straight";
  }

  function buildGuide(r) {
    guide = {
      route: r,
      pts: decode(r.polyline),
      steps: r.steps.map((s) => ({ ...s, pts: s.polyline ? decode(s.polyline) : [s.start, s.end].filter(Boolean).map((p) => ({ lat: p.latitude, lng: p.longitude })) })),
      i: 0,
      off: 0,
      lastMap: null,
      arrived: false,
      rerouting: false,
      reroutedAt: 0,
    };
  }
  function startGuide() {
    buildGuide(routes[mode]);
    $("guide-view").classList.toggle("drive", mode === "drive");
    $("guide-view").classList.remove("arrived");
    $("g-drive-note").hidden = mode !== "drive";
    open("guide-view");
    if (mode !== "drive") Glasses.focus($("g-map-btn"));
    onGuideFix();
  }
  function stopGuide() { guide = null; }

  async function reroute(from) {
    if (guide.rerouting || Date.now() - guide.reroutedAt < 30_000) return;
    guide.rerouting = true;
    $("g-then").textContent = "Off route, finding a new way…";
    try {
      const data = await api(`route?from=${ll(from)}&to=${ll(place)}&mode=${mode}`);
      if (!guide || !data.route) return;
      routes[mode] = data.route;
      buildGuide(data.route);
      onGuideFix();
    } catch {
      if (guide) $("g-then").textContent = "Off route. No connection to find a new way.";
    } finally {
      if (guide) { guide.rerouting = false; guide.reroutedAt = Date.now(); }
    }
  }

  function onGuideFix() {
    const g = guide;
    if (!g) return;
    const here = freshPos();
    if (!here) { $("g-dist").textContent = "…"; $("g-instr").textContent = "Waiting for your location"; return; }
    const s = g.steps;
    const tol = Math.max(15, Math.min(here.acc || 15, 35));

    // Arrived?
    if (dist(here, place) < Math.max(25, tol)) { g.arrived = true; renderGuide(here); return; }

    // Advance: reached the end of this step, or clearly on one of the next steps.
    for (let guard = 0; guard < s.length; guard++) {
      const cur = s[g.i];
      if (g.i >= s.length - 1) break;
      const toEnd = cur.end ? dist(here, { lat: cur.end.latitude, lng: cur.end.longitude }) : Infinity;
      const onCur = lineDist(here, cur.pts);
      let jump = -1;
      for (let k = g.i + 1; k < Math.min(s.length, g.i + 4); k++) {
        if (lineDist(here, s[k].pts) + 8 < onCur && lineDist(here, s[k].pts) < tol) { jump = k; break; }
      }
      // Riding: stay on the ride until near its last stop.
      if (cur.transit && toEnd > 60) break;
      if (toEnd < tol) g.i++;
      else if (jump > 0) g.i = jump;
      else break;
    }

    // Off route? (not while riding transit: the bus line isn't always on the drawn path)
    const off = lineDist(here, g.pts);
    if (!s[g.i].transit && off > Math.max(50, (here.acc || 0) * 1.5)) g.off++;
    else g.off = 0;
    if (g.off >= 3) reroute(here);

    renderGuide(here);
  }

  function renderGuide(here) {
    const g = guide;
    const s = g.steps;
    const view = $("guide-view");
    const arrowEl = $("g-arrow");
    arrowEl.textContent = "";
    if (g.arrived) {
      view.classList.add("arrived");
      arrowEl.innerHTML = arrowSvg("arrive");
      $("g-dist").textContent = "Arrived";
      $("g-instr").textContent = place.name;
      $("g-then").textContent = "";
      $("g-eta").textContent = "";
      return;
    }
    const cur = s[g.i];
    const next = s[g.i + 1];
    const curEnd = cur.end ? { lat: cur.end.latitude, lng: cur.end.longitude } : place;
    const toEnd = dist(here, curEnd);

    if (cur.transit) {
      // On the bus / train.
      const t = cur.transit;
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = t.line || "•";
      if (t.color) { badge.style.background = t.color; badge.style.color = t.textColor || "#000"; }
      arrowEl.append(badge);
      const left = Math.max(1, Math.round(t.stops * Math.min(1, toEnd / Math.max(1, cur.meters))));
      $("g-dist").textContent = left <= 1 ? "Next stop" : `${left} stops`;
      $("g-instr").textContent = `Get off at ${t.to}`;
      $("g-then").textContent = next ? `Then: ${next.text || "walk to the destination"}` : "";
    } else if (next && next.transit) {
      // Walking to a stop: show the boarding.
      const t = next.transit;
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = t.line || "•";
      if (t.color) { badge.style.background = t.color; badge.style.color = t.textColor || "#000"; }
      arrowEl.append(badge);
      $("g-dist").textContent = meters(toEnd);
      $("g-instr").textContent = `to ${t.from}`;
      const dep = t.departs ? new Date(t.departs) : null;
      const wait = dep ? Math.round((dep - Date.now()) / 60000) : null;
      $("g-then").textContent = `${t.line} towards ${t.headsign || t.to}${dep ? ` · ${clock(dep)}${wait >= 0 ? ` (in ${wait} min)` : ""}` : ""}`;
    } else {
      arrowEl.innerHTML = arrowSvg(next ? maneuverArrow(next.maneuver) : "arrive");
      $("g-dist").textContent = meters(next ? toEnd : dist(here, place));
      $("g-instr").textContent = next ? next.text || "Continue" : `Arrive at ${place.name}`;
      const after = s[g.i + 2];
      const startText = g.i === 0 && cur.start && dist(here, { lat: cur.start.latitude, lng: cur.start.longitude }) < 40 ? cur.text : "";
      $("g-then").textContent = startText ? `Now: ${startText}` : after ? `Then: ${after.text}` : "";
    }

    // Time left: the rest of this step, scaled, plus the steps after it.
    const frac = cur.meters ? Math.min(1, toEnd / cur.meters) : 1;
    let secs = cur.seconds * frac;
    for (let k = g.i + 1; k < s.length; k++) secs += s[k].seconds;
    let left = toEnd;
    for (let k = g.i + 1; k < s.length; k++) left += s[k].meters;
    $("g-eta").innerHTML = "";
    const b = document.createElement("b"); b.textContent = minutes(secs);
    const q = document.createElement("span"); q.className = "quiet"; q.textContent = ` · ${meters(left)} · ${clock(new Date(Date.now() + secs * 1000))}`;
    $("g-eta").append(b, q);

    // Map strip: refresh when we've moved 30 m or the step changed, at most every 10 s.
    if (mode !== "drive") {
      const lm = g.lastMap;
      if (!lm || (lm.i !== g.i || dist(lm.pos, here) > 30) && Date.now() - lm.at > 10_000) {
        g.lastMap = { pos: here, i: g.i, at: Date.now() };
        $("g-map").src = `/api/maps/map?w=544&h=200&center=${ll(here)}&zoom=17&path=${encodeURIComponent(g.route.polyline)}&to=${ll(place)}`;
      }
      renderArrowHeading();
    }
  }
  function renderArrowHeading() {
    const me = $("g-me");
    const h = heading();
    me.classList.toggle("no-heading", h == null);
    me.style.transform = h == null ? "" : `rotate(${Math.round(h)}deg)`;
  }

  $("g-map-btn").addEventListener("click", () => {
    // The whole route; Back returns to guidance, which keeps running meanwhile.
    $("overview-map").src = mapUrl(600, 600, routes[mode]);
    open("overview-view");
    Glasses.focus($("steps-btn"));
  });

  // ---------- wiring ----------
  $("q").addEventListener("change", () => queueSearch(true));
  $("q").addEventListener("input", () => queueSearch(false));
  $("q").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); queueSearch(true); } });
  $("q").addEventListener("focus", () => { lastQuery = ""; });

  function goPlace(p, label) {
    if (p) openPlace(p);
    else {
      $("q").value = "";
      $("home-hint").textContent = `Search a place, open it, then pick Set ${label}`;
      Glasses.focus($("q"));
    }
  }
  $("home-tile").addEventListener("click", () => goPlace(store.home, "Home"));
  $("work-tile").addEventListener("click", () => goPlace(store.work, "Work"));
  $("saved-tile").addEventListener("click", () => openList("Saved", store.saved, store.saved.length ? "" : "Nothing saved yet. Open a place and pick Save.", false));
  $("recent-tile").addEventListener("click", () => openList("Recent", store.recent, store.recent.length ? "" : "No recent places yet.", false));
  $("loc-badge").addEventListener("click", () => {
    if (!locStarted) { startLocation(); return; }
    open("loc-view"); renderLoc(); Glasses.focus($("retry-loc-btn"));
  });
  $("retry-loc-btn").addEventListener("click", () => { startLocation(); renderLoc(); });
  // Diagnostic: a plain one-shot read with no options, to tell a watch problem from a permission one.
  $("oneshot-btn").addEventListener("click", () => {
    $("oneshot-btn").textContent = "Reading…";
    navigator.geolocation.getCurrentPosition(
      (p) => { onFix(p); $("oneshot-btn").textContent = "One read: OK"; },
      (e) => { onFixError(e); $("oneshot-btn").textContent = `One read: error ${e.code}`; renderLoc(); });
  });
  $("compass-btn").addEventListener("click", () => { askCompass(); $("compass-btn").textContent = "Compass on"; });
  setInterval(() => { renderBadge(); if (current === "loc-view") renderLoc(); }, 5000);

  if (Glasses.cameFromThisSite()) {
    $("to-hub").hidden = false;
    $("to-hub").addEventListener("click", () => history.back());
  }

  fillIcons(document);
  history.replaceState({ view: "home-view" }, "");
  renderHome();
  initLocation();
  startCompass();
})();
