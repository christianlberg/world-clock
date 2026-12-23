/** IANA time-zone helpers built on the platform Intl database. */

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const partFormatters = new Map();
const zonedPartsCache = new Map();
const offsetCache = new Map();
const dstCache = new Map();
let cachedDeviceTz = null;

function formatter(timeZone) {
  let fmt = partFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      hourCycle: "h23",
    });
    partFormatters.set(timeZone, fmt);
  }
  return fmt;
}

export function zonedParts(ms, timeZone) {
  const minBucket = Math.floor(ms / 60000);
  const key = timeZone + "|" + minBucket;
  const hit = zonedPartsCache.get(key);
  if (hit) return hit;

  const parts = formatter(timeZone).formatToParts(new Date(minBucket * 60000));
  let year = 0, month = 1, day = 1, hour = 0, minute = 0, second = 0, weekday = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    switch (part.type) {
      case "year": year = Number(part.value); break;
      case "month": month = Number(part.value); break;
      case "day": day = Number(part.value); break;
      case "hour": hour = Number(part.value); break;
      case "minute": minute = Number(part.value); break;
      case "second": second = Number(part.value); break;
      case "weekday": {
        const w = WEEKDAYS.indexOf(part.value);
        weekday = w < 0 ? 0 : w;
        break;
      }
    }
  }
  const result = { year, month, day, hour, minute, second, weekday };
  if (zonedPartsCache.size > 4096) zonedPartsCache.clear();
  zonedPartsCache.set(key, result);
  return result;
}

export function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

export function formatTime(parts) {
  return pad2(parts.hour) + ":" + pad2(parts.minute);
}

export function formatDateLine(parts) {
  return WEEKDAYS[parts.weekday] + ", " + parts.day + " " + MONTHS[parts.month - 1] + " " + parts.year;
}

export function formatShareDate(parts) {
  return WEEKDAYS[parts.weekday] + " " + parts.day + " " + MONTHS_SHORT[parts.month - 1];
}

export function offsetMinutes(ms, timeZone) {
  const minBucket = Math.floor(ms / 60000);
  const key = timeZone + "|" + minBucket;
  const hit = offsetCache.get(key);
  if (hit !== undefined) return hit;

  const p = zonedParts(minBucket * 60000, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const off = Math.round((asUtc - minBucket * 60000) / 60000);
  if (offsetCache.size > 4096) offsetCache.clear();
  offsetCache.set(key, off);
  return off;
}

export function diffHours(ms, fromZone, toZone) {
  return (offsetMinutes(ms, toZone) - offsetMinutes(ms, fromZone)) / 60;
}

export function formatDiff(hours) {
  if (Math.abs(hours) < 0.01) return "0 h";
  const sign = hours > 0 ? "+" : "−";
  const abs = Math.abs(hours);
  const text = Number.isInteger(abs) ? String(abs) : abs.toFixed(1).replace(/\.0$/, "");
  return sign + text + " h";
}

export function zonedTimeToUtc(timeZone, year, month, day, hour, minute) {
  let utc = Date.UTC(year, month - 1, day, hour, minute, 0);
  for (let i = 0; i < 4; i += 1) {
    const offset = offsetMinutes(utc, timeZone);
    const next = Date.UTC(year, month - 1, day, hour, minute, 0) - offset * 60000;
    if (next === utc) break;
    utc = next;
  }
  return utc;
}

export function addLocalDays(parts, days) {
  const utc = Date.UTC(parts.year, parts.month - 1, parts.day + days, 12, 0, 0);
  const d = new Date(utc);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

export function sameYmd(a, b) {
  return a.year === b.year && a.month === b.month && a.day === b.day;
}

export function isWeekend(parts) {
  return parts.weekday === 0 || parts.weekday === 6;
}

export function isWorkingHours(parts) {
  return !isWeekend(parts) && parts.hour >= 8 && parts.hour < 17;
}

/** Next DST transition within `withinMs`, if the offset changes.
 *  Coarse-samples every 3 days (<=5 checks) and binary-searches only when an offset changes,
 *  cached per zone per hour bucket.
 */
export function upcomingDstChange(ms, timeZone, withinMs = 14 * 86400000) {
  const hourBucket = Math.floor(ms / 3600000);
  const key = timeZone + "|" + hourBucket + "|" + withinMs;
  if (dstCache.has(key)) return dstCache.get(key);

  const baseMs = hourBucket * 3600000;
  const endMs = baseMs + withinMs;
  const coarseStep = 3 * 86400000;
  let prevT = baseMs;
  let prevOff = offsetMinutes(baseMs, timeZone);
  let found = null;

  for (let t = Math.min(endMs, baseMs + coarseStep); ; t = Math.min(endMs, t + coarseStep)) {
    const off = offsetMinutes(t, timeZone);
    if (off !== prevOff) {
      let lo = prevT;
      let hi = t;
      while (hi - lo > 60000) {
        const mid = Math.floor((lo + hi) / 2);
        if (offsetMinutes(mid, timeZone) === prevOff) lo = mid;
        else hi = mid;
      }
      found = { at: hi, from: prevOff, to: off };
      break;
    }
    if (t >= endMs) break;
    prevT = t;
    prevOff = off;
  }

  if (dstCache.size > 1024) dstCache.clear();
  dstCache.set(key, found);
  return found;
}

export function solarPosition(ms) {
  const rad = Math.PI / 180;
  const jd = ms / 86400000 + 2440587.5;
  const n = jd - 2451545.0;
  const L = (280.46 + 0.9856474 * n) % 360;
  const g = ((357.528 + 0.9856003 * n) % 360) * rad;
  const lambda = (L + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad;
  const epsilon = (23.439 - 0.0000004 * n) * rad;
  const ra = Math.atan2(Math.cos(epsilon) * Math.sin(lambda), Math.cos(lambda));
  const decl = Math.asin(Math.sin(epsilon) * Math.sin(lambda));
  const gmst = (18.697374558 + 24.06570982441908 * n) % 24;
  let lon = ra / rad - gmst * 15;
  lon = ((lon + 540) % 360) - 180;
  return { lat: decl / rad, lon };
}

export function solarElevation(ms, lat, lon) {
  const sun = solarPosition(ms);
  const rad = Math.PI / 180;
  const lat1 = lat * rad;
  const lat2 = sun.lat * rad;
  const dLon = (lon - sun.lon) * rad;
  const cosZenith =
    Math.sin(lat1) * Math.sin(lat2) + Math.cos(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return Math.asin(Math.max(-1, Math.min(1, cosZenith))) / rad;
}

export function isNightAt(ms, lat, lon) {
  return solarElevation(ms, lat, lon) < -0.833;
}

const SYNODIC_MONTH = 29.530588853;
// Mean new moon: 2000-01-06 18:14 UTC.
const NEW_MOON_JD = 2451550.1;

/** Lunar phase for an instant. phase 0 = new, 0.5 = full; illumination 0..1. */
export function moonPhase(ms) {
  const jd = ms / 86400000 + 2440587.5;
  let phase = ((jd - NEW_MOON_JD) / SYNODIC_MONTH) % 1;
  if (phase < 0) phase += 1;
  const illumination = (1 - Math.cos(2 * Math.PI * phase)) / 2;
  return {
    phase,
    illumination,
    waxing: phase < 0.5,
    ageDays: phase * SYNODIC_MONTH,
  };
}

export function moonPhaseName(phase) {
  if (phase < 0.03 || phase >= 0.97) return "New moon";
  if (phase < 0.22) return "Waxing crescent";
  if (phase < 0.28) return "First quarter";
  if (phase < 0.47) return "Waxing gibbous";
  if (phase < 0.53) return "Full moon";
  if (phase < 0.72) return "Waning gibbous";
  if (phase < 0.78) return "Last quarter";
  return "Waning crescent";
}

export function roundToNearestHour(ms, timeZone) {
  const p = zonedParts(ms, timeZone);
  let { year, month, day, hour, minute } = p;
  if (minute >= 30) hour += 1;
  if (hour >= 24) {
    hour = 0;
    const next = addLocalDays(p, 1);
    year = next.year;
    month = next.month;
    day = next.day;
  }
  return zonedTimeToUtc(timeZone, year, month, day, hour, 0);
}

export function deviceTimeZone() {
  if (!cachedDeviceTz) {
    cachedDeviceTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  }
  return cachedDeviceTz;
}

export function zoneCityName(timeZone) {
  if (!timeZone) return "On my device";
  const tail = timeZone.split("/").pop() || timeZone;
  return tail.replace(/_/g, " ");
}
