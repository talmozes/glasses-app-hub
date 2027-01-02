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
// The glasses don't follow the web standard's axes: on Tal's (2 Jan 2027) the heading came out mirrored
// (right counted as left), so alpha is taken clockwise. The compass test works out the exact axes from a
// few head poses (Head.fit) and keeps them on the device (Head.saveFrame); every app then uses them.
//
// Meta doesn't promise a true compass: `absolute` says whether the browser calls it one. Without it
// the zero direction is random each time the sensor starts, so a line-up is kept in memory only;
// with it, the line-up is remembered on this device.
(function (root) {
  const R = Math.PI / 180, KEY = "head.lineup.v2", FRAME = "head.frame.v1";
  const norm = (d) => ((d % 360) + 360) % 360;
  const diff = (a, b) => norm(a - b + 180) - 180; // a - b, in -180..180

  // A frame says how to read the angles: the sign of each, and which sensor axes are the wearer's right and up.
  const DEFAULT = { s: [-1, 1, 1], r: [1, 0, 0], u: [0, 1, 0] };
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  let frame = DEFAULT;
  try { const f = JSON.parse(localStorage.getItem(FRAME)); if (f && f.s && f.r && f.u) frame = f; } catch {}
  function saveFrame(f) {
    frame = f || DEFAULT;
    try { if (f) localStorage.setItem(FRAME, JSON.stringify(f)); else localStorage.removeItem(FRAME); localStorage.removeItem(KEY); } catch {}
  }

  // Angles -> the display's right, up and forward directions as [east, north, up].
  // Display upright in front of the eye: alpha 0, beta 90, gamma 0 looks level to the north.
  function basis(alpha, beta, gamma, f = frame) {
    const a = f.s[0] * alpha * R, b = f.s[1] * beta * R, g = f.s[2] * gamma * R;
    const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b), cg = Math.cos(g), sg = Math.sin(g);
    const x = [ca * cg - sa * sb * sg, cg * sa + ca * sb * sg, -cb * sg], y = [-cb * sa, ca * cb, sb];
    const z = [cg * sa * sb + ca * sg, sa * sg - ca * cg * sb, cb * cg];
    const at = (v) => [0, 1, 2].map((i) => x[i] * v[0] + y[i] * v[1] + z[i] * v[2]);
    return { right: at(f.r), up: at(f.u), fwd: at(cross(f.u, f.r)) };
  }
  function direction(b) {
    return {
      az: norm(Math.atan2(b.fwd[0], b.fwd[1]) / R),
      alt: Math.asin(Math.max(-1, Math.min(1, b.fwd[2]))) / R,
      roll: Math.atan2(-b.right[2], b.up[2]) / R,
    };
  }
  // Mean view over several raw readings.
  function meanBasis(samples, f = frame) {
    const all = samples.map((a) => basis(...a, f)), sum = (k) => unit([0, 1, 2].map((i) => all.reduce((t, b) => t + b[k][i], 0)));
    return { right: sum("right"), up: sum("up"), fwd: sum("fwd") };
  }
  // Finds the frame that explains known poses. poses: [{kind: "level", az, samples} (level, facing az), ...,
  // {kind: "up", az, samples} (facing az, head tipped up), {kind: "tilt", az, samples} (head leaned to the right)].
  // Returns {frame, error (mean degrees), offset (heading read minus true)}.
  function fit(poses) {
    const axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [-1, 0, 0], [0, -1, 0], [0, 0, -1]], found = [];
    const apart = (a, b) => Math.acos(Math.max(-1, Math.min(1, dot(a, b)))) / R;
    for (const sa of [-1, 1]) for (const sb of [1, -1]) for (const sg of [1, -1]) for (const r of axes) for (const u of axes) {
      if (dot(r, u)) continue;
      const f = { s: [sa, sb, sg], r, u }, got = poses.map((p) => ({ p, b: meanBasis(p.samples, f) }));
      let e = 0, n = 0;
      for (const { p, b } of got) if (p.kind === "level") { const d = (direction(b).az - p.az) * R; e += Math.sin(d); n += Math.cos(d); }
      const offset = Math.atan2(e, n) / R;
      const errors = got.map(({ p, b }) => {
        const az = p.az + offset, right = [Math.cos(az * R), -Math.sin(az * R), 0], ahead = [Math.sin(az * R), Math.cos(az * R), 0];
        if (p.kind === "up") return b.fwd[2] > 0.15 ? apart(b.right, right) : 90;
        if (p.kind === "tilt") return dot(b.up, right) > 0.1 ? apart(b.fwd, ahead) : 90;
        return (apart(b.fwd, ahead) + apart(b.up, [0, 0, 1])) / 2;
      });
      const odd = [sa !== DEFAULT.s[0], sb !== 1, sg !== 1, r[0] !== 1, u[1] !== 1].filter(Boolean).length;
      const error = errors.reduce((t, v) => t + v, 0) / errors.length;
      found.push({ frame: f, error, offset, rank: error + odd * 0.3 + Math.abs(offset) * 0.02 }); // ties: the plainer one, nearer north
    }
    return found.sort((a, b) => a.rank - b.rank)[0];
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
    let on = false, sawAbsolute = false, last = null, recent = [], offset = 0, tilt = 0, lined = false, soft = null;

    function restore() {
      offset = 0; tilt = 0; lined = false; soft = null;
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
        if (Math.abs(t) < 12) tilt = t;                 // more than that is a wrong target, not a tilt
      }
      offset = diff(az, average().tipAz); lined = true;
      try { localStorage.setItem(KEY, JSON.stringify({ tilt, offset: sawAbsolute ? offset : null, at: Date.now() })); } catch {}
      return true;
    }
    function clearLineUp() { offset = 0; tilt = 0; lined = false; try { localStorage.removeItem(KEY); } catch {} }
    return { start, stop, look, average, samples, lineUp, clearLineUp };
  }

  root.Head = { create, basis, meanBasis, direction, norm, diff, fit, saveFrame };
})(typeof window === "undefined" ? globalThis : window);
