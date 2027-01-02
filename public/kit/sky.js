// Where things are in the sky, worked out on the glasses (no network). Angles in degrees.
// Sun, Moon and planets: Paul Schlyter's method ("How to compute planetary positions"),
// good to a few arc minutes, far finer than head tracking needs.
//   Sky.altaz(ra, dec, place, date)  -> {az, alt}   ra/dec of date; az from true north, clockwise
//   Sky.precess(ra, dec, date)       -> [ra, dec]   J2000 catalogue position -> date
//   Sky.bodies(place, date)          -> [{name, az, alt, ra, dec, ...}]  Sun, Moon, naked-eye planets
//   Sky.guides(place, date)          -> [{key, name, note}]   known directions to line up on right now
//   Sky.guide(key, place, date)      -> {az, alt}   where to look for one of them (alt null for your shadow)
// place = {lat, lon}
(function (root) {
  const R = Math.PI / 180;
  const sin = (d) => Math.sin(d * R), cos = (d) => Math.cos(d * R), atan2 = (y, x) => Math.atan2(y, x) / R;
  const norm = (d) => ((d % 360) + 360) % 360;
  const days = (date) => date.getTime() / 86400000 + 2440587.5 - 2451543.5;

  const sidereal = (place, date) => norm(280.46061837 + 360.98564736629 * (days(date) - 1.5) + place.lon);

  function altaz(ra, dec, place, date) {
    const h = sidereal(place, date) - ra;
    const alt = Math.asin(sin(place.lat) * sin(dec) + cos(place.lat) * cos(dec) * cos(h)) / R;
    const az = norm(atan2(-cos(dec) * sin(h), sin(dec) * cos(place.lat) - cos(dec) * cos(h) * sin(place.lat)));
    return { az, alt };
  }

  function precess(ra, dec, date) {
    const t = (days(date) - 1.5) / 36525;
    const z1 = 0.6406161 * t, z2 = 0.6406161 * t, th = 0.5567530 * t;
    const a = cos(dec) * sin(ra + z1), b = cos(th) * cos(dec) * cos(ra + z1) - sin(th) * sin(dec);
    const c = sin(th) * cos(dec) * cos(ra + z1) + cos(th) * sin(dec);
    return [norm(atan2(a, b) + z2), Math.asin(c) / R];
  }

  function kepler(M, e) {
    let E = M + (e / R) * sin(M) * (1 + e * cos(M));
    for (let i = 0; i < 8; i++) E -= (E - (e / R) * sin(E) - M) / (1 - e * cos(E));
    return E;
  }
  // N, i, w, a, e, M and their change per day
  const EL = {
    Mercury: [48.3313, 3.24587e-5, 7.0047, 5e-8, 29.1241, 1.01444e-5, 0.387098, 0.205635, 5.59e-10, 168.6562, 4.0923344368],
    Venus: [76.6799, 2.4659e-5, 3.3946, 2.75e-8, 54.891, 1.38374e-5, 0.72333, 0.006773, -1.302e-9, 48.0052, 1.6021302244],
    Mars: [49.5574, 2.11081e-5, 1.8497, -1.78e-8, 286.5016, 2.92961e-5, 1.523688, 0.093405, 2.516e-9, 18.6021, 0.5240207766],
    Jupiter: [100.4542, 2.76854e-5, 1.303, -1.557e-7, 273.8777, 1.64505e-5, 5.20256, 0.048498, 4.469e-9, 19.895, 0.0830853001],
    Saturn: [113.6634, 2.3898e-5, 2.4886, -1.081e-7, 339.3939, 2.97661e-5, 9.55475, 0.055546, -9.499e-9, 316.967, 0.0334442282],
    Moon: [125.1228, -0.0529538083, 5.1454, 0, 318.0634, 0.1643573223, 60.2666, 0.0549, 0, 115.3654, 13.0649929509],
  };
  function orbit(name, d) {
    const [N0, Nd, i0, id, w0, wd, a, e0, ed, M0, Md] = EL[name];
    const N = N0 + Nd * d, inc = i0 + id * d, w = w0 + wd * d, e = e0 + ed * d, M = norm(M0 + Md * d);
    const E = kepler(M, e), xv = a * (cos(E) - e), yv = a * Math.sqrt(1 - e * e) * sin(E);
    const u = atan2(yv, xv) + w, r = Math.hypot(xv, yv);
    return {
      lon: atan2(sin(N) * cos(u) + cos(N) * sin(u) * cos(inc), cos(N) * cos(u) - sin(N) * sin(u) * cos(inc)),
      lat: Math.asin(sin(u) * sin(inc)) / R, r, M, N, w,
    };
  }
  function sunAt(d) {
    const w = 282.9404 + 4.70935e-5 * d, e = 0.016709 - 1.151e-9 * d, M = norm(356.047 + 0.9856002585 * d);
    const E = kepler(M, e), xv = cos(E) - e, yv = Math.sqrt(1 - e * e) * sin(E);
    return { lon: norm(atan2(yv, xv) + w), r: Math.hypot(xv, yv), M, w };
  }
  function toEq(x, y, z, d) {
    const ob = 23.4393 - 3.563e-7 * d, y2 = y * cos(ob) - z * sin(ob), z2 = y * sin(ob) + z * cos(ob);
    return { ra: norm(atan2(y2, x)), dec: atan2(z2, Math.hypot(x, y2)) };
  }

  function bodies(place, date) {
    const d = days(date), s = sunAt(d), out = [];
    const sx = s.r * cos(s.lon), sy = s.r * sin(s.lon);
    const add = (name, eq, extra) => out.push({ name, ...eq, ...altaz(eq.ra, eq.dec, place, date), ...extra });
    add("Sun", toEq(sx, sy, 0, d));

    const m = orbit("Moon", d), Lm = m.M + m.w + m.N, D = Lm - (s.M + s.w), F = Lm - m.N;
    const lon = m.lon - 1.274 * sin(m.M - 2 * D) + 0.658 * sin(2 * D) - 0.186 * sin(s.M) - 0.059 * sin(2 * m.M - 2 * D)
      - 0.057 * sin(m.M - 2 * D + s.M) + 0.053 * sin(m.M + 2 * D) + 0.046 * sin(2 * D - s.M) + 0.041 * sin(m.M - s.M)
      - 0.035 * sin(D) - 0.031 * sin(m.M + s.M) - 0.015 * sin(2 * F - 2 * D) + 0.011 * sin(m.M - 4 * D);
    const lat = m.lat - 0.173 * sin(F - 2 * D) - 0.055 * sin(m.M - F - 2 * D) - 0.046 * sin(m.M + F - 2 * D)
      + 0.033 * sin(F + 2 * D) + 0.017 * sin(2 * m.M + F);
    const r = m.r - 0.58 * cos(m.M - 2 * D) - 0.46 * cos(2 * D);
    const moonEq = toEq(cos(lon) * cos(lat), sin(lon) * cos(lat), sin(lat), d);
    const elong = norm(lon - s.lon);
    add("Moon", moonEq, { lit: (1 - cos(elong)) / 2, waxing: elong < 180 });
    const moon = out[1];
    moon.alt -= Math.asin(cos(moon.alt) / r) / R; // seen from the ground, not the Earth's centre

    const Mj = EL.Jupiter[9] + EL.Jupiter[10] * d, Ms = EL.Saturn[9] + EL.Saturn[10] * d;
    for (const name of ["Mercury", "Venus", "Mars", "Jupiter", "Saturn"]) {
      const p = orbit(name, d);
      if (name === "Jupiter") p.lon += -0.332 * sin(2 * Mj - 5 * Ms - 67.6) - 0.056 * sin(2 * Mj - 2 * Ms + 21) + 0.042 * sin(3 * Mj - 5 * Ms + 21) - 0.036 * sin(Mj - 2 * Ms) + 0.022 * cos(Mj - Ms) + 0.023 * sin(2 * Mj - 3 * Ms + 52) - 0.016 * sin(Mj - 5 * Ms - 69);
      if (name === "Saturn") { p.lon += 0.812 * sin(2 * Mj - 5 * Ms - 67.6) - 0.229 * cos(2 * Mj - 4 * Ms - 2) + 0.119 * sin(Mj - 2 * Ms - 3) + 0.046 * sin(2 * Mj - 6 * Ms - 69) + 0.014 * sin(Mj - 3 * Ms + 32); p.lat += -0.02 * cos(2 * Mj - 4 * Ms - 2) + 0.018 * sin(2 * Mj - 6 * Ms - 49); }
      add(name, toEq(p.r * cos(p.lon) * cos(p.lat) + sx, p.r * sin(p.lon) * cos(p.lat) + sy, p.r * sin(p.lat), d));
    }
    return out;
  }

  // Angle between two directions in the sky.
  function apart(a, b) {
    return Math.acos(Math.max(-1, Math.min(1, sin(a.alt) * sin(b.alt) + cos(a.alt) * cos(b.alt) * cos(a.az - b.az)))) / R;
  }
  const wind = (az) => ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"][Math.round(norm(az) / 45) % 8];

  // Known directions for lining up a compass. Never the Sun itself: by day you face your own shadow.
  const GUIDE_STARS = { Sirius: [101.287, -16.716], Vega: [279.235, 38.784], Arcturus: [213.915, 19.182], Capella: [79.172, 45.998] };
  function guide(key, place, date) {
    if (GUIDE_STARS[key]) return altaz(...precess(...GUIDE_STARS[key], date), place, date);
    const all = bodies(place, date);
    if (key === "Shadow") return { az: norm(all[0].az + 180), alt: null };
    return all.find((b) => b.name === key) || null;
  }
  function guides(place, date) {
    const list = [], all = bodies(place, date), sun = all[0], moon = all[1];
    const up = (b) => `${Math.round(b.alt)}° up, ${wind(b.az)}`;
    // Too high a Sun makes a stub of a shadow; too low and it is lost in other shadows.
    if (sun.alt > 4 && sun.alt < 62) list.push({ key: "Shadow", name: "My shadow", note: "Sun behind you" });
    const dark = sun.alt < -5;
    if (moon.alt > 5 && moon.alt < 65 && moon.lit > 0.08 && (dark || (moon.lit > 0.25 && apart(moon, sun) > 40))) list.push({ key: "Moon", name: "The Moon", note: up(moon) });
    if (dark) {
      for (const b of all) if (["Venus", "Jupiter"].includes(b.name) && b.alt > 8 && b.alt < 65) list.push({ key: b.name, name: b.name, note: up(b) });
      for (const name of Object.keys(GUIDE_STARS)) { const b = guide(name, place, date); if (b.alt > 15 && b.alt < 65) list.push({ key: name, name, note: up(b) }); }
    }
    return list.slice(0, 3);
  }

  root.Sky = { altaz, precess, bodies, apart, wind, norm, guides, guide };
})(typeof window === "undefined" ? globalThis : window);
