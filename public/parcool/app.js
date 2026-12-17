// Parcool for the glasses: say where you're going, pick the place, see the bays near it judged for
// Tal's default car, choose one and drive there with Maps. Bays come from parcool.ai through our own
// /api/parcool (src/ownapps.js); place search is Maps' /api/maps/search (Google Places).
(function () {
  const $ = (id) => document.getElementById(id);
  const views = ["pair-view", "search-view", "places-view", "bays-view", "bay-view"];
  const { presentBay, dayStrip } = window.ParcoolPresent;

  // What the screens show, kept for the session so coming Back from Maps lands on the same bay.
  const state = (() => {
    try { return JSON.parse(sessionStorage.getItem("parcool.state") || "{}"); } catch { return {}; }
  })();
  // state.places, state.query, state.place {name,address,lat,lng}, state.bays, state.car, state.bayId
  function save() { try { sessionStorage.setItem("parcool.state", JSON.stringify(state)); } catch { /* full */ } }

  const recent = (() => { try { return JSON.parse(localStorage.getItem("parcool.recent") || "[]"); } catch { return []; } })();
  function remember(place) {
    const same = (p) => Math.abs(p.lat - place.lat) < 1e-5 && Math.abs(p.lng - place.lng) < 1e-5;
    recent.splice(0, recent.length, place, ...recent.filter((p) => !same(p)).slice(0, 4));
    try { localStorage.setItem("parcool.recent", JSON.stringify(recent)); } catch { /* fine */ }
  }

  let current = "search-view";
  let pos = null; // the phone's last position, only after a pinch asked for it

  // ---------- helpers ----------
  async function call(url, init) {
    let res;
    try {
      res = await fetch(url, { credentials: "same-origin", ...init });
    } catch {
      throw Object.assign(new Error("No connection"), { kind: "offline" });
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && data.pair) { showPairing(); throw Object.assign(new Error("pair"), { kind: "pair" }); }
    if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { kind: "http" });
    return data;
  }
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const meters = (m) => (m == null ? "" : m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`);
  function dist(a, b) {
    const R = 6371000, rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  function status(id, text) {
    $(id).hidden = !text;
    $(id).textContent = text || "";
  }

  // ---------- views and Back ----------
  // The glasses' Back button is browser Back, so every nested view gets a history entry.
  function show(id) {
    current = id;
    for (const v of views) $(v).hidden = v !== id;
  }
  function go(id) {
    history.pushState({ view: id }, "");
    show(id);
  }
  function render(id) {
    if (id === "search-view") renderSearch();
    if (id === "places-view") renderPlaces();
    if (id === "bays-view") renderBays();
    if (id === "bay-view") renderBay();
  }
  window.addEventListener("popstate", (e) => {
    const id = (e.state && e.state.view) || "search-view";
    show(id);
    render(id);
    focusIn(id);
  });
  Glasses.onBack(() => {
    if (current === "search-view" || current === "pair-view") return false; // the glasses close the app
    history.back();
    return true;
  });
  function focusIn(id) {
    if (id === "bays-view" && state.bayId) {
      const b = document.querySelector(`#bays-list [data-id="${CSS.escape(state.bayId)}"]`);
      if (b) { Glasses.focus(b); return; }
    }
    if (id === "bay-view") { Glasses.focus($("nav-btn")); return; }
    const first = document.querySelector(`#${id} .focusable:not([hidden])`);
    if (id === "search-view") Glasses.focus($("q")); else if (first) Glasses.focus(first);
  }

  // ---------- 0. pairing ----------
  function showPairing() {
    if (current === "pair-view") return;
    history.replaceState({ view: "search-view" }, "");
    show("pair-view");
    status("pair-status", "");
    Glasses.focus($("pair-code"));
  }
  let pairing = false;
  async function tryPair() {
    const text = $("pair-code").value;
    if (!text.trim() || pairing) return;
    pairing = true;
    status("pair-status", "Checking…");
    try {
      await call("/api/parcool/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: text }) });
      $("pair-code").value = "";
      show("search-view");
      renderSearch();
      Glasses.focus($("q"));
    } catch (e) {
      status("pair-status", e.message);
      Glasses.focus($("pair-code"));
    } finally {
      pairing = false;
    }
  }
  $("pair-code").addEventListener("change", tryPair); // the glasses composer commits with change, not Enter
  $("pair-code").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); tryPair(); } });
  $("pair-btn").addEventListener("click", tryPair);

  // ---------- 1. where are you going? ----------
  function renderSearch() {
    const list = $("recent-list");
    list.textContent = "";
    $("recent-label").hidden = !recent.length;
    for (const p of recent) {
      const b = el("button", "focusable row-btn");
      b.append(el("span", "name", p.name), el("span", "quiet", p.short || ""));
      b.querySelector(".name").dir = "auto";
      b.addEventListener("click", () => choosePlace(p));
      list.append(b);
    }
  }

  let searching = 0;
  async function search() {
    const q = $("q").value.trim();
    if (!q) return;
    const seq = ++searching;
    status("search-status", "Searching…");
    try {
      const near = pos ? `&near=${pos.lat},${pos.lng}` : "&near=51.5072,-0.1276"; // Parcool covers London
      const data = await call(`/api/maps/search?q=${encodeURIComponent(q)}${near}`);
      if (seq !== searching) return;
      status("search-status", "");
      state.query = q;
      state.places = data.places || [];
      save();
      go("places-view");
      renderPlaces();
      focusIn("places-view");
    } catch (e) {
      if (seq === searching && e.kind !== "pair") status("search-status", `${e.message}. Try again.`);
    }
  }
  $("q").addEventListener("change", search);
  $("q").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); search(); } });

  // Location only from a pinch: the glasses ask the phone, which may take a while.
  $("near-btn").addEventListener("click", () => {
    if (!("geolocation" in navigator)) { status("search-status", "This browser has no location."); return; }
    status("search-status", "Finding you…");
    navigator.geolocation.getCurrentPosition((p) => {
      pos = { lat: p.coords.latitude, lng: p.coords.longitude };
      status("search-status", "");
      choosePlace({ name: "Near me", short: "", lat: pos.lat, lng: pos.lng, here: true });
    }, (e) => {
      status("search-status", e.code === 1
        ? "Location is blocked. Allow it for Meta AI on the phone, or restart the Meta AI app."
        : "Couldn't get your location. Try again, or say a place.");
    }, { timeout: 20000, maximumAge: 60000 });
  });

  // ---------- 2. which place? ----------
  function renderPlaces() {
    $("places-sub").textContent = state.query ? `“${state.query}” · from Google` : "";
    const list = $("places-list");
    list.textContent = "";
    const places = state.places || [];
    status("places-status", places.length ? "" : "Nothing found. Go back and try other words.");
    for (const p of places) {
      const b = el("button", "focusable place");
      const n = el("span", "name", p.name); n.dir = "auto";
      const a = el("span", "quiet", p.address || ""); a.dir = "auto";
      b.append(n, a);
      b.addEventListener("click", () => choosePlace({ name: p.name, short: (p.address || "").split(",").pop().trim(), address: p.address, lat: p.lat, lng: p.lng }));
      list.append(b);
    }
  }

  // ---------- 3. bays near it ----------
  let loadSeq = 0;
  async function choosePlace(place) {
    if (!place.here) remember(place);
    state.place = place;
    state.bays = null;
    state.bayId = null;
    save();
    go("bays-view");
    renderBays();
    const seq = ++loadSeq;
    try {
      const data = await call(`/api/parcool/bays?lat=${place.lat}&lng=${place.lng}`);
      if (seq !== loadSeq) return;
      state.bays = data.bays || [];
      state.car = data.car;
      save();
      if (current === "bays-view") { renderBays(); focusIn("bays-view"); }
    } catch (e) {
      if (seq === loadSeq && e.kind !== "pair") status("bays-status", `${e.message}. Go back and try again.`);
    }
  }

  const ORDER = { can: 0, info: 1, cannot: 2 };
  function sortedBays() {
    return (state.bays || [])
      .map((b) => ({ b, p: presentBay(b) }))
      .sort((x, y) => ORDER[x.p.group] - ORDER[y.p.group]); // stable: Parcool's own order within a group
  }

  function tile(p, big) {
    const t = el("div", `tile-v tone-${p.tone}`);
    t.append(el("span", "k", p.kicker));
    if (p.value) t.append(el("span", "v", p.value));
    if (big) t.classList.add("big");
    return t;
  }
  function placeDistance(b) {
    return state.place ? Math.round(dist(state.place, b)) : b.distance;
  }

  function renderBays() {
    const place = state.place || {};
    $("bays-title").textContent = place.here ? "Bays near you" : `Bays near ${place.name || ""}`;
    $("bays-car").textContent = state.car ? state.car.name : "";
    const list = $("bays-list");
    list.textContent = "";
    if (!state.bays) { status("bays-status", "Finding bays…"); return; }
    const rows = sortedBays();
    const can = rows.filter((r) => r.p.group === "can").length;
    status("bays-status", rows.length ? "" : "No parking data here. Parcool covers London.");
    if (rows.length) $("bays-title").textContent = `${can} bay${can === 1 ? "" : "s"} near ${place.here ? "you" : place.name}`;
    let lastGroup = "can";
    for (const { b, p } of rows) {
      if (p.group !== lastGroup && p.group !== "can") {
        list.append(el("p", "group", p.group === "info" ? "CAR PARKS AND CHARGERS" : "NOT FOR YOUR CAR NOW"));
        lastGroup = p.group;
      }
      const btn = el("button", `focusable bay${p.group === "cannot" ? " dim" : ""}`);
      btn.dataset.id = b.id;
      const col = el("span", "col");
      const n = el("span", "name", b.name); n.dir = "auto";
      col.append(n, el("span", "quiet", [meters(placeDistance(b)), p.line].filter(Boolean).join(" · ")));
      btn.append(tile(p), col);
      btn.addEventListener("click", () => { state.bayId = b.id; save(); go("bay-view"); renderBay(); focusIn("bay-view"); });
      list.append(btn);
    }
  }

  // ---------- 4. one bay ----------
  const PAY_APPS = { ringgo: "RingGo", paybyphone: "PayByPhone", justpark: "JustPark", pango: "Pango" };
  const hhmm = (m) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

  function renderBay() {
    const b = (state.bays || []).find((x) => x.id === state.bayId);
    if (!b) { history.back(); return; }
    const p = presentBay(b);
    $("b-tile").replaceWith(Object.assign(tile(p), { id: "b-tile" }));
    $("b-name").textContent = b.name;
    const place = state.place || {};
    $("b-where").textContent = [meters(placeDistance(b)), place.here ? "from you" : `from ${place.name}`].join(" ");
    $("b-line").textContent = p.line;

    const windows = b.controlHours && b.controlHours.windows;
    $("b-strip").hidden = !(windows && windows.length);
    if (windows && windows.length) {
      const s = dayStrip(windows);
      const span = s.endMinutes - s.startMinutes;
      const bar = $("b-strip-bar");
      bar.textContent = "";
      for (const seg of s.segments) {
        const d = el("span", "seg");
        d.style.left = `${((Math.max(seg.from, s.startMinutes) - s.startMinutes) / span) * 100}%`;
        d.style.width = `${((Math.min(seg.to, s.endMinutes) - Math.max(seg.from, s.startMinutes)) / span) * 100}%`;
        bar.append(d);
      }
      if (s.nowMinutes >= s.startMinutes && s.nowMinutes <= s.endMinutes) {
        const now = el("span", "now");
        now.style.left = `${((s.nowMinutes - s.startMinutes) / span) * 100}%`;
        bar.append(now);
      }
      const scale = $("b-strip-scale");
      scale.textContent = "";
      const marks = [s.startMinutes, ...s.segments.flatMap((g) => [g.from, g.to]).filter((m) => m > s.startMinutes && m < s.endMinutes), s.endMinutes];
      for (const m of [...new Set(marks)].slice(0, 5)) scale.append(el("span", "", hhmm(m)));
      $("b-strip-day").textContent = `Today · controlled${b.controlHours.label ? `: ${b.controlHours.label}` : ""}`;
    }

    const app = PAY_APPS[String(b.paymentProvider || "").toLowerCase()] || b.paymentProvider;
    const paid = p.tone === "pay" || (b.eligibility && b.eligibility.next && b.eligibility.next.verdict === "paid");
    $("b-pay").hidden = !(paid && app && b.paymentZoneCode);
    if (!$("b-pay").hidden) {
      $("b-pay-app").textContent = `Pay: ${app}`;
      $("b-pay-code").textContent = b.paymentZoneCode;
    }
    $("b-detail").textContent = (b.eligibility && b.eligibility.detail) || b.location || "";
  }

  // Maps is on this site, so the glasses stay in the app; Back from Maps comes straight back here.
  $("nav-btn").addEventListener("click", () => {
    const b = (state.bays || []).find((x) => x.id === state.bayId);
    if (!b) return;
    const q = new URLSearchParams({ to: `${b.lat.toFixed(6)},${b.lng.toFixed(6)}`, name: b.name || "Parking", address: b.location || "", mode: "drive" });
    location.href = `/maps/?${q}`;
  });

  // ---------- start ----------
  if (Glasses.cameFromThisSite() && !document.referrer.includes("/maps/")) {
    $("to-hub").hidden = false;
    $("to-hub").addEventListener("click", () => { location.href = "/"; });
  }
  // Coming back (from Maps, or a reload): the history entry says which screen we were on.
  const start = (history.state && history.state.view) || "search-view";
  const usable = start === "search-view"
    || (start === "places-view" && state.places)
    || (start === "bays-view" && state.place)
    || (start === "bay-view" && state.bays && state.bayId);
  if (!history.state) history.replaceState({ view: "search-view" }, "");
  const first = usable ? start : "search-view";
  show(first);
  render(first);
  if (first === "bays-view" && !state.bays && state.place) choosePlaceAgain();
  // After the kit's own first focus on load (nav.js, on DOMContentLoaded).
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => setTimeout(() => focusIn(first), 0));
  else setTimeout(() => focusIn(first), 0);

  async function choosePlaceAgain() {
    try {
      const data = await call(`/api/parcool/bays?lat=${state.place.lat}&lng=${state.place.lng}`);
      state.bays = data.bays || []; state.car = data.car; save();
      if (current === "bays-view") { renderBays(); focusIn("bays-view"); }
    } catch (e) {
      if (e.kind !== "pair") status("bays-status", `${e.message}. Go back and try again.`);
    }
  }

  // Check pairing up front, so the code screen comes first rather than after a search.
  call("/api/parcool/bays?lat=x").catch(() => { /* 400 when paired; showPairing() when not */ });
})();
