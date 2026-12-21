// Maps for the glasses: search or pick a saved place, compare walk / bike / drive / transit,
// see the route on a dark map, then follow it step by step.
// Location comes from the phone (navigator.geolocation through the Meta AI app). All Google
// calls go through /api/maps (src/maps.js), which holds the key.
(function () {
  const $ = (id) => document.getElementById(id);
  const views = ["home-view", "list-view", "pair-view", "place-view", "overview-view", "steps-view", "guide-view", "loc-view"];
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

  // [{lat, lng}] -> Google encoded polyline
  function encode(pts) {
    let out = "", pl = 0, pg = 0;
    const e = (v) => { v = v < 0 ? ~(v << 1) : v << 1; let r = ""; while (v >= 0x20) { r += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; } return r + String.fromCharCode(v + 63); };
    for (const p of pts) { const a = Math.round(p.lat * 1e5), b = Math.round(p.lng * 1e5); out += e(a - pl) + e(b - pg); pl = a; pg = b; }
    return out;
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
  function open(id, extra) {
    // Opened from another app with ?to= (see the end of this file): the place is the first screen,
    // so the glasses' Back returns to that app instead of to Maps' home.
    if (replaceNext) { replaceNext = false; history.replaceState({ view: id, ...extra }, ""); }
    else history.pushState({ view: id, ...extra }, "");
    show(id);
  }
  let replaceNext = false;
  function afterKitFocus(fn) {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => setTimeout(fn, 0));
    else setTimeout(fn, 0);
  }
  window.addEventListener("popstate", (e) => {
    const id = (e.state && e.state.view) || "home-view";
    show(id);
    if (id === "home-view") { $("q").value = ""; renderHome(); }
    if (id === "list-view" && e.state && listPages[e.state.page]) { renderPage(listPages[e.state.page]); return; }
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

  // Direction of travel (not where your head points): GPS course when moving, else the bearing
  // between fixes once you've moved far enough for it to mean something.
  let course = null;
  let courseFrom = null;
  function bearing(a, b) {
    const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
    const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }
  function updateCourse(p) {
    if (p.heading != null && !Number.isNaN(p.heading) && (p.speed || 0) > 1.5) { course = p.heading; courseFrom = p; return; }
    if (!courseFrom) { courseFrom = p; return; }
    if (dist(courseFrom, p) >= Math.max(12, Math.min(40, (p.acc || 0) * 0.6))) { course = bearing(courseFrom, p); courseFrom = p; }
  }

  function onFix(p) {
    const c = p.coords;
    pos = { lat: c.latitude, lng: c.longitude, acc: c.accuracy, heading: c.heading, speed: c.speed, at: Date.now() };
    updateCourse(pos);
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
    if (h != null) compass = h;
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
      ["Map turned to", lastTurn ? `${lastTurn.text}, ${Math.round((Date.now() - lastTurn.at) / 60000)} min ago` : "not guided yet"],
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
  // Home/Work set on these glasses win over the ones from the Google export.
  function homeOf(key) { return store[key] || (google && google[key]) || null; }
  function renderHome() {
    $("home-sub").textContent = homeOf("home") ? homeOf("home").name : "Not set";
    $("work-sub").textContent = homeOf("work") ? homeOf("work").name : "Not set";
    const gl = google && google.lists ? google.lists.length : 0;
    $("saved-sub").textContent = gl ? `${gl} Google list${gl === 1 ? "" : "s"}` : `${store.saved.length} saved here`;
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
  // Each list screen is a page in history ({view:"list-view", page:n}) so Back re-shows it.
  // A page holds places, or lists of places (rows that open another page).
  const listPages = [];
  let currentPage = null;
  function openList(title, places, status, fromGoogle) {
    const page = { title, places, status, fromGoogle };
    listPages.push(page);
    open("list-view", { page: listPages.length - 1 });
    renderPage(page);
    return page;
  }
  function fillList(places, status, fromGoogle) {
    if (!currentPage) return;
    Object.assign(currentPage, { places, status, fromGoogle });
    renderPage(currentPage);
  }
  function row(iconName, title, subText, onClick) {
    const b = document.createElement("button");
    b.className = "focusable row-btn";
    const ic = document.createElement("span"); ic.className = "ico" + (iconName === "star" ? " star" : ""); ic.innerHTML = icon(iconName);
    const t = document.createElement("span");
    const name = document.createElement("b"); name.textContent = title; name.dir = "auto";
    const sub = document.createElement("small"); sub.dir = "auto"; sub.textContent = subText;
    t.append(name, sub);
    b.append(ic, t);
    b.addEventListener("click", onClick);
    return b;
  }
  function renderPage(page) {
    currentPage = page;
    $("list-title").textContent = page.title;
    const list = $("place-list");
    list.textContent = "";
    const here = freshPos();
    for (const item of page.places) {
      if (item.places) {
        list.append(row(item.icon || "star", item.name, `${item.places.length} place${item.places.length === 1 ? "" : "s"}`,
          () => openList(item.name, item.places, item.places.length ? "" : "Empty list.", false)));
      } else {
        const far = here && item.lat !== undefined ? meters(dist(here, item)) : "";
        list.append(row("pin", item.name, [far, item.address || item.note].filter(Boolean).join(" · "), () => choosePlace(item)));
      }
    }
    $("list-note").textContent = page.fromGoogle && page.places.length ? "Google" : "";
    $("list-status").hidden = !page.status;
    $("list-status").textContent = page.status || "";
    if (page.places.length) Glasses.focus(list.firstChild);
  }

  // Places from the Google lists are stored by ID; their position is looked up when opened.
  async function choosePlace(p) {
    if (p.lat !== undefined) { openPlace(p); return; }
    $("list-status").hidden = false;
    $("list-status").textContent = `Opening ${p.name}…`;
    try {
      const data = await api(`place?id=${encodeURIComponent(p.id)}`);
      p.lat = data.place.lat; p.lng = data.place.lng;
      p.address = p.address || data.place.address;
      $("list-status").hidden = true;
      openPlace(p);
    } catch (e) {
      $("list-status").textContent = `${e.message}. Pinch to try again.`;
    }
  }

  // ---------- 2b. Google places (paired glasses only) ----------
  let google = null;   // { home, work, lists } once loaded
  async function loadGoogle() {
    let res;
    try { res = await fetch("/api/maps/places", { credentials: "same-origin" }); } catch { return { error: "No connection" }; }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && data.pair) return { pair: true };
    if (!res.ok) return { error: data.error || `HTTP ${res.status}` };
    google = data;
    renderHome();
    return { ok: true };
  }
  function openMyLists() {
    fillMyLists(openList("My lists", [], "Loading…", false));
  }
  async function fillMyLists(page) {
    const r = await loadGoogle();
    if (currentPage !== page) return;
    const items = [];
    if (r.ok) for (const l of google.lists || []) items.push({ name: l.name, places: l.places, icon: /starred/i.test(l.name) ? "star" : "pin" });
    items.push({ name: "Saved on these glasses", places: store.saved, icon: "star" });
    if (r.pair) {
      fillList(items, "", false);
      const b = row("pin", "Add your Google lists", "Pair once with a code from your laptop", () => openPairing());
      $("place-list").prepend(b);
      Glasses.focus(b);
      return;
    }
    fillList(items, r.ok ? (google.lists || []).length ? "" : "No Google lists yet. Import them at metappss.com/maps-setup." : r.error, false);
  }

  function openPairing() {
    $("pair-status").textContent = "";
    open("pair-view");
    Glasses.focus($("pair-code"));
  }
  let pairing = false;
  async function tryPair() {
    const text = $("pair-code").value;
    if (!text.trim() || pairing) return;
    pairing = true;
    $("pair-status").textContent = "Checking…";
    try {
      const res = await fetch("/api/maps/pair", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: text }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      $("pair-code").value = "";
      $("pair-status").textContent = "Paired.";
      const page = currentPage;
      history.back();   // to My lists, which now loads the Google lists
      if (page) { page.status = "Loading…"; setTimeout(() => fillMyLists(page), 100); }
    } catch (e) {
      $("pair-status").textContent = e.message;
    } finally {
      pairing = false;
    }
  }
  $("pair-code").addEventListener("change", tryPair);
  $("pair-btn").addEventListener("click", tryPair);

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
      spoken: new Set(),
      seg: 0,          // index into pts of the route segment you're on (only moves forward, mostly)
      along: 0,        // metres along the route to where you are
      cum: null,       // cumulative metres at each point of pts
      ahead: null,     // bearing to a point a little further along the route
      dim: $("guide-view").classList.contains("dim"),   // a reroute keeps the display dark
    };
  }
  // ---------- voice ----------
  // Spoken cues are our own short phrases from the turn type and distance (no street names or
  // other Google text is read out). Falls back to a chime when the browser can't speak.
  let voiceOn = localStorage.getItem("maps.voice") !== "off";
  let audioCtx = null;
  function chime(times = 2) {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      for (let k = 0; k < times; k++) {
        const o = audioCtx.createOscillator(), gn = audioCtx.createGain();
        const t0 = audioCtx.currentTime + k * 0.22;
        o.frequency.value = k % 2 ? 1046 : 784;
        gn.gain.setValueAtTime(0.0001, t0);
        gn.gain.exponentialRampToValueAtTime(0.4, t0 + 0.02);
        gn.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.18);
        o.connect(gn).connect(audioCtx.destination);
        o.start(t0); o.stop(t0 + 0.2);
      }
    } catch {}
  }
  function say(text, force) {
    if (!voiceOn && !force) return;
    const synth = window.speechSynthesis;
    if (!synth || typeof window.SpeechSynthesisUtterance !== "function") { chime(); return; }
    try {
      synth.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = "en-US";
      u.rate = 1;
      u.onerror = () => chime();
      synth.speak(u);
    } catch { chime(); }
  }
  function spokenDistance(m) {
    if (m >= 1000) return `${(Math.round(m / 100) / 10).toString()} kilometers`;
    const r = m < 100 ? Math.max(10, Math.round(m / 10) * 10) : Math.round(m / 50) * 50;
    return `${r} meters`;
  }
  function turnPhrase(m) {
    m = m || "";
    if (/UTURN/.test(m)) return "make a U-turn";
    if (/ROUNDABOUT/.test(m)) return "enter the roundabout";
    if (/FERRY/.test(m)) return "take the ferry";
    if (/MERGE/.test(m)) return "merge";
    if (/RAMP_LEFT/.test(m)) return "take the ramp on the left";
    if (/RAMP_RIGHT/.test(m)) return "take the ramp on the right";
    if (/FORK_LEFT|KEEP_LEFT/.test(m)) return "keep left";
    if (/FORK_RIGHT|KEEP_RIGHT/.test(m)) return "keep right";
    if (/SHARP_LEFT/.test(m)) return "turn sharp left";
    if (/SHARP_RIGHT/.test(m)) return "turn sharp right";
    if (/SLIGHT_LEFT/.test(m)) return "bear left";
    if (/SLIGHT_RIGHT/.test(m)) return "bear right";
    if (/LEFT/.test(m)) return "turn left";
    if (/RIGHT/.test(m)) return "turn right";
    return "";
  }
  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  // Each cue is said once per step: early (when the step starts, if far), near, and now.
  function cue(key, text) {
    if (!guide || guide.spoken.has(key)) return;
    guide.spoken.add(key);
    say(text);
  }
  function voiceCues(here, cur, next, toEnd) {
    const g = guide;
    const near = mode === "drive" ? 400 : mode === "bike" ? 120 : 60;
    const now = mode === "drive" ? 80 : mode === "bike" ? 30 : 15;
    if (cur.transit) {
      const t = cur.transit;
      const left = Math.max(1, Math.round(t.stops * Math.min(1, toEnd / Math.max(1, cur.meters))));
      if (left <= 1) cue(`${g.i}:stop`, "Your stop is next. Get ready to get off.");
      return;
    }
    if (next && next.transit) {
      if (toEnd > 150) cue(`${g.i}:far`, `In ${spokenDistance(toEnd)}, you reach the stop.`);
      if (toEnd <= near * 1.5) cue(`${g.i}:near`, `In ${spokenDistance(toEnd)}, you reach the stop.`);
      if (toEnd <= now * 2) cue(`${g.i}:now`, "You are at the stop.");
      return;
    }
    if (!next) {
      if (toEnd <= near * 2) cue(`${g.i}:near`, `Your destination is in ${spokenDistance(toEnd)}.`);
      return;
    }
    const phrase = turnPhrase(next.maneuver);
    if (!phrase) return;
    if (toEnd > near * 2) cue(`${g.i}:far`, `In ${spokenDistance(toEnd)}, ${phrase}.`);
    if (toEnd <= near && toEnd > now) cue(`${g.i}:near`, `In ${spokenDistance(toEnd)}, ${phrase}.`);
    if (toEnd <= now) cue(`${g.i}:now`, `${cap(phrase)} now.`);
  }
  function renderVoiceBtn() {
    $("g-voice-btn").textContent = voiceOn ? "Voice" : "Muted";
    $("g-voice-btn").classList.toggle("on", voiceOn);
  }
  $("g-voice-btn").addEventListener("click", () => {
    voiceOn = !voiceOn;
    localStorage.setItem("maps.voice", voiceOn ? "on" : "off");
    renderVoiceBtn();
    if (voiceOn) say("Voice on");
    else if (window.speechSynthesis) window.speechSynthesis.cancel();
  });

  function startGuide() {
    buildGuide(routes[mode]);
    renderVoiceBtn();
    say("Starting route.");   // inside the pinch, so the glasses allow sound afterwards
    $("guide-view").classList.toggle("drive", mode === "drive");
    $("guide-view").classList.remove("arrived", "dim");
    guide.dim = false;
    $("g-map").removeAttribute("src");
    keepAwake();
    open("guide-view");
    if (mode !== "drive") Glasses.focus($("g-map-btn"));
    else document.activeElement && document.activeElement.blur();
    onGuideFix();
  }
  function stopGuide() { guide = null; releaseAwake(); }

  async function reroute(from) {
    if (guide.rerouting || Date.now() - guide.reroutedAt < 30_000) return;
    guide.rerouting = true;
    $("g-then").textContent = "Off route, finding a new way…";
    say("Off route. Finding a new way.");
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
      if (!g.spoken.has("arrived")) { g.spoken.add("arrived"); say("You have arrived."); }
      view.classList.add("arrived");
      arrowEl.innerHTML = arrowSvg("arrive");
      $("g-dist").textContent = "Arrived";
      $("g-instr").textContent = place.name;
      $("g-then").textContent = "";
      $("g-eta").textContent = "You're there";
      return;
    }
    const cur = s[g.i];
    const next = s[g.i + 1];
    const curEnd = cur.end ? { lat: cur.end.latitude, lng: cur.end.longitude } : place;
    const toEnd = dist(here, curEnd);
    voiceCues(here, cur, next, next ? toEnd : dist(here, place));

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

    // Map around you: refresh when we've moved 25 m (driving: 150 m) or the step changed,
    // at most every 8 s. Each refresh is one Maps Static call.
    const lm = g.lastMap;
    const moveBy = mode === "drive" ? 150 : 25;
    const moved = lm ? dist(lm.pos, here) : 0;
    if (!g.dim && (!lm || (lm.i !== g.i || moved > moveBy) && (Date.now() - lm.at > 8_000 || moved > 4 * moveBy))) {
      g.lastMap = { pos: here, i: g.i, at: Date.now() };
      // 640×640 at scale 2 and one zoom level out: a 1280 px image with the same detail as zoom 17
      // (16 driving) at 1:1, big enough to turn without showing its corners.
      const zoom = (mode === "drive" ? 16 : 17) - 1;
      const snap = g.snap || null;
      const donePts = snap ? g.pts.slice(0, g.seg + 1).concat([snap]) : [];
      const aheadPts = snap ? [snap].concat(g.pts.slice(g.seg + 1)) : g.pts;
      const doneQ = donePts.length > 1 ? `&done=${encodeURIComponent(encode(donePts))}` : "";
      $("g-map").src = `/api/maps/map?w=640&h=640&scale=2&center=${ll(here)}&zoom=${zoom}&path=${encodeURIComponent(encode(aheadPts))}${doneQ}&to=${ll(place)}`;
      // The map is centred on where you were when it was drawn; keep the marker on you.
    }
    placeMe(here);
  }
  // Pixel offset of `here` from the map's centre at the map's zoom (Web Mercator).
  // You stay at (300, 390), arrow up; the map moves and turns under you so the way you're going
  // is up (north up until we know which way you're moving).
  let shownAngle = 0;     // unwrapped, so the turn animates the short way round
  function placeMe(here) {
    const lm = guide && guide.lastMap;
    if (!lm) return;
    const zoom = mode === "drive" ? 16 : 17;   // image pixels per degree equal zoom 17 (16) at 1:1
    const scale = 256 * 2 ** zoom;
    const x = (p) => ((p.lng + 180) / 360) * scale;
    const y = (p) => { const s = Math.sin(rad(p.lat)); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * scale; };
    const mx = 640 + Math.max(-600, Math.min(600, x(here) - x(lm.pos)));
    const my = 640 + Math.max(-600, Math.min(600, y(here) - y(lm.pos)));
    trackRoute(here);
    // Walking: north stays up so street names stay readable; the arrow on you turns instead.
    // Bike and drive: the map turns so the way ahead is up, only when it changes by 25° or more.
    const want = travelHeading(here);
    if (mode === "walk" || mode === "transit") shownAngle = 0;
    else if (want != null) {
      const d = ((want - shownAngle) % 360 + 540) % 360 - 180;
      if (Math.abs(d) >= 25 || headingSource !== lastSource) shownAngle += d;
    }
    lastSource = headingSource;
    lastTurn = { text: `map ${Math.round(((shownAngle % 360) + 360) % 360)}°, way ahead ${want == null ? "unknown" : Math.round(want) + "°"} (${headingSource || "none"})`, at: Date.now() };
    const rot = $("g-rot");
    rot.style.transformOrigin = `${mx}px ${my}px`;
    rot.style.transform = `translate(${300 - mx}px, ${390 - my}px) rotate(${-shownAngle}deg)`;
    renderArrowHeading(want);
  }
  let headingSource = "";
  let lastSource = "";
  let lastTurn = null;    // shown on the Location check screen

  // Where you are along the route. Looks only a little behind and ahead of the last segment,
  // so a noisy fix can't snap you onto a far part of the route (or onto the way back).
  function trackRoute(here) {
    const g = guide;
    if (!g || g.pts.length < 2) return;
    if (!g.cum) { g.cum = [0]; for (let j = 1; j < g.pts.length; j++) g.cum.push(g.cum[j - 1] + dist(g.pts[j - 1], g.pts[j])); }
    let best = Infinity, bj = g.seg;
    const lo = Math.max(0, g.seg - 3), hi = Math.min(g.pts.length - 1, g.seg + 60);
    for (let j = lo; j < hi; j++) {
      const d = segDist(here, g.pts[j], g.pts[j + 1]) + (j < g.seg ? 3 : 0);   // small preference for not going back
      if (d < best) { best = d; bj = j; }
    }
    const tooFar = best > Math.max(45, (here.acc || 0) * 1.5);
    if (tooFar) { g.snap = null; g.ahead = null; return; }
    g.seg = bj;
    const a = g.pts[bj], b = g.pts[bj + 1];
    const k = Math.cos(rad(a.lat));
    const vx = (b.lng - a.lng) * k, vy = b.lat - a.lat, px = (here.lng - a.lng) * k, py = here.lat - a.lat;
    const len = vx * vx + vy * vy;
    const t = len ? Math.max(0, Math.min(1, (px * vx + py * vy) / len)) : 0;
    g.snap = { lat: a.lat + t * (b.lat - a.lat), lng: a.lng + t * (b.lng - a.lng) };
    g.along = g.cum[bj] + t * (g.cum[bj + 1] - g.cum[bj]);
    // The way ahead: from you to the route point 30 m (bike 60, drive 120) further on. Looking
    // ahead smooths out the many tiny segments a footpath polyline has.
    const look = mode === "drive" ? 120 : mode === "bike" ? 60 : 30;
    const target = g.along + look;
    let j = bj + 1;
    while (j < g.pts.length - 1 && g.cum[j] < target) j++;
    const pa = g.pts[j - 1], pb = g.pts[j];
    const seg = g.cum[j] - g.cum[j - 1];
    const f = seg > 0 ? Math.max(0, Math.min(1, (target - g.cum[j - 1]) / seg)) : 1;
    const tp = { lat: pa.lat + f * (pb.lat - pa.lat), lng: pa.lng + f * (pb.lng - pa.lng) };
    g.ahead = dist(g.snap, tp) > 3 ? bearing(g.snap, tp) : g.ahead;
  }
  function travelHeading(here) {
    const g = guide;
    if (g && g.ahead != null) { headingSource = "route"; return g.ahead; }
    if (course != null) { headingSource = "movement"; return course; }
    headingSource = "";
    return null;
  }
  // The arrow on you points the way to go: relative to the map, so straight up when the map turns.
  let arrowAngle = 0;
  function renderArrowHeading(want) {
    const me = $("g-me");
    if (want === undefined) want = guide ? travelHeading(freshPos() || {}) : null;
    me.classList.toggle("no-heading", want == null);
    if (want == null) { me.style.transform = ""; return; }
    const rel = want - shownAngle;
    arrowAngle += ((rel - arrowAngle) % 360 + 540) % 360 - 180;
    me.style.transform = `rotate(${Math.round(arrowAngle)}deg)`;
  }

  // ---------- display dark / off ----------
  // The glasses pause web apps while the display is off, so nothing (voice included) can run then.
  // "Dark" keeps the app running with nothing lit; a wake lock asks the display not to time out.
  let wakeLock = null;
  async function keepAwake() {
    try { if (guide && navigator.wakeLock && !wakeLock) { wakeLock = await navigator.wakeLock.request("screen"); wakeLock.addEventListener("release", () => { wakeLock = null; }); } } catch {}
  }
  function releaseAwake() { try { wakeLock && wakeLock.release(); } catch {} wakeLock = null; }
  function setDim(on) {
    if (!guide) return;
    guide.dim = on;
    $("guide-view").classList.toggle("dim", on);
    if (on) { if (document.activeElement) document.activeElement.blur(); }
    else { guide.lastMap = null; onGuideFix(); if (mode !== "drive") Glasses.focus($("g-dim-btn")); }
  }
  $("g-dim-btn").addEventListener("click", () => setDim(true));
  // While dark, any pinch or swipe brings the map back. Driving has no buttons: a pinch toggles dark.
  document.addEventListener("keydown", (e) => {
    if (current !== "guide-view" || !guide) return;
    if (guide.dim && e.key !== "Escape") { e.preventDefault(); e.stopImmediatePropagation(); setDim(false); return; }
    if (mode === "drive" && e.key === "Enter") { e.preventDefault(); e.stopImmediatePropagation(); setDim(true); }
  }, true);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || !guide) return;
    // Back from a paused display: drop what was queued, wait for a fresh position.
    if (window.speechSynthesis) window.speechSynthesis.cancel();
    keepAwake();
    try { navigator.geolocation.getCurrentPosition(onFix, () => {}, { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 }); } catch {}
  });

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
    if (p) choosePlace(p);
    else {
      $("q").value = "";
      $("home-hint").textContent = `Search a place, open it, then pick Set ${label}`;
      Glasses.focus($("q"));
    }
  }
  $("home-tile").addEventListener("click", () => goPlace(homeOf("home"), "Home"));
  $("work-tile").addEventListener("click", () => goPlace(homeOf("work"), "Work"));
  $("saved-tile").addEventListener("click", () => openMyLists());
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
  // Another app of this site hands over a destination: /maps/?to=51.5,-0.12&name=...&mode=drive
  // (Parcool's "Navigate to this bay"). Same origin only, so nothing outside can open it this way.
  const handed = new URLSearchParams(location.search);
  const to = /^(-?\d{1,2}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)$/.exec(handed.get("to") || "");
  if (to && Math.abs(+to[1]) <= 90 && Math.abs(+to[2]) <= 180) {
    if (MODE_NAME[handed.get("mode")]) mode = handed.get("mode");
    replaceNext = true;
    openPlace({ name: (handed.get("name") || "Destination").slice(0, 80), address: (handed.get("address") || "").slice(0, 120), lat: +to[1], lng: +to[2] });
    // After the kit's own first focus on load (nav.js, on DOMContentLoaded), which would land on Walk.
    afterKitFocus(() => Glasses.focus(document.querySelector(`.mode[data-mode="${mode}"]`)));
  }
  initLocation();
  startCompass();
  loadGoogle();
})();
