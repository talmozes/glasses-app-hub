// Airports Tal's mail is likely to mention: IATA code, city, time zone, and the words airline emails
// use for them (El Al writes "LONDON HEATHROW", "TEL AVIV YAFO BEN GURION INTL"). The time zone turns an
// email's local departure and arrival times into a flight length. Add rows as new airports show up.
export const AIRPORTS = [
  ["TLV", "Tel Aviv", "Asia/Jerusalem", ["BEN GURION", "TEL AVIV"]],
  ["ETM", "Eilat", "Asia/Jerusalem", ["RAMON", "EILAT"]],
  ["LHR", "London", "Europe/London", ["HEATHROW"]],
  ["LGW", "London", "Europe/London", ["GATWICK"]],
  ["STN", "London", "Europe/London", ["STANSTED"]],
  ["LTN", "London", "Europe/London", ["LUTON"]],
  ["LCY", "London", "Europe/London", ["LONDON CITY"]],
  ["MAN", "Manchester", "Europe/London", ["MANCHESTER"]],
  ["EDI", "Edinburgh", "Europe/London", ["EDINBURGH"]],
  ["DUB", "Dublin", "Europe/Dublin", ["DUBLIN"]],
  ["CDG", "Paris", "Europe/Paris", ["CHARLES DE GAULLE", "PARIS CDG"]],
  ["ORY", "Paris", "Europe/Paris", ["ORLY"]],
  ["NCE", "Nice", "Europe/Paris", ["NICE"]],
  ["AMS", "Amsterdam", "Europe/Amsterdam", ["SCHIPHOL", "AMSTERDAM"]],
  ["BRU", "Brussels", "Europe/Brussels", ["BRUSSELS"]],
  ["FRA", "Frankfurt", "Europe/Berlin", ["FRANKFURT"]],
  ["MUC", "Munich", "Europe/Berlin", ["MUNICH"]],
  ["BER", "Berlin", "Europe/Berlin", ["BERLIN"]],
  ["ZRH", "Zurich", "Europe/Zurich", ["ZURICH"]],
  ["GVA", "Geneva", "Europe/Zurich", ["GENEVA"]],
  ["VIE", "Vienna", "Europe/Vienna", ["VIENNA"]],
  ["PRG", "Prague", "Europe/Prague", ["PRAGUE"]],
  ["BUD", "Budapest", "Europe/Budapest", ["BUDAPEST"]],
  ["WAW", "Warsaw", "Europe/Warsaw", ["WARSAW"]],
  ["CPH", "Copenhagen", "Europe/Copenhagen", ["COPENHAGEN"]],
  ["ARN", "Stockholm", "Europe/Stockholm", ["ARLANDA", "STOCKHOLM"]],
  ["OSL", "Oslo", "Europe/Oslo", ["OSLO"]],
  ["HEL", "Helsinki", "Europe/Helsinki", ["HELSINKI"]],
  ["FCO", "Rome", "Europe/Rome", ["FIUMICINO", "ROME"]],
  ["MXP", "Milan", "Europe/Rome", ["MALPENSA", "MILAN"]],
  ["VCE", "Venice", "Europe/Rome", ["VENICE"]],
  ["MAD", "Madrid", "Europe/Madrid", ["MADRID", "BARAJAS"]],
  ["BCN", "Barcelona", "Europe/Madrid", ["BARCELONA"]],
  ["LIS", "Lisbon", "Europe/Lisbon", ["LISBON"]],
  ["ATH", "Athens", "Europe/Athens", ["ATHENS"]],
  ["LCA", "Larnaca", "Asia/Nicosia", ["LARNACA"]],
  ["PFO", "Paphos", "Asia/Nicosia", ["PAPHOS"]],
  ["IST", "Istanbul", "Europe/Istanbul", ["ISTANBUL"]],
  ["DXB", "Dubai", "Asia/Dubai", ["DUBAI"]],
  ["AUH", "Abu Dhabi", "Asia/Dubai", ["ABU DHABI"]],
  ["DOH", "Doha", "Asia/Qatar", ["DOHA", "HAMAD"]],
  ["BOM", "Mumbai", "Asia/Kolkata", ["MUMBAI"]],
  ["DEL", "Delhi", "Asia/Kolkata", ["DELHI"]],
  ["BKK", "Bangkok", "Asia/Bangkok", ["BANGKOK", "SUVARNABHUMI"]],
  ["SIN", "Singapore", "Asia/Singapore", ["SINGAPORE", "CHANGI"]],
  ["HKG", "Hong Kong", "Asia/Hong_Kong", ["HONG KONG"]],
  ["NRT", "Tokyo", "Asia/Tokyo", ["NARITA"]],
  ["HND", "Tokyo", "Asia/Tokyo", ["HANEDA"]],
  ["ICN", "Seoul", "Asia/Seoul", ["INCHEON", "SEOUL"]],
  ["PEK", "Beijing", "Asia/Shanghai", ["BEIJING"]],
  ["PVG", "Shanghai", "Asia/Shanghai", ["SHANGHAI", "PUDONG"]],
  ["SYD", "Sydney", "Australia/Sydney", ["SYDNEY"]],
  ["MEL", "Melbourne", "Australia/Melbourne", ["MELBOURNE"]],
  ["JFK", "New York", "America/New_York", ["KENNEDY", "JFK"]],
  ["EWR", "Newark", "America/New_York", ["NEWARK"]],
  ["BOS", "Boston", "America/New_York", ["BOSTON", "LOGAN"]],
  ["IAD", "Washington", "America/New_York", ["DULLES"]],
  ["MIA", "Miami", "America/New_York", ["MIAMI"]],
  ["ATL", "Atlanta", "America/New_York", ["ATLANTA"]],
  ["ORD", "Chicago", "America/Chicago", ["O'HARE", "CHICAGO"]],
  ["DFW", "Dallas", "America/Chicago", ["DALLAS"]],
  ["DEN", "Denver", "America/Denver", ["DENVER"]],
  ["LAX", "Los Angeles", "America/Los_Angeles", ["LOS ANGELES"]],
  ["SFO", "San Francisco", "America/Los_Angeles", ["SAN FRANCISCO"]],
  ["SEA", "Seattle", "America/Los_Angeles", ["SEATTLE"]],
  ["LAS", "Las Vegas", "America/Los_Angeles", ["LAS VEGAS"]],
  ["YYZ", "Toronto", "America/Toronto", ["TORONTO", "PEARSON"]],
  ["YUL", "Montreal", "America/Toronto", ["MONTREAL"]],
  ["MEX", "Mexico City", "America/Mexico_City", ["MEXICO CITY"]],
];

const BY_CODE = new Map(AIRPORTS.map(([code, city, tz, words]) => [code, { code, city, tz, name: words[0] }]));
export const airport = (code) => BY_CODE.get(String(code || "").toUpperCase()) || null;

// Airports named in a piece of text, in the order of their last mention (by names like "HEATHROW").
export function airportsNamed(text) {
  const t = String(text || "").toUpperCase();
  const hits = [];
  for (const [code, , , words] of AIRPORTS) {
    let best = -1;
    for (const w of words) {
      const i = t.lastIndexOf(w); // the last mention: callers look at the text just before a flight number
      if (i > best) best = i;
    }
    if (best >= 0) hits.push({ code, index: best });
  }
  hits.sort((a, b) => a.index - b.index);
  // The same city twice (LONDON CITY inside "LONDON CITY AIRPORT", TEL AVIV + BEN GURION): keep the first per spot.
  return hits.filter((h, i) => i === 0 || h.index - hits[i - 1].index > 3).map((h) => h.code);
}

// Epoch ms of a wall-clock time at a place: "2026-12-23", "14:20", "Europe/London".
export function zonedToUtc(date, time, tz) {
  const guess = Date.parse(`${date}T${time}:00Z`);
  if (!Number.isFinite(guess) || !tz) return null;
  const offsetAt = (ms) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
      .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - ms;
  };
  let ms = guess - offsetAt(guess);
  ms = guess - offsetAt(ms);
  return ms;
}
