// Which place is in front of you, and lining labels up from one sign. No screen code here, so it can be
// tested on its own. Angles are degrees clockwise from north, distances metres.
(function (root) {
  const R = Math.PI / 180, M = 111320; // metres in a degree of latitude
  const norm = (d) => ((d % 360) + 360) % 360;
  const diff = (a, b) => norm(a - b + 180) - 180;

  // b as seen from a: metres east and north, distance, bearing.
  function from(a, b) {
    const e = (b.lng - a.lng) * M * Math.cos(a.lat * R), n = (b.lat - a.lat) * M;
    return { e, n, d: Math.hypot(e, n), az: norm(Math.atan2(e, n) / R) };
  }
  const moved = (p, e, n) => ({ ...p, lat: p.lat + n / M, lng: p.lng + e / (M * Math.cos(p.lat * R)) });

  // Every place with its distance and how far right (+) or left (-) of your gaze it is, nearest first.
  function around(places, pos, az) {
    return places.map((p) => { const f = from(pos, p); return { ...p, d: f.d, az: f.az, off: az == null ? null : diff(f.az, az) }; })
      .sort((a, b) => a.d - b.d);
  }

  // The place you look at, and the next one on each side. `reach`: how far a label may be.
  // A near shopfront fills more of the view than a far one, so near places get a wider angle; of places
  // behind each other the nearer wins. `keep`: the id shown now, which stays unless another is clearly better.
  function gaze(list, reach, keep) {
    const near = list.filter((p) => p.d <= reach && Math.abs(p.off) <= 75);
    const half = (p) => Math.max(7, Math.min(25, Math.atan2(4, Math.max(4, p.d)) / R));
    let here = null, best = Infinity;
    for (const p of near) {
      const a = Math.abs(p.off) / half(p);
      if (a > (p.id === keep ? 1.2 : 1)) continue;
      const score = a + p.d / 40 - (p.id === keep ? 0.3 : 0);
      if (score < best) { best = score; here = p; }
    }
    const mid = here ? here.off : 0;
    let left = null, right = null;
    for (const p of near) {
      if (p === here) continue;
      if (p.off < mid && (!left || p.off > left.off)) left = p;
      if (p.off > mid && (!right || p.off < right.off)) right = p;
    }
    return { here, left, right };
  }

  const plain = (s) => String(s || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  // 0..1, how alike two names are, whatever the accents and spaces (shared letter pairs).
  function alike(a, b) {
    a = plain(a); b = plain(b);
    if (!a || !b) return 0;
    if (a === b) return 1;
    const [s, l] = a.length < b.length ? [a, b] : [b, a];
    if (s.length >= 4 && l.includes(s)) return 0.85;
    if (s.length < 2) return 0;
    const pairs = new Map();
    for (let i = 0; i < a.length - 1; i++) pairs.set(a.slice(i, i + 2), (pairs.get(a.slice(i, i + 2)) || 0) + 1);
    let same = 0;
    for (let i = 0; i < b.length - 1; i++) { const k = b.slice(i, i + 2), n = pairs.get(k) || 0; if (n) { same++; pairs.set(k, n - 1); } }
    return (2 * same) / (a.length + b.length - 2);
  }
  // The place a sign belongs to, or null unless one stands out. Looking the right way only breaks ties,
  // because the direction is what we are trying to fix. `list` comes from around().
  function matchSign(sign, list) {
    const scored = list.map((p) => {
      const name = Math.max(alike(sign.original, p.name), alike(sign.latin, p.name), alike(sign.english, p.name));
      return { p, name, score: name + 0.1 * alike(sign.kind, p.kind) - (p.off == null ? 0 : Math.abs(p.off) / 900) - p.d / 2000 };
    }).filter((s) => s.name >= 0.55).sort((a, b) => b.score - a.score);
    if (!scored.length) return null;
    return scored[1] && scored[0].score - scored[1].score < 0.08 ? null : scored[0].p;
  }

  // You look at `place` while the glasses say `az` and the phone says `pos` (accuracy `acc`). Both can be
  // wrong and one sign can't tell which. A small miss fits the phone being a few metres out, so move
  // the position; a miss too large for that, or a heading that isn't a compass, means turning the heading.
  // Returns {e, n} metres to add to the position, or {turn} degrees to add to the heading.
  function lineUp(place, pos, acc, az, compass) {
    const f = from(pos, place);
    if (compass) {
      const d = Math.max(f.d, 4);
      const e = f.e - d * Math.sin(az * R), n = f.n - d * Math.cos(az * R);
      if (Math.hypot(e, n) <= Math.max(12, Math.min(40, (acc || 0) * 1.5))) return { e, n };
    }
    return { turn: diff(f.az, az) };
  }

  root.StreetGeo = { from, moved, around, gaze, alike, matchSign, lineUp, norm, diff };
})(typeof window === "undefined" ? globalThis : window);
