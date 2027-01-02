// Compass and head-direction test. Answers, on Tal's own glasses, what the star map and the street
// places finder depend on: is the heading a true compass, how far off is it, does it stay put?
// The known direction is the Sun's (through the wearer's shadow: never ask anyone to look at the
// Sun), the Moon, a planet or a bright star, worked out from the phone's location and the time.
(function () {
  const $ = (id) => document.getElementById(id);
  const STORE = "compass.last.v1", SENT = "Result sent. On your Mac: metappss.com/compass/result";
  const WALK_S = 60;
  // Indoors: line up on the iPhone's Compass app at four headings, then north again after a walk.
  // Looking up and leaning must not move the heading; a last hold shows whether it drifts.
  const TURNS = [["north", 0], ["east", 90], ["south", 180], ["west", 270], ["north", 0]];
  const NODS = [["up", "Look up", "Still facing north, look up at the ceiling and hold."], ["tilt", "Lean your head right", "Face north, look ahead, and lean your head towards your right shoulder."]];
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

  // The plain event, where the glasses also send one, to compare with the compass one.
  let plain = null;
  window.addEventListener("deviceorientation", (e) => { if (run && !e.absolute && typeof e.alpha === "number") plain = e.alpha; });
  const r1 = (x) => Math.round(x * 10) / 10;
  function onLook(look) {
    if (!run) return;
    // Once a second, the whole run: seconds, step, raw angles, plain alpha.
    const t = (performance.now() - run.t0) / 1000;
    if (t >= run.log.length) run.log.push([r1(t), current.replace("-view", "") + run.readings.length, ...look.angles.map(r1), plain == null ? null : r1(plain)]);
    run.events++;
    run.absolute = look.absolute;
    if (run.still) { run.still.push({ az: look.rawAz, alt: look.rawAlt }); run.first.push(look.angles); }
    if (run.hold) run.hold.push(look.angles);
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
    plain = null;
    run = { t0: performance.now(), log: [], events: 0, still: null, first: [], hold: null, paused: false, place: null, accuracy: null, readings: [] };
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
    $("still-title").textContent = "Look straight ahead";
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
  const targets = () => (run.place ? Sky.guides(run.place, new Date()) : []).concat({ key: "Phone", name: "iPhone compass", note: "Works indoors" }, { key: "Spot", name: "Any fixed spot", note: "Steadiness only" });
  // Where the target is at this moment: {az, alt}, or null for a fixed spot.
  const place = (key) => (key === "Spot" || key === "Phone" || !run.place ? null : Sky.guide(key, run.place, new Date()));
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
      p.textContent = "Waiting for the phone’s location. It is needed for the Sun, Moon and stars only.";
      box.append(p);
    }
    if (current === "target-view") Glasses.focusFirst();
  }

  function aimPhone() {
    const nod = NODS[run.readings.length - TURNS.length];
    $("aim-view").classList.toggle("nod", !!nod);
    $("aim-btn").textContent = nod ? "Pinch while holding" : "Pinch when lined up";
    if (nod) { $("aim-title").textContent = nod[1]; $("aim-text").textContent = nod[2]; return show("aim-view"); }
    const [name, deg] = TURNS[run.readings.length];
    $("aim-title").textContent = `Face ${name}${run.readings.length === 4 ? " again" : ""}: ${deg}° on the iPhone`;
    $("aim-text").textContent = run.readings.length ? `Turn your whole body with the phone, until it reads ${deg}°. Look straight ahead.`
      : "Hold the phone flat at arm’s length, top edge away from you. Turn until it reads 0°, then look straight ahead.";
    show("aim-view");
  }
  function aim() {
    if (run.target === "Phone") return aimPhone();
    $("aim-view").classList.remove("nod");
    $("aim-btn").textContent = "Pinch when lined up";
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
    if (run.target === "Phone") {
      const i = run.readings.length, nod = NODS[i - TURNS.length];
      run.readings.push({ kind: nod ? nod[0] : "level", az: nod ? 0 : TURNS[i][1], samples: head.samples(500) });
      if (run.readings.length === TURNS.length + NODS.length) return lastHold();
      if (run.readings.length > 4) return aim();
      if (run.readings.length < 4) return aim();
      $("move-title").textContent = "Walk about for a minute";
      $("move-text").textContent = "Look around normally, then come back to the same place.";
      show("move-view");
      return countdown($("move-count"), WALK_S, aim);
    }
    const t = place(run.target);
    run.readings.push({ az: a.rawAz, off: t ? Head.diff(a.rawAz, t.az) : null, altOff: t && t.alt != null ? a.rawAlt - t.alt : null });
    if (run.readings.length === 3) return finish();
    const spin = run.readings.length === 1;
    $("move-title").textContent = spin ? "Turn around once" : "Walk about for a minute";
    $("move-text").textContent = spin ? "A slow full circle on the spot." : "Look around normally, then come back to the same place.";
    show("move-view");
    countdown($("move-count"), spin ? 15 : WALK_S, aim);
  }

  function verdict(r) {
    // By phone and by eye each reading is only good to about 5°, so the limits are wider.
    if (r.turns) {
      if (r.worst <= 10) return ["Good at home: a true compass", ""];
      if (r.spread <= 10) return ["Good at home after lining up", ""];
      if (r.spread <= 20) return ["Uneven at home. Try outdoors", "mid"];
      return ["Not reliable here. Try outdoors", "bad"];
    }
    if (r.off != null && r.worst <= 5) return ["Good: a true compass", ""];
    if (r.spread <= 3) return [r.off != null ? "Good after lining up once" : "Steady. North not checked", r.off != null ? "" : "mid"];
    if (r.spread <= 8) return ["Drifts a little", "mid"];
    return ["Not steady enough", "bad"];
  }
  function lastHold() {
    $("still-title").textContent = "Look straight ahead again";
    show("still-view");
    countdown($("still-count"), 4, () => { // time to straighten up after the lean
      const held = [];
      run.hold = held;
      countdown($("still-count"), 10, () => { run.hold = null; finishPhone(held); });
    });
  }
  // Heading change over a hold: last fifth against first fifth.
  function holdDrift(samples) {
    const n = Math.max(1, Math.floor(samples.length / 5)), az = (list) => Head.direction(Head.meanBasis(list)).az;
    return samples.length < 5 ? null : Head.diff(az(samples.slice(-n)), az(samples.slice(0, n)));
  }
  function finishPhone(held) {
    const view = run.readings.map((x) => Head.direction(Head.meanBasis(x.samples)));
    const off = view.map((v, i) => Head.diff(v.az, run.readings[i].az)), rel = off.map((x) => Head.diff(x, off[0]));
    const mid = off[0] + rel.slice(0, 4).reduce((a, b) => a + b, 0) / 4, five = rel.slice(0, 5);
    done({
      off: Head.diff(mid, 0), worst: Math.max(...off.slice(0, 5).map(Math.abs)), altOff: null, turns: off.slice(0, 4), minute: rel[4], spread: Math.max(...five) - Math.min(...five),
      level: view[0].alt, stillDrift: holdDrift(run.first), endDrift: holdDrift(held),
      upMove: Head.diff(off[5], off[4]), leanMove: Head.diff(off[6], off[4]), upAlt: view[5].alt, leanRoll: view[6].roll,
      raw: run.readings.map((x) => x.samples.at(-1).map(r1)),
    });
  }
  function done(part) {
    const r = {
      at: Date.now(), target: run.targetName, absolute: run.absolute, hz: run.hz, level: run.level, angles: run.angles,
      stillDrift: run.stillDrift, accuracy: run.accuracy, paused: run.paused, ...part,
    };
    r.log = run.log;
    try { localStorage.setItem(STORE, JSON.stringify(r)); } catch {}
    end();
    showResult(r);
    send();
  }
  // The result is kept on the site too, so it can be copied from the Mac (/compass/result.html)
  // instead of typed. One that didn't get there is sent again when the app opens or comes back.
  const last = () => { try { return JSON.parse(localStorage.getItem(STORE)); } catch { return null; } };
  let sending = false;
  async function send() {
    const r = last();
    if (!r || r.sent || sending) return;
    sending = true;
    say("Sending it to your Mac…");
    let why = "no connection";
    try {
      const res = await fetch("/api/compass/result", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(r) });
      why = res.ok ? "" : `error ${res.status}`;
      if (!why && last()?.at === r.at) localStorage.setItem(STORE, JSON.stringify({ ...r, sent: true }));
    } catch {}
    sending = false;
    say(why ? `Not sent (${why}). Open this app again to retry.` : SENT);
    if (!why && last()?.at !== r.at) send();
  }
  const say = (text) => { $("sent").textContent = $("sent-start").textContent = text; };
  function finish() {
    const R = run.readings, known = R[0].off != null;
    // For a fixed spot, compare with the first reading; for a known direction, with the truth
    // (which also takes out how far the Sun or star moved meanwhile).
    const v = R.map((x) => (known ? Head.diff(x.off, R[0].off) : Head.diff(x.az, R[0].az)));
    done({
      off: known ? R[0].off : null, worst: known ? Math.max(...R.map((x) => Math.abs(x.off))) : null, altOff: R[0].altOff,
      spin: v[1], minute: Head.diff(v[2], v[1]), spread: Math.max(...v) - Math.min(...v),
    });
  }
  function showResult(r) {
    const deg = (x) => (x == null ? "not checked" : `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(1)}°`);
    const [text, cls] = verdict(r);
    $("verdict").textContent = text;
    $("verdict").className = "title verdict " + cls;
    const rows = [
      ["Glasses call it a compass", r.absolute ? "yes" : "no"],
      ...(r.turns ? [["Off from the iPhone, average", deg(r.off)], ["At N / E / S / W", r.turns.map((x) => Math.round(x)).join(" / ")]]
        : [[`Off from true (${r.target})`, deg(r.off)], ["After a full turn", deg(r.spin)]]),
      ["After a minute", deg(r.minute)],
      r.turns ? ["Holding still, start / end", `${deg(r.stillDrift)} / ${deg(r.endDrift)}`] : ["Holding still 10 s", deg(r.stillDrift)],
      ["Level / height error", `${deg(r.level)} / ${r.altOff == null ? "–" : deg(r.altOff)}`],
      ...(r.turns ? [["Moved by looking up / leaning", `${deg(r.upMove)} / ${deg(r.leanMove)}`]] : []),
      ["Readings a second", Math.round(r.hz)],
      ["Phone location", r.accuracy == null ? "none" : `±${Math.round(r.accuracy)} m`],
    ];
    if (r.paused) rows.push(["Display went off", "yes, retest"]);
    $("sent").textContent = r.sent ? SENT : "";
    $("rows").textContent = "";
    for (const [k, val] of rows) {
      const dt = document.createElement("dt"), dd = document.createElement("dd");
      dt.textContent = k; dd.textContent = val;
      $("rows").append(dt, dd);
    }
    show("result-view");
  }

  document.addEventListener("visibilitychange", () => { if (document.hidden) { if (run) run.paused = true; } else if (!run) send(); });
  window.addEventListener("pagehide", end);
  $("start-btn").addEventListener("click", start);
  $("aim-btn").addEventListener("click", take);
  $("again-btn").addEventListener("click", () => history.back());
  $("last-btn").addEventListener("click", () => { const r = last(); if (r) { showResult(r); send(); } });
  $("last-btn").hidden = !localStorage.getItem(STORE);
  send();
})();
