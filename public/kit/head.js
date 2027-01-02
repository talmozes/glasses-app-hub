// Which way the head points, from the glasses' motion sensors. Shared by every app that puts
// things in their real direction (compass test, star map, street places).
//
//   const head = Head.create({ onLook(look) {} });
//   await head.start()     from a pinch only (asks permission). Returns "ok" | "denied" | "unsupported"
//   head.stop()            always call it when the view closes
//   head.look()            latest {az, alt, roll, absolute, basis, age} or null. az: degrees clockwise
//                          from north once lined up; alt: degrees above level
//   head.average(ms)       mean direction over the last ms (up to 2 s), for a pinch
//   head.lineUp(az)        "I am looking at azimuth az now": corrects every later az
//   head.clearLineUp()
//
// Meta doesn't promise a true compass: `absolute` says whether the browser calls it one. Without it
// the zero direction is random each time the sensor starts, so a line-up is kept in memory only;
// with it, the line-up is remembered on this device.
(function (root) {
  const R = Math.PI / 180, KEY = "head.lineup.v1";
  const norm = (d) => ((d % 360) + 360) % 360;
  const diff = (a, b) => norm(a - b + 180) - 180; // a - b, in -180..180

  // W3C angles -> the display's right, up and forward directions as [east, north, up].
  // Display upright in front of the eye: alpha 0, beta 90, gamma 0 looks level to the north.
  function basis(alpha, beta, gamma) {
    const a = alpha * R, b = beta * R, g = gamma * R;
    const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b), cg = Math.cos(g), sg = Math.sin(g);
    return {
      right: [ca * cg - sa * sb * sg, cg * sa + ca * sb * sg, -cb * sg],
      up: [-cb * sa, ca * cb, sb],
      fwd: [-(cg * sa * sb + ca * sg), -(sa * sg - ca * cg * sb), -cb * cg],
    };
  }
  function direction(b) {
    return {
      az: norm(Math.atan2(b.fwd[0], b.fwd[1]) / R),
      alt: Math.asin(Math.max(-1, Math.min(1, b.fwd[2]))) / R,
      roll: Math.atan2(-b.right[2], b.up[2]) / R,
    };
  }
  const turn = ([e, n, u], az) => { const c = Math.cos(az * R), s = Math.sin(az * R); return [e * c + n * s, n * c - e * s, u]; };

  function create({ onLook, target = root } = {}) {
    let on = false, sawAbsolute = false, last = null, recent = [], offset = 0, lined = false;

    function restore() {
      offset = 0; lined = false;
      if (!sawAbsolute) return;
      try { const s = JSON.parse(localStorage.getItem(KEY)); if (s && Number.isFinite(s.offset)) { offset = s.offset; lined = true; } } catch {}
    }
    function onEvent(e) {
      if (![e.alpha, e.beta, e.gamma].every((v) => typeof v === "number" && Number.isFinite(v))) return;
      const absolute = e.type === "deviceorientationabsolute" || e.absolute === true;
      if (sawAbsolute && !absolute) return;             // both events fire: keep the compass one
      if (absolute && !sawAbsolute) { sawAbsolute = true; recent = []; restore(); }
      const b = basis(e.alpha, e.beta, e.gamma), raw = direction(b), at = performance.now();
      last = { raw, b, absolute, at, angles: [e.alpha, e.beta, e.gamma] };
      recent.push({ at, fwd: b.fwd });
      while (recent.length > 1 && at - recent[0].at > 2000) recent.shift();
      if (onLook) onLook(look());
    }
    function look() {
      if (!last) return null;
      const { raw, b } = last;
      return {
        az: norm(raw.az + offset), rawAz: raw.az, alt: raw.alt, roll: raw.roll, absolute: last.absolute, lined,
        angles: last.angles, age: performance.now() - last.at,
        basis: { right: turn(b.right, offset), up: turn(b.up, offset), fwd: turn(b.fwd, offset) },
      };
    }
    function average(ms = 500) {
      const now = performance.now(), got = recent.filter((r) => now - r.at <= ms);
      if (!got.length) return null;
      const s = [0, 0, 0];
      for (const r of got) for (let i = 0; i < 3; i++) s[i] += r.fwd[i];
      const rawAz = norm(Math.atan2(s[0], s[1]) / R);
      return { rawAz, az: norm(rawAz + offset), alt: Math.atan2(s[2], Math.hypot(s[0], s[1])) / R, samples: got.length };
    }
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
    function lineUp(az) {
      const a = average();
      if (!a) return false;
      offset = diff(az, a.rawAz); lined = true;
      if (sawAbsolute) try { localStorage.setItem(KEY, JSON.stringify({ offset, at: Date.now() })); } catch {}
      return true;
    }
    function clearLineUp() { offset = 0; lined = false; try { localStorage.removeItem(KEY); } catch {} }
    return { start, stop, look, average, lineUp, clearLineUp };
  }

  root.Head = { create, basis, direction, norm, diff };
})(typeof window === "undefined" ? globalThis : window);
