// How a bay is shown: the tile ("FREE TILL" / "10:00") and the line under its name. A copy of
// Parcool's client/src/lib/bay-presentation.ts and day-strip.ts, in plain JS: it only reads the
// verdict Parcool's server made, and never makes one. Keep the two in step when Parcool's changes.
(function (root) {
  const TIME_ZONE = "Europe/London";
  const PERMIT_CATEGORIES = new Set(["resident_permit", "shared_use"]);
  const PAID_CATEGORIES = new Set(["pay_and_display", "shared_use"]);
  const SUSPENDED_LINE = "Coned off, parking here risks a PCN";

  function londonParts(at) {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: TIME_ZONE, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(at);
    const get = (type) => (parts.find((p) => p.type === type) || {}).value || "";
    return {
      weekday: get("weekday").toUpperCase(), date: `${get("day")} ${get("month").toUpperCase()}`,
      time: `${get("hour")}:${get("minute")}`, dayKey: `${get("day")} ${get("month")}`,
      weekdayIndex: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday")),
      minutes: parseInt(get("hour"), 10) * 60 + parseInt(get("minute"), 10),
    };
  }
  function changeTime(iso, now) {
    const at = londonParts(new Date(iso));
    const today = londonParts(now);
    return { time: at.time, day: at.dayKey === today.dayKey ? "" : ` ${at.weekday}` };
  }
  const money = (v, est) => `${est ? "~" : ""}£${v.toFixed(2)}`;
  function maxStayText(m) {
    if (!m) return null;
    return m % 60 === 0 ? `${m / 60} hr max` : `${m} min max`;
  }
  function thenText(next, rate, est) {
    if (!next) return "Then restrictions apply";
    switch (next.verdict) {
      case "paid": return rate ? `Then from ${money(rate, est)}/hr` : "Then pay to park";
      case "free": return next.headline === "Free now" ? "Then free" : `Then ${next.headline.toLowerCase()}`;
      case "permit_required": return "Then permit holders only";
      case "check_sign": return "Then check the sign";
      default: return `Then ${next.headline.toLowerCase()}`;
    }
  }
  const joinParts = (parts) => parts.filter(Boolean).join(" · ");

  function presentWithoutVerdict(bay) {
    if (bay.spotType === "car_park") {
      return bay.price != null && bay.price > 0
        ? { tone: "info", kicker: "CAR PARK", value: money(bay.price), line: "Per hour at the car park", group: "info" }
        : { tone: "info", kicker: "CAR PARK", value: "P", line: "Check prices at the car park", group: "info" };
    }
    if (bay.spotType === "ev_station") return { tone: "info", kicker: "CHARGER", value: "EV", line: "Charging point", group: "info" };
    return { tone: "check", kicker: "CHECK", value: "SIGN", line: "Restrictions not recorded", group: "info" };
  }

  function presentBay(bay, now = new Date()) {
    const e = bay.eligibility;
    if (!e) return presentWithoutVerdict(bay);
    if (bay.suspendedUntil !== undefined && bay.suspendedUntil !== null) {
      return { tone: "stop", kicker: "SUSPENDED", value: londonParts(new Date(bay.suspendedUntil)).date, line: SUSPENDED_LINE, group: "cannot" };
    }
    if (bay.suspendedUntil === null) return { tone: "stop", kicker: "SUSPENDED", line: SUSPENDED_LINE, group: "cannot" };
    const limit = maxStayText(bay.maxStay);
    const rate = bay.standardPrice != null && bay.standardPrice > 0 ? bay.standardPrice : null;
    switch (e.verdict) {
      case "free": {
        if (e.changesAt) {
          const { time, day } = changeTime(e.changesAt, now);
          const then = thenText(e.next, rate, bay.priceIsEstimate);
          return { tone: "go", kicker: `FREE TILL${day}`, value: time, line: joinParts([then, e.next && e.next.verdict === "paid" ? limit : null]), group: "can" };
        }
        if (PERMIT_CATEGORIES.has(e.category) && /permit/i.test(e.headline)) {
          return { tone: "go", kicker: "PERMIT", value: bay.parkingZoneCode || "YOURS", line: "Your permit covers this bay", group: "can" };
        }
        return { tone: "go", kicker: "FREE", value: "£0", line: joinParts([e.bayLabel, limit]), group: "can" };
      }
      case "paid": {
        const until = e.changesAt ? `until ${changeTime(e.changesAt, now).time}` : null;
        return {
          tone: "pay", kicker: "PAY", value: rate ? money(rate, bay.priceIsEstimate) : "£",
          line: joinParts([rate ? `Per hour${until ? ` ${until}` : ""}` : until ? `Pay ${until}` : "Pay to park", limit]), group: "can",
        };
      }
      case "permit_required": {
        if (e.changesAt && e.next && e.next.verdict === "free") {
          const { time, day } = changeTime(e.changesAt, now);
          return { tone: "stop", kicker: `FREE FROM${day}`, value: time, line: `${e.headline} until then`, group: "cannot" };
        }
        return { tone: "stop", kicker: "PERMIT", value: bay.parkingZoneCode || undefined, line: e.headline, group: "cannot" };
      }
      case "check_sign":
        if (PAID_CATEGORIES.has(e.category) && e.canPark) {
          return { tone: "check", kicker: "CHECK", value: "SIGN", line: "Often free now, hours vary by zone", group: "can" };
        }
        return { tone: "check", kicker: "CHECK", value: "SIGN", line: e.bayLabel, group: "can" };
      case "not_eligible":
      default:
        return { tone: "stop", kicker: "NOT FOR YOU", line: e.headline, group: "cannot" };
    }
  }

  // Today's controlled periods for the strip (day-strip.ts): 06:00 to 22:00, widened to fit.
  function dayStrip(windows, now = new Date()) {
    const { weekdayIndex: day, minutes } = londonParts(now);
    const yesterday = (day + 6) % 7;
    const raw = [];
    for (const w of windows || []) {
      const overnight = w.endMinutes <= w.startMinutes;
      if (w.days.includes(day)) raw.push({ from: w.startMinutes, to: overnight ? 1440 : w.endMinutes });
      if (overnight && w.days.includes(yesterday) && w.endMinutes > 0) raw.push({ from: 0, to: w.endMinutes });
    }
    const segments = raw.sort((a, b) => a.from - b.from).reduce((merged, s) => {
      const last = merged[merged.length - 1];
      if (last && s.from <= last.to) { last.to = Math.max(last.to, s.to); return merged; }
      merged.push({ ...s });
      return merged;
    }, []);
    return {
      startMinutes: Math.min(6 * 60, ...segments.map((s) => s.from)),
      endMinutes: Math.max(22 * 60, ...segments.map((s) => s.to)),
      segments, nowMinutes: minutes,
    };
  }

  const api = { presentBay, dayStrip };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ParcoolPresent = api;
})(typeof window !== "undefined" ? window : globalThis);
