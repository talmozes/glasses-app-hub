// Cooking mode helpers for /bonapp/ (pure functions, no page access): scaling ingredient amounts to
// the servings chosen, and finding the times in a method step that can become timers.
// Loaded by index.html before app.js as window.Cook; also require()-able for checks in node.
(function (root) {
  const VULGAR = { "¼": 0.25, "½": 0.5, "¾": 0.75, "⅓": 1 / 3, "⅔": 2 / 3, "⅛": 0.125, "⅕": 0.2 };
  const NUM = String.raw`(?:\d+(?:[.,]\d+)?(?:\s+\d+\/\d+)?|\d+\/\d+|\d*\s*[¼½¾⅓⅔⅛⅕])`;

  // "2", "0.5", "1,5", "1/2", "1 1/2", "1½", "½" -> number, or null.
  function parseNumber(s) {
    s = String(s).trim();
    let m = s.match(/^(\d*)\s*([¼½¾⅓⅔⅛⅕])$/);
    if (m) return (m[1] ? Number(m[1]) : 0) + VULGAR[m[2]];
    m = s.match(/^(\d+)\s+(\d+)\/(\d+)$/);
    if (m) return Number(m[3]) ? Number(m[1]) + Number(m[2]) / Number(m[3]) : null;
    m = s.match(/^(\d+)\/(\d+)$/);
    if (m) return Number(m[2]) ? Number(m[1]) / Number(m[2]) : null;
    m = s.match(/^\d+(?:[.,]\d+)?$/);
    return m ? Number(s.replace(",", ".")) : null;
  }

  // A number written the way a cook reads it: whole, or with a common fraction for small amounts.
  function formatNumber(n) {
    if (n >= 10) return String(Math.round(n));
    const whole = Math.floor(n + 1e-9);
    const frac = n - whole;
    const fracs = [[0, ""], [0.25, "¼"], [1 / 3, "⅓"], [0.5, "½"], [2 / 3, "⅔"], [0.75, "¾"], [1, ""]];
    let best = fracs[0];
    for (const f of fracs) if (Math.abs(frac - f[0]) < Math.abs(frac - best[0])) best = f;
    if (Math.abs(frac - best[0]) <= 0.06) {
      const w = whole + (best[0] === 1 ? 1 : 0);
      if (!best[1]) return String(w);
      return w ? `${w}${best[1]}` : best[1];
    }
    return String(Math.round(n * 10) / 10);
  }

  // Scale a quantity ("2", "1 1/2", "2-3", "200") by factor; null if it isn't a plain amount.
  function scaleQuantity(qty, factor) {
    const q = String(qty ?? "").trim();
    if (!q) return null;
    const range = q.match(new RegExp(`^(${NUM})\\s*[-–]\\s*(${NUM})$`));
    if (range) {
      const a = parseNumber(range[1]), b = parseNumber(range[2]);
      return a == null || b == null ? null : `${formatNumber(a * factor)}–${formatNumber(b * factor)}`;
    }
    const n = parseNumber(q);
    return n == null ? null : formatNumber(n * factor);
  }

  // One ingredient's amount for the servings chosen. ing: {amount, qty, unit}.
  function scaledAmount(ing, factor) {
    if (!factor || Math.abs(factor - 1) < 1e-9) return ing.amount || "";
    const q = scaleQuantity(ing.qty, factor);
    if (q == null) return ing.amount || "";
    return [q, ing.unit].filter((x) => x != null && String(x).trim() !== "").join(" ");
  }

  // ---------- timers ----------
  const UNITS = [
    [/^(?:hours?|hrs?|h|שעות|שעה)$/i, 3600],
    [/^(?:minutes?|mins?|m|דקות|דקה|דק׳?)$/i, 60],
    [/^(?:seconds?|secs?|s|שניות|שנייה)$/i, 1],
  ];
  const VERBS = ["simmer", "boil", "bake", "roast", "fry", "sauté", "saute", "cook", "grill", "toast", "steam", "rest", "soak", "marinate", "chill", "proof", "prove", "rise", "knead", "blanch", "poach", "braise", "reduce", "stir", "whisk", "cool", "freeze", "microwave", "caramelise", "caramelize", "brown", "sear"];

  function unitSeconds(u) {
    for (const [re, s] of UNITS) if (re.test(u)) return s;
    return 0;
  }

  // Times written in a step, in order: [{seconds, text, label}]. "10 minutes", "5-7 mins" (the
  // shorter time: check then), "1½ hours", "1 hour 15 minutes", "30 seconds", "20 דקות".
  function stepTimes(text) {
    const s = String(text || "");
    const re = new RegExp(`(${NUM})(?:\\s*(?:-|–|to)\\s*(${NUM}))?\\s*(hours?|hrs?|minutes?|mins?|seconds?|secs?|שעות|שעה|דקות|דקה|שניות)(?![\\p{L}])(?:\\s*(?:and\\s+)?(${NUM})\\s*(minutes?|mins?|דקות))?`, "giu");
    const out = [];
    let m;
    while ((m = re.exec(s)) && out.length < 4) {
      const n = parseNumber(m[1]);
      const unit = unitSeconds(m[3]);
      if (n == null || !unit) continue;
      let seconds = Math.round(n * unit);
      if (m[4] && m[5]) { const extra = parseNumber(m[4]); if (extra != null) seconds += Math.round(extra * 60); }
      if (seconds < 10 || seconds > 12 * 3600) continue;
      out.push({ seconds, text: m[0].trim(), label: verbBefore(s, m.index) });
    }
    return out;
  }

  // The cooking verb nearest before a time ("simmer for 10 minutes" -> "Simmer"), else "".
  function verbBefore(s, at) {
    const before = s.slice(Math.max(0, at - 80), at).toLowerCase();
    let best = "", bestAt = -1;
    for (const v of VERBS) {
      const re = new RegExp(`\\b${v}`, "g");
      let m;
      while ((m = re.exec(before))) if (m.index > bestAt) { bestAt = m.index; best = v; }
    }
    if (!best) return "";
    const word = best === "saute" ? "sauté" : best;
    return word[0].toUpperCase() + word.slice(1);
  }

  // "10:00", "1:05:00"
  function clock(sec) {
    sec = Math.max(0, Math.ceil(sec));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    const mm = h ? String(m).padStart(2, "0") : String(m);
    return `${h ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
  }
  // "10 min", "1 h 30 min", "45 s"
  function spoken(sec) {
    if (sec < 60) return `${sec} s`;
    const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
    return h ? `${h} h${m ? ` ${m} min` : ""}` : `${m} min`;
  }

  const api = { parseNumber, formatNumber, scaleQuantity, scaledAmount, stepTimes, clock, spoken };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.Cook = api;
})(typeof window !== "undefined" ? window : globalThis);
