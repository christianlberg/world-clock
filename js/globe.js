import * as THREE from "../vendor/three.module.min.js";
import { solarPosition } from "./time.js";

function lonLatToVec3(lon, lat, radius) {
  const phi = THREE.MathUtils.degToRad(90 - lat);
  const theta = THREE.MathUtils.degToRad(lon + 180);
  return new THREE.Vector3(
    -radius * Math.sin(phi) * Math.cos(theta),
    radius * Math.cos(phi),
    radius * Math.sin(phi) * Math.sin(theta)
  );
}

function vec3ToLonLat(v) {
  const r = v.length();
  const lat = 90 - THREE.MathUtils.radToDeg(Math.acos(THREE.MathUtils.clamp(v.y / r, -1, 1)));
  const theta = THREE.MathUtils.radToDeg(Math.atan2(v.z, -v.x));
  const lon = ((theta - 180 + 540) % 360) - 180;
  return { lon, lat };
}

function walkRings(geometry, visit) {
  if (!geometry) return;
  if (geometry.type === "Polygon") {
    for (const ring of geometry.coordinates) visit(ring);
  } else if (geometry.type === "MultiPolygon") {
    for (const poly of geometry.coordinates) {
      for (const ring of poly) visit(ring);
    }
  } else if (geometry.type === "LineString") {
    visit(geometry.coordinates);
  } else if (geometry.type === "MultiLineString") {
    for (const line of geometry.coordinates) visit(line);
  }
}

// Long chords between two points on the sphere dip toward the centre and can sink
// below another line layer or the globe surface. Split segments so no piece spans
// more than MAX_SEGMENT_ANGLE, keeping every chord just outside its radius.
const MAX_SEGMENT_ANGLE = THREE.MathUtils.degToRad(1.5);

function pushArc(a, b, radius, positions) {
  const ua = a.clone().normalize();
  const ub = b.clone().normalize();
  const angle = ua.angleTo(ub);
  const steps = Math.max(1, Math.ceil(angle / MAX_SEGMENT_ANGLE));
  let prev = ua.clone().multiplyScalar(radius);
  for (let s = 1; s <= steps; s += 1) {
    let p;
    if (s === steps) {
      p = ub.clone();
    } else if (angle < 1e-9) {
      p = ua.clone();
    } else {
      const t = s / steps;
      const sa = Math.sin((1 - t) * angle) / Math.sin(angle);
      const sb = Math.sin(t * angle) / Math.sin(angle);
      p = ua.clone().multiplyScalar(sa).add(ub.clone().multiplyScalar(sb));
      if (p.lengthSq() < 1e-12) p = ua.clone();
      p.normalize();
    }
    p.multiplyScalar(radius);
    positions.push(prev.x, prev.y, prev.z, p.x, p.y, p.z);
    prev = p;
  }
}

function ringToPositions(ring, radius) {
  const pts = [];
  let prevLon = null;
  for (const coord of ring) {
    const lon = coord[0];
    const lat = coord[1];
    if (prevLon !== null && Math.abs(lon - prevLon) > 180) {
      pts.push(null);
    }
    pts.push(lonLatToVec3(lon, lat, radius));
    prevLon = lon;
  }
  return pts;
}

function buildLineSegments(features, radius) {
  const positions = [];
  for (const feature of features) {
    walkRings(feature.geometry, (ring) => {
      const pts = ringToPositions(ring, radius);
      for (let i = 1; i < pts.length; i += 1) {
        if (!pts[i] || !pts[i - 1]) continue;
        pushArc(pts[i - 1], pts[i], radius, positions);
      }
    });
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  return geometry;
}

function featureBBox(feature) {
  let minLon = 180;
  let minLat = 90;
  let maxLon = -180;
  let maxLat = -90;
  walkRings(feature.geometry, (ring) => {
    for (const [lon, lat] of ring) {
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }
  });
  return { minLon, minLat, maxLon, maxLat };
}

function pointInRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect = yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi + 0.0) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointInGeometry(lon, lat, geometry) {
  if (!geometry) return false;
  const polys = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  for (const poly of polys) {
    if (!poly.length) continue;
    if (!pointInRing(lon, lat, poly[0])) continue;
    let hole = false;
    for (let h = 1; h < poly.length; h += 1) {
      if (pointInRing(lon, lat, poly[h])) {
        hole = true;
        break;
      }
    }
    if (!hole) return true;
  }
  return false;
}

function findFeature(features, lon, lat) {
  for (const feature of features) {
    const b = feature._bbox;
    if (lon < b.minLon || lon > b.maxLon || lat < b.minLat || lat > b.maxLat) continue;
    if (pointInGeometry(lon, lat, feature.geometry)) return feature;
  }
  return null;
}

function wrapAngleDelta(delta) {
  let d = ((delta + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  return d;
}

// Compute shading in Earth-local space so the day-night terminator rotates WITH the Earth when orbiting.
const VERT = `
varying vec3 vLocalNormal;
void main() {
  vLocalNormal = normalize(normal);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const FRAG = `
uniform vec3 sunDir;
uniform vec3 dayc;
varying vec3 vLocalNormal;
void main() {
  float ndotl = dot(normalize(vLocalNormal), normalize(sunDir));
  float day = smoothstep(-0.12, 0.12, ndotl);
  vec3 night = vec3(0.022, 0.024, 0.028);
  vec3 color = mix(night, dayc, day);
  gl_FragColor = vec4(color, 1.0);
}
`;

export const DEFAULT_GLOBE_DAY = 0.28;
export const LIGHT_GREY_GLOBE_DAY = 0.65;
export const GLOBE_DAY_MIN = 0.14;
export const GLOBE_DAY_MAX = 0.78;

export function clampGlobeDay(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_GLOBE_DAY;
  return Math.min(GLOBE_DAY_MAX, Math.max(GLOBE_DAY_MIN, n));
}

function dayColour(level) {
  const v = clampGlobeDay(level);
  return new THREE.Vector3(v, Math.min(1, v * 1.015), Math.min(1, v * 1.04));
}

export class GlobeView {
  constructor(canvas, { countries, timezones, tzBoundaries, onPick, onFlickBack, interactive = true }) {
    this.canvas = canvas;
    this.onPick = onPick;
    this.onFlickBack = onFlickBack;
    this.interactive = interactive;
    this.countries = countries.features;
    this.timezones = timezones.features;
    this.tzBoundaries = (tzBoundaries || timezones).features;
    for (const f of this.countries) f._bbox = featureBBox(f);
    for (const f of this.timezones) f._bbox = featureBBox(f);
    for (const f of this.tzBoundaries) if (!f._bbox) f._bbox = featureBBox(f);

    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, preserveDrawingBuffer: true });
    this.renderer.setClearColor(0x05070b, 1);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(38, 1, 0.02, 20);
    this.camera.position.set(0, 0, 4.35);

    this.globe = new THREE.Group();
    this.scene.add(this.globe);

    this.sunUniform = { value: new THREE.Vector3(1, 0, 0) };
    this.dayUniform = { value: dayColour(DEFAULT_GLOBE_DAY) };
    const material = new THREE.ShaderMaterial({
      uniforms: { sunDir: this.sunUniform, dayc: this.dayUniform },
      vertexShader: VERT,
      fragmentShader: FRAG,
    });
    const sphere = new THREE.Mesh(new THREE.SphereGeometry(1, 72, 48), material);
    sphere.renderOrder = 0;
    this.globe.add(sphere);
    this.sphere = sphere;

    // Single consistent theme colour for both continent/country outlines and real-world time-zone polygon boundaries.
    // Layering is fixed by draw order, not by depth, so it is the same on every continent:
    //   sphere (writes depth) -> time-zone lines -> country/coast outlines.
    // Both line layers test depth against the sphere only (so the far side stays hidden) and do not
    // write depth, so country/coast outlines always paint over time-zone lines where they overlap,
    // and time-zone lines always paint over the globe surface.
    // three.js draws every opaque object before any transparent one, so the country lines are
    // marked transparent (opacity 1, visually identical) to share the transparent pass with the
    // time-zone lines, where renderOrder decides the order.
    this.countryMaterial = new THREE.LineBasicMaterial({
      color: 0x1a8cff,
      transparent: true,
      opacity: 1,
      depthTest: true,
      depthWrite: false,
    });
    this.countryLines = new THREE.LineSegments(
      buildLineSegments(this.countries, 1.006),
      this.countryMaterial
    );
    this.countryLines.renderOrder = 2;

    this.zoneMaterial = new THREE.LineBasicMaterial({
      color: 0x1a8cff,
      transparent: true,
      opacity: 0.78,
      depthTest: true,
      depthWrite: false,
    });
    this.zoneLines = new THREE.LineSegments(
      buildLineSegments(this.tzBoundaries, 1.0045),
      this.zoneMaterial
    );
    this.zoneLines.renderOrder = 1;

    this.globe.add(this.zoneLines);
    this.globe.add(this.countryLines);

    // Ocean tap highlight: a semi-transparent fill of the tapped real time-zone polygon
    // (data/tz-boundaries.json), painted on an equirectangular canvas and wrapped on a sphere
    // just above the globe surface but below both line layers, so outlines stay visible.
    this.themeHex = "#1a8cff";
    this.highlightCanvas = document.createElement("canvas");
    this.highlightCanvas.width = 4096;
    this.highlightCanvas.height = 2048;
    this.highlightTexture = new THREE.CanvasTexture(this.highlightCanvas);
    this.highlightTexture.colorSpace = THREE.SRGBColorSpace;
    this.highlightTexture.anisotropy = Math.min(4, this.renderer.capabilities.getMaxAnisotropy?.() || 1);
    this.highlightMaterial = new THREE.MeshBasicMaterial({
      map: this.highlightTexture,
      transparent: true,
      depthTest: true,
      depthWrite: false,
    });
    this.highlightMesh = new THREE.Mesh(new THREE.SphereGeometry(1.002, 144, 72), this.highlightMaterial);
    this.highlightMesh.renderOrder = 0.5;
    this.highlightMesh.visible = false;
    this.globe.add(this.highlightMesh);
    this.highlightedZone = null;

    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    this.dragging = false;
    this.moved = false;
    this.startX = 0;
    this.startY = 0;
    this.lastX = 0;
    this.lastY = 0;
    this.samples = [];
    this.pinchStart = 0;
    this.pinchDist = 4.35;
    this.rotX = 0.18;
    this.rotY = -1.92;
    this.velX = 0;
    this.velY = 0;
    this.lastTickTs = 0;
    this.anim = null;
    this.applyRotation();

    if (this.interactive) this.bind();
    this.resize();
    this.running = true;
    this.paused = false;
    this.tick = this.tick.bind(this);
    requestAnimationFrame(this.tick);
  }

  // Stop the render loop while this globe cannot be seen (hidden preview, list screen),
  // so it does not keep the main thread busy and delay scrolling.
  setPaused(paused) {
    paused = !!paused;
    if (paused === this.paused) return;
    this.paused = paused;
    if (!paused && this.running) {
      this.lastTickTs = 0;
      requestAnimationFrame(this.tick);
      this.renderNow();
    }
  }

  // Country/continent and time-zone line colour, separate from the theme (which still colours highlights).
  setOutline(hex) {
    const color = new THREE.Color(hex);
    this.countryMaterial.color.copy(color);
    this.zoneMaterial.color.copy(color);
    this.outlineHex = "#" + color.getHexString();
  }

  setTheme(hex) {
    const color = new THREE.Color(hex);
    this.themeHex = "#" + color.getHexString();
    if (this.highlightedZone) {
      if (this.highlightMode === "country") this.drawCountryHighlight(this.highlightedZone);
      else this.drawZoneHighlight(this.highlightedZone);
    }
  }

  setDayLight(level) {
    this.dayUniform.value.copy(dayColour(level));
  }

  setSunLonLat(lon, lat) {
    this.sunUniform.value.copy(lonLatToVec3(lon, lat, 1));
  }

  setInstant(ms) {
    const sun = solarPosition(ms);
    this.sunUniform.value.copy(lonLatToVec3(sun.lon, sun.lat, 1));
    this.instant = ms;
  }

  applyRotation() {
    this.globe.rotation.x = this.rotX;
    this.globe.rotation.y = this.rotY;
  }

  animateToLonLat(lon, lat, durationMs = 950) {
    this.velX = 0;
    this.velY = 0;
    const targetRotY = THREE.MathUtils.degToRad(-90 - lon);
    const targetRotX = THREE.MathUtils.clamp(THREE.MathUtils.degToRad(lat), -1.2, 1.2);
    const dY = wrapAngleDelta(targetRotY - this.rotY);
    const dX = targetRotX - this.rotX;
    this.anim = {
      startRotX: this.rotX,
      startRotY: this.rotY,
      dX,
      dY,
      startTs: performance.now(),
      duration: Math.max(150, durationMs),
    };
  }

  cancelAnimation() {
    this.anim = null;
    this.velX = 0;
    this.velY = 0;
  }

  renderNow() {
    this.renderer.render(this.scene, this.camera);
  }

  resize() {
    const w = this.canvas.clientWidth || 390;
    const h = this.canvas.clientHeight || 640;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  recordSample(x, y) {
    const now = performance.now();
    this.samples.push({ x, y, t: now });
    // Keep only the last 120 ms of movement to measure release velocity accurately.
    const cutoff = now - 120;
    while (this.samples.length > 2 && this.samples[0].t < cutoff) {
      this.samples.shift();
    }
  }

  endVelocityPxPerMs() {
    if (this.samples.length < 2) return { vx: 0, vy: 0 };
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    const dt = Math.max(1, last.t - first.t);
    return {
      vx: (last.x - first.x) / dt,
      vy: (last.y - first.y) / dt,
    };
  }

  bind() {
    const el = this.canvas;
    el.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      this.cancelAnimation();
      el.setPointerCapture?.(e.pointerId);
      this.dragging = true;
      this.moved = false;
      this.startX = e.clientX;
      this.startY = e.clientY;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.samples = [];
      this.recordSample(e.clientX, e.clientY);
    });
    el.addEventListener("pointermove", (e) => {
      if (!this.dragging) return;
      e.stopPropagation();
      const dx = e.clientX - this.lastX;
      const dy = e.clientY - this.lastY;
      if (Math.abs(e.clientX - this.startX) + Math.abs(e.clientY - this.startY) > 4) this.moved = true;
      this.rotY += dx * 0.005;
      this.rotX += dy * 0.005;
      this.rotX = Math.max(-1.2, Math.min(1.2, this.rotX));
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.recordSample(e.clientX, e.clientY);
      this.applyRotation();
    });
    el.addEventListener("pointerup", (e) => {
      if (!this.dragging) return;
      e.stopPropagation();
      this.dragging = false;
      this.recordSample(e.clientX, e.clientY);
      if (!this.moved) {
        this.pick(e);
        return;
      }
      const totalDx = e.clientX - this.startX;
      const totalDy = e.clientY - this.startY;
      const { vx, vy } = this.endVelocityPxPerMs();
      // Long deliberate fast horizontal swipe right returns to the city list.
      if (
        this.onFlickBack &&
        totalDx >= 140 &&
        Math.abs(totalDx) > Math.abs(totalDy) * 1.5 &&
        vx >= 0.75 &&
        Math.abs(vx) > Math.abs(vy) * 1.5
      ) {
        this.velX = 0;
        this.velY = 0;
        this.onFlickBack();
        return;
      }
      // Short flick (or any orbit release with speed) imbues rotational inertia proportional to flick speed.
      const radPerSecY = THREE.MathUtils.clamp(vx * 5.0, -9.0, 9.0);
      const radPerSecX = THREE.MathUtils.clamp(vy * 5.0, -6.0, 6.0);
      if (Math.hypot(radPerSecX, radPerSecY) > 0.18) {
        this.velY = radPerSecY;
        this.velX = radPerSecX;
      }
    });
    el.addEventListener("pointercancel", () => {
      this.dragging = false;
      this.samples = [];
    });
    el.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        this.camera.position.z = THREE.MathUtils.clamp(this.camera.position.z + e.deltaY * 0.002, 1.16, 6.2);
      },
      { passive: false }
    );
    el.addEventListener(
      "touchstart",
      (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.cancelAnimation();
        if (e.touches.length === 2) {
          this.dragging = false;
          this.pinchStart = distance(e.touches[0], e.touches[1]);
          this.pinchDist = this.camera.position.z;
        }
      },
      { passive: false }
    );
    el.addEventListener(
      "touchmove",
      (e) => {
        e.stopPropagation();
        e.preventDefault();
        if (e.touches.length === 2 && this.pinchStart) {
          const d = distance(e.touches[0], e.touches[1]);
          this.camera.position.z = THREE.MathUtils.clamp(this.pinchDist * (this.pinchStart / d), 1.16, 6.2);
        }
      },
      { passive: false }
    );
    window.addEventListener("resize", () => this.resize());
  }

  featuresForZone(feature) {
    if (!feature) return [];
    const key = String(feature.properties?.name ?? feature.properties?.zone ?? "");
    return this.tzBoundaries.filter((item) => String(item.properties?.name ?? item.properties?.zone ?? "") === key);
  }

  drawZoneHighlight(feature) {
    const canvas = this.highlightCanvas;
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    if (!feature) return;
    const features = this.featuresForZone(feature);
    const hex = this.themeHex.replace("#", "");
    const rgb = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
    ctx.fillStyle = "rgba(" + rgb.join(", ") + ", 0.42)";
    for (const item of features.length ? features : [feature]) {
      const polys =
        item.geometry.type === "Polygon"
          ? [item.geometry.coordinates]
          : item.geometry.type === "MultiPolygon"
            ? item.geometry.coordinates
            : [];
      ctx.beginPath();
      for (const poly of polys) {
        for (const ring of poly) {
          if (!ring || ring.length < 3) continue;
          ring.forEach(([lon, lat], i) => {
            const x = ((lon + 180) / 360) * w;
            const y = ((90 - lat) / 180) * h;
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          });
          ctx.closePath();
        }
      }
      ctx.fill("evenodd");
    }
    // Pieces of one offset can be separated by a landmass that uses another
    // offset, such as Australia sitting inside GMT+9. Fill each longitude
    // column from the northernmost to the southernmost pixel of this zone so
    // the highlight carries through from north to south as one region.
    this.bridgeZoneHighlight(ctx, w, h, rgb);
    this.highlightTexture.needsUpdate = true;
  }

  bridgeZoneHighlight(ctx, w, h, rgb) {
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    let fillA = 107;
    for (let i = 3; i < d.length; i += 4) {
      if (d[i] > 0) { fillA = d[i]; break; }
    }
    const paint = (x, y) => {
      const i = (y * w + x) * 4;
      if (d[i + 3] === 0) {
        d[i] = rgb[0];
        d[i + 1] = rgb[1];
        d[i + 2] = rgb[2];
        d[i + 3] = fillA;
      }
    };
    for (let x = 0; x < w; x++) {
      let top = -1;
      let bot = -1;
      for (let y = 0; y < h; y++) {
        if (d[(y * w + x) * 4 + 3] > 0) {
          if (top < 0) top = y;
          bot = y;
        }
      }
      if (top < 0) continue;
      for (let y = top; y <= bot; y++) paint(x, y);
    }
    ctx.putImageData(img, 0, 0);
    this.joinNearbyZonePieces(ctx, w, h, rgb, fillA);
  }

  joinNearbyZonePieces(ctx, w, h, rgb, fillA) {
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    const seen = new Uint8Array(w * h);
    const comps = [];
    const stack = [];
    const filled = (x, y) => d[(y * w + x) * 4 + 3] > 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const start = y * w + x;
        if (seen[start] || !filled(x, y)) continue;
        const pixels = [];
        seen[start] = 1;
        stack.push(start);
        while (stack.length) {
          const idx = stack.pop();
          pixels.push(idx);
          const cx = idx % w;
          const cy = (idx - cx) / w;
          const neigh = [[cx - 1, cy], [cx + 1, cy], [cx, cy - 1], [cx, cy + 1]];
          for (const [nx, ny] of neigh) {
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            const nidx = ny * w + nx;
            if (seen[nidx] || !filled(nx, ny)) continue;
            seen[nidx] = 1;
            stack.push(nidx);
          }
        }
        comps.push(pixels);
      }
    }
    // Date-line splits are one region on the globe. Merge components that
    // touch opposite edges on the same row.
    const parent = comps.map((_, i) => i);
    const find = (a) => {
      while (parent[a] !== a) {
        parent[a] = parent[parent[a]];
        a = parent[a];
      }
      return a;
    };
    const owner = new Int32Array(w * h);
    owner.fill(-1);
    comps.forEach((pixels, i) => {
      for (const idx of pixels) owner[idx] = i;
    });
    for (let y = 0; y < h; y++) {
      const left = owner[y * w];
      const right = owner[y * w + (w - 1)];
      if (left >= 0 && right >= 0) {
        const a = find(left);
        const b = find(right);
        if (a !== b) parent[b] = a;
      }
    }
    const groups = new Map();
    comps.forEach((pixels, i) => {
      const r = find(i);
      if (!groups.has(r)) groups.set(r, []);
      const bucket = groups.get(r);
      for (const idx of pixels) bucket.push(idx);
    });
    const regions = [...groups.values()];
    if (regions.length < 2) return;
    const maxGap = Math.round((12 / 360) * w);
    const paint = (x, y) => {
      if (x < 0 || y < 0 || x >= w || y >= h) return;
      const i = (y * w + x) * 4;
      if (d[i + 3] === 0) {
        d[i] = rgb[0];
        d[i + 1] = rgb[1];
        d[i + 2] = rgb[2];
        d[i + 3] = fillA;
      }
    };
    const bounds = regions.map((pixels) => {
      let minX = w, maxX = 0;
      for (const idx of pixels) {
        const x = idx % w;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
      return { minX, maxX, pixels };
    });
    for (let i = 0; i < bounds.length; i++) {
      for (let j = i + 1; j < bounds.length; j++) {
        const a = bounds[i];
        const b = bounds[j];
        let gap = 0;
        let fromRight = true;
        if (b.minX > a.maxX) gap = b.minX - a.maxX;
        else if (a.minX > b.maxX) { gap = a.minX - b.maxX; fromRight = false; }
        else continue;
        if (gap <= 1 || gap > maxGap) continue;
        const left = fromRight ? a : b;
        const right = fromRight ? b : a;
        // nearest pixels on the facing edges
        let best = null;
        const leftEdge = [];
        const rightEdge = [];
        for (const idx of left.pixels) if (idx % w === left.maxX) leftEdge.push(idx);
        for (const idx of right.pixels) if (idx % w === right.minX) rightEdge.push(idx);
        for (const li of leftEdge) {
          const lx = li % w;
          const ly = (li - lx) / w;
          for (const ri of rightEdge) {
            const rx = ri % w;
            const ry = (ri - rx) / w;
            const dist = Math.abs(rx - lx) + Math.abs(ry - ly);
            if (!best || dist < best.dist) best = { dist, lx, ly, rx, ry };
          }
        }
        if (!best) continue;
        const steps = Math.max(Math.abs(best.rx - best.lx), Math.abs(best.ry - best.ly), 1);
        for (let s = 0; s <= steps; s++) {
          const x = Math.round(best.lx + (best.rx - best.lx) * (s / steps));
          const y = Math.round(best.ly + (best.ry - best.ly) * (s / steps));
          for (let oy = -2; oy <= 2; oy++) paint(x, y + oy);
        }
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  showZoneHighlight(feature) {
    this.highlightMode = "zone";
    this.highlightedZone = feature;
    this.drawZoneHighlight(feature);
    this.highlightMesh.visible = true;
    this.canvas.dataset.zoneHighlight = feature?.properties?.name ?? "";
    delete this.canvas.dataset.countryHighlight;
  }

  drawCountryHighlight(feature) {
    const canvas = this.highlightCanvas;
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    if (!feature) return;
    const hex = this.themeHex.replace("#", "");
    const rgb = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
    ctx.fillStyle = "rgba(" + rgb.join(", ") + ", 0.42)";
    const polys =
      feature.geometry.type === "Polygon"
        ? [feature.geometry.coordinates]
        : feature.geometry.type === "MultiPolygon"
          ? feature.geometry.coordinates
          : [];
    ctx.beginPath();
    for (const poly of polys) {
      for (const ring of poly) {
        if (!ring || ring.length < 3) continue;
        ring.forEach(([lon, lat], i) => {
          const x = ((lon + 180) / 360) * w;
          const y = ((90 - lat) / 180) * h;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.closePath();
      }
    }
    ctx.fill("evenodd");
    this.highlightTexture.needsUpdate = true;
  }

  showCountryHighlight(feature) {
    this.highlightMode = "country";
    this.highlightedZone = feature;
    this.drawCountryHighlight(feature);
    this.highlightMesh.visible = true;
    this.canvas.dataset.countryHighlight = feature?.properties?.NAME ?? feature?.properties?.name ?? "";
    delete this.canvas.dataset.zoneHighlight;
  }

  clearZoneHighlight() {
    this.highlightedZone = null;
    this.highlightMode = null;
    this.highlightMesh.visible = false;
    delete this.canvas.dataset.zoneHighlight;
    delete this.canvas.dataset.countryHighlight;
  }

  pick(event) {
    const rect = this.canvas.getBoundingClientRect();
    this.pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObject(this.sphere);
    if (!hits.length) {
      this.clearZoneHighlight();
      this.onPick?.(null);
      return;
    }
    const local = this.globe.worldToLocal(hits[0].point.clone());
    const { lon, lat } = vec3ToLonLat(local);
    const zone = findFeature(this.timezones, lon, lat);
    const country = findFeature(this.countries, lon, lat);
    // A tap on a country highlights only that country.
    // A tap on a time zone over the ocean highlights the whole zone,
    // including the parts that run through land and the parts over ocean.
    let boundary = null;
    if (country) {
      const sameCountry =
        this.highlightMode === "country" && this.highlightedZone === country;
      if (sameCountry) {
        this.clearZoneHighlight();
        this.onPick?.(null);
        return;
      }
      this.showCountryHighlight(country);
    } else {
      boundary = findFeature(this.tzBoundaries, lon, lat);
      const key = boundary ? String(boundary.properties?.name ?? boundary.properties?.zone ?? "") : "";
      const current = this.highlightedZone
        ? String(this.highlightedZone.properties?.name ?? this.highlightedZone.properties?.zone ?? "")
        : "";
      const sameZone = this.highlightMode === "zone" && boundary && key === current;
      if (sameZone) {
        this.clearZoneHighlight();
        this.onPick?.(null);
        return;
      }
      if (boundary) this.showZoneHighlight(boundary);
      else this.clearZoneHighlight();
    }
    this.onPick?.({ lon, lat, zone, country, ocean: !country, highlightedZone: boundary });
  }

  tick(now) {
    if (!this.running || this.paused) return;
    const ts = now || performance.now();
    const dt = this.lastTickTs ? Math.min(0.05, Math.max(0.001, (ts - this.lastTickTs) / 1000)) : 0.016;
    this.lastTickTs = ts;
    if (this.anim) {
      const t = Math.min(1, (ts - this.anim.startTs) / this.anim.duration);
      const ease = 1 - Math.pow(1 - t, 3);
      this.rotX = this.anim.startRotX + this.anim.dX * ease;
      this.rotY = this.anim.startRotY + this.anim.dY * ease;
      this.applyRotation();
      if (t >= 1) this.anim = null;
    } else if (!this.dragging && (Math.abs(this.velX) > 0.005 || Math.abs(this.velY) > 0.005)) {
      this.rotY += this.velY * dt;
      this.rotX = Math.max(-1.2, Math.min(1.2, this.rotX + this.velX * dt));
      const damping = Math.pow(0.935, dt * 60);
      this.velY *= damping;
      this.velX *= damping;
      if (Math.abs(this.velY) < 0.008) this.velY = 0;
      if (Math.abs(this.velX) < 0.008) this.velX = 0;
      this.applyRotation();
    }
    this.renderer.render(this.scene, this.camera);
    requestAnimationFrame(this.tick);
  }
}

function distance(a, b) {
  const dx = a.clientX - b.clientX;
  const dy = a.clientY - b.clientY;
  return Math.hypot(dx, dy);
}
