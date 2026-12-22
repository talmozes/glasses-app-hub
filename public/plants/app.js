// Plants for the glasses (Maya's idea): look at a plant, pinch, and get its name and one fun fact.
// Data: our own /api/plants (src/plants.js): Pl@ntNet names it, Claude looks for
// every plant in the square, and the fact comes from Wikipedia.
// Photos are never stored.
(function () {
  const $ = (id) => document.getElementById(id);
  const views = ["cam-view", "plant-view", "unsure-view"];
  const TIP = "Fill the square with one plant";
  const AIM = 0.6; // the aiming square: this much of the camera's short side, in the middle (plants.css shows the same)
  let current = "cam-view";
  let busy = false;
  let turn = 0;    // goes up on every view change, so a late answer never lands on another screen
  let plant = null; // {latin, name, score, fact?}
  let guesses = [];
  let several = false; // guesses are different plants in the square, not guesses at one

  async function call(path, init) {
    let res;
    try {
      res = await fetch(`/api/plants/${path}`, { credentials: "same-origin", ...init });
    } catch {
      throw new Error("No connection. Try again");
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && data.pair) throw new Error("Pair these glasses first: open metappss.com/pair on your laptop");
    if (!res.ok) throw new Error(data.error || "That didn't work. Try again");
    return data;
  }
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    e.className = cls;
    e.textContent = text;
    return e;
  };
  const match = (p) => (p.score == null ? "best guess" : `${Math.round(p.score * 100)}% match`);

  const place = (p) => `${p.where === "behind" ? "behind" : "in front"}${p.sure ? "" : ", a guess"}`;

  // ---------- views and Back ----------
  // The glasses' Back button is browser Back, so every nested view gets a history entry.
  function show(id) {
    current = id;
    turn++;
    for (const v of views) $(v).hidden = v !== id;
    if (id === "cam-view") { tip(TIP); autoStart(); } else stopCamera();
    if (id === "plant-view") renderPlant();
    if (id === "unsure-view") renderGuesses();
    Glasses.focusFirst();
  }
  function go(id) {
    history.pushState({ view: id }, "");
    show(id);
  }
  function backToCamera() {
    const depth = (history.state && history.state._depth) || 0;
    if (depth > 0) history.go(-depth);
    else show("cam-view");
  }
  window.addEventListener("popstate", (e) => show((e.state && e.state.view) || "cam-view"));
  Glasses.onBack(() => {
    if (current === "cam-view") return false;
    history.back();
    return true;
  });

  // ---------- 1. camera ----------
  // The glasses camera (getUserMedia, Developer Mode). A still is a video frame drawn to a canvas
  // (ImageCapture.takePhoto doesn't work on the glasses).
  // Meta's docs: plain video is 480×640; 720×1280 is the most and must be asked for. 15 frames a second
  // instead of 30 leaves more of the link for each picture, so less compression blur.
  const CAMERA = { facingMode: "environment", width: { ideal: 720 }, height: { ideal: 1280 }, frameRate: { ideal: 15 } };
  let stream = null;
  let starting = null;

  function tip(text, warn) {
    $("cam-tip").textContent = text;
    $("cam-tip").classList.toggle("warn", !!warn);
  }
  function stopCamera() {
    if (stream) for (const t of stream.getTracks()) t.stop();
    stream = null;
    $("cam-video").srcObject = null;
  }
  function startCamera() {
    if (stream) return Promise.resolve(true);
    starting = starting || openCamera().finally(() => { starting = null; });
    return starting;
  }
  async function openCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      tip("These glasses don't offer the camera to web apps yet. Update the glasses and check Developer Mode.", true);
      return false;
    }
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: CAMERA, audio: false });
      stream = s;
      if (current !== "cam-view" || document.visibilityState !== "visible") { stopCamera(); return false; }
      $("cam-video").srcObject = s;
      await $("cam-video").play().catch(() => {});
      const got = s.getVideoTracks()[0].getSettings();
      $("cam-size").textContent = got.width ? `camera ${got.width}×${got.height}` : "";
      return true;
    } catch (e) {
      tip(e && e.name === "NotAllowedError"
        ? "Camera not allowed. Allow it for metappss.com in the Meta AI app, then try again."
        : "The camera didn't start. Pinch to try again.", true);
      return false;
    }
  }
  // Start without a pinch only when the camera is already allowed: the question itself needs a pinch.
  async function autoStart() {
    try {
      const p = await navigator.permissions.query({ name: "camera" });
      if (p.state === "granted" && current === "cam-view" && document.visibilityState === "visible") startCamera();
    } catch { /* not supported: the first pinch starts it */ }
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") stopCamera();
    else if (current === "cam-view") autoStart();
  });

  function aim(v, part = 1) {
    const side = Math.round(Math.min(v.videoWidth, v.videoHeight) * AIM * part);
    return [Math.round((v.videoWidth - side) / 2), Math.round((v.videoHeight - side) / 2), side, side];
  }
  // How sharp the aiming square is: variance of a simple edge filter on a small grey copy.
  function sharpness(v) {
    const w = 240, h = 240;
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(v, ...aim(v), 0, 0, w, h);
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
  // Drawn to `size` on the long side, also upwards: the square is only about 430 camera pixels, and small
  // pictures are read worse (Pl@ntNet asks for 800 or more).
  function jpeg(v, [x, y, w, h], size, quality) {
    const scale = size / Math.max(w, h);
    const c = document.createElement("canvas");
    c.width = Math.round(w * scale);
    c.height = Math.round(h * scale);
    const g = c.getContext("2d");
    g.imageSmoothingQuality = "high";
    g.drawImage(v, x, y, w, h, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", quality).split(",")[1];
  }
  // A pinch moves the head a little: take 4 frames over about a third of a second, keep the sharpest.
  async function grab() {
    const v = $("cam-video");
    let best = null, bestScore = -1;
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, i === 0 ? 120 : 90));
      if (!stream || !v.videoWidth) continue;
      const s = sharpness(v);
      if (s > bestScore) { bestScore = s; best = {
        image: jpeg(v, aim(v), 900, 0.92),
        close: jpeg(v, aim(v, 0.5), 700, 0.9), // the middle of the square, for a plant further away
        wide: jpeg(v, [0, 0, v.videoWidth, v.videoHeight], 900, 0.8),
      }; }
    }
    return best;
  }

  async function snap() {
    if (busy) return;
    busy = true;
    try {
      if (!stream) {
        // First time: this pinch turns the camera on, the next one snaps.
        tip("Starting the camera…");
        if (await startCamera()) tip(TIP);
        return;
      }
      const mine = turn;
      tip("Hold still…");
      const photos = await grab();
      if (mine !== turn) return;
      if (!photos) { tip("The camera isn't ready yet. Pinch again.", true); return; }
      tip("Looking it up…");
      const res = await call("look", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(photos) });
      if (mine !== turn) return;
      if (!res.plants.length) { 
        tip(res.problem === "blurry"
          ? "Too blurry to tell. Hold still, or move a little closer, and pinch again."
          : "No plant found in the square. Aim at one leaf or flower and pinch again.", true);
        return;
      }
      if (res.sure) { plant = res.plants[0]; go("plant-view"); }
      else { guesses = res.plants; several = !!res.several; go("unsure-view"); }
    } catch (e) {
      if (current === "cam-view") tip(e.message, true);
    } finally {
      busy = false;
    }
  }
  $("snap-btn").addEventListener("click", snap);

  // ---------- 2. the plant ----------
  function setFact(text, waiting) {
    $("p-fact").textContent = text;
    $("p-fact").classList.toggle("waiting", !!waiting);
    $("p-fact").classList.toggle("long", text.length > 120);
  }
  async function renderPlant() {
    const p = plant, mine = turn;
    $("p-name").textContent = p.name;
    $("p-name").classList.toggle("long", p.name.length > 24);
    $("p-latin").textContent = p.latin;
    $("p-score").textContent = match(p);
    $("p-source").textContent = `Name from ${p.by}${p.fact ? ", fact from Wikipedia" : ""}`;
    if (p.fact) { setFact(p.fact); return; }
    setFact("Finding a fun fact…", true);
    let fact = null, why = "No fun fact for this one.";
    try { fact = (await call(`fact?latin=${encodeURIComponent(p.latin)}`)).fact; } catch (e) { why = e.message; }
    p.fact = fact;
    if (mine !== turn) return;
    if (fact) { setFact(fact); $("p-source").textContent = `Name from ${p.by}, fact from Wikipedia`; }
    else setFact(why, true);
  }
  $("again-btn").addEventListener("click", backToCamera);

  // ---------- 3. not sure ----------
  function renderGuesses() {
    $("u-title").classList.toggle("unsure", !several);
    $("u-help").textContent = several ? "Pinch one for its fun fact." : "Pinch one for its fun fact, or go a little closer and snap again.";
    $("u-title").textContent = several ? `${guesses.length} plants here` : guesses.length > 1 ? "Not sure. One of these?" : "Not sure. Is it this?";
    $("u-list").textContent = "";
    for (const g of guesses) {
      const b = el("button", "focusable guess", "");
      b.append(el("span", "name", g.name), el("span", "match", several ? place(g) : match(g)));
      b.addEventListener("click", () => { plant = g; go("plant-view"); });
      $("u-list").append(b);
    }
  }
  $("closer-btn").addEventListener("click", backToCamera);

  // A reload while a plant was open has nothing to show: start at the camera.
  if (history.state && history.state.view) history.replaceState({ view: "cam-view" }, "");
  autoStart();
})();
