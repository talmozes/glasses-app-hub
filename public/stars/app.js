// Star map: stars, planets and constellations in their real direction, by day and by night.
// Head direction: kit/head.js. Sky positions: kit/sky.js, all worked out on the glasses.
// Location comes from the phone and is kept on the device, so the map opens without waiting.
(function () {
  const $ = (id) => document.getElementById(id);
  const VIEWS = { start: "start-view", sky: "sky-view", detail: "sky-view", find: "find-view", birthday: "birthday-view", line: "line-view", aim: "aim-view" };
  const PLACE = "stars.place.v1", BORN = "stars.birthday.v1";
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const read = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

  const head = Head.create();
  let running = false, current = "start", place = read(PLACE), sky = null, frame = 0, lastDraw = 0, wake = null;
  let wide = false, seen = {}, detail = null, goal = null, goalSeen = 0, aimAt = null, skipped = false, began = 0;
  const canvas = $("canvas"), c = canvas.getContext("2d"), dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = canvas.height = 600 * dpr;

  // ---- Views. The sky is the bottom of the history; everything else opens on top of it, so the
  // glasses' Back button closes it again.
  function render(name) {
    for (const id of new Set(Object.values(VIEWS))) $(id).hidden = id !== VIEWS[name];
    current = name;
    if (name !== "detail") detail = null;
    if (name === "find") renderFind();
    if (name === "birthday") renderBirthday();
    if (name === "line") renderLine();
    Glasses.focusFirst();
  }
  const open = (name) => { history.pushState({ view: name }, ""); render(name); };
  const depth = () => (history.state && history.state._depth) || 0;
  const toSky = () => (depth() > 0 ? history.go(-depth()) : render("sky"));
  window.addEventListener("popstate", (e) => { if (running) render((e.state && depth() > 0 && e.state.view) || "sky"); });
  Glasses.onBack(() => { if (depth() === 0 || !running) return false; history.back(); return true; });

  // ---- Start and stop
  function locate() {
    if (!navigator.geolocation) return;
    const fix = (p) => {
      place = { lat: p.coords.latitude, lon: p.coords.longitude };
      save(PLACE, place);
      sky = null;
      if (current === "start" && running) ready();
      else if (current === "line") renderLine();
    };
    const none = () => {
      if (!place && current === "start") { stop(); $("start-note").textContent = "No location from the phone. Restart the Meta AI app there, then start again."; }
    };
    navigator.geolocation.getCurrentPosition(fix, none, { timeout: 20000, maximumAge: 600000 });
  }
  async function start() {
    $("start-note").textContent = "";
    const state = await head.start();
    if (state !== "ok") { $("start-note").textContent = state === "denied" ? "Motion access was refused. Allow it for this app, then start again." : "This browser has no motion sensors."; return; }
    running = true;
    began = performance.now();
    locate();
    try { wake = await navigator.wakeLock.request("screen"); } catch {}
    if (place) ready(); else if (current === "start") $("start-note").textContent = "Waiting for the phone’s location…";
  }
  function stop() {
    running = false;
    head.stop();
    cancelAnimationFrame(frame);
    if (wake) { wake.release().catch(() => {}); wake = null; }
  }
  function ready() {
    render("sky");
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(loop);
    // Without a true compass the map can't know where north is: line it up first.
    setTimeout(() => { const l = head.look(); if (running && current === "sky" && l && !l.absolute && !l.lined && !skipped) open("line"); }, 700);
  }
  // The display going off pauses the app. Sensors restart when it is back.
  document.addEventListener("visibilitychange", async () => {
    if (document.hidden) { if (running) { stop(); running = "paused"; } return; }
    if (running !== "paused") return;
    running = false;
    if ((await head.start()) !== "ok") { if (depth() > 0) history.go(-depth()); render("start"); return; }
    running = true;
    began = performance.now();
    skipped = false;
    sky = null;
    locate();
    try { wake = await navigator.wakeLock.request("screen"); } catch {}
    if (current === "sky" || current === "detail") ready();
    else frame = requestAnimationFrame(loop);
  });
  window.addEventListener("pagehide", () => { if (running === true) stop(); });

  // ---- Drawing, at the panel's 30 frames a second
  function loop(now) {
    if (running !== true) return;
    frame = requestAnimationFrame(loop);
    if (now - lastDraw < 30 || (current !== "sky" && current !== "detail") || !place) return;
    lastDraw = now;
    if (!sky || Date.now() - sky.at > 20000) { sky = StarSky.build(place, new Date()); if (goal) goal = target(goal.key); }
    const look = head.look();
    c.setTransform(dpr, 0, 0, dpr, 300 * dpr, 300 * dpr);
    if (!look || look.age > 1500) {
      c.clearRect(-300, -300, 600, 600);
      c.font = "500 27px Inter, system-ui, sans-serif"; c.textAlign = "center"; c.fillStyle = "#b8c4cc";
      c.fillText(now - began > 5000 ? "No readings from the motion sensor." : "Starting…", 0, 0);
      if (now - began > 5000) c.fillText("Close the app and open it again.", 0, 40);
      return;
    }
    const out = StarSky.draw(c, sky, {
      basis: look.basis, wide, detail, goal, hit: seen.hit && seen.hit.name, con: seen.con && seen.con.id,
      note: !look.absolute && !look.lined ? "Not lined up" : "",
    });
    seen = out;
    // Found it: keep the mark for a moment, then let go.
    if (goal) {
      if (StarSky.angle(goal.v, look.basis.fwd) < 4) { if (!goalSeen) goalSeen = now; if (now - goalSeen > 4000) { goal = null; goalSeen = 0; } } else goalSeen = 0;
    }
  }

  // ---- Sky controls
  $("sky").addEventListener("click", () => {
    if (current === "detail") { history.back(); return; }
    if (!seen.hit) return;
    detail = seen.hit;
    goal = null;
    history.pushState({ view: "detail" }, "");
    current = "detail";
  });
  Glasses.onEdge((dir) => {
    if (current !== "sky" && current !== "detail") return;
    if (current === "detail") { history.back(); return; }
    if (dir === "up") wide = true;
    else if (dir === "down") wide = false;
    else open("find");
  });

  // ---- Find
  function target(key) {
    const [kind, id] = key.split(":");
    if (kind === "con") { const k = sky.cons.find((x) => x.id === id); return k && { key, name: k.name, v: k.v, con: id, alt: k.alt }; }
    const o = sky.bodies.find((x) => x.name === id) || sky.stars.find((x) => x.name === id || x.bayer === id);
    return o && { key, name: StarSky.title(o), v: o.v, alt: o.alt };
  }
  function goTo(key) { goal = target(key); goalSeen = 0; toSky(); }
  function row(box, name, note, fn) {
    const b = document.createElement("button"), s = document.createElement("small");
    b.className = "focusable"; b.textContent = name; s.textContent = note; b.append(s);
    b.addEventListener("click", fn); box.append(b);
  }
  const safe = (o) => sky.sun.alt < -1 || Sky.apart(o, sky.sun) > 20; // never lead the eyes to the Sun
  function renderFind() {
    const box = $("find-list"), place8 = (o) => `${o.alt > 50 ? "high" : o.alt > 22 ? "halfway up" : "low"}, ${Sky.wind(o.az)}`;
    box.textContent = ""; box.scrollTop = 0;
    sky = StarSky.build(place, new Date());
    for (const b of sky.bodies) if (b.name !== "Sun" && b.alt > 3 && safe(b) && !(b.name === "Moon" && b.lit < 0.02)) row(box, StarSky.title(b), place8(b), () => goTo("obj:" + b.name));
    row(box, "Birthday", "your sign and star", () => open("birthday"));
    if (!sky.day) for (const id of ["Ori", "UMa", "Cas", "Cyg", "Sco", "Tau", "Gem", "Leo", "Lyr", "Aql", "Peg", "And", "Per", "Vir", "Boo", "CMa", "Cru", "Cen"]) {
      const k = sky.cons.find((x) => x.id === id);
      if (k.alt > 15) row(box, k.name, place8(k), () => goTo("con:" + id));
    }
    for (const o of sky.stars) if (o.mag < 1.3 && o.name && o.alt > 8 && safe(o)) row(box, o.name, place8(o), () => goTo("obj:" + o.name));
    row(box, "Line up the map", "if names sit beside the stars", () => open("line"));
  }

  // ---- Birthday: the sign, and the star whose light is as old as you
  const born = read(BORN) || { d: 1, m: 1, y: 1985 };
  const STEPS = ["b-day", "b-month", "b-year"];
  const SIGN_STARTS = [["Cap", 1, 1], ["Aqr", 1, 20], ["Psc", 2, 19], ["Ari", 3, 21], ["Tau", 4, 20], ["Gem", 5, 21], ["Cnc", 6, 21], ["Leo", 7, 23], ["Vir", 8, 23], ["Lib", 9, 23], ["Sco", 10, 23], ["Sgr", 11, 22], ["Cap", 12, 22]];
  const signOf = (d, m) => SIGN_STARTS.filter(([, mm, dd]) => m > mm || (m === mm && d >= dd)).pop()[0];
  const daysIn = (m, y) => new Date(y, m, 0).getDate();
  function birthdayStar(now = new Date()) {
    const age = (now - new Date(born.y, born.m - 1, born.d)) / 31557600000;
    const list = sky.stars.filter((s) => s.ly && (s.name || s.bayer) && Math.abs(place.lat - s.dec0) < 75);
    const same = list.filter((s) => Math.abs(s.ly - age) < Math.max(0.5, age * 0.02)).sort((a, b) => a.mag - b.mag)[0];
    if (same) return { star: same, text: `Its light left when you were born, ${same.ly} light years away` };
    const next = list.filter((s) => s.ly > age).sort((a, b) => a.ly - b.ly)[0];
    return next && { star: next, text: `Light from your birth year gets here in ${Math.floor(born.y + (born.m - 1) / 12 + next.ly)}` };
  }
  function renderBirthday() {
    if (!sky) sky = StarSky.build(place, new Date());
    sky.stars.forEach((s, i) => { s.dec0 = SKY_DATA.stars[i][1]; });
    born.d = Math.min(born.d, daysIn(born.m, born.y));
    $("b-day").textContent = born.d; $("b-month").textContent = MONTHS[born.m - 1]; $("b-year").textContent = born.y;
    const fill = (el, name, note) => { el.textContent = name; const s = document.createElement("small"); s.textContent = note; el.append(s); };
    const k = sky.cons.find((x) => x.id === signOf(born.d, born.m)), b = birthdayStar();
    fill($("b-sign"), StarSky.conTitle(k), safe(k) ? StarSky.where(k) : "Behind the Sun now. Try after dark");
    $("b-star").hidden = !b;
    if (b) fill($("b-star"), StarSky.title(b.star), safe(b.star) ? b.text : b.text + ". Beside the Sun now, try after dark");
    $("b-sign").onclick = () => { if (safe(k)) goTo("con:" + k.id); };
    $("b-star").onclick = () => b && safe(b.star) && goTo("obj:" + StarSky.title(b.star));
  }
  function change(id, by) {
    const now = new Date();
    if (id === "b-day") { const n = daysIn(born.m, born.y); born.d = ((born.d - 1 + by + n) % n) + 1; }
    if (id === "b-month") born.m = ((born.m - 1 + by + 12) % 12) + 1;
    if (id === "b-year") born.y = Math.max(now.getFullYear() - 110, Math.min(now.getFullYear() - 1, born.y + by));
    save(BORN, born);
    renderBirthday();
  }
  // On a date box, up and down change it; before the kit's navigation sees the key.
  document.addEventListener("keydown", (e) => {
    const id = document.activeElement && document.activeElement.id, i = STEPS.indexOf(id);
    if (i < 0) return;
    if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); e.stopImmediatePropagation(); change(id, e.key === "ArrowUp" ? 1 : -1); }
    else if (e.key === "ArrowRight" && i === 2) { e.preventDefault(); e.stopImmediatePropagation(); Glasses.focus($("b-sign")); }
  }, true);
  STEPS.forEach((id, i) => $(id).addEventListener("click", () => Glasses.focus($(STEPS[i + 1] || "b-sign"))));

  // ---- Line up
  function renderLine() {
    const box = $("line-list"), list = Sky.guides(place, new Date()), look = head.look();
    box.textContent = "";
    $("line-text").textContent = list.length ? "What can you see right now?" : "Nothing to line up on right now. Try again when your shadow is clear, or after dark.";
    for (const g of list) row(box, g.name, g.note, () => { aimAt = g; renderAim(); open("aim"); });
    row(box, "Skip", look && look.absolute ? "keep it as it is" : "names won’t match the sky", () => { skipped = true; toSky(); });
  }
  function renderAim() {
    const t = Sky.guide(aimAt.key, place, new Date());
    $("aim-title").textContent = aimAt.key === "Shadow" ? "Face your shadow" : aimAt.name;
    $("aim-text").textContent = aimAt.key === "Shadow" ? "Put the line along it, straight away from your feet." : `Put it in the ring. It is ${Math.round(t.alt)}° up in the ${Sky.wind(t.az)}.`;
  }
  $("aim-btn").addEventListener("click", () => {
    if (!aimAt) return toSky();
    const t = Sky.guide(aimAt.key, place, new Date());
    if (head.lineUp(t.az, t.alt)) toSky();
    else $("aim-text").textContent = "No readings from the motion sensor yet. Wait a moment and pinch again.";
  });

  $("start-btn").addEventListener("click", start);
  // A reload can leave an old nested entry on top of the history: begin from the first screen.
  if (depth() > 0) history.go(-depth());
})();
