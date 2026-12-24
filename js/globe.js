import * as THREE from "../vendor/three.module.min.js";
import { solarPosition } from "./time.js";

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

function lonLatToVec3(lon, lat, radius) {
  const phi = (90 - lat) * DEG2RAD;
  const theta = (lon + 180) * DEG2RAD;
  const sinPhi = Math.sin(phi);
  return new THREE.Vector3(
    -radius * sinPhi * Math.cos(theta),
    radius * Math.cos(phi),
    radius * sinPhi * Math.sin(theta)
  );
}

function vec3ToLonLat(v) {
  const r = v.length();
  const lat = 90 - Math.acos(THREE.MathUtils.clamp(v.y / r, -1, 1)) * RAD2DEG;
  const theta = Math.atan2(v.z, -v.x) * RAD2DEG;
  const lon = ((theta - 180 + 540) % 360) - 180;
  return { lon, lat };
}

function walkRings(geometry, visit) {
  if (!geometry) return;
  const type = geometry.type;
  if (type === "Polygon") {
    const coords = geometry.coordinates;
    for (let i = 0; i < coords.length; i += 1) visit(coords[i]);
  } else if (type === "MultiPolygon") {
    const polys = geometry.coordinates;
    for (let i = 0; i < polys.length; i += 1) {
      const poly = polys[i];
      for (let j = 0; j < poly.length; j += 1) visit(poly[j]);
    }
  } else if (type === "LineString") {
    visit(geometry.coordinates);
  } else if (type === "MultiLineString") {
    const lines = geometry.coordinates;
    for (let i = 0; i < lines.length; i += 1) visit(lines[i]);
  }
}

// Long chords between two points on the sphere dip toward the centre and can sink
// below another line layer or the globe surface. Split segments so no piece spans
// more than MAX_SEGMENT_ANGLE, keeping every chord just outside its radius.
const MAX_SEGMENT_ANGLE = 1.5 * DEG2RAD;
const lineGeomCache = new WeakMap();

function pushArcScalar(ax, ay, az, bx, by, bz, radius, positions) {
  // Inputs are unit vectors.
  let dot = ax * bx + ay * by + az * bz;
  if (dot > 1) dot = 1;
  else if (dot < -1) dot = -1;
  const angle = Math.acos(dot);
  if (angle <= MAX_SEGMENT_ANGLE || angle < 1e-9) {
    positions.push(ax * radius, ay * radius, az * radius, bx * radius, by * radius, bz * radius);
    return;
  }
  const steps = Math.ceil(angle / MAX_SEGMENT_ANGLE);
  const invSin = 1 / Math.sin(angle);
  let px = ax * radius;
  let py = ay * radius;
  let pz = az * radius;
  for (let s = 1; s <= steps; s += 1) {
    let nx, ny, nz;
    if (s === steps) {
      nx = bx * radius;
      ny = by * radius;
      nz = bz * radius;
    } else {
      const t = s / steps;
      const sa = Math.sin((1 - t) * angle) * invSin;
      const sb = Math.sin(t * angle) * invSin;
      let vx = ax * sa + bx * sb;
      let vy = ay * sa + by * sb;
      let vz = az * sa + bz * sb;
      const lenSq = vx * vx + vy * vy + vz * vz;
      if (lenSq < 1e-12) {
        vx = ax; vy = ay; vz = az;
      } else {
        const inv = radius / Math.sqrt(lenSq);
        vx *= inv; vy *= inv; vz *= inv;
      }
      nx = vx; ny = vy; nz = vz;
    }
    positions.push(px, py, pz, nx, ny, nz);
    px = nx; py = ny; pz = nz;
  }
}

function buildLineSegments(features, radius) {
  let byRadius = lineGeomCache.get(features);
  if (byRadius && byRadius.has(radius)) return byRadius.get(radius);

  const positions = [];
  for (let f = 0; f < features.length; f += 1) {
    walkRings(features[f].geometry, (ring) => {
      let hasPrev = false;
      let prevLon = 0;
      let prevX = 0, prevY = 0, prevZ = 0;
      for (let i = 0; i < ring.length; i += 1) {
        const coord = ring[i];
        const lon = coord[0];
        const lat = coord[1];
        const phi = (90 - lat) * DEG2RAD;
        const theta = (lon + 180) * DEG2RAD;
        const sinPhi = Math.sin(phi);
        const ux = -sinPhi * Math.cos(theta);
        const uy = Math.cos(phi);
        const uz = sinPhi * Math.sin(theta);
        if (hasPrev && Math.abs(lon - prevLon) <= 180) {
          pushArcScalar(prevX, prevY, prevZ, ux, uy, uz, radius, positions);
        }
        prevLon = lon;
        prevX = ux; prevY = uy; prevZ = uz;
        hasPrev = true;
      }
    });
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  if (!byRadius) {
    byRadius = new Map();
    lineGeomCache.set(features, byRadius);
  }
  byRadius.set(radius, geometry);
  return geometry;
}

function featureBBox(feature) {
  let minLon = 180;
  let minLat = 90;
  let maxLon = -180;
  let maxLat = -90;
  walkRings(feature.geometry, (ring) => {
    for (let i = 0; i < ring.length; i += 1) {
      const lon = ring[i][0];
      const lat = ring[i][1];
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
  for (let p = 0; p < polys.length; p += 1) {
    const poly = polys[p];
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
  for (let i = 0; i < features.length; i += 1) {
    const feature = features[i];
    const b = feature._bbox;
    if (lon < b.minLon || lon > b.maxLon || lat < b.minLat || lat > b.maxLat) continue;
    if (pointInGeometry(lon, lat, feature.geometry)) return feature;
  }
  return null;
}

function wrapAngleDelta(delta) {
  return ((delta + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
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

function lineGeometryFromPositions(positions) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  return geometry;
}

export class GlobeView {
  constructor(canvas, { countries, timezones, tzBoundaries, onPick, onFlickBack, interactive = true, previewLines = null }) {
    this.canvas = canvas;
    this.onPick = onPick;
    this.onFlickBack = onFlickBack;
    this.interactive = interactive;
    this.countries = countries.features;
    this.timezones = timezones.features;
    this.tzBoundaries = (tzBoundaries || timezones).features;
    for (let i = 0; i < this.countries.length; i += 1) {
      if (!this.countries[i]._bbox) this.countries[i]._bbox = featureBBox(this.countries[i]);
    }
    for (let i = 0; i < this.timezones.length; i += 1) {
      if (!this.timezones[i]._bbox) this.timezones[i]._bbox = featureBBox(this.timezones[i]);
    }
    for (let i = 0; i < this.tzBoundaries.length; i += 1) {
      if (!this.tzBoundaries[i]._bbox) this.tzBoundaries[i]._bbox = featureBBox(this.tzBoundaries[i]);
    }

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

    this.countryMaterial = new THREE.LineBasicMaterial({
      color: 0x1a8cff,
      transparent: true,
      opacity: 1,
      depthTest: true,
      depthWrite: false,
    });
    this.countryLines = new THREE.LineSegments(
      previewLines ? lineGeometryFromPositions(previewLines.country) : buildLineSegments(this.countries, 1.006),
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
      previewLines ? lineGeometryFromPositions(previewLines.zone) : buildLineSegments(this.tzBoundaries, 1.0045),
      this.zoneMaterial
    );
    this.zoneLines.renderOrder = 1;

    this.globe.add(this.zoneLines);
    this.globe.add(this.countryLines);

    this.themeHex = "#1a8cff";
    // Colour of the tapped country / time-zone fill. null = follow the theme colour (original behaviour).
    this.highlightHex = null;
    this.highlightedZone = null;
    this.highlightMode = null;

    // Only interactive globe needs the highlight overlay canvas and mesh.
    if (this.interactive) {
      this.highlightCanvas = document.createElement("canvas");
      this.highlightCanvas.width = 2048;
      this.highlightCanvas.height = 1024;
      this.highlightTexture = new THREE.CanvasTexture(this.highlightCanvas);
      this.highlightTexture.colorSpace = THREE.SRGBColorSpace;
      this.highlightTexture.anisotropy = Math.min(4, this.renderer.capabilities.getMaxAnisotropy?.() || 1);
      this.highlightMaterial = new THREE.MeshBasicMaterial({
        map: this.highlightTexture,
        transparent: true,
        depthTest: true,
        depthWrite: false,
      });
      this.highlightMesh = new THREE.Mesh(new THREE.SphereGeometry(1.002, 96, 48), this.highlightMaterial);
      this.highlightMesh.renderOrder = 0.5;
      this.highlightMesh.visible = false;
      this.globe.add(this.highlightMesh);
    } else {
      this.highlightCanvas = null;
      this.highlightTexture = null;
      this.highlightMaterial = null;
      this.highlightMesh = null;
    }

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
    this.running = true;
    this.paused = false;
    this.rafId = null;
    this.tick = this.tick.bind(this);

    this.applyRotation();
    if (this.interactive) this.bind();
    this.resize();
    this.requestRender();
  }

  requestRender() {
    if (!this.running || this.paused) return;
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(this.tick);
  }

  setPaused(paused) {
    paused = !!paused;
    if (paused === this.paused) return;
    this.paused = paused;
    if (paused) {
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      return;
    }
    if (this.running) {
      this.lastTickTs = 0;
      this.renderNow();
      if (this.anim || Math.abs(this.velX) > 0.005 || Math.abs(this.velY) > 0.005) {
        this.requestRender();
      }
    }
  }

  setOutline(hex) {
    const color = new THREE.Color(hex);
    this.countryMaterial.color.copy(color);
    this.zoneMaterial.color.copy(color);
    this.outlineHex = "#" + color.getHexString();
    this.requestRender();
  }

  setTheme(hex) {
    const color = new THREE.Color(hex);
    this.themeHex = "#" + color.getHexString();
    if (this.highlightedZone && this.highlightCanvas) {
      if (this.highlightMode === "country") this.drawCountryHighlight(this.highlightedZone);
      else this.drawZoneHighlight(this.highlightedZone);
    }
    this.requestRender();
  }

  setHighlightColour(hex) {
    this.highlightHex = hex ? "#" + new THREE.Color(hex).getHexString() : null;
    if (this.highlightedZone && this.highlightCanvas) {
      if (this.highlightMode === "country") this.drawCountryHighlight(this.highlightedZone);
      else this.drawZoneHighlight(this.highlightedZone);
    }
    this.requestRender();
  }

  setDayLight(level) {
    this.dayUniform.value.copy(dayColour(level));
    this.requestRender();
  }

  setSunLonLat(lon, lat) {
    this.sunUniform.value.copy(lonLatToVec3(lon, lat, 1));
    this.requestRender();
  }

  setInstant(ms) {
    const sun = solarPosition(ms);
    this.sunUniform.value.copy(lonLatToVec3(sun.lon, sun.lat, 1));
    this.instant = ms;
    this.requestRender();
  }

  applyRotation() {
    this.globe.rotation.x = this.rotX;
    this.globe.rotation.y = this.rotY;
  }

  animateToLonLat(lon, lat, durationMs = 950) {
    this.velX = 0;
    this.velY = 0;
    const targetRotY = (-90 - lon) * DEG2RAD;
    const targetRotX = THREE.MathUtils.clamp(lat * DEG2RAD, -1.2, 1.2);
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
    this.lastTickTs = 0;
    this.requestRender();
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
    this.requestRender();
  }

  recordSample(x, y) {
    const now = performance.now();
    this.samples.push({ x, y, t: now });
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
      this.requestRender();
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
      const radPerSecY = THREE.MathUtils.clamp(vx * 5.0, -9.0, 9.0);
      const radPerSecX = THREE.MathUtils.clamp(vy * 5.0, -6.0, 6.0);
      if (Math.hypot(radPerSecX, radPerSecY) > 0.18) {
        this.velY = radPerSecY;
        this.velX = radPerSecX;
        this.lastTickTs = 0;
        this.requestRender();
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
        this.requestRender();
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
          this.requestRender();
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
    if (!this.highlightCanvas) return;
    const canvas = this.highlightCanvas;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    if (!feature) return;
    const features = this.featuresForZone(feature);
    const hex = (this.highlightHex || this.themeHex).replace("#", "");
    const rgb = [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ];
    ctx.fillStyle = "rgba(" + rgb[0] + ", " + rgb[1] + ", " + rgb[2] + ", 0.42)";
    let minX = w, maxX = 0, minY = h, maxY = 0;
    const list = features.length ? features : [feature];
    for (let f = 0; f < list.length; f += 1) {
      const item = list[f];
      const polys =
        item.geometry.type === "Polygon"
          ? [item.geometry.coordinates]
          : item.geometry.type === "MultiPolygon"
            ? item.geometry.coordinates
            : [];
      ctx.beginPath();
      for (let p = 0; p < polys.length; p += 1) {
        const poly = polys[p];
        for (let r = 0; r < poly.length; r += 1) {
          const ring = poly[r];
          if (!ring || ring.length < 3) continue;
          for (let i = 0; i < ring.length; i += 1) {
            const x = ((ring[i][0] + 180) / 360) * w;
            const y = ((90 - ring[i][1]) / 180) * h;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.closePath();
        }
      }
      ctx.fill("evenodd");
    }
    this.bridgeAndJoinZoneHighlight(ctx, w, h, rgb, minX, maxX, minY, maxY);
    this.highlightTexture.needsUpdate = true;
  }

  bridgeAndJoinZoneHighlight(ctx, w, h, rgb, rawMinX, rawMaxX, rawMinY, rawMaxY) {
    const x0 = Math.max(0, Math.floor(rawMinX) - 1);
    const x1 = Math.min(w - 1, Math.ceil(rawMaxX) + 1);
    const y0 = Math.max(0, Math.floor(rawMinY) - 1);
    const y1 = Math.min(h - 1, Math.ceil(rawMaxY) + 1);
    if (x1 < x0 || y1 < y0) return;

    const bw = x1 - x0 + 1;
    const bh = y1 - y0 + 1;
    const img = ctx.getImageData(x0, y0, bw, bh);
    const d = img.data;
    const r0 = rgb[0], g0 = rgb[1], b0 = rgb[2];

    let fillA = 107;
    for (let i = 3; i < d.length; i += 4) {
      if (d[i] > 0) { fillA = d[i]; break; }
    }

    // Pass 1: Vertical north-to-south bridge within each longitude column.
    for (let x = 0; x < bw; x += 1) {
      let top = -1;
      let bot = -1;
      for (let y = 0; y < bh; y += 1) {
        if (d[(y * bw + x) * 4 + 3] > 0) {
          if (top < 0) top = y;
          bot = y;
        }
      }
      if (top < 0) continue;
      for (let y = top; y <= bot; y += 1) {
        const i = (y * bw + x) * 4;
        if (d[i + 3] === 0) {
          d[i] = r0; d[i + 1] = g0; d[i + 2] = b0; d[i + 3] = fillA;
        }
      }
    }

    // Pass 2: Connected components within the bounding box only (flat typed arrays).
    const size = bw * bh;
    const owner = new Int32Array(size);
    owner.fill(-1);
    const stack = new Int32Array(size);
    const compRanges = []; // { minX, maxX, pixels: number[] }
    let compCount = 0;

    for (let y = 0; y < bh; y += 1) {
      const rowOff = y * bw;
      for (let x = 0; x < bw; x += 1) {
        const start = rowOff + x;
        if (owner[start] >= 0 || d[start * 4 + 3] === 0) continue;
        const cid = compCount++;
        owner[start] = cid;
        let sp = 0;
        stack[sp++] = start;
        let cMinX = x, cMaxX = x;
        const pixels = [];
        while (sp > 0) {
          const idx = stack[--sp];
          pixels.push(idx);
          const cx = idx % bw;
          const cy = (idx - cx) / bw;
          if (cx < cMinX) cMinX = cx;
          if (cx > cMaxX) cMaxX = cx;
          if (cx > 0) {
            const n = idx - 1;
            if (owner[n] < 0 && d[n * 4 + 3] > 0) { owner[n] = cid; stack[sp++] = n; }
          }
          if (cx + 1 < bw) {
            const n = idx + 1;
            if (owner[n] < 0 && d[n * 4 + 3] > 0) { owner[n] = cid; stack[sp++] = n; }
          }
          if (cy > 0) {
            const n = idx - bw;
            if (owner[n] < 0 && d[n * 4 + 3] > 0) { owner[n] = cid; stack[sp++] = n; }
          }
          if (cy + 1 < bh) {
            const n = idx + bw;
            if (owner[n] < 0 && d[n * 4 + 3] > 0) { owner[n] = cid; stack[sp++] = n; }
          }
        }
        compRanges.push({ minX: cMinX, maxX: cMaxX, pixels });
      }
    }

    if (compCount >= 2) {
      const parent = new Int32Array(compCount);
      for (let i = 0; i < compCount; i += 1) parent[i] = i;
      const find = (a) => {
        while (parent[a] !== a) {
          parent[a] = parent[parent[a]];
          a = parent[a];
        }
        return a;
      };
      // Date-line splits touch x=0 and x=w-1 on the full canvas.
      if (x0 === 0 && x1 === w - 1) {
        for (let y = 0; y < bh; y += 1) {
          const left = owner[y * bw];
          const right = owner[y * bw + (bw - 1)];
          if (left >= 0 && right >= 0) {
            const a = find(left);
            const b = find(right);
            if (a !== b) parent[b] = a;
          }
        }
      }
      const groups = new Map();
      for (let i = 0; i < compCount; i += 1) {
        const r = find(i);
        let g = groups.get(r);
        if (!g) {
          g = { minX: compRanges[i].minX, maxX: compRanges[i].maxX, pixels: compRanges[i].pixels };
          groups.set(r, g);
        } else {
          if (compRanges[i].minX < g.minX) g.minX = compRanges[i].minX;
          if (compRanges[i].maxX > g.maxX) g.maxX = compRanges[i].maxX;
          const p = compRanges[i].pixels;
          for (let k = 0; k < p.length; k += 1) g.pixels.push(p[k]);
        }
      }
      const bounds = [...groups.values()];
      if (bounds.length >= 2) {
        const maxGap = Math.round((12 / 360) * w);
        for (let i = 0; i < bounds.length; i += 1) {
          for (let j = i + 1; j < bounds.length; j += 1) {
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
            let best = null;
            const leftEdge = [];
            const rightEdge = [];
            for (let k = 0; k < left.pixels.length; k += 1) {
              const idx = left.pixels[k];
              if (idx % bw === left.maxX) leftEdge.push(idx);
            }
            for (let k = 0; k < right.pixels.length; k += 1) {
              const idx = right.pixels[k];
              if (idx % bw === right.minX) rightEdge.push(idx);
            }
            for (let li = 0; li < leftEdge.length; li += 1) {
              const lidx = leftEdge[li];
              const lx = lidx % bw;
              const ly = (lidx - lx) / bw;
              for (let ri = 0; ri < rightEdge.length; ri += 1) {
                const ridx = rightEdge[ri];
                const rx = ridx % bw;
                const ry = (ridx - rx) / bw;
                const dist = Math.abs(rx - lx) + Math.abs(ry - ly);
                if (!best || dist < best.dist) best = { dist, lx, ly, rx, ry };
              }
            }
            if (!best) continue;
            const steps = Math.max(Math.abs(best.rx - best.lx), Math.abs(best.ry - best.ly), 1);
            for (let s = 0; s <= steps; s += 1) {
              const px = Math.round(best.lx + (best.rx - best.lx) * (s / steps));
              const py = Math.round(best.ly + (best.ry - best.ly) * (s / steps));
              for (let oy = -2; oy <= 2; oy += 1) {
                const yy = py + oy;
                if (px < 0 || yy < 0 || px >= bw || yy >= bh) continue;
                const pi = (yy * bw + px) * 4;
                if (d[pi + 3] === 0) {
                  d[pi] = r0; d[pi + 1] = g0; d[pi + 2] = b0; d[pi + 3] = fillA;
                }
              }
            }
          }
        }
      }
    }

    ctx.putImageData(img, x0, y0);
  }

  showZoneHighlight(feature) {
    if (!this.highlightMesh) return;
    this.highlightMode = "zone";
    this.highlightedZone = feature;
    this.drawZoneHighlight(feature);
    this.highlightMesh.visible = true;
    this.canvas.dataset.zoneHighlight = feature?.properties?.name ?? "";
    delete this.canvas.dataset.countryHighlight;
    this.requestRender();
  }

  drawCountryHighlight(feature) {
    if (!this.highlightCanvas) return;
    const canvas = this.highlightCanvas;
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    if (!feature) return;
    const hex = (this.highlightHex || this.themeHex).replace("#", "");
    const rgb = [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ];
    ctx.fillStyle = "rgba(" + rgb[0] + ", " + rgb[1] + ", " + rgb[2] + ", 0.42)";
    const polys =
      feature.geometry.type === "Polygon"
        ? [feature.geometry.coordinates]
        : feature.geometry.type === "MultiPolygon"
          ? feature.geometry.coordinates
          : [];
    ctx.beginPath();
    for (let p = 0; p < polys.length; p += 1) {
      const poly = polys[p];
      for (let r = 0; r < poly.length; r += 1) {
        const ring = poly[r];
        if (!ring || ring.length < 3) continue;
        for (let i = 0; i < ring.length; i += 1) {
          const x = ((ring[i][0] + 180) / 360) * w;
          const y = ((90 - ring[i][1]) / 180) * h;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();
      }
    }
    ctx.fill("evenodd");
    this.highlightTexture.needsUpdate = true;
  }

  showCountryHighlight(feature) {
    if (!this.highlightMesh) return;
    this.highlightMode = "country";
    this.highlightedZone = feature;
    this.drawCountryHighlight(feature);
    this.highlightMesh.visible = true;
    this.canvas.dataset.countryHighlight = feature?.properties?.NAME ?? feature?.properties?.name ?? "";
    delete this.canvas.dataset.zoneHighlight;
    this.requestRender();
  }

  clearZoneHighlight() {
    this.highlightedZone = null;
    this.highlightMode = null;
    if (this.highlightMesh) this.highlightMesh.visible = false;
    delete this.canvas.dataset.zoneHighlight;
    delete this.canvas.dataset.countryHighlight;
    this.requestRender();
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
    this.rafId = null;
    if (!this.running || this.paused) return;
    const ts = now || performance.now();
    const dt = this.lastTickTs ? Math.min(0.05, Math.max(0.001, (ts - this.lastTickTs) / 1000)) : 0.016;
    this.lastTickTs = ts;
    let keepGoing = false;
    if (this.anim) {
      const t = Math.min(1, (ts - this.anim.startTs) / this.anim.duration);
      const ease = 1 - Math.pow(1 - t, 3);
      this.rotX = this.anim.startRotX + this.anim.dX * ease;
      this.rotY = this.anim.startRotY + this.anim.dY * ease;
      this.applyRotation();
      if (t >= 1) this.anim = null;
      else keepGoing = true;
    } else if (!this.dragging && (Math.abs(this.velX) > 0.005 || Math.abs(this.velY) > 0.005)) {
      this.rotY += this.velY * dt;
      this.rotX = Math.max(-1.2, Math.min(1.2, this.rotX + this.velX * dt));
      const damping = Math.pow(0.935, dt * 60);
      this.velY *= damping;
      this.velX *= damping;
      if (Math.abs(this.velY) < 0.008) this.velY = 0;
      if (Math.abs(this.velX) < 0.008) this.velX = 0;
      this.applyRotation();
      keepGoing = Math.abs(this.velX) > 0.005 || Math.abs(this.velY) > 0.005;
    }
    this.renderer.render(this.scene, this.camera);
    if (keepGoing) {
      this.rafId = requestAnimationFrame(this.tick);
    } else {
      this.lastTickTs = 0;
    }
  }
}

function distance(a, b) {
  const dx = a.clientX - b.clientX;
  const dy = a.clientY - b.clientY;
  return Math.hypot(dx, dy);
}
