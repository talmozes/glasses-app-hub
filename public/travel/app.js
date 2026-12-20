// Travel copilot for the glasses: the next flight from Tal's mail with live gate, delay and boarding,
// and a full-screen alert when something changes. Data comes from /api/travel (src/travel.js).
(function () {
  const $ = (id) => document.getElementById(id);
  const views = ["pair-view", "flight-view", "alert-view", "details-view", "trips-view", "lounges-view", "lounge-view"];
  const REFRESH = 60_000;
  const BOARD_BEFORE = 40; // minutes before departure, when the email gives no boarding time

  let current = "flight-view";
  let data = null;      // last /now answer
  let shown = null;     // the trip on the flight screen (with .live)
  let picked = null;    // id of a trip picked from Trips, else null (= the next flight)
  let timer = null;
  let loading = false;
  let firstFocusDone = false;

  // ---------- helpers ----------
  async function call(path, init) {
    let res;
    try {
      res = await fetch(`/api/travel/${path}`, { credentials: "same-origin", ...init });
    } catch {
      throw Object.assign(new Error("No connection"), { kind: "offline" });
    }
    const body = await res.json().catch(() => ({}));
    if (res.status === 401 && body.pair) { showPairing(); throw Object.assign(new Error("pair"), { kind: "pair" }); }
    if (!res.ok) throw Object.assign(new Error(body.error || `HTTP ${res.status}`), { kind: "http" });
    return body;
  }
  const post = (path, body) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  function status(id, text) {
    $(id).hidden = !text;
    $(id).textContent = text || "";
  }
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
  };

  // Wall-clock time at the airport: "15:05".
  function clock(iso, tz) {
    if (!iso) return "";
    try {
      return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: tz || undefined }).format(new Date(iso));
    } catch {
      return new Date(iso).toTimeString().slice(0, 5);
    }
  }
  const toMin = (hm) => { const m = /^(\d{2}):(\d{2})$/.exec(hm || ""); return m ? +m[1] * 60 + +m[2] : null; };
  const fromMin = (n) => { const x = ((n % 1440) + 1440) % 1440; return `${String(Math.floor(x / 60)).padStart(2, "0")}:${String(x % 60).padStart(2, "0")}`; };
  const hours = (m) => (m ? (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}` : `${m} min`) : "");
  const flightName = (f) => f.replace(/^([A-Z0-9]{2})(\d)/, "$1 $2");

  function dayWord(dateStr) {
    const d = new Date(`${dateStr}T12:00:00`);
    const t = new Date(); t.setHours(12, 0, 0, 0);
    const days = Math.round((d - t) / 86400000);
    if (days === 0) return "Today";
    if (days === 1) return "Tomorrow";
    if (days === -1) return "Yesterday";
    return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  }

  // Everything the flight screen shows, worked out from the trip and its live status.
  function facts(t) {
    const L = t.live && !t.live.off ? t.live : null;
    const tzFrom = L && L.from.tz;
    const depIso = L ? (L.out.actual || L.out.est || L.out.sched) : null;
    const depAt = depIso ? Date.parse(depIso) : (t.departAt || null);
    const dep = depIso ? clock(depIso, tzFrom) : t.time;
    const delay = L ? L.delay : 0;
    let board = t.boarding, boardEst = false;
    if (board && delay >= 10) { board = fromMin(toMin(board) + delay); boardEst = true; }
    if (!board && dep) { board = fromMin(toMin(dep) - BOARD_BEFORE); boardEst = true; }
    let boardAt = null;
    if (board && depAt && dep) {
      let diff = toMin(dep) - toMin(board);
      if (diff < -720) diff += 1440;
      boardAt = depAt - diff * 60000;
    }
    let pill = null;
    if (t.cancelled || (L && L.cancelled)) pill = ["bad", "Cancelled"];
    else if (L && L.diverted) pill = ["bad", "Diverted"];
    else if (L && L.out.actual) pill = ["ok", "Departed"];
    else if (L && delay >= 5) pill = ["warn", `Delayed ${delay} min`];
    else if (L) pill = ["ok", "On time"];
    return {
      L, dep, depAt, board, boardEst, boardAt, pill, delay,
      gate: (L && L.gate) || t.gate || "",
      terminal: (L && L.terminal) || t.terminal || "",
      from: (L && L.from.code) || t.from || "",
      to: (L && L.to.code) || t.to || "",
      fromCity: (L && L.from.city) || t.fromCity || t.fromName || "",
      toCity: (L && L.to.city) || t.toCity || t.toName || "",
      duration: (L && L.duration) || t.duration || 0,
      lands: L ? clock(L.in.actual || L.in.est || L.in.sched, L.to.tz) : (t.arriveTime || ""),
    };
  }

  // ---------- views and Back ----------
  // The glasses' Back button is browser Back, so every nested view gets a history entry.
  function show(id) {
    current = id;
    for (const v of views) $(v).hidden = v !== id;
  }
  function go(id, extra) {
    history.pushState({ view: id, ...extra }, "");
    show(id);
  }
  window.addEventListener("popstate", (e) => {
    const st = e.state || {};
    const id = st.view || "flight-view";
    if (id === "flight-view") {
      picked = st.picked || null;
      show("flight-view");
      if (picked && shown && shown.id === picked) renderFlight(); else refresh();
      Glasses.focusFirst();
      return;
    }
    if (id === "alert-view") { history.back(); return; } // an alert is seen once
    show(id);
    if (id === "details-view") { renderDetails(); Glasses.focus($("d-back")); }
    if (id === "trips-view") { renderTrips(); Glasses.focusFirst(); }
    if (id === "lounges-view") { renderLounges(); Glasses.focusFirst(); }
    if (id === "lounge-view") { if (openLounge) renderLounge(openLounge); else history.back(); }
  });
  Glasses.onBack(() => {
    if ((current === "flight-view" && !picked) || current === "pair-view") return false; // the glasses close the app
    history.back();
    return true;
  });

  // ---------- 0. pairing ----------
  function showPairing() {
    if (current === "pair-view") return;
    history.replaceState({ view: "flight-view" }, "");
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
      await post("pair", { code: text });
      $("pair-code").value = "";
      show("flight-view");
      refresh();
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

  // ---------- 1. the flight ----------
  async function refresh(rescan) {
    if (loading) return;
    loading = true;
    try {
      if (picked) {
        const r = await call(`flight?id=${encodeURIComponent(picked)}`);
        shown = r.trip;
      } else {
        data = await call(`now${rescan ? "?rescan=1" : ""}`);
        shown = data.next;
      }
      renderFlight();
      if (!picked && shown) checkChanges(shown);
    } catch (e) {
      if (e.kind !== "pair") {
        if (shown) { renderFlight(); $("f-when").textContent = `${e.message} · showing last update`; }
        else showEmpty(`${e.message}.`);
      }
    } finally {
      loading = false;
    }
  }

  function showEmpty(text) {
    $("f-body").hidden = true;
    $("f-cells").hidden = true;
    $("f-pill").hidden = true;
    $("details-btn").hidden = true;
    $("lounges-btn").hidden = true;
    $("rescan-btn").hidden = false;
    $("f-when").textContent = "Travel";
    status("f-status", text);
    if (!document.activeElement || !document.activeElement.classList.contains("focusable") || document.activeElement.hidden) Glasses.focus($("trips-btn"));
  }

  function renderFlight() {
    const t = shown;
    if (!t) {
      const why = data && data.noMail ? "Connect your Google accounts on metappss.com/mail-setup first." :
        "No upcoming flights in your mail. Add one by hand on metappss.com/travel-setup.";
      showEmpty(why);
      return;
    }
    const f = facts(t);
    status("f-status", "");
    $("f-body").hidden = false;
    $("f-cells").hidden = false;
    $("details-btn").hidden = false;
    $("lounges-btn").hidden = !(t.from || (t.live && t.live.from && t.live.from.code));
    $("rescan-btn").hidden = true;
    const a = document.activeElement;
    if (current === "flight-view" && (!a || a === document.body || a.hidden || a.id === "rescan-btn" || !firstFocusDone)) { Glasses.focus($("details-btn")); firstFocusDone = true; }
    $("f-when").textContent = `${dayWord(t.date)}${f.dep ? ` · ${f.dep}` : ""}${t.live && t.live.stale ? " · offline" : ""}`;
    const pill = $("f-pill");
    if (f.pill) { pill.hidden = false; pill.className = `pill-s ${f.pill[0]}`; pill.textContent = f.pill[1]; }
    else if (t.live && t.live.off) { pill.hidden = false; pill.className = "pill-s"; pill.textContent = /2 days/.test(t.live.off) ? "Live 2 days before" : "No live status"; }
    else pill.hidden = true;
    $("f-flight").textContent = flightName(t.flight);
    $("f-route").textContent = [f.fromCity && f.from ? `${f.fromCity} ${f.from}` : f.from, f.toCity && f.to ? `${f.toCity} ${f.to}` : f.to].filter(Boolean).join(" → ") || t.airline || "";
    $("f-meta").textContent = [f.duration ? `${hours(f.duration)} flight` : "", f.lands ? `lands ${f.lands}` : ""].filter(Boolean).join(" · ");
    $("f-meta").hidden = !$("f-meta").textContent;
    $("f-gate-l").textContent = f.terminal ? `Gate · T${f.terminal.replace(/^T/i, "")}` : "Gate";
    $("f-gate").textContent = f.gate || "–";
    $("f-seat").textContent = t.seat || "–";
    $("f-board").textContent = f.board || "–";
    $("f-board").classList.toggle("est", !!f.board && f.boardEst);
    $("f-dep").textContent = f.dep || "–";
    $("f-dep-l").textContent = f.L && f.L.out.actual ? "Departed" : "Departs";
    let inText = "";
    if (f.boardAt) {
      const m = Math.round((f.boardAt - Date.now()) / 60000);
      if (m > 0 && m <= 180) inText = m >= 60 ? `in ${Math.floor(m / 60)} h ${m % 60} min` : `in ${m} min`;
      else if (m <= 0 && m > -40 && !(f.L && f.L.out.actual)) inText = "boarding now";
    }
    $("f-board-in").textContent = inText;
    $("f-board-in").hidden = !inText;
    const seen = store.get(`travel:seen:${t.id}`);
    $("f-gate").parentElement.classList.toggle("changed", !!(seen && seen.gateChangedAt && Date.now() - seen.gateChangedAt < 30 * 60000));
  }

  // ---------- 2. alerts ----------
  // Compares with what this screen saw last time; the first look only remembers.
  function checkChanges(t) {
    const f = facts(t);
    if (!f.L && !t.cancelled) return;
    const key = `travel:seen:${t.id}`;
    const prev = store.get(key);
    const now = { gate: f.gate, cancelled: !!(t.cancelled || (f.L && f.L.cancelled)), delay: f.delay, boarded: prev ? prev.boarded : false, gateChangedAt: prev ? prev.gateChangedAt : 0 };
    let alert = null;
    if (prev) {
      if (now.cancelled && !prev.cancelled) alert = { kind: "bad", head: "Flight cancelled", big: flightName(t.flight), sub: "Check the airline's app or desk" };
      else if (prev.gate && f.gate && prev.gate !== f.gate) { alert = { kind: "warn", head: "Gate changed", big: `${prev.gate} → ${f.gate}`, sub: [f.terminal ? `Terminal ${f.terminal}` : "", f.dep ? `departs ${f.dep}` : ""].filter(Boolean).join(" · ") }; now.gateChangedAt = Date.now(); }
      else if (f.delay - (prev.delay || 0) >= 15) alert = { kind: "warn", head: `Delayed ${f.delay} min`, big: f.dep, sub: "New departure time" };
    }
    if (!alert && !now.boarded && f.boardAt && Date.now() >= f.boardAt && Date.now() - f.boardAt < 40 * 60000 && !now.cancelled) {
      alert = { kind: "ok", head: "Boarding now", big: f.gate ? `Gate ${f.gate}` : flightName(t.flight), sub: t.seat ? `Seat ${t.seat}` : "" };
      now.boarded = true;
    }
    store.set(key, now);
    if (alert && current === "flight-view") showAlert(t, f, alert);
  }

  function showAlert(t, f, a) {
    $("a-flight").textContent = `${flightName(t.flight)}${f.from && f.to ? ` · ${f.from} → ${f.to}` : ""}`;
    const pill = $("a-pill");
    pill.hidden = !f.pill;
    if (f.pill) { pill.className = `pill-s ${f.pill[0]}`; pill.textContent = f.pill[1]; }
    $("a-head").textContent = a.head;
    $("a-big").textContent = a.big;
    $("a-sub").textContent = a.sub || "";
    document.querySelector(".alert").className = `alert ${a.kind}`;
    go("alert-view");
    Glasses.focus($("alert-ok"));
  }
  $("alert-ok").addEventListener("click", () => history.back());

  // ---------- 3. details ----------
  function renderDetails() {
    const t = shown;
    if (!t) return;
    const f = facts(t);
    $("d-title").textContent = `${flightName(t.flight)} details`;
    const L = f.L;
    $("d-updated").textContent = L ? `Updated ${Math.max(0, Math.round((Date.now() - L.at) / 60000))} min ago` : "";
    const lands = L ? clock(L.in.actual || L.in.est || L.in.sched, L.to.tz) : t.arriveTime;
    const rows = [
      ["Status", L ? (L.status || "Scheduled") : (t.live && t.live.off) || ""],
      ["Booking", t.pnr],
      ["Airline", t.airline],
      ["Cabin", t.cabin],
      ["Group", t.group],
      ["Aircraft", L && L.aircraft],
      ["Route", [f.fromCity ? `${f.fromCity} ${f.from}` : f.from, f.toCity ? `${f.toCity} ${f.to}` : f.to].filter(Boolean).join(" → ")],
      ["Flight time", hours(f.duration)],
      ["Lands", lands ? `${lands} local${L && L.terminalArr ? ` · T${L.terminalArr}` : ""}` : ""],
      ["Bags", L && L.baggage ? `Belt ${L.baggage}` : ""],
      ["Found in", t.found === "added by hand" ? "Added by hand" : (t.subject || t.found)],
    ].filter((r) => r[1]);
    const dl = $("d-list");
    dl.replaceChildren();
    for (const [k, v] of rows) { dl.append(el("dt", null, k)); const dd = el("dd", null, v); dd.dir = "auto"; dl.append(dd); }
  }
  $("details-btn").addEventListener("click", () => { go("details-view"); renderDetails(); Glasses.focus($("d-back")); });
  $("d-back").addEventListener("click", () => history.back());
  $("d-refresh").addEventListener("click", async () => { await refresh(); renderDetails(); });

  // ---------- 4. trips ----------
  function renderTrips() {
    const list = $("t-list");
    list.replaceChildren();
    const trips = (data && data.trips) || [];
    status("t-status", trips.length ? "" : "No upcoming flights found. Add one on metappss.com/travel-setup.");
    for (const t of trips) {
      const b = el("button", "focusable trip");
      b.append(el("b", null, `${flightName(t.flight)}${t.from && t.to ? ` · ${t.from} → ${t.to}` : ""}`));
      b.append(el("span", null, `${dayWord(t.date)}${t.time ? ` ${t.time}` : ""}${t.duration ? ` · ${hours(t.duration)}` : ""} · ${t.seat ? `seat ${t.seat}` : "seat not assigned yet"}`));
      b.addEventListener("click", () => openTrip(t));
      list.append(b);
    }
  }
  function openTrip(t) {
    const isNext = data && data.next && data.next.id === t.id;
    picked = isNext ? null : t.id;
    shown = isNext ? data.next : { ...t, live: null };
    go("flight-view", { picked });
    renderFlight();
    Glasses.focus($("details-btn"));
    if (picked) refresh();
  }
  $("trips-btn").addEventListener("click", () => { go("trips-view"); renderTrips(); Glasses.focusFirst(); });
  async function rescan(btn) {
    const was = btn.textContent;
    btn.textContent = "Checking…";
    const keep = picked;
    picked = null;
    await refresh(true);
    picked = keep;
    btn.textContent = was;
    if (current === "trips-view") renderTrips();
  }
  $("t-rescan").addEventListener("click", () => rescan($("t-rescan")));
  $("rescan-btn").addEventListener("click", () => rescan($("rescan-btn")));

  // ---------- 5. lounges ----------
  // Location comes from the phone, asked for only from this pinch; it just sorts by walk time and puts
  // you on the map. The terminal comes from the flight.
  let lounges = null;     // last /lounges answer
  let openLounge = null;
  let here = null;
  function locate() {
    return new Promise((resolve) => {
      if (!navigator.geolocation) return resolve(null);
      navigator.geolocation.getCurrentPosition(
        (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude }),
        () => resolve(null),
        { enableHighAccuracy: true, timeout: 6000, maximumAge: 60000 });
    });
  }
  async function loadLounges() {
    const t = shown;
    lounges = null;
    $("l-list").replaceChildren();
    $("l-title").textContent = "Lounges";
    $("l-where").textContent = "";
    status("l-status", "Finding lounges…");
    here = await locate();
    try {
      const q = new URLSearchParams({ id: t.id });
      if (here) q.set("near", `${here.lat.toFixed(5)},${here.lng.toFixed(5)}`);
      lounges = await call(`lounges?${q}`);
      if (current === "lounges-view") { renderLounges(); Glasses.focusFirst(); }
    } catch (e) {
      if (e.kind !== "pair") status("l-status", `${e.message}.`);
    }
  }
  function renderLounges() {
    if (!lounges) return;
    const d = lounges;
    $("l-title").textContent = d.terminal ? `Lounges · T${String(d.terminal).replace(/^T/i, "")}` : "Lounges";
    $("l-where").textContent = d.city ? `${d.city} ${d.airport}` : d.airport;
    const list = $("l-list");
    list.replaceChildren();
    status("l-status", d.lounges.length ? "" : `No lounges found${d.terminal ? ` in terminal ${d.terminal}` : ""} on Google.`);
    for (const l of d.lounges) {
      const b = el("button", `focusable lounge${l.open === false ? " closed" : ""}`);
      const top = el("span", "l-top");
      top.append(el("b", null, l.name), el("span", `tag ${l.entry.kind}`, l.entry.tag));
      const sub = [l.terminal && !d.terminal ? `T${l.terminal}` : "", l.walk ? `~${l.walk} min walk` : "", l.hours].filter(Boolean).join(" · ");
      b.append(top, el("span", "l-sub", sub || l.address));
      b.addEventListener("click", () => { openLounge = l; go("lounge-view"); renderLounge(l); });
      list.append(b);
    }
  }
  function renderLounge(l) {
    $("g-name").textContent = l.name;
    $("g-walk").textContent = l.walk ? `~${l.walk} min · ${l.dist} m` : "";
    const q = new URLSearchParams({ w: "544", h: "300", to: `${l.lat},${l.lng}` });
    if (here && l.walk) q.set("from", `${here.lat},${here.lng}`);
    else { q.set("center", `${l.lat},${l.lng}`); q.set("zoom", "18"); }
    $("g-map").src = `/api/maps/map?${q}`;
    $("g-entry").className = `tag ${l.entry.kind}`;
    $("g-entry").textContent = l.entry.tag;
    $("g-hours").textContent = l.hours || "";
    $("g-text").textContent = [l.address, l.about].filter(Boolean).join(". ");
    Glasses.focus($("g-back"));
  }
  $("lounges-btn").addEventListener("click", () => { go("lounges-view"); loadLounges(); });
  $("g-back").addEventListener("click", () => history.back());
  $("g-flight").addEventListener("click", () => history.go(-2));

  // Hub button only when opened from the hub; opened on its own, Back closes the app.
  if (Glasses.cameFromThisSite()) {
    $("to-hub").hidden = false;
    $("to-hub").addEventListener("click", () => { location.href = "/"; });
  }

  // ---------- start ----------
  history.replaceState({ view: "flight-view" }, "");
  refresh();
  timer = setInterval(() => { if (current === "flight-view" && !document.hidden) refresh(); }, REFRESH);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && current === "flight-view") refresh(); });
})();
