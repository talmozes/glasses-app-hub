// Draws the sky on a 600 x 600 canvas for one head direction.
//   StarSky.build(place, date)    -> sky: every star, constellation and planet as a direction
//   StarSky.draw(c, sky, view)    -> {hit, con}: what is in the middle
// view: {basis (from head.js), wide, hit, con (last frame's, so the choice doesn't flicker),
//        detail (an object: show its facts), goal {name, v, con?}, note}
(function () {
  const R = Math.PI / 180, INK = "#f2f6f8", QUIET = "#b8c4cc", CYAN = "#38d6ff", GOLD = "#ffc861", HOT = "#ff8a75";
  const FONT = "Inter, system-ui, -apple-system, Roboto, sans-serif";
  const SIGNS = { Ari: "♈", Tau: "♉", Gem: "♊", Cnc: "♋", Leo: "♌", Vir: "♍", Lib: "♎", Sco: "♏", Sgr: "♐", Cap: "♑", Aqr: "♒", Psc: "♓" };
  const LIFE = 14, WIDE = 62; // degrees across; 14 is the real size of the display in your view
  const vec = (p) => { const e = Math.cos(p.alt * R); return [e * Math.sin(p.az * R), e * Math.cos(p.az * R), Math.sin(p.alt * R)]; };
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const angle = (a, b) => Math.acos(Math.max(-1, Math.min(1, dot(a, b)))) / R;

  function build(place, date) {
    const at = (ra, dec) => { const p = Sky.altaz(...Sky.precess(ra, dec, date), place, date); return { ...p, v: vec(p) }; };
    const stars = SKY_DATA.stars.map(([ra, dec, mag, bv, ly, conId, name, bayer]) => ({ ...at(ra, dec), mag, bv, ly, conId, name: name || "", bayer: bayer || "" }));
    const cons = Object.entries(SKY_DATA.cons).map(([id, [name, mean, ra, dec, segs]]) => ({
      id, name, mean, ...at(ra, dec),
      segs: segs.map((s) => { const o = []; for (let i = 0; i < s.length; i += 2) o.push(at(s[i], s[i + 1]).v); return o; }),
    }));
    const bodies = Sky.bodies(place, date).map((b) => ({ ...b, v: vec(b), body: true }));
    return { stars, cons, bodies, sun: bodies[0], day: bodies[0].alt > -4, at: date.getTime() };
  }

  const title = (o) => (o.name === "Moon" ? "The Moon" : o.name || o.bayer);
  const conTitle = (k) => (SIGNS[k.id] ? SIGNS[k.id] + "\uFE0E " : "") + k.name + (k.mean ? ", " + k.mean : "");
  const where = (o) => (o.alt < 0 ? "Below the horizon now" : `${Math.round(o.alt)}° up in the ${Sky.wind(o.az)}`);
  function facts(o) {
    const own = window.SKY_FACTS[o.name] || [];
    if (o.name === "Moon") {
      const pc = Math.round(o.lit * 100), phase = o.lit < 0.03 ? "New Moon" : o.lit > 0.97 ? "Full Moon" : `${pc}% lit and ${o.waxing ? "growing" : "shrinking"}`;
      return { side: "", lines: [phase + ".", where(o)] };
    }
    if (o.body) return { side: "", lines: [...own, where(o)] };
    const con = SKY_DATA.cons[o.conId], ly = o.ly;
    const far = !ly ? "" : ly >= 100 ? `about ${(Math.round(ly / 10) * 10).toLocaleString("en-US")} light years` : `${ly} light years`;
    const lines = own.length ? own : [con ? `A star in ${con[0]}.` : "", where(o)].filter(Boolean);
    const now = new Date(), year = now.getFullYear() + now.getMonth() / 12;
    const left = !ly ? "" : ly < 100 ? `Its light left in ${Math.floor(year - ly)}.` : `Its light left about ${(Math.round(ly / 10) * 10).toLocaleString("en-US")} years ago.`;
    return { side: far, lines: left ? [...lines, left] : lines, accent: !!left };
  }

  function text(c, s, x, y, size, col = INK, w = 500, al = "left") { c.font = `${w} ${size}px ${FONT}`; c.textAlign = al; c.lineJoin = "round"; c.lineWidth = 9; c.strokeStyle = "#000"; c.strokeText(s, x, y); c.fillStyle = col; c.fillText(s, x, y); } // black rim: lines stop at the letters
  function fit(c, s, size, w, max) { do { c.font = `${w} ${size}px ${FONT}`; } while (c.measureText(s).width > max && --size > 16); return size; }
  function disc(c, x, y, r, col) { c.beginPath(); c.arc(x, y, r, 0, 7); c.fillStyle = col; c.fill(); }
  function ring(c, x, y, r, col, w) { c.beginPath(); c.arc(x, y, r, 0, 7); c.strokeStyle = col; c.lineWidth = w; c.stroke(); }
  const tint = (bv) => (bv > 1.3 ? "#ffc9a3" : bv > 0.7 ? "#ffe6c2" : bv < 0 ? "#cfe0ff" : "#ffffff");
  function moon(c, x, y, r, b) {
    disc(c, x, y, r, "#ffffff22"); ring(c, x, y, r, INK, 2);
    c.save(); c.translate(x, y); c.scale(b.waxing ? 1 : -1, 1); c.beginPath(); c.arc(0, 0, r, -Math.PI / 2, Math.PI / 2);
    const q = (1 - 2 * b.lit) * r; c.ellipse(0, 0, Math.abs(q), r, 0, Math.PI / 2, -Math.PI / 2, q > 0); c.fillStyle = INK; c.fill(); c.restore();
  }
  function plate(c, x, y, w, h, r) { c.beginPath(); c.roundRect(x, y, w, h, r); c.fillStyle = "#06090be6"; c.fill(); }

  function draw(c, sky, view) {
    const { right, up, fwd } = view.basis, wide = view.wide, fov = wide ? WIDE : LIFE, f = 300 / Math.tan(fov / 2 * R);
    const danger = sky.sun.alt > -1 && angle(sky.sun.v, fwd) < 16;
    const edge = Math.cos(Math.min(89, fov * 0.95) * R), day = sky.day, goal = view.goal;
    const P = (v) => { const d = dot(v, fwd); return d > 0.1 ? [f * dot(v, right) / d, -f * dot(v, up) / d] : null; };
    const seen = (p) => p && Math.abs(p[0]) < 310 && Math.abs(p[1]) < 310;
    const floor = view.detail ? 70 : 222, taken = [[-300, floor + 4, 300, 300]];
    c.clearRect(-300, -300, 600, 600);

    const label = (s, x, y, size, col, w = 500, gap = 16) => {
      c.font = `${w} ${size}px ${FONT}`;
      const n = c.measureText(s).width;
      for (const [a, b] of [[x + gap, y + size * 0.34], [x - gap - n, y + size * 0.34], [x - n / 2, y - gap], [x - n / 2, y + gap + size * 0.8]]) {
        const q = [a - 4, b - size, a + n + 4, b + 8];
        if (q[0] < -294 || q[2] > 294 || q[1] < -294) continue;
        if (taken.some((t) => q[0] < t[2] && q[2] > t[0] && q[1] < t[3] && q[3] > t[1])) continue;
        taken.push(q); text(c, s, a, b, size, col, w); return;
      }
    };

    // The ground line, with the compass points on it.
    c.strokeStyle = "#8a6f5c"; c.lineWidth = 2; c.beginPath();
    for (let a = 0; a < 360; a += 3) { const p = P(vec({ az: a, alt: 0 })), q = P(vec({ az: a + 3, alt: 0 })); if (p && q && (seen(p) || seen(q))) { c.moveTo(...p); c.lineTo(...q); } }
    c.stroke();
    ["North", "", "East", "", "South", "", "West", ""].forEach((n, i) => { const p = n && P(vec({ az: i * 45, alt: 0 })); if (seen(p)) label(n, p[0], p[1], 26, "#d9b79c", 700, 10); });

    // Constellations: at night all of them, by day only one you asked for.
    const shown = day ? (goal && goal.con ? sky.cons.filter((k) => k.id === goal.con) : []) : sky.cons;
    let con = null, best = wide ? 16 : 9;
    const lines = [];
    for (const k of shown) for (const g of k.segs) for (let i = 1; i < g.length; i++) {
      if (dot(g[i - 1], fwd) < edge && dot(g[i], fwd) < edge) continue;
      const a = P(g[i - 1]), b = P(g[i]);
      if (!a || !b) continue;
      lines.push([k, a, b]);
      const vx = b[0] - a[0], vy = b[1] - a[1], t = Math.max(0, Math.min(1, -(a[0] * vx + a[1] * vy) / (vx * vx + vy * vy || 1)));
      const d = Math.hypot(a[0] + vx * t, a[1] + vy * t) / 600 * fov - (view.con === k.id ? fov * 0.06 : 0);
      if (d < best) { best = d; con = k; }
    }
    c.strokeStyle = CYAN; c.lineCap = "round";
    for (const on of [false, true]) {
      c.globalAlpha = on ? 1 : 0.34; c.lineWidth = on ? 4 : 2.5; c.beginPath();
      for (const [k, a, b] of lines) if ((k === con) === on) { c.moveTo(...a); c.lineTo(...b); }
      c.stroke();
    }
    c.globalAlpha = 1;

    // The star or planet in the middle.
    let hit = null, near = wide ? 5 : 3.2;
    const pick = (o) => { const d = angle(o.v, fwd) - (o.body ? 1 : 0) - (view.hit === o.name ? (wide ? 1.5 : 0.6) : 0); if (d < near) { near = d; hit = o; } };
    for (const o of sky.stars) if (o.name && o.mag < (wide ? 2.6 : 3.4)) pick(o);
    for (const o of sky.bodies) if (o.name !== "Sun") pick(o);
    if (danger) hit = null; // nothing to read next to the Sun
    if (view.detail) hit = view.detail;

    const names = [];
    for (const o of sky.stars) {
      if (o.mag > (wide ? 3.9 : day ? 3.6 : 4.8) || dot(o.v, fwd) < edge) continue;
      const p = P(o.v); if (!seen(p)) continue;
      const r = Math.max(2, (wide ? 6.5 : 9.5) - o.mag * (wide ? 1.5 : 1.7));
      c.globalAlpha = o.alt < 0 ? 0.45 : 1; disc(c, p[0], p[1], r, tint(o.bv)); c.globalAlpha = 1;
      taken.push([p[0] - r, p[1] - r, p[0] + r, p[1] + r]);
      if (o.name && !danger && o.mag < (wide ? 1.7 : 3.1)) names.push([o, p]);
    }
    for (const b of sky.bodies) {
      const p = P(b.v); if (!seen(p)) continue;
      if (b.name === "Sun") { disc(c, p[0], p[1], wide ? 20 : 40, GOLD + "66"); ring(c, p[0], p[1], wide ? 28 : 56, GOLD, 5); }
      else if (b.name === "Moon") moon(c, p[0], p[1], wide ? 15 : 24, b);
      else {
        disc(c, p[0], p[1], wide ? 7 : 11, GOLD);
        if (b.name === "Saturn") { c.beginPath(); c.ellipse(p[0], p[1], 20, 6, -0.4, 0, 7); c.strokeStyle = GOLD; c.lineWidth = 3; c.stroke(); }
      }
      names.unshift([b, p]);
    }
    const hp = hit && P(hit.v);
    if (seen(hp)) { ring(c, hp[0], hp[1], wide ? 24 : 36, GOLD, 4); label(title(hit), hp[0], hp[1], wide ? 32 : 40, INK, 700, wide ? 34 : 48); }
    for (const [o, p] of names) if (!hit || o.name !== hit.name) label(o.name, p[0], p[1], wide ? 24 : 32, o.body ? GOLD : INK, 500, o.name === "Sun" ? (wide ? 34 : 62) : o.name === "Moon" ? 30 : 16);
    if (wide) for (const k of shown) if (k !== con) { const p = dot(k.v, fwd) > edge && P(k.v); if (seen(p)) label(k.name, p[0], p[1], 21, CYAN, 500, 4); }

    // Words at the bottom: facts, or the way to what you are looking for, or where you are.
    if (view.detail) {
      const d = facts(view.detail), h = 92 + d.lines.length * 38, y = 292 - h;
      plate(c, -290, y, 580, h, 24);
      const size = fit(c, title(view.detail), 42, 700, d.side ? 300 : 520);
      text(c, title(view.detail), -262, y + 54, size, INK, 700);
      if (d.side) text(c, d.side, 262, y + 52, fit(c, d.side, 27, 500, 240), GOLD, 500, "right");
      d.lines.forEach((l, i) => text(c, l, -262, y + 102 + i * 38, fit(c, l, 29, 500, 524), d.accent && i === d.lines.length - 1 ? CYAN : INK));
    } else if (goal) {
      const off = angle(goal.v, fwd), p = P(goal.v);
      if (p && Math.hypot(...p) < 250) { ring(c, p[0], p[1], wide ? 34 : 48, GOLD, 5); text(c, goal.name, 0, 272, fit(c, goal.name, 36, 700, 560), GOLD, 700, "center"); }
      else {
        const a = Math.atan2(-dot(goal.v, up), dot(goal.v, right));
        c.save(); c.translate(Math.cos(a) * 170, Math.sin(a) * 170 - 10); c.rotate(a);
        c.beginPath(); c.moveTo(62, 0); c.lineTo(-22, -44); c.lineTo(-4, 0); c.lineTo(-22, 44); c.closePath(); c.fillStyle = GOLD; c.fill(); c.restore();
        const s = `${goal.name}, ${Math.round(off)}° away`; text(c, s, 0, 272, fit(c, s, 34, 700, 560), GOLD, 700, "center");
      }
    } else if (con) { const s = conTitle(con); text(c, s, 0, 272, fit(c, s, 36, 700, 560), CYAN, 700, "center"); }
    else if (hit) text(c, "Pinch for more", 0, 272, 28, INK, 500, "center");

    const top = danger ? ["Don’t look at the Sun", HOT] : view.note ? [view.note, QUIET] : null;
    if (top) { const size = fit(c, top[0], danger ? 34 : 26, 700, 520), w = c.measureText(top[0]).width + 56; plate(c, -w / 2, -290, w, 60, 30); text(c, top[0], 0, -250, size, top[1], 700, "center"); }
    return { hit, con };
  }

  window.StarSky = { build, draw, angle, title, conTitle, where, SIGNS };
})();
