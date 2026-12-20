// /api/travel/*: Travel copilot. Tal's flights, found in his Gmail, with live status at the airport.
//
// Bookings come from the Google accounts already connected for Mail (src/mail.js, KV "mail:accounts"):
// the scan searches each inbox for airline and travel-agent mail and reads
//   1. Google's flight markup (schema.org FlightReservation in JSON-LD), which most airlines and agents
//      put in their emails: flight, date, route, booking code, often seat and boarding time;
//   2. otherwise the text: flight number + date, and seat, boarding time, gate and booking code if given.
// A later email about the same flight (check-in, boarding pass, change) fills in or replaces fields.
// Live status (gate, terminal, delay, baggage belt) comes from FlightAware AeroAPI, fetched only when a
// screen asks, from 2 days before departure, and cached in KV: every 3 minutes near departure, else 30.
//
// Glasses, after pairing once (cookie travel_device, 180 days):
//   POST /api/travel/pair            {code}
//   GET  /api/travel/now[?rescan=1]  upcoming trips + the next one with live status
//   GET  /api/travel/flight?id=      one trip with live status
// Laptop, behind Cloudflare Access (paths travel-setup and api/travel-setup):
//   GET  /api/travel-setup/trips     every trip (hidden and recent past too), last scan
//   POST /api/travel-setup/scan      search Gmail now
//   POST /api/travel-setup/add       {flight, date, time?, seat?, boarding?}
//   POST /api/travel-setup/edit      {id, seat?, boarding?, hidden?}
//   POST /api/travel-setup/remove    {id}  (only a flight added by hand)
//   POST /api/travel-setup/settings  {passenger}  the traveller's name as on tickets (SURNAME/FIRST)
//   GET  /api/travel-setup/live?id=  live status, to check the FlightAware key
//
// Settings: FLIGHTAWARE_API_KEY (secret), the Mail settings (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET),
// WA_BRIDGE_TOKEN (pairing), KV binding PLACES (keys "travel:data" and "travel:fa:<flight>:<date>").
// Only flight details are stored, never the emails.

import { loungesAt, present, MEMBERSHIPS, DEFAULT_MEMBERSHIPS } from "./lounges.js";
import { verifyAccess, codeIsValid, signedDeviceCookie, deviceIsPaired } from "./whatsapp.js";
import { loadAccounts, accessToken, gmail, extractBody, htmlToText, decodeEntities } from "./mail.js";
import { airport, airportsNamed, zonedToUtc } from "./airports.js";

const COOKIE = "travel_device";
const KV_KEY = "travel:data";
const FA = "https://aeroapi.flightaware.com/aeroapi";
const BATCH = "https://gmail.googleapis.com/batch/gmail/v1";
const SCAN_EVERY = 6 * 3600_000;
// Bump when the email reading changes: saved flights from an older version are read again on the next open.
const PARSER = 3;
const PER_ACCOUNT = 40;
const DAY = 86400_000;

// Searches each inbox for mail about flights (English and Hebrew), leaving out promotions.
export const GMAIL_QUERY = 'newer_than:300d -category:promotions {flight flights boarding itinerary e-ticket eticket "booking confirmation" "check-in" "boarding pass" טיסה טיסות "כרטיס עלייה" "כרטיס טיסה"}';
// Cancellations too, wherever Gmail filed them (El Al sends them from its marketing address).
export const CANCEL_QUERY = 'newer_than:300d {subject:cancel subject:cancelled subject:canceled subject:cancellation subject:ביטול subject:בוטל subject:refund} {flight ticket booking טיסה כרטיס הזמנה}';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

// ---------- flight numbers, dates, times ----------
// "LY", "0315" -> "LY315". Accepts "LY 315", "ly315", ("LY", "LY315").
export function normFlight(code, number) {
  const c = String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const n = String(number || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  let m = /^([A-Z][A-Z0-9]|[0-9][A-Z])(\d{1,4})([A-Z]?)$/.exec(n);
  if (m) return `${m[1]}${Number(m[2])}${m[3]}`;
  m = /^(\d{1,4})([A-Z]?)$/.exec(n);
  if (m && /^([A-Z][A-Z0-9]|[0-9][A-Z])$/.test(c)) return `${c}${Number(m[1])}${m[2]}`;
  return "";
}

// "2026-12-19T15:05:00+02:00" -> {date, time, at (epoch ms, when the offset is given)}
export function splitIso(value) {
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?/.exec(String(value || "").trim());
  if (!m) return null;
  const at = m[2] && m[3] ? Date.parse(`${m[1]}T${m[2]}:00${m[3].length === 5 ? `${m[3].slice(0, 3)}:${m[3].slice(3)}` : m[3]}`) : null;
  return { date: m[1], time: m[2] || "", at: Number.isFinite(at) ? at : null };
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, "0");

function validDate(y, mo, d) {
  if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return "";
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCMonth() === mo - 1 ? `${y}-${pad(mo)}-${pad(d)}` : "";
}

// A year-less date ("19 Dec") is the next one on or after the email arrived.
function withYear(mo, d, y, received) {
  if (y) return validDate(y < 100 ? 2000 + y : y, mo, d);
  const r = new Date(received || Date.now());
  let year = r.getUTCFullYear();
  let s = validDate(year, mo, d);
  if (s && Date.parse(s) < r.getTime() - 2 * DAY) s = validDate(year + 1, mo, d);
  return s;
}

// The first date in a piece of text, in the formats airline mail uses. Numeric dates are read
// day-first (Israel, Europe) unless that can't be a date.
export function findDate(text, received, last = false) {
  const t = String(text);
  const found = [];
  const add = (index, value) => { if (value) found.push({ index, value }); };
  for (const m of t.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) add(m.index, validDate(+m[1], +m[2], +m[3]));
  for (const m of t.matchAll(/\b(\d{1,2})\s*(?:st|nd|rd|th)?[\s.-]*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?[\s.-]*(\d{4}|\d{2}(?!\d|:))?/gi)) {
    add(m.index, withYear(MONTHS[m[2].toLowerCase()], +m[1], m[3] ? +m[3] : 0, received));
  }
  for (const m of t.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(\d{4})?/gi)) {
    add(m.index, withYear(MONTHS[m[1].toLowerCase()], +m[2], m[3] ? +m[3] : 0, received));
  }
  for (const m of t.matchAll(/\b(\d{1,2})[./](\d{1,2})[./](\d{4}|\d{2})\b/g)) {
    const a = +m[1], b = +m[2], y = +m[3] < 100 ? 2000 + +m[3] : +m[3];
    add(m.index, validDate(y, b, a) || validDate(y, a, b));
  }
  found.sort((x, y) => x.index - y.index);
  if (last === "all") return found;
  return found.length ? found[last ? found.length - 1 : 0] : null;
}
export const findDates = (text, received) => findDate(text, received, "all");

// Minutes between two wall-clock times at two airports, when both airports are known.
export function flightMinutes(from, depDate, depTime, to, arrDate, arrTime) {
  const a = airport(from), b = airport(to);
  if (!a || !b || !depDate || !depTime || !arrTime) return 0;
  const dep = zonedToUtc(depDate, depTime, a.tz);
  let arr = zonedToUtc(arrDate || depDate, arrTime, b.tz);
  if (dep == null || arr == null) return 0;
  if (!arrDate && arr < dep) arr += DAY; // lands the next day
  const m = Math.round((arr - dep) / 60000);
  return m > 0 && m < 24 * 60 ? m : 0;
}

const hhmm = (s) => {
  const m = /^(\d{1,2})[:.](\d{2})$/.exec(String(s || "").trim());
  return m && +m[1] < 24 && +m[2] < 60 ? `${pad(+m[1])}:${m[2]}` : "";
};

// ---------- reading one email ----------
// JSON-LD blocks in the HTML, flattened to the FlightReservation objects in them.
export function jsonLdReservations(html) {
  const out = [];
  const walk = (o) => {
    if (!o || typeof o !== "object") return;
    if (Array.isArray(o)) { o.forEach(walk); return; }
    const type = [].concat(o["@type"] || []).map(String);
    if (type.some((t) => /FlightReservation$/.test(t))) out.push(o);
    if (o["@graph"]) walk(o["@graph"]);
    if (o.subReservation) walk(o.subReservation);
  };
  for (const m of String(html || "").matchAll(/<script[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)) {
    const raw = m[1].trim().replace(/^<!--|-->$/g, "");
    for (const attempt of [raw, decodeEntities(raw)]) {
      try { walk(JSON.parse(attempt)); break; } catch { /* try the next form */ }
    }
  }
  return out;
}

const str = (v) => (v == null ? "" : typeof v === "object" ? String(v.name || v["@id"] || "") : String(v)).trim();

export function fromReservation(r) {
  const f = [].concat(r.reservationFor || [])[0] || {};
  const airline = f.airline || {};
  const flight = normFlight(airline.iataCode || airline.code || "", f.flightNumber);
  const dep = splitIso(f.departureTime);
  if (!flight || !dep) return null;
  const arr = splitIso(f.arrivalTime);
  const from = f.departureAirport || {}, to = f.arrivalAirport || {};
  const ticket = r.reservedTicket || {};
  const seat = str(r.airplaneSeat) || str(ticket.ticketedSeat && ticket.ticketedSeat.seatNumber);
  const boarding = splitIso(r.boardingTime || f.boardingTime);
  return {
    flight,
    date: dep.date,
    time: dep.time,
    departAt: dep.at,
    arriveTime: arr ? arr.time : "",
    arriveDate: arr ? arr.date : "",
    duration: (dep.at && arr && arr.at ? Math.round((arr.at - dep.at) / 60000) : flightMinutes(str(from.iataCode), dep.date, dep.time, str(to.iataCode), arr ? arr.date : "", arr ? arr.time : "")) || "",
    from: str(from.iataCode).toUpperCase(),
    fromName: str(from.name),
    to: str(to.iataCode).toUpperCase(),
    toName: str(to.name),
    airline: str(airline.name),
    seat: /^\d{1,3}[A-K]$/i.test(seat) ? seat.toUpperCase() : "",
    cabin: str(r.airplaneSeatClass),
    boarding: boarding ? boarding.time : hhmm(r.boardingTime),
    gate: str(f.departureGate),
    terminal: str(f.departureTerminal),
    group: str(r.boardingGroup),
    pnr: str(r.reservationNumber).toUpperCase(),
    cancelled: /Cancel/i.test(str(r.reservationStatus)),
  };
}

// Airlines whose codes are matched on their own in text ("LY 315"); anything else needs "Flight".
const AIRLINES = "LY IZ 6H BA LH UA AA DL AF KL LX OS TK A3 EK EY FZ W6 U2 FR IB VY AZ SN TP AC QR SQ CX ET MS RJ LO OK SK AY EI B6 WN AS KE JL NH QF VS EW 4U HV PC 5W DY D8 BT RO JU ME GF WY SV UX TO".split(" ");
const KNOWN = new RegExp(`\\b(${AIRLINES.join("|")})\\s?(\\d{1,4})\\b`, "g");

const ROUTE = /\b([A-Z]{3})\s*(?:→|->|–|—|-|>|✈|to)\s*([A-Z]{3})\b/;

// The text of an email -> flights it mentions (flight number + date), and the details it gives.
// "Booking code : YWQHEF", "booking number YVUQ7T", "Booking ref: FB8NWF" -> the code.
export function pnrIn(text) {
  const re = /(?:booking\s*(?:reference|ref\.?|code|number)|confirmation\s*(?:code|number|#)|reservation\s*(?:code|number)|record locator|\bPNR|קוד הזמנה|מספר הזמנה|אסמכתא)\s*:?\s*#?\s*([A-Za-z0-9]{6})\b/gi;
  for (const m of String(text || "").matchAll(re)) {
    if (/^[A-Z0-9]{6}$/.test(m[1]) && /[A-Z]/.test(m[1])) return m[1];
  }
  return "";
}

export function fromText(text, received) {
  const t = String(text || "").replace(/\u00a0/g, " ").slice(0, 80_000);
  const hits = new Map();
  const note = (code, num, index) => {
    const flight = normFlight(code, num);
    if (!flight) return;
    // The date that goes with it: the first one after it (a few lines), else just before it.
    const after = findDate(t.slice(index, index + 260), received);
    const before = after ? null : findDate(t.slice(Math.max(0, index - 160), index), received, true);
    const d = after || before;
    // A date before the email arrived isn't the flight (it's the booking or issue date).
    if (!d || (received && Date.parse(d.value) < received - DAY)) return;
    const key = `${flight}-${d.value}`;
    if (hits.has(key)) return;
    // Departure time: between the flight number and the date (El Al: "LY316 14:20 23Dec2026"),
    // else just after the date (Virgin: "08 JAN LHR 11:50").
    const between = after ? t.slice(index, index + after.index) : "";
    const near = after ? t.slice(index + after.index, index + after.index + 90) : "";
    const timeRe = /(?:^|\D)(\d{1,2}:\d{2})(?!\d)/;
    const time = (timeRe.exec(between) || timeRe.exec(near) || [])[1];
    const route = ROUTE.exec(t.slice(index, index + 260)) || ROUTE.exec(t.slice(Math.max(0, index - 200), index));
    hits.set(key, { flight, date: d.value, time: hhmm(time), from: route ? route[1] : "", to: route ? route[2] : "", index });
  };
  // Every mention, in order: the first mention of a flight is the one with its details.
  const mentions = [
    ...[...t.matchAll(/\b(?:flight|flt|vol|flug|טיסה|טיסת)\s*(?:no\.?|number|nr\.?|#|מספר)?\s*:?\s*([A-Z][A-Z0-9]|[0-9][A-Z])\s?(\d{1,4})\b/gi)].map((m) => [m[1].toUpperCase(), m[2], m.index]),
    ...[...t.matchAll(KNOWN)].map((m) => [m[1], m[2], m.index]),
  ].sort((a, b) => a[2] - b[2]);
  for (const [code, num, index] of mentions) note(code, num, index);
  const flights = [...hits.values()].sort((x, y) => x.index - y.index);
  if (!flights.length) return [];

  const SEAT = /\b(?:seat|seats|מושב)\s*(?:number|no\.?)?\s*:?\s*(\d{1,2}[A-K])(?![A-Z0-9])/i;
  const BOARD = /(?:boarding(?:\s*time)?|board(?:s|ing)? at|שעת עלי(?:י)?ה|עלי(?:י)?ה למטוס)\s*:?\s*(\d{1,2}[:.]\d{2})/i;
  const GATE = /\bgate\s*:?\s*([A-Z]?\d{1,3}[A-Z]?)\b/i;
  const pnr = pnrIn(t);
  const seatOf = (s) => (s ? s.toUpperCase().replace(/^0+(?=\d)/, "") : "");

  // Each flight's details come from its own part of the email: from its flight number to the next one's.
  // With one flight, the whole email counts.
  const one = flights.length === 1;
  const out = flights.map((f, i) => {
    const part = one ? t : t.slice(f.index, flights[i + 1] ? flights[i + 1].index : f.index + 1500);
    const own = t.slice(f.index, flights[i + 1] ? flights[i + 1].index : f.index + 1500);
    // Route: airport codes on their own lines after the flight (Virgin: "08 JAN / LHR / 11:50"),
    // else airport names just before it (El Al: "LONDON HEATHROW ... TEL AVIV YAFO BEN GURION INTL  LY316"),
    // else "TLV → LHR" near it.
    let from = "", to = "";
    const codes = [...own.matchAll(/(?:^|\n)[ \t]*([A-Z]{3})[ \t]*(?=\n|$)/g)].map((m) => m[1]).filter((c, k, a) => a.indexOf(c) === k);
    const named = airportsNamed(t.slice(Math.max(0, f.index - 250), f.index)).slice(-2);
    if (codes.length >= 2) [from, to] = codes;
    else if (named.length === 2) [from, to] = named;
    else { from = f.from; to = f.to; }
    // Arrival: the next time after the departure in this flight's part, on the next date if one follows.
    const times = [...own.matchAll(/(?:^|\D)(\d{1,2}:\d{2})(?!\d)/g)].map((m) => hhmm(m[1])).filter(Boolean);
    const arriveTime = f.time && times[0] === f.time && times[1] ? times[1] : "";
    const dates = findDates(own, received).map((d) => d.value);
    const arriveDate = arriveTime ? (dates.find((d) => d >= f.date && d !== f.date) || (dates.filter((d) => d === f.date).length > 1 ? f.date : "")) : "";
    const stated = /duration\s*:?\s*(\d{1,2}):(\d{2})/i.exec(own) || /(\d{1,2})\s*(?:h|hr|hrs|hours?)\s*,?\s*(\d{1,2})\s*(?:m|min|mins|minutes?)\b/i.exec(own);
    const duration = stated ? +stated[1] * 60 + +stated[2] : flightMinutes(from, f.date, f.time, to, arriveDate, arriveTime);
    return {
      flight: f.flight, date: f.date, time: f.time, from, to, arriveTime, arriveDate, duration: duration || "",
      seat: seatOf((SEAT.exec(part) || [])[1]),
      boarding: hhmm((BOARD.exec(part) || [])[1]),
      gate: ((GATE.exec(part) || [])[1] || "").toUpperCase(),
      pnr,
    };
  });
  // Seats listed together after the flights, in flight order (Virgin: "Seat ... 23C 04A").
  if (!one && out.every((f) => !f.seat)) {
    const label = /\bseats?\b/i.exec(t.slice(flights[flights.length - 1].index));
    if (label) {
      const from = flights[flights.length - 1].index + label.index;
      const seats = [...t.slice(from, from + 400).matchAll(/(?:^|\s)(\d{1,2}[A-K])(?=[\s*]|$)/g)].map((m) => m[1]);
      if (seats.length === out.length) out.forEach((f, i) => { f.seat = seatOf(seats[i]); });
    }
  }
  return out;
}

// What kind of email it is, from its subject: a cancellation, a full itinerary (booking, change,
// e-ticket: it lists every flight still on the booking) or a partial one (check-in, boarding pass,
// reminder: it may mention only one flight of the booking).
export function emailKind(subject, marked) {
  const s = String(subject || "");
  if (/cancel|בוטל|ביטול|refund/i.test(s) || marked.some((f) => f.cancelled)) return "cancel";
  if (/check[\s-]?in|boarding|seat|reminder|ready for|upcoming|צ'ק|צ׳ק|כרטיס עלי|תזכורת/i.test(s)) return "partial";
  return "itinerary";
}

// A booking code in the subject ("Virgin Atlantic e-Ticket FB8NWF"): six letters and digits, with both.
export function pnrInSubject(subject) {
  for (const m of String(subject || "").matchAll(/\b([A-Z0-9]{6})\b/g)) {
    if (/[A-Z]/.test(m[1]) && /\d/.test(m[1])) return m[1];
  }
  return "";
}

// "FW: MOZES/TAL: Your EL AL Booking Confirmation" -> "MOZES/TAL" (airlines put the passenger first).
export function passengerInSubject(subject) {
  const m = /^(?:\s*(?:fwd?|re|tr)\s*:\s*)*([A-Z][A-Z' -]*\/[A-Z][A-Z' -]*?)\s*:/i.exec(String(subject || ""));
  return m ? m[1].toUpperCase().replace(/\s+/g, " ").trim() : "";
}

// Emails about other passengers on Tal's bookings (family, colleagues) carry their seats: keep only
// the traveller's own. The traveller is the name set on the laptop page, else the one most emails name.
export function travellerOf(raw, chosen) {
  if (chosen) return chosen.toUpperCase();
  const count = new Map();
  for (const f of raw) {
    const p = f.source && f.source.passenger;
    if (p) count.set(p, (count.get(p) || 0) + 1);
  }
  const ranked = [...count].sort((a, b) => b[1] - a[1]);
  return ranked.length && (ranked.length === 1 || ranked[0][1] > ranked[1][1]) ? ranked[0][0] : "";
}
const surname = (p) => String(p || "").split("/")[0].trim();

// One Gmail message (format=full) -> flights, plus a bare marker when a cancellation names no flight.
export function flightsInMessage(msg) {
  const { text, html } = extractBody(msg.payload || {});
  const received = Number(msg.internalDate) || Date.now();
  const marked = jsonLdReservations(html).map(fromReservation).filter(Boolean);
  const plain = html ? htmlToText(html) : text;
  const found = marked.length ? marked : fromText(plain, received);
  const subject = (((msg.payload && msg.payload.headers) || []).find((h) => h.name.toLowerCase() === "subject") || {}).value || "";
  const kind = emailKind(subject, marked);
  const pnr = (found.find((f) => f.pnr) || {}).pnr || pnrInSubject(subject) || pnrIn(plain);
  const source = { id: msg.id, subject: subject.slice(0, 120), at: received, how: marked.length ? "markup" : "text", kind, passenger: passengerInSubject(subject) };
  const out = found.map((f) => ({ ...f, pnr: f.pnr || pnr, source }));
  if (kind === "cancel" && !out.length && pnr) out.push({ marker: true, pnr, source });
  return out;
}

// Many emails about the same flight -> one trip each, later emails winning field by field.
// Then each booking (by booking code) is settled by its emails over time:
//   - a cancellation drops the flights it names, or the whole booking if it names none;
//   - a newer full itinerary replaces the booking's flight list: flights only in older emails were changed away.
// Dropped trips stay in the list with dropped = "cancelled" | "changed", so the laptop page can show them.
export function mergeFlights(list) {
  const byId = new Map();
  const sorted = [...list].sort((a, b) => (a.source ? a.source.at : 0) - (b.source ? b.source.at : 0));
  for (const f of sorted) {
    if (f.marker) continue;
    const id = `${f.flight}-${f.date}`;
    const prev = byId.get(id) || { id, flight: f.flight, date: f.date };
    for (const [k, v] of Object.entries(f)) {
      if (v === "" || v == null) continue;
      if (k === "cancelled" && !v && !prev.cancelled) continue;
      prev[k] = v;
    }
    prev.lastAt = Math.max(prev.lastAt || 0, f.source ? f.source.at : 0);
    byId.set(id, prev);
  }
  const trips = [...byId.values()];

  // Emails per booking code, oldest first.
  const byPnr = new Map();
  for (const f of sorted) {
    if (!f.pnr || !f.source) continue;
    const key = `${f.source.id}`;
    const pnrMap = byPnr.get(f.pnr) || new Map();
    const e = pnrMap.get(key) || { at: f.source.at, kind: f.source.kind, ids: new Set() };
    if (!f.marker) e.ids.add(`${f.flight}-${f.date}`);
    pnrMap.set(key, e);
    byPnr.set(f.pnr, pnrMap);
  }
  for (const [pnr, emails] of byPnr) {
    const mine = trips.filter((t) => t.pnr === pnr);
    for (const e of [...emails.values()].sort((a, b) => a.at - b.at)) {
      if (e.kind === "cancel") {
        for (const t of mine) {
          if (e.ids.size ? e.ids.has(t.id) : true) {
            if (!e.ids.size && (t.firstItinAt || 0) > e.at) continue;
            t.dropped = "cancelled";
          }
        }
      } else if (e.kind === "itinerary" && e.ids.size) {
        for (const t of mine) {
          if (e.ids.has(t.id)) { if (t.dropped) delete t.dropped; t.firstItinAt = t.firstItinAt || e.at; }
          else if ((t.firstItinAt || 0) <= e.at && t.firstItinAt) t.dropped = "changed";
          else if (!t.firstItinAt) t.dropped = "changed";
        }
      }
    }
  }
  // A flight cancelled by its own markup, with no later itinerary bringing it back.
  for (const t of trips) {
    if (t.cancelled && !t.dropped) t.dropped = "cancelled";
    delete t.firstItinAt;
    delete t.lastAt;
  }
  return trips;
}

// ---------- Gmail scan ----------
function batchFull(ids, boundary) {
  return ids.map((id, i) => `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <t${i}>\r\n\r\nGET /gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=full\r\n\r\n`).join("") + `--${boundary}--\r\n`;
}

function parseBatchParts(text, contentType) {
  const m = /boundary="?([^";]+)"?/i.exec(contentType || "");
  if (!m) return [];
  const out = [];
  for (const part of text.split(`--${m[1]}`)) {
    const start = part.indexOf("{");
    const end = part.lastIndexOf("}");
    if (start < 0 || end < start) continue;
    try {
      const obj = JSON.parse(part.slice(start, end + 1));
      if (obj && obj.id && obj.payload) out.push(obj);
    } catch { /* skip */ }
  }
  return out;
}

async function scanAccount(env, account, fetcher) {
  const [list, cancels] = await Promise.all([GMAIL_QUERY, CANCEL_QUERY].map((q, i) =>
    gmail(env, account, fetcher, `/messages?maxResults=${i ? 15 : PER_ACCOUNT}&q=${encodeURIComponent(q)}`)));
  const ids = [...new Set([...(list.messages || []), ...(cancels.messages || [])].map((m) => m.id))];
  if (!ids.length) return [];
  const boundary = `t${crypto.getRandomValues(new Uint32Array(2)).join("")}`;
  const token = await accessToken(env, account, fetcher);
  const res = await fetcher(BATCH, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": `multipart/mixed; boundary=${boundary}` },
    body: batchFull(ids, boundary),
  });
  if (!res.ok) throw new Error(`Gmail batch ${res.status}`);
  const messages = parseBatchParts(await res.text(), res.headers.get("content-type"));
  return messages.flatMap((msg) => {
    try { return flightsInMessage(msg).map((f) => ({ ...f, source: { ...f.source, account: account.id } })); } catch { return []; }
  });
}

async function loadData(env) {
  return (await env.PLACES.get(KV_KEY, "json")) || { found: [], manual: [], edits: {}, scannedAt: 0, errors: [] };
}
const saveData = (env, data) => env.PLACES.put(KV_KEY, JSON.stringify(data));

export async function scan(env, fetcher, now = Date.now()) {
  const data = await loadData(env);
  const accounts = await loadAccounts(env);
  const errors = [];
  const results = await Promise.all(accounts.map(async (a) => {
    try { return await scanAccount(env, a, fetcher); } catch (e) { errors.push(`${a.label}: ${e.message}`); return []; }
  }));
  const keepFrom = now - 14 * DAY;
  const raw = results.flat();
  const traveller = travellerOf(raw, data.passenger);
  const mine = traveller ? raw.filter((f) => !f.source || !f.source.passenger || surname(f.source.passenger) === surname(traveller)) : raw;
  data.found = mergeFlights(mine).filter((t) => Date.parse(t.date) >= keepFrom);
  data.traveller = traveller;
  data.scannedAt = now;
  data.parser = PARSER;
  data.errors = errors;
  data.accounts = accounts.length;
  await saveData(env, data);
  return data;
}

// Found + added by hand, with Tal's own edits on top.
export function allTrips(data) {
  const manualIds = new Set((data.manual || []).map((t) => t.id));
  const list = [...(data.manual || []), ...(data.found || []).filter((t) => !manualIds.has(t.id))];
  return list.map((t) => {
    const e = (data.edits || {})[t.id] || {};
    return { ...t, seat: e.seat || t.seat || "", boarding: e.boarding || t.boarding || "", hidden: !!e.hidden || (!!t.dropped && !e.keep), hiddenByYou: !!e.hidden, kept: !!e.keep };
  }).sort((a, b) => departGuess(a) - departGuess(b));
}

// When it leaves, as epoch ms: exact when the email gave the time zone, else read as UTC (a few hours
// out at most, which is fine for sorting and for deciding when live status starts).
export const departGuess = (t) => t.departAt || Date.parse(`${t.date}T${t.time || "12:00"}:00Z`);

// ---------- FlightAware ----------
const mins = (a, b) => (a && b ? Math.round((Date.parse(a) - Date.parse(b)) / 60000) : null);

export function pickFlight(flights, trip) {
  const target = departGuess(trip);
  let best = null, bestGap = Infinity;
  for (const f of flights || []) {
    const s = Date.parse(f.scheduled_out || f.scheduled_off || "");
    if (!Number.isFinite(s)) continue;
    const gap = Math.abs(s - target);
    if (gap < bestGap) { best = f; bestGap = gap; }
  }
  return best && bestGap < 30 * 3600_000 ? best : null;
}

export function liveSummary(f, at) {
  const o = f.origin || {}, d = f.destination || {};
  const delay = f.departure_delay != null ? Math.round(f.departure_delay / 60) : mins(f.estimated_out, f.scheduled_out);
  return {
    at,
    status: f.status || "",
    cancelled: !!f.cancelled,
    diverted: !!f.diverted,
    delay: delay || 0,
    gate: f.gate_origin || "",
    terminal: f.terminal_origin || "",
    gateArr: f.gate_destination || "",
    terminalArr: f.terminal_destination || "",
    baggage: f.baggage_claim || "",
    out: { sched: f.scheduled_out, est: f.estimated_out, actual: f.actual_out },
    in: { sched: f.scheduled_in, est: f.estimated_in, actual: f.actual_in },
    from: { code: o.code_iata || o.code || "", city: o.city || "", tz: o.timezone || "" },
    to: { code: d.code_iata || d.code || "", city: d.city || "", tz: d.timezone || "" },
    aircraft: f.aircraft_type || "",
    duration: f.scheduled_out && f.scheduled_in ? Math.round((Date.parse(f.scheduled_in) - Date.parse(f.scheduled_out)) / 60000) : (f.filed_ete ? Math.round(f.filed_ete / 60) : 0),
  };
}

// Live status for a trip, or {off: reason}. Calls FlightAware only when the cached copy is too old.
export async function live(env, fetcher, trip, now = Date.now()) {
  if (!env.FLIGHTAWARE_API_KEY) return { off: "Live status isn't set up (FLIGHTAWARE_API_KEY)" };
  const depart = departGuess(trip);
  if (depart - now > 2 * DAY) return { off: "Live status starts 2 days before the flight" };
  if (now - depart > 20 * 3600_000) return { off: "This flight has left" };
  const key = `travel:fa:${trip.flight}:${trip.date}`;
  const cached = await env.PLACES.get(key, "json");
  const near = depart - now < 6 * 3600_000;
  const maxAge = near ? 180_000 : 1_800_000;
  if (cached && now - cached.at < maxAge) return cached.live ? cached.live : { off: cached.off };
  try {
    const res = await fetcher(`${FA}/flights/${encodeURIComponent(trip.flight)}?ident_type=designator`, {
      headers: { "x-apikey": env.FLIGHTAWARE_API_KEY, accept: "application/json" },
    });
    if (res.status === 401 || res.status === 403) return { off: "FlightAware refused the key" };
    if (!res.ok) throw new Error(`FlightAware ${res.status}`);
    const data = await res.json();
    const f = pickFlight(data.flights, trip);
    const entry = f ? { at: now, live: liveSummary(f, now) } : { at: now, off: "FlightAware doesn't list this flight yet" };
    await env.PLACES.put(key, JSON.stringify(entry), { expirationTtl: 3 * 86400 });
    return entry.live || { off: entry.off };
  } catch (e) {
    if (cached && cached.live) return { ...cached.live, stale: true };
    return { off: e.message };
  }
}

// What the screens get for a trip (no email ids).
function publicTrip(t) {
  const { source, edits, ...rest } = t;
  const a = airport(rest.from), b = airport(rest.to);
  return { ...rest, fromCity: (a && a.city) || "", toCity: (b && b.city) || "", found: source ? (source.how === "markup" ? "email" : "email text") : "added by hand", subject: source ? source.subject : "" };
}

// Upcoming: not hidden, and not more than a few hours past departure.
function upcoming(data, now) {
  return allTrips(data).filter((t) => !t.hidden && departGuess(t) > now - 5 * 3600_000);
}

// ---------- glasses side ----------
export async function handleTravel(request, env, ctx, route, deps = {}) {
  const fetcher = deps.fetch || fetch;
  const now = deps.now || Date.now();
  const url = new URL(request.url);
  if (!env.WA_BRIDGE_TOKEN) return json({ error: "Pairing isn't set up (WA_BRIDGE_TOKEN)" }, 503);

  if (route === "pair" && request.method === "POST") {
    if (request.headers.get("origin") !== url.origin) return json({ error: "forbidden" }, 403);
    const { code } = await request.json().catch(() => ({}));
    if (!(await codeIsValid(env, code))) return json({ error: "That code didn't match. Check it on your laptop and try again." }, 400);
    const res = json({ ok: true });
    res.headers.append("set-cookie", await signedDeviceCookie(env, COOKIE, "/api/travel"));
    return res;
  }
  const paired = (await deviceIsPaired(request, env, Date.now(), COOKIE)) || (await (deps.verify || verifyAccess)(request, env));
  if (!paired) return json({ error: "Pair these glasses to see your flights", pair: true }, 401);
  if (!env.PLACES) return json({ error: "Storage isn't set up (KV PLACES)" }, 503);

  if (route === "now" && request.method === "GET") {
    let data = await loadData(env);
    const canScan = env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET;
    const rescan = url.searchParams.get("rescan") === "1" && now - data.scannedAt > 120_000;
    if (canScan && (!data.scannedAt || data.parser !== PARSER || rescan)) data = await scan(env, fetcher, now);
    else if (canScan && now - data.scannedAt > SCAN_EVERY && ctx) ctx.waitUntil(scan(env, fetcher, now).catch(() => {}));
    const trips = upcoming(data, now);
    const next = trips[0] ? { ...publicTrip(trips[0]), live: await live(env, fetcher, trips[0], now) } : null;
    return json({ trips: trips.map(publicTrip), next, scannedAt: data.scannedAt, errors: data.errors || [], noMail: canScan ? data.accounts === 0 : true });
  }

  if (route === "flight" && request.method === "GET") {
    const data = await loadData(env);
    const t = allTrips(data).find((x) => x.id === url.searchParams.get("id"));
    if (!t) return json({ error: "not found" }, 404);
    return json({ trip: { ...publicTrip(t), live: await live(env, fetcher, t, now) } });
  }

  // Lounges in the terminal this flight leaves from (src/lounges.js). near = the phone's location, optional.
  if (route === "lounges" && request.method === "GET") {
    if (!env.MAPS_API_KEY) return json({ error: "Maps isn't set up yet (MAPS_API_KEY)" }, 503);
    const data = await loadData(env);
    const id = url.searchParams.get("id");
    const t = id ? allTrips(data).find((x) => x.id === id) : upcoming(data, now)[0];
    if (!t) return json({ error: "No flight to find lounges for" }, 404);
    const L = await live(env, fetcher, t, now);
    const code = (L && !L.off && L.from && L.from.code) || t.from;
    if (!code) return json({ error: "This flight's airport isn't known yet" }, 404);
    const terminal = (L && !L.off && L.terminal) || t.terminal || "";
    const m = /^(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)$/.exec(url.searchParams.get("near") || "");
    const near = m ? { lat: +m[1], lng: +m[2] } : null;
    const a = airport(code);
    try {
      const lounges = await loungesAt(env, fetcher, code, terminal, now);
      return json({
        airport: code,
        city: (a && a.city) || "",
        terminal,
        lounges: present(lounges, {
          airline: t.flight.slice(0, 2), cabin: t.cabin || "", tz: (L && !L.off && L.from && L.from.tz) || (a && a.tz) || "UTC",
          memberships: data.memberships || DEFAULT_MEMBERSHIPS, near, now,
        }),
      });
    } catch (e) {
      return json({ error: `Lounges can't be found right now (${e.message})` }, 502);
    }
  }
  return json({ error: "not found" }, 404);
}

// ---------- laptop side ----------
export async function handleTravelSetup(request, env, route, deps = {}) {
  const fetcher = deps.fetch || fetch;
  const now = deps.now || Date.now();
  const who = await (deps.verify || verifyAccess)(request, env);
  if (!who) return json({ error: "Sign-in required" }, 401);
  const url = new URL(request.url);
  if (request.method === "POST" && request.headers.get("origin") !== url.origin) return json({ error: "forbidden" }, 403);
  if (!env.PLACES) return json({ error: "Not set up yet: KV binding PLACES", setup: true }, 503);
  const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};

  if (route === "trips" && request.method === "GET") {
    let data = await loadData(env);
    if (data.scannedAt && data.parser !== PARSER && env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) data = await scan(env, fetcher, now);
    return json({
      trips: allTrips(data).filter((t) => departGuess(t) > now - 3 * DAY).map(publicTrip),
      scannedAt: data.scannedAt,
      errors: data.errors || [],
      accounts: (await loadAccounts(env)).length,
      flightaware: !!env.FLIGHTAWARE_API_KEY,
      passenger: data.passenger || "",
      memberships: data.memberships || DEFAULT_MEMBERSHIPS,
      membershipNames: MEMBERSHIPS,
      traveller: data.traveller || "",
      mail: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
    });
  }

  if (route === "scan" && request.method === "POST") {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return json({ error: "Mail isn't set up (Google client)" }, 503);
    const data = await scan(env, fetcher, now);
    return json({ ok: true, found: data.found.length, errors: data.errors });
  }

  const data = await loadData(env);
  data.edits = data.edits || {};
  data.manual = data.manual || [];

  if (route === "add" && request.method === "POST") {
    const flight = normFlight("", body.flight);
    const d = splitIso(body.date);
    if (!flight) return json({ error: "Write the flight like LY315" }, 400);
    if (!d || !validDate(+d.date.slice(0, 4), +d.date.slice(5, 7), +d.date.slice(8, 10))) return json({ error: "Pick the date" }, 400);
    const id = `${flight}-${d.date}`;
    data.manual = data.manual.filter((t) => t.id !== id);
    data.manual.push({ id, flight, date: d.date, time: hhmm(body.time), seat: cleanSeat(body.seat), boarding: hhmm(body.boarding), manual: true });
    await saveData(env, data);
    return json({ ok: true, id });
  }

  if (route === "edit" && request.method === "POST") {
    const t = allTrips(data).find((x) => x.id === body.id);
    if (!t) return json({ error: "not found" }, 404);
    const e = data.edits[t.id] || {};
    if ("seat" in body) e.seat = cleanSeat(body.seat);
    if ("boarding" in body) e.boarding = hhmm(body.boarding);
    if ("hidden" in body) e.hidden = !!body.hidden;
    if ("keep" in body) e.keep = !!body.keep;
    data.edits[t.id] = e;
    await saveData(env, data);
    return json({ ok: true });
  }

  if (route === "memberships" && request.method === "POST") {
    data.memberships = (Array.isArray(body.memberships) ? body.memberships : []).filter((k) => MEMBERSHIPS[k]);
    await saveData(env, data);
    return json({ ok: true, memberships: data.memberships });
  }
  if (route === "settings" && request.method === "POST") {
    data.passenger = String(body.passenger || "").toUpperCase().replace(/[^A-Z' /-]/g, "").trim().slice(0, 60);
    await saveData(env, data);
    return json({ ok: true, passenger: data.passenger });
  }

  if (route === "remove" && request.method === "POST") {
    if (!data.manual.some((t) => t.id === body.id)) return json({ error: "Only flights added by hand can be removed; hide the others" }, 400);
    data.manual = data.manual.filter((t) => t.id !== body.id);
    delete data.edits[body.id];
    await saveData(env, data);
    return json({ ok: true });
  }

  if (route === "live" && request.method === "GET") {
    const t = allTrips(data).find((x) => x.id === url.searchParams.get("id"));
    if (!t) return json({ error: "not found" }, 404);
    return json({ live: await live(env, fetcher, t, now) });
  }
  return json({ error: "not found" }, 404);
}

function cleanSeat(v) {
  const s = String(v || "").trim().toUpperCase();
  return /^\d{1,3}[A-K]$/.test(s) ? s : "";
}
