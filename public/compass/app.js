// Compass and head-direction test. Answers, on Tal's own glasses, what the star map and the street
// places finder depend on: is the heading a true compass, how far off is it, does it stay put?
// The known direction is the Sun's (through the wearer's shadow: never ask anyone to look at the
// Sun), the Moon, a planet or a bright star, worked out from the phone's location and the time.
(function () {
  const $ = (id) => document.getElementById(id);
  const STORE = "compass.last.v1";
  const STARS = { Sirius: [101.287, -16.716], Vega: [279.235, 38.784], Arcturus: [213.915, 19.182], Capella: [79.172, 45.998] };
  const WALK_S = 60;
  let current = "start-view", run = null, timer = null, wake = null;
  const head = Head.create({ onLook });

  function show(id) {
    const fresh = current === "start-view" && id !== "start-view";
    $(current).hidden = true;
    $(id).hidden = false;
    current = id;
    if (fresh) history.pushState({ view: "test" }, "");
    Glasses.focusFirst();
  }
  function end() {
    clearInterval(timer);
    head.stop();
    run = null;
    if (wake) { wake.release().catch(() => {}); wake = null; }
  }
  const back = () => { end(); $("last-btn").hidden = !localStorage.getItem(STORE); show("start-view"); };
  Glasses.onBack(() => { if (current === "start-view") return false; history.back(); return true; });
  window.addEventListener("popstate", () => { if (current !== "start-view") back(); });
  function fail(message) {
    $("start-error").textContent = message;
    if (current !== "start-view") history.back(); else end();
  }

  function onLook(look) {
    if (!run) return;
    run.events++;
    run.absolute = look.absolute;
    if (run.still) run.still.push({ az: look.rawAz, alt: look.alt });
  }

  function countdown(el, seconds, done) {
    const until = performance.now() + seconds * 1000;
    clearInterval(timer);
    const tick = () => {
      const left = Math.ceil((until - performance.now()) / 1000);
      el.textContent = Math.max(0, left);
      if (left <= 0) { clearInterval(timer); done(); }
    };
    tick();
    timer = setInterval(tick, 200);
  }

  async function start() {
    $("start-error").textContent = "";
    const state = await head.start();
    if (state === "denied") return fail("Motion access was refused. Allow it for this app, then start again.");
    if (state === "unsupported") return fail("This browser has no motion sensors.");
    run = { events: 0, still: null, paused: false, place: null, accuracy: null, readings: [] };
    const mine = run;
    const fix = (p) => {
      if (run !== mine) return;
      if (run.accuracy == null || p.coords.accuracy < run.accuracy) {
        run.place = { lat: p.coords.latitude, lon: p.coords.longitude };
        run.accuracy = p.coords.accuracy;
      }
      if (current === "target-view") renderTargets();
    };
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(fix, () => {}, { timeout: 20000 });
      navigator.geolocation.getCurrentPosition(fix, () => {}, { enableHighAccuracy: true, timeout: 30000, maximumAge: 0 });
    }
    try { wake = await navigator.wakeLock.request("screen"); } catch {}
    if (run !== mine) return;
    show("still-view");
    $("still-count").textContent = "";
    // Two seconds to settle, then ten seconds of readings.
    timer = setTimeout(() => {
      if (!run.events) return fail("No motion readings arrived. Close the app, open it again and retry.");
      run.still = [];
      const began = performance.now();
      countdown($("still-count"), 10, () => {
        const s = run.still, secs = (performance.now() - began) / 1000;
        run.still = null;
        if (s.length < 5) return fail("The motion readings stopped. Open the app again and retry.");
        const ref = s[0].az, off = s.map((p) => Head.diff(p.az, ref));
        const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length, n = Math.max(1, Math.floor(s.length / 5));
        run.hz = s.length / secs;
        run.stillDrift = mean(off.slice(-n)) - mean(off.slice(0, n));
        run.level = mean(s.map((p) => p.alt));
        run.angles = head.look()?.angles.map(Math.round);
        renderTargets();
        show("target-view");
      });
    }, 2000);
  }

  // Everything that can serve as a known direction right now.
  function targets() {
    const list = [];
    if (run.place) {
      const now = new Date(), bodies = Sky.bodies(run.place, now), sun = bodies[0];
      const up = (b) => `${Math.round(b.alt)}° up, ${Sky.wind(b.az)}`;
      // Too high a Sun makes a stub of a shadow; too low and it is lost in other shadows.
      if (sun.alt > 4 && sun.alt < 62) list.push({ key: "Shadow", name: "My shadow", note: "Sun behind you" });
      const dark = sun.alt < -5, moon = bodies[1];
      if (moon.alt > 5 && moon.alt < 65 && moon.lit > 0.08 && (dark || (moon.lit > 0.25 && Sky.apart(moon, sun) > 40))) list.push({ key: "Moon", name: "The Moon", note: up(moon) });
      if (dark) {
        for (const b of bodies.slice(3)) if (["Venus", "Jupiter"].includes(b.name) && b.alt > 8 && b.alt < 65) list.push({ key: b.name, name: b.name, note: up(b) });
        for (const name of Object.keys(STARS)) { const b = place(name); if (b.alt > 15 && b.alt < 65) list.push({ key: name, name, note: up(b) }); }
      }
    }
    return list.slice(0, 3).concat({ key: "Spot", name: "Any fixed spot", note: "Steadiness only" });
  }
  // Where the target is at this moment: {az, alt}, or null for a fixed spot.
  function place(key) {
    const now = new Date();
    if (key === "Spot" || !run.place) return null;
    if (STARS[key]) return Sky.altaz(...Sky.precess(...STARS[key], now), run.place, now);
    const bodies = Sky.bodies(run.place, now);
    if (key === "Shadow") return { az: Sky.norm(bodies[0].az + 180), alt: null };
    return bodies.find((b) => b.name === key);
  }
  function renderTargets() {
    const box = $("targets");
    box.textContent = "";
    for (const t of targets()) {
      const b = document.createElement("button"), s = document.createElement("small");
      b.className = "focusable";
      b.textContent = t.name;
      s.textContent = t.note;
      b.append(s);
      b.addEventListener("click", () => { run.target = t.key; run.targetName = t.name; aim(); });
      box.append(b);
    }
    if (!run.place) {
      const p = document.createElement("p");
      p.className = "warn";
      p.textContent = "Waiting for the phone’s location. With it you can test against the Sun, Moon or stars.";
      box.append(p);
    }
    if (current === "target-view") Glasses.focusFirst();
  }

  function aim() {
    const n = run.readings.length, where = place(run.target);
    $("aim-title").textContent = ["Line up", "Line up again", "One last time"][n];
    $("aim-text").textContent = run.target === "Shadow" ? "Face your shadow. Put the line along it, straight away from your feet."
      : run.target === "Spot" ? (n ? "Put the ring on the same spot, from the same place." : "Pick something far away. Put the ring on it.")
      : `Put ${run.targetName.replace("The", "the")} in the ring. It is ${Math.round(where.alt)}° up in the ${Sky.wind(where.az)}.`;
    show("aim-view");
  }
  function take() {
    const a = head.average(500), look = head.look();
    if (!a || look.age > 1000) return fail("The motion readings stopped. Open the app again and retry.");
    const t = place(run.target);
    run.readings.push({ az: a.rawAz, off: t ? Head.diff(a.rawAz, t.az) : null, altOff: t && t.alt != null ? a.alt - t.alt : null });
    if (run.readings.length === 3) return finish();
    const spin = run.readings.length === 1;
    $("move-title").textContent = spin ? "Turn around once" : "Walk about for a minute";
    $("move-text").textContent = spin ? "A slow full circle on the spot." : "Look around normally, then come back to the same place.";
    show("move-view");
    countdown($("move-count"), spin ? 15 : WALK_S, aim);
  }

  function verdict(r) {
    if (r.off != null && r.worst <= 5) return ["Good: a true compass", ""];
    if (r.spread <= 3) return [r.off != null ? "Good after lining up once" : "Steady. North not checked", r.off != null ? "" : "mid"];
    if (r.spread <= 8) return ["Drifts a little", "mid"];
    return ["Not steady enough", "bad"];
  }
  function finish() {
    const R = run.readings, known = R[0].off != null;
    // For a fixed spot, compare with the first reading; for a known direction, with the truth
    // (which also takes out how far the Sun or star moved meanwhile).
    const v = R.map((x) => (known ? Head.diff(x.off, R[0].off) : Head.diff(x.az, R[0].az)));
    const r = {
      at: Date.now(), target: run.targetName, absolute: run.absolute, hz: run.hz, level: run.level, angles: run.angles,
      off: known ? R[0].off : null, worst: known ? Math.max(...R.map((x) => Math.abs(x.off))) : null, altOff: R[0].altOff,
      spin: v[1], minute: Head.diff(v[2], v[1]), spread: Math.max(...v) - Math.min(...v), stillDrift: run.stillDrift,
      accuracy: run.accuracy, paused: run.paused,
    };
    try { localStorage.setItem(STORE, JSON.stringify(r)); } catch {}
    end();
    showResult(r);
  }
  function showResult(r) {
    const deg = (x) => (x == null ? "not checked" : `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(1)}°`);
    const [text, cls] = verdict(r);
    $("verdict").textContent = text;
    $("verdict").className = "title verdict " + cls;
    const rows = [
      ["Glasses call it a compass", r.absolute ? "yes" : "no"],
      [`Off from true (${r.target})`, deg(r.off)],
      ["After a full turn", deg(r.spin)],
      ["After a minute", deg(r.minute)],
      ["Holding still 10 s", deg(r.stillDrift)],
      ["Level / height error", `${deg(r.level)} / ${r.altOff == null ? "–" : deg(r.altOff)}`],
      ["Readings a second", Math.round(r.hz)],
      ["Phone location", r.accuracy == null ? "none" : `±${Math.round(r.accuracy)} m`],
    ];
    if (r.paused) rows.push(["Display went off", "yes, retest"]);
    $("rows").textContent = "";
    for (const [k, val] of rows) {
      const dt = document.createElement("dt"), dd = document.createElement("dd");
      dt.textContent = k; dd.textContent = val;
      $("rows").append(dt, dd);
    }
    show("result-view");
  }

  document.addEventListener("visibilitychange", () => { if (document.hidden && run) run.paused = true; });
  window.addEventListener("pagehide", end);
  $("start-btn").addEventListener("click", start);
  $("aim-btn").addEventListener("click", take);
  $("again-btn").addEventListener("click", () => history.back());
  $("last-btn").addEventListener("click", () => { try { showResult(JSON.parse(localStorage.getItem(STORE))); } catch {} });
  $("last-btn").hidden = !localStorage.getItem(STORE);
})();
