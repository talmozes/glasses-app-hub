// Street places for the glasses: look at a shop and see what it is, in English.
// Where you are comes from the phone, which way you look from /kit/head.js, places from Google through
// /api/street (src/street.js). Both directions and positions are often a door or more off in a city, so
// reading one sign with the camera lines the labels up again (geo.js lineUp).
(function () {
  const $ = (id) => document.getElementById(id);
  const G = StreetGeo;
  const views = ["start-view", "street-view", "unsure-view", "cats-view", "range-view", "list-view", "place-view", "read-view", "sign-view"];
  const ICONS = {
    all: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
    food: "M6 3v6a3 3 0 0 0 6 0V3M9 3v18M18 3c-3 2-3 8 0 9v9",
    coffee: "M4 8h13v6a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5zM17 9h2a2 2 0 0 1 0 5h-2M8 2v3M12 2v3",
    shops: "M5 8h14l1 13H4zM9 8V6a3 3 0 0 1 6 0v2",
    pharmacy: "M9 3h6v6h6v6h-6v6H9v-6H3V9h6z",
    cash: "M3 6h18v12H3zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
    sights: "M3 9l9-6 9 6zM5 9v9M10 9v9M14 9v9M19 9v9M3 21h18",
    transport: "M6 3h12v14H6zM6 11h12M8 21l2-4M16 21l-2-4",
    other: "M4 21V9l8-6 8 6v12zM10 21v-6h4v6",
    sign: "M3 5h18v10H3zM12 15v6M7 10h10",
  };
  const CATS = [["all", "Everything"], ["food", "Food"], ["coffee", "Coffee"], ["shops", "Shops"], ["pharmacy", "Pharmacy"], ["cash", "Cash"], ["sights", "Sights"], ["transport", "Transport"]];
  const RANGES = [30, 50, 100, 500]; // Tal picks how far to look, metres
  const REFETCH = 35;    // metres walked before asking Google again (each "all" is 3 quota calls)
  const POOR = 20;       // phone accuracy, metres, from which labels are likely doors off

  let current = "start-view";
  let turn = 0;          // goes up on every view change, so a late answer never lands on another screen
  let cat = "all";
  let range = Number(localStorage.getItem("street.range"));
  if (!RANGES.includes(range)) range = 50;
  let place = null;      // the one open in place-view
  let warned = false;    // the "labels may be off" screen is shown once

  async function call(path, init) {
    let res;
    try { res = await fetch(`/api/street/${path}`, { credentials: "same-origin", ...init }); }
    catch { throw new Error("No connection. Try again"); }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && data.pair) throw new Error("Pair these glasses first: open metappss.com/pair on your laptop");
    if (!res.ok) throw new Error(data.error || "That didn't work. Try again");
    return data;
  }
  const setIcon = (svg, name) => svg.querySelector("path").setAttribute("d", ICONS[name] || ICONS.other);
  function svg(cls, d) {
    const s = document.createElementNS("http://www.w3.org/2000/svg", "svg"), p = document.createElementNS(s.namespaceURI, "path");
    s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("aria-hidden", "true"); if (cls) s.setAttribute("class", cls);
    p.setAttribute("d", d); s.append(p);
    return s;
  }
  const el = (tag, cls, text = "") => { const e = document.createElement(tag); e.className = cls; e.textContent = text; return e; };
  const meters = (d) => (d < 1000 ? `${d < 20 ? Math.max(1, Math.round(d)) : Math.round(d / 5) * 5} m` : `${(d / 1000).toFixed(1)} km`);
  const set = (e, text) => { if (e.textContent !== text) e.textContent = text; };

  // ---------- views and Back ----------
  // The glasses' Back button is browser Back, so every nested view gets a history entry. Start and
  // street are both first screens: street replaces start.
  function show(id) {
    current = id;
    turn++;
    for (const v of views) $(v).hidden = v !== id;
    if (id === "read-view") { tip("Fill the square with one shop sign"); startCamera(); } else stopCamera();
    if (id === "street-view") { shown = null; renderChips(); renderStreet(); }
    if (id === "cats-view") renderCats();
    if (id === "range-view") renderRanges();
    if (id === "list-view") renderList(true);
    if (id === "place-view") renderPlace();
    if (id === "street-view" || id === "list-view") refresh();
    if (id === "street-view") Glasses.focus($("card"));
    else if (id === "cats-view" || id === "range-view") Glasses.focus($(id).querySelector(".cat.on"));
    else if (id === "list-view") focusList();
    else Glasses.focus($(id).querySelector("[data-autofocus]"));
  }
  function go(id) { history.pushState({ view: id }, ""); show(id); }
  function toStreet() {
    const depth = (history.state && history.state._depth) || 0;
    if (depth > 0) history.go(-depth); else show("street-view");
  }
  window.addEventListener("popstate", (e) => show((e.state && e.state.view) || (running ? "street-view" : "start-view")));
  Glasses.onBack(() => {
    if (current === "start-view" || current === "street-view") return false;
    history.back();
    return true;
  });

  // ---------- where you are and where you look ----------
  let running = false;
  let fix = null;        // {lat, lng, acc} from the phone, smoothed
  let fixError = "";
  let watch = null;
  let nudge = null;      // {e, n, at}: metres to add to the position, from a sign that was read
  let yaw = 0, yawSet = false; // degrees to add to the heading, from a sign; kept out of head.js's line-up, which other apps share
  const head = Head.create({ onLook: () => soon() });

  function position() {
    if (!fix) return null;
    return nudge ? { ...G.moved(fix, nudge.e, nudge.n), acc: fix.acc } : fix;
  }
  function onFix(p) {
    const c = p.coords, next = { lat: c.latitude, lng: c.longitude, acc: c.accuracy };
    fixError = "";
    // Standing still, the phone's position wanders a few metres: follow it slowly, jump when it really moved.
    const step = fix ? G.from(fix, next).d : Infinity;
    fix = step < Math.max(8, c.accuracy * 0.7) ? { lat: fix.lat + (next.lat - fix.lat) * 0.35, lng: fix.lng + (next.lng - fix.lng) * 0.35, acc: c.accuracy } : next;
    // A sign's correction holds for the street it was read on, not for the next one.
    if (nudge && G.from(nudge.at, fix).d > 80) nudge = null;
    refresh();
    soon();
    if (current === "list-view") renderList();
  }
  function onFixError(e) {
    if (fix && e.code !== 1) return; // a missed update: keep the last position
    if (e.code === 1) fix = null;
    fixError = e.code === 1 ? "Location is blocked. Allow it in the Meta AI app, then restart that app." : "Your phone hasn't found your location yet.";
    soon();
    if (current === "list-view") renderList();
  }
  function look() {
    const l = head.look();
    if (!l) return null;
    return { az: G.norm(l.az + yaw), compass: l.absolute || l.lined, known: l.absolute || l.lined || yawSet };
  }
  async function sensorsOn() {
    const state = await head.start();
    if (!running || document.visibilityState !== "visible") { sensorsOff(); return state; }
    if (watch == null && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(onFix, onFixError, { timeout: 20000 });
      watch = navigator.geolocation.watchPosition(onFix, onFixError, { enableHighAccuracy: true });
    }
    return state;
  }
  function sensorsOff() {
    head.stop();
    if (watch != null) navigator.geolocation.clearWatch(watch);
    watch = null;
  }
  $("start-btn").addEventListener("click", async () => {
    if (running) return;
    if (!navigator.geolocation) { $("start-text").textContent = "These glasses don't give web apps a location."; return; }
    running = true;
    const state = await sensorsOn();
    if (state === "denied") {
      running = false;
      sensorsOff();
      $("start-text").textContent = "I need motion access to know which way you look. Pinch Start and allow it.";
      return;
    }
    show("street-view");
    setTimeout(maybeWarn, 3000); // time for the first location and direction
  });
  // The direction sensor's zero is random after a restart unless it is a real compass.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") { stopCamera(); if (running) { if (!(look() || {}).compass) { yaw = 0; yawSet = false; } sensorsOff(); } return; }
    if (running) sensorsOn();
    if (current === "read-view") startCamera();
  });

  function maybeWarn() {
    if (warned || current !== "street-view" || document.visibilityState !== "visible") return;
    const l = look();
    if (!fix) { if (!fixError) setTimeout(maybeWarn, 2000); return; }
    if (l && l.known && !(fix.acc > POOR)) return;
    warned = true;
    if (!l) {
      $("un-title").textContent = "I can't tell where you look";
      $("un-text").textContent = "The glasses aren't giving a direction. The list still works, nearest first, and so does reading signs.";
    } else if (!l.known) {
      $("un-title").textContent = "Which way is north?";
      $("un-text").textContent = "The glasses don't know. Look at any shop sign and read it: one sign lines up all the labels.";
    } else {
      $("un-title").textContent = "Labels may be a few doors off";
      $("un-text").textContent = `Your phone places you within ${Math.round(fix.acc)} m here. Look at any shop sign and read it: one sign lines up the rest.`;
    }
    go("unsure-view");
  }
  $("un-read").addEventListener("click", () => go("read-view"));
  $("un-list").addEventListener("click", () => go("list-view"));
  $("un-go").addEventListener("click", toStreet);

  // ---------- places ----------
  // Kept in memory only (Google's terms). Google gives at most 20 places a search, so on a busy street the
  // nearest 20 end long before 100 m. Two layers: "near" always, and for the wide ranges also "popular",
  // the best-known places further out. `again`: metres walked before asking for that layer again.
  const got = {};        // layer key -> {at, places}
  let asking = "", askError = "", retryAt = 0;
  const layers = (c = cat) => {
    const near = { c, by: "near", r: Math.min(range, 100) + REFETCH, again: REFETCH };
    const all = range < 100 ? [near] : [near, { c, by: "popular", r: Math.round(range * 1.3), again: range * 0.3 }];
    for (const l of all) l.key = `${l.c}:${l.by}:${l.r}`;
    return all;
  };
  const due = (l, at) => !got[l.key] || G.from(got[l.key].at, at).d >= l.again;
  const waiting = () => !!asking || layers().some((l) => !got[l.key]);
  async function load(l, at) {
    const { places } = await call(`near?at=${at.lat.toFixed(6)},${at.lng.toFixed(6)}&cat=${l.c}&r=${l.r}&by=${l.by}`);
    got[l.key] = { at, places };
    return places;
  }
  async function refresh() {
    if (!fix || asking || Date.now() < retryAt || !["street-view", "list-view"].includes(current)) return;
    const need = layers().filter((l) => due(l, fix));
    if (!need.length) return;
    const was = `${cat} ${range}`, at = fix;
    asking = was;
    askError = "";
    soon();
    const bad = (await Promise.allSettled(need.map((l) => load(l, at)))).find((r) => r.status === "rejected");
    asking = "";
    if (`${cat} ${range}` !== was) refresh();
    else if (bad) { askError = bad.reason.message; retryAt = Date.now() + 10_000; setTimeout(refresh, 10_500); }
    soon();
    if (current === "list-view") renderList();
  }
  const merged = (list) => [...new Map(list.map((p) => [p.id, p])).values()];
  function placesNow() {
    const pos = position();
    if (!pos) return [];
    return merged(layers().flatMap((l) => (got[l.key] && G.from(got[l.key].at, fix).d < 300 ? got[l.key].places : [])))
      .filter((p) => G.from(pos, p).d <= range);
  }

  // ---------- 2. the street ----------
  let shown = null;      // the place on the card
  let queued = false, drawn = 0;
  // The sensor fires up to 60 times a second; 10 redraws are enough and spare the battery.
  function soon() {
    if (queued || (current !== "street-view" && current !== "list-view")) return;
    queued = true;
    setTimeout(() => { queued = false; drawn = performance.now(); if (current === "street-view") renderStreet(); else if (current === "list-view") turnArrows(); }, Math.max(0, 100 - (performance.now() - drawn)));
  }
  let cardAct = null;
  function card(icon, kind, name, far, act, none) {
    setIcon($("card-icon"), icon);
    set($("card-kind"), kind);
    $("card-kind").classList.toggle("long", kind.length > 16);
    set($("card-name"), name);
    set($("card-far"), far);
    $("card").classList.toggle("none", !!none);
    cardAct = act;
  }
  const catName = () => CATS.find(([id]) => id === cat)[1];
  const openList = () => go("list-view"), openRead = () => go("read-view");
  function renderStreet() {
    const pos = position(), l = look();
    const places = placesNow();
    set($("side-left"), ""); set($("side-right"), "");
    set($("street-note"), askError || (asking && places.length ? "Looking around…" : ""));
    shown = shown && places.some((p) => p.id === shown.id) ? shown : null;
    if (!pos) return card("sign", fixError ? "No location" : "Finding you…", fixError || "Waiting for your phone", "", openRead, true);
    if (!places.length) return card("sign", waiting() ? "Looking around…" : cat === "all" ? "Nothing known nearby" : `No ${catName().toLowerCase()} found`, waiting() ? "" : `Within ${range} m. Pinch to change`, "", openRange, true);
    if (!l) return card("all", `${places.length} places nearby`, "I can't tell where you look. Pinch for the list", "", openList, true);
    if (!l.known) return card("sign", "Read one sign first", "It tells me which way you look", "", openRead, true);
    const { here, left, right } = G.gaze(G.around(places, pos, l.az), range, shown && shown.id);
    shown = here;
    if (left) set($("side-left"), `‹ ${left.kind}`);
    if (right) set($("side-right"), `${right.kind} ›`);
    if (here) card(here.group, here.kind, here.name, meters(here.d), () => { place = here; go("place-view"); });
    else card("sign", cat === "all" ? "Nothing known here" : `No ${catName().toLowerCase()} here`, "Pinch to read the sign", "", openRead, true);
  }
  $("card").addEventListener("click", () => cardAct && cardAct());

  function pick(c) { cat = c; askError = ""; retryAt = 0; shown = null; }
  function renderChips() {
    $("range-btn").textContent = `Within ${range} m`;
    const extra = !["all", "food", "shops"].includes(cat);
    for (const b of document.querySelectorAll(".chip[data-cat]")) b.classList.toggle("on", b.dataset.cat === cat);
    $("more-btn").classList.toggle("on", extra);
    $("more-btn").textContent = extra ? catName() : "More";
  }
  for (const b of document.querySelectorAll(".chip[data-cat]")) b.addEventListener("click", () => { pick(b.dataset.cat); renderChips(); renderStreet(); refresh(); });
  $("more-btn").addEventListener("click", () => go("cats-view"));
  $("list-btn").addEventListener("click", openList);

  // ---------- 4. categories ----------
  function renderCats() {
    $("cats").textContent = "";
    for (const [id, name] of CATS) {
      const b = el("button", `focusable cat${id === cat ? " on" : ""}`);
      b.append(svg("", ICONS[id]), el("span", "", name));
      b.addEventListener("click", () => { pick(id); history.back(); });
      $("cats").append(b);
    }
  }

  function renderRanges() {
    $("ranges").textContent = "";
    for (const m of RANGES) {
      const b = el("button", `focusable cat${m === range ? " on" : ""}`, `${m} m`);
      b.addEventListener("click", () => {
        range = m;
        localStorage.setItem("street.range", String(m));
        askError = ""; retryAt = 0; shown = null;
        history.back();
      });
      $("ranges").append(b);
    }
  }
  const openRange = () => go("range-view");
  $("range-btn").addEventListener("click", openRange);
  $("list-range").addEventListener("click", openRange);

  // ---------- 5. the list ----------
  let listIds = "", focusWhenReady = false;
  function renderList(fresh) {
    const pos = position(), l = look();
    const list = pos ? G.around(placesNow(), pos, l && l.known ? l.az : null).slice(0, 120) : [];
    $("list-title").textContent = cat === "all" ? "Around you" : `${catName()} around you`;
    $("list-range").textContent = `Within ${range} m`;
    $("list-note").hidden = list.length > 0;
    $("list-note").textContent = !pos ? fixError || "Finding you…" : askError || (waiting() ? "Looking around…" : `Nothing found within ${range} m.`);
    const ids = list.map((p) => p.id).join();
    // While you move through the list it keeps its order; only the distances and arrows change.
    if (!fresh && ids.split(",").sort().join() === listIds.split(",").sort().join()) {
      for (const p of list) { const row = rows.get(p.id); if (row) { row.p = p; set(row.far, meters(p.d)); } }
      return turnArrows();
    }
    const focused = [...rows].find(([, r]) => r.b === document.activeElement);
    listIds = ids;
    rows.clear();
    $("list").textContent = "";
    for (const p of list) {
      const b = el("button", "focusable item"), text = el("span", "card-text"), far = el("span", "far", meters(p.d)), arrow = svg("arrow", "M12 20V4M5 11l7-7 7 7");
      text.append(el("span", "kind", p.kind), el("span", "name", p.name));
      b.append(arrow, text, far);
      const row = { b, p, far, arrow };
      b.addEventListener("click", () => { place = row.p; go("place-view"); });
      rows.set(p.id, row);
      $("list").append(b);
    }
    turnArrows();
    if (fresh) return;
    const again = focused && rows.get(focused[0]);
    if (again) Glasses.focus(again.b); else if (focusWhenReady || focused) focusList();
  }
  const rows = new Map();
  function focusList() {
    const first = $("list").firstElementChild;
    focusWhenReady = !first;
    if (first) Glasses.focus(first);
  }
  function turnArrows() {
    const l = look(), pos = position();
    for (const { p, arrow } of rows.values()) {
      arrow.style.visibility = l && l.known && pos ? "" : "hidden";
      if (l && pos) arrow.style.transform = `rotate(${Math.round(G.diff(G.from(pos, p).az, l.az))}deg)`;
    }
  }

  // ---------- 6. one place ----------
  const clock = (iso) => { const d = new Date(iso); return Number.isNaN(+d) ? "" : d.toTimeString().slice(0, 5); };
  const soonish = (iso) => iso && new Date(iso) - Date.now() < 20 * 3600_000;
  function hours(d) {
    if (d.open === true) return soonish(d.until) ? `Open until ${clock(d.until)}` : "Open now";
    if (d.open === false) return soonish(d.opens) ? `Closed, opens ${clock(d.opens)}` : "Closed now";
    return "";
  }
  async function renderPlace() {
    const p = place, mine = turn;
    setIcon($("p-icon"), p.group);
    $("p-far").textContent = meters(p.d);
    $("p-kind").textContent = p.kind;
    $("p-name").textContent = p.name;
    $("p-more").textContent = p.more == null ? "Checking opening hours…" : p.more;
    if (p.more != null) return;
    let text;
    try {
      const d = await call(`place?id=${encodeURIComponent(p.id)}`);
      text = p.more = [hours(d), [d.rating && `Rated ${d.rating}`, d.price].filter(Boolean).join(", ")].filter(Boolean).join(". ") || "No opening hours listed";
    } catch (e) { text = e.message; }
    if (mine === turn) $("p-more").textContent = text;
  }
  $("p-walk").addEventListener("click", () => {
    const q = new URLSearchParams({ to: `${place.lat.toFixed(6)},${place.lng.toFixed(6)}`, name: place.name, mode: "walk" });
    location.href = `/maps/?${q}`;
  });
  $("p-read").addEventListener("click", openRead);

  // ---------- 7. reading a sign ----------
  // The glasses camera: 720x1280 is the most and must be asked for; a still is a video frame
  // (see the Plants app). The square shows the full width of the view.
  let stream = null, starting = null, busy = false;
  function tip(text, warn) { $("cam-tip").textContent = text; $("cam-tip").classList.toggle("warn", !!warn); }
  function stopCamera() {
    if (stream) for (const t of stream.getTracks()) t.stop();
    stream = null;
    $("cam").srcObject = null;
  }
  function startCamera() {
    if (stream) return Promise.resolve(true);
    starting = starting || openCamera().finally(() => { starting = null; });
    return starting;
  }
  async function openCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { tip("These glasses don't offer the camera to web apps.", true); return false; }
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 720 }, height: { ideal: 1280 }, frameRate: { ideal: 15 } }, audio: false });
      stream = s;
      if (current !== "read-view" || document.visibilityState !== "visible") { stopCamera(); return false; }
      $("cam").srcObject = s;
      await $("cam").play().catch(() => {});
      return true;
    } catch (e) {
      if (current === "read-view") tip(e && e.name === "NotAllowedError" ? "Camera not allowed. Allow it for metappss.com in the Meta AI app, then try again." : "The camera didn't start. Pinch to try again.", true);
      return false;
    }
  }
  function square(v, part) {
    const side = Math.round(Math.min(v.videoWidth, v.videoHeight) * part);
    return [Math.round((v.videoWidth - side) / 2), Math.round((v.videoHeight - side) / 2), side, side];
  }
  function draw(v, box, size) {
    const c = document.createElement("canvas");
    c.width = c.height = size;
    const g = c.getContext("2d", { willReadFrequently: size < 400 });
    g.imageSmoothingQuality = "high";
    g.drawImage(v, ...box, 0, 0, size, size);
    return [c, g];
  }
  // How sharp the middle is: how much neighbouring pixels differ.
  function sharpness(v) {
    const n = 240, d = draw(v, square(v, 0.6), n)[1].getImageData(0, 0, n, n).data;
    let sum = 0;
    for (let i = 0; i < d.length - 4 * n - 4; i += 8) sum += Math.abs(d[i + 1] - d[i + 5]) + Math.abs(d[i + 1] - d[i + 4 * n + 1]);
    return sum;
  }
  // A pinch moves the head a little: take 4 frames in about a third of a second, keep the sharpest.
  async function grab() {
    const v = $("cam");
    let best = null, top = -1;
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, i ? 90 : 120));
      if (!stream || !v.videoWidth) continue;
      const s = sharpness(v);
      if (s <= top) continue;
      top = s;
      const jpeg = (part, size) => draw(v, square(v, part), size)[0].toDataURL("image/jpeg", 0.9).split(",")[1];
      best = { az: head.average(300), photos: { image: jpeg(1, 1000), close: jpeg(0.5, 900) } };
    }
    return best;
  }
  async function snap() {
    if (busy) return;
    busy = true;
    try {
      if (!stream) { tip("Starting the camera…"); if (await startCamera()) tip("Fill the square with one shop sign"); return; }
      const mine = turn;
      tip("Hold still…");
      const shot = await grab();
      if (mine !== turn) return;
      if (!shot) { tip("The camera isn't ready yet. Pinch again.", true); return; }
      // Where you were and looked at the pinch: reading takes a few seconds and the head moves on.
      const from = position(), l = look();
      const before = shot.az && l ? { az: G.norm(shot.az.az + yaw), compass: l.compass, known: l.known } : null;
      tip("Reading…");
      const [sign, near] = await Promise.all([
        call("read", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(shot.photos) }),
        from ? nearAll(from).catch(() => []) : [],
      ]);
      if (mine !== turn) return;
      if (sign.result !== "ok") { tip(sign.result === "blurry" ? "I can't make out the letters. Go a little closer, hold still and pinch again." : "No shop sign found. Put one in the middle and pinch again.", true); return; }
      renderSign(sign, match(sign, near, from, before));
      go("sign-view");
    } catch (e) {
      if (current === "read-view") tip(e.message, true);
    } finally { busy = false; }
  }
  $("snap-btn").addEventListener("click", snap);
  async function nearAll(at) {
    const [l] = layers("all");
    const have = due(l, at) ? await load(l, at) : got[l.key].places;
    // A place from another category may be the one in front.
    return merged([...placesNow(), ...have]);
  }
  // Returns the note for the sign screen.
  function match(sign, near, from, before) {
    if (!from) return "I don't know where you are, so the labels stay as they were.";
    const hit = G.matchSign(sign, G.around(near, from, before && before.known ? before.az : null).filter((p) => p.d < 120));
    if (!hit) return "It isn't among the places Google knows here, so the labels stay as they were.";
    if (!before) return "";
    const fixed = G.lineUp(hit, from, from.acc, before.az, before.compass);
    if (fixed.turn == null) nudge = { e: (nudge ? nudge.e : 0) + fixed.e, n: (nudge ? nudge.n : 0) + fixed.n, at: fix || from };
    else { yaw = G.norm(yaw + fixed.turn); yawSet = true; }
    return "The other labels are lined up now.";
  }
  function renderSign(sign, note) {
    $("s-original").textContent = sign.original;
    $("s-kind").textContent = sign.kind || "Shop";
    $("s-english").textContent = sign.english || sign.latin;
    $("s-note").textContent = note;
  }
  $("s-back").addEventListener("click", toStreet);
  $("s-again").addEventListener("click", () => history.back());

  // A reload while something was open has nothing to show: begin at the start.
  if (history.state && history.state.view) history.replaceState({}, "");
})();
