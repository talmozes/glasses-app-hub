// Food log for the glasses: snap a plate and it's read and logged straight away (Bon App's Claude
// vision, nutrients from USDA tables when connected), with what's left of Tal's daily targets from
// his Bon App profile. Everything else is optional: details by voice, the Bon App recipe he cooked
// and how many people it fed, a leftovers snap, portion fixes, quick add without a photo.
// Data: our own /api/food (src/food.js). Photos are never stored.
(function () {
  const $ = (id) => document.getElementById(id);
  const views = ["today-view", "cam-view", "meal-view", "details-view", "recipe-view", "vit-view", "day-view", "quick-view"];
  const SLOTS = [["breakfast", "BREAKFAST"], ["lunch", "LUNCH"], ["snack", "SNACKS"], ["dinner", "DINNER"]];
  const MACROS = [["protein_g", "Protein", "--protein"], ["carbs_g", "Carbs", "--carbs"], ["fat_g", "Fat", "--fat"], ["fibre_g", "Fibre", "--fibre"]];
  const VITS = [["iron_mg", "Iron", "mg"], ["folate_ug", "Folate", "µg"], ["vit_c_mg", "Vitamin C", "mg"], ["calcium_mg", "Calcium", "mg"], ["magnesium_mg", "Magnesium", "mg"], ["potassium_mg", "Potassium", "mg"], ["zinc_mg", "Zinc", "mg"], ["vit_b12_ug", "Vitamin B12", "µg"], ["vit_d_ug", "Vitamin D", "µg"], ["vit_a_ug", "Vitamin A", "µg"], ["sodium_mg", "Sodium", "mg"]];

  let current = "today-view";
  let today = null;     // GET today
  let meal = null;      // the open meal {date, ...publicMeal}
  let mealInfo = null;  // {left, targets, headsUp} after the last change
  let dayDate = null;   // the date the day view shows
  let dayData = null;

  // ---------- helpers ----------
  async function call(path, init) {
    let res;
    try {
      res = await fetch(`/api/food/${path}`, { credentials: "same-origin", ...init });
    } catch {
      throw Object.assign(new Error("No connection"), { kind: "offline" });
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && data.pair) throw Object.assign(new Error("Pair these glasses first: open metappss.com/pair on your laptop"), { kind: "pair" });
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
  const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const hour = () => new Date().getHours();
  const fmt = (n) => Math.round(n).toLocaleString("en-GB");
  const g1 = (n) => (n >= 10 ? String(Math.round(n)) : String(Math.round(n * 10) / 10));
  const prettyDate = (date) => new Date(`${date}T12:00:00`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  const timeOf = (iso) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const fraction = (n) => {
    const whole = Math.floor(n), rest = n - whole;
    const f = [[0, ""], [0.25, "¼"], [1 / 3, "⅓"], [0.5, "½"], [2 / 3, "⅔"], [0.75, "¾"], [1, ""]].reduce((a, b) => (Math.abs(b[0] - rest) < Math.abs(a[0] - rest) ? b : a));
    const w = f[0] === 1 ? whole + 1 : whole;
    return `${w || (f[1] ? "" : "0")}${f[1]}`;
  };

  // ---------- views and Back ----------
  // The glasses' Back button is browser Back, so every nested view gets a history entry.
  function show(id) {
    current = id;
    for (const v of views) $(v).hidden = v !== id;
    if (id !== "cam-view") stopCamera();
  }
  function go(id) {
    history.pushState({ view: id }, "");
    show(id);
  }
  window.addEventListener("popstate", (e) => {
    const id = (e.state && e.state.view) || "today-view";
    const needsMeal = ["meal-view", "details-view", "recipe-view"].includes(id) && !meal && !(id === "recipe-view" && recipeMode === "add");
    if (needsMeal) { history.replaceState({ view: "today-view" }, ""); show("today-view"); loadToday(); Glasses.focusFirst(); return; }
    show(id);
    if (id === "today-view") { loadToday(); Glasses.focus($("snap-btn")); }
    if (id === "meal-view") { renderMeal(); focusMeal(); }
    if (id === "day-view") { loadDay(dayDate || localDate()); }
    if (id === "quick-view") { renderQuick(); }
    if (id === "cam-view") startCamera();
    if (id === "vit-view") renderVits();
  });
  Glasses.onBack(() => {
    if (current === "today-view") return false; // the glasses close the app
    history.back();
    return true;
  });
  function focusFirstIn(id) {
    const f = document.querySelector(`#${id} .focusable:not([disabled])`);
    if (f) Glasses.focus(f);
    return !!f;
  }

  // ---------- 1. left today ----------
  async function loadToday() {
    const date = localDate();
    $("t-date").textContent = prettyDate(date);
    try {
      today = await call(`today?date=${date}&hour=${hour()}`);
      status("t-status", "");
      renderToday();
    } catch (e) {
      status("t-status", e.message);
    }
  }
  function renderToday() {
    const t = today.targets || {}, tot = today.totals || {};
    const kLeft = Math.round((t.kcal || 0) - (tot.kcal || 0));
    $("t-kcal").textContent = fmt(Math.abs(kLeft));
    $("t-kcal").classList.toggle("over", kLeft < 0);
    $("t-kcal-of").textContent = `${kLeft < 0 ? "kcal over" : "kcal left"} of ${fmt(t.kcal || 0)}${today.source?.calories === "calculated" ? " (worked out)" : today.source?.calories === "default" ? " (standard)" : ""}`;
    const share = t.kcal ? Math.min(1, (tot.kcal || 0) / t.kcal) : 0;
    $("t-kcal-bar").style.width = `${share * 100}%`;
    $("t-kcal-bar").style.background = kLeft < 0 ? "var(--bad)" : "var(--accent)";
    const box = $("t-macros");
    box.textContent = "";
    for (const [k, label, color] of MACROS) {
      if (!t[k]) continue;
      const left = Math.round(t[k] - (tot[k] || 0));
      const over = left < 0 && k !== "protein_g" && k !== "fibre_g";
      const row = el("div", "mrow");
      const bar = el("div", "bar");
      const fill = el("span");
      fill.style.width = `${Math.min(100, ((tot[k] || 0) / t[k]) * 100)}%`;
      fill.style.background = over ? "var(--bad)" : `var(${color})`;
      bar.append(fill);
      row.append(el("span", "n", label), bar, el("span", `v${over ? " over" : ""}`, left < 0 ? (over ? `${-left} g over` : "done") : `${left} g left`));
      box.append(row);
    }
    const h = $("t-heads");
    h.hidden = !today.headsUp;
    h.textContent = "";
    if (today.headsUp) h.append(el("b", null, "Heads up: "), document.createTextNode(today.headsUp));
  }
  $("snap-btn").addEventListener("click", () => openCamera("plate"));
  $("quick-btn").addEventListener("click", () => { quickTab = "usual"; go("quick-view"); renderQuick(); });
  $("day-btn").addEventListener("click", () => { dayDate = localDate(); go("day-view"); loadDay(dayDate); });

  // ---------- 2. camera ----------
  // The glasses camera (getUserMedia, Developer Mode). A still is a video frame drawn to a canvas
  // (ImageCapture.takePhoto doesn't work on the glasses). Asked for only from a pinch.
  let stream = null;
  let camMode = "plate"; // plate | leftovers
  let wantTwo = false;   // a second shot from the side
  let shots = [];
  let busy = false;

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
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 4096 } }, audio: false });
      if (current !== "cam-view") { stopCamera(); return; }
      $("cam-video").srcObject = stream;
      await $("cam-video").play().catch(() => {});
      status("cam-status", "");
    } catch (e) {
      camProblem(e && e.name === "NotAllowedError"
        ? "Camera not allowed. Allow it for metappss.com in the Meta AI app, then try again."
        : "The camera didn't start. Back, then try again.");
    }
  }
  function camProblem(text) {
    status("cam-status", text);
    $("shot-btn").disabled = true;
    $("two-btn").disabled = true;
    Glasses.focusFirst();
  }
  function renderCam() {
    const left = camMode === "leftovers";
    $("cam-title").textContent = left ? "What's left?" : "Look at your plate";
    $("two-btn").hidden = left || shots.length > 0;
    if (shots.length) {
      $("cam-count").textContent = "Shot 2 of 2";
      $("cam-tip").textContent = "Now from the side, about 45°, so the height shows.";
      $("cam-tip").classList.add("ok");
      $("shot-btn").textContent = "Snap the side";
    } else {
      $("cam-count").textContent = left ? (meal ? meal.title : "") : "one pinch is enough";
      $("cam-tip").textContent = left ? "Snap the plate again, at the same angle as before if you can." : "It is read and logged straight away. A fork or hand in view helps with size.";
      $("cam-tip").classList.remove("ok");
      $("shot-btn").textContent = "Pinch to snap";
    }
  }
  function openCamera(mode) {
    camMode = mode;
    shots = [];
    wantTwo = false;
    $("shot-btn").disabled = false;
    $("two-btn").disabled = false;
    status("cam-status", "");
    go("cam-view");
    startCamera();
    Glasses.focus($("shot-btn"));
  }
  // A sharper frame: 4 frames over about a third of a second, keep the one with the strongest edges.
  function sharpness(v) {
    const w = 240, h = Math.max(1, Math.round((v.videoHeight / v.videoWidth) * 240));
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(v, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h).data;
    let sum = 0, sum2 = 0, n = 0;
    const grey = (i) => d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11;
    for (let y = 1; y < h - 1; y += 2) for (let x = 1; x < w - 1; x += 2) {
      const i = y * w + x;
      const lap = 4 * grey(i) - grey(i - 1) - grey(i + 1) - grey(i - w) - grey(i + w);
      sum += lap; sum2 += lap * lap; n++;
    }
    return n ? sum2 / n - (sum / n) ** 2 : 0;
  }
  function frameJpeg(v) {
    const scale = Math.min(1, 1600 / Math.max(v.videoWidth, v.videoHeight));
    const c = document.createElement("canvas");
    c.width = Math.round(v.videoWidth * scale);
    c.height = Math.round(v.videoHeight * scale);
    c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.88).split(",")[1];
  }
  async function grab() {
    const v = $("cam-video");
    if (!stream || !v.videoWidth) { status("cam-status", "The camera isn't ready yet."); return null; }
    let best = null, bestScore = -1;
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, i === 0 ? 120 : 90));
      const s = sharpness(v);
      if (s > bestScore) { bestScore = s; best = frameJpeg(v); }
    }
    return best;
  }
  async function shoot() {
    if (busy) return;
    busy = true;
    $("shot-btn").textContent = "Hold still…";
    const shot = await grab();
    busy = false;
    if (!shot || current !== "cam-view") { renderCam(); return; }
    shots.push(shot);
    if (camMode === "plate" && wantTwo && shots.length < 2) { renderCam(); Glasses.focus($("shot-btn")); return; }
    if (camMode === "leftovers") sendLeftovers(shot);
    else sendPlate(shots);
  }
  $("shot-btn").addEventListener("click", () => { if (!shots.length) wantTwo = false; shoot(); });
  $("two-btn").addEventListener("click", () => { wantTwo = true; shoot(); });

  // ---------- 3. a meal ----------
  function openMealLoading(title) {
    stopCamera();
    // The camera is replaced, so Back from the meal goes where the camera came from.
    history.replaceState({ view: "meal-view" }, "");
    show("meal-view");
    meal = null;
    mealInfo = null;
    $("m-title").textContent = title;
    $("m-range").textContent = "";
    $("m-macros").textContent = "";
    $("m-items").textContent = "";
    $("m-after").hidden = true;
    $("m-left").hidden = true;
    $("m-actions").hidden = true;
  }
  function setMeal(date, res) {
    mealInfo = res;
    meal = res.meal ? { date, ...res.meal } : null;
  }
  async function sendPlate(images) {
    openMealLoading("Reading your plate…");
    status("m-status", "Working out each food and its weight. This takes a few seconds.");
    const date = localDate();
    try {
      setMeal(date, await post("snap", { date, hour: hour(), images }));
      status("m-status", "");
      if (current === "meal-view") { renderMeal(); focusMeal(); }
    } catch (e) {
      $("m-title").textContent = "Couldn't read it";
      status("m-status", `${e.message}. Back, then snap again${e.kind === "http" ? " a little closer" : ""}.`);
    }
  }
  // Leftovers: checked from the camera screen, then Back returns to the meal, updated.
  async function sendLeftovers(image) {
    const m = meal;
    stopCamera();
    $("shot-btn").disabled = true;
    status("cam-status", "Checking what's left…");
    try {
      setMeal(m.date, await post("leftovers", { date: m.date, id: m.id, image }));
      if (!meal) { history.go(-2); return; } // nothing was eaten: the meal is gone
      history.back();
    } catch (e) {
      status("cam-status", `${e.message}. Back, then try again.`);
      $("shot-btn").disabled = false;
      startCamera();
    }
  }

  let armed = -1; // the food a pinch would remove (a second pinch removes it)
  function renderMeal() {
    if (!meal) return;
    armed = -1;
    const t = meal.totals;
    $("m-title").textContent = `${meal.how === "photo" || meal.how === "said" ? "Logged · " : ""}≈ ${fmt(t.kcal)} kcal`;
    const spread = meal.items.some((i) => i.confidence === "guess") ? 0.15 : 0.1;
    $("m-range").textContent = meal.items.every((i) => i.source === "recipe") ? meal.title : `range ${fmt(t.kcal * (1 - spread))}–${fmt(t.kcal * (1 + spread))}`;
    const ml = $("m-macros");
    ml.textContent = "";
    ml.append(el("span", "p", `P ${g1(t.protein_g)} g`), el("span", "c", `C ${g1(t.carbs_g)} g`), el("span", "f", `F ${g1(t.fat_g)} g`), el("span", "fi", `Fibre ${g1(t.fibre_g)} g`));
    renderAfter();
    const lo = meal.leftovers;
    $("m-left").hidden = !lo;
    if (lo) $("m-left").textContent = lo.left.length ? `Left ${lo.left.map((x) => `about ${x.share}% of the ${x.name.toLowerCase()}`).join(", ")}: −${fmt(lo.kcal)} kcal` : "You ate it all.";
    const list = $("m-items");
    list.textContent = "";
    meal.items.forEach((it, i) => list.append(foodRow(it, i)));
    renderAsk();
    $("m-actions").hidden = false;
    $("left-btn").hidden = !!meal.leftovers;
  }
  function renderAfter() {
    const info = mealInfo || {};
    const left = info.left || {}, targets = info.targets || {};
    const p = $("m-after");
    p.textContent = "";
    if (left.kcal == null) { p.hidden = true; return; }
    p.hidden = false;
    p.append("After this: ");
    p.append(el("b", left.kcal < 0 ? "over" : null, left.kcal < 0 ? `${fmt(-left.kcal)} kcal over` : `${fmt(left.kcal)} kcal left`));
    if (targets.carbs_g && left.carbs_g < 0) { p.append(" · carbs "); p.append(el("b", "over", `over by ${-left.carbs_g} g`)); }
    else if (targets.carbs_g) p.append(` · ${left.carbs_g} g carbs left`);
    if (targets.fat_g && left.fat_g < 0) { p.append(" · fat "); p.append(el("b", "over", `over by ${-left.fat_g} g`)); }
    if (targets.protein_g && left.protein_g > 0) { p.append(" · protein still "); p.append(el("b", null, `${left.protein_g} g`)); p.append(" short"); }
  }
  // Pieces on a shared tray or in a packet are logged as one until Tal says how many he ate.
  function askIndex() {
    return meal ? meal.items.findIndex((it) => it.ask) : -1;
  }
  function renderAsk() {
    const i = askIndex();
    $("m-ask").hidden = i < 0;
    if (i < 0) return;
    const it = meal.items[i];
    $("m-after").hidden = true; // room for the question; it comes back once answered
    const q = $("m-ask-q");
    q.textContent = `How many ${it.name} did you eat? `;
    q.append(el("span", null, `${it.pieces} in view, logged as 1 for now`));
    const box = $("m-ask-n");
    box.textContent = "";
    const opts = [];
    for (let n = 1; n <= Math.min(5, it.pieces - 1); n++) opts.push([n, String(n)]);
    opts.push([it.pieces, `All ${it.pieces}`]);
    for (const [n, label] of opts) {
      const b = el("button", "focusable chip-btn", label);
      b.addEventListener("click", () => setCount(i, n));
      box.append(b);
    }
  }
  async function setCount(index, count) {
    const m = meal;
    try {
      setMeal(m.date, await post("portion", { date: m.date, id: m.id, index, count }));
      if (!meal) { history.back(); return; }
      renderMeal();
      focusMeal();
    } catch (e) { status("m-status", e.message); }
  }
  const CONF = { sure: "sure", likely: "likely", guess: "guess: fix if more or less", estimate: "" };
  const amountOf = (it) => (it.pieceGrams ? `${fraction(it.grams / it.pieceGrams)} × ${g1(it.pieceGrams)} g` : `${fmt(it.grams)} g`);
  function foodRow(it, i) {
    const b = el("button", "focusable food");
    b.dataset.index = i;
    const txt = el("span", "txt");
    txt.append(el("span", "name", it.name));
    const src = it.source === "recipe" ? "from your Bon App recipe" : CONF[it.confidence] || it.confidence;
    txt.append(el("span", `conf ${it.source === "recipe" ? "sure" : it.confidence}`, src));
    b.append(el("span", "arrow", "‹"), txt, el("span", "g", amountOf(it)), el("span", "k", `${fmt(it.kcal)} kcal`), el("span", "arrow", "›"));
    b.addEventListener("click", () => {
      if (armed === i) { setPortion(i, 0); return; }
      disarm();
      armed = i;
      b.classList.add("armed");
      b.querySelector(".conf").textContent = "Pinch again to remove";
    });
    b.addEventListener("blur", () => { if (armed === i) disarm(); });
    return b;
  }
  function disarm() {
    if (armed < 0) return;
    const row = $("m-items").querySelector(`[data-index="${armed}"]`);
    const it = meal && meal.items[armed];
    armed = -1;
    if (row && it) { row.classList.remove("armed"); row.querySelector(".conf").textContent = it.source === "recipe" ? "from your Bon App recipe" : CONF[it.confidence] || it.confidence; }
  }
  function focusMeal() {
    if (!meal) return;
    const ask = !$("m-ask").hidden && $("m-ask-n").querySelector(".chip-btn");
    const first = $("m-items").querySelector(".food");
    Glasses.focus(ask || first || $("details-btn"));
  }
  // Left / right on a food: 10% less or more (at least 5 g). The new amount is shown at once and
  // saved when the arrows stop for a moment.
  let portionTimer = null;
  const pending = new Map();
  document.addEventListener("keydown", (e) => {
    if (current !== "meal-view" || !meal) return;
    const row = document.activeElement && document.activeElement.closest && document.activeElement.closest(".food");
    if (!row || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    disarm();
    const i = Number(row.dataset.index);
    const it = meal.items[i];
    const step = it.pieceGrams || Math.max(5, Math.round((it.grams * 0.1) / 5) * 5);
    const grams = Math.max(it.pieceGrams ? it.pieceGrams / 2 : 5, it.grams + (e.key === "ArrowRight" ? step : -step));
    const per = it.grams ? it.kcal / it.grams : 0;
    it.grams = grams;
    it.kcal = per * grams;
    row.querySelector(".g").textContent = amountOf(it);
    if (it.ask) { it.ask = false; $("m-ask").hidden = true; }
    row.querySelector(".k").textContent = `${fmt(it.kcal)} kcal`;
    pending.set(i, grams);
    clearTimeout(portionTimer);
    portionTimer = setTimeout(flushPortions, 700);
  }, true);
  async function flushPortions() {
    const m = meal;
    if (!m) return;
    const changes = [...pending.entries()];
    pending.clear();
    for (const [index, grams] of changes) {
      try { setMeal(m.date, await post("portion", { date: m.date, id: m.id, index, grams })); } catch (e) { status("m-status", e.message); }
    }
    if (current === "meal-view" && meal) {
      const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.index : null;
      renderMeal();
      const again = focused != null && $("m-items").querySelector(`[data-index="${focused}"]`);
      if (again) Glasses.focus(again);
    }
  }
  async function setPortion(index, grams) {
    const m = meal;
    try {
      setMeal(m.date, await post("portion", { date: m.date, id: m.id, index, grams }));
      if (!meal) { history.back(); return; }
      renderMeal();
      const rows = $("m-items").querySelectorAll(".food");
      Glasses.focus(rows[Math.min(index, rows.length - 1)] || $("details-btn"));
    } catch (e) { status("m-status", e.message); }
  }
  $("details-btn").addEventListener("click", () => {
    $("d-note").value = "";
    status("d-status", "");
    $("d-delete").classList.remove("armed");
    $("d-delete").textContent = "Delete this meal";
    go("details-view");
    Glasses.focus($("d-note"));
  });
  $("vit-btn").addEventListener("click", () => { vitScope = "meal"; go("vit-view"); renderVits(); });
  $("left-btn").addEventListener("click", () => openCamera("leftovers"));

  // ---------- 4. details ----------
  let updating = false;
  async function sendDetails(note) {
    if (!note || updating || !meal) return;
    updating = true;
    status("d-status", "Updating…");
    $("d-update").disabled = true;
    try {
      setMeal(meal.date, await post("details", { date: meal.date, id: meal.id, note }));
      history.back(); // to the meal, which renders itself
    } catch (e) {
      status("d-status", e.message);
    } finally {
      updating = false;
      $("d-update").disabled = false;
    }
  }
  // The glasses composer commits with change, not Enter.
  $("d-note").addEventListener("change", () => { if ($("d-note").value.trim()) Glasses.focus($("d-update")); });
  $("d-note").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); sendDetails($("d-note").value.trim()); } });
  $("d-update").addEventListener("click", () => sendDetails($("d-note").value.trim()));
  $("d-oil").addEventListener("click", () => { addToNote("cooked with about a tablespoon of oil"); });
  $("d-dressing").addEventListener("click", () => { addToNote("with dressing or sauce"); });
  function addToNote(text) {
    const v = $("d-note").value.trim();
    if (!v.includes(text)) $("d-note").value = v ? `${v}, ${text}` : text;
    Glasses.focus($("d-update"));
  }
  $("d-recipe").addEventListener("click", () => openRecipes("meal"));
  $("d-delete").addEventListener("click", async () => {
    const b = $("d-delete");
    if (!b.classList.contains("armed")) { b.classList.add("armed"); b.textContent = "Pinch again to delete"; return; }
    try {
      await post("delete", { date: meal.date, id: meal.id });
      meal = null;
      history.go(-2);
    } catch (e) { status("d-status", e.message); }
  });
  $("d-delete").addEventListener("blur", () => { $("d-delete").classList.remove("armed"); $("d-delete").textContent = "Delete this meal"; });

  // ---------- 5. recipe ----------
  let recipeMode = "meal"; // meal: it was this recipe, for N people | add: log servings, no photo
  let recipes = [];
  let picked = null;
  let people = 1;
  const PEOPLE = [1, 2, 3, 4, 5, 6];
  const SERVINGS = [0.5, 1, 1.5, 2];
  function openRecipes(mode) {
    recipeMode = mode;
    picked = null;
    people = mode === "meal" ? 2 : 1;
    $("r-q").value = mode === "meal" && meal ? meal.title.split(",")[0] : "";
    status("r-status", "");
    go("recipe-view");
    renderPeople();
    searchRecipes();
  }
  let searchTimer = null;
  async function searchRecipes() {
    const q = $("r-q").value.trim();
    $("r-list").textContent = "";
    status("r-status", "Looking in Bon App…");
    try {
      let data = await call(`recipes?q=${encodeURIComponent(q)}`);
      if (!data.recipes.length && q) data = await call("recipes"); // nothing by that name: show them all
      recipes = data.recipes;
      status("r-status", recipes.length ? "" : "No recipes in Bon App yet.");
      renderRecipes();
      focusFirstIn("r-list") || Glasses.focus($("r-q"));
    } catch (e) {
      status("r-status", e.message);
    }
  }
  $("r-q").addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(searchRecipes, 500); });
  $("r-q").addEventListener("change", () => { clearTimeout(searchTimer); searchRecipes(); });
  function renderRecipes() {
    const list = $("r-list");
    list.textContent = "";
    for (const r of recipes) {
      const b = el("button", `focusable recipe${picked && picked.id === r.id ? " picked" : ""}`);
      const txt = el("span", "txt");
      txt.append(el("span", "name", r.title));
      txt.append(el("span", "sub", `Bon App · per serving${r.servings ? ` · serves ${r.servings}` : ""}${r.kcal == null ? " · no nutrition yet" : ""}`));
      b.append(txt, el("span", "k", r.kcal == null ? "–" : fmt(r.kcal)));
      b.addEventListener("click", () => { picked = r; renderRecipes(); renderSummary(); Glasses.focus($("r-people").querySelector(".on") || $("r-use")); });
      list.append(b);
    }
  }
  function renderPeople() {
    $("r-people-label").textContent = recipeMode === "meal" ? "Cooked for how many people?" : "How many servings did you have?";
    const box = $("r-people");
    box.textContent = "";
    const opts = recipeMode === "meal" ? PEOPLE : SERVINGS;
    for (const n of opts) {
      const b = el("button", `focusable chip-btn${n === people ? " on" : ""}`, recipeMode === "meal" ? (n === 6 ? "6+" : String(n)) : fraction(n));
      b.addEventListener("click", () => { people = n; renderPeople(); renderSummary(); Glasses.focus($("r-use")); });
      box.append(b);
    }
    renderSummary();
  }
  function servingsEaten() {
    if (!picked) return 0;
    return recipeMode === "meal" ? (picked.servings || people) / people : people;
  }
  function renderSummary() {
    const s = $("r-summary");
    $("r-use").disabled = !picked || picked.kcal == null;
    if (!picked) { s.hidden = true; return; }
    s.hidden = false;
    s.textContent = "";
    const eaten = servingsEaten();
    const left = recipeMode === "meal" ? (picked.servings ? `Whole pot (${picked.servings}) ÷ ${people}` : `Pot ÷ ${people} people`) : picked.title;
    s.append(el("span", null, left), el("b", null, picked.kcal == null ? "no nutrition in Bon App" : `${fraction(eaten)} serving${eaten === 1 ? "" : "s"} · ${fmt(picked.kcal * eaten)} kcal`));
  }
  $("r-use").addEventListener("click", async () => {
    if (!picked) return;
    $("r-use").disabled = true;
    status("r-status", "Saving…");
    try {
      if (recipeMode === "meal") {
        setMeal(meal.date, await post("recipe", { date: meal.date, id: meal.id, recipe_id: picked.id, people }));
        history.go(-2); // back to the meal
      } else {
        const date = localDate();
        const res = await post("recipe-add", { date, hour: hour(), recipe_id: picked.id, servings: people });
        setMeal(date, res);
        history.replaceState({ view: "meal-view" }, "");
        show("meal-view");
        renderMeal();
        focusMeal();
      }
    } catch (e) {
      status("r-status", e.message);
      $("r-use").disabled = false;
    }
  });

  // ---------- 6. vitamins and minerals ----------
  let vitScope = "meal";
  let vitCache = { day: null, week: null };
  async function renderVits() {
    if (vitScope === "meal" && !meal) vitScope = "day";
    for (const b of $("v-tabs").querySelectorAll(".chip-btn")) {
      b.classList.toggle("on", b.dataset.scope === vitScope);
      b.hidden = b.dataset.scope === "meal" && !meal;
    }
    const rows = $("v-rows");
    rows.textContent = "";
    $("v-low").hidden = true;
    let totals, dv, usda, days = 1;
    try {
      if (vitScope === "meal") {
        totals = Object.fromEntries(VITS.map(([k]) => [k, meal.items.reduce((s, it) => s + (it[k] || 0), 0)]));
        const day = vitCache.day && vitCache.day.date === meal.date ? vitCache.day : (vitCache.day = await call(`day?date=${meal.date}`));
        dv = day.dv; usda = day.usda;
      } else if (vitScope === "day") {
        const date = meal ? meal.date : localDate();
        const day = (vitCache.day = await call(`day?date=${date}`));
        totals = day.totals; dv = day.dv; usda = day.usda;
      } else {
        const week = (vitCache.week = await call(`week?date=${localDate()}`));
        totals = week.average; dv = week.dv; days = week.daysLogged;
        usda = vitCache.day ? vitCache.day.usda : true;
      }
    } catch (e) {
      rows.append(el("p", "message small", e.message));
      return;
    }
    const low = [];
    for (const [k, label, unit] of VITS) {
      const v = totals[k] || 0;
      const pct = dv[k] ? Math.round((v / dv[k]) * 100) : 0;
      const row = el("div", "nrow");
      const bar = el("div", "bar");
      const fill = el("span");
      fill.style.width = `${Math.min(100, pct)}%`;
      const limit = k === "sodium_mg";
      const bad = limit ? pct > 100 : vitScope !== "meal" && pct < 25;
      fill.style.background = bad ? "var(--bad)" : pct >= 75 && !limit ? "var(--good)" : "var(--accent)";
      bar.append(fill);
      row.append(el("span", "n", label), bar, el("span", "v", `${g1(v)} ${unit} · ${pct}%`));
      rows.append(row);
      if (bad && !limit && vitScope !== "meal") low.push(label.replace("Vitamin ", ""));
    }
    if (low.length) {
      const veg = (today && today.vegetarian) && low.some((x) => x === "B12" || x === "D" || x === "Iron" || x === "Zinc");
      $("v-low").hidden = false;
      $("v-low").textContent = `Low ${vitScope === "week" ? "this week" : "today"}: ${low.slice(0, 4).join(", ")}${veg ? ", common on a vegetarian diet" : ""}`;
    }
    $("v-source").textContent = `${vitScope === "week" ? `Daily average over ${days} day${days === 1 ? "" : "s"} logged. ` : ""}${usda ? "Values from USDA tables where a match was found, else estimated." : "Estimated from the photo (USDA tables not connected yet)."}`;
  }
  $("v-tabs").addEventListener("click", (e) => {
    const b = e.target.closest(".chip-btn");
    if (!b) return;
    vitScope = b.dataset.scope;
    renderVits();
  });

  // ---------- 7. the day ----------
  async function loadDay(date) {
    dayDate = date;
    const isToday = date === localDate();
    $("y-title").textContent = isToday ? "Today" : prettyDate(date);
    $("y-next").disabled = isToday;
    $("y-list").textContent = "";
    status("y-status", "");
    try {
      dayData = await call(`day?date=${date}`);
      renderDay();
    } catch (e) {
      status("y-status", e.message);
    }
  }
  function renderDay() {
    const d = dayData;
    const goal = d.targets ? d.targets.kcal : null;
    const food = d.totals.kcal;
    $("y-sum").textContent = goal ? `${fmt(food)} of ${fmt(goal)} kcal` : `${fmt(food)} kcal`;
    const eq = $("y-eq");
    eq.textContent = "";
    if (goal) {
      const left = goal - food;
      const a = el("span", null, fmt(goal)); a.append(el("span", "q", " goal"));
      const b = el("span", null, `− ${fmt(food)}`); b.append(el("span", "q", " food"));
      eq.append(a, b, el("span", `res${left < 0 ? " over" : ""}`, left < 0 ? `= ${fmt(-left)} over` : `= ${fmt(left)} left`));
    }
    eq.hidden = !goal;
    const list = $("y-list");
    list.textContent = "";
    if (!d.meals.length) status("y-status", "Nothing logged on this day.");
    for (const [slot, label] of SLOTS) {
      const meals = d.meals.filter((m) => m.slot === slot);
      if (!meals.length) continue;
      const sec = el("div", "slot");
      sec.append(el("span", null, label), el("span", null, fmt(meals.reduce((s, m) => s + m.totals.kcal, 0))));
      list.append(sec);
      for (const m of meals) {
        const b = el("button", "focusable meal");
        const txt = el("span", "txt");
        txt.append(el("span", "name", m.title));
        const sub = m.leftovers ? "Leftovers counted" : m.recipe ? "Bon App recipe" : m.how === "photo" && dayDate === localDate() ? "Snap leftovers?" : "";
        if (sub) txt.append(el("span", "sub", sub));
        b.append(el("span", "t", timeOf(m.time)), txt, el("span", "k", fmt(m.totals.kcal)));
        b.addEventListener("click", () => { meal = { date: dayDate, ...m }; mealInfo = null; go("meal-view"); renderMeal(); focusMeal(); });
        list.append(b);
      }
    }
    focusFirstIn("y-list") || Glasses.focus($("y-prev"));
  }
  $("y-prev").addEventListener("click", () => { loadDay(shift(dayDate, -1)); });
  $("y-next").addEventListener("click", () => { if (dayDate < localDate()) loadDay(shift(dayDate, 1)); });
  const shift = (date, days) => { const d = new Date(`${date}T12:00:00`); d.setDate(d.getDate() + days); return localDate(d); };

  // ---------- 8. quick add ----------
  let quickTab = "usual";
  let quick = null;
  async function renderQuick() {
    for (const b of $("q-tabs").querySelectorAll(".chip-btn")) b.classList.toggle("on", b.dataset.tab === quickTab);
    $("q-say").hidden = quickTab !== "say";
    $("q-list").hidden = quickTab === "say";
    status("q-status", "");
    if (quickTab === "say") { Glasses.focus($("q-note")); return; }
    if (quickTab === "recipes") { openRecipes("add"); quickTab = "usual"; return; }
    const list = $("q-list");
    list.textContent = "";
    try {
      quick = await call(`quick?date=${localDate()}`);
    } catch (e) { status("q-status", e.message); return; }
    const rows = quick[quickTab] || [];
    if (!rows.length) status("q-status", quickTab === "usual" ? "Meals you log 3 times or more show up here." : "Nothing logged in the last 3 weeks yet.");
    for (const q of rows) {
      const b = el("button", "focusable quick");
      const txt = el("span", "txt");
      txt.append(el("span", "name", q.title));
      txt.append(el("span", "sub", quickTab === "usual" ? `${q.count}× in 3 weeks · usually ${q.slot}` : `last ${q.from.date === localDate() ? "today" : prettyDate(q.from.date)}`));
      b.append(txt, el("span", "k", fmt(q.kcal)), el("span", "plus", "+"));
      b.addEventListener("click", () => addAgain(q, b));
      list.append(b);
    }
    const first = list.querySelector(".focusable");
    Glasses.focus(first || $("q-tabs").querySelector(".on"));
  }
  async function addAgain(q, b) {
    if (b.classList.contains("done")) return;
    try {
      await post("again", { date: localDate(), hour: hour(), from: q.from });
      b.classList.add("done");
      b.querySelector(".plus").textContent = "✓";
      status("q-status", `Added ${q.title}.`);
    } catch (e) { status("q-status", e.message); }
  }
  $("q-tabs").addEventListener("click", (e) => {
    const b = e.target.closest(".chip-btn");
    if (!b) return;
    quickTab = b.dataset.tab;
    renderQuick();
  });
  let saying = false;
  async function sayIt() {
    const note = $("q-note").value.trim();
    if (!note || saying) return;
    saying = true;
    status("q-status", "Working it out…");
    try {
      const date = localDate();
      setMeal(date, await post("say", { date, hour: hour(), note }));
      $("q-note").value = "";
      history.replaceState({ view: "meal-view" }, "");
      show("meal-view");
      status("m-status", "");
      renderMeal();
      focusMeal();
    } catch (e) {
      status("q-status", e.message);
    } finally { saying = false; }
  }
  $("q-note").addEventListener("change", () => { if ($("q-note").value.trim()) Glasses.focus($("q-add")); });
  $("q-note").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); sayIt(); } });
  $("q-add").addEventListener("click", sayIt);

  // ---------- start ----------
  history.replaceState({ view: "today-view" }, "");
  show("today-view");
  loadToday();
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && current === "today-view") loadToday(); });
})();
