import * as THREE from "three";
import { decodeSpz } from "./spz.js";
import { FlyControls } from "./controls.js";

const SPLAT_URL = "/test_500k.spz"; // rich source; controls trim it down
const FLIP_Y = true;                // vertical flip to taste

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
if (FLIP_Y) points.scale.y = -1;
scene.add(points);

let controls;

// --- decoded full dataset (kept in memory; rebuild() filters from it) ---
let full = null; // { positions, colors, scales, opacity, dist, rnd, radius }

async function load() {
  const res = await fetch(SPLAT_URL);
  const buf = await res.arrayBuffer();
  const { numPoints, positions, colors, opacity, scales } = await decodeSpz(buf);

  // center on bounding-box midpoint so the scene center sits at the origin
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
  // deterministic per-point pseudo-random for stable density subsampling
  let seed = 123456789;
  for (let i = 0; i < numPoints; i++) {
    let dx = positions[i * 3] -= center[0];
    let dy = positions[i * 3 + 1] -= center[1];
    let dz = positions[i * 3 + 2] -= center[2];
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    dist[i] = d;
    if (d > radius) radius = d;
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    rnd[i] = seed / 0x7fffffff;
  }

  // initial look direction: face the content (non-sky) side
  let sx = 0, sz = 0, n = 0;
  for (let i = 0; i < numPoints; i++) {
    const lum = 0.299 * colors[i * 3] + 0.587 * colors[i * 3 + 1] + 0.114 * colors[i * 3 + 2];
    if (lum < 0.6) { sx += positions[i * 3]; sz += positions[i * 3 + 2]; n++; }
  }
  let dx = sx / n, dz = sz / n;
  const len = Math.hypot(dx, dz) || 1;
  dx /= len; dz /= len;

  full = { positions, colors, scales, opacity, dist, rnd, radius, numPoints };

  // camera at scene center, looking outward toward the content
  camera.position.set(0, 0, 0);
  camera.lookAt(dx, 0, dz);
  material.uniforms.uSize.value = radius * 0.004;

  controls = new FlyControls(camera, renderer.domElement, { radius });
  controls.syncFromCamera();
  syncSpeed();

  rebuild();
  loadingEl.classList.add("hidden");
  playIntro(); // ignite on first load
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

load().catch((err) => {
  console.error(err);
  loadingEl.textContent = "error: " + err.message;
});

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
