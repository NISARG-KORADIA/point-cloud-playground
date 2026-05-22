import * as THREE from "three";
import { PLYLoader } from "three/addons/loaders/PLYLoader.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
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

// --- bloom post-processing (the glow on the streaks) ---
const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(
  new THREE.Vector2(window.innerWidth, window.innerHeight),
  0.6,  // strength
  0.6,  // radius
  0.28  // threshold
);
composer.addPass(bloom);
composer.setSize(window.innerWidth, window.innerHeight);

// --- point/splat shader: one material, toggled by uSplat ---
const material = new THREE.ShaderMaterial({
  uniforms: {
    uSize: { value: 1.0 },   // world-space base size
    uScale: { value: window.innerHeight / 2 }, // px attenuation factor
    uSplat: { value: 0 },    // 0 = hard dot, 1 = soft splat
    uOpacity: { value: 0.9 },
    uIntro: { value: 1.0 },  // 0..1 ignite-in progress (1 = fully shown)
    uStretch: { value: 26.0 }, // velocity -> screen streak length
    uOffsetScale: { value: 1.0 }, // how far particles travel in
  },
  vertexShader: /* glsl */ `
    attribute vec3 aColor;
    attribute float aSize;
    attribute float aRand;   // per-particle 0..1 for staggered ignite
    attribute vec3 aOffset;  // stream-in start displacement
    uniform float uSize;
    uniform float uScale;
    uniform float uSplat;
    uniform float uIntro;
    uniform float uStretch;
    uniform float uOffsetScale;
    varying vec3 vColor;
    varying float vIgnite;   // local 0..1 appearance progress
    varying vec2 vDir;       // screen-space streak direction
    varying float vStretch;  // 0..1 streak amount this frame
    void main() {
      vColor = aColor;

      // staggered per-particle progress: each lights up at its own time
      float spread = 0.6;
      float lt = clamp((uIntro - aRand * spread) / (1.0 - spread), 0.0, 1.0);
      vIgnite = lt;
      float appear = smoothstep(0.0, 1.0, lt);

      // position streams in from its offset toward the final position
      vec3 off = aOffset * uOffsetScale;
      vec3 wpos = position + off * (1.0 - appear);
      vec4 mv = modelViewMatrix * vec4(wpos, 1.0);
      vec4 clip = projectionMatrix * mv;

      // velocity peaks mid-transition (bump), zero at start/end
      float bump = appear * (1.0 - appear) * 4.0;
      vec3 wvel = -off * bump;
      vec4 clip2 = projectionMatrix * modelViewMatrix * vec4(wpos + wvel, 1.0);
      vec2 sv = clip2.xy / clip2.w - clip.xy / clip.w;
      float slen = length(sv);
      vDir = slen > 1e-5 ? sv / slen : vec2(0.0, 1.0);
      vStretch = clamp(slen * uStretch, 0.0, 0.92);

      float sizeFactor = mix(1.0, 0.4 + aSize * 3.0, uSplat);
      // streaking particles keep size even before fully appeared, so streaks read
      float sizeAppear = max(appear, vStretch * 0.35);
      float ps = clamp(uSize * sizeFactor * (uScale / -mv.z), 0.5, 50.0) * sizeAppear;
      gl_PointSize = ps * (1.0 + vStretch * 7.0); // grow to contain the streak
      gl_Position = clip;
    }
  `,
  fragmentShader: /* glsl */ `
    uniform float uSplat;
    uniform float uOpacity;
    varying vec3 vColor;
    varying float vIgnite;
    varying vec2 vDir;
    varying float vStretch;
    void main() {
      vec2 p = gl_PointCoord - vec2(0.5);
      // elongate the sprite along the velocity direction into a streak
      vec2 prp = vec2(-vDir.y, vDir.x);
      float along = dot(p, vDir);
      float perp = dot(p, prp);
      float w = mix(1.0, 13.0, vStretch);      // perpendicular tightening (thin streaks)
      float rr = along * along + (perp * w) * (perp * w);
      float r2 = rr * 4.0;

      // ignite: white-hot flash at birth + glow while streaking fast
      float flash = 1.0 - smoothstep(0.0, 0.55, vIgnite);
      vec3 c = vColor + vec3(0.9) * (flash * 0.35 + vStretch * 1.0);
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

// Decode a raw buffer (by type) into flat arrays: positions, colors|null, opacity|null, scales|null.
async function decodeBuffer(buf, type) {
  if (type === "spz") {
    const { numPoints, positions, colors, opacity, scales } = await decodeSpz(buf);
    return { numPoints, positions, colors, opacity, scales };
  }
  // PLY: geometry scan, positions (+ color if present); else colorized by height
  const g = new PLYLoader().parse(buf);
  const positions = g.attributes.position.array;
  return {
    numPoints: positions.length / 3,
    positions,
    colors: g.attributes.color ? g.attributes.color.array : null,
    opacity: null,
    scales: null,
  };
}

async function load(key) {
  currentSource = key;
  const src = SOURCES[key];
  loadingEl.textContent = "loading " + src.label + "…";
  loadingEl.classList.remove("hidden");
  const buf = await (await fetch(src.url)).arrayBuffer();
  const decoded = await decodeBuffer(buf, src.type);
  buildFromDecoded(decoded, src);
}

// Open a user-supplied local file (.ply or .spz).
async function loadFile(file) {
  const ext = file.name.split(".").pop().toLowerCase();
  if (ext !== "ply" && ext !== "spz") {
    onLoadError(new Error("Unsupported file: ." + ext + " (use .ply or .spz)"));
    return;
  }
  loadingEl.textContent = "loading " + file.name + "…";
  loadingEl.classList.remove("hidden");
  try {
    const decoded = await decodeBuffer(await file.arrayBuffer(), ext);
    buildFromDecoded(decoded, {
      type: ext,
      framing: ext === "spz" ? "scene" : "object",
      flipY: ext === "spz",
      label: file.name,
    });
    addLocalOption(file.name);
  } catch (err) {
    onLoadError(err);
  }
}

function buildFromDecoded({ numPoints, positions: rawPos, colors, opacity, scales }, src) {
  let positions = new Float32Array(rawPos); // own a mutable copy (we recenter in place)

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
  const off = new Float32Array(keep * 3); // stream-in start displacement
  const hash = (x) => { const s = Math.sin(x) * 43758.5453; return s - Math.floor(s); };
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
    // particles stream down from above with some lateral spread -> vertical streaks
    off[k * 3] = (hash(i * 1.1) - 0.5) * radius * 0.7;
    off[k * 3 + 1] = radius * (0.7 + hash(i * 2.3) * 1.6);
    off[k * 3 + 2] = (hash(i * 3.7) - 0.5) * radius * 0.7;
    k++;
  }

  geom.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geom.setAttribute("aColor", new THREE.BufferAttribute(col, 3));
  geom.setAttribute("aSize", new THREE.BufferAttribute(sz, 1));
  geom.setAttribute("aRand", new THREE.BufferAttribute(rand, 1));
  geom.setAttribute("aOffset", new THREE.BufferAttribute(off, 3));
  geom.computeBoundingSphere();
  statsEl.textContent = `${keep.toLocaleString()} / ${numPoints.toLocaleString()} points`;
}

// --- UI wiring ---
const ui = {
  source: document.getElementById("source"),
  open: document.getElementById("open"),
  fileInput: document.getElementById("fileInput"),
  glow: document.getElementById("glow"),
  streak: document.getElementById("streak"),
  animSpeed: document.getElementById("animSpeed"),
  travel: document.getElementById("travel"),
  splat: document.getElementById("splat"),
  density: document.getElementById("density"),
  dist: document.getElementById("dist"),
  size: document.getElementById("size"),
  speed: document.getElementById("speed"),
};

// Add/select a "Local file" option in the Source dropdown.
function addLocalOption(name) {
  let opt = ui.source.querySelector('option[value="local"]');
  if (!opt) {
    opt = document.createElement("option");
    opt.value = "local";
    ui.source.appendChild(opt);
  }
  opt.textContent = name.length > 22 ? name.slice(0, 20) + "…" : name;
  ui.source.value = "local";
  currentSource = "local";
}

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

// --- animation tuning ---
let INTRO_MS = 3400; // declared before sync init below uses it
function syncGlow() {
  const v = +ui.glow.value / 10;
  document.getElementById("glowVal").textContent = v.toFixed(1);
  bloom.strength = v;
}
function syncStreak() {
  const v = +ui.streak.value;
  document.getElementById("streakVal").textContent = v;
  material.uniforms.uStretch.value = v;
}
function syncAnimSpeed() {
  const mult = +ui.animSpeed.value / 10;
  document.getElementById("animSpeedVal").textContent = mult.toFixed(1) + "×";
  INTRO_MS = 3400 / mult; // higher speed -> shorter duration
}
function syncTravel() {
  const v = +ui.travel.value / 10;
  document.getElementById("travelVal").textContent = v.toFixed(1) + "×";
  material.uniforms.uOffsetScale.value = v;
}
ui.glow.addEventListener("input", syncGlow);
ui.streak.addEventListener("input", syncStreak);
ui.animSpeed.addEventListener("input", syncAnimSpeed);
ui.travel.addEventListener("input", syncTravel);
syncGlow(); syncStreak(); syncAnimSpeed(); syncTravel(); // apply initial values

// --- ignite/streak intro animation ---
let introStart = -1;
function setStreakBlend(on) {
  if (on) {
    material.blending = THREE.AdditiveBlending;
    material.transparent = true;
    material.depthWrite = false;
    material.needsUpdate = true;
  } else {
    material.blending = THREE.NormalBlending;
    applySplatMode(); // restore transparent/depthWrite for current mode
  }
}
function playIntro() {
  introStart = performance.now();
  setStreakBlend(true);
}

ui.source.addEventListener("change", () => {
  const v = ui.source.value;
  if (v === "local") ui.fileInput.click(); // re-open picker
  else load(v).catch(onLoadError);
});

// open-file button + native picker + drag-and-drop
ui.open.addEventListener("click", () => ui.fileInput.click());
ui.fileInput.addEventListener("change", (e) => {
  const f = e.target.files[0];
  if (f) loadFile(f);
  ui.fileInput.value = ""; // allow re-selecting the same file
});
addEventListener("dragover", (e) => e.preventDefault());
addEventListener("drop", (e) => {
  e.preventDefault();
  const f = e.dataTransfer?.files?.[0];
  if (f) loadFile(f);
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
  composer.setSize(window.innerWidth, window.innerHeight);
  bloom.setSize(window.innerWidth, window.innerHeight);
  material.uniforms.uScale.value = window.innerHeight / 2;
});

// easeOutCubic for a snappy-then-settling ignite
const easeOut = (t) => 1 - Math.pow(1 - t, 3);

renderer.setAnimationLoop(() => {
  if (introStart >= 0) {
    const t = (performance.now() - introStart) / INTRO_MS;
    if (t >= 1) {
      material.uniforms.uIntro.value = 1;
      introStart = -1;
      setStreakBlend(false); // back to normal blending once settled
    } else {
      material.uniforms.uIntro.value = easeOut(Math.max(0, t));
    }
  }
  controls?.update();
  composer.render();
});
