// Which way the head points, from the glasses' motion sensors. Shared by every app that puts
// things in their real direction (compass test, star map, street places).
//
//   const head = Head.create({ onLook(look) {} });
//   await head.start()     from a pinch only (asks permission). Returns "ok" | "denied" | "unsupported"
//   head.stop()            always call it when the view closes
//   head.look()            latest {az, alt, roll, absolute, lined, basis, age, rawAz, rawAlt} or null.
//                          az: degrees clockwise from north once lined up; alt: degrees above level;
//                          basis: the display's right, up, fwd as [east, north, up], smoothed for drawing
//   head.average(ms)       mean {az, alt, rawAz, rawAlt} over the last ms (up to 2 s), for a pinch
//   head.lineUp(az, alt)   "I am looking at this now": corrects every later az, and the height if alt is given
//   head.clearLineUp()
//   head.samples(ms)       the raw [alpha, beta, gamma] readings of the last ms (compass test only)
//
// The glasses' angles are not the web standard's (two runs on Tal's pair, 2 Jan 2027): alpha is a plain
// compass heading of where the face points, counted clockwise, and doesn't change when the head leans.
// beta and gamma do give up, down and lean as in the standard. Read as the standard says, turns come out
// mirrored and a lean swings the heading by 50 degrees or more.
//
// Meta doesn't promise a true compass: `absolute` says whether the browser calls it one. Without it
// the zero direction is random each time the sensor starts, so a line-up is kept in memory only;
// with it, the line-up is remembered on this device.
(function (root) {
  const R = Math.PI / 180, KEY = "head.lineup.v3";
  const norm = (d) => ((d % 360) + 360) % 360;
  // With the head level the sensor reads 14° down; a line-up on something in the sky replaces this.
  const SIT = 14;
  const diff = (a, b) => norm(a - b + 180) - 180; // a - b, in -180..180

  // Angles -> the display's right, up and forward directions as [east, north, up].
  function basis(alpha, beta, gamma) {
    const cb = Math.cos(beta * R), sb = Math.sin(beta * R), cg = Math.cos(gamma * R), sg = Math.sin(gamma * R);
    // How much of each display direction points up, from beta and gamma.
    const rz = -cb * sg, uz = sb, fz = -cb * cg, level = Math.sqrt(Math.max(1e-9, 1 - rz * rz));
    // Ahead and right along the ground, from the heading; v is straight up, squared off to right.
    const sa = Math.sin(alpha * R), ca = Math.cos(alpha * R), h = [sa, ca, 0];
    const right = [ca * level, -sa * level, rz], v = [-ca * rz, sa * rz, level];
    const p = uz / level, q = fz / level;
    return { right, fwd: [0, 1, 2].map((i) => p * h[i] + q * v[i]), up: [0, 1, 2].map((i) => p * v[i] - q * h[i]) };
  }
  function direction(b) {
    return {
      az: norm(Math.atan2(b.fwd[0], b.fwd[1]) / R),
      alt: Math.asin(Math.max(-1, Math.min(1, b.fwd[2]))) / R,
      roll: Math.atan2(-b.right[2], b.up[2]) / R,
    };
  }
  // Mean view over several raw readings.
  function meanBasis(samples) {
    const all = samples.map((a) => basis(...a)), sum = (k) => unit([0, 1, 2].map((i) => all.reduce((t, b) => t + b[k][i], 0)));
    return { right: sum("right"), up: sum("up"), fwd: sum("fwd") };
  }
  const turn = ([e, n, u], az) => { const c = Math.cos(az * R), s = Math.sin(az * R); return [e * c + n * s, n * c - e * s, u]; };

  // Lean the view up or down by a fixed angle (the display isn't exactly in line with the sensor).
  function tip(b, t) {
    const c = Math.cos(t * R), s = Math.sin(t * R);
    return { right: b.right, fwd: b.fwd.map((v, i) => v * c + b.up[i] * s), up: b.up.map((v, i) => v * c - b.fwd[i] * s) };
  }
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const unit = (a) => { const n = Math.hypot(...a) || 1; return a.map((v) => v / n); };
  // Steady when the head is still, quick when it turns.
  function smooth(from, to) {
    const moved = Math.acos(Math.max(-1, Math.min(1, dot(from.fwd, to.fwd)))) / R + Math.acos(Math.max(-1, Math.min(1, dot(from.up, to.up)))) / R;
    const k = Math.min(1, 0.18 + moved * 0.4), mix = (a, b) => a.map((v, i) => v + (b[i] - v) * k);
    const fwd = unit(mix(from.fwd, to.fwd)), u = mix(from.up, to.up), d = dot(u, fwd), up = unit(u.map((v, i) => v - d * fwd[i]));
    return { fwd, up, right: [fwd[1] * up[2] - fwd[2] * up[1], fwd[2] * up[0] - fwd[0] * up[2], fwd[0] * up[1] - fwd[1] * up[0]] };
  }

  function create({ onLook, target = root } = {}) {
    let on = false, sawAbsolute = false, last = null, recent = [], offset = 0, tilt = SIT, lined = false, soft = null;

    function restore() {
      offset = 0; tilt = SIT; lined = false; soft = null;
      try {
        const s = JSON.parse(localStorage.getItem(KEY));
        if (s && Number.isFinite(s.tilt)) tilt = s.tilt;                      // how the glasses sit: always the same
        if (sawAbsolute && s && Number.isFinite(s.offset)) { offset = s.offset; lined = true; }
      } catch {}
    }
    function onEvent(e) {
      if (![e.alpha, e.beta, e.gamma].every((v) => typeof v === "number" && Number.isFinite(v))) return;
      const absolute = e.type === "deviceorientationabsolute" || e.absolute === true;
      if (sawAbsolute && !absolute) return;             // both events fire: keep the compass one
      if (absolute && !sawAbsolute) { sawAbsolute = true; recent = []; restore(); }
      const b = basis(e.alpha, e.beta, e.gamma), raw = direction(b), at = performance.now();
      last = { raw, b, absolute, at, angles: [e.alpha, e.beta, e.gamma] };
      soft = soft ? smooth(soft, b) : b;
      recent.push({ at, fwd: b.fwd, up: b.up, angles: last.angles });
      while (recent.length > 1 && at - recent[0].at > 2000) recent.shift();
      if (onLook) onLook(look());
    }
    function look() {
      if (!last) return null;
      const b = tip(soft, tilt), d = direction(b);
      return {
        az: norm(d.az + offset), alt: d.alt, roll: d.roll, rawAz: last.raw.az, rawAlt: last.raw.alt,
        absolute: last.absolute, lined, angles: last.angles, age: performance.now() - last.at,
        basis: { right: turn(b.right, offset), up: turn(b.up, offset), fwd: turn(b.fwd, offset) },
      };
    }
    function average(ms = 500) {
      const now = performance.now(), got = recent.filter((r) => now - r.at <= ms);
      if (!got.length) return null;
      const sum = (k) => [0, 1, 2].map((i) => got.reduce((t, r) => t + r[k][i], 0) / got.length);
      const b = { right: [1, 0, 0], fwd: sum("fwd"), up: sum("up") }, raw = direction(b), fixed = direction(tip(b, tilt));
      return { rawAz: raw.az, rawAlt: raw.alt, tipAz: fixed.az, az: norm(fixed.az + offset), alt: fixed.alt, samples: got.length };
    }
    const samples = (ms = 500) => { const now = performance.now(); return recent.filter((r) => now - r.at <= ms).map((r) => r.angles); };
    async function start() {
      if (on) return "ok";
      const E = root.DeviceOrientationEvent;
      if (!E) return "unsupported";
      if (typeof E.requestPermission === "function") {
        try { if ((await E.requestPermission()) !== "granted") return "denied"; } catch { return "denied"; }
      }
      if (on) return "ok";
      on = true; sawAbsolute = false; last = null; recent = []; restore();
      target.addEventListener("deviceorientationabsolute", onEvent);
      target.addEventListener("deviceorientation", onEvent);
      return "ok";
    }
    function stop() {
      on = false; last = null; recent = [];
      target.removeEventListener("deviceorientationabsolute", onEvent);
      target.removeEventListener("deviceorientation", onEvent);
    }
    function lineUp(az, alt = null) {
      if (!average()) return false;
      if (alt != null) {
        const t = alt - average().rawAlt;
        if (Math.abs(t) < 35) tilt = t;                 // more than that is a wrong target, not a tilt
      }
      offset = diff(az, average().tipAz); lined = true;
      try { localStorage.setItem(KEY, JSON.stringify({ tilt, offset: sawAbsolute ? offset : null, at: Date.now() })); } catch {}
      return true;
    }
    function clearLineUp() { offset = 0; tilt = SIT; lined = false; try { localStorage.removeItem(KEY); } catch {} }
    return { start, stop, look, average, samples, lineUp, clearLineUp };
  }

  root.Head = { create, basis, meanBasis, direction, norm, diff };
})(typeof window === "undefined" ? globalThis : window);
