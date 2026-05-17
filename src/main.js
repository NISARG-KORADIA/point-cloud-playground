import * as THREE from "three";
import { PLYLoader } from "three/addons/loaders/PLYLoader.js";
import { decodeSpz } from "./spz.js";
import { FlyControls } from "./controls.js";

// Selectable point-cloud sources.
//  type     'spz' (World Labs splat) | 'ply' (geometry scan)
//  framing  'scene' (view from inside a 360 world) | 'object' (orbit a model)
//  flipY    flip vertically to sit upright
const SOURCES = {
  marble: { url: "/test_500k.spz", type: "spz", framing: "scene", flipY: true, label: "Marble world" },
  lucy:   { url: "/lucy.ply",      type: "ply", framing: "object", flipY: false, label: "Lucy statue" },
};
let currentSource = "lucy";

const app = document.getElementById("app");
const statsEl = document.getElementById("stats");
const loadingEl = document.getElementById("loading");

// --- renderer / scene / camera ---
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
app.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x000000);

const camera = new THREE.PerspectiveCamera(
  68, window.innerWidth / window.innerHeight, 0.001, 5000
);

// --- point/splat shader: one material, toggled by uSplat ---
const material = new THREE.ShaderMaterial({
  uniforms: {
    uSize: { value: 1.0 },   // world-space base size
    uScale: { value: window.innerHeight / 2 }, // px attenuation factor
    uSplat: { value: 0 },    // 0 = hard dot, 1 = soft splat
    uOpacity: { value: 0.9 },
    uIntro: { value: 1.0 },  // 0..1 ignite-in progress (1 = fully shown)
  },
  vertexShader: /* glsl */ `
    attribute vec3 aColor;
    attribute float aSize;
    attribute float aRand;   // per-particle 0..1 for staggered ignite
    uniform float uSize;
    uniform float uScale;
    uniform float uSplat;
    uniform float uIntro;
    varying vec3 vColor;
    varying float vIgnite;   // local 0..1 appearance progress
    void main() {
      vColor = aColor;

      // staggered per-particle progress: each lights up at its own time
      float spread = 0.6;
      float lt = clamp((uIntro - aRand * spread) / (1.0 - spread), 0.0, 1.0);
      vIgnite = lt;
      float appear = smoothstep(0.0, 1.0, lt);

      vec4 mv = modelViewMatrix * vec4(position, 1.0);
      float sizeFactor = mix(1.0, 0.4 + aSize * 3.0, uSplat);
      float ps = clamp(uSize * sizeFactor * (uScale / -mv.z), 0.5, 42.0);
      gl_PointSize = ps * appear; // grows from 0 as it ignites
      gl_Position = projectionMatrix * mv;
    }
  `,
  fragmentShader: /* glsl */ `
    uniform float uSplat;
    uniform float uOpacity;
    varying vec3 vColor;
    varying float vIgnite;
    void main() {
      vec2 d = gl_PointCoord - vec2(0.5);
      float r2 = dot(d, d) * 4.0;          // 0 center .. 1 edge

      // ignite: white-hot flash at birth, settling into the real color
      float flash = 1.0 - smoothstep(0.0, 0.55, vIgnite);
      vec3 c = vColor + vec3(flash) * 0.85;
      float introA = clamp(vIgnite * 4.0, 0.0, 1.0);

      if (uSplat > 0.5) {
        float a = exp(-r2 * 3.0) * uOpacity * introA; // soft gaussian falloff
        if (a < 0.02) discard;
        gl_FragColor = vec4(c, a);
      } else {
        if (r2 > 1.0) discard;              // round hard dot
        gl_FragColor = vec4(c, introA);
      }
    }
  `,
  transparent: false,
  depthWrite: true,
});

const geom = new THREE.BufferGeometry();
const points = new THREE.Points(geom, material);
scene.add(points);

let controls;

// --- decoded full dataset (kept in memory; rebuild() filters from it) ---
let full = null; // { positions, colors, scales, opacity, dist, rnd, radius }

// Decode a source into flat arrays: positions, colors (or null), opacity, scales.
async function decodeSource(src) {
  const buf = await (await fetch(src.url)).arrayBuffer();
  if (src.type === "spz") {
    const { numPoints, positions, colors, opacity, scales } = await decodeSpz(buf);
    return { numPoints, positions, colors, opacity, scales };
  }
  // PLY: geometry scan, positions only (we colorize by height below)
  const g = new PLYLoader().parse(buf);
  const positions = g.attributes.position.array; // Float32Array
  const numPoints = positions.length / 3;
  const colors = g.attributes.color ? g.attributes.color.array : null;
  return { numPoints, positions, colors, opacity: null, scales: null };
}

async function load(key) {
  currentSource = key;
  const src = SOURCES[key];
  loadingEl.textContent = "loading " + src.label + "…";
  loadingEl.classList.remove("hidden");

  let { numPoints, positions, colors, opacity, scales } = await decodeSource(src);
  positions = new Float32Array(positions); // own a mutable copy (we recenter in place)

  // center on bounding-box midpoint so the model center sits at the origin
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < numPoints; i++) {
    for (let c = 0; c < 3; c++) {
      const v = positions[i * 3 + c];
      if (v < lo[c]) lo[c] = v;
      if (v > hi[c]) hi[c] = v;
    }
  }
  const center = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  let radius = 0;
  const dist = new Float32Array(numPoints);
  const rnd = new Float32Array(numPoints);
  let seed = 123456789;
  for (let i = 0; i < numPoints; i++) {
    const dx = positions[i * 3] -= center[0];
    const dy = positions[i * 3 + 1] -= center[1];
    const dz = positions[i * 3 + 2] -= center[2];
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    dist[i] = d;
    if (d > radius) radius = d;
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    rnd[i] = seed / 0x7fffffff;
  }

  // fill in anything the source didn't provide
  if (!opacity) { opacity = new Float32Array(numPoints).fill(1); }
  if (!scales) { scales = new Float32Array(numPoints).fill(0.5); }
  if (!colors) { colors = colorizeByHeight(positions, numPoints, hi[1] - lo[1]); }

  full = { positions, colors, scales, opacity, dist, rnd, radius, numPoints };

  if (points) points.scale.y = src.flipY ? -1 : 1;
  material.uniforms.uSize.value = radius * 0.004;

  if (src.framing === "scene") {
    // 360 world: stand at the center, look toward the content (non-sky) side
    let sx = 0, sz = 0, n = 0;
    for (let i = 0; i < numPoints; i++) {
      const lum = 0.299 * colors[i * 3] + 0.587 * colors[i * 3 + 1] + 0.114 * colors[i * 3 + 2];
      if (lum < 0.6) { sx += positions[i * 3]; sz += positions[i * 3 + 2]; n++; }
    }
    const l = Math.hypot(sx, sz) || 1;
    camera.position.set(0, 0, 0);
    camera.lookAt(sx / l, 0, sz / l);
  } else {
    // compact model: orbit it from outside
    camera.position.set(radius * 1.5, radius * 0.25, radius * 1.9);
    camera.lookAt(0, 0, 0);
  }

  controls = new FlyControls(camera, renderer.domElement, { radius });
  controls.syncFromCamera();
  syncSpeed();

  rebuild();
  loadingEl.classList.add("hidden");
  playIntro(); // ignite on load
}

// Geometry-only clouds get a pleasant vertical gradient so they read well.
function colorizeByHeight(positions, numPoints, height) {
  const colors = new Float32Array(numPoints * 3);
  const stops = [
    [0.10, 0.18, 0.45], // low  - deep blue
    [0.55, 0.20, 0.62], // mid  - magenta
    [0.98, 0.78, 0.30], // high - warm gold
  ];
  const half = height / 2 || 1;
  for (let i = 0; i < numPoints; i++) {
    const t = Math.min(1, Math.max(0, (positions[i * 3 + 1] + half) / (2 * half)));
    const seg = t < 0.5 ? 0 : 1;
    const lt = t < 0.5 ? t / 0.5 : (t - 0.5) / 0.5;
    const a = stops[seg], b = stops[seg + 1];
    colors[i * 3] = a[0] + (b[0] - a[0]) * lt;
    colors[i * 3 + 1] = a[1] + (b[1] - a[1]) * lt;
    colors[i * 3 + 2] = a[2] + (b[2] - a[2]) * lt;
  }
  return colors;
}

// rebuild geometry from the full dataset using current UI filter settings
function rebuild() {
  if (!full) return;
  const { positions, colors, scales, opacity, dist, rnd, radius, numPoints } = full;
  const densityFrac = +ui.density.value / 100;
  const maxDist = (+ui.dist.value / 100) * radius;
  const opacityCut = 0.15;

  // count survivors first
  let keep = 0;
  for (let i = 0; i < numPoints; i++) {
    if (rnd[i] < densityFrac && dist[i] <= maxDist && opacity[i] >= opacityCut) keep++;
  }

  const pos = new Float32Array(keep * 3);
  const col = new Float32Array(keep * 3);
  const sz = new Float32Array(keep);
  const rand = new Float32Array(keep); // per-particle ignite stagger
  let k = 0;
  for (let i = 0; i < numPoints; i++) {
    if (!(rnd[i] < densityFrac && dist[i] <= maxDist && opacity[i] >= opacityCut)) continue;
    pos[k * 3] = positions[i * 3];
    pos[k * 3 + 1] = positions[i * 3 + 1];
    pos[k * 3 + 2] = positions[i * 3 + 2];
    col[k * 3] = colors[i * 3];
    col[k * 3 + 1] = colors[i * 3 + 1];
    col[k * 3 + 2] = colors[i * 3 + 2];
    sz[k] = scales[i];
    rand[k] = rnd[i];
    k++;
  }

  geom.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geom.setAttribute("aColor", new THREE.BufferAttribute(col, 3));
  geom.setAttribute("aSize", new THREE.BufferAttribute(sz, 1));
  geom.setAttribute("aRand", new THREE.BufferAttribute(rand, 1));
  geom.computeBoundingSphere();
  statsEl.textContent = `${keep.toLocaleString()} / ${numPoints.toLocaleString()} points`;
}

// --- UI wiring ---
const ui = {
  source: document.getElementById("source"),
  splat: document.getElementById("splat"),
  density: document.getElementById("density"),
  dist: document.getElementById("dist"),
  size: document.getElementById("size"),
  speed: document.getElementById("speed"),
};

function applySplatMode() {
  const on = ui.splat.checked;
  material.uniforms.uSplat.value = on ? 1 : 0;
  material.transparent = on;
  material.depthWrite = !on;
  material.needsUpdate = true;
}
function syncSize() {
  const mult = +ui.size.value / 10;
  document.getElementById("sizeVal").textContent = mult.toFixed(1) + "×";
  if (full) material.uniforms.uSize.value = full.radius * 0.004 * mult;
}
function syncSpeed() {
  const mult = +ui.speed.value / 10;
  document.getElementById("speedVal").textContent = mult.toFixed(1) + "×";
  controls?.setSpeed(mult);
}

ui.splat.addEventListener("change", applySplatMode);
ui.density.addEventListener("input", () => {
  document.getElementById("densityVal").textContent = ui.density.value + "%";
  rebuild();
});
ui.dist.addEventListener("input", () => {
  document.getElementById("distVal").textContent = ui.dist.value + "%";
  rebuild();
});
ui.size.addEventListener("input", syncSize);
ui.speed.addEventListener("input", syncSpeed);
document.getElementById("animate").addEventListener("click", playIntro);

// --- ignite intro animation ---
const INTRO_MS = 2600;
let introStart = -1;
function playIntro() {
  introStart = performance.now();
}

ui.source.addEventListener("change", () => {
  load(ui.source.value).catch(onLoadError);
});

function onLoadError(err) {
  console.error(err);
  loadingEl.classList.remove("hidden");
  loadingEl.textContent = "error: " + err.message;
}

load(currentSource).catch(onLoadError);

// --- resize + render loop ---
addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  material.uniforms.uScale.value = window.innerHeight / 2;
});

// easeOutCubic for a snappy-then-settling ignite
const easeOut = (t) => 1 - Math.pow(1 - t, 3);

renderer.setAnimationLoop(() => {
  if (introStart >= 0) {
    const t = (performance.now() - introStart) / INTRO_MS;
    if (t >= 1) { material.uniforms.uIntro.value = 1; introStart = -1; }
    else material.uniforms.uIntro.value = easeOut(Math.max(0, t));
  }
  controls?.update();
  renderer.render(scene, camera);
});
