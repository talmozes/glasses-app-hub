// Bon App for the glasses: the household shopping list (tick as you shop) and recipes to cook from,
// one step at a time, and reading a restaurant menu with the glasses camera to find the dishes that
// suit Tal's Bon App food preferences. Data comes from bon-app.ai through our own /api/bonapp
// (src/ownapps.js).
(function () {
  const $ = (id) => document.getElementById(id);
  const views = ["pair-view", "home-view", "shop-view", "recipes-view", "recipe-view", "cook-view", "ings-view", "ask-view", "cam-view", "menu-view", "dish-view"];

  let current = "home-view";
  let home = null;        // {tonight: [{id,title,slot}], left}
  let items = null;       // shopping list
  let recipes = null;     // saved recipes for the current search
  let recipe = null;      // the open recipe
  let step = 0;
  let servings = null;    // how many the open recipe is being cooked for (null: as written)
  let shopTimer = null;

  // ---------- helpers ----------
  async function call(path, init) {
    let res;
    try {
      res = await fetch(`/api/bonapp/${path}`, { credentials: "same-origin", ...init });
    } catch {
      throw Object.assign(new Error("No connection"), { kind: "offline" });
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && data.pair) { showPairing(); throw Object.assign(new Error("pair"), { kind: "pair" }); }
    if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { kind: "http" });
    return data;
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
  const today = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const minutes = (m) => (m ? (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}` : `${m} min`) : "");

  // ---------- views and Back ----------
  // The glasses' Back button is browser Back, so every nested view gets a history entry.
  function show(id) {
    current = id;
    for (const v of views) $(v).hidden = v !== id || overlayOpen();
    clearInterval(shopTimer);
    if (COOK_VIEWS.has(id)) keepAwake(); else letSleep();
    if (id === "cook-view" || id === "ask-view") renderTimers();
    if (id !== "cam-view") stopCamera();
    if (id === "shop-view") shopTimer = setInterval(() => loadShopping(true), 30_000);
  }
  function go(id) {
    history.pushState({ view: id }, "");
    show(id);
  }
  window.addEventListener("popstate", (e) => {
    const id = (e.state && e.state.view) || "home-view";
    if (overlayOpen()) closeOverlay(false);
    if ((id === "recipe-view" || COOK_VIEWS.has(id)) && !recipe) { history.replaceState({ view: "home-view" }, ""); show("home-view"); loadHome(); Glasses.focusFirst(); return; }
    show(id);
    if (id === "home-view") { loadHome(); Glasses.focus($("shop-btn")); }
    if (id === "shop-view") { renderShopping(); Glasses.focusFirst(); }
    if (id === "recipes-view") { renderRecipes(); focusFirstIn("recipes-list") || Glasses.focus($("rq")); }
    if (id === "recipe-view") Glasses.focus($("cook-btn"));
    if (id === "cook-view") { renderStep(); Glasses.focus($("next-btn")); }
    if (id === "ask-view") Glasses.focus($("aq"));
    if (id === "cam-view") startCamera();
    if (id === "menu-view") { if (!menu && !reading) { history.replaceState({ view: "home-view" }, ""); show("home-view"); Glasses.focus($("menu-btn")); return; } focusMenu(); }
    if (id === "dish-view" && !dish) { history.back(); }
  });
  Glasses.onBack(() => {
    if (overlayOpen()) { closeOverlay(true); return true; }
    if (current === "home-view" || current === "pair-view") return false; // the glasses close the app
    history.back();
    return true;
  });
  function focusFirstIn(id) {
    const f = document.querySelector(`#${id} .focusable`);
    if (f) Glasses.focus(f);
    return !!f;
  }

  // ---------- 0. pairing ----------
  function showPairing() {
    if (current === "pair-view") return;
    history.replaceState({ view: "home-view" }, "");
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
      show("home-view");
      loadHome();
      Glasses.focus($("shop-btn"));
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

  // ---------- 1. home ----------
  async function loadHome() {
    try {
      home = await call(`home?date=${today()}`);
      status("home-status", "");
      $("shop-sub").textContent = home.left ? `${home.left} to get · by aisle` : "Nothing left to get";
      const t = home.tonight[0];
      $("recipes-sub").textContent = t ? `Today: ${t.title}` : "Your saved recipes";
      $("recipes-sub").dir = "auto";
    } catch (e) {
      if (e.kind !== "pair") status("home-status", `${e.message}.`);
    }
  }
  $("shop-btn").addEventListener("click", () => { go("shop-view"); renderShopping(); loadShopping(); });
  $("recipes-btn").addEventListener("click", () => { go("recipes-view"); loadRecipes(""); });

  // ---------- 2. shopping list ----------
  async function loadShopping(quiet) {
    if (!quiet && !items) status("shop-status", "Loading…");
    try {
      const data = await call("shopping");
      if (pendingTicks) return; // a tick is on its way; the next refresh picks it up
      const first = !items;
      items = data.items;
      if (current === "shop-view") {
        renderShopping(true);
        if (first || !$("shop-list").contains(document.activeElement)) focusFirstIn("shop-list");
      }
    } catch (e) {
      if (!quiet && e.kind !== "pair") status("shop-status", `${e.message}. Back, then try again.`);
    }
  }

  function renderShopping(keepFocus) {
    const list = $("shop-list");
    const focusedId = keepFocus && document.activeElement && document.activeElement.dataset.id;
    list.textContent = "";
    if (!items) return;
    const left = items.filter((i) => !i.checked);
    const done = items.filter((i) => i.checked);
    $("shop-title").textContent = `Shopping · ${left.length} left`;
    status("shop-status", items.length ? "" : "The list is empty.");
    // One heading per aisle, aisles in the order Bon App sorts them (its own aisle order first).
    const aisles = new Map();
    for (const i of left) {
      if (!aisles.has(i.aisle)) aisles.set(i.aisle, []);
      aisles.get(i.aisle).push(i);
    }
    for (const [aisle, rows] of aisles) {
      const h = el("p", "aisle", aisle); h.dir = "auto"; list.append(h);
      for (const i of rows) list.append(itemRow(i));
    }
    if (done.length) list.append(el("p", "aisle done", `In the trolley · ${done.length}`));
    for (const i of done) list.append(itemRow(i));
    if (focusedId) {
      const again = list.querySelector(`[data-id="${CSS.escape(focusedId)}"]`);
      if (again) again.focus({ preventScroll: true });
    }
  }

  function itemRow(i) {
    const b = el("button", `focusable item${i.checked ? " checked" : ""}`);
    b.dataset.id = String(i.id);
    const box = el("span", "box");
    if (i.checked) box.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true"><path d="M4 11 L9 16 L18 6" fill="none" stroke="#f2f6f8" stroke-width="3"/></svg>';
    const n = el("span", "name", i.name); n.dir = "auto";
    b.append(box, n, el("span", "amt", i.amount || ""));
    b.setAttribute("aria-pressed", String(i.checked));
    b.addEventListener("click", () => tickItem(i, b));
    return b;
  }

  // Optimistic: the row changes at once; if Bon App refuses, it goes back and says so.
  let pendingTicks = 0;
  async function tickItem(i, row) {
    const want = !i.checked;
    i.checked = want;
    const idx = [...$("shop-list").querySelectorAll(".item")].indexOf(row);
    renderShopping();
    // Keep focus where the pinch was: on the row that now sits in that place.
    const rows = $("shop-list").querySelectorAll(".item");
    if (rows.length) Glasses.focus(rows[Math.min(idx, rows.length - 1)]);
    pendingTicks++;
    try {
      await post("tick", { id: i.id, checked: want });
    } catch (e) {
      i.checked = !want;
      renderShopping(true);
      if (e.kind !== "pair") status("shop-status", `Not saved: ${e.message}`);
    } finally {
      pendingTicks--;
    }
  }

  // ---------- 3. recipes ----------
  let recipeSeq = 0;
  async function loadRecipes(q) {
    const seq = ++recipeSeq;
    status("recipes-status", "Loading…");
    $("recipes-list").textContent = "";
    try {
      const [data] = await Promise.all([call(`recipes${q ? `?q=${encodeURIComponent(q)}` : ""}`), home ? null : loadHome()]);
      if (seq !== recipeSeq) return;
      recipes = data.recipes;
      lastQuery = q;
      renderRecipes();
      if (current === "recipes-view") focusFirstIn("recipes-list") || Glasses.focus($("rq"));
    } catch (e) {
      if (seq === recipeSeq && e.kind !== "pair") status("recipes-status", `${e.message}. Back, then try again.`);
    }
  }
  let lastQuery = "";

  function recipeRow(r, mins) {
    const b = el("button", "focusable recipe");
    const n = el("span", "name", r.title); n.dir = "auto";
    b.append(n, el("span", "quiet", mins || ""));
    b.addEventListener("click", () => openRecipe(r.id));
    return b;
  }

  function renderRecipes() {
    const list = $("recipes-list");
    list.textContent = "";
    if (!recipes) return;
    const tonight = !lastQuery && home ? home.tonight : [];
    if (tonight.length) {
      list.append(el("p", "aisle", "On the plan today"));
      for (const t of tonight) list.append(recipeRow(t, t.slot));
      list.append(el("p", "aisle done", "Saved"));
    }
    const shown = recipes.filter((r) => !tonight.some((t) => t.id === r.id));
    for (const r of shown) list.append(recipeRow(r, minutes(r.minutes)));
    $("recipes-count").textContent = lastQuery ? `“${lastQuery}”` : `${recipes.length} saved`;
    status("recipes-status", shown.length || tonight.length ? "" : lastQuery ? "No recipe matches. Try other words." : "No saved recipes yet.");
  }
  $("rq").addEventListener("change", () => loadRecipes($("rq").value.trim()));
  $("rq").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); loadRecipes($("rq").value.trim()); } });

  // ---------- 4. one recipe ----------
  async function openRecipe(id) {
    go("recipe-view");
    if (!recipe || recipe.id !== id) servings = null;
    recipe = null;
    $("r-title").textContent = "";
    $("r-meta").textContent = "";
    $("r-ings").textContent = "";
    $("cook-btn").hidden = true;
    status("recipe-status", "Loading…");
    try {
      recipe = await call(`recipe?id=${id}`);
      if (current !== "recipe-view") return;
      status("recipe-status", "");
      renderRecipe();
      Glasses.focus($("cook-btn").hidden ? $("r-ings").querySelector(".focusable") : $("cook-btn"));
    } catch (e) {
      if (e.kind !== "pair") status("recipe-status", `${e.message}. Back, then try again.`);
    }
  }

  function fillIngredients(list) {
    list.textContent = "";
    for (const i of recipe.ingredients) {
      // Rows are focusable so the Neural Band can move down a long list.
      const row = el("div", "focusable ing");
      row.tabIndex = 0;
      const n = el("span", "", i.name); n.dir = "auto";
      row.append(n, el("span", "amt", Cook.scaledAmount(i, factor())));
      list.append(row);
    }
    if (!recipe.ingredients.length) list.append(el("p", "message", "No ingredients listed."));
  }

  function renderRecipe() {
    $("r-title").textContent = recipe.title;
    $("r-meta").textContent = minutes(recipe.minutes);
    if (recipe.servings > 0 && !servings) servings = recipe.servings;
    $("serv-row").hidden = !(recipe.servings > 0);
    renderServings();
    $("cook-btn").hidden = !recipe.steps.length;
    $("cook-sub").textContent = `${recipe.steps.length} step${recipe.steps.length === 1 ? "" : "s"}, one at a time`;
  }
  // ---------- 4b. servings: every amount scales to how many it is cooked for ----------
  const factor = () => (recipe && recipe.servings > 0 && servings ? servings / recipe.servings : 1);
  function renderServings() {
    const f = factor();
    $("serv-num").textContent = servings || "";
    $("serv-base").textContent = recipe.servings > 0 ? `recipe serves ${recipe.servings}` : "";
    const how = f === 2 ? "DOUBLED" : f === 0.5 ? "HALVED" : f !== 1 ? `FOR ${servings}` : "";
    $("r-count").textContent = `INGREDIENTS · ${recipe.ingredients.length}${how ? ` · ${how}` : ""}`;
    $("serv-minus").disabled = servings <= 1;
    $("serv-plus").disabled = servings >= 24;
    fillIngredients($("r-ings"));
  }
  function changeServings(by) {
    if (!recipe || !(recipe.servings > 0)) return;
    servings = Math.min(24, Math.max(1, (servings || recipe.servings) + by));
    renderServings();
    const btn = $(by > 0 ? "serv-plus" : "serv-minus");
    Glasses.focus(btn.disabled ? $(by > 0 ? "serv-minus" : "serv-plus") : btn);
  }
  $("serv-minus").addEventListener("click", () => changeServings(-1));
  $("serv-plus").addEventListener("click", () => changeServings(1));

  $("cook-btn").addEventListener("click", () => { step = 0; go("cook-view"); renderStep(); Glasses.focus($("next-btn")); });

  // ---------- 5. cook mode ----------
  function renderStep() {
    if (!recipe) return;
    const steps = recipe.steps;
    const s = steps[step];
    $("c-dish").textContent = factor() !== 1 ? `${recipe.title} · for ${servings}` : recipe.title;
    $("c-count").textContent = `Step ${step + 1} of ${steps.length}`;
    const dots = $("c-dots");
    dots.textContent = "";
    if (steps.length <= 24) for (let i = 0; i < steps.length; i++) dots.append(el("span", i <= step ? "on" : ""));
    $("c-head").hidden = !s.heading;
    $("c-head").textContent = s.heading || "";
    $("c-step").textContent = s.text;
    $("c-step").classList.toggle("long", s.text.length > 180);
    $("c-step").scrollTop = 0;
    $("prev-btn").disabled = step === 0;
    $("next-btn").textContent = step === steps.length - 1 ? "Done ✓" : "Next ›";
    renderTimerOffer();
    renderTimers();
  }
  function move(by) {
    if (!recipe) return;
    const next = step + by;
    if (next < 0) return;
    if (next >= recipe.steps.length) { history.back(); return; } // Done: back to the recipe
    step = next;
    renderStep();
  }
  $("next-btn").addEventListener("click", () => move(1));
  $("prev-btn").addEventListener("click", () => { move(-1); if (step === 0) Glasses.focus($("next-btn")); });
  $("ings-btn").addEventListener("click", () => {
    $("i-title").textContent = recipe.title;
    fillIngredients($("i-ings"));
    go("ings-view");
    Glasses.focusFirst();
  });
  // In cook mode a swipe left or right turns the page, whatever button has focus.
  document.addEventListener("keydown", (e) => {
    if (current !== "cook-view" || overlayOpen()) return;
    if (document.activeElement && document.activeElement.dataset.timer) return; // left/right between timer chips
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopImmediatePropagation();
      move(e.key === "ArrowRight" ? 1 : -1);
      Glasses.focus($("next-btn"));
    }
  }, true);


  // ---------- 5b. timers ----------
  // A step that names a time ("simmer for 10 minutes") offers a timer. Timers keep true time (an end
  // time, not a countdown), so they stay right when the glasses pause the app with the display off;
  // the alert waits for the display to come back. They live in localStorage so a reload keeps them.
  const TIMERS_KEY = "bonapp.timers.v1";
  let timers = load();
  let audio = null;
  let shown = null;      // the timer on the overlay
  let chimes = 0;
  function load() {
    try { const t = JSON.parse(localStorage.getItem(TIMERS_KEY) || "[]"); return Array.isArray(t) ? t : []; } catch { return []; }
  }
  function save() {
    try { localStorage.setItem(TIMERS_KEY, JSON.stringify(timers)); } catch { /* private mode: timers still run */ }
  }
  const left = (t) => Math.max(0, (t.endsAt - Date.now()) / 1000);
  const running = (t) => !t.done;
  const onStep = (t) => recipe && t.recipeId === recipe.id && t.step === step;

  // The first time in this step that has no timer running yet.
  function offerFor() {
    if (!recipe || !recipe.steps[step]) return null;
    const times = Cook.stepTimes(recipe.steps[step].text);
    for (let i = 0; i < times.length; i++) if (!timers.some((t) => onStep(t) && t.idx === i)) return { ...times[i], idx: i };
    return null;
  }
  function renderTimerOffer() {
    const o = offerFor();
    $("timer-btn").hidden = !o;
    if (!o) return;
    $("timer-name").textContent = `Start ${Cook.spoken(o.seconds)} timer`;
    $("timer-sub").textContent = o.label ? `“${o.label.toLowerCase()}”` : "";
  }
  $("timer-btn").addEventListener("click", () => {
    const o = offerFor();
    if (!o) return;
    wakeAudio();
    timers.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      recipeId: recipe.id, title: recipe.title, step, idx: o.idx,
      label: o.label || `Step ${step + 1}`, total: o.seconds, endsAt: Date.now() + o.seconds * 1000, done: false,
    });
    save();
    renderTimerOffer();
    renderTimers();
    Glasses.focus($("timer-btn").hidden ? $("next-btn") : $("timer-btn"));
  });

  // The strip on the cook screen: the two timers ending soonest (done ones first).
  function stripTimers() {
    return timers.slice().sort((a, b) => (b.done - a.done) || a.endsAt - b.endsAt).slice(0, 2);
  }
  function chipText(t) {
    return t.done ? "Done" : Cook.clock(left(t));
  }
  function renderTimers() {
    const box = $("c-timers");
    const list = stripTimers();
    box.hidden = !list.length;
    const ids = list.map((t) => t.id).join(",");
    if (box.dataset.ids !== ids) {
      const focused = document.activeElement && document.activeElement.dataset.timer;
      box.dataset.ids = ids;
      box.textContent = "";
      for (const t of list) {
        const chip = el("button", "focusable chip-t");
        chip.dataset.timer = t.id;
        const name = el("span", "t-label", t.label); name.dir = "auto";
        chip.append(name, el("span", "t-left"));
        chip.addEventListener("click", () => openOverlay(t.id));
        box.append(chip);
      }
      if (focused) {
        const again = box.querySelector(`[data-timer="${focused}"]`);
        Glasses.focus(again || $("next-btn"));
      }
    }
    for (const chip of box.children) {
      const t = timers.find((x) => x.id === chip.dataset.timer);
      if (!t) continue;
      chip.querySelector(".t-left").textContent = chipText(t);
      chip.classList.toggle("soon", !t.done && left(t) <= 60);
      chip.classList.toggle("done", t.done);
    }
    const first = timers.filter(running).sort((a, b) => a.endsAt - b.endsAt)[0];
    $("a-timer").textContent = first ? `${first.label} ${Cook.clock(left(first))}` : "";
  }

  function checkTimers() {
    let changed = false;
    for (const t of timers) if (!t.done && t.endsAt <= Date.now()) { t.done = true; changed = true; }
    if (changed) save();
    if (current === "cook-view" || current === "ask-view") renderTimers();
    if (overlayOpen()) renderOverlay();
    const due = timers.find((t) => t.done);
    if (due && (!overlayOpen() || !shown || !timers.find((t) => t.id === shown)?.done)) openOverlay(due.id);
  }
  setInterval(checkTimers, 1000);

  // ---------- the overlay: a timer that ended, or one picked from the strip ----------
  function overlayOpen() { return !$("t-overlay").hidden; }
  function openOverlay(id) {
    const wasOpen = overlayOpen();
    shown = id;
    $("t-overlay").hidden = false;
    $(current).hidden = true; // keep focus moves inside the overlay
    const t = timers.find((x) => x.id === id);
    if (t && t.done) { chimes = 0; chime(); }
    renderOverlay();
    if (!wasOpen || !document.activeElement || !$("t-overlay").contains(document.activeElement)) Glasses.focus($("t-ok"));
  }
  function renderOverlay() {
    const t = timers.find((x) => x.id === shown);
    if (!t) { closeOverlay(false); return; }
    $("t-overlay").classList.toggle("paused", !t.done);
    $("t-title").textContent = t.done ? `${t.label} timer done` : `${t.label} · ${Cook.clock(left(t))}`;
    const where = recipe && recipe.id === t.recipeId ? `step ${t.step + 1}` : t.title;
    $("t-sub").textContent = `${Cook.spoken(t.total)} timer, from ${where}`;
    const next = timers.filter((x) => x.id !== t.id && running(x)).sort((a, b) => a.endsAt - b.endsAt)[0];
    $("t-more").textContent = next ? `${next.label}: ${Cook.clock(left(next))} left` : "";
    $("t-ok").textContent = t.done ? "OK" : "Keep";
    $("t-alt").textContent = t.done ? "+2 min" : "Stop";
    const late = Math.floor((Date.now() - t.endsAt) / 1000);
    if (t.done && chimes < 6 && late > 0 && late % 8 === 0) chime();
  }
  // OK (or Back) on a finished timer clears it; on a running one it only closes the overlay.
  function closeOverlay(acknowledge) {
    const t = timers.find((x) => x.id === shown);
    if (acknowledge && t && t.done) { timers = timers.filter((x) => x !== t); save(); }
    shown = null;
    $("t-overlay").hidden = true;
    $(current).hidden = false;
    if (current === "cook-view") { renderTimerOffer(); renderTimers(); }
    const next = timers.find((x) => x.done);
    if (next) { openOverlay(next.id); return; }
    if (current === "cook-view") Glasses.focus($("next-btn"));
    else Glasses.focusFirst();
  }
  $("t-ok").addEventListener("click", () => closeOverlay(true));
  $("t-alt").addEventListener("click", () => {
    const t = timers.find((x) => x.id === shown);
    if (!t) return;
    if (t.done) { // +2 min
      t.done = false; t.total += 120; t.endsAt = Date.now() + 120_000;
    } else {      // Stop
      timers = timers.filter((x) => x !== t);
    }
    save();
    shown = null;
    closeOverlay(false);
  });

  // A short chime from the glasses' speakers. Sound needs a pinch first, so it is woken on Start.
  function wakeAudio() {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      if (audio.state === "suspended") audio.resume();
    } catch { audio = null; }
  }
  function chime() {
    if (!audio) return;
    chimes++;
    try {
      if (audio.state === "suspended") audio.resume();
      const now = audio.currentTime;
      for (let i = 0; i < 3; i++) {
        const o = audio.createOscillator(), g = audio.createGain();
        o.frequency.value = i === 2 ? 1175 : 880;
        g.gain.setValueAtTime(0.0001, now + i * 0.28);
        g.gain.exponentialRampToValueAtTime(0.4, now + i * 0.28 + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.28 + 0.24);
        o.connect(g).connect(audio.destination);
        o.start(now + i * 0.28);
        o.stop(now + i * 0.28 + 0.26);
      }
    } catch { /* no sound: the screen still shows it */ }
  }

  // Keep the display on while cooking, where the glasses allow it (Screen Wake Lock).
  const COOK_VIEWS = new Set(["cook-view", "ings-view", "ask-view"]);
  let wake = null;
  async function keepAwake() {
    if (wake || !navigator.wakeLock) return;
    try {
      wake = await navigator.wakeLock.request("screen");
      wake.addEventListener("release", () => { wake = null; });
    } catch { wake = null; }
  }
  function letSleep() {
    if (wake) { wake.release().catch(() => {}); wake = null; }
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    checkTimers();
    if (COOK_VIEWS.has(current)) keepAwake();
  });

  // ---------- 5c. ask about the step ----------
  let asked = { key: "", q: "", a: "" };
  let asking = false;
  $("ask-btn").addEventListener("click", () => {
    const key = `${recipe.id}:${step}`;
    if (asked.key !== key) { asked = { key, q: "", a: "" }; $("aq").value = ""; }
    $("a-head").textContent = `Ask · step ${step + 1}`;
    $("ask-back").textContent = `Back to step ${step + 1}`;
    showAnswer();
    go("ask-view");
    renderTimers();
    Glasses.focus($("aq"));
  });
  function showAnswer() {
    $("a-box").hidden = !asked.a;
    $("a-text").textContent = asked.a;
    $("a-text").classList.toggle("long", asked.a.length > 170);
    if (asked.a) status("ask-status", "");
  }
  async function askNow() {
    const q = $("aq").value.trim();
    if (!q || !recipe || (asking && q === asked.q)) return;
    asking = true;
    asked.q = q; asked.a = "";
    showAnswer();
    status("ask-status", "Thinking…");
    const key = asked.key;
    try {
      const r = await post("ask", { id: recipe.id, question: q, step: recipe.steps[step]?.text || "", servings: factor() !== 1 ? servings : undefined });
      if (asked.key !== key || asked.q !== q) return;
      asked.a = r.answer || "";
      showAnswer();
      if (!asked.a) status("ask-status", "No answer came back. Try asking another way.");
      if (current === "ask-view") Glasses.focus($("ask-back"));
    } catch (e) {
      if (e.kind !== "pair") status("ask-status", `${e.message}. Try again.`);
    } finally {
      asking = false;
    }
  }
  $("aq").addEventListener("change", askNow); // the glasses composer commits with change, not Enter
  $("aq").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); askNow(); } });
  $("ask-back").addEventListener("click", () => history.back());

  // ---------- 7-9. read a menu ----------
  // The glasses camera (getUserMedia, Developer Mode, up to 720×1280). Stills are a video frame drawn
  // to a canvas (ImageCapture.takePhoto doesn't work on the glasses). Asked for only from a pinch.
  const MAX_PAGES = 6; // overlapping shots of one big menu are fine: Bon App lists each dish once
  let stream = null;
  let pages = [];     // base64 JPEGs
  let menu = null;    // {cuisine, language, dishes}
  let dish = null;    // the open dish
  let reading = false;

  function stopCamera() {
    if (stream) for (const t of stream.getTracks()) t.stop();
    stream = null;
    $("cam-video").srcObject = null;
  }
  async function startCamera() {
    renderCam();
    if (stream) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      camProblem("These glasses don't offer the camera to web apps yet. Update the glasses and check Developer Mode.");
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 4096 } }, audio: false }); // the camera's largest size
      if (current !== "cam-view") { stopCamera(); return; }
      $("cam-video").srcObject = stream;
      await $("cam-video").play().catch(() => {});
      const v = $("cam-video");
      const size = () => { if (v.videoWidth) $("cam-size").textContent = `${v.videoWidth}×${v.videoHeight}`; };
      v.addEventListener("loadedmetadata", size, { once: true });
      size();
      status("cam-status", "");
      watchSize();
    } catch (e) {
      camProblem(e && e.name === "NotAllowedError"
        ? "Camera not allowed. Allow it for metappss.com in the Meta AI app, then try again."
        : "The camera didn't start. Back, then try again.");
    }
  }
  function camProblem(text) {
    status("cam-status", text);
    $("snap-btn").disabled = true;
    Glasses.focusFirst();
  }
  function renderCam() {
    const n = pages.length;
    $("cam-count").textContent = n ? `${n} of ${MAX_PAGES} snapped` : `Up to ${MAX_PAGES} shots`;
    $("snap-btn").disabled = n >= MAX_PAGES;
    $("snap-btn").textContent = n ? "Snap another" : "Pinch to snap";
    $("read-btn").hidden = !n;
    $("read-btn").textContent = `Read ${n} shot${n === 1 ? "" : "s"}`;
    $("cam-tip").textContent = n >= MAX_PAGES ? "That's the most. Pinch Read." : n ? "Snap the next part of the menu (overlap is fine), or Read." : "Get close: one part of the menu, a few lines filling the frame. Snap each part; overlap is fine.";
    $("cam-tip").classList.toggle("ok", !!n);
  }
  // How sharp a frame is: variance of a simple edge filter on a small grey copy. Text that is in
  // focus has strong edges; a frame blurred by head movement has weak ones.
  function sharpness(v) {
    const w = 320, h = Math.max(1, Math.round((v.videoHeight / v.videoWidth) * 320));
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(v, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h).data;
    const grey = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) grey[i] = d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11;
    let sum = 0, sum2 = 0, n = 0;
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const lap = 4 * grey[i] - grey[i - 1] - grey[i + 1] - grey[i - w] - grey[i + w];
      sum += lap; sum2 += lap * lap; n++;
    }
    return n ? sum2 / n - (sum / n) ** 2 : 0;
  }
  // How big the menu text is in the frame: the spacing between lines of text, in camera pixels.
  // Rows of a text block repeat at the line spacing, so the first strong repeat of the row-by-row
  // edge profile (autocorrelation) in the busiest ninth of the frame gives it. A whole A4 menu in
  // the 720×1280 camera has lines ~20 px apart (letters ~8 px), too small to read; close-ups of a
  // section, ~40 px, read well. Returns 0 when it finds no text.
  function textPitch(v) {
    const w = 360, h = Math.max(3, Math.round((v.videoHeight / v.videoWidth) * 360));
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(v, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h).data;
    const grey = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) grey[i] = d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11;
    let best = null, bestE = -1;
    for (let ty = 0; ty < 3; ty++) for (let tx = 0; tx < 3; tx++) {
      const y0 = Math.floor(ty * h / 3), y1 = Math.floor((ty + 1) * h / 3);
      const x0 = Math.floor(tx * w / 3), x1 = Math.floor((tx + 1) * w / 3);
      const prof = new Float32Array(y1 - y0);
      let e = 0;
      for (let y = y0; y < y1; y++) {
        let row = 0;
        for (let x = x0; x < x1 - 1; x++) { const gx = Math.abs(grey[y * w + x + 1] - grey[y * w + x]); if (gx >= 12) row += gx; }
        prof[y - y0] = row; e += row;
      }
      if (e > bestE) { bestE = e; best = prof; }
    }
    const n = best.length;
    if (bestE < n * 40) return 0; // hardly any edges: no text in view
    let mean = 0; for (const x of best) mean += x; mean /= n;
    const p = best.map((x) => x - mean);
    const ac = (l) => { let s = 0; for (let i = 0; i + l < n; i++) s += p[i] * p[i + l]; return s; };
    const a0 = ac(0) || 1;
    let prev = ac(2) / a0, cur = ac(3) / a0;
    for (let l = 3; l < n / 2; l++) {
      const next = ac(l + 1) / a0;
      if (cur >= prev && cur >= next && cur > 0.25) return l * v.videoWidth / w;
      prev = cur; cur = next;
    }
    return 0;
  }
  const PITCH_SMALL = 26, PITCH_OK = 34; // camera pixels between lines of text
  function sizeVerdict(px) { return !px ? "" : px < PITCH_SMALL ? "far" : px < PITCH_OK ? "closer" : "good"; }
  let sizeTimer = null;
  // While the camera is open, say twice a second whether the text is big enough, because the small
  // live view makes a whole menu look readable when the camera's pixels can't resolve it.
  function watchSize() {
    clearInterval(sizeTimer);
    sizeTimer = setInterval(() => {
      const v = $("cam-video");
      if (current !== "cam-view" || !stream || !v.videoWidth) { clearInterval(sizeTimer); sizeTimer = null; return; }
      if (snapping) return;
      showSize(sizeVerdict(textPitch(v)));
    }, 500);
  }
  function showSize(verdict) {
    const b = $("cam-text");
    b.hidden = !verdict;
    b.className = `cam-text ${verdict}`;
    b.textContent = verdict === "far" ? "Text too small: move closer" : verdict === "closer" ? "A little closer" : verdict === "good" ? "Text size good" : "";
  }

  function frameJpeg(v) {
    const scale = Math.min(1, 2048 / Math.max(v.videoWidth, v.videoHeight));
    const c = document.createElement("canvas");
    c.width = Math.round(v.videoWidth * scale);
    c.height = Math.round(v.videoHeight * scale);
    c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.92).split(",")[1];
  }
  let snapping = false;
  // A pinch takes 5 frames over about half a second and keeps the sharpest, because a pinch moves
  // the head a little and small menu text blurs easily.
  async function snap() {
    const v = $("cam-video");
    if (!stream || !v.videoWidth) { status("cam-status", "The camera isn't ready yet."); return; }
    if (snapping || pages.length >= MAX_PAGES) return;
    snapping = true;
    $("snap-btn").textContent = "Hold still…";
    let best = null, bestScore = -1;
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, i === 0 ? 150 : 100));
      const score = sharpness(v);
      if (score > bestScore) { bestScore = score; best = frameJpeg(v); }
    }
    snapping = false;
    if (current !== "cam-view" || !best) return;
    const verdict = sizeVerdict(textPitch(v));
    pages.push(best);
    renderCam();
    if (verdict === "far") status("cam-status", "That shot's text is too small to read well. Move closer so a few lines fill the frame, and snap again.");
    else status("cam-status", "");
    Glasses.focus(pages.length >= MAX_PAGES ? $("read-btn") : $("snap-btn"));
  }
  $("snap-btn").addEventListener("click", snap);
  $("read-btn").addEventListener("click", readMenu);
  $("menu-btn").addEventListener("click", () => {
    pages = [];
    $("snap-btn").disabled = false;
    status("cam-status", "");
    go("cam-view");
    startCamera();
    Glasses.focus($("snap-btn"));
  });

  async function readMenu() {
    if (!pages.length || reading) return;
    reading = true;
    const sent = pages;
    pages = [];
    stopCamera();
    // The camera view is replaced, so Back from the dishes goes home, not to a stopped camera.
    history.replaceState({ view: "menu-view" }, "");
    show("menu-view");
    menu = null;
    dish = null;
    $("menu-list").textContent = "";
    $("menu-title").textContent = "Reading the menu…";
    $("menu-meta").textContent = `${sent.length} shot${sent.length === 1 ? "" : "s"}`;
    status("menu-status", "Checking each dish against your Bon App likes, dislikes and allergies. This takes up to a minute.");
    try {
      menu = await post("menu", { images: sent });
      if (current === "menu-view") { renderMenu(); focusMenu(); }
    } catch (e) {
      if (e.kind !== "pair") {
        $("menu-title").textContent = "Couldn't read it";
        status("menu-status", `${e.message}. Back, then snap the menu again, a little closer.`);
      }
    } finally {
      reading = false;
    }
  }

  const photoUrl = (d) => `/api/bonapp/photo?q=${encodeURIComponent(d.photo)}`;
  function thumb(d) {
    const box = el("span", "thumb", (d.english || d.name).trim().charAt(0).toUpperCase());
    if (d.photo) {
      const img = new Image();
      img.alt = "";
      img.onload = () => { box.textContent = ""; box.append(img); };
      img.src = photoUrl(d);
    }
    return box;
  }
  function dishRow(d) {
    const b = el("button", `focusable dishrow ${d.verdict}`);
    const t = el("span", "dtext");
    const top = el("span", "dtop");
    const n = el("span", "dname", d.name); n.dir = "auto";
    top.append(n, el("span", "dprice", d.price || ""));
    t.append(top);
    // What it is, in one line of plain English, whatever language the menu is in.
    t.append(el("span", "dline", d.line || d.english));
    t.append(el("span", `dwhy ${d.verdict}`, d.reason));
    b.append(thumb(d), t);
    b.addEventListener("click", () => openDish(d));
    return b;
  }
  function renderMenu() {
    const list = $("menu-list");
    list.textContent = "";
    // Only what he can eat: Bon App's "skip" dishes are counted by the Worker, never listed.
    const by = { like: [], ask: [] };
    for (const d of menu.dishes) if (by[d.verdict]) by[d.verdict].push(d);
    const can = by.like.length + by.ask.length;
    $("menu-title").textContent = can ? `${can} dish${can === 1 ? "" : "es"} for you` : "Nothing for you yet";
    $("menu-meta").textContent = `of ${menu.read} read`;
    const blurry = menu.unreadable ? `${menu.unreadable} more line${menu.unreadable === 1 ? " was" : "s were"} too blurry to read. Snap closer to get ${menu.unreadable === 1 ? "it" : "them"} too.` : "";
    status("menu-status", !menu.read ? "Nothing could be read clearly. Back, then snap again closer, holding still." : !can ? `None of the ${menu.read} dishes read suits you. ${blurry}` : "");
    if (can && blurry) list.append(el("p", "blurry", blurry));
    const sections = [["like", "YOU'LL LIKE"], ["ask", "MAYBE: ASK FIRST"]];
    for (const [k, label] of sections) {
      if (!by[k].length) continue;
      list.append(el("p", `sec ${k}`, `${label} · ${by[k].length}`));
      for (const d of by[k]) list.append(dishRow(d));
    }
  }
  function focusMenu() {
    if (menu) renderMenu();
    // Back from a dish lands on that dish again.
    const rows = [...$("menu-list").querySelectorAll(".dishrow")];
    const again = dish && menu ? rows[menu.dishes.filter((d) => d.verdict === "like").concat(menu.dishes.filter((d) => d.verdict === "ask")).indexOf(dish)] : null;
    if (again) Glasses.focus(again); else focusFirstIn("menu-list");
  }

  function openDish(d) {
    dish = d;
    $("d-name").textContent = d.name;
    $("d-price").textContent = d.price || "";
    const plain = (x) => x.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
    $("d-english").hidden = !d.english || plain(d.english) === plain(d.name);
    $("d-english").textContent = d.english;
    $("d-explain").textContent = d.explanation || d.line;
    $("d-why").className = `focusable box-card ${d.verdict}`;
    $("d-why-label").textContent = { like: "WHY IT SUITS YOU", ask: "ASK FIRST" }[d.verdict] || "NOTE";
    $("d-reason").textContent = d.reason;
    $("d-usual").hidden = !d.usually.length;
    $("d-ings").textContent = d.usually.join(", ");
    $("d-photo-box").hidden = true;
    const img = $("d-photo");
    img.onload = () => { if (dish === d) $("d-photo-box").hidden = false; };
    img.onerror = () => { $("d-photo-box").hidden = true; };
    img.removeAttribute("src");
    if (d.photo) img.src = photoUrl(d);
    go("dish-view");
    $("dish-body").scrollTop = 0;
    Glasses.focus($("d-why"));
  }

  // ---------- start ----------
  if (Glasses.cameFromThisSite()) {
    $("to-hub").hidden = false;
    $("to-hub").addEventListener("click", () => history.back());
  }
  history.replaceState({ view: "home-view" }, "");
  show("home-view");
  loadHome();
})();
