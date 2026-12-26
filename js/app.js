import {
  addLocalDays,
  deviceTimeZone,
  diffHours,
  formatDateLine,
  formatDiff,
  formatTime,
  isNightAt,
  isWorkingHours,
  moonPhase,
  moonPhaseName,
  roundToNearestHour,
  sameYmd,
  upcomingDstChange,
  zonedParts,
  zonedTimeToUtc,
  zoneCityName,
} from "./time.js";
const DEFAULT_GLOBE_DAY = 0.28;
const LIGHT_GREY_GLOBE_DAY = 0.65;
const GLOBE_DAY_MIN = 0.14;
const GLOBE_DAY_MAX = 0.78;
function clampGlobeDay(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_GLOBE_DAY;
  return Math.min(GLOBE_DAY_MAX, Math.max(GLOBE_DAY_MIN, n));
}
let globeModulePromise = null;
function loadGlobeModule() {
  if (!globeModulePromise) globeModulePromise = import("./globe.js");
  return globeModulePromise;
}

const STORE_KEY = "christian.worldclock.v1";
// Second copy of the same data. Used only if the main copy is missing, so settings survive
// a release that cannot read the main copy. Never used to overwrite saved settings.
const BACKUP_KEY = "christian.worldclock.v1.backup";
const READABLE_OUTLINE = "#e6e6e6";
const DEFAULT_CITY_IDS = [3369157, 4164138, 1622786, 2925533, 2643743, 2174003, 5368361];
const DEFAULT_SETTINGS = {
  theme: "#1a8cff",
  timeBar: true,
  timeBarPosition: "right",
  timeBarIcon: "plane",
  planeScheme: "white-on-blue",
  nightBackground: true,
  nightRowsRev: 2,
  fixedCity: false,
  fixedCityId: 108410,
  showFlags: true,
  showSunMoon: true,
  globeDay: DEFAULT_GLOBE_DAY,
  // null = not chosen: follow the theme, except a very dark theme gets a light readable outline.
  outlineColor: null,
  // null = not chosen: the globe highlight uses the theme colour, as before.
  highlightColor: null,
};
const PRESET_COLORS = [
  "#1a8cff", "#5856d6", "#34c759", "#00c7be", "#ff9500", "#ff3b30",
  "#ff2d55", "#af52de", "#a2845e", "#8e8e93", "#0b1f3a", "#d4af37",
];

const $ = (id) => document.getElementById(id);

const ACTIVE_CITIES_KEY = "wc_active_cities_v1";
const state = {
  cities: [],
  cityMap: new Map(),
  allCitiesLoaded: false,
  sortedCitiesCache: null,
  citiesByLetter: null,
  meta: { countries: {} },
  countriesGeo: null,
  timezonesGeo: null,
  tzBoundariesGeo: null,
  cityIds: [...DEFAULT_CITY_IDS],
  settings: { ...DEFAULT_SETTINGS },
  editing: false,
  sharing: false,
  shareIds: [],
  overlapIds: [],
  openDeleteId: null,
  deleteAnimId: null,
  live: true,
  pinnedMs: Date.now(),
  offsetHours: 0,
  showGlobe: false,
  globe: null,
  settingsGlobe: null,
  pickLetter: null,
  pickMode: "add",
  lastHit: null,
  overlapScrubMin: 0,
  overlapDayStart: 0,
};

function save() {
  const payload = JSON.stringify({
    cityIds: state.cityIds,
    settings: state.settings,
  });
  try {
    localStorage.setItem(STORE_KEY, payload);
  } catch {
    /* storage unavailable */
  }
  try {
    localStorage.setItem(BACKUP_KEY, payload);
  } catch {
    /* storage unavailable */
  }
  saveActiveCityCache();
}

function readStored(key) {
  try {
    const raw = JSON.parse(localStorage.getItem(key) || "null");
    return raw && typeof raw === "object" ? raw : null;
  } catch {
    return null;
  }
}

function load() {
  try {
    let raw = readStored(STORE_KEY);
    if (!raw) {
      raw = readStored(BACKUP_KEY);
      if (raw) {
        try {
          localStorage.setItem(STORE_KEY, JSON.stringify(raw));
        } catch {
          /* ignore */
        }
      }
    }
    if (!raw) return;
    try {
      // Keep the backup copy current, including settings saved by earlier releases.
      const stored = JSON.stringify(raw);
      if (localStorage.getItem(BACKUP_KEY) !== stored) localStorage.setItem(BACKUP_KEY, stored);
    } catch {
      /* ignore */
    }
    if (Array.isArray(raw.cityIds) && raw.cityIds.length) state.cityIds = raw.cityIds;
    if (raw.settings) state.settings = { ...DEFAULT_SETTINGS, ...raw.settings };
    if (!raw.settings || raw.settings.nightRowsRev !== 2) {
      state.settings.nightBackground = true;
      state.settings.nightRowsRev = 2;
    }
    state.settings.globeDay = clampGlobeDay(state.settings.globeDay);
    if (state.settings.showSunMoon !== false) state.settings.showSunMoon = true;
  } catch {
    /* keep defaults */
  }
}

function cityById(id) {
  return state.cityMap.get(id);
}

function indexCities(list, { full = false } = {}) {
  if (!Array.isArray(list)) return;
  for (let i = 0; i < list.length; i += 1) {
    const c = list[i];
    if (c && c.id != null) state.cityMap.set(c.id, c);
  }
  if (full) {
    state.cities = list;
    state.allCitiesLoaded = true;
    state.sortedCitiesCache = null;
    state.citiesByLetter = null;
  } else {
    state.cities = [...state.cityMap.values()];
  }
}

function saveActiveCityCache() {
  if (!state.cityMap.size) return;
  try {
    const want = new Set([...state.cityIds, state.settings.fixedCityId, 108410]);
    const loc = localCity();
    if (loc && loc.id) want.add(loc.id);
    const keep = [];
    for (const id of want) {
      const c = state.cityMap.get(id);
      if (c) {
        keep.push({
          id: c.id, name: c.name, cc: c.cc, region: c.region,
          tz: c.tz, lat: c.lat, lon: c.lon, pop: c.pop, aliases: c.aliases || [],
        });
      }
    }
    if (keep.length) localStorage.setItem(ACTIVE_CITIES_KEY, JSON.stringify(keep));
  } catch {
    /* ignore */
  }
}

function hydrateCachedCities() {
  try {
    const raw = JSON.parse(localStorage.getItem(ACTIVE_CITIES_KEY) || "null");
    if (Array.isArray(raw) && raw.length) indexCities(raw, { full: false });
  } catch {
    /* ignore */
  }
}

function hasAllActiveCities() {
  for (let i = 0; i < state.cityIds.length; i += 1) {
    if (!state.cityMap.has(state.cityIds[i])) return false;
  }
  if (state.settings.fixedCityId && !state.cityMap.has(state.settings.fixedCityId)) return false;
  return state.cityMap.size > 0;
}

function localZone() {
  if (state.settings.fixedCity) {
    const fixed = cityById(state.settings.fixedCityId);
    if (fixed) return fixed.tz;
  }
  return deviceTimeZone();
}

function fixedCityActive() {
  return !!(state.settings.fixedCity && cityById(state.settings.fixedCityId));
}

function localCity() {
  if (state.settings.fixedCity) {
    const fixed = cityById(state.settings.fixedCityId);
    if (fixed) return fixed;
  }
  const zone = deviceTimeZone();
  const named = state.cities.find((c) => c.tz === zone && c.name === zoneCityName(zone));
  const match = named || state.cities.find((c) => c.tz === zone);
  if (match) {
    return { ...match, name: "Current Local Time", region: match.name };
  }
  return {
    id: 0,
    name: "Current Local Time",
    cc: "",
    region: "On my device",
    tz: zone,
    lat: 0,
    lon: 0,
    pop: 0,
    aliases: [],
  };
}

function displayedMs() {
  const base = state.live ? Date.now() : state.pinnedMs;
  return base + state.offsetHours * 3600000;
}

function liveBaseMs() {
  return state.live ? Date.now() : state.pinnedMs;
}

function flagSrc(city) {
  if (!city?.cc) return "";
  let code = city.cc.toLowerCase();
  if (city.cc === "GB") {
    const map = {
      England: "gb-eng",
      Scotland: "gb-sct",
      Wales: "gb-wls",
      "Northern Ireland": "gb-nir",
    };
    code = map[city.region] || "gb";
  }
  return `flags/${code}.svg`;
}

function relativeLuminance(hex) {
  const n = String(hex || "").replace("#", "");
  if (n.length !== 6) return 1;
  const parts = [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16) / 255);
  const lin = parts.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function isVeryDarkTheme(hex) {
  return relativeLuminance(hex) < 0.08;
}

function outlineColorInUse() {
  const chosen = state.settings.outlineColor;
  if (chosen === "theme") return state.settings.theme;
  if (typeof chosen === "string" && /^#[0-9a-f]{6}$/i.test(chosen)) return chosen.toLowerCase();
  if (isVeryDarkTheme(state.settings.theme)) return READABLE_OUTLINE;
  return state.settings.theme;
}

function highlightColorInUse() {
  const chosen = state.settings.highlightColor;
  if (typeof chosen === "string" && /^#[0-9a-f]{6}$/i.test(chosen)) return chosen.toLowerCase();
  return String(state.settings.theme).toLowerCase();
}

function applyGlobeColours(globe) {
  if (!globe) return;
  globe.setTheme(state.settings.theme);
  globe.setOutline(outlineColorInUse());
  if (globe.setHighlightColour) {
    const chosen = state.settings.highlightColor;
    globe.setHighlightColour(typeof chosen === "string" && /^#[0-9a-f]{6}$/i.test(chosen) ? chosen : null);
  }
}

function hexHueSatLight(hex) {
  const n = String(hex || "").replace("#", "");
  if (n.length !== 6) return null;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const sat = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return { h: h * 60, s: sat, l };
}

function contrastRatio(a, b) {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

// Navy theme (the navy preset #0b1f3a, the icon navy #1f3861, or a dark navy close to them):
// text and icons on the theme-coloured bars use gold instead of white.
const NAVY_GOLD = "#d4af37";
function isNavyTheme(hex) {
  const hsl = hexHueSatLight(hex);
  if (!hsl) return false;
  if (hsl.h < 205 || hsl.h > 245) return false;
  if (hsl.s < 0.35) return false;
  if (hsl.l < 0.05 || hsl.l > 0.32) return false;
  return contrastRatio(hex, NAVY_GOLD) >= 4.5;
}

function applyChrome() {
  const theme = state.settings.theme;
  document.documentElement.style.setProperty("--theme", theme);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme);
  document.documentElement.style.background = theme;
  document.body.style.background = theme;
  document.body.classList.toggle("timebar-off", !state.settings.timeBar);
  document.body.classList.toggle("timebar-left", state.settings.timeBar && state.settings.timeBarPosition === "left");
  document.body.classList.toggle("timebar-right", state.settings.timeBar && state.settings.timeBarPosition !== "left");
  const planeScheme = state.settings.planeScheme === "blue-on-white" ? "blue-on-white" : "white-on-blue";
  state.settings.planeScheme = planeScheme;
  document.body.classList.toggle("plane-white-on-blue", planeScheme === "white-on-blue");
  document.body.classList.toggle("plane-blue-on-white", planeScheme === "blue-on-white");
  document.body.classList.toggle("night-bg", !!state.settings.nightBackground);
  document.body.classList.toggle("navy-gold", isNavyTheme(theme));
  // Fixed City on: keep the top row in place while the other cities scroll.
  document.body.classList.toggle("fixed-city", fixedCityActive());
  $("pager").classList.toggle("show-globe", state.showGlobe);
  $("btn-now").classList.toggle("active", state.live && state.offsetHours === 0);
  if (state.globe) {
    applyGlobeColours(state.globe);
    state.globe.setPaused(!state.showGlobe);
    state.globe.setDayLight(state.settings.globeDay);
    state.globe.setInstant(displayedMs());
  }
  if (state.settingsGlobe && !$("settings-globe-preview").hidden && !$("sheet-settings").hidden) {
    syncSettingsPreviewGlobe();
  }
}

const TIMEBAR_ICONS = [
  { id: "plane", label: "Airplane" },
  { id: "rocket", label: "Rocket" },
  { id: "arrow1", label: "Arrow1" },
  { id: "arrow2", label: "Arrow2" },
  { id: "circle", label: "Circle" },
  { id: "square", label: "Square" },
  { id: "star", label: "Star" },
  { id: "diamond", label: "Diamond" },
  { id: "heart", label: "Heart" },
];

function normalizeTimeBarIcon(id) {
  return TIMEBAR_ICONS.some((i) => i.id === id) ? id : "plane";
}

function planeSvg() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z"/></svg>`;
}

function timeBarIconSvg(id) {
  switch (normalizeTimeBarIcon(id)) {
    case "rocket":
      return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2c2.8 2.2 4.2 5.6 4.2 9.4l2.3 2.4c.3.3.4.7.2 1.1l-.8 1.6c-.2.4-.7.6-1.1.4l-2.1-.9H9.3l-2.1.9c-.4.2-.9 0-1.1-.4l-.8-1.6c-.2-.4-.1-.8.2-1.1l2.3-2.4C7.8 7.6 9.2 4.2 12 2Zm0 5.4a1.9 1.9 0 1 0 0 3.8 1.9 1.9 0 0 0 0-3.8ZM9.6 17.5h4.8c-.3 1.7-1.1 3.1-2.4 4.3-1.3-1.2-2.1-2.6-2.4-4.3Z"/></svg>`;
    case "arrow1":
      return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5.2 4.8 12.1l1.7 1.7L12 8.5l5.5 5.3 1.7-1.7L12 5.2Zm0 5.6-7.2 6.9 1.7 1.7 5.5-5.3 5.5 5.3 1.7-1.7-7.2-6.9Z"/></svg>`;
    case "arrow2":
      return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4.2 5.4 10.6l1.7 1.7L12 7.6l4.9 4.7 1.7-1.7L12 4.2Zm0 15.6 6.6-6.4-1.7-1.7L12 16.4l-4.9-4.7-1.7 1.7 6.6 6.4Z"/></svg>`;
    case "circle":
      return `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7.5"/></svg>`;
    case "square":
      return `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="1.8"/></svg>`;
    case "star":
      return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.8 14.9 8.7l6.5.9-4.7 4.6 1.1 6.4L12 17.6l-5.8 3 1.1-6.4-4.7-4.6 6.5-.9L12 2.8Z"/></svg>`;
    case "diamond":
      return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.8 18.2 12 12 21.2 5.8 12 12 2.8Z"/></svg>`;
    case "heart":
      return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.4 4.7 13.5A4.9 4.9 0 0 1 11.7 6.6l.3.3.3-.3a4.9 4.9 0 0 1 7 6.9L12 20.4Z"/></svg>`;
    default:
      return planeSvg();
  }
}

function sunSvg() {
  const rays = Array.from({ length: 8 }, (_, i) =>
    `<rect x="10.55" y="1.15" width="2.9" height="3.55" rx="1.45" fill="currentColor" transform="rotate(${i * 45} 12 12)"/>`
  ).join("");
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="5.9" fill="currentColor"/>${rays}</svg>`;
}

function moonSvg(ms, lat) {
  const { phase, illumination, waxing } = moonPhase(ms);
  const southern = lat < 0;
  const litOnRight = southern ? !waxing : waxing;
  const r = 9.2;
  const cx = 12;
  const cy = 12;
  const name = moonPhaseName(phase);
  let lit = "";
  if (illumination >= 0.985) {
    lit = `<circle class="moon-lit" cx="${cx}" cy="${cy}" r="${r}"/>`;
  } else if (illumination > 0.015) {
    const rx = Math.max(0.15, Math.abs(1 - 2 * illumination) * r);
    const crescent = illumination < 0.5;
    const limbSweep = litOnRight ? 1 : 0;
    const termSweep = litOnRight ? (crescent ? 0 : 1) : (crescent ? 1 : 0);
    lit = `<path class="moon-lit" d="M ${cx} ${cy - r} A ${r} ${r} 0 0 ${limbSweep} ${cx} ${cy + r} A ${rx.toFixed(2)} ${r} 0 0 ${termSweep} ${cx} ${cy - r} Z"/>`;
  }
  return `<svg viewBox="0 0 24 24" aria-hidden="true" data-phase="${phase.toFixed(3)}" data-illum="${illumination.toFixed(3)}" data-south="${southern ? "1" : "0"}" data-phase-name="${name}"><circle class="moon-dark" cx="${cx}" cy="${cy}" r="${r}"/>${lit}</svg>`;
}

// Pictograms are spaced 128px apart (was 64px), so half as many show on the bar.
const TIMEBAR_MARK_STEP = 128;
// Dragging the bar by this many pixels moves the displayed time by one hour.
const TIMEBAR_PX_PER_HOUR = 28;
const timeBarAnim = {
  offset: 0,
  dragging: false,
  dragBaseOffset: 0,
  lastIcon: null,
  inertiaId: 0,
  velocity: 0, // px per ms, positive = downward
  samples: [],
  anchorOffset: 0,
  anchorHours: 0,
};

function applyTimeBarTransform() {
  const track = $("timebar-track");
  if (!track) return;
  let y = timeBarAnim.offset % TIMEBAR_MARK_STEP;
  if (y > 0) y -= TIMEBAR_MARK_STEP;
  track.style.transform = `translate3d(0, ${y.toFixed(2)}px, 0)`;
}

function renderTimeBar() {
  const track = $("timebar-track");
  if (!track) return;
  const iconId = normalizeTimeBarIcon(state.settings.timeBarIcon);
  if (timeBarAnim.lastIcon === iconId && track.childElementCount > 0) {
    applyTimeBarTransform();
    return;
  }
  timeBarAnim.lastIcon = iconId;
  const svg = timeBarIconSvg(iconId);
  const marks = [];
  // Enough marks to cover the tallest bar plus one step of travel on each side.
  const markCount = Math.ceil((window.innerHeight || 900) / TIMEBAR_MARK_STEP) + 3;
  for (let i = 0; i < markCount; i += 1) {
    marks.push(`<div class="timebar-mark">${svg}</div>`);
  }
  track.innerHTML = marks.join("");
  applyTimeBarTransform();
}

function dstChip(ms, tz) {
  const change = upcomingDstChange(ms, tz);
  if (!change) return "";
  const when = zonedParts(change.at, tz);
  const dir = change.to > change.from ? "forward" : "back";
  return `<span class="chip dst">Clocks ${dir} ${when.day}/${when.month}</span>`;
}

function rowHtml(city, { local = false, liveParts }) {
  const ms = displayedMs();
  const parts = zonedParts(ms, city.tz);
  const night = isNightAt(ms, city.lat, city.lon);
  const work = isWorkingHours(parts);
  const baseParts = zonedParts(liveBaseMs(), city.tz);
  const dateShift = !sameYmd(parts, baseParts);
  const diff = local ? "" : formatDiff(diffHours(ms, localZone(), city.tz));
  const flags = state.settings.showFlags && city.cc
    ? `<img class="flag" alt="" src="${flagSrc(city)}" />`
    : "";
  const fixedLocal = local && fixedCityActive();
  const title = local && !fixedLocal ? "Current Local Time" : city.name;
  const nameHtml = local && !fixedLocal ? "Current Local<br>Time" : city.name;
  const subtitle = local
    ? fixedLocal
      ? `Fixed city · ${city.region || city.tz}`
      : city.region || "On my device"
    : city.region;
  const rowId = local ? 0 : city.id;
  const overlapSelected = !state.sharing && state.overlapIds.includes(rowId);
  const shareCheck = state.sharing
    ? `<button type="button" class="share-check ${state.shareIds.includes(rowId) ? "on" : ""}" data-share-id="${rowId}" aria-label="${state.shareIds.includes(rowId) ? "Deselect" : "Select"} ${title}" aria-pressed="${state.shareIds.includes(rowId) ? "true" : "false"}">${state.shareIds.includes(rowId) ? "✓" : ""}</button>`
    : "";
  const article = `
    <article class="row ${local ? "local" : ""} ${night ? "night" : ""} ${dateShift ? "date-shift" : ""} ${state.sharing ? "sharing" : ""} ${overlapSelected ? "overlap-selected" : ""}" data-id="${rowId}" data-tz="${city.tz}" aria-pressed="${overlapSelected ? "true" : "false"}">
      ${shareCheck}
      <div class="row-main">
        <div class="city-line">${flags}<div class="city-name">${nameHtml}</div></div>
        <div class="muted">${subtitle}</div>
        <div class="date">${formatDateLine(parts)}</div>
        <div class="meta-line">
          ${diff ? `<span class="chip diff">${diff}</span>` : ""}
          ${work ? `<span class="chip work">Working hours</span>` : ""}
          ${dstChip(ms, city.tz)}
        </div>
      </div>
      <div class="row-side">
        <button type="button" class="time" data-edit-time="${city.id}" data-tz="${city.tz}" data-name="${title}">${formatTime(parts)}</button>
        ${state.settings.showSunMoon ? `<div class="sunmoon" aria-label="${night ? moonPhaseName(moonPhase(ms).phase) : "Day"}">${night ? moonSvg(ms, city.lat) : sunSvg()}</div>` : ""}
      </div>
    </article>
  `;
  if (!state.editing) return article;
  if (local) {
    return `
      <div class="row-shell local-shell" data-shell="0">
        <div class="row-slide">
          ${article}
          <span class="handle handle-spacer" aria-hidden="true"></span>
        </div>
      </div>
    `;
  }
  const open = state.openDeleteId === city.id;
  const animate = state.deleteAnimId === city.id;
  return `
    <div class="row-shell ${open ? "delete-open" : ""} ${animate ? "animate" : ""}" data-shell="${city.id}">
      <button type="button" class="del" data-del="${city.id}" aria-label="${open ? "Close delete" : "Delete"}" aria-expanded="${open ? "true" : "false"}"><span class="del-bar"></span></button>
      <div class="row-slide">
        ${article}
        <button type="button" class="handle" data-handle="${city.id}" aria-label="Reorder">≡</button>
      </div>
      <button type="button" class="row-delete-btn" data-confirm-del="${city.id}">Delete</button>
    </div>
  `;
}

function pruneOverlapIds() {
  const allowed = new Set([0, ...state.cityIds]);
  state.overlapIds = state.overlapIds.filter((id) => allowed.has(id));
}

function overlapCities() {
  pruneOverlapIds();
  if (!state.overlapIds.length) return [];
  return state.overlapIds
    .map((id) => {
      const city = id === 0 ? localCity() : cityById(id);
      return city ? { id, city } : null;
    })
    .filter(Boolean);
}

function overlapHourLabel(hour) {
  return `${String(hour).padStart(2, "0")}:00`;
}

function overlapResult() {
  const ms = displayedMs();
  const zone = localZone();
  const cities = overlapCities();
  const scoped = state.overlapIds.length > 0;
  if (!cities.length) return null;
  const start = zonedParts(ms, zone);
  const dayStart = zonedTimeToUtc(zone, start.year, start.month, start.day, 0, 0);
  const flagsByCity = cities.map((entry) => workingHourFlags(entry.city, dayStart));
  let best = { count: -1, from: null, to: null };
  let run = null;
  for (let h = 0; h < 24; h += 1) {
    let count = 0;
    for (let c = 0; c < flagsByCity.length; c += 1) {
      if (flagsByCity[c][h]) count += 1;
    }
    if (count > best.count) best = { count, from: h, to: h + 1 };
    else if (count === best.count && best.to === h) best.to = h + 1;
    if (count === cities.length) {
      if (!run) run = { from: h, to: h + 1 };
      else if (run.to === h) run.to = h + 1;
    }
  }
  let window = run;
  let compromise = null;
  if (!run) {
    compromise = compromiseWindow(cities, dayStart, flagsByCity);
    window = compromise;
  }
  return { cities, scoped, zone, dayStart, best, run, window, compromise, start };
}

function workingHourFlags(city, dayStart) {
  const flags = [];
  for (let h = 0; h < 24; h += 1) {
    const t = dayStart + h * 3600000 + 30 * 60000;
    flags.push(isWorkingHours(zonedParts(t, city.tz)));
  }
  return flags;
}

function hoursOutsideWorking(flags, h) {
  if (flags[h]) return 0;
  let best = Infinity;
  for (let w = 0; w < 24; w += 1) {
    if (!flags[w]) continue;
    const late = (h - w + 24) % 24;
    const early = (w - h + 24) % 24;
    best = Math.min(best, late, early);
  }
  return best;
}

function compromiseWindow(cities, dayStart, precomputedFlags) {
  const flags = precomputedFlags || cities.map((entry) => workingHourFlags(entry.city, dayStart));
  if (flags.some((row) => row.every((on) => !on))) return null;
  const outside = [];
  for (let h = 0; h < 24; h += 1) {
    const perCity = flags.map((row) => hoursOutsideWorking(row, h));
    outside.push({
      max: Math.max(...perCity),
      total: perCity.reduce((sum, n) => sum + n, 0),
      perCity,
    });
  }
  const limit = Math.min(...outside.map((slot) => slot.max));
  if (!Number.isFinite(limit) || limit <= 0) return null;
  let best = null;
  let h = 0;
  while (h < 24) {
    if (outside[h].max > limit) {
      h += 1;
      continue;
    }
    let end = h + 1;
    while (end < 24 && outside[end].max <= limit) end += 1;
    const total = outside.slice(h, end).reduce((sum, slot) => sum + slot.total, 0);
    const length = end - h;
    if (!best || length > best.to - best.from || (length === best.to - best.from && total < best.total)) {
      best = { from: h, to: end, total, limit };
    }
    h = end;
  }
  if (!best) return null;
  best.adjustments = cities.map((entry, index) => {
    let late = 0;
    let early = 0;
    for (let hour = best.from; hour < best.to; hour += 1) {
      if (flags[index][hour]) continue;
      let nearestLate = Infinity;
      let nearestEarly = Infinity;
      for (let w = 0; w < 24; w += 1) {
        if (!flags[index][w]) continue;
        nearestLate = Math.min(nearestLate, (hour - w + 24) % 24);
        nearestEarly = Math.min(nearestEarly, (w - hour + 24) % 24);
      }
      if (nearestLate <= nearestEarly) late = Math.max(late, nearestLate);
      else early = Math.max(early, nearestEarly);
    }
    return { title: overlapCityTitle(entry), late, early };
  }).filter((item) => item.late || item.early);
  return best;
}

function overlapText() {
  if (!state.overlapIds.length) return "";
  const result = overlapResult();
  if (!result) return "";
  const { zone, run, compromise } = result;
  if (run) {
    return `Best overlap: ${overlapHourLabel(run.from)}–${overlapHourLabel(run.to)} ${zoneCityName(zone)} is working time in every selected city.`;
  }
  if (!compromise) return "No working-hours overlap today across the selected cities.";
  const bits = compromise.adjustments.map((item) => {
    if (item.late && item.early) return `${item.title} is outside working hours`;
    if (item.late) return `${item.title} works ${item.late} hour${item.late === 1 ? "" : "s"} late`;
    return `${item.title} starts ${item.early} hour${item.early === 1 ? "" : "s"} early`;
  });
  const detail = bits.length ? `, if ${joinPhrases(bits)}` : "";
  return `Best overlap: ${overlapHourLabel(compromise.from)}–${overlapHourLabel(compromise.to)} ${zoneCityName(zone)}${detail}.`;
}

function joinPhrases(bits) {
  if (bits.length === 1) return bits[0];
  if (bits.length === 2) return `${bits[0]} and ${bits[1]}`;
  return `${bits.slice(0, -1).join(", ")} and ${bits[bits.length - 1]}`;
}

function dayPeriod(hour) {
  if (hour < 12) return "morning";
  if (hour < 18) return "afternoon";
  return "evening";
}

function workingSegments(city, dayStart) {
  const segments = [];
  let open = null;
  const steps = 24 * 4;
  for (let i = 0; i <= steps; i += 1) {
    const t = dayStart + (i * 15 * 60000);
    const working = i < steps && isWorkingHours(zonedParts(t, city.tz));
    if (working && open == null) open = i / steps;
    if (!working && open != null) {
      segments.push({ from: open, to: i / steps });
      open = null;
    }
  }
  return segments;
}

function localReferenceName() {
  return fixedCityActive() ? localCity().name : "Current Local Time";
}

function overlapCityTitle(entry) {
  return entry.id === 0 ? localReferenceName() : entry.city.name;
}

function scrubClock(minutes) {
  const clamped = Math.max(0, Math.min(1439, Math.round(minutes)));
  const hour = Math.floor(clamped / 60);
  const minute = clamped % 60;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function overlapScrubMs() {
  return state.overlapDayStart + state.overlapScrubMin * 60000;
}

function overlapRowWhen(city) {
  const parts = zonedParts(overlapScrubMs(), city.tz);
  return `${formatTime(parts)} · ${dayPeriod(parts.hour)} · local`;
}

function syncOverlapScrub() {
  const scrub = $("overlap-scrub");
  if (!scrub) return;
  const pct = (state.overlapScrubMin / 1440) * 100;
  scrub.style.left = `${pct.toFixed(3)}%`;
  scrub.querySelector(".overlap-scrub-time").textContent = scrubClock(state.overlapScrubMin);
  scrub.classList.toggle("near-start", state.overlapScrubMin < 90);
  scrub.classList.toggle("near-end", state.overlapScrubMin > 1350);
  const result = overlapResult();
  if (!result) return;
  for (const label of document.querySelectorAll(".overlap-city")) {
    const tz = label.dataset.tz;
    const span = label.querySelector(".overlap-city-head span");
    if (!tz || !span) continue;
    const parts = zonedParts(overlapScrubMs(), tz);
    span.textContent = `${formatTime(parts)} · ${dayPeriod(parts.hour)} · local`;
  }
}

function setOverlapScrubFromClientX(clientX) {
  const plot = $("overlap-plot");
  if (!plot) return;
  const rect = plot.getBoundingClientRect();
  if (rect.width <= 0) return;
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  state.overlapScrubMin = Math.round(ratio * 1439);
  syncOverlapScrub();
}

function renderOverlapSheet() {
  const result = overlapResult();
  const body = $("overlap-body");
  if (!result) {
    body.innerHTML = `<p class="overlap-empty">Add a city to see the best overlap.</p>`;
    return;
  }
  const { cities, scoped, zone, dayStart, window } = result;
  state.overlapDayStart = dayStart;
  const zoneName = zoneCityName(zone);
  const summary = overlapText();
  const localSelected = cities.some((entry) => entry.id === 0);
  const chartRows = localSelected
    ? cities
    : [{ id: 0, city: localCity(), benchmark: true }, ...cities];
  const rows = chartRows.map((entry) => {
    const city = entry.city;
    const title = entry.benchmark ? `${localReferenceName()} · benchmark` : overlapCityTitle(entry);
    const work = workingSegments(city, dayStart)
      .map((seg) => `<span class="overlap-work" style="left:${(seg.from * 100).toFixed(2)}%;width:${((seg.to - seg.from) * 100).toFixed(2)}%"></span>`)
      .join("");
    const band = window
      ? `<span class="overlap-band" style="left:${((window.from / 24) * 100).toFixed(2)}%;width:${(((window.to - window.from) / 24) * 100).toFixed(2)}%"></span>`
      : "";
    return `
      <div class="overlap-city" data-overlap-id="${entry.id}" data-tz="${city.tz}">
        <div class="overlap-city-head">
          <strong>${title}</strong>
          <span>${overlapRowWhen(city)}</span>
        </div>
        <div class="overlap-bar" aria-hidden="true">${work}${band}</div>
      </div>
    `;
  }).join("");
  const pct = (state.overlapScrubMin / 1440) * 100;
  body.innerHTML = `
    <p class="overlap-summary">${summary}</p>
    <p class="overlap-note">${scoped ? "Selected cities" : "Every city on the list"} · bars use ${zoneName} time · working hours 08:00–17:00 on weekdays · drag the line to compare times</p>
    <div class="overlap-chart">
      <div class="overlap-plot" id="overlap-plot">
        ${rows}
        <div class="overlap-scrub" id="overlap-scrub" style="left:${pct.toFixed(3)}%">
          <span class="overlap-scrub-time">${scrubClock(state.overlapScrubMin)}</span>
          <span class="overlap-scrub-line"></span>
        </div>
      </div>
      <div class="overlap-scale"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>24:00</span></div>
      <div class="overlap-scale-zone">${zoneName} time</div>
    </div>
    <div class="overlap-legend">
      <span><i class="legend-work"></i>Working hours</span>
      <span><i class="legend-band"></i>Best overlap</span>
    </div>
  `;
  syncOverlapScrub();
}

function openOverlapSheet() {
  const parts = zonedParts(displayedMs(), localZone());
  state.overlapScrubMin = parts.hour * 60 + parts.minute;
  renderOverlapSheet();
  $("sheet-overlap").hidden = false;
}

function closeOverlapSheet() {
  $("sheet-overlap").hidden = true;
}

function toggleOverlapId(id) {
  const adding = !state.overlapIds.includes(id);
  if (adding) state.overlapIds = [...state.overlapIds, id];
  else state.overlapIds = state.overlapIds.filter((x) => x !== id);
  const row = $("city-list")?.querySelector(`.row[data-id="${id}"]`);
  if (row) {
    row.classList.toggle("overlap-selected", adding);
    row.setAttribute("aria-pressed", adding ? "true" : "false");
    lastListSig = listStructureSig();
    syncOverlapBanner();
    return;
  }
  renderList();
}

let lastRenderedMinute = null;
let lastListSig = "";
let lastOverlapText = null;

function listStructureSig() {
  return [
    state.cityIds.join(","),
    state.editing ? 1 : 0,
    state.sharing ? 1 : 0,
    state.shareIds.join(","),
    state.overlapIds.join(","),
    state.openDeleteId || 0,
    state.deleteAnimId || 0,
    state.settings.showFlags ? 1 : 0,
    state.settings.showSunMoon !== false ? 1 : 0,
    state.settings.fixedCity ? 1 : 0,
    state.settings.fixedCityId || 0,
  ].join("|");
}

function syncOverlapBanner() {
  const overlap = overlapText();
  if (overlap === lastOverlapText) return;
  lastOverlapText = overlap;
  $("overlap").hidden = !overlap;
  if (overlap) {
    $("overlap").innerHTML = `<span class="overlap-text">${overlap}</span><span class="overlap-cta">View<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`;
  } else {
    $("overlap").textContent = "";
  }
}

function updateListTimes() {
  const listEl = $("city-list");
  if (!listEl || !listEl.children.length || listStructureSig() !== lastListSig) {
    renderList();
    return;
  }
  const ms = displayedMs();
  const baseMs = liveBaseMs();
  const lZone = localZone();
  const local = localCity();
  lastRenderedMinute = Math.floor(ms / 60000);
  const rows = listEl.querySelectorAll(".row[data-id]");
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const id = Number(row.dataset.id);
    const isLocal = id === 0;
    const city = isLocal ? local : cityById(id);
    if (!city) continue;
    const parts = zonedParts(ms, city.tz);
    const night = isNightAt(ms, city.lat, city.lon);
    const work = isWorkingHours(parts);
    const baseParts = zonedParts(baseMs, city.tz);
    const dateShift = !sameYmd(parts, baseParts);
    row.classList.toggle("night", night);
    row.classList.toggle("date-shift", dateShift);
    const timeEl = row.querySelector(".time");
    const nextTime = formatTime(parts);
    if (timeEl && timeEl.textContent !== nextTime) timeEl.textContent = nextTime;
    const dateEl = row.querySelector(".date");
    const nextDate = formatDateLine(parts);
    if (dateEl && dateEl.textContent !== nextDate) dateEl.textContent = nextDate;
    const metaEl = row.querySelector(".meta-line");
    if (metaEl) {
      const diff = isLocal ? "" : formatDiff(diffHours(ms, lZone, city.tz));
      const dst = dstChip(ms, city.tz);
      const nextMeta =
        (diff ? `<span class="chip diff">${diff}</span>` : "") +
        (work ? `<span class="chip work">Working hours</span>` : "") +
        dst;
      if (metaEl.dataset.sig !== nextMeta) {
        metaEl.dataset.sig = nextMeta;
        metaEl.innerHTML = nextMeta;
      }
    }
    if (state.settings.showSunMoon) {
      const smEl = row.querySelector(".sunmoon");
      if (smEl) {
        const smKey = night ? "m:" + moonPhase(ms).phase.toFixed(2) + ":" + (city.lat < 0 ? 1 : 0) : "s";
        if (smEl.dataset.sig !== smKey) {
          smEl.dataset.sig = smKey;
          smEl.setAttribute("aria-label", night ? moonPhaseName(moonPhase(ms).phase) : "Day");
          smEl.innerHTML = night ? moonSvg(ms, city.lat) : sunSvg();
        }
      }
    }
  }
  syncOverlapBanner();
  if (state.showGlobe || state.globe) updateGlobeReadout();
}

function renderList() {
  if (reorder.lifted) return;
  const local = localCity();
  const ms = displayedMs();
  const liveParts = zonedParts(ms, local.tz);
  lastRenderedMinute = Math.floor(ms / 60000);
  lastListSig = listStructureSig();
  const rows = [rowHtml(local, { local: true, liveParts })];
  for (const id of state.cityIds) {
    const city = cityById(id);
    if (city) rows.push(rowHtml(city, { liveParts }));
  }
  $("city-list").innerHTML = rows.join("");
  lastOverlapText = null;
  syncOverlapBanner();
  renderTimeBar();
  if (state.showGlobe || state.globe) updateGlobeReadout();
}

function updateGlobeReadout() {
  const zone = localZone();
  const parts = zonedParts(displayedMs(), zone);
  $("globe-local-label").textContent = zoneCityName(zone);
  $("globe-local-time").textContent = formatTime(parts);
  $("globe-slider").value = String(parts.hour * 60 + parts.minute);
  if (state.globe) state.globe.setInstant(displayedMs());
  if (state.lastHit && !$("zone-card").hidden) showZoneCard(state.lastHit);
}

function toast(message) {
  const el = $("toast");
  el.hidden = false;
  el.textContent = message;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => {
    el.hidden = true;
  }, 2200);
}

function shareLine() {
  const ms = displayedMs();
  const bits = [];
  const local = localCity();
  if (state.shareIds.includes(0) || state.shareIds.includes(local.id)) {
    bits.push(`${formatTime(zonedParts(ms, local.tz))} ${local.region || local.name}`);
  }
  for (const id of state.cityIds) {
    if (!state.shareIds.includes(id)) continue;
    const city = cityById(id);
    if (!city) continue;
    bits.push(`${formatTime(zonedParts(ms, city.tz))} ${city.name}`);
  }
  return bits.join(" = ");
}

function syncShareChrome() {
  $("btn-edit").textContent = state.sharing ? "Cancel" : state.editing ? "Done" : "Edit";
  $("btn-share").classList.toggle("share-confirm", state.sharing);
  $("btn-share").setAttribute("aria-label", state.sharing ? "Copy selected times" : "Share time");
}

function enterShareMode() {
  state.sharing = true;
  state.editing = false;
  state.openDeleteId = null;
  state.deleteAnimId = null;
  state.shareIds = [0];
  syncShareChrome();
  renderList();
}

function exitShareMode() {
  state.sharing = false;
  state.shareIds = [];
  syncShareChrome();
  renderList();
}

function toggleShareId(id) {
  if (state.shareIds.includes(id)) state.shareIds = state.shareIds.filter((x) => x !== id);
  else state.shareIds = [...state.shareIds, id];
  renderList();
}

async function shareTime() {
  if (!state.sharing) {
    enterShareMode();
    return;
  }
  if (!state.shareIds.length) {
    toast("Select at least one city");
    return;
  }
  const line = shareLine();
  try {
    await navigator.clipboard.writeText(line);
    toast("Copied: " + line);
  } catch {
    toast(line);
  }
  exitShareMode();
}

function openEditor(cityId, tz, name) {
  const city = cityId ? cityById(cityId) : localCity();
  const zone = tz || city?.tz || localZone();
  const parts = zonedParts(displayedMs(), zone);
  $("editor-title").textContent = "Set time";
  $("editor-place").textContent = `${name || city?.name || "Local"} · ${zone}`;
  $("editor-date").value = `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
  $("editor-time").value = `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`;
  $("time-editor").hidden = false;
  $("time-editor").dataset.tz = zone;
  $("editor-time").focus();
  $("editor-time").select();
}

function timeDigits(value) {
  return String(value || "").replace(/\D/g, "").slice(0, 4);
}

function formatTypedTime(value) {
  const digits = timeDigits(value);
  if (digits.length <= 2) return digits;
  return `${digits.slice(0, 2)}:${digits.slice(2)}`;
}

function parseTypedTime(value) {
  const digits = timeDigits(value);
  if (digits.length === 4) {
    return { hour: Number(digits.slice(0, 2)), minute: Number(digits.slice(2)) };
  }
  if (digits.length === 3) {
    return { hour: Number(digits.slice(0, 1)), minute: Number(digits.slice(1)) };
  }
  if (digits.length >= 1) {
    return { hour: Number(digits), minute: 0 };
  }
  return null;
}

function applyEditor() {
  const zone = $("time-editor").dataset.tz;
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec($("editor-date").value.trim());
  if (!dateMatch) {
    toast("Use the date as yyyy-MM-dd");
    return;
  }
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const typed = parseTypedTime($("editor-time").value);
  if (!typed || typed.hour > 23 || typed.minute > 59) {
    toast("Type the time as 2000 for 20:00");
    $("editor-time").focus();
    return;
  }
  $("editor-time").value = `${String(typed.hour).padStart(2, "0")}:${String(typed.minute).padStart(2, "0")}`;
  state.pinnedMs = zonedTimeToUtc(zone, year, month, day, typed.hour, typed.minute);
  state.live = false;
  state.offsetHours = 0;
  $("time-editor").hidden = true;
  applyChrome();
  renderList();
}

const LAST_KNOWN_KEY = "wc_last_known_v1";
const RIYADH_FALLBACK = { name: "Riyadh", lat: 24.7136, lon: 46.6753, tz: "Asia/Riyadh" };

function loadLastKnown() {
  try {
    const raw = JSON.parse(localStorage.getItem(LAST_KNOWN_KEY) || "null");
    if (raw && Number.isFinite(raw.lat) && Number.isFinite(raw.lon)) return raw;
  } catch {}
  return { ...RIYADH_FALLBACK, savedAt: Date.now() };
}

function saveLastKnown(pos) {
  try {
    const now = Date.now();
    const record = {
      name: pos.name || RIYADH_FALLBACK.name,
      lat: Number.isFinite(pos.lat) ? pos.lat : RIYADH_FALLBACK.lat,
      lon: Number.isFinite(pos.lon) ? pos.lon : RIYADH_FALLBACK.lon,
      tz: pos.tz || RIYADH_FALLBACK.tz,
      savedAt: Number.isFinite(now) && now > 0 ? now : (pos.savedAt || Date.now()),
    };
    localStorage.setItem(LAST_KNOWN_KEY, JSON.stringify(record));
    return record;
  } catch {
    return { ...RIYADH_FALLBACK, savedAt: Date.now() };
  }
}

function resolveNowTarget() {
  const city = localCity();
  if (city && Number.isFinite(city.lat) && Number.isFinite(city.lon) && (city.lat !== 0 || city.lon !== 0)) {
    return saveLastKnown({ name: city.region || city.name, lat: city.lat, lon: city.lon, tz: city.tz });
  }
  const riyadh = cityById(108410);
  if (riyadh) {
    return saveLastKnown({ name: riyadh.name, lat: riyadh.lat, lon: riyadh.lon, tz: riyadh.tz });
  }
  return loadLastKnown();
}

function resetToNow() {
  const cached = loadLastKnown();
  const deviceNow = Date.now();
  const validNow = Number.isFinite(deviceNow) && deviceNow > 1577836800000;
  state.live = validNow;
  state.offsetHours = 0;
  state.pinnedMs = validNow ? deviceNow : (cached.savedAt || Date.now());
  const target = resolveNowTarget();
  applyChrome();
  renderList();
  if (state.globe) {
    state.globe.setInstant(displayedMs());
    state.globe.animateToLonLat(target.lon, target.lat, 950);
  }
}

function setLocalMinutes(totalMinutes) {
  const zone = localZone();
  const parts = zonedParts(displayedMs(), zone);
  const hour = Math.floor(totalMinutes / 60);
  const minute = totalMinutes % 60;
  state.pinnedMs = zonedTimeToUtc(zone, parts.year, parts.month, parts.day, hour, minute);
  state.live = false;
  state.offsetHours = 0;
  applyChrome();
  updateListTimes();
}

function globeDayCss(level) {
  const v = clampGlobeDay(level);
  const r = Math.min(255, Math.round(v * 255));
  const g = Math.min(255, Math.round(v * 1.015 * 255));
  const b = Math.min(255, Math.round(v * 1.04 * 255));
  return `rgb(${r}, ${g}, ${b})`;
}

function globeDayLabel(level) {
  const value = clampGlobeDay(level);
  if (Math.abs(value - DEFAULT_GLOBE_DAY) < 0.002) return "Default dark grey";
  if (value < DEFAULT_GLOBE_DAY) return "Darker";
  if (Math.abs(value - LIGHT_GREY_GLOBE_DAY) < 0.002) return "Light grey";
  return "Lighter";
}

function applyGlobeDay(level) {
  state.settings.globeDay = clampGlobeDay(level);
  const slider = $("set-globe-day");
  const label = $("globe-day-label");
  const preview = $("globe-day-preview");
  if (slider) slider.value = String(Math.round(state.settings.globeDay * 1000));
  if (label) label.textContent = globeDayLabel(state.settings.globeDay);
  if (preview) preview.style.background = globeDayCss(state.settings.globeDay);
  document.querySelectorAll("[data-globe-day]").forEach((btn) => {
    const target = Number(btn.dataset.globeDay);
    btn.classList.toggle("selected", Math.abs(state.settings.globeDay - target) < 0.005);
  });
  save();
  applyChrome();
  syncSettingsPreviewGlobe();
}

function syncSettingsPreviewGlobe() {
  if (!state.settingsGlobe) return;
  if ($("settings-globe-preview").hidden || $("sheet-settings").hidden) return;
  applyGlobeColours(state.settingsGlobe);
  state.settingsGlobe.setDayLight(state.settings.globeDay);
  // Africa centred (lon ~20E -> rotY = -110 deg = -1.92 rad) with terminator running vertically through the middle of Africa.
  state.settingsGlobe.rotX = 0.04;
  state.settingsGlobe.rotY = -1.92;
  state.settingsGlobe.applyRotation();
  state.settingsGlobe.setSunLonLat(110, 0);
  const g = state.settingsGlobe;
  const dst0 = $("settings-globe-copy");
  if (!dst0) return;
  // Size the offscreen globe exactly as the original on-screen preview canvas was sized.
  const w = dst0.clientWidth || 390;
  const h = dst0.clientHeight || 640;
  g.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  g.renderer.setSize(w, h, false);
  g.camera.aspect = w / h;
  g.camera.updateProjectionMatrix();
  g.renderNow();
  const dst = dst0;
  const src = g.renderer.domElement;
  if (dst.width !== src.width || dst.height !== src.height) { dst.width = src.width; dst.height = src.height; }
  dst.getContext("2d").drawImage(src, 0, 0);
}

let settingsPreviewInitPromise = null;
async function ensureSettingsPreviewGlobe() {
  const canvas = $("settings-globe-copy");
  if (!canvas) return;
  if (state.settingsGlobe) {
    syncSettingsPreviewGlobe();
    return;
  }
  if (!settingsPreviewInitPromise) {
    settingsPreviewInitPromise = Promise.all([loadGlobeModule(), ensurePreviewLines()]).then(([mod, lines]) => {
      if (state.settingsGlobe) return;
      // Settings was closed while the preview was loading: do not build the preview
      // globe now; it is built the next time the preview is opened.
      if (!settingsOpen() || $("settings-globe-preview").hidden) return;
      const c = document.createElement("canvas"); c.id = "settings-globe-canvas";
      c.width = 716; c.height = 440;
      if (!c || !lines) return;
      const empty = { features: [] };
      state.settingsGlobe = new mod.GlobeView(c, {
        countries: state.countriesGeo || empty,
        timezones: state.timezonesGeo || empty,
        tzBoundaries: state.tzBoundariesGeo || state.timezonesGeo || empty,
        interactive: false,
        previewLines: state.countriesGeo && state.timezonesGeo ? null : lines,
      });
      state.settingsGlobe.setPaused(true);
    }).finally(() => {
      settingsPreviewInitPromise = null;
    });
  }
  await settingsPreviewInitPromise;
  if (!$("settings-globe-preview").hidden && state.settingsGlobe) {
    syncSettingsPreviewGlobe();
  }
}

function showSettingsGlobePreview() {
  const panel = $("settings-globe-preview");
  if (!panel) return;
  runDeferredGlobeTakes();
  panel.hidden = false;
  ensureSettingsPreviewGlobe();
}

function hideSettingsGlobePreview() {
  const panel = $("settings-globe-preview");
  if (panel) panel.hidden = true;
  if (state.settingsGlobe) state.settingsGlobe.setPaused(true);
}

function resetSettings() {
  state.settings = { ...DEFAULT_SETTINGS };
  save();
  applyChrome();
  renderList();
  renderSettings();
  hideSettingsGlobePreview();
}

// Which settings panels are open. Not saved: everything starts closed when Settings opens.
const settingsUi = { colour: null, wheel: false, menu: null };

function resetSettingsUi() {
  settingsUi.colour = null;
  settingsUi.wheel = false;
  settingsUi.menu = null;
}

function rerenderSettingsKeepScroll() {
  const body = $("settings-body");
  const top = body.scrollTop;
  renderSettings();
  body.scrollTop = top;
}

const CHEVRON_DOWN = `<svg class="set-chev" viewBox="0 0 12 8" aria-hidden="true"><path d="M1 1.5 6 6.5l5-5"/></svg>`;

function colourValueHtml(hex, note) {
  return `<span class="set-value"><span class="colour-chip" style="background:${hex}"></span><small class="set-hex">${hex}${note || ""}</small>${CHEVRON_DOWN}</span>`;
}

function colourWheelHtml() {
  return `
    <div class="wheel-toggle-row">
      <button type="button" class="wheel-toggle ${settingsUi.wheel ? "open" : ""}" data-wheel-toggle aria-expanded="${settingsUi.wheel}"><span>${settingsUi.wheel ? "Hide colour wheel" : "Colour wheel"}</span>${CHEVRON_DOWN}</button>
    </div>
    ${settingsUi.wheel ? `
    <div class="mixer colour-mixer">
      <div class="colour-wheel-wrap">
        <canvas id="colour-wheel" class="colour-wheel" width="440" height="440" aria-label="Colour wheel"></canvas>
      </div>
      <p class="mixer-fine">Fine adjustment</p>
      <label>Hue <input id="theme-h" type="range" min="0" max="360" value="210" /></label>
      <label>Saturation <input id="theme-s" type="range" min="0" max="100" value="100" /></label>
      <label>Lightness <input id="theme-l" type="range" min="10" max="80" value="55" /></label>
    </div>` : ""}`;
}

function themeColourOf(target) {
  if (target === "outline") return outlineColorInUse();
  if (target === "highlight") return highlightColorInUse();
  return String(state.settings.theme).toLowerCase();
}

function outlineNote() {
  const o = state.settings.outlineColor;
  if (!o) return " (auto)";
  return o === "theme" ? " (theme)" : "";
}

function renderSettings() {
  const s = state.settings;
  const iconId = normalizeTimeBarIcon(s.timeBarIcon);
  const iconLabel = TIMEBAR_ICONS.find((i) => i.id === iconId)?.label || "Airplane";
  const schemeBlueOnWhite = s.planeScheme === "blue-on-white";
  const outlineHex = outlineColorInUse();
  const highlightHex = highlightColorInUse();
  const panel = settingsUi.colour;
  const themePanel = panel === "theme" ? `
      <div class="colour-panel" data-panel="theme">
        <div class="swatches">
          ${PRESET_COLORS.map((c) => `<button type="button" class="swatch ${String(s.theme).toLowerCase() === c ? "selected" : ""}" data-color="${c}" style="background:${c}" aria-label="Theme ${c}"></button>`).join("")}
        </div>
        ${colourWheelHtml()}
      </div>` : "";
  const outlinePanel = panel === "outline" ? `
      <div class="colour-panel" data-panel="outline">
        <div class="outline-controls">
          <input id="set-outline-color" type="color" value="${outlineHex}" aria-label="Globe outline colour" />
          <div class="swatches outline-swatches">
            ${["#e6e6e6", "#d4af37", "#ffffff", "#1a8cff", "#ff9500", "#8e8e93"].map((c) => `<button type="button" class="swatch ${outlineHex === c ? "selected" : ""}" data-outline="${c}" style="background:${c}" aria-label="Outline ${c}"></button>`).join("")}
          </div>
          <button type="button" id="btn-outline-match" class="outline-match">Match theme colour</button>
        </div>
        ${colourWheelHtml()}
      </div>` : "";
  const highlightPanel = panel === "highlight" ? `
      <div class="colour-panel" data-panel="highlight">
        <div class="outline-controls">
          <input id="set-highlight-color" type="color" value="${highlightHex}" aria-label="Globe highlight colour" />
          <div class="swatches outline-swatches">
            ${["#ff9500", "#ff3b30", "#ff2d55", "#34c759", "#d4af37", "#af52de", "#1a8cff", "#ffffff"].map((c) => `<button type="button" class="swatch ${highlightHex === c ? "selected" : ""}" data-highlight="${c}" style="background:${c}" aria-label="Highlight ${c}"></button>`).join("")}
          </div>
          <button type="button" id="btn-highlight-match" class="outline-match">Match theme colour</button>
        </div>
        ${colourWheelHtml()}
      </div>` : "";
  $("settings-body").innerHTML = `
    <div class="set-group">
      <button type="button" class="set-row set-disclosure ${panel === "theme" ? "open" : ""}" data-colour-toggle="theme" aria-expanded="${panel === "theme"}"><span>Theme Color</span>${colourValueHtml(String(s.theme).toLowerCase())}</button>
      ${themePanel}
      <button type="button" class="set-row set-disclosure ${panel === "outline" ? "open" : ""}" data-colour-toggle="outline" aria-expanded="${panel === "outline"}"><span>Globe Outline Colour<small>Country and time-zone lines</small></span><span class="set-value"><span class="colour-chip" style="background:${outlineHex}"></span><small class="set-hex" id="outline-hex">${outlineHex}${outlineNote()}</small>${CHEVRON_DOWN}</span></button>
      ${outlinePanel}
      <button type="button" class="set-row set-disclosure ${panel === "highlight" ? "open" : ""}" data-colour-toggle="highlight" aria-expanded="${panel === "highlight"}"><span>Globe Highlight Colour<small>Tapped country or time zone</small></span><span class="set-value"><span class="colour-chip" style="background:${highlightHex}"></span><small class="set-hex" id="highlight-hex">${highlightHex}${s.highlightColor ? "" : " (theme)"}</small>${CHEVRON_DOWN}</span></button>
      ${highlightPanel}
    </div>
    <div class="set-group">
      <label class="set-row"><span>Time Bar<small>Display</small></span><input id="set-timebar" type="checkbox" ${s.timeBar ? "checked" : ""} /></label>
      <label class="set-row"><span>Position</span>
        <select id="set-pos" class="set-select"><option value="right" ${s.timeBarPosition === "right" ? "selected" : ""}>Right</option><option value="left" ${s.timeBarPosition === "left" ? "selected" : ""}>Left</option></select>
      </label>
      <div class="set-row"><span>Icon<small>Shown on the side time bar</small></span>
        <button type="button" class="set-drop ${settingsUi.menu === "icon" ? "open" : ""}" data-menu-toggle="icon" aria-haspopup="listbox" aria-expanded="${settingsUi.menu === "icon"}"><span class="drop-icon">${timeBarIconSvg(iconId)}</span><span>${iconLabel}</span>${CHEVRON_DOWN}</button>
      </div>
      ${settingsUi.menu === "icon" ? `
      <div class="drop-list" role="listbox" aria-label="Time bar icon">
        ${TIMEBAR_ICONS.map((ic) => {
          const active = iconId === ic.id;
          return `<button type="button" class="drop-option ${active ? "selected" : ""}" data-icon="${ic.id}" role="option" aria-selected="${active}"><span class="drop-icon">${timeBarIconSvg(ic.id)}</span><span>${ic.label}</span><span class="drop-check">${active ? "✓" : ""}</span></button>`;
        }).join("")}
      </div>` : ""}
      <div class="set-row"><span>Aeroplane colours<small>Same scheme on the time bar and here</small></span>
        <button type="button" class="set-drop ${settingsUi.menu === "scheme" ? "open" : ""}" data-menu-toggle="scheme" aria-haspopup="listbox" aria-expanded="${settingsUi.menu === "scheme"}"><span class="plane-mini ${schemeBlueOnWhite ? "blue-on-white" : "white-on-blue"}">${planeSvg()}</span><span>${schemeBlueOnWhite ? "Blue on white" : "White on blue"}</span>${CHEVRON_DOWN}</button>
      </div>
      ${settingsUi.menu === "scheme" ? `
      <div class="drop-list" role="listbox" aria-label="Aeroplane colours">
        ${[["white-on-blue", "White on blue"], ["blue-on-white", "Blue on white"]].map(([id, label]) => {
          const active = (id === "blue-on-white") === schemeBlueOnWhite;
          return `<button type="button" class="drop-option ${active ? "selected" : ""}" data-plane-scheme="${id}" role="option" aria-selected="${active}"><span class="plane-mini ${id}">${planeSvg()}</span><span>${label}</span><span class="drop-check">${active ? "✓" : ""}</span></button>`;
        }).join("")}
      </div>` : ""}
    </div>
    <div class="set-group">
      <div class="set-row"><span>Globe daytime<small>Dark grey is the default</small></span><small id="globe-day-label">${globeDayLabel(s.globeDay)}</small></div>
      <div class="mixer globe-day-mixer">
        <label>Daytime brightness
          <input id="set-globe-day" type="range" min="${Math.round(GLOBE_DAY_MIN * 1000)}" max="${Math.round(GLOBE_DAY_MAX * 1000)}" step="1" value="${Math.round(clampGlobeDay(s.globeDay) * 1000)}" />
        </label>
        <div class="globe-day-line">
          <div class="globe-day-preview" id="globe-day-preview" style="background:${globeDayCss(s.globeDay)}"></div>
          <button type="button" class="globe-day-preset ${Math.abs(clampGlobeDay(s.globeDay) - DEFAULT_GLOBE_DAY) < 0.002 ? "selected" : ""}" data-globe-day="${DEFAULT_GLOBE_DAY}">Dark grey</button>
          <button type="button" class="globe-day-preset ${Math.abs(clampGlobeDay(s.globeDay) - LIGHT_GREY_GLOBE_DAY) < 0.002 ? "selected" : ""}" id="btn-globe-day-light" data-globe-day="${LIGHT_GREY_GLOBE_DAY}">Light grey</button>
        </div>
      </div>
    </div>
    <div class="set-group">
      <div class="set-row"><span>Time<small>Time Format</small></span><span>24-Hour Time</span></div>
      <label class="set-row"><span>Background Color of Nighttime</span><input id="set-night" type="checkbox" ${s.nightBackground ? "checked" : ""} /></label>
      <label class="set-row"><span>Show country flags</span><input id="set-flags" type="checkbox" ${s.showFlags ? "checked" : ""} /></label>
      <label class="set-row"><span>Sun and moon icons<small>Show under each time</small></span><input id="set-sunmoon" type="checkbox" ${s.showSunMoon !== false ? "checked" : ""} /></label>
      <label class="set-row"><span>Fixed City<small>Keeps the top city in place while the other cities scroll</small></span><input id="set-fixed" type="checkbox" ${s.fixedCity ? "checked" : ""} /></label>
      <label class="set-row"><span>Fixed city name</span>
        <select id="set-fixed-city" class="set-select">
          ${[cityById(s.fixedCityId), cityById(108410), ...state.cityIds.map(cityById)].filter(Boolean).filter((c, i, arr) => arr.findIndex((x) => x.id === c.id) === i).map((c) => `<option value="${c.id}" ${s.fixedCityId === c.id ? "selected" : ""}>${c.name}</option>`).join("")}
        </select>
      </label>
      <div class="set-row"><span>Any other city<small>Search all cities</small></span><button type="button" id="btn-fixed-search" class="outline-match">Choose city</button></div>
    </div>
    <div class="set-group">
      <div class="set-row set-note"><span>Works offline after it is added to the Home Screen, including the globe.</span></div>
      <div class="set-row">
        <button type="button" id="btn-reset-settings" class="reset-settings">Reset settings</button>
      </div>
    </div>
  `;
  syncMixerFromTheme();
}

function hexToHsl(hex) {
  const n = hex.replace("#", "");
  const r = parseInt(n.slice(0, 2), 16) / 255;
  const g = parseInt(n.slice(2, 4), 16) / 255;
  const b = parseInt(n.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r: h = (g - b) / d + (g < b ? 6 : 0); break;
      case g: h = (b - r) / d + 2; break;
      default: h = (r - g) / d + 4;
    }
    h *= 60;
  }
  return { h, s: s * 100, l: l * 100 };
}

function hslToHex(h, s, l) {
  s /= 100;
  l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const to = (x) => Math.round(255 * x).toString(16).padStart(2, "0");
  return `#${to(f(0))}${to(f(8))}${to(f(4))}`;
}

function syncMixerFromTheme() {
  const hsl = hexToHsl(themeColourOf(settingsUi.colour || "theme"));
  const hue = Math.round(hsl.h) % 360;
  if ($("theme-h")) $("theme-h").value = String(hue);
  if ($("theme-s")) $("theme-s").value = String(Math.round(hsl.s));
  if ($("theme-l")) $("theme-l").value = String(Math.round(hsl.l));
  if ($("theme-hex")) $("theme-hex").textContent = state.settings.theme;
  drawColourWheel();
}

let wheelCache = { light: null, image: null };

function drawColourWheel() {
  const canvas = $("colour-wheel");
  if (!canvas) return;
  const size = canvas.width;
  const ctx = canvas.getContext("2d");
  const cx = size / 2;
  const cy = size / 2;
  const radius = size / 2 - 4;
  const light = Number($("theme-l")?.value || 55);
  if (!wheelCache.image || wheelCache.light !== light) {
    const image = ctx.createImageData(size, size);
    const data = image.data;
    const l = light / 100;
    const lFactor = l < 0.5 ? l : 1 - l;
    const rSq = radius * radius;
    const invRadius = 1 / radius;
    const radToDeg = 180 / Math.PI;
    for (let y = 0; y < size; y += 1) {
      const dy = y - cy;
      const dy2 = dy * dy;
      const rowOff = y * size;
      for (let x = 0; x < size; x += 1) {
        const dx = x - cx;
        const distSq = dx * dx + dy2;
        const i = (rowOff + x) * 4;
        if (distSq > rSq) {
          data[i + 3] = 0;
          continue;
        }
        let hue = Math.atan2(dy, dx) * radToDeg;
        if (hue < 0) hue += 360;
        const s = Math.min(1, Math.sqrt(distSq) * invRadius);
        const a = s * lFactor;
        const h30 = hue / 30;
        const k0 = h30 % 12;
        const k8 = (8 + h30) % 12;
        const k4 = (4 + h30) % 12;
        const f0 = l - a * Math.max(-1, Math.min(k0 - 3, Math.min(9 - k0, 1)));
        const f8 = l - a * Math.max(-1, Math.min(k8 - 3, Math.min(9 - k8, 1)));
        const f4 = l - a * Math.max(-1, Math.min(k4 - 3, Math.min(9 - k4, 1)));
        data[i] = (f0 * 255 + 0.5) | 0;
        data[i + 1] = (f8 * 255 + 0.5) | 0;
        data[i + 2] = (f4 * 255 + 0.5) | 0;
        data[i + 3] = 255;
      }
    }
    wheelCache = { light, image };
  }
  ctx.putImageData(wheelCache.image, 0, 0);
  const hsl = hexToHsl(themeColourOf(settingsUi.colour || "theme"));
  const angle = (hsl.h * Math.PI) / 180;
  const markerR = (Math.max(0, Math.min(100, hsl.s)) / 100) * radius;
  const mx = cx + Math.cos(angle) * markerR;
  const my = cy + Math.sin(angle) * markerR;
  ctx.beginPath();
  ctx.arc(mx, my, 11, 0, Math.PI * 2);
  ctx.lineWidth = 4;
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(mx, my, 11, 0, Math.PI * 2);
  ctx.lineWidth = 2;
  ctx.strokeStyle = "rgba(0,0,0,0.45)";
  ctx.stroke();
}

function setTheme(hex) {
  state.settings.theme = hex;
  save();
  applyChrome();
  if (!$("sheet-settings").hidden) {
    syncMixerFromTheme();
    updateColourLabels();
    document.querySelectorAll("[data-panel='theme'] [data-color]").forEach((b) => b.classList.toggle("selected", b.dataset.color === String(hex).toLowerCase()));
  }
  else renderSettings();
}

// Apply a colour to whichever colour panel is open (theme, outline or highlight).
function setActiveColour(hex) {
  hex = String(hex).toLowerCase();
  const target = settingsUi.colour || "theme";
  if (target === "theme") {
    setTheme(hex);
    return;
  }
  if (target === "outline") state.settings.outlineColor = hex;
  else state.settings.highlightColor = hex;
  save();
  applyChrome();
  updateColourLabels();
  syncMixerFromTheme();
}

function updateColourLabels() {
  const oh = $("outline-hex");
  if (oh) oh.textContent = outlineColorInUse() + outlineNote();
  const hh = $("highlight-hex");
  if (hh) hh.textContent = highlightColorInUse() + (state.settings.highlightColor ? "" : " (theme)");
  document.querySelectorAll("[data-colour-toggle]").forEach((btn) => {
    const chip = btn.querySelector(".colour-chip");
    const hexEl = btn.querySelector(".set-hex");
    const hex = themeColourOf(btn.dataset.colourToggle);
    if (chip) chip.style.background = hex;
    if (hexEl && btn.dataset.colourToggle === "theme") hexEl.textContent = hex;
  });
  const oc = $("set-outline-color");
  if (oc) oc.value = outlineColorInUse();
  const hc = $("set-highlight-color");
  if (hc) hc.value = highlightColorInUse();
}

function applyWheelPointer(canvas, clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const x = ((clientX - rect.left) / Math.max(1, rect.width)) * canvas.width;
  const y = ((clientY - rect.top) / Math.max(1, rect.height)) * canvas.height;
  const cx = canvas.width / 2;
  const cy = canvas.height / 2;
  const radius = canvas.width / 2 - 4;
  const dx = x - cx;
  const dy = y - cy;
  const dist = Math.hypot(dx, dy);
  let hue = (Math.atan2(dy, dx) * 180) / Math.PI;
  if (hue < 0) hue += 360;
  const sat = Math.max(0, Math.min(100, (Math.min(dist, radius) / radius) * 100));
  const light = Number($("theme-l")?.value || 55);
  setActiveColour(hslToHex(hue, sat, light));
}

function renderPicker() {
  const q = $("city-search").value.trim().toLowerCase();
  const letter = state.pickLetter;
  const list = $("city-pick-list");
  if (!state.allCitiesLoaded) {
    list.innerHTML = `<div class="pick-row"><span>Loading cities…</span></div>`;
    ensureAllCities().then(() => {
      if (!$("sheet-add").hidden) renderPicker();
    });
    return;
  }
  if (!state.sortedCitiesCache) {
    const collator = new Intl.Collator("en");
    const sorted = [...state.cities].sort((a, b) => collator.compare(a.name, b.name));
    const byLetter = new Map();
    for (let i = 0; i < sorted.length; i += 1) {
      const c = sorted[i];
      c._nameL = c.name.toLowerCase();
      c._q = (c.name + " " + c.region + " " + c.tz + " " + c.cc + (c.aliases && c.aliases.length ? " " + c.aliases.join(" ") : "")).toLowerCase();
      const ch = c.name.charAt(0).toUpperCase();
      let arr = byLetter.get(ch);
      if (!arr) { arr = []; byLetter.set(ch, arr); }
      arr.push(c);
    }
    state.sortedCitiesCache = sorted;
    state.citiesByLetter = byLetter;
  }
  let slice;
  if (!q) {
    const source = letter ? (state.citiesByLetter?.get(letter) || []) : (state.sortedCitiesCache || state.cities);
    slice = source.slice(0, 400);
  } else {
    const all = state.sortedCitiesCache || state.cities;
    const b0 = [], b1 = [], b2 = [], b3 = [], b4 = [];
    for (let i = 0; i < all.length; i += 1) {
      const c = all[i];
      if (!c._q.includes(q)) continue;
      const name = c._nameL;
      if (name === q) b0.push(c);
      else if (name.startsWith(q)) b1.push(c);
      else if (name.includes(q)) b2.push(c);
      else if ((c.aliases || []).some((alias) => alias.toLowerCase().includes(q))) b3.push(c);
      else b4.push(c);
    }
    const byPop = (a, b) => b.pop - a.pop;
    b0.sort(byPop); b1.sort(byPop); b2.sort(byPop); b3.sort(byPop); b4.sort(byPop);
    slice = [...b0, ...b1, ...b2, ...b3, ...b4].slice(0, 400);
  }
  list.innerHTML = slice
    .map(
      (c) => `<button type="button" class="pick-row" data-add="${c.id}"><strong>${c.name}</strong><span>${c.region} · ${c.tz}</span></button>`
    )
    .join("") || `<div class="pick-row"><span>No cities match.</span></div>`;
}

function renderAz() {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
  $("az-rail").innerHTML = letters.map((L) => `<button type="button" data-letter="${L}">${L}</button>`).join("");
}

function countryNameFromFeature(feature) {
  if (!feature) return "Open ocean";
  const iso = feature.properties.ISO_A2_EH || feature.properties.ISO_A2;
  if (iso && iso !== "-99" && state.meta.countries[iso]) return state.meta.countries[iso].name;
  return feature.properties.NAME || feature.properties.ADMIN || "Unknown";
}

function countryIsoFromFeature(feature) {
  if (!feature) return "";
  const iso = feature.properties.ISO_A2_EH || feature.properties.ISO_A2;
  if (!iso || iso === "-99") return "";
  return iso;
}

function countryPopFromFeature(feature) {
  if (!feature) return null;
  const iso = countryIsoFromFeature(feature);
  if (iso && state.meta.countries[iso]?.population) return state.meta.countries[iso].population;
  return feature.properties.POP_EST || null;
}

function majorCitiesForCountry(feature, limit = 5) {
  const iso = countryIsoFromFeature(feature);
  if (!iso) return [];
  return state.cities
    .filter((city) => city.cc === iso && city.pop > 0)
    .sort((a, b) => b.pop - a.pop || a.name.localeCompare(b.name, "en"))
    .slice(0, limit);
}

function oceanTimeZone(lon) {
  let offset = Math.round(lon / 15);
  offset = Math.max(-12, Math.min(12, offset));
  if (offset === 0) return "Etc/UTC";
  // Etc/GMT signs are reversed: UTC+3 is Etc/GMT-3.
  return `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
}

function showZoneCard(hit) {
  const card = $("zone-card");
  state.lastHit = hit;
  if (!hit) {
    card.hidden = true;
    return;
  }
  const tz = hit.zone?.properties?.tzid || oceanTimeZone(hit.lon);
  const ms = displayedMs();
  const parts = zonedParts(ms, tz);
  const riyadh = zonedParts(ms, "Asia/Riyadh");
  const pop = countryPopFromFeature(hit.country);
  if (!state.allCitiesLoaded && hit.country) {
    ensureAllCities().then(() => {
      if (state.lastHit === hit && !$("zone-card").hidden) showZoneCard(hit);
    });
  }
  const cities = majorCitiesForCountry(hit.country, 5);
  card.hidden = false;
  card.innerHTML = `
    <h2>${tz}</h2>
    <dl>
      <dt>Country</dt><dd>${countryNameFromFeature(hit.country)}</dd>
      <dt>Population</dt><dd>${pop ? pop.toLocaleString("en-US") : "—"}</dd>
      <dt>Local time</dt><dd>${formatTime(parts)} · ${formatDateLine(parts)}</dd>
      <dt>From Riyadh</dt><dd>${formatDiff(diffHours(ms, "Asia/Riyadh", tz))} · Riyadh ${formatTime(riyadh)}</dd>
    </dl>
    ${cities.length ? `
      <div class="zone-cities">
        <h3>Major cities</h3>
        <ol>
          ${cities.map((city) => `<li><span>${city.name}</span><span>${city.pop.toLocaleString("en-US")}</span></li>`).join("")}
        </ol>
      </div>
    ` : ""}
  `;
}

let globeInitPromise = null;
async function ensureGlobe() {
  runDeferredGlobeTakes();
  if (state.globe) {
    state.globe.resize();
    state.globe.setPaused(!state.showGlobe);
    state.globe.setInstant(displayedMs());
    updateGlobeReadout();
    return;
  }
  if (!globeInitPromise) {
    globeInitPromise = Promise.all([loadGlobeModule(), ensureGlobeData()]).then(([mod]) => {
      if (state.globe) return;
      state.globe = new mod.GlobeView($("globe-canvas"), {
        countries: state.countriesGeo,
        timezones: state.timezonesGeo,
        tzBoundaries: state.tzBoundariesGeo || state.timezonesGeo,
        onPick: showZoneCard,
        onFlickBack: () => {
          state.showGlobe = false;
          applyChrome();
        },
      });
      applyGlobeColours(state.globe);
      state.globe.setPaused(!state.showGlobe);
      state.globe.setDayLight(state.settings.globeDay);
      state.globe.setInstant(displayedMs());
      updateGlobeReadout();
    }).finally(() => {
      globeInitPromise = null;
    });
  }
  await globeInitPromise;
}

function stopTimeBarInertia() {
  if (timeBarAnim.inertiaId) {
    cancelAnimationFrame(timeBarAnim.inertiaId);
    timeBarAnim.inertiaId = 0;
  }
  timeBarAnim.velocity = 0;
}

function applyTimeBarHoursFromOffset() {
  const dy = timeBarAnim.offset - timeBarAnim.anchorOffset;
  const next = timeBarAnim.anchorHours + Math.round(-dy / TIMEBAR_PX_PER_HOUR);
  if (next !== state.offsetHours) {
    state.offsetHours = next;
    $("btn-now").classList.toggle("active", state.live && state.offsetHours === 0);
    updateListTimes();
  }
}

function startTimeBarInertia(velocity) {
  stopTimeBarInertia();
  // Ignore tiny releases; cap very fast flicks.
  if (!Number.isFinite(velocity) || Math.abs(velocity) < 0.08) return;
  timeBarAnim.velocity = Math.max(-6, Math.min(6, velocity));
  const bar = $("timebar");
  bar.classList.add("coasting");
  let last = performance.now();
  const DECAY_PER_MS = 0.0045; // velocity halves about every 150 ms
  const step = (now) => {
    const dt = Math.min(64, Math.max(0, now - last));
    last = now;
    timeBarAnim.offset += timeBarAnim.velocity * dt;
    timeBarAnim.velocity *= Math.exp(-DECAY_PER_MS * dt);
    applyTimeBarTransform();
    applyTimeBarHoursFromOffset();
    if (Math.abs(timeBarAnim.velocity) < 0.02) {
      timeBarAnim.inertiaId = 0;
      timeBarAnim.velocity = 0;
      bar.classList.remove("coasting");
      return;
    }
    timeBarAnim.inertiaId = requestAnimationFrame(step);
  };
  timeBarAnim.inertiaId = requestAnimationFrame(step);
}

function bindTimeBar() {
  const bar = $("timebar");
  let activeId = null;
  let startX = 0;
  let startY = 0;
  let startOffset = 0;
  let lock = null; // "vertical" | "horizontal" | null

  bar.addEventListener("pointerdown", (e) => {
    activeId = e.pointerId;
    bar.setPointerCapture?.(e.pointerId);
    startX = e.clientX;
    startY = e.clientY;
    startOffset = state.offsetHours;
    stopTimeBarInertia();
    bar.classList.remove("coasting");
    timeBarAnim.dragBaseOffset = timeBarAnim.offset;
    timeBarAnim.samples = [{ y: e.clientY, t: performance.now() }];
    lock = null;
  });

  bar.addEventListener("pointermove", (e) => {
    if (activeId !== e.pointerId) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (!lock) {
      if (Math.hypot(dx, dy) < 8) return;
      lock = Math.abs(dx) > Math.abs(dy) ? "horizontal" : "vertical";
      if (lock === "vertical") {
        timeBarAnim.dragging = true;
        bar.classList.add("dragging");
      }
    }
    if (lock === "vertical") {
      timeBarAnim.offset = timeBarAnim.dragBaseOffset + dy;
      applyTimeBarTransform();
      const now = performance.now();
      timeBarAnim.samples.push({ y: e.clientY, t: now });
      while (timeBarAnim.samples.length > 2 && now - timeBarAnim.samples[0].t > 120) timeBarAnim.samples.shift();
      const steps = Math.round(-dy / TIMEBAR_PX_PER_HOUR);
      const next = startOffset + steps;
      if (next !== state.offsetHours) {
        state.offsetHours = next;
        $("btn-now").classList.toggle("active", state.live && state.offsetHours === 0);
        updateListTimes();
      }
    }
  });

  const endDrag = (e) => {
    if (activeId !== e.pointerId) return;
    const dx = e.clientX - startX;
    const finalLock = lock;
    activeId = null;
    lock = null;
    timeBarAnim.dragging = false;
    bar.classList.remove("dragging");
    if (finalLock === "vertical") {
      // Coast on with the finger's release speed, then slow down.
      const now = performance.now();
      const samples = timeBarAnim.samples;
      const last = samples[samples.length - 1];
      let velocity = 0;
      if (last && now - last.t < 80) {
        const recent = samples.filter((sm) => last.t - sm.t <= 100);
        const first = recent[0];
        const dt = last.t - first.t;
        if (dt >= 8) velocity = (last.y - first.y) / dt;
      }
      timeBarAnim.anchorHours = state.offsetHours;
      timeBarAnim.anchorOffset = timeBarAnim.offset;
      startTimeBarInertia(velocity);
    }
    if (finalLock === "horizontal" && Math.abs(dx) >= 48) {
      if (!state.showGlobe && dx < 0) {
        state.showGlobe = true;
        applyChrome();
        ensureGlobe();
      } else if (state.showGlobe && dx > 0) {
        state.showGlobe = false;
        applyChrome();
      }
    }
  };
  bar.addEventListener("pointerup", endDrag);
  bar.addEventListener("pointercancel", () => {
    activeId = null;
    lock = null;
    timeBarAnim.dragging = false;
    bar.classList.remove("dragging");
  });
}

function bindOverlapScrub() {
  const body = $("overlap-body");
  let dragging = false;
  body.addEventListener("pointerdown", (e) => {
    if ($("sheet-overlap").hidden || !e.target.closest("#overlap-plot")) return;
    dragging = true;
    body.setPointerCapture?.(e.pointerId);
    setOverlapScrubFromClientX(e.clientX);
    e.preventDefault();
  });
  body.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    setOverlapScrubFromClientX(e.clientX);
  });
  const stop = () => {
    dragging = false;
  };
  body.addEventListener("pointerup", stop);
  body.addEventListener("pointercancel", stop);
}

function bindListInteractions() {
  $("city-list").addEventListener("click", (e) => {
    if (reorder.blockClick) {
      reorder.blockClick = false;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (state.sharing) {
      const row = e.target.closest(".row[data-id]");
      if (!row) return;
      toggleShareId(Number(row.dataset.id));
      return;
    }
    const del = e.target.closest("[data-del]");
    if (del) {
      const id = Number(del.dataset.del);
      state.deleteAnimId = id;
      state.openDeleteId = state.openDeleteId === id ? null : id;
      renderList();
      return;
    }
    const confirm = e.target.closest("[data-confirm-del]");
    if (confirm) {
      const id = Number(confirm.dataset.confirmDel);
      state.cityIds = state.cityIds.filter((x) => x !== id);
      state.overlapIds = state.overlapIds.filter((x) => x !== id);
      state.openDeleteId = null;
      state.deleteAnimId = null;
      save();
      renderList();
      return;
    }
    if (state.openDeleteId) {
      state.deleteAnimId = state.openDeleteId;
      state.openDeleteId = null;
      renderList();
      return;
    }
    const timeBtn = e.target.closest("[data-edit-time]");
    if (timeBtn && !state.editing) {
      openEditor(Number(timeBtn.dataset.editTime), timeBtn.dataset.tz, timeBtn.dataset.name);
      return;
    }
    if (!state.editing) {
      const row = e.target.closest(".row[data-id]");
      if (row) toggleOverlapId(Number(row.dataset.id));
    }
  });

  bindReorder();
}

// ---------------------------------------------------------------------------
// Lift-and-drag reordering of city rows.
// Long-press (~380 ms, finger still) on a city bar in normal or Edit mode lifts
// the row; in Edit mode the ≡ handle lifts it straight away. Current Local Time
// (and the Fixed City row) always stays at the top and is never reordered.
// ---------------------------------------------------------------------------
const reorder = {
  active: false,
  lifted: false,
  pointerId: null,
  unit: null,
  placeholder: null,
  timer: 0,
  startX: 0,
  startY: 0,
  x: 0,
  y: 0,
  grabDY: 0,
  left: 0,
  width: 0,
  height: 0,
  scrollRaf: 0,
  settling: false,
  movedAfterLift: false,
  blockClick: false,
  blockClickTimer: 0,
};
window.__wcReorderActive = () => reorder.lifted;

function reorderUnitFor(target) {
  const list = $("city-list");
  if (!target || !list.contains(target)) return null;
  const unit = state.editing ? target.closest(".row-shell") : target.closest(".row[data-id]");
  if (!unit || unit.parentNode !== list) return null;
  const id = Number(state.editing ? unit.dataset.shell : unit.dataset.id);
  if (!id) return null; // Current Local Time / fixed city row
  if (unit.classList.contains("local-shell") || unit.classList.contains("local")) return null;
  return unit;
}

function reorderUnits() {
  const list = $("city-list");
  const sel = state.editing ? ":scope > .row-shell" : ":scope > .row[data-id]";
  return [...list.querySelectorAll(sel)].filter((el) => el !== reorder.unit);
}

function reorderUnitId(el) {
  return Number(state.editing ? el.dataset.shell : el.dataset.id);
}

function listPointY(clientY) {
  const list = $("city-list");
  const rect = list.getBoundingClientRect();
  return clientY - rect.top - list.clientTop + list.scrollTop;
}

function positionLifted() {
  const unit = reorder.unit;
  if (!unit) return;
  const top = listPointY(reorder.y) - reorder.grabDY;
  unit.style.top = `${top.toFixed(1)}px`;
}

function liftRow() {
  const unit = reorder.unit;
  const list = $("city-list");
  if (!unit || !unit.isConnected) {
    resetReorder();
    return;
  }
  if (state.openDeleteId) {
    state.openDeleteId = null;
    state.deleteAnimId = null;
    list.querySelectorAll(".row-shell.delete-open").forEach((el) => el.classList.remove("delete-open", "animate"));
  }
  const rect = unit.getBoundingClientRect();
  const listRect = list.getBoundingClientRect();
  const placeholder = document.createElement("div");
  placeholder.className = "row-placeholder";
  placeholder.style.height = `${rect.height}px`;
  placeholder.setAttribute("aria-hidden", "true");
  list.insertBefore(placeholder, unit);
  reorder.placeholder = placeholder;
  reorder.left = rect.left - listRect.left - list.clientLeft + list.scrollLeft;
  reorder.width = rect.width;
  reorder.height = rect.height;
  reorder.grabDY = listPointY(reorder.startY) - listPointY(rect.top);
  unit.classList.add("row-lifted");
  unit.style.left = `${reorder.left}px`;
  unit.style.width = `${reorder.width}px`;
  unit.style.height = `${reorder.height}px`;
  positionLifted();
  reorder.lifted = true;
  reorder.movedAfterLift = false;
  list.classList.add("reordering");
  document.body.classList.add("wc-reordering");
  try {
    window.getSelection?.()?.removeAllRanges();
  } catch {
    /* ignore */
  }
  try {
    navigator.vibrate?.(12);
  } catch {
    /* ignore */
  }
  startAutoScroll();
}

function flipSiblings(mutate) {
  const sibs = reorderUnits();
  const before = sibs.map((el) => el.getBoundingClientRect().top);
  mutate();
  sibs.forEach((el, i) => {
    const dy = before[i] - el.getBoundingClientRect().top;
    if (Math.abs(dy) < 0.5) return;
    el.style.transition = "none";
    el.style.transform = `translateY(${dy}px)`;
  });
  requestAnimationFrame(() => {
    sibs.forEach((el) => {
      if (!el.style.transform) return;
      el.style.transition = "transform 0.2s ease";
      el.style.transform = "";
    });
  });
}

function updatePlaceholder() {
  const list = $("city-list");
  const ph = reorder.placeholder;
  if (!ph || !reorder.unit) return;
  const center = listPointY(reorder.y) - reorder.grabDY + reorder.height / 2;
  const units = reorderUnits().filter((el) => el !== ph);
  let target = null; // insert placeholder before this element; null = end
  for (const el of units) {
    if (!reorderUnitId(el)) continue; // never above Current Local Time
    const mid = el.offsetTop + el.offsetHeight / 2;
    if (center < mid) {
      target = el;
      break;
    }
  }
  const current = ph.nextElementSibling === reorder.unit ? reorder.unit.nextElementSibling : ph.nextElementSibling;
  if (target === ph) return;
  if (target ? current === target : ph === list.lastElementChild || (ph.nextElementSibling === reorder.unit && !reorder.unit.nextElementSibling)) return;
  flipSiblings(() => {
    if (target) list.insertBefore(ph, target);
    else list.appendChild(ph);
  });
}

function startAutoScroll() {
  const list = $("city-list");
  const step = () => {
    if (!reorder.lifted || reorder.settling) {
      reorder.scrollRaf = 0;
      return;
    }
    const rect = list.getBoundingClientRect();
    const edge = 56;
    let dy = 0;
    if (!reorder.movedAfterLift) {
      reorder.scrollRaf = requestAnimationFrame(step);
      return;
    }
    const topLimit = rect.top + edge;
    const bottomLimit = rect.bottom - edge;
    if (reorder.y < topLimit) dy = -Math.ceil(((topLimit - reorder.y) / edge) * 11);
    else if (reorder.y > bottomLimit) dy = Math.ceil(((reorder.y - bottomLimit) / edge) * 11);
    if (dy) {
      const prev = list.scrollTop;
      list.scrollTop = Math.max(0, Math.min(list.scrollHeight - list.clientHeight, prev + dy));
      if (list.scrollTop !== prev) {
        positionLifted();
        updatePlaceholder();
      }
    }
    reorder.scrollRaf = requestAnimationFrame(step);
  };
  reorder.scrollRaf = requestAnimationFrame(step);
}

function clearSiblingStyles() {
  $("city-list").querySelectorAll(".row, .row-shell").forEach((el) => {
    if (el.style.transform || el.style.transition) {
      el.style.transform = "";
      el.style.transition = "";
    }
  });
}

function resetReorder() {
  clearTimeout(reorder.timer);
  if (reorder.scrollRaf) cancelAnimationFrame(reorder.scrollRaf);
  reorder.scrollRaf = 0;
  reorder.active = false;
  reorder.lifted = false;
  reorder.settling = false;
  reorder.pointerId = null;
  reorder.unit = null;
  reorder.placeholder = null;
  reorder.timer = 0;
  const list = $("city-list");
  list.classList.remove("reordering");
  document.body.classList.remove("wc-reordering");
}

function finishReorder() {
  const unit = reorder.unit;
  const ph = reorder.placeholder;
  const list = $("city-list");
  if (!reorder.lifted || !unit || !ph) {
    resetReorder();
    return;
  }
  reorder.settling = true;
  if (reorder.scrollRaf) cancelAnimationFrame(reorder.scrollRaf);
  reorder.scrollRaf = 0;
  // Read the new order from the placeholder position.
  const order = [];
  for (const el of list.children) {
    if (el === unit) continue;
    if (el === ph) {
      order.push(reorderUnitId(unit));
      continue;
    }
    const isUnit = state.editing ? el.classList.contains("row-shell") : el.classList.contains("row");
    if (!isUnit) continue;
    const id = reorderUnitId(el);
    if (id) order.push(id);
  }
  const settle = () => {
    ph.remove();
    unit.classList.remove("row-lifted", "row-settling");
    unit.style.left = "";
    unit.style.top = "";
    unit.style.width = "";
    unit.style.height = "";
    clearSiblingStyles();
    const known = new Set(state.cityIds);
    const clean = order.filter((id, i) => known.has(id) && order.indexOf(id) === i);
    for (const id of state.cityIds) if (!clean.includes(id)) clean.push(id);
    const changed = clean.join(",") !== state.cityIds.join(",");
    if (changed) state.cityIds = clean;
    resetReorder();
    if (changed) save();
    renderList();
  };
  const targetTop = ph.offsetTop;
  unit.classList.add("row-settling");
  unit.style.top = `${targetTop}px`;
  let done = false;
  const onEnd = (e) => {
    if (e && e.target !== unit) return;
    if (done) return;
    done = true;
    unit.removeEventListener("transitionend", onEnd);
    settle();
  };
  unit.addEventListener("transitionend", onEnd);
  setTimeout(onEnd, 260);
}

function blockNextClick() {
  reorder.blockClick = true;
  clearTimeout(reorder.blockClickTimer);
  reorder.blockClickTimer = setTimeout(() => {
    reorder.blockClick = false;
  }, 700);
}

function bindReorder() {
  const list = $("city-list");

  list.addEventListener("pointerdown", (e) => {
    reorder.blockClick = false;
    if (reorder.active || reorder.settling) return;
    if (state.sharing) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (e.target.closest("[data-del], [data-confirm-del], .row-delete-btn")) return;
    const unit = reorderUnitFor(e.target);
    if (!unit) return;
    reorder.active = true;
    reorder.lifted = false;
    reorder.pointerId = e.pointerId;
    reorder.unit = unit;
    reorder.startX = reorder.x = e.clientX;
    reorder.startY = reorder.y = e.clientY;
    const onHandle = state.editing && !!e.target.closest("[data-handle]");
    if (onHandle) {
      liftRow();
      try {
        list.setPointerCapture?.(e.pointerId);
      } catch {
        /* ignore */
      }
      e.preventDefault();
      return;
    }
    clearTimeout(reorder.timer);
    reorder.timer = setTimeout(() => {
      reorder.timer = 0;
      if (!reorder.active || reorder.lifted) return;
      liftRow();
      try {
        list.setPointerCapture?.(e.pointerId);
      } catch {
        /* ignore */
      }
    }, 380);
  });

  const onMove = (e) => {
    if (!reorder.active || e.pointerId !== reorder.pointerId) return;
    reorder.x = e.clientX;
    reorder.y = e.clientY;
    if (!reorder.lifted) {
      if (Math.hypot(e.clientX - reorder.startX, e.clientY - reorder.startY) > 9) {
        // Finger moved before the long press: this is a scroll or swipe.
        clearTimeout(reorder.timer);
        resetReorder();
      }
      return;
    }
    if (reorder.settling) return;
    // Holding still near an edge must not scroll; auto-scroll starts once the finger moves.
    if (Math.hypot(e.clientX - reorder.startX, e.clientY - reorder.startY) > 6) reorder.movedAfterLift = true;
    positionLifted();
    updatePlaceholder();
  };
  list.addEventListener("pointermove", onMove);
  window.addEventListener("pointermove", (e) => {
    if (e.target !== list && !list.contains(e.target)) onMove(e);
  });

  const onEnd = (e) => {
    if (!reorder.active || (e && e.pointerId !== reorder.pointerId)) return;
    clearTimeout(reorder.timer);
    if (reorder.lifted) {
      blockNextClick();
      if (!reorder.settling) finishReorder();
    } else {
      resetReorder();
    }
  };
  list.addEventListener("pointerup", onEnd);
  window.addEventListener("pointerup", onEnd);
  const onCancel = (e) => {
    if (!reorder.active || (e && e.pointerId !== reorder.pointerId)) return;
    clearTimeout(reorder.timer);
    if (reorder.lifted) {
      blockNextClick();
      if (!reorder.settling) finishReorder();
    } else {
      resetReorder();
    }
  };
  list.addEventListener("pointercancel", onCancel);
  window.addEventListener("pointercancel", onCancel);

  // Once a row is lifted, stop iOS from scrolling the list under the finger.
  const preventScroll = (e) => {
    if (reorder.lifted && e.cancelable) e.preventDefault();
  };
  document.addEventListener("touchmove", preventScroll, { passive: false });
  list.addEventListener("touchmove", preventScroll, { passive: false });

  // No text selection or iOS callout menu on the city bars.
  list.addEventListener("selectstart", (e) => e.preventDefault());
  list.addEventListener("contextmenu", (e) => {
    if (e.target.closest(".row, .row-shell")) e.preventDefault();
  });
  list.addEventListener("dragstart", (e) => e.preventDefault());
}

function bindPagerSwipe() {
  let x0 = null;
  let y0 = null;
  let t0 = 0;
  let onGlobeScreen = false;
  $("pager").addEventListener("touchstart", (e) => {
    if (e.target.closest(".timebar, input, .sheet, .time-editor, #globe-canvas, .globe-slider-wrap")) return;
    x0 = e.touches[0].clientX;
    y0 = e.touches[0].clientY;
    t0 = performance.now();
    onGlobeScreen = !!e.target.closest("#screen-globe");
  }, { passive: true });
  $("pager").addEventListener("touchend", (e) => {
    if (x0 == null) return;
    if (reorder.lifted || reorder.blockClick) {
      x0 = null;
      return;
    }
    const dx = e.changedTouches[0].clientX - x0;
    const dy = e.changedTouches[0].clientY - y0;
    const dt = Math.max(1, performance.now() - t0);
    x0 = null;
    if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy) * 1.2) return;
    if (!state.showGlobe && dx < 0) {
      state.showGlobe = true;
      applyChrome();
      ensureGlobe();
    } else if (state.showGlobe && dx > 0) {
      const vx = dx / dt;
      if (!onGlobeScreen || vx >= 0.45) {
        state.showGlobe = false;
        applyChrome();
      }
    }
  });
  // Prevent iOS Safari edge-swipe back navigation when touching anywhere on the globe screen.
  $("screen-globe").addEventListener("touchmove", (e) => {
    if (e.target.closest("input")) return;
    e.preventDefault();
  }, { passive: false });
}

function bindUi() {
  $("btn-edit").addEventListener("click", () => {
    if (state.sharing) {
      exitShareMode();
      return;
    }
    state.editing = !state.editing;
    state.openDeleteId = null;
    state.deleteAnimId = null;
    $("btn-edit").textContent = state.editing ? "Done" : "Edit";
    renderList();
  });
  $("btn-add").addEventListener("click", () => {
    state.pickMode = "add";
    $("sheet-add").querySelector("h1").textContent = "City selection";
    $("sheet-add").hidden = false;
    state.pickLetter = "A";
    $("city-search").value = "";
    renderPicker();
  });
  $("btn-add-close").addEventListener("click", () => {
    $("sheet-add").hidden = true;
    $("sheet-add").classList.remove("above-settings");
    state.pickMode = "add";
    $("sheet-add").querySelector("h1").textContent = "City selection";
  });
  $("city-search").addEventListener("input", () => {
    state.pickLetter = null;
    renderPicker();
  });
  $("az-rail").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-letter]");
    if (!btn) return;
    state.pickLetter = btn.dataset.letter;
    $("city-search").value = "";
    renderPicker();
  });
  $("city-pick-list").addEventListener("click", (e) => {
    const row = e.target.closest("[data-add]");
    if (!row) return;
    const id = Number(row.dataset.add);
    if (state.pickMode === "fixed") {
      state.settings.fixedCityId = id;
      state.settings.fixedCity = true;
      state.pickMode = "add";
      save();
      $("sheet-add").hidden = true;
      $("sheet-add").classList.remove("above-settings");
      $("sheet-add").querySelector("h1").textContent = "City selection";
      renderSettings();
      renderList();
      return;
    }
    if (!state.cityIds.includes(id)) state.cityIds.push(id);
    save();
    $("sheet-add").hidden = true;
    $("sheet-add").classList.remove("above-settings");
    renderList();
  });
  $("btn-settings").addEventListener("click", () => {
    resetSettingsUi();
    renderSettings();
    $("sheet-settings").hidden = false;
  });
  const closeSettings = () => {
    hideSettingsGlobePreview();
    $("sheet-settings").hidden = true;
    save();
    applyChrome();
    // Update the existing rows in place when the list structure is unchanged,
    // instead of rebuilding every row (and its flag images) on each close.
    updateListTimes();
    scheduleDeferredGlobeTakes();
  };
  $("btn-settings-close").addEventListener("click", closeSettings);
  $("btn-settings-done").addEventListener("click", closeSettings);
  const applySettingControl = (e) => {
    const id = e.target.id;
    if (id === "set-timebar") state.settings.timeBar = e.target.checked;
    else if (id === "set-pos") state.settings.timeBarPosition = e.target.value;
    else if (id === "set-night") state.settings.nightBackground = e.target.checked;
    else if (id === "set-flags") state.settings.showFlags = e.target.checked;
    else if (id === "set-sunmoon") state.settings.showSunMoon = e.target.checked;
    else if (id === "set-fixed") state.settings.fixedCity = e.target.checked;
    else if (id === "set-fixed-city") {
      state.settings.fixedCityId = Number(e.target.value);
      state.settings.fixedCity = true;
      const box = $("set-fixed");
      if (box) box.checked = true;
    } else return false;
    return true;
  };
  $("settings-body").addEventListener("input", (e) => {
    if (e.target.id === "theme-h" || e.target.id === "theme-s" || e.target.id === "theme-l") {
      setActiveColour(hslToHex(Number($("theme-h").value), Number($("theme-s").value), Number($("theme-l").value)));
    }
    if (e.target.id === "set-globe-day") {
      applyGlobeDay(Number(e.target.value) / 1000);
      if (!$("settings-globe-preview").hidden) syncSettingsPreviewGlobe();
    }
    applySettingControl(e);
    if (e.target.id === "set-outline-color") {
      state.settings.outlineColor = e.target.value.toLowerCase();
      updateColourLabels();
    }
    if (e.target.id === "set-highlight-color") {
      state.settings.highlightColor = e.target.value.toLowerCase();
      updateColourLabels();
    }
    save();
    applyChrome();
    // The list is covered by the settings sheet; it is rebuilt once when settings close.
  });
  $("settings-body").addEventListener("change", (e) => {
    // Some browsers report a switch or menu choice only as a change event.
    if (applySettingControl(e)) {
      save();
      applyChrome();
    }
  });
  $("settings-body").addEventListener("click", (e) => {
    const colourToggle = e.target.closest("[data-colour-toggle]");
    if (colourToggle) {
      const which = colourToggle.dataset.colourToggle;
      settingsUi.colour = settingsUi.colour === which ? null : which;
      settingsUi.wheel = false;
      settingsUi.menu = null;
      rerenderSettingsKeepScroll();
      return;
    }
    if (e.target.closest("[data-wheel-toggle]")) {
      settingsUi.wheel = !settingsUi.wheel;
      rerenderSettingsKeepScroll();
      return;
    }
    const menuToggle = e.target.closest("[data-menu-toggle]");
    if (menuToggle) {
      const which = menuToggle.dataset.menuToggle;
      settingsUi.menu = settingsUi.menu === which ? null : which;
      rerenderSettingsKeepScroll();
      return;
    }
    const highlightSwatch = e.target.closest("[data-highlight]");
    if (highlightSwatch) {
      state.settings.highlightColor = highlightSwatch.dataset.highlight;
      save();
      applyChrome();
      rerenderSettingsKeepScroll();
      return;
    }
    if (e.target.closest("#btn-highlight-match")) {
      state.settings.highlightColor = null;
      save();
      applyChrome();
      rerenderSettingsKeepScroll();
      return;
    }
    const outlineSwatch = e.target.closest("[data-outline]");
    if (outlineSwatch) {
      state.settings.outlineColor = outlineSwatch.dataset.outline;
      save();
      applyChrome();
      renderSettings();
      return;
    }
    if (e.target.closest("#btn-outline-match")) {
      state.settings.outlineColor = "theme";
      save();
      applyChrome();
      renderSettings();
      return;
    }
    if (e.target.closest("#btn-fixed-search")) {
      state.pickMode = "fixed";
      $("sheet-add").querySelector("h1").textContent = "Fixed city";
      $("city-search").value = "";
      state.pickLetter = null;
      renderPicker();
      $("sheet-add").classList.add("above-settings");
      $("sheet-add").hidden = false;
      return;
    }
    if (e.target.closest("#btn-reset-settings")) {
      hideSettingsGlobePreview();
      resetSettingsUi();
      resetSettings();
      return;
    }
    const swatch = e.target.closest("[data-color]");
    if (swatch) setTheme(swatch.dataset.color);
    const globePreset = e.target.closest("[data-globe-day]");
    if (globePreset) {
      applyGlobeDay(Number(globePreset.dataset.globeDay));
      showSettingsGlobePreview();
    }
    const iconChoice = e.target.closest("[data-icon]");
    if (iconChoice) {
      state.settings.timeBarIcon = iconChoice.dataset.icon;
      settingsUi.menu = null;
      save();
      applyChrome();
      renderTimeBar();
      rerenderSettingsKeepScroll();
    }
    const planeScheme = e.target.closest("[data-plane-scheme]");
    if (planeScheme) {
      state.settings.planeScheme = planeScheme.dataset.planeScheme;
      settingsUi.menu = null;
      save();
      applyChrome();
      rerenderSettingsKeepScroll();
    }
  });
  let wheelDragging = false;
  $("btn-preview-close")?.addEventListener("click", hideSettingsGlobePreview);
  $("settings-body").addEventListener("pointerdown", (e) => {
    const preset = e.target.closest("[data-globe-day]");
    if (preset) {
      applyGlobeDay(Number(preset.dataset.globeDay));
      showSettingsGlobePreview();
      return;
    }
    if (e.target.id === "set-globe-day" || e.target.closest("#set-globe-day")) {
      showSettingsGlobePreview();
      return;
    }
    const canvas = e.target.closest("#colour-wheel");
    if (!canvas) {
      if (!e.target.closest("#settings-globe-preview")) hideSettingsGlobePreview();
      return;
    }
    wheelDragging = true;
    canvas.setPointerCapture(e.pointerId);
    applyWheelPointer(canvas, e.clientX, e.clientY);
  });
  $("settings-body").addEventListener("pointermove", (e) => {
    if (!wheelDragging) return;
    const canvas = $("colour-wheel");
    if (canvas) applyWheelPointer(canvas, e.clientX, e.clientY);
  });
  const endWheelDrag = () => {
    wheelDragging = false;
  };
  $("settings-body").addEventListener("pointerup", endWheelDrag);
  $("settings-body").addEventListener("pointercancel", endWheelDrag);
  $("overlap").addEventListener("click", openOverlapSheet);
  $("btn-overlap-close").addEventListener("click", closeOverlapSheet);
  bindOverlapScrub();
  $("btn-now").addEventListener("click", resetToNow);
  $("btn-globe-now").addEventListener("click", resetToNow);
  $("btn-round").addEventListener("click", () => {
    const zone = localZone();
    state.pinnedMs = roundToNearestHour(displayedMs(), zone);
    state.live = false;
    state.offsetHours = 0;
    applyChrome();
    renderList();
  });
  $("btn-share").addEventListener("click", shareTime);
  $("btn-globe-back").addEventListener("click", () => {
    state.showGlobe = false;
    applyChrome();
  });
  $("globe-slider").addEventListener("input", (e) => {
    setLocalMinutes(Number(e.target.value));
  });
  $("editor-cancel").addEventListener("click", () => {
    $("time-editor").hidden = true;
  });
  $("editor-time").addEventListener("input", (e) => {
    const formatted = formatTypedTime(e.target.value);
    e.target.value = formatted;
  });
  $("editor-time").addEventListener("keydown", (e) => {
    if (e.key === "Enter") applyEditor();
  });
  $("editor-set").addEventListener("click", applyEditor);
  bindTimeBar();
  bindListInteractions();
  bindPagerSwipe();
}

let allCitiesPromise = null;
function ensureAllCities() {
  if (state.allCitiesLoaded) return Promise.resolve();
  if (!allCitiesPromise) {
    allCitiesPromise = fetch("data/cities.json")
      .then((r) => r.json())
      .then((cities) => {
        indexCities(cities, { full: true });
        saveActiveCityCache();
        resolveNowTarget();
      })
      .catch((err) => {
        allCitiesPromise = null;
        throw err;
      });
  }
  return allCitiesPromise;
}

let globeDataPromise = null;
// Parse the large globe GeoJSON files in a background worker so the main thread
// stays responsive (e.g. closing Settings right after opening the globe preview).
let jsonWorker = null;
let jsonWorkerSeq = 0;
const jsonWorkerPending = new Map();
// Large results stay inside the worker until the main thread asks for them, so the
// (expensive) transfer of parsed GeoJSON never lands while Settings is being closed.
const deferredGlobeTakes = [];
let globeTakeAllowed = false;
function settingsOpen() {
  const sheet = $("sheet-settings");
  return !!sheet && !sheet.hidden;
}
function runDeferredGlobeTakes() {
  globeTakeAllowed = true;
  while (deferredGlobeTakes.length) deferredGlobeTakes.shift()();
}
function scheduleDeferredGlobeTakes() {
  const idle = window.requestIdleCallback
    ? (fn) => window.requestIdleCallback(fn, { timeout: 1500 })
    : (fn) => setTimeout(fn, 300);
  // Wait until the city list has been painted after closing, then take the data when idle.
  requestAnimationFrame(() => requestAnimationFrame(() => idle(runDeferredGlobeTakes)));
}
function fetchJsonOffThread(url) {
  if (typeof Worker === "undefined" || typeof Blob === "undefined") {
    return fetch(url).then((r) => r.json());
  }
  try {
    if (!jsonWorker) {
      const src = "\nconst held = {};\nconst D = Math.PI / 180;\nconst MAXA = 1.5 * D;\nfunction walk(g, visit) {\n  if (!g) return;\n  const t = g.type;\n  if (t === \"Polygon\") { for (const r of g.coordinates) visit(r); }\n  else if (t === \"MultiPolygon\") { for (const p of g.coordinates) for (const r of p) visit(r); }\n  else if (t === \"LineString\") visit(g.coordinates);\n  else if (t === \"MultiLineString\") { for (const l of g.coordinates) visit(l); }\n}\nfunction arc(a, b, radius, out) {\n  let dot = a[0]*b[0] + a[1]*b[1] + a[2]*b[2];\n  if (dot > 1) dot = 1; else if (dot < -1) dot = -1;\n  const angle = Math.acos(dot);\n  if (angle <= MAXA || angle < 1e-9) { out.push(a[0]*radius, a[1]*radius, a[2]*radius, b[0]*radius, b[1]*radius, b[2]*radius); return; }\n  const steps = Math.ceil(angle / MAXA);\n  const invSin = 1 / Math.sin(angle);\n  let px = a[0]*radius, py = a[1]*radius, pz = a[2]*radius;\n  for (let s = 1; s <= steps; s++) {\n    let nx, ny, nz;\n    if (s === steps) { nx = b[0]*radius; ny = b[1]*radius; nz = b[2]*radius; }\n    else {\n      const t = s / steps;\n      const sa = Math.sin((1 - t) * angle) * invSin;\n      const sb = Math.sin(t * angle) * invSin;\n      let vx = a[0]*sa + b[0]*sb, vy = a[1]*sa + b[1]*sb, vz = a[2]*sa + b[2]*sb;\n      const l2 = vx*vx + vy*vy + vz*vz;\n      if (l2 < 1e-12) { vx = a[0]; vy = a[1]; vz = a[2]; }\n      else { const inv = radius / Math.sqrt(l2); vx *= inv; vy *= inv; vz *= inv; }\n      nx = vx; ny = vy; nz = vz;\n    }\n    out.push(px, py, pz, nx, ny, nz);\n    px = nx; py = ny; pz = nz;\n  }\n}\nfunction buildLines(fc, radius) {\n  const out = [];\n  const feats = (fc && fc.features) || [];\n  for (const f of feats) {\n    walk(f.geometry, (ring) => {\n      let hasPrev = false, prevLon = 0, prev = null;\n      for (let i = 0; i < ring.length; i++) {\n        const lon = ring[i][0], lat = ring[i][1];\n        const phi = (90 - lat) * D, theta = (lon + 180) * D;\n        const sp = Math.sin(phi);\n        const u = [-sp * Math.cos(theta), Math.cos(phi), sp * Math.sin(theta)];\n        if (hasPrev && Math.abs(lon - prevLon) <= 180) arc(prev, u, radius, out);\n        prevLon = lon; prev = u; hasPrev = true;\n      }\n    });\n  }\n  return new Float32Array(out);\n}\nasync function getJson(url) {\n  const r = await fetch(url);\n  if (!r.ok) throw new Error(\"HTTP \" + r.status);\n  return r.json();\n}\nself.onmessage = async (e) => {\n  const m = e.data;\n  if (m.preview) {\n    try {\n      const base = m.base;\n      const [countries, timezones, tzB] = await Promise.all([\n        held.countries || getJson(base + \"countries.json\"),\n        held.timezones || getJson(base + \"timezones.json\"),\n        held.tzb !== undefined ? held.tzb : getJson(base + \"tz-boundaries.json\").catch(() => null),\n      ]);\n      held.countries = countries; held.timezones = timezones; held.tzb = tzB;\n      const country = buildLines(countries, 1.006);\n      const zone = buildLines(tzB || timezones, 1.0045);\n      self.postMessage({ preview: true, country, zone }, [country.buffer, zone.buffer]);\n    } catch (err) {\n      self.postMessage({ preview: true, error: String(err) });\n    }\n    return;\n  }\n  const { id, url, take } = m;\n  if (take) { const data = held[\"id\" + id]; delete held[\"id\" + id]; self.postMessage({ id, data }); return; }\n  try {\n    const data = await getJson(url);\n    const name = url.split(\"/\").pop();\n    if (name === \"countries.json\") held.countries = data;\n    else if (name === \"timezones.json\") held.timezones = data;\n    else if (name === \"tz-boundaries.json\") held.tzb = data;\n    held[\"id\" + id] = data;\n    self.postMessage({ id, ready: true });\n  } catch (err) { self.postMessage({ id, error: String(err) }); }\n};\n";
      jsonWorker = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
      jsonWorker.onmessage = (e) => {
        const p = jsonWorkerPending.get(e.data.id);
        if (!p) return;
        if (e.data.error) {
          jsonWorkerPending.delete(e.data.id);
          p.reject(new Error(e.data.error));
          return;
        }
        if (e.data.ready) {
          const take = () => jsonWorker && jsonWorker.postMessage({ id: e.data.id, take: true });
          if (globeTakeAllowed || settingsOpen() || state.showGlobe) take();
          else deferredGlobeTakes.push(take);
          return;
        }
        jsonWorkerPending.delete(e.data.id);
        p.resolve(e.data.data);
      };
      jsonWorker.onerror = () => {
        for (const p of jsonWorkerPending.values()) p.reject(new Error("worker failed"));
        jsonWorkerPending.clear();
        jsonWorker = null;
      };
    }
    const id = ++jsonWorkerSeq;
    return new Promise((resolve, reject) => {
      jsonWorkerPending.set(id, { resolve, reject });
      jsonWorker.postMessage({ id, url: new URL(url, location.href).href });
    }).catch(() => fetch(url).then((r) => r.json()));
  } catch {
    return fetch(url).then((r) => r.json());
  }
}
let previewLinesPromise = null;
function ensurePreviewLines() {
  if (state.countriesGeo && state.timezonesGeo) return Promise.resolve({ fromGeo: true });
  if (previewLinesPromise) return previewLinesPromise;
  if (typeof Worker === "undefined") return ensureGlobeData().then(() => ({ fromGeo: true }));
  previewLinesPromise = new Promise((resolve, reject) => {
    try {
      // Make sure the shared worker exists.
      if (!jsonWorker) {
        // Creating the worker through a tiny request keeps one worker for everything.
        fetchJsonOffThread("data/meta.json").catch(() => {});
      }
      if (!jsonWorker) throw new Error("no worker");
      const onMsg = (e) => {
        if (!e.data || !e.data.preview) return;
        jsonWorker.removeEventListener("message", onMsg);
        if (e.data.error) reject(new Error(e.data.error));
        else resolve({ country: e.data.country, zone: e.data.zone });
      };
      jsonWorker.addEventListener("message", onMsg);
      jsonWorker.postMessage({ preview: true, base: new URL("data/", location.href).href });
    } catch (err) {
      reject(err);
    }
  }).catch(() => ensureGlobeData().then(() => ({ fromGeo: true })));
  return previewLinesPromise;
}
function ensureGlobeData() {
  if (state.countriesGeo && state.timezonesGeo) return Promise.resolve();
  if (!globeDataPromise) {
    globeDataPromise = Promise.all([
      fetchJsonOffThread("data/meta.json"),
      fetchJsonOffThread("data/countries.json"),
      fetchJsonOffThread("data/timezones.json"),
      fetchJsonOffThread("data/tz-boundaries.json").catch(() => null),
    ])
      .then(([meta, countries, timezones, tzBoundaries]) => {
        state.meta = meta;
        state.countriesGeo = countries;
        state.timezonesGeo = timezones;
        state.tzBoundariesGeo = tzBoundaries || timezones;
      })
      .catch((err) => {
        globeDataPromise = null;
        throw err;
      });
  }
  return globeDataPromise;
}

async function loadInitialCities() {
  hydrateCachedCities();
  if (hasAllActiveCities()) {
    resolveNowTarget();
    return;
  }
  try {
    const defaults = await fetch("data/default-cities.json").then((r) => r.json());
    indexCities(defaults, { full: false });
  } catch {
    /* fall through to full cities */
  }
  if (hasAllActiveCities()) {
    saveActiveCityCache();
    resolveNowTarget();
    return;
  }
  await ensureAllCities();
}

async function registerSw() {
  if (!("serviceWorker" in navigator)) return;
  try {
    await navigator.serviceWorker.register("sw.js");
  } catch (err) {
    console.warn("Service worker registration failed", err);
  }
}

async function main() {
  load();
  applyChrome();
  renderAz();
  bindUi();
  await loadInitialCities();
  applyChrome();
  renderList();
  registerSw();
  setInterval(() => {
    if (!state.live) return;
    const curMin = Math.floor(displayedMs() / 60000);
    if (curMin === lastRenderedMinute) return;
    state.deleteAnimId = null;
    updateListTimes();
  }, 1000);
}

main();
