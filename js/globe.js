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
        positions.push(pts[i - 1].x, pts[i - 1].y, pts[i - 1].z, pts[i].x, pts[i].y, pts[i].z);
      }
    });
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  return geometry;
}

function buildTimeZoneMeridians(radius) {
  const positions = [];
  // 24 standard UTC time-zone boundaries every 15 deg (-172.5 to +172.5)
  for (let k = 0; k < 24; k += 1) {
    const lon = -172.5 + k * 15;
    let prev = null;
    for (let lat = -84; lat <= 84; lat += 3) {
      const pt = lonLatToVec3(lon, lat, radius);
      if (prev) {
        positions.push(prev.x, prev.y, prev.z, pt.x, pt.y, pt.z);
      }
      prev = pt;
    }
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
  constructor(canvas, { countries, timezones, onPick, interactive = true }) {
    this.canvas = canvas;
    this.onPick = onPick;
    this.interactive = interactive;
    this.countries = countries.features;
    this.timezones = timezones.features;
    for (const f of this.countries) f._bbox = featureBBox(f);
    for (const f of this.timezones) f._bbox = featureBBox(f);

    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, preserveDrawingBuffer: true });
    this.renderer.setClearColor(0x05070b, 1);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(38, 1, 0.1, 20);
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

    // Single consistent theme colour for continent/country outlines and time-zone meridians.
    this.countryMaterial = new THREE.LineBasicMaterial({ color: 0x1a8cff, transparent: false, opacity: 1 });
    this.countryLines = new THREE.LineSegments(
      buildLineSegments(this.countries, 1.006),
      this.countryMaterial
    );
    this.countryLines.renderOrder = 2;

    this.zoneMaterial = new THREE.LineBasicMaterial({ color: 0x1a8cff, transparent: true, opacity: 0.72 });
    this.zoneLines = new THREE.LineSegments(
      buildTimeZoneMeridians(1.004),
      this.zoneMaterial
    );
    this.zoneLines.renderOrder = 1;

    this.globe.add(this.zoneLines);
    this.globe.add(this.countryLines);

    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    this.dragging = false;
    this.moved = false;
    this.lastX = 0;
    this.lastY = 0;
    this.pinchStart = 0;
    this.pinchDist = 4.35;
    this.rotX = 0.18;
    this.rotY = -1.92;
    this.applyRotation();

    if (this.interactive) this.bind();
    this.resize();
    this.running = true;
    this.tick = this.tick.bind(this);
    requestAnimationFrame(this.tick);
  }

  setTheme(hex) {
    const color = new THREE.Color(hex);
    this.countryMaterial.color.copy(color);
    this.zoneMaterial.color.copy(color);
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

  bind() {
    const el = this.canvas;
    el.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      el.setPointerCapture(e.pointerId);
      this.dragging = true;
      this.moved = false;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
    });
    el.addEventListener("pointermove", (e) => {
      if (!this.dragging) return;
      e.stopPropagation();
      const dx = e.clientX - this.lastX;
      const dy = e.clientY - this.lastY;
      if (Math.abs(dx) + Math.abs(dy) > 3) this.moved = true;
      this.rotY += dx * 0.005;
      this.rotX += dy * 0.005;
      this.rotX = Math.max(-1.2, Math.min(1.2, this.rotX));
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.applyRotation();
    });
    el.addEventListener("pointerup", (e) => {
      e.stopPropagation();
      this.dragging = false;
      if (!this.moved) this.pick(e);
    });
    el.addEventListener("pointercancel", () => {
      this.dragging = false;
    });
    el.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        this.camera.position.z = THREE.MathUtils.clamp(this.camera.position.z + e.deltaY * 0.002, 2.4, 6.2);
      },
      { passive: false }
    );
    el.addEventListener(
      "touchstart",
      (e) => {
        e.stopPropagation();
        e.preventDefault();
        if (e.touches.length === 2) {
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
          this.camera.position.z = THREE.MathUtils.clamp(this.pinchDist * (this.pinchStart / d), 2.4, 6.2);
        }
      },
      { passive: false }
    );
    window.addEventListener("resize", () => this.resize());
  }

  pick(event) {
    const rect = this.canvas.getBoundingClientRect();
    this.pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObject(this.sphere);
    if (!hits.length) {
      this.onPick?.(null);
      return;
    }
    const local = this.globe.worldToLocal(hits[0].point.clone());
    const { lon, lat } = vec3ToLonLat(local);
    const zone = findFeature(this.timezones, lon, lat);
    const country = findFeature(this.countries, lon, lat);
    this.onPick?.({ lon, lat, zone, country });
  }

  tick() {
    if (!this.running) return;
    this.renderer.render(this.scene, this.camera);
    requestAnimationFrame(this.tick);
  }
}

function distance(a, b) {
  const dx = a.clientX - b.clientX;
  const dy = a.clientY - b.clientY;
  return Math.hypot(dx, dy);
}
