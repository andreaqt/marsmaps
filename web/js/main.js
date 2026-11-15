import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Line2 } from 'three/addons/lines/Line2.js';
import { LineGeometry } from 'three/addons/lines/LineGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { REGION, SIZE_KM, KM_PER_DEG, loadMosaic, tileCount } from './trek.js';
import { N, buildTerrain, latOfRow, lonOfCol, cellKmY, cellKmX, coldPenalty } from './analysis.js';
import { ThermalModel } from './thermal.js';
import { findPath } from './router.js';
import { PhoneLink, drawQR } from './demo.js';
import { MqttLink, GestureHold, wsUrl } from './mqtt.js';

const $ = (id) => document.getElementById(id);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

// ---------- Dimensiones del mundo: la región ocupa siempre ~1200 unidades ----------
const U = 1200 / SIZE_KM;                              // unidades de escena por km
const H = (REGION.latMax - REGION.latMin) * KM_PER_DEG * U;
const W = (REGION.lonMax - REGION.lonMin) * KM_PER_DEG * Math.cos((((REGION.latMax + REGION.latMin) / 2) * Math.PI) / 180) * U;
const TS = 2048;      // tamaño de la textura compuesta
const BASE_SPEED = 12; // km/h en terreno ideal (rover presurizado)
const LANDING = { lat: 18.4447, lon: 77.4508 }; // aterrizaje de Perseverance (Octavia E. Butler)
const ROUTE_COLORS = [0xffd60a, 0xc084fc];      // recomendada (amarilla), alternativa
const ROUTE_CSS = ['#ffd60a', '#c084fc'];
const TARGET = { lat: 18.53, lon: 77.56 };      // punto objetivo B por defecto (la ruta óptima sale de P)
const WALK_COLOR = '#ff2d2d';                    // rastro de lo ya andado: línea roja discontinua
const ROUTE_NAMES = ['Recomendada', 'Alternativa'];

// Vista POV: cámara en tercera persona detrás del astronauta y parche local de imagen CTX de más resolución.
const ASTRO_H = 0.24;                            // altura del astronauta 3D (unidades de escena, ≈13 m: a escala real no se vería)
const POV_DIST = 0.6;                            // distancia inicial de la cámara al astronauta
const PATCH_KM = 16, PATCH_V = 161;              // parche de 16 x 16 km, vértices cada 100 m

// Tipos de feedback: efecto sobre el mapa de costes alrededor del punto reportado.
const FB = {
  block: { label: 'Paso bloqueado', radius: 3, ahead: true, color: 0xef4444 },
  rocks: { label: 'Rocas', hazard: 0.5, radius: 5, color: 0xf97316 },
  sand:  { label: 'Arena suelta', hazard: 0.35, radius: 6, color: 0xfacc15 },
  firm:  { label: 'Terreno firme', hazard: -0.35, radius: 5, color: 0x4ade80 },
  cold:  { label: 'Más frío (−15 °C)', temp: -15, radius: 10, color: 0x38bdf8 },
  warm:  { label: 'Más cálido (+15 °C)', temp: 15, radius: 10, color: 0xfb7185 },
};

// Guante del traje (ESP32-S3) por MQTT: el firmware publica DELANTE / REPOSO / GOLPE en este topic.
const MQTT_HOST = 'broker.emqx.io';
const MQTT_TOPIC = 'prueba/luisa';
const HOLD_MS = 2000;            // hay que sostener DELANTE este tiempo para confirmar un checkpoint
const FLAG_COLOR = '#ff7a3d';    // paño de las banderas, igual que la banda del traje
const LOG_MAX = 200;

// ---------- Estado ----------
const S = {
  terrain: null,
  hazard: new Float32Array(N * N),
  tOff: new Float32Array(N * N),
  blocked: new Uint8Array(N * N),
  A: -1, B: -1, pick: 'A',
  routes: [], sel: 0,                 // rutas propuestas y cuál está elegida
  path: null, cum: null,              // ruta elegida (alias de routes[sel])
  progressKm: 0, odometer: 0, seg: 0,
  playing: false, hour: 8, ls: 90, exag: 3, thermal: null,
  overlay: 'hazard', base: 'ctx',
  pov: false,
  view: 'control',                    // 'control' (control de misión) o 'astro' (astronauta)
  feedback: [],
  waypoints: [],                      // banderas clavadas con el gesto GOLPE
  legs: [], legIdx: 0,                // tramos de la ruta y checkpoint pendiente de confirmar
  log: [],                            // caja negra: qué pasó y a qué hora de misión
  emergency: null,                    // emergencia sin atender: { x, z, cell, hour, t }
  canvases: {},
};

// Demo con teléfono: el astronauta en vivo parte de A y se desplaza con el móvil, por pasos
// (podómetro + brújula, cada paso = `stepM` metros en Marte) o por GPS (× `scale`).
// (mx, mn) es su desplazamiento en metros de Marte hacia el este y el norte desde A.
const D = {
  on: false, link: null, anchor: -1,
  mode: 'step', stepM: 1000, scale: 100,
  mx: 0, mn: 0, trail: [], walkedM: 0, steps: 0,
  phone: { e: 0, n: 0 },              // último desplazamiento GPS del teléfono (m, Tierra)
  base: { e: 0, n: 0 }, ref: { e: 0, n: 0 },   // en GPS: posición en Marte = base + (phone − ref) × scale
  compass: null, moveBearing: null,   // rumbo de la brújula y de la última dirección de avance (grados)
  x: 0, z: 0, tx: 0, tz: 0,           // posición mostrada (suavizada) y posición objetivo
  heading: null, showQR: true, autoHid: false,
};

try { S.feedback = JSON.parse(localStorage.getItem('jezero.feedback') || '[]'); } catch { S.feedback = []; }
const saveFeedback = () => { try { localStorage.setItem('jezero.feedback', JSON.stringify(S.feedback)); } catch { /* sin almacenamiento */ } };
try { S.waypoints = JSON.parse(localStorage.getItem('jezero.waypoints') || '[]'); } catch { S.waypoints = []; }
try { S.log = JSON.parse(localStorage.getItem('jezero.log') || '[]'); } catch { S.log = []; }
const saveWaypoints = () => { try { localStorage.setItem('jezero.waypoints', JSON.stringify(S.waypoints)); } catch { /* sin almacenamiento */ } };
const saveLog = () => { try { localStorage.setItem('jezero.log', JSON.stringify(S.log.slice(-LOG_MAX))); } catch { /* sin almacenamiento */ } };

// ---------- Escena ----------
const canvas = $('view');
// Profundidad logarítmica: la misma escena se ve desde 2000 km de escala y desde 17 m del suelo.
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, logarithmicDepthBuffer: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
const scene = new THREE.Scene();
const MAP_BG = new THREE.Color(0x0b0806);
scene.background = MAP_BG.clone();
const camera = new THREE.PerspectiveCamera(45, 1, 0.05, 12000);
camera.position.set(0, 1500, 1650);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.maxPolarAngle = Math.PI / 2 - 0.05;
controls.minDistance = 60;
controls.maxDistance = 4000;
const ambient = new THREE.AmbientLight(0xffffff, 2.1);
scene.add(ambient);
const sun = new THREE.DirectionalLight(0xfff0e0, 1.4);
sun.position.set(-600, 900, -400);
scene.add(sun);

const texCanvas = document.createElement('canvas');
texCanvas.width = texCanvas.height = TS;
const texCtx = texCanvas.getContext('2d');
const texture = new THREE.CanvasTexture(texCanvas);
texture.colorSpace = THREE.SRGBColorSpace;
texture.anisotropy = renderer.capabilities.getMaxAnisotropy();

// Malla global: un vértice en el centro de cada celda de análisis (~195 m).
const geo = new THREE.PlaneGeometry((W * (N - 1)) / N, (H * (N - 1)) / N, N - 1, N - 1);
geo.rotateX(-Math.PI / 2);
{
  const uv = geo.attributes.uv;
  for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) uv.setXY(r * N + c, (c + 0.5) / N, 1 - (r + 0.5) / N);
}
const mesh = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ map: texture }));
scene.add(mesh);

// Parche local de alta resolución, solo visible en la vista POV.
const patchCanvas = document.createElement('canvas');
patchCanvas.width = patchCanvas.height = TS;
const patchTex = new THREE.CanvasTexture(patchCanvas);
patchTex.colorSpace = THREE.SRGBColorSpace;
patchTex.anisotropy = renderer.capabilities.getMaxAnisotropy();
const patchGeo = new THREE.PlaneGeometry(PATCH_KM * U, PATCH_KM * U, PATCH_V - 1, PATCH_V - 1);
patchGeo.rotateX(-Math.PI / 2);
const patch = new THREE.Mesh(patchGeo, new THREE.MeshLambertMaterial({ map: patchTex }));
patch.visible = false;
scene.add(patch);
const patchState = { ready: false, loading: false, lastCheck: 0 };

const routeGroup = new THREE.Group();
const fbGroup = new THREE.Group();
scene.add(routeGroup, fbGroup);

// Etiqueta circular de 64 px; `draw` pinta el contenido en color oscuro sobre el círculo.
function badgeSprite(color, draw) {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  g.fillStyle = color;
  g.beginPath(); g.arc(32, 32, 28, 0, Math.PI * 2); g.fill();
  g.fillStyle = '#0b0806';
  draw(g);
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), depthTest: false, fog: false }));
  sp.scale.set(34, 34, 1);
  sp.renderOrder = 5;
  return sp;
}
function labelSprite(text, color) {
  return badgeSprite(color, (g) => {
    g.font = 'bold 38px system-ui, sans-serif';
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(text, 32, 35);
  });
}
// Silueta de astronauta (casco y torso) para el marcador en vivo.
const personSprite = (color) => badgeSprite(color, (g) => {
  g.beginPath(); g.arc(32, 22, 9, 0, Math.PI * 2); g.fill();
  g.beginPath(); g.moveTo(16, 51); g.quadraticCurveTo(16, 33, 32, 33); g.quadraticCurveTo(48, 33, 48, 51); g.closePath(); g.fill();
});

function makePin(text, color) {
  const g = new THREE.Group();
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(1.2, 1.2, 44, 8), new THREE.MeshBasicMaterial({ color, fog: false }));
  pole.position.y = 22;
  const sp = text === '@person' ? personSprite(color) : labelSprite(text, color);
  sp.position.y = 58;
  g.add(pole, sp);
  g.visible = false;
  scene.add(g);
  return g;
}
const pinA = makePin('A', '#4ade80');
const pinB = makePin('B', '#60a5fa');
const pinP = makePin('P', '#f1e6dc');
const pinSos = makePin('!', '#ef4444');           // dónde se pulsó el botón de emergencia
const astro = new THREE.Mesh(new THREE.OctahedronGeometry(11), new THREE.MeshBasicMaterial({ color: 0xfde047 }));
astro.visible = false;
scene.add(astro);

// Astronauta 3D de la vista POV: marca dónde está la persona y hacia dónde mira.
// Se modela en metros (1,95 m de alto, mirando a +z) y se escala a ASTRO_H.
function makeAstronaut() {
  // Diseño "muñeco": casco grande con visor negro y aro amarillo, traje blanco con ribetes
  // amarillos, panel de botones en el pecho, brazos y piernas cortos y suelas grises.
  const white = new THREE.MeshLambertMaterial({ color: 0xf4f3ee });
  const yellow = new THREE.MeshLambertMaterial({ color: 0xf2b21b });
  const dark = new THREE.MeshLambertMaterial({ color: 0x3a3d44 });
  const grey = new THREE.MeshLambertMaterial({ color: 0x8d9199 });
  const glass = new THREE.MeshLambertMaterial({ color: 0x0b0e16, emissive: 0x05070c });
  const g = new THREE.Group();
  const part = (geo, mat, x, y, z, parent = g) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    parent.add(m);
    return m;
  };
  // Cuerpo
  part(new THREE.CapsuleGeometry(0.34, 0.24, 6, 16), white, 0, 0.74, 0);
  part(new THREE.BoxGeometry(0.5, 0.46, 0.2), grey, 0, 0.8, -0.36);                              // mochila
  part(new THREE.TorusGeometry(0.345, 0.03, 8, 28), yellow, 0, 0.52, 0).rotation.x = Math.PI / 2;  // cinturón
  for (const sx of [-1, 1]) {                                                                    // tirantes
    part(new THREE.BoxGeometry(0.045, 0.3, 0.03), yellow, sx * 0.19, 0.93, 0.27).rotation.set(-0.35, 0, sx * -0.2);
  }
  const panel = part(new THREE.BoxGeometry(0.3, 0.2, 0.05), new THREE.MeshLambertMaterial({ color: 0xe2e0d8 }), 0, 0.76, 0.34);
  [[0x2b7de0, -0.07, 0.045], [0xe5352b, 0.07, 0.045], [0x2b7de0, -0.07, -0.045], [0xf2b21b, 0.07, -0.045]].forEach(([c, x, y]) => {
    part(new THREE.BoxGeometry(0.075, 0.055, 0.02), new THREE.MeshLambertMaterial({ color: c, emissive: c, emissiveIntensity: 0.25 }), x, y, 0.03, panel);
  });
  // Casco
  part(new THREE.TorusGeometry(0.3, 0.07, 10, 28), dark, 0, 1.0, 0).rotation.x = Math.PI / 2;      // cuello
  part(new THREE.SphereGeometry(0.5, 28, 20), white, 0, 1.42, 0);
  const visor = part(new THREE.SphereGeometry(0.4, 28, 18), glass, 0, 1.42, 0.17);
  visor.scale.set(1.02, 0.8, 0.9);
  const rim = part(new THREE.TorusGeometry(0.36, 0.04, 10, 36), yellow, 0, 1.42, 0.36);
  rim.scale.set(1.08, 0.86, 1);
  part(new THREE.SphereGeometry(0.05, 10, 8), new THREE.MeshBasicMaterial({ color: 0xffffff }), 0.17, 1.55, 0.5);   // brillo del visor
  const stripe = part(new THREE.TorusGeometry(0.47, 0.05, 8, 24, Math.PI), dark, 0, 1.42, 0);     // franja superior
  stripe.rotation.y = Math.PI / 2; stripe.scale.z = 2.6;
  for (const sx of [-1, 1]) {                                                                    // auriculares
    part(new THREE.CylinderGeometry(0.15, 0.15, 0.1, 18), dark, sx * 0.5, 1.4, 0).rotation.z = Math.PI / 2;
    part(new THREE.CylinderGeometry(0.09, 0.09, 0.12, 14), yellow, sx * 0.51, 1.4, 0).rotation.z = Math.PI / 2;
  }
  // Brazos y piernas cuelgan de un pivote (hombro o cadera) para poder moverlos.
  const limb = (x, y, radius, length, tilt) => {
    const pivot = new THREE.Group();
    pivot.position.set(x, y, 0);
    pivot.rotation.z = tilt;
    part(new THREE.CapsuleGeometry(radius, length, 5, 12), white, 0, -(length / 2 + radius), 0, pivot);
    g.add(pivot);
    return pivot;
  };
  const legs = [limb(-0.17, 0.5, 0.165, 0.15, 0), limb(0.17, 0.5, 0.165, 0.15, 0)];
  for (const leg of legs) {
    part(new THREE.CylinderGeometry(0.172, 0.172, 0.05, 16), yellow, 0, -0.2, 0, leg);            // ribete
    part(new THREE.CylinderGeometry(0.18, 0.19, 0.08, 16), grey, 0, -0.45, 0.01, leg);            // suela
  }
  const TILT = 0.5;
  const arms = [limb(-0.36, 0.98, 0.125, 0.22, -TILT), limb(0.36, 0.98, 0.125, 0.22, TILT)];
  for (const arm of arms) part(new THREE.CylinderGeometry(0.13, 0.13, 0.05, 16), yellow, 0, -0.2, 0, arm);   // puño
  g.scale.setScalar(ASTRO_H / 1.95);
  g.rotation.order = 'YXZ';                            // primero el rumbo y luego la inclinación hacia delante
  g.userData = { legs, arms, tilt: TILT };
  g.traverse((o) => { o.renderOrder = 10; });          // por encima de las líneas de ruta, que se dibujan sin profundidad
  g.visible = false;
  scene.add(g);
  return g;
}
const hero = makeAstronaut();

// Astronauta en vivo (demo con teléfono): pin con silueta, anillo pulsante y rastro recorrido.
const LIVE_COLOR = 0xfde047;
const live = makePin('@person', '#fde047');
const liveRing = new THREE.Mesh(
  new THREE.RingGeometry(9, 13, 40),
  new THREE.MeshBasicMaterial({ color: LIVE_COLOR, transparent: true, depthTest: false, side: THREE.DoubleSide, fog: false }),
);
liveRing.rotation.x = -Math.PI / 2;
liveRing.position.y = 1;
liveRing.renderOrder = 4;
live.add(liveRing);
const TRAIL_MAX = 4000;
const trailGeo = new THREE.BufferGeometry();
trailGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(TRAIL_MAX * 3), 3));
const trail = new THREE.Line(trailGeo, new THREE.LineBasicMaterial({ color: LIVE_COLOR, fog: false }));
trail.frustumCulled = false;
trail.visible = false;
scene.add(trail);
// Rastro de lo andado: cinta roja discontinua. Se dibuja sin prueba de profundidad para que el
// relieve no la tape nunca, y con alphaTest (no transparencia) para que el astronauta quede encima.
function dashTexture(color) {
  const c = document.createElement('canvas');
  c.width = 32; c.height = 64;
  const g = c.getContext('2d');
  g.fillStyle = '#3a0505'; g.fillRect(0, 0, 32, 40);
  g.fillStyle = color; g.fillRect(4, 3, 24, 34);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}
const trailRibbon = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({
  map: dashTexture(WALK_COLOR), alphaTest: 0.5, side: THREE.DoubleSide, fog: false, depthTest: false, depthWrite: false,
}));
trailRibbon.renderOrder = 3;
trailRibbon.frustumCulled = false;
trailRibbon.visible = false;
scene.add(trailRibbon);

// ---------- Conversión rejilla <-> mundo ----------
const heightY = (elev) => ((elev - S.terrain.elevMin) / 1000) * S.exag * U;
const markerScale = () => (S.pov ? 0.1 : 1);     // en POV las marcas se reducen a escala de baliza
function cellWorld(i, lift = 0) {
  const r = (i / N) | 0, c = i % N;
  return new THREE.Vector3(((c + 0.5) / N - 0.5) * W, heightY(S.terrain.elev[i]) + lift, ((r + 0.5) / N - 0.5) * H);
}
function cellFromWorld(x, z) {
  const c = clamp(Math.floor((x / W + 0.5) * N), 0, N - 1);
  const r = clamp(Math.floor((z / H + 0.5) * N), 0, N - 1);
  return r * N + c;
}
// Altura del terreno (unidades de escena) en cualquier punto, por interpolación bilineal.
function groundY(x, z) {
  const fc = clamp((x / W + 0.5) * N - 0.5, 0, N - 1.001), fr = clamp((z / H + 0.5) * N - 0.5, 0, N - 1.001);
  const c = fc | 0, r = fr | 0, tx = fc - c, tz = fr - r, e = S.terrain.elev, k = r * N + c;
  return heightY((e[k] * (1 - tx) + e[k + 1] * tx) * (1 - tz) + (e[k + N] * (1 - tx) + e[k + N + 1] * tx) * tz);
}
const lonOfX = (x) => REGION.lonMin + (x / W + 0.5) * (REGION.lonMax - REGION.lonMin);
const latOfZ = (z) => REGION.latMax - (z / H + 0.5) * (REGION.latMax - REGION.latMin);
const cellOfLatLon = (lat, lon) => {
  const r = clamp(Math.floor(((REGION.latMax - lat) / (REGION.latMax - REGION.latMin)) * N), 0, N - 1);
  const c = clamp(Math.floor(((lon - REGION.lonMin) / (REGION.lonMax - REGION.lonMin)) * N), 0, N - 1);
  return r * N + c;
};
const fmtCell = (i) => {
  const lat = latOfRow((i / N) | 0), lon = lonOfCol(i % N);
  return `${lat.toFixed(3)}°N, ${(lon < 0 ? lon + 360 : lon).toFixed(3)}°E`;
};
const fmtHour = (h) => {
  const m = Math.round(h * 60) % 1440;
  return `${String((m / 60) | 0).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};
const fmtDur = (h) => {
  const m = Math.round(h * 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
};
const fmtKm = (km) => (km < 1 ? `${(km * 1000).toFixed(0)} m` : `${km.toFixed(km < 10 ? 2 : 1)} km`);
const hzClass = (h) => (h < 0.2 ? 'ok' : h < 0.45 ? 'warn' : 'bad');
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];
const bearingDeg = (dx, dz) => ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;   // 0° = norte (−z)
const tempAt = (i) => S.thermal.field[i] + S.tOff[i];
const speedAt = (i) => BASE_SPEED * (1 - 0.7 * S.hazard[i]);

function applyHeights() {
  const pos = geo.attributes.position;
  const e = S.terrain.elev;
  for (let i = 0; i < N * N; i++) pos.setY(i, heightY(e[i]));
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  geo.computeBoundingBox();
}

// ---------- Capas de análisis ----------
const overlayCanvas = document.createElement('canvas');
overlayCanvas.width = overlayCanvas.height = N;
const overlayCtx = overlayCanvas.getContext('2d');
const overlayImg = overlayCtx.createImageData(N, N);

function ramp(stops, t) {
  t = clamp(t, 0, 1) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(t)), f = t - i;
  const a = stops[i], b = stops[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}
const RAMPS = {
  hazard: { stops: [[34, 197, 94], [250, 204, 21], [239, 68, 68]], lo: 'Seguro', hi: 'Peligroso', value: (i) => S.hazard[i] },
  temp:   { stops: [[49, 46, 129], [56, 189, 248], [250, 204, 21], [239, 68, 68]], lo: '−120 °C', hi: '+20 °C', value: (i) => (tempAt(i) + 120) / 140 },
  ti:     { stops: [[76, 29, 149], [56, 189, 248], [250, 204, 21], [239, 68, 68]], lo: '150 (arena)', hi: '550 (roca)', value: (i) => (S.terrain.tiMap[i] - 150) / 400 },
  slope:  { stops: [[30, 27, 75], [45, 212, 191], [253, 224, 71]], lo: '0°', hi: '20°', value: (i) => S.terrain.slope[i] / 20 },
  fine:   { stops: [[71, 85, 105], [34, 211, 238]], lo: 'HRSC+MOLA 200 m', hi: 'CTX 20 m', value: (i) => S.terrain.fine[i] },
};

function refreshTexture() {
  texCtx.globalAlpha = 1;
  texCtx.drawImage(S.canvases[S.base], 0, 0, TS, TS);
  const rp = RAMPS[S.overlay];
  if (rp && !S.pov) {                     // en POV se muestra la imagen natural, sin capa de análisis
    const d = overlayImg.data;
    const lim = S.overlay === 'hazard' ? slopeLimit() : Infinity;   // intransitable por pendiente
    for (let i = 0; i < N * N; i++) {
      const [r, g, b] = S.blocked[i] ? [40, 0, 50] : S.terrain.slope[i] > lim ? [90, 0, 20] : ramp(rp.stops, rp.value(i));
      d[i * 4] = r; d[i * 4 + 1] = g; d[i * 4 + 2] = b; d[i * 4 + 3] = 255;
    }
    overlayCtx.putImageData(overlayImg, 0, 0);
    texCtx.globalAlpha = 0.5;
    texCtx.drawImage(overlayCanvas, 0, 0, TS, TS);
    texCtx.globalAlpha = 1;
  }
  if (rp) {
    const css = rp.stops.map((s) => `rgb(${s.join(',')})`).join(',');
    $('legend').innerHTML = `<div class="ramp" style="background:linear-gradient(90deg,${css})"></div><div class="ends"><span>${rp.lo}</span><span>${rp.hi}</span></div>`;
  } else {
    $('legend').innerHTML = '';
  }
  texture.needsUpdate = true;
}

// ---------- Feedback -> mapas efectivos ----------
// Cartel de un reporte: rectángulo del color del tipo con su nombre y un pico que señala el punto.
const FB_SIGN_H = 15;            // alto del cartel en la vista de mapa (unidades de escena)
function feedbackSign(type) {
  const def = FB[type];
  const text = def.label.replace(/\s*\(.*\)$/, '');       // «Más frío (−15 °C)» -> «Más frío»
  const c = document.createElement('canvas');
  const g = c.getContext('2d');
  const font = 'bold 60px system-ui, "Segoe UI", sans-serif';
  g.font = font;
  const bw = Math.ceil(g.measureText(text).width) + 64, bh = 104, tip = 30;
  c.width = bw + 12; c.height = bh + tip + 12;
  const hex = `#${def.color.toString(16).padStart(6, '0')}`;
  g.fillStyle = hex; g.strokeStyle = '#0b0806'; g.lineWidth = 8; g.lineJoin = 'round';
  g.beginPath();
  g.roundRect(6, 6, bw, bh, 18);
  g.moveTo(c.width / 2 - 22, 6 + bh - 1); g.lineTo(c.width / 2, 6 + bh + tip); g.lineTo(c.width / 2 + 22, 6 + bh - 1);
  g.stroke(); g.fill();
  g.fillStyle = '#0b0806';
  g.font = font; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(text, c.width / 2, 6 + bh / 2 + 3);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, fog: false }));
  sp.center.set(0.5, 0);                               // el pico toca el punto del reporte
  sp.userData.aspect = c.width / c.height;
  sp.renderOrder = 5;
  return sp;
}

function placeFeedbackMarkers() {
  fbGroup.children.forEach((m, k) => {
    const h = S.pov ? 2 * ASTRO_H : FB_SIGN_H;         // en POV, el doble de alto que el astronauta
    m.scale.set(h * m.userData.aspect, h, 1);
    m.position.copy(cellWorld(S.feedback[k].cell, S.pov ? povLift() : 2));
  });
}

function rebuildFields() {
  S.hazard.set(S.terrain.baseHazard);
  S.tOff.fill(0);
  S.blocked.fill(0);
  S.feedback = S.feedback.filter((fb) => FB[fb.type]);
  for (const fb of S.feedback) {
    const def = FB[fb.type];
    const r0 = (fb.cell / N) | 0, c0 = fb.cell % N;
    const R = def.ahead ? def.radius : def.radius * 2;
    for (let r = Math.max(0, r0 - R); r <= Math.min(N - 1, r0 + R); r++) {
      for (let c = Math.max(0, c0 - R); c <= Math.min(N - 1, c0 + R); c++) {
        const d2 = (r - r0) ** 2 + (c - c0) ** 2;
        const i = r * N + c;
        if (def.ahead) {
          if (d2 <= def.radius ** 2) { S.blocked[i] = 1; S.hazard[i] = 1; }
          continue;
        }
        const w = Math.exp(-d2 / (2 * (def.radius / 1.6) ** 2));
        if (def.hazard) S.hazard[i] = clamp(S.hazard[i] + def.hazard * w, 0, 1);
        if (def.temp) S.tOff[i] += def.temp * w;
      }
    }
  }
  for (const m of fbGroup.children) { m.material.map?.dispose(); m.material.dispose(); }
  fbGroup.clear();
  for (const fb of S.feedback) fbGroup.add(feedbackSign(fb.type));
  placeFeedbackMarkers();
  renderFeedbackList();
}

function renderFeedbackList() {
  const ul = $('fbList');
  ul.innerHTML = '';
  if (!S.feedback.length) { ul.innerHTML = '<li><small>Sin reportes todavía.</small></li>'; return; }
  [...S.feedback].reverse().forEach((fb) => {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = FB[fb.type]?.label ?? fb.type;
    const small = document.createElement('small');
    small.textContent = `${fmtHour(fb.hour)} · ${fmtCell(fb.cell)}`;
    li.append(span, small);
    ul.append(li);
  });
}

let walkedKey = '';              // para no rehacer el rastro simulado si no ha cambiado nada

// ---------- Waypoints: banderas clavadas con el gesto GOLPE ----------
const wpGroup = new THREE.Group();
scene.add(wpGroup);

// Bandera con el logo de MarsWalk: paño (sprite, siempre de cara a la cámara) colgado de un mástil.
// Si existe img/marswalk.png se pinta ese logo; si no, el nombre en texto. La textura es grande
// para que el logo se lea al acercarse aunque la bandera sea pequeña.
const FLAG_SCALE = 1 / 4;        // vista de mapa: tamaño respecto a los pines A / B
const FLAG_UNITS = 64;           // alto de la bandera sin escalar (mástil de 61 más el remate)
const FLAG_POV_H = 2 * ASTRO_H;  // vista POV: la bandera mide el doble que el astronauta
const logoImg = new Image();
logoImg.onload = () => { if (S.terrain) rebuildWaypoints(); };
logoImg.onerror = () => {};
logoImg.src = 'img/marswalk.png';

// Textura del paño: blanco con franjas naranjas, el logo (o el nombre) en grande y el número en la esquina.
function flagTexture(n) {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 320;
  const g = c.getContext('2d');
  g.fillStyle = '#fbf7f1'; g.fillRect(0, 0, 512, 320);
  g.fillStyle = FLAG_COLOR; g.fillRect(0, 0, 512, 34); g.fillRect(0, 286, 512, 34);
  if (logoImg.complete && logoImg.naturalWidth) {
    const k = Math.min(440 / logoImg.naturalWidth, 220 / logoImg.naturalHeight);
    const w = logoImg.naturalWidth * k, h = logoImg.naturalHeight * k;
    g.drawImage(logoImg, (512 - w) / 2, (320 - h) / 2, w, h);
  } else {
    // Sin archivo de logo: disco de Marte y el nombre en dos tonos.
    g.fillStyle = '#c1440e'; g.beginPath(); g.arc(256, 106, 40, 0, Math.PI * 2); g.fill();
    g.fillStyle = 'rgba(0, 0, 0, .16)';
    g.beginPath(); g.arc(243, 96, 9, 0, Math.PI * 2); g.arc(272, 118, 6, 0, Math.PI * 2); g.arc(262, 88, 4, 0, Math.PI * 2); g.fill();
    g.font = '900 84px system-ui, "Segoe UI", sans-serif';
    g.textBaseline = 'alphabetic'; g.textAlign = 'left';
    const wm = g.measureText('Mars').width, ww = g.measureText('Walk').width, x0 = (512 - wm - ww) / 2;
    g.fillStyle = '#c1440e'; g.fillText('Mars', x0, 242);
    g.fillStyle = '#1a0d05'; g.fillText('Walk', x0 + wm, 242);
  }
  g.fillStyle = '#1a0d05';
  g.beginPath(); g.arc(466, 80, 28, 0, Math.PI * 2); g.fill();
  g.fillStyle = '#fbf7f1';
  g.font = 'bold 34px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(String(n), 466, 82);
  g.strokeStyle = 'rgba(0, 0, 0, .35)'; g.lineWidth = 6; g.strokeRect(3, 3, 506, 314);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  return tex;
}

// Bandera en 3D: base, mástil con remate dorado y un paño de tela que ondea (ver animateFlags).
// Mide FLAG_UNITS de alto sin escalar; el paño sale del mástil hacia +x y gira para dar la cara a la cámara.
const CLOTH_W = 32, CLOTH_H = 20, CLOTH_Y = 50;
function makeFlag(n) {
  const g = new THREE.Group();
  const metal = new THREE.MeshBasicMaterial({ color: 0xcfd3d8, fog: false });
  const base = new THREE.Mesh(new THREE.CylinderGeometry(3, 4, 1.6, 16), new THREE.MeshBasicMaterial({ color: 0x5b6068, fog: false }));
  base.position.y = 0.8;
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.7, 61, 10), metal);
  pole.position.y = 30.5;
  const top = new THREE.Mesh(new THREE.SphereGeometry(1.5, 14, 10), new THREE.MeshBasicMaterial({ color: 0xe0a526, fog: false }));
  top.position.y = 62.5;
  const geo = new THREE.PlaneGeometry(CLOTH_W, CLOTH_H, 24, 8);
  geo.translate(CLOTH_W / 2 + 0.5, CLOTH_Y, 0);        // el borde izquierdo queda pegado al mástil
  geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(geo.attributes.position.count * 3).fill(1), 3));
  const cloth = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ map: flagTexture(n), vertexColors: true, side: THREE.DoubleSide, fog: false }));
  g.add(base, pole, top, cloth);
  g.userData = { born: performance.now(), cloth, rest: geo.attributes.position.array.slice(), phase: n * 1.7 };
  g.traverse((o) => { o.renderOrder = 10; });
  return g;
}

function placeWaypointMarkers() {
  wpGroup.children.forEach((f, k) => {
    const wp = S.waypoints[k];
    f.visible = !!wp;                                  // sobra bandera en la escena: se esconde en vez de fallar
    if (!wp) return;
    const w = wp.x != null ? wp : cellWorld(wp.cell, 0);   // las banderas antiguas solo guardan la celda
    f.position.set(w.x, groundY(w.x, w.z) + (S.pov ? povLift() : 0), w.z);   // en POV, sobre el parche de detalle como el astronauta
  });
}

function rebuildWaypoints() {
  for (const f of wpGroup.children) for (const o of f.children) { o.geometry?.dispose(); o.material?.map?.dispose(); o.material?.dispose(); }
  wpGroup.clear();
  S.waypoints.forEach((_, k) => wpGroup.add(makeFlag(k + 1)));
  placeWaypointMarkers();
  renderWaypointList();
}

function renderWaypointList() {
  const ul = $('wpList');
  ul.innerHTML = '';
  if (!S.waypoints.length) { ul.innerHTML = '<li><small>Sin banderas. El gesto GOLPE clava una aquí.</small></li>'; return; }
  S.waypoints.forEach((wp, k) => {
    const li = document.createElement('li');
    li.dataset.k = String(k);
    li.title = 'Centrar el mapa en esta bandera';
    const span = document.createElement('span');
    span.textContent = `🚩 Bandera ${k + 1}`;
    const small = document.createElement('small');
    small.textContent = `${fmtHour(wp.hour)} · ${fmtCell(wp.cell)}`;
    li.append(span, small);
    ul.append(li);
  });
}

// Posición en la que se registra un gesto: la del teléfono si la demo está activa, la de la
// travesía simulada si no, y A como último recurso.
function gestureCell() {
  if (D.on) return liveCell();
  if (S.path) return currentCell();
  return S.A;
}

// Posición exacta del astronauta en el mapa (no el centro de su celda, que puede caer a 100 m).
function astroXZ() {
  if (D.on) return { x: D.tx, z: D.tz };
  if (S.path) { const rp = routePos(S.progressKm); return { x: rp.x, z: rp.z }; }
  if (S.A >= 0) { const a = cellWorld(S.A); return { x: a.x, z: a.z }; }
  return null;
}

function plantWaypoint() {
  if (!S.terrain) return;
  const at = astroXZ();
  if (!at) { toast('GOLPE: aún no hay posición del astronauta'); return; }
  let { x, z } = at;
  if (S.pov && pov.yaw != null) {                      // el mástil se clava justo delante de sus pies
    x += Math.sin(pov.yaw) * ASTRO_H * 0.45; z += Math.cos(pov.yaw) * ASTRO_H * 0.45;
  }
  const cell = cellFromWorld(x, z);
  S.waypoints.push({ cell, x, z, hour: S.hour, t: Date.now() });
  saveWaypoints();
  const n = S.waypoints.length;
  if (wpGroup.children.length === n - 1) {
    const flag = makeFlag(n);
    if (S.pov) flag.userData.born += 450;              // sale del suelo cuando el astronauta baja los brazos
    wpGroup.add(flag);
    placeWaypointMarkers();
    renderWaypointList();
  } else {
    rebuildWaypoints();                                // la escena y la lista no cuadraban: se rehacen
  }
  plantAt = performance.now();                        // el astronauta 3D clava el mástil
  logEvent(`Bandera ${n} clavada en ${fmtCell(cell)}`, 'wp');
  toast(`🚩 Bandera ${n} marcada`);
  speak(`Bandera ${n} marcada`);
  flash('done', `🚩 Bandera ${n} marcada`);
}

// ---------- Caja negra ----------
function logEvent(text, kind = '') {
  S.log.push({ t: Date.now(), hour: S.hour, text, kind });
  if (S.log.length > LOG_MAX) S.log.splice(0, S.log.length - LOG_MAX);
  saveLog();
  renderLog();
}

function renderLog() {
  const ul = $('logList');
  ul.innerHTML = '';
  if (!S.log.length) { ul.innerHTML = '<li>Sin eventos registrados.</li>'; return; }
  [...S.log].reverse().forEach((e) => {
    const li = document.createElement('li');
    li.className = e.kind;
    const b = document.createElement('b');
    b.textContent = fmtHour(e.hour);
    const span = document.createElement('span');
    span.textContent = e.text;
    li.title = `Registrado a las ${new Date(e.t).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })} (hora real)`;
    li.append(b, span);
    ul.append(li);
  });
}

function speak(text) {
  if (!$('voiceOn')?.checked || !window.speechSynthesis) return;
  try {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'es-ES';
    u.rate = 1.05;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  } catch { /* el navegador no tiene voces */ }
}

// ---------- Rutas ----------
function currentIndex() {
  if (!S.path) return -1;
  let k = S.seg;
  while (k < S.path.length - 2 && S.cum[k + 1] < S.progressKm) k++;
  while (k > 0 && S.cum[k] > S.progressKm) k--;
  S.seg = k;
  return k;
}
const currentCell = () => (S.path ? S.path[Math.min(S.path.length - 1, currentIndex() + (S.progressKm >= S.cum[S.cum.length - 1] ? 1 : 0))] : S.A);

// Posición (x, z) sobre la ruta elegida a `km` del inicio.
function routePos(km) {
  const p = S.path, cum = S.cum;
  let k = currentIndex();
  while (k < p.length - 2 && cum[k + 1] < km) k++;
  const k2 = Math.min(p.length - 1, k + 1);
  const span = cum[k2] - cum[k];
  const f = span > 0 ? clamp((km - cum[k]) / span, 0, 1) : 0;
  const a = cellWorld(p[k]), b = cellWorld(p[k2]);
  return { x: a.x + (b.x - a.x) * f, z: a.z + (b.z - a.z) * f, k, k2, f };
}

// Pendiente máxima transitable según la prioridad de seguridad: 30° (0 %) a 12° (100 %).
const slopeLimit = () => 30 - 18 * (+$('wSafety').value / 100);

function cumulative(path) {
  const cum = new Float32Array(path.length);
  for (let k = 1; k < path.length; k++) {
    const a = path[k - 1], b = path[k];
    const dr = ((b / N) | 0) - ((a / N) | 0), dc = (b % N) - (a % N);
    cum[k] = cum[k - 1] + Math.hypot(dc * cellKmX((a / N) | 0), dr * cellKmY);
  }
  return cum;
}

// Marca las celdas a menos de `radius` de la ruta (dejando libres los extremos si skip > 0).
function corridor(path, radius, skip = 0) {
  const mask = new Uint8Array(N * N);
  for (let k = skip; k < path.length - skip; k++) {
    const r0 = (path[k] / N) | 0, c0 = path[k] % N;
    for (let r = Math.max(0, r0 - radius); r <= Math.min(N - 1, r0 + radius); r++) {
      for (let c = Math.max(0, c0 - radius); c <= Math.min(N - 1, c0 + radius); c++) {
        if ((r - r0) ** 2 + (c - c0) ** 2 <= radius * radius) mask[r * N + c] = 1;
      }
    }
  }
  return mask;
}

// Ruta alternativa: se encarece un corredor alrededor de la recomendada para forzar otro
// trazado, y se acepta solo si de verdad discurre por otro sitio y no es desproporcionada.
function alternativeRoute(primary, start, mul, hard, gradeK) {
  if (primary.length < 30) return null;
  const near = corridor(primary, 5);
  const skip = Math.min(12, Math.floor(primary.length * 0.12));
  const primaryKm = cumulative(primary)[primary.length - 1];
  for (const [radius, factor] of [[10, 4], [18, 8], [28, 16]]) {
    const band = corridor(primary, radius, skip);
    const m2 = new Float32Array(N * N);
    for (let i = 0; i < m2.length; i++) m2[i] = band[i] ? mul[i] * factor : mul[i];
    const alt = findPath(start, S.B, m2, hard, S.terrain.elev, gradeK);
    if (!alt) continue;
    let shared = 0;
    for (const i of alt) shared += near[i];
    if (shared / alt.length < 0.6 && cumulative(alt)[alt.length - 1] < 2.5 * primaryKm) return alt;
  }
  return null;
}

function clearRoutes() {
  S.routes = []; S.sel = 0; S.path = null; S.cum = null; S.progressKm = 0; S.seg = 0;
  S.legs = []; S.legIdx = 0;
}

function useRoute(k) {
  S.sel = k;
  S.path = S.routes[k].path;
  S.cum = S.routes[k].cum;
  S.progressKm = 0; S.seg = 0;
  buildLegs();                                         // nueva ruta: nuevos checkpoints por confirmar
  D.routeKm = null;                                    // el astronauta en vivo se recoloca sobre la ruta nueva
}

function computeRoute(from) {
  if (S.A < 0 || S.B < 0) return false;
  const ws = +$('wSafety').value / 100, wt = +$('wTemp').value / 100;
  const lim = slopeLimit();
  const mul = new Float32Array(N * N);
  let hard = new Uint8Array(N * N);
  for (let i = 0; i < mul.length; i++) {
    const h = S.hazard[i];
    // El riesgo pesa de forma exponencial: un tramo corto muy peligroso cuesta más que un rodeo largo.
    mul[i] = 1 + ws * 60 * ((Math.exp(4 * h) - 1) / 53.6) + wt * 5 * coldPenalty(tempAt(i));
    hard[i] = S.blocked[i] || S.terrain.slope[i] > lim ? 1 : 0;
  }
  // Desnivel en el sentido de la marcha: una rampa del 8 % duplica el coste con seguridad al 100 %.
  const gradeK = ws / (0.08 * 0.08);
  const start = from ?? S.A;
  let path = findPath(start, S.B, mul, hard, S.terrain.elev, gradeK);
  if (!path) {
    // No existe ruta por debajo del límite: se busca la menos mala y se avisa.
    hard = S.blocked;
    path = findPath(start, S.B, mul, hard, S.terrain.elev, gradeK);
    if (path) toast(`No hay ruta bajo ${lim.toFixed(0)}° de pendiente: se muestra la menos peligrosa`);
  }
  clearRoutes();
  if (!path) {
    toast('No hay ruta posible entre esos puntos');
  } else {
    S.routes.push({ path, cum: cumulative(path) });
    const alt = alternativeRoute(path, start, mul, hard, gradeK);
    if (alt) S.routes.push({ path: alt, cum: cumulative(alt) });
    useRoute(0);
  }
  if (!S.path && S.pov && !D.on) setPov(false);
  drawRoute();
  updateStats();
  updateAstronaut();
  updateButtons();
  return !!path;
}

// El usuario elige entre las rutas propuestas. A mitad de travesía se recalculan desde su posición.
function selectRoute(k) {
  if (k === S.sel || !S.routes[k]) return;
  if (S.progressKm > 0) {
    S.odometer += S.progressKm;
    if (!computeRoute(currentCell())) return;
    if (!S.routes[k]) { toast('Desde aquí no hay una alternativa claramente distinta'); return; }
  }
  useRoute(k);
  drawRoute(); updateStats(); updateAstronaut();
  toast(`Ruta ${ROUTE_NAMES[k].toLowerCase()} seleccionada`);
}

// Cinta pegada al terreno que sigue una lista de puntos {x, z}. Las UV avanzan a lo largo (una
// repetición cada `vLen` unidades) para poder pintar flechas que se repiten.
function ribbonGeometry(pts, width, lift, vLen = 1) {
  const n = pts.length, pos = new Float32Array(n * 6), uv = new Float32Array(n * 4), idx = [];
  let dist = 0, nx = 1, nz = 0;
  for (let i = 0; i < n; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)];
    const tx = b.x - a.x, tz = b.z - a.z, len = Math.hypot(tx, tz);
    if (len > 1e-6) { nx = -tz / len; nz = tx / len; }
    if (i) dist += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
    const h = width / 2;
    const lx = pts[i].x + nx * h, lz = pts[i].z + nz * h, rx = pts[i].x - nx * h, rz = pts[i].z - nz * h;
    pos.set([lx, groundY(lx, lz) + lift, lz, rx, groundY(rx, rz) + lift, rz], i * 6);
    uv.set([0, dist / vLen, 1, dist / vLen], i * 4);
    if (i) { const k = (i - 1) * 2; idx.push(k, k + 1, k + 2, k + 1, k + 3, k + 2); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

// Textura de la ruta guía: banda del color de la ruta con bordes oscuros y una flecha blanca que
// apunta en el sentido de la marcha (como la línea de navegación de un mapa de carretera).
function arrowTexture(color) {
  const c = document.createElement('canvas');
  c.width = 128; c.height = 256;
  const g = c.getContext('2d');
  g.fillStyle = `#${color.toString(16).padStart(6, '0')}`; g.fillRect(0, 0, 128, 256);
  g.fillStyle = 'rgba(0, 0, 0, .45)'; g.fillRect(0, 0, 10, 256); g.fillRect(118, 0, 10, 256);
  g.fillStyle = '#3b2a00';                             // flecha oscura: sobre amarillo, el blanco no se lee
  g.beginPath();
  g.moveTo(64, 62); g.lineTo(106, 128); g.lineTo(106, 170); g.lineTo(64, 104); g.lineTo(22, 170); g.lineTo(22, 128);
  g.closePath(); g.fill();
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  return tex;
}
const ROUTE_POV_W = 0.13;        // ancho de la ruta guía en POV: más o menos el ancho del astronauta

function drawRoute() {
  for (const o of routeGroup.children) { o.geometry.dispose(); o.material.map?.dispose(); o.material.dispose(); }
  routeGroup.clear();
  const pov = S.pov;
  S.routes.forEach((route, k) => {
    const p = route.path;
    if (p.length < 2) return;
    const sel = k === S.sel;
    const step = pov ? 1 : 2, lift = pov ? povLift() + 0.004 : sel ? 5 : 4;   // en POV, pegada al suelo
    const pts = [];
    for (let j = 0; j < p.length; j += step) pts.push(cellWorld(p[j], lift));
    const last = cellWorld(p[p.length - 1], lift);
    if (!pts[pts.length - 1].equals(last)) pts.push(last);
    if (pov) {
      // En POV: cinta ancha tumbada en el suelo; la ruta elegida lleva flechas en el sentido de la marcha.
      const smooth = new THREE.CatmullRomCurve3(pts).getPoints(pts.length * 8);
      const w = ROUTE_POV_W * (sel ? 1 : 0.5);
      const m = new THREE.MeshBasicMaterial({
        color: sel ? 0xffffff : ROUTE_COLORS[k], map: sel ? arrowTexture(ROUTE_COLORS[k]) : null,
        side: THREE.DoubleSide, fog: false,
        depthTest: false, depthWrite: false,             // el relieve nunca tapa la ruta
      });
      const ribbon = new THREE.Mesh(ribbonGeometry(smooth, w, lift + (sel ? 0.001 : 0), w * 2.4), m);
      ribbon.frustumCulled = false;
      ribbon.renderOrder = sel ? 2 : 1;
      routeGroup.add(ribbon);
      return;
    }
    const radius = sel ? 4.6 : 2;
    const tube = new THREE.Mesh(
      new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), Math.max(16, pts.length * 3), radius, 6, false),
      new THREE.MeshBasicMaterial({ color: ROUTE_COLORS[k], fog: false, depthTest: false, depthWrite: false }),   // el relieve nunca la tapa
    );
    tube.renderOrder = sel ? 2 : 1;
    routeGroup.add(tube);
  });
}

function routeStats(p, cum) {
  const total = cum[p.length - 1];
  let hours = 0, hSum = 0, hMax = 0, sMax = 0, tMin = Infinity, tMax = -Infinity, climb = 0, drop = 0;
  for (let k = 0; k < p.length; k++) {
    const i = p[k];
    if (k) {
      const dz = S.terrain.elev[i] - S.terrain.elev[p[k - 1]];
      if (dz > 0) climb += dz; else drop -= dz;
    }
    const seg = k ? cum[k] - cum[k - 1] : 0;
    hours += seg / speedAt(i);
    hSum += S.hazard[i] * seg;
    hMax = Math.max(hMax, S.hazard[i]);
    sMax = Math.max(sMax, S.terrain.slope[i]);
    const t = tempAt(i);
    tMin = Math.min(tMin, t); tMax = Math.max(tMax, t);
  }
  return { total, hours, hMean: total ? hSum / total : S.hazard[p[0]], hMax, sMax, tMin, tMax, climb, drop };
}

function updateStats() {
  const el = $('stats');
  if (!S.path) { el.innerHTML = '<p class="hint">Fija A y B para calcular la ruta.</p>'; return; }
  const stats = S.routes.map((r) => routeStats(r.path, r.cum));
  const cards = stats.map((st, k) => `
    <button class="rcard ${k === S.sel ? 'sel' : ''}" data-k="${k}" title="Elegir esta ruta">
      <b><i style="background:${ROUTE_CSS[k]}"></i>${ROUTE_NAMES[k]}</b>
      <span>${st.total.toFixed(1)} km · ${fmtDur(st.hours)}</span>
      <span>riesgo ${(st.hMean * 100).toFixed(0)}% · máx ${st.sMax.toFixed(0)}°</span>
    </button>`).join('');
  const st = stats[S.sel], p = S.path;
  const a = p[0], b = p[p.length - 1];
  const straight = Math.hypot(((b % N) - (a % N)) * cellKmX(((((a / N) | 0) + ((b / N) | 0)) / 2) | 0), (((b / N) | 0) - ((a / N) | 0)) * cellKmY);
  const cls = st.hMean < 0.2 ? 'ok' : st.hMean < 0.45 ? 'warn' : 'bad';
  const lbl = st.hMean < 0.2 ? 'Bajo' : st.hMean < 0.45 ? 'Moderado' : 'Alto';
  el.innerHTML = `
    <div class="routes ${stats.length < 2 ? 'single' : ''}">${cards}</div>
    ${stats.length < 2 ? '<p class="hint" style="margin-bottom:6px">No hay una alternativa claramente distinta para estos puntos.</p>' : ''}
    <span>Distancia</span><b>${st.total.toFixed(1)} km</b>
    <span>Línea recta</span><b>${straight.toFixed(1)} km</b>
    <span>Tiempo estimado</span><b>${fmtDur(st.hours)}</b>
    <span>Riesgo medio</span><b class="${cls}">${lbl} (${(st.hMean * 100).toFixed(0)}%)</b>
    <span>Riesgo máximo</span><b>${(st.hMax * 100).toFixed(0)}%</b>
    <span>Pendiente máxima</span><b class="${st.sMax > slopeLimit() ? 'bad' : ''}">${st.sMax.toFixed(1)}° (límite ${slopeLimit().toFixed(0)}°)</b>
    <span>Subida / bajada</span><b>+${st.climb.toFixed(0)} m / −${st.drop.toFixed(0)} m</b>
    <span>Temperatura (${fmtHour(S.hour)})</span><b>${st.tMin.toFixed(0)} a ${st.tMax.toFixed(0)} °C</b>`;
}
$('stats').addEventListener('click', (e) => {
  const card = e.target.closest('.rcard');
  if (card) selectRoute(+card.dataset.k);
});

// Punto de la ruta más cercano a (x, z) y distancia a él en km.
function nearestOnRoute(x, z) {
  const p = S.path;
  let best = Infinity, k = 0;
  for (let j = 0; j < p.length; j++) {
    const r = (p[j] / N) | 0, c = p[j] % N;
    const dx = ((c + 0.5) / N - 0.5) * W - x, dz = ((r + 0.5) / N - 0.5) * H - z;
    const d = dx * dx + dz * dz;
    if (d < best) { best = d; k = j; }
  }
  return { k, offKm: Math.sqrt(best) / U };
}

// Posición (x, z) sobre la ruta elegida a `km` del inicio (sin tocar el estado de la travesía).
function pointAtKm(km) {
  const p = S.path, cum = S.cum;
  let lo = 0, hi = p.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= km) lo = m; else hi = m; }
  const span = cum[hi] - cum[lo], f = span > 0 ? clamp((km - cum[lo]) / span, 0, 1) : 0;
  const a = cellWorld(p[lo]), b = cellWorld(p[hi]);
  return { x: a.x + (b.x - a.x) * f, z: a.z + (b.z - a.z) * f };
}

// ---------- Tramos de la ruta: checkpoints que el astronauta confirma con el gesto ----------
// La ruta se parte donde gira de verdad (y, si es recta, en tramos regulares). Cada tramo acaba en
// un checkpoint: al llegar, el astronauta extiende la mano, se confirma y se da la siguiente
// instrucción. Así el guía por voz da un paso a la vez en lugar de una ruta entera.
const LEG_TURN_DEG = 25;         // cambio de rumbo que se considera un giro
const LEG_MAX = 9;

function totalKm() { return S.path ? S.cum[S.path.length - 1] : 0; }

// Rumbo de la ruta a `km` del inicio, mirando 250 m a cada lado.
function bearingAtKm(km) {
  const total = totalKm();
  const a = pointAtKm(clamp(km - 0.25, 0, total)), b = pointAtKm(clamp(km + 0.25, 0, total));
  return Math.hypot(b.x - a.x, b.z - a.z) > 1e-4 ? bearingDeg(b.x - a.x, b.z - a.z) : null;
}
const cellAtKm = (km) => { const q = pointAtKm(km); return cellFromWorld(q.x, q.z); };
const angleDiff = (b, a) => (b == null || a == null ? 0 : ((b - a + 540) % 360) - 180);

function buildLegs() {
  S.legs = []; S.legIdx = 0;
  if (!S.path || S.path.length < 2) return;
  const total = totalKm();
  const minKm = Math.max(0.6, total / 12);
  const marks = [];
  let refB = bearingAtKm(0), lastKm = 0;
  for (let km = 0.2; km < total - minKm * 0.5; km += 0.1) {
    const b = bearingAtKm(km);
    if (b == null) continue;
    if (refB == null) { refB = b; continue; }
    if (Math.abs(angleDiff(b, refB)) >= LEG_TURN_DEG && km - lastKm >= minKm) {
      marks.push(km); lastKm = km; refB = b;
    }
  }
  // Ruta casi recta: se parte en tres tramos para que haya checkpoints intermedios.
  if (marks.length < 2 && total > 1.5) { marks.length = 0; marks.push(total / 3, (2 * total) / 3); }
  while (marks.length > LEG_MAX - 1) marks.splice(Math.floor(marks.length / 2), 1);   // demasiados giros: se quitan los del medio
  const kms = [...marks, total];
  S.legs = kms.map((km, idx) => {
    const startKm = idx ? kms[idx - 1] : 0;
    const bearing = bearingAtKm(Math.min(total, startKm + 0.3));
    const turn = idx ? angleDiff(bearing, bearingAtKm(Math.max(0, startKm - 0.3))) : 0;
    return { km, startKm, cell: cellAtKm(km), bearing, turn, last: idx === kms.length - 1 };
  });
}

// Cómo se llama el terreno del checkpoint, para que la instrucción diga a dónde se va.
function terrainName(i) {
  if (S.blocked[i]) return 'el desvío señalizado';
  if (S.terrain.slope[i] > 15) return 'la ladera';
  const h = S.hazard[i];
  if (h >= 0.45) return 'el campo de rocas';
  if (h >= 0.2) return 'el terreno irregular';
  if (S.terrain.tiMap[i] < 150) return 'el depósito de arena fina';
  return 'el terreno firme';
}

function turnText(deg) {
  const side = deg > 0 ? 'derecha' : 'izquierda';
  const a = Math.abs(deg);
  if (a < 10) return 'sigue recto';
  if (a < 35) return `gira ligeramente a la ${side}`;
  if (a < 100) return `gira a la ${side}`;
  return `gira bruscamente a la ${side}`;
}

// Instrucción del tramo `idx`: giro, destino, rumbo y distancia.
function legInstruction(idx) {
  const leg = S.legs[idx];
  if (!leg) return 'Travesía completada.';
  const dist = Math.max(0, leg.km - leg.startKm);
  const rumbo = leg.bearing != null
    ? `, rumbo ${COMPASS[Math.round(leg.bearing / 45) % 8]} ${leg.bearing.toFixed(0).padStart(3, '0')}°`
    : '';
  const dest = leg.last ? 'el punto B' : terrainName(leg.cell);
  const t = `${turnText(leg.turn)} hacia ${dest}${rumbo}, a ${fmtKm(dist)}`;
  return t[0].toUpperCase() + t.slice(1);
}

// El gesto DELANTE se ha mantenido hasta el 100 %: se anota el checkpoint y se da el paso siguiente.
function confirmCheckpoint() {
  if (!S.terrain) return;
  if (!S.legs.length) {
    logEvent('Gesto de confirmación sin ruta activa', 'cp');
    flash('done', 'Gesto confirmado · sin ruta que avanzar');
    toast('Gesto confirmado, pero no hay ruta: fija A y B');
    return;
  }
  if (S.legIdx >= S.legs.length) {
    flash('done', 'Travesía ya completada');
    return;
  }
  const n = S.legIdx + 1;
  const leg = S.legs[S.legIdx];
  const st = navState();
  const off = st && st.doneKm != null ? leg.km - st.doneKm : null;
  const where = off != null && off > 0.15 ? ` (a ${fmtKm(off)} del punto)` : '';
  logEvent(`Checkpoint ${n} alcanzado y confirmado con éxito${where}`, 'cp');
  S.legIdx++;
  const done = S.legIdx >= S.legs.length;
  const next = done ? 'Ruta completada: has llegado al punto B.' : `Ruta actualizada. ${legInstruction(S.legIdx)}.`;
  flash('done', `✔ Checkpoint ${n} confirmado`);
  toast(done ? 'Último checkpoint confirmado' : `Checkpoint ${n} confirmado · siguiente instrucción`);
  speak(next);
  if (!done) logEvent(`Instrucción: ${legInstruction(S.legIdx)}`, '');
  renderLeg(navState());
  updateAstronaut();
}

function renderLeg(st) {
  const el = $('legBox');
  if (!el) return;
  if (!S.legs.length) {
    el.innerHTML = '<small>Sin ruta: control de misión debe fijar A y B para tener checkpoints que confirmar.</small>';
    return;
  }
  if (S.legIdx >= S.legs.length) {
    el.innerHTML = `<b class="done">✔ Ruta completada</b><small>${S.legs.length} checkpoints confirmados</small>`;
    return;
  }
  const leg = S.legs[S.legIdx];
  const left = st && st.doneKm != null ? leg.km - st.doneKm : null;
  const near = left != null && left <= 0.15;
  el.innerHTML = `
    <b>Checkpoint ${S.legIdx + 1} de ${S.legs.length} · ${fmtCell(leg.cell)}</b>
    <small>${legInstruction(S.legIdx)}</small>
    <small class="${near ? 'late' : ''}">${left == null ? 'Posición desconocida' : near
      ? 'Has llegado: extiende la mano para confirmar'
      : `Faltan ${fmtKm(left)}`}</small>`;
}

// Estado de navegación del astronauta, común a las dos vistas. La posición viene del teléfono
// si la demo está activa y, si no, de la travesía simulada sobre la ruta.
function navState() {
  if (!D.on && !S.path) return null;
  let x, z, i, k = 0, offKm = 0, doneKm = 0;
  if (D.on) {
    x = D.tx; z = D.tz; i = cellFromWorld(x, z);
    if (S.path) { ({ k, offKm } = nearestOnRoute(x, z)); doneKm = S.cum[k]; }
  } else {
    const rp = routePos(S.progressKm);
    x = rp.x; z = rp.z; k = rp.k; doneKm = S.progressKm;
    i = rp.f > 0.5 ? S.path[rp.k2] : S.path[rp.k];
  }
  const st = {
    live: D.on, x, z, i, offKm, doneKm: S.path ? doneKm : null, remainKm: null, remainH: null, bearing: null, arrived: false,
    hazard: S.hazard[i], slope: S.terrain.slope[i], temp: tempAt(i), elev: S.terrain.elev[i],
  };
  if (S.path) {
    const p = S.path, cum = S.cum, total = cum[p.length - 1];
    let h = 0;
    for (let j = k + 1; j < p.length; j++) h += (cum[j] - cum[j - 1]) / speedAt(p[j]);
    h -= Math.max(0, doneKm - cum[k]) / speedAt(i);
    st.remainKm = Math.max(0, total - doneKm) + offKm;
    st.remainH = Math.max(0, h + offKm / speedAt(i));
    // Rumbo: hacia la ruta si se ha salido de ella, si no hacia un punto 400 m más adelante.
    const tgt = pointAtKm(Math.min(total, offKm > 0.15 ? cum[k] + 0.2 : doneKm + 0.4));
    if (Math.hypot(tgt.x - x, tgt.z - z) > 1e-3) st.bearing = bearingDeg(tgt.x - x, tgt.z - z);
    st.arrived = total - doneKm < 0.15 && offKm < 0.3;
  } else if (S.B >= 0) {
    const b = cellWorld(S.B);
    st.remainKm = Math.hypot(b.x - x, b.z - z) / U;
    st.bearing = bearingDeg(b.x - x, b.z - z);
    st.arrived = st.remainKm < 0.2;
  }
  return st;
}

function updateAstronaut() {
  const el = $('telemetry');
  const sim = !!S.path && !D.on;
  astro.visible = sim && !S.pov;
  if (sim) { const rp = routePos(S.progressKm); astro.position.set(rp.x, groundY(rp.x, rp.z) + 16, rp.z); }
  if (!D.on && (walkedKey !== (walkedKey = `${S.sel}|${S.pov}|${S.exag}|${S.path ? S.progressKm.toFixed(3) : ''}`))) rebuildTrail();
  const st = navState();
  updateHud(st);
  renderLeg(st);
  if (!st) { el.innerHTML = '<p class="hint">Sin travesía activa.</p>'; return; }
  const walked = st.live ? D.walkedM / 1000 : S.odometer + S.progressKm;
  const acc = st.live ? D.link.acc : null;
  el.innerHTML = `
    <span>Posición desde</span><b class="${st.live ? (D.link.connected ? 'ok' : 'bad') : ''}">${st.live ? 'Teléfono (en vivo)' : 'Simulación'}</b>
    <span>Hora solar local</span><b>${fmtHour(S.hour)}</b>
    <span>Posición</span><b>${fmtCell(st.i)}</b>
    <span>Recorrido</span><b>${fmtKm(walked)}</b>
    ${st.remainKm != null ? `<span>Restante</span><b>${fmtKm(st.remainKm)}${st.remainH != null ? ` · ${fmtDur(st.remainH)}` : ''}</b>` : ''}
    ${st.live && S.path ? `<span>Desvío de la ruta</span><b class="${st.offKm > 0.5 ? 'bad' : st.offKm > 0.2 ? 'warn' : 'ok'}">${fmtKm(st.offKm)}</b>` : ''}
    ${!st.live
      ? `<span>Velocidad</span><b>${speedAt(st.i).toFixed(1)} km/h</b>`
      : D.mode === 'step'
        ? `<span>Pasos · rumbo</span><b>${D.steps} · ${D.compass != null ? `${D.compass.toFixed(0)}°` : 'sin brújula'}</b>`
        : `<span>Señal GPS</span><b class="${D.link.weak ? 'warn' : ''}">${acc != null ? `±${acc.toFixed(0)} m` : '—'}</b>`}
    <span>Riesgo local</span><b class="${hzClass(st.hazard)}">${(st.hazard * 100).toFixed(0)}%</b>
    <span>Pendiente</span><b>${st.slope.toFixed(1)}°</b>
    <span>Elevación</span><b>${st.elev.toFixed(0)} m</b>
    <span>Temperatura</span><b>${st.temp.toFixed(0)} °C</b>`;
}

// Vista del astronauta: solo lo necesario para avanzar (rumbo, distancia, avisos y entorno inmediato).
function updateHud(st) {
  if (S.view !== 'astro') return;
  const el = $('hudBody');
  if (!st) {
    el.innerHTML = '<p class="hint">Sin travesía activa. Control de misión debe fijar la ruta, o activa la demo para seguir tu posición con el teléfono.</p>';
    return;
  }
  const alerts = [];
  if (st.live && !D.link.connected) alerts.push(['bad', D.link.everConnected ? 'Sin señal del teléfono' : 'Teléfono sin conectar: escanea el código QR']);
  else if (st.live && D.mode === 'gps' && D.link.weak) alerts.push(['warn', `GPS impreciso (±${D.link.acc.toFixed(0)} m)`]);
  if (st.slope > slopeLimit()) alerts.push(['bad', `Pendiente de ${st.slope.toFixed(0)}°, por encima del límite`]);
  if (st.hazard >= 0.45) alerts.push(['bad', 'Riesgo alto: avanza con precaución']);
  else if (st.hazard >= 0.2) alerts.push(['warn', 'Riesgo moderado del terreno']);
  if (st.offKm > 0.25) alerts.push([st.offKm > 0.6 ? 'bad' : 'warn', `Fuera de ruta: ${fmtKm(st.offKm)}`]);
  if (st.temp < -70) alerts.push(['warn', `Frío extremo: ${st.temp.toFixed(0)} °C`]);
  if (st.remainKm == null) alerts.push(['warn', 'Sin destino: control de misión debe fijar B']);
  if (st.arrived) alerts.push(['ok', 'Destino alcanzado']);
  if (!alerts.length) alerts.push(['ok', 'Todo en orden']);
  const order = { bad: 0, warn: 1, ok: 2 };
  alerts.sort((a, b) => order[a[0]] - order[b[0]]);
  const dir = st.bearing != null
    ? `<svg viewBox="-40 -40 80 80" aria-hidden="true">
         <circle r="36" fill="none" stroke="currentColor" stroke-opacity=".25" stroke-width="2"/>
         <text y="-25" text-anchor="middle" font-size="10" fill="currentColor" opacity=".6">N</text>
         <path d="M0 -22 L11 13 L0 6 L-11 13 Z" fill="#22d3ee" transform="rotate(${st.bearing.toFixed(0)})"/>
       </svg>
       <b>${COMPASS[Math.round(st.bearing / 45) % 8]}</b><small>rumbo ${st.bearing.toFixed(0).padStart(3, '0')}°</small>`
    : '<small>Sin rumbo</small>';
  el.innerHTML = `
    <div class="hud-src"><i class="dot ${st.live ? (D.link.connected ? 'ok' : 'bad') : ''}"></i>${st.live ? 'Posición en vivo · teléfono' : 'Posición simulada'}</div>
    <div class="hud-main">
      <div class="hud-dir">${dir}</div>
      <div class="hud-kpi"><small>Hasta B</small><b>${st.remainKm != null ? fmtKm(st.remainKm) : '—'}</b><small>${st.remainH != null ? `≈ ${fmtDur(st.remainH)}` : ''}</small></div>
    </div>
    <ul class="hud-alerts">${alerts.slice(0, 3).map(([c, t]) => `<li class="${c}">${t}</li>`).join('')}</ul>
    <div class="hud-grid">
      <div><small>Temperatura</small><b>${st.temp.toFixed(0)} °C</b></div>
      <div><small>Pendiente</small><b>${st.slope.toFixed(0)}°</b></div>
      <div><small>Hora solar</small><b>${fmtHour(S.hour)}</b></div>
      <div><small>Riesgo</small><b class="${hzClass(st.hazard)}">${(st.hazard * 100).toFixed(0)}%</b></div>
    </div>`;
}

function updateButtons() {
  const has = !!S.path && S.path.length > 1;
  $('btnPlay').disabled = !has || D.on;
  $('btnPlay').textContent = S.playing ? '⏸ Pausar' : '▶ Iniciar';
  $('simRow').hidden = D.on;                           // con la demo, la posición la da el teléfono
  $('btnPov').disabled = !has && !D.on;
  $('btnPov').textContent = S.pov ? '🗺 Volver al mapa' : '👁 Vista POV';
  $('btnPov').classList.toggle('active', S.pov);
  document.querySelectorAll('.fb').forEach((b) => { b.disabled = !has && !D.on; });
  $('btnDemo').classList.toggle('active', D.on);
  $('btnDemo').textContent = D.on ? '📱 Demo activa · salir' : '📱 Demo';
  $('btnDemoRoute').disabled = S.B < 0;
  $('btnA').classList.toggle('active', S.pick === 'A');
  $('btnB').classList.toggle('active', S.pick === 'B');
  $('pickHint').textContent = S.pov
    ? 'Vista POV: arrastra para girar la cámara alrededor del astronauta, rueda para acercarla, doble clic para volver detrás.'
    : `Haz clic en el mapa para fijar el punto ${S.pick}.`;
  $('coordA').textContent = S.A >= 0 ? fmtCell(S.A) : '—';
  $('coordB').textContent = S.B >= 0 ? fmtCell(S.B) : '—';
}

function placePins() {
  const s = markerScale();
  for (const pin of [pinA, pinB, pinP, pinSos]) pin.scale.setScalar(s);
  pinSos.visible = !!S.emergency;
  if (S.emergency) pinSos.position.set(S.emergency.x, groundY(S.emergency.x, S.emergency.z), S.emergency.z);
  pinA.visible = S.A >= 0;
  pinB.visible = S.B >= 0;
  pinP.visible = true;
  pinP.position.copy(cellWorld(cellOfLatLon(LANDING.lat, LANDING.lon)));
  if (S.A >= 0) pinA.position.copy(cellWorld(S.A));
  if (S.B >= 0) pinB.position.copy(cellWorld(S.B));
}

function setPoint(cell) {
  const settingA = S.pick === 'A';
  if (settingA) { S.A = cell; S.pick = 'B'; } else { S.B = cell; }
  S.playing = false; S.odometer = 0;
  placePins();
  if (settingA && D.on) demoReset(true);              // el astronauta en vivo parte del nuevo A
  if (!computeRoute()) { clearRoutes(); drawRoute(); updateStats(); updateAstronaut(); updateButtons(); }
}

function addFeedback(type) {
  if (!S.path && !D.on) return;
  const def = FB[type];
  let here, cell;
  if (D.on) {                                          // se registra donde está el teléfono
    here = liveCell();
    const k = S.path ? nearestOnRoute(D.tx, D.tz).k : -1;
    cell = def.ahead && k >= 0 ? S.path[Math.min(S.path.length - 1, k + 5)] : here;
  } else {
    const k = currentIndex();
    here = currentCell();
    cell = def.ahead ? S.path[Math.min(S.path.length - 1, k + 5)] : here;
  }
  S.feedback.push({ type, cell, hour: S.hour });
  saveFeedback();
  rebuildFields();
  refreshTexture();
  if (S.B >= 0 && (S.path || D.on)) {
    S.odometer += S.progressKm;
    const ok = computeRoute(here);
    toast(ok ? `${def.label}: ruta recalculada` : `${def.label}: sin ruta alternativa`);
    if (!ok) S.playing = false;
  } else {
    toast(`${def.label}: registrado`);
  }
  updateButtons();
  updateAstronaut();
}

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 2600);
}

function setHour(h, fromSlider) {
  const before = Math.floor(S.hour * 4);
  S.hour = ((h % 24) + 24) % 24;
  $('hourOut').textContent = fmtHour(S.hour);
  if (!fromSlider) $('hour').value = (Math.floor(S.hour * 4) / 4).toString();
  if (fromSlider || Math.floor(S.hour * 4) !== before) {
    S.thermal.update(Math.floor(S.hour * 4) / 4);
    updateEnvironment();
    if (S.overlay === 'temp' && !S.pov) refreshTexture();
    updateStats();
  }
}

// Iluminación de la escena según la posición real del Sol (hora y estación) y resumen térmico.
const NIGHT = new THREE.Color(0x8fa6ff), DAY = new THREE.Color(0xffffff);
const SKY_NIGHT = new THREE.Color(0x05060c), SKY_DAY = new THREE.Color(0xc9a380);   // cielo marciano
function updateEnvironment() {
  const s = S.thermal.sunVector(S.hour);
  const day = clamp((s.u + 0.08) / 0.3, 0, 1);
  ambient.color.copy(NIGHT).lerp(DAY, day);
  ambient.intensity = 0.55 + 1.05 * day;
  sun.intensity = 2.4 * Math.max(0, s.u) ** 0.7;
  sun.position.set(s.e, Math.max(s.u, 0.02), -s.n).multiplyScalar(2000);
  if (S.pov) {
    scene.background.copy(SKY_NIGHT).lerp(SKY_DAY, day);
    scene.fog.color.copy(scene.background);
  } else {
    scene.background.copy(MAP_BG);
  }
  let lo = Infinity, hi = -Infinity;
  const f = S.thermal.field;
  for (let i = 0; i < f.length; i++) { if (f[i] < lo) lo = f[i]; if (f[i] > hi) hi = f[i]; }
  const alt = (Math.asin(clamp(s.u, -1, 1)) * 180) / Math.PI;
  $('envInfo').textContent = `${alt > 0 ? `Sol a ${alt.toFixed(0)}° sobre el horizonte` : 'Noche'} · suelo entre ${lo.toFixed(0)} y ${hi.toFixed(0)} °C`;
}

// ---------- Vista POV ----------
const pov = { yaw: 0, yawOff: 0, pitchOff: 0, saved: null, dist: POV_DIST, lastX: 0, lastZ: 0, swing: 0, phase: 0 };
const povLift = () => 0.02 + 0.03 * S.exag;   // el parche va por encima de la malla global para que no se crucen
const MARS_TINT = 0xe6b48c;                    // las imágenes CTX son en gris: en POV se tiñen de tono marciano

function shapePatch() {
  const pos = patchGeo.attributes.position;
  const lift = povLift();
  for (let i = 0; i < pos.count; i++) {
    pos.setY(i, groundY(patch.position.x + pos.getX(i), patch.position.z + pos.getZ(i)) + lift);
  }
  pos.needsUpdate = true;
  patchGeo.computeVertexNormals();
  patchGeo.computeBoundingSphere();
}

// Carga imagen CTX a ~10 m/px (nivel 12) para los 16 km alrededor del astronauta.
async function loadPatch(x, z) {
  patchState.loading = true;
  const half = (PATCH_KM * U) / 2;
  const cx = clamp(x, -W / 2 + half, W / 2 - half), cz = clamp(z, -H / 2 + half, H / 2 - half);
  const box = { lonMin: lonOfX(cx - half), lonMax: lonOfX(cx + half), latMax: latOfZ(cz - half), latMin: latOfZ(cz + half) };
  const res = await loadMosaic('ctx', TS, null, { z: 12, box });
  patchState.loading = false;
  if (!S.pov) return;
  patchCanvas.getContext('2d').drawImage(res.canvas, 0, 0);
  patchTex.needsUpdate = true;
  patch.position.set(cx, 0, cz);
  shapePatch();
  patch.visible = true;
  patchState.ready = true;
}

function setPov(on) {
  if (on === S.pov || (on && !S.path && !D.on)) return;
  S.pov = on;
  live.visible = D.on && !on;                          // en POV se ve el astronauta 3D en su lugar
  hero.visible = on;
  rebuildTrail();
  controls.enabled = !on;
  if (on) {
    pov.saved = { pos: camera.position.clone(), target: controls.target.clone() };
    pov.yawOff = 0; pov.pitchOff = 0; pov.yaw = null;
    camera.fov = 70;
    scene.fog = new THREE.Fog(0x000000, 40, 1500);      // bruma del horizonte
    patchState.ready = false;
  } else {
    camera.fov = 45;
    camera.position.copy(pov.saved.pos);
    controls.target.copy(pov.saved.target);
    scene.fog = null;
    patch.visible = false;
  }
  mesh.material.color.set(on ? MARS_TINT : 0xffffff);
  patch.material.color.set(MARS_TINT);
  camera.updateProjectionMatrix();
  updateEnvironment();
  refreshTexture();
  placePins(); placeFeedbackMarkers(); placeWaypointMarkers(); drawRoute(); updateAstronaut(); updateButtons();
}

function updatePov(dt, now) {
  let here, target = null;
  if (D.on) {
    // Demo: la cámara sigue al teléfono y mira en la dirección en la que camina.
    here = { x: D.x, z: D.z };
    target = D.heading;
  } else {
    const total = S.cum[S.cum.length - 1];
    here = routePos(S.progressKm);
    // Rumbo: hacia un punto 0.6 km más adelante (o desde 0.6 km atrás si ya se llegó al final).
    const ahead = S.progressKm + 0.6 <= total ? routePos(S.progressKm + 0.6) : here;
    const back = ahead === here ? routePos(Math.max(0, total - 0.6)) : here;
    const dx = ahead.x - back.x, dz = ahead.z - back.z;
    if (Math.hypot(dx, dz) > 1e-3) target = Math.atan2(dx, dz);
  }
  if (target !== null) {
    if (pov.yaw === null) pov.yaw = target;
    const diff = Math.atan2(Math.sin(target - pov.yaw), Math.cos(target - pov.yaw));
    pov.yaw += diff * Math.min(1, dt * 2.5);           // giro suavizado
  } else if (pov.yaw === null) pov.yaw = 0;
  // Astronauta en el punto actual, mirando hacia donde avanza (en la demo, hacia donde apunta el móvil:
  // al dar un paso atrás o de lado se desplaza sin girarse).
  const gy = groundY(here.x, here.z) + povLift();
  hero.position.set(here.x, gy, here.z);
  hero.rotation.y = pov.yaw;
  const moving = Math.hypot(here.x - pov.lastX, here.z - pov.lastZ) > 1e-4;
  pov.lastX = here.x; pov.lastZ = here.z;
  pov.swing += ((moving ? 1 : 0) - pov.swing) * Math.min(1, dt * 8);
  if (moving) pov.phase += dt * 9;
  const sw = Math.sin(pov.phase) * 0.7 * pov.swing;    // balanceo de brazos y piernas al andar
  const { legs, arms } = hero.userData;
  legs[0].rotation.x = sw; legs[1].rotation.x = -sw;
  arms[0].rotation.x = -sw * 0.8; arms[1].rotation.x = sw * 0.8;

  // Cámara en tercera persona: detrás y algo por encima, mirando justo sobre el casco.
  const yaw = pov.yaw + pov.yawOff, pitch = clamp(pov.pitchOff - 0.22, -1.3, 0.9);
  const ty = gy + ASTRO_H * 1.2;
  const dx = Math.sin(yaw) * Math.cos(pitch), dy = Math.sin(pitch), dz = Math.cos(yaw) * Math.cos(pitch);
  const cx = here.x - dx * pov.dist, cz = here.z - dz * pov.dist;
  const cy = Math.max(ty - dy * pov.dist, groundY(cx, cz) + povLift() + 0.03);   // nunca bajo el suelo
  camera.position.set(cx, cy, cz);
  camera.lookAt(here.x, ty, here.z);

  // Parche de detalle: se recarga al alejarse más de 4 km de su centro.
  if (now - patchState.lastCheck > 500 && !patchState.loading) {
    patchState.lastCheck = now;
    const far = Math.hypot(here.x - patch.position.x, here.z - patch.position.z) > 4 * U;
    if (!patchState.ready || far) loadPatch(here.x, here.z);
  }
}

$('btnPov').onclick = () => setPov(!S.pov);
addEventListener('keydown', (e) => { if (e.key === 'Escape' && S.pov) setPov(false); });

// ---------- Interacción ----------
const ray = new THREE.Raycaster();
const ndc = new THREE.Vector2();
// Intersección del rayo del cursor con el terreno, avanzando sobre el mapa de alturas.
function pickCell(ev) {
  const rect = canvas.getBoundingClientRect();
  ndc.set(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
  ray.setFromCamera(ndc, camera);
  const o = ray.ray.origin, d = ray.ray.direction;
  const top = heightY(S.terrain.elevMax) + 1;
  let t = 0;
  if (o.y > top) {
    if (d.y >= 0) return -1;
    t = (o.y - top) / -d.y;
  }
  let prev = t;
  for (let n = 0; n < 20000; n++) {
    const x = o.x + d.x * t, z = o.z + d.z * t, y = o.y + d.y * t;
    if (y < -5 || t > 9000) return -1;
    if (Math.abs(x) <= W / 2 && Math.abs(z) <= H / 2 && y <= groundY(x, z)) {
      let a = prev, b = t;
      for (let k = 0; k < 10; k++) {
        const m = (a + b) / 2;
        if (o.y + d.y * m <= groundY(o.x + d.x * m, o.z + d.z * m)) b = m; else a = m;
      }
      return cellFromWorld(o.x + d.x * b, o.z + d.z * b);
    }
    prev = t;
    t += 0.5 + t * 0.002;
  }
  return -1;
}

let down = null;
canvas.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, lx: e.clientX, ly: e.clientY }; });
canvas.addEventListener('pointerup', (e) => {
  if (!down || !S.terrain) return;
  const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
  down = null;
  if (moved > 5 || e.button !== 0 || S.pov || S.view === 'astro') return;   // en POV y en la vista del astronauta el clic no cambia A ni B
  const cell = pickCell(e);
  if (cell >= 0) setPoint(cell);
});
canvas.addEventListener('dblclick', () => { if (S.pov) { pov.yawOff = 0; pov.pitchOff = 0; pov.dist = POV_DIST; } });
canvas.addEventListener('wheel', (e) => {              // en POV la rueda acerca o aleja la cámara del astronauta
  if (!S.pov) return;
  e.preventDefault();
  pov.dist = clamp(pov.dist * Math.exp(e.deltaY * 0.0012), 0.3, 3);
}, { passive: false });

let lastHover = 0;
canvas.addEventListener('pointermove', (e) => {
  if (!S.terrain) return;
  if (S.pov && down && e.buttons) {                    // mirar alrededor
    pov.yawOff += (e.clientX - down.lx) * 0.005;
    pov.pitchOff = clamp(pov.pitchOff + (e.clientY - down.ly) * 0.004, -1.2, 1.2);
    down.lx = e.clientX; down.ly = e.clientY;
    return;
  }
  if (e.buttons || S.view === 'astro' || performance.now() - lastHover < 70) return;
  lastHover = performance.now();
  const i = pickCell(e);
  const el = $('hover');
  if (i < 0) { el.classList.remove('on'); return; }
  el.textContent = `${fmtCell(i)} · ${S.terrain.elev[i].toFixed(0)} m · pendiente ${S.terrain.slope[i].toFixed(1)}° (${S.terrain.fine[i] ? 'CTX 20 m' : 'HRSC 200 m'}) · riesgo ${(S.hazard[i] * 100).toFixed(0)}% · ${tempAt(i).toFixed(0)} °C`;
  el.classList.add('on');
});
canvas.addEventListener('pointerleave', () => $('hover').classList.remove('on'));

$('btnA').onclick = () => { S.pick = 'A'; updateButtons(); };
$('btnB').onclick = () => { S.pick = 'B'; updateButtons(); };
$('btnClear').onclick = () => {
  S.A = S.B = -1; S.pick = 'A'; S.playing = false; S.odometer = 0;
  clearRoutes();
  if (S.pov) setPov(false);
  placePins(); drawRoute(); updateStats(); updateAstronaut(); updateButtons();
};
for (const id of ['wSafety', 'wTemp']) {
  $(id).oninput = () => { $(`${id}Out`).textContent = `${$(id).value}%`; };
  $(id).onchange = () => {
    if (S.overlay === 'hazard') refreshTexture();      // el límite de pendiente depende de la seguridad
    if (S.path || (S.A >= 0 && S.B >= 0)) { S.odometer += S.progressKm; computeRoute(S.path ? currentCell() : undefined); }
  };
}
$('overlay').onchange = (e) => { S.overlay = e.target.value; refreshTexture(); };
$('baseLayer').onchange = async (e) => {
  const name = e.target.value;
  if (!S.canvases[name]) {
    toast('Descargando mosaico…');
    S.canvases[name] = (await loadMosaic(name, TS)).canvas;
  }
  S.base = name;
  refreshTexture();
};
$('hour').oninput = (e) => { setHour(+e.target.value, true); updateAstronaut(); };
const seasonName = (ls) => ['primavera', 'verano', 'otoño', 'invierno'][Math.floor((((ls % 360) + 360) % 360) / 90)];
$('ls').oninput = (e) => { $('lsOut').textContent = `Ls ${e.target.value}° · ${seasonName(+e.target.value)}`; };
$('ls').onchange = (e) => {
  S.ls = +e.target.value;
  S.thermal.setSeason(S.ls);
  S.thermal.update(Math.floor(S.hour * 4) / 4);
  updateEnvironment();
  if (S.overlay === 'temp') refreshTexture();
  if (S.A >= 0 && S.B >= 0) { S.odometer += S.progressKm; computeRoute(S.path ? currentCell() : undefined); }
  else updateStats();
};
$('exag').oninput = (e) => {
  S.exag = +e.target.value;
  $('exagOut').textContent = `×${S.exag}`;
  applyHeights(); placePins(); placeFeedbackMarkers(); placeWaypointMarkers(); drawRoute(); updateAstronaut();
  rebuildTrail();
  if (patch.visible) shapePatch();
};
$('btnPlay').onclick = () => {
  if (!S.path) return;
  if (S.progressKm >= S.cum[S.cum.length - 1]) { S.progressKm = 0; S.seg = 0; S.odometer = 0; }
  S.playing = !S.playing;
  updateButtons();
};
document.querySelectorAll('.fb').forEach((b) => { b.onclick = () => addFeedback(b.dataset.type); });
$('btnFbClear').onclick = () => {
  if (!S.feedback.length) return;
  S.feedback = [];
  saveFeedback(); rebuildFields(); refreshTexture();
  if (S.path) { S.odometer += S.progressKm; computeRoute(currentCell()); }
  toast('Reportes borrados');
};

// ---------- Demo con teléfono ----------
// Desplazamiento en Marte (m al este, m al norte) -> posición en el mapa, desde el punto A de la demo.
function demoWorld(mx, mn) {
  const a = cellWorld(D.anchor), k = U / 1000;
  return { x: clamp(a.x + mx * k, -W / 2, W / 2), z: clamp(a.z - mn * k, -H / 2, H / 2) };
}
const liveCell = () => cellFromWorld(D.tx, D.tz);
const yawOfBearing = (deg) => Math.atan2(Math.sin((deg * Math.PI) / 180), -Math.cos((deg * Math.PI) / 180));   // rumbo -> giro de la cámara POV

// Puntos por los que ha pasado el astronauta: el rastro del teléfono en la demo o, en la travesía
// simulada, el tramo de ruta ya recorrido.
function walkedPoints() {
  if (D.on) {
    const pts = D.trail.length > TRAIL_MAX ? D.trail.slice(-TRAIL_MAX) : D.trail;
    return pts.map(([mx, mn]) => demoWorld(mx, mn));
  }
  if (!S.path || S.progressKm <= 0) return [];
  const rp = routePos(S.progressKm), pts = [];
  for (let j = 0; j <= rp.k; j++) { const w = cellWorld(S.path[j]); pts.push({ x: w.x, z: w.z }); }
  pts.push({ x: rp.x, z: rp.z });
  return pts;
}

function rebuildTrail() {
  const pts = walkedPoints();
  trail.visible = false;                               // la línea fina de antes ya no se usa
  trailRibbon.visible = pts.length > 1;
  if (!trailRibbon.visible) return;
  trailRibbon.geometry.dispose();
  trailRibbon.geometry = S.pov
    ? ribbonGeometry(pts, ROUTE_POV_W * 0.45, povLift() + 0.008, 0.3)
    : ribbonGeometry(pts, 3.4, 6, 14);
}

// Vuelve a dejar al astronauta en A, sin rastro ni distancia recorrida.
function demoClearTrack() {
  D.mx = D.mn = 0; D.walkedM = 0; D.steps = 0; D.trail = [[0, 0]]; D.moveBearing = null; D.routeKm = null;
  D.base = { e: 0, n: 0 }; D.ref = { ...D.phone };
  D.heading = D.compass != null ? yawOfBearing(D.compass) : null;
  const w = demoWorld(0, 0);
  D.tx = D.x = w.x; D.tz = D.z = w.z;
  rebuildTrail();
}

// En modo GPS, la posición actual en Marte pasa a ser la base de los movimientos siguientes
// (al cambiar de modo o de escala, el astronauta no salta).
function demoRebase() {
  D.base = { e: D.mx, n: D.mn };
  D.ref = { ...D.phone };
}

// Lleva al astronauta a (mx, mn) metros de A, dejando rastro. `face` es hacia dónde mira
// (al andar hacia atrás no coincide con el sentido del movimiento).
function demoMoveTo(mx, mn, face = null) {
  const dx = mx - D.mx, dn = mn - D.mn, d = Math.hypot(dx, dn);
  if (d < 1e-6) return;
  D.moveBearing = face ?? ((Math.atan2(dx, dn) * 180) / Math.PI + 360) % 360;
  if (D.compass == null) D.heading = yawOfBearing(D.moveBearing);   // sin brújula, la POV mira hacia donde iba
  D.mx = mx; D.mn = mn; D.walkedM += d;
  D.trail.push([mx, mn]);
  ({ x: D.tx, z: D.tz } = demoWorld(mx, mn));
  rebuildTrail();
  updateAstronaut();
}

function demoFix({ e, n, origin }) {
  if (!D.on) return;
  D.phone = { e, n };
  if (origin) {                                        // nuevo origen del GPS: no mueve al astronauta
    D.ref = { e, n }; D.base = { e: D.mx, n: D.mn };
  } else if (D.mode === 'gps') {
    demoMoveTo(D.base.e + (e - D.ref.e) * D.scale, D.base.n + (n - D.ref.n) * D.scale);
  }
  demoStatus();
}

// Paso detectado por el móvil: `stepM` metros en la dirección del paso. La brújula marca el frente
// del usuario y `rel` es el ángulo del paso respecto a ese frente (0 adelante, 180 atrás, ±90 de lado).
// La vista sigue mirando al frente.
function demoStep(heading, rel = 0) {
  if (!D.on || D.mode !== 'step') return;
  // El paso va hacia donde apunta el móvil, haya ruta o no: la línea amarilla es el camino
  // recomendado y la roja el que de verdad se anda, y no tienen por qué coincidir.
  const face = heading ?? D.compass ?? D.moveBearing ?? 0;
  const r = ((face + rel) * Math.PI) / 180;
  D.steps++;
  demoMoveTo(D.mx + Math.sin(r) * D.stepM, D.mn + Math.cos(r) * D.stepM, face);
  demoStatus();
}

function demoHeading(deg) {
  if (!D.on) return;
  D.compass = deg;
  D.heading = yawOfBearing(deg);                       // la POV gira con el móvil
}

function demoStatus() {
  if (!D.on) return;
  const L = D.link;
  let text, cls;
  if (!L.everConnected && D.free) { text = `Movimiento libre con el teclado · ${fmtKm(D.walkedM / 1000)} andados`; cls = 'ok'; }
  else if (!L.everConnected) { text = 'Escanea el código con el móvil para conectarlo.'; cls = 'warn'; }
  else if (!L.connected) { text = `Sin señal del teléfono desde hace ${L.silentFor.toFixed(0)} s.`; cls = 'bad'; }
  else if (D.mode === 'step') {
    text = `En vivo · ${D.steps} pasos · ${fmtKm(D.walkedM / 1000)} en Marte${D.compass != null ? ` · rumbo ${D.compass.toFixed(0)}°` : ' · sin brújula'}`;
    cls = 'ok';
  }
  else if (L.weak) { text = `GPS impreciso (±${L.acc.toFixed(0)} m): sal a cielo abierto.`; cls = 'warn'; }
  else if (!L.origin) { text = 'Teléfono conectado · esperando señal GPS…'; cls = 'warn'; }
  else { text = `En vivo · GPS ±${(L.acc ?? 0).toFixed(0)} m · ${fmtKm(D.walkedM / 1000)} en Marte`; cls = 'ok'; }
  if (L.connected && !D.autoHid) { D.autoHid = true; D.showQR = false; }   // el QR se oculta solo al conectar
  $('demoStatus').textContent = text;
  $('demoDot').className = `dot ${cls}`;
  $('qrBox').hidden = !D.showQR;
  $('btnQr').textContent = D.showQR ? 'Ocultar código QR' : 'Mostrar código QR';
}

function fillRoutes() {
  const routes = D.link.routes();
  $('qrIp').replaceChildren(...routes.map((r) => new Option(r.label, r.value)));
  $('qrIp').hidden = routes.length < 2;
}

// Mientras cloudflared arranca, se consulta al servidor hasta que el túnel esté listo.
let tunnelPoll = null;
function watchTunnel() {
  clearInterval(tunnelPoll);
  if (D.link.info.tunnel !== 'starting') return;
  tunnelPoll = setInterval(async () => {
    if (!D.on) { clearInterval(tunnelPoll); return; }
    let info;
    try { info = await D.link.refreshInfo(); } catch { return; }
    if (info.tunnel === 'starting') return;
    clearInterval(tunnelPoll);
    fillRoutes();
    renderQR();
    toast(info.publicUrl ? 'Túnel listo: el código QR ya funciona desde cualquier red' : 'No se pudo abrir el túnel: el QR usa la red local');
  }, 2000);
}

function renderQR() {
  const info = D.link.info, route = $('qrIp').value || undefined;
  // Mientras el túnel se abre no se muestra el código local: en redes de campus no funcionaría.
  const waiting = info.tunnel === 'starting';
  let warn = '';
  if (waiting) warn = 'Abriendo el túnel HTTPS… En la red de la universidad puede tardar hasta un minuto. El código aparecerá aquí.';
  else if (!info.publicUrl) warn = 'Sin túnel: este código usa la red local. En redes como UPVNET o eduroam el móvil no podrá abrirlo. Arranca el servidor con python tools/serve.py (sin --no-tunnel).';
  else if (route && route !== 'tunnel') warn = 'Código por red local: solo funciona si la red permite conectar dispositivos entre sí.';
  $('qrWarn').textContent = warn;
  $('qrWarn').hidden = !warn;
  $('qrIp').hidden = waiting || $('qrIp').options.length < 2;
  if (waiting) { $('qr').hidden = true; $('qrUrl').textContent = ''; return; }
  const url = D.link.url(route);
  $('qr').hidden = !drawQR($('qr'), url);             // sin la librería queda el enlace en texto
  $('qrUrl').textContent = url;
  $('qrUrl').href = url;
}

async function demoStart() {
  if (!S.terrain || D.on) return;
  const link = new PhoneLink({ onFix: demoFix, onStep: demoStep, onHeading: demoHeading, onStatus: demoStatus });
  $('btnDemo').disabled = true;
  try {
    await link.start();
  } catch {
    toast('La demo necesita el servidor del proyecto: python tools/serve.py');
    return;
  } finally {
    $('btnDemo').disabled = false;
  }
  if (S.A < 0) {
    S.A = cellOfLatLon(LANDING.lat, LANDING.lon);
    S.pick = 'B';
    placePins();
    if (S.B >= 0) computeRoute();
    toast('A fijado en el aterrizaje de Perseverance');
  }
  S.playing = false;
  Object.assign(D, { on: true, link, anchor: S.A, showQR: true, autoHid: false, compass: null, phone: { e: 0, n: 0 } });
  readMoveMode();
  demoClearTrack();
  live.visible = !S.pov;
  fillRoutes();
  renderQR();
  $('demoSec').hidden = false;
  if (link.info.tunnel === 'starting') watchTunnel();
  else if (!link.info.publicUrl) toast('Sin túnel: el móvil solo conectará si está en una red que lo permita');
  demoStatus(); updateAstronaut(); updateButtons();
}

function demoStop() {
  if (!D.on) return;
  D.link.stop();
  D.link = null;
  D.on = false;
  D.free = false;
  live.visible = false;
  trail.visible = false;
  trailRibbon.visible = false;
  $('demoSec').hidden = true;
  if (S.pov && !S.path) setPov(false);
  else if (S.pov) pov.yaw = null;
  updateAstronaut(); updateButtons();
}

function demoReset(quiet = false) {
  if (!D.on) return;
  if (S.A >= 0) D.anchor = S.A;
  demoClearTrack();
  D.link.setOrigin();                                  // la posición actual del teléfono pasa a ser A
  demoStatus(); updateAstronaut();
  if (!quiet) toast('Astronauta de vuelta en A');
}

$('btnDemo').onclick = () => (D.on ? demoStop() : demoStart());

// Movimiento libre con el teclado: el astronauta no está atado a la ruta amarilla. ↑/W avanza,
// ↓/S retrocede y ←/→ (A/D) giran. Usa el mismo astronauta en vivo que la demo del teléfono, así
// que lo andado queda marcado con la línea roja discontinua y la ruta se puede recalcular desde ahí.
const FREE_STEP_M = 100, FREE_TURN_DEG = 15;
const FREE_KEYS = { arrowup: 'fwd', w: 'fwd', arrowdown: 'back', s: 'back', arrowleft: 'left', a: 'left', arrowright: 'right', d: 'right' };
let freeStarting = false;
async function freeMove(dir) {
  if (!S.terrain || freeStarting) return;
  if (!D.on) {
    // Arranca desde donde estaba el astronauta de la travesía simulada, mirando hacia donde iba.
    const at = astroXZ(), st = navState();
    freeStarting = true;
    try { await demoStart(); } finally { freeStarting = false; }
    if (!D.on) return;
    if (at) {
      const a = cellWorld(D.anchor), k = U / 1000;
      D.mx = (at.x - a.x) / k; D.mn = -(at.z - a.z) / k;
      D.trail = [[D.mx, D.mn]];
      D.tx = D.x = at.x; D.tz = D.z = at.z;
      rebuildTrail();
    }
    if (st?.bearing != null) demoHeading(st.bearing);
    D.showQR = false; D.autoHid = true;
    D.free = true;
    toast('Movimiento libre: flechas o WASD');
  }
  const face = D.compass ?? D.moveBearing ?? 0;
  if (dir === 'left' || dir === 'right') {
    demoHeading((face + (dir === 'right' ? FREE_TURN_DEG : -FREE_TURN_DEG) + 360) % 360);
  } else {
    const r = ((face + (dir === 'back' ? 180 : 0)) * Math.PI) / 180;
    D.steps++;
    demoMoveTo(D.mx + Math.sin(r) * FREE_STEP_M, D.mn + Math.cos(r) * FREE_STEP_M, face);
  }
  demoStatus(); updateAstronaut();
}
addEventListener('keydown', (e) => {
  const dir = FREE_KEYS[e.key.toLowerCase()];
  if (!dir || e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
  e.preventDefault();
  freeMove(dir);
});
$('btnQr').onclick = () => { D.showQR = !D.showQR; demoStatus(); };
$('qrIp').onchange = renderQR;
// "step:1000" = cada paso avanza 1000 m en Marte; "gps:100" = 1 m andando son 100 m.
function readMoveMode() {
  const [mode, v] = $('demoScale').value.split(':');
  D.mode = mode === 'gps' ? 'gps' : 'step';
  if (D.mode === 'gps') D.scale = +v; else D.stepM = +v;
}
$('demoScale').onchange = () => {
  readMoveMode();
  demoRebase();                                        // sigue desde donde está, sin saltos
  demoStatus(); updateAstronaut();
};
$('btnDemoReset').onclick = () => demoReset();
$('btnDemoNew').onclick = () => {
  D.link.newSession();
  D.showQR = true; D.autoHid = false;
  renderQR();
  demoReset(true);
  toast('Código nuevo: vuelve a escanearlo con el móvil');
};
$('btnDemoRoute').onclick = () => {
  if (S.B < 0) { toast('Control de misión debe fijar antes el punto B'); return; }
  S.odometer = 0;
  if (computeRoute(liveCell())) toast('Ruta recalculada desde la posición actual');
};

// ---------- Guante ESP32 por MQTT: gesto sostenido y círculo de carga ----------
const CIRC = 263.9;                  // perímetro del círculo del SVG (r = 42)
let flashAt = 0, flashKind = '', flashText = '';
let plantAt = 0;                     // instante en que el astronauta 3D clava una bandera

// Aviso breve en el círculo: confirmado (verde) o cancelado (rojo).
function flash(kind, text) { flashAt = performance.now(); flashKind = kind; flashText = text; }

function updateGestureUi(now) {
  const el = $('gesture');
  if (hold.active) {
    const p = hold.progress(now);
    $('gestArc').style.strokeDashoffset = (CIRC * (1 - p)).toFixed(1);
    $('gestIcon').textContent = `${Math.round(p * 100)}%`;
    $('gestText').textContent = S.legs.length && S.legIdx < S.legs.length
      ? `Mantén la mano extendida · checkpoint ${S.legIdx + 1}`
      : 'Mantén la mano extendida…';
    el.className = '';
    el.hidden = false;
    return;
  }
  if (now - flashAt < 1600) {
    $('gestArc').style.strokeDashoffset = flashKind === 'cancel' ? CIRC.toFixed(1) : '0';
    $('gestIcon').textContent = flashKind === 'cancel' ? '✕' : '✔';
    $('gestText').textContent = flashText;
    el.className = flashKind;
    el.hidden = false;
    return;
  }
  el.hidden = true;
}

// Las banderas brotan del suelo al clavarse.
function animateFlags(now) {
  const sc = S.pov ? FLAG_POV_H / FLAG_UNITS : FLAG_SCALE;
  const time = now / 1000;
  for (const f of wpGroup.children) {
    const t = clamp((now - f.userData.born) / 600, 0, 1);
    f.scale.set(sc, sc * (1 - (1 - t) ** 3), sc);
    f.visible = t > 0 && !!S.waypoints[wpGroup.children.indexOf(f)];
    f.rotation.y = Math.atan2(camera.position.x - f.position.x, camera.position.z - f.position.z);   // el paño da la cara a la cámara
    // Ondas que recorren la tela desde el mástil: más amplias hacia el extremo libre, con una
    // sombra suave en los pliegues para que se note el relieve.
    const { cloth, rest, phase } = f.userData;
    const pos = cloth.geometry.attributes.position, col = cloth.geometry.attributes.color;
    for (let i = 0; i < pos.count; i++) {
      const x = rest[i * 3], u = (x - 0.5) / CLOTH_W;
      const a = x * 0.42 - time * 3.2 + phase;
      pos.setXYZ(i, x - u * u * 1.2, rest[i * 3 + 1] - u * u * 1.6 + Math.sin(a * 0.7) * 0.5 * u, Math.sin(a) * 2.2 * u);
      const shade = 0.86 + 0.14 * Math.cos(a) * Math.min(1, u * 3);
      col.setXYZ(i, shade, shade, shade);
    }
    pos.needsUpdate = true; col.needsUpdate = true;
  }
}

// El astronauta 3D baja el brazo derecho para clavar el mástil (solo se ve en la vista POV).
function animatePlant(now) {
  if (!plantAt) return;
  const { arms, tilt } = hero.userData;
  const t = (now - plantAt) / 1500;
  if (t >= 1 || !hero.visible) {
    plantAt = 0;
    hero.rotation.x = 0;
    arms[0].rotation.z = -tilt; arms[1].rotation.z = tilt;
    return;
  }
  // Tres tiempos: sube los dos brazos con el mástil, lo clava de golpe inclinando el cuerpo y
  // se queda un instante apretando antes de incorporarse.
  const ease = (u) => u * u * (3 - 2 * u), span = (a, b) => ease(clamp((t - a) / (b - a), 0, 1));
  const up = span(0, 0.28), down = span(0.28, 0.4), back = span(0.72, 1);
  const lift = (2.5 * up - 1.4 * down) * (1 - back);   // ángulo de los brazos hacia delante y arriba
  const lean = 0.42 * down * (1 - back) - 0.12 * up * (1 - down);
  const close = Math.min(1, up + down) * (1 - back);   // los brazos se juntan para agarrar el mástil
  hero.rotation.x = lean;
  for (const sx of [0, 1]) {
    arms[sx].rotation.x = -lift;
    arms[sx].rotation.z = (sx ? 1 : -1) * tilt * (1 - 0.9 * close);
  }
}

// Círculo verde en el suelo bajo el astronauta mientras hace el gesto DELANTE: crece con el
// círculo de carga, se queda unos segundos al confirmar y desaparece si el gesto se interrumpe.
const STAND_SEG = 48, STAND_MS = 3000;
const standDisc = new THREE.Mesh(new THREE.CircleGeometry(1, STAND_SEG), new THREE.MeshBasicMaterial({
  color: 0x22c55e, transparent: true, opacity: 0.6, side: THREE.DoubleSide, fog: false, depthWrite: false,
  polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
}));
standDisc.frustumCulled = false;
standDisc.visible = false;
standDisc.renderOrder = 3;
scene.add(standDisc);
let confirmedAt = -Infinity;

function updateStandDisc(now) {
  const since = now - confirmedAt;
  const at = hold.active || since < STAND_MS ? astroXZ() : null;
  standDisc.visible = !!at && !!S.terrain;
  if (!standDisc.visible) return;
  const p = hold.active ? hold.progress(now) : 1;
  const r = (S.pov ? ASTRO_H * 1.4 : 7) * (0.35 + 0.65 * p);
  const lift = S.pov ? povLift() + 0.01 : 2;          // justo por encima de la cinta de la ruta
  // Cada vértice se apoya en el terreno, para que el círculo siga la pendiente en vez de cortarla.
  const pos = standDisc.geometry.attributes.position;
  pos.setXYZ(0, at.x, groundY(at.x, at.z) + lift, at.z);
  for (let i = 0; i <= STAND_SEG; i++) {
    const a = (i / STAND_SEG) * Math.PI * 2, x = at.x + Math.cos(a) * r, z = at.z + Math.sin(a) * r;
    pos.setXYZ(i + 1, x, groundY(x, z) + lift, z);
  }
  pos.needsUpdate = true;
  standDisc.material.opacity = hold.active ? 0.3 + 0.35 * p : 0.65 * Math.min(1, (STAND_MS - since) / 800);
}

// Gesto sostenido: DELANTE lo mantiene vivo y el 100 % confirma el checkpoint. Se cancela solo
// si el guante deja de mandar DELANTE antes de tiempo.
const hold = new GestureHold({
  holdMs: HOLD_MS,
  onDone: () => { confirmedAt = performance.now(); confirmCheckpoint(); },
  onCancel: () => {
    flash('cancel', 'Gesto interrumpido');
    if (S.terrain) logEvent('Confirmación cancelada: gesto interrumpido', '');
  },
});

// REPOSO no hace nada.
function onGesture(g) {
  if (g === 'DELANTE') hold.push();
  else if (g === 'GOLPE') plantWaypoint();
  else if (g === 'EMERGENCIA') raiseEmergency();
}

// ---------- Emergencia: botón físico del guante (GPIO 4) o botón de la pantalla ----------
// El mensaje EMERGENCIA puede llegar repetido (rebotes, botón mantenido): solo cuenta el primero
// hasta que control de misión la marque como atendida.
function raiseEmergency() {
  if (!S.terrain || S.emergency) return;
  const at = astroXZ() ?? { x: 0, z: 0 };
  const cell = cellFromWorld(at.x, at.z);
  S.emergency = { x: at.x, z: at.z, cell, hour: S.hour, t: Date.now() };
  logEvent(`EMERGENCIA activada por el astronauta en ${fmtCell(cell)}`, 'em');
  $('sosText').textContent = `Posición ${fmtCell(cell)} · ${fmtHour(S.hour)} (hora solar) · ${new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })}`;
  $('sos').hidden = false;
  document.body.classList.add('sos');
  $('btnSos').classList.add('active');
  $('btnSos').textContent = '🆘 Emergencia activa';
  placePins();
  speak('Emergencia. El astronauta ha pulsado el botón de emergencia.');
}

function clearEmergency() {
  if (!S.emergency) return;
  S.emergency = null;
  logEvent('Emergencia marcada como atendida', 'em');
  $('sos').hidden = true;
  document.body.classList.remove('sos');
  $('btnSos').classList.remove('active');
  $('btnSos').textContent = '🆘 Emergencia';
  placePins();
}

const mqttLink = new MqttLink({
  onGesture,
  onMessage: (topic, text, g) => {
    $('mqttLast').textContent = `Último mensaje: «${text}»${g ? '' : ' · gesto no reconocido'}`;
    renderMqttStatus();
  },
  onStatus: () => renderMqttStatus(),
});

function renderMqttStatus() {
  const L = mqttLink;
  const states = {
    off: ['', 'Guante desconectado.'],
    connecting: ['warn', `Conectando con ${MQTT_HOST}…`],
    ready: ['ok', `Escuchando «${L.topic}» · ${L.count} mensaje${L.count === 1 ? '' : 's'}`
      + (L.reconnects ? ` · ${L.reconnects} reconexión${L.reconnects === 1 ? '' : 'es'}` : '')],
    error: ['bad', L.error || 'No se pudo conectar con el broker.'],
  };
  const [cls, text] = states[L.state] ?? ['', ''];
  $('mqttStatus').textContent = text;
  $('mqttDot').className = `dot ${cls}`;
  $('btnMqtt').textContent = L.state === 'off' || L.state === 'error' ? 'Conectar' : 'Desconectar';
}

$('btnMqtt').onclick = () => {
  if (mqttLink.state === 'off' || mqttLink.state === 'error') mqttLink.connect($('mqttUrl').value.trim(), $('mqttTopic').value.trim());
  else mqttLink.disconnect();
};
// Botones de prueba: si hay broker, el mensaje sale y vuelve por él (se comprueba el camino
// completo); si no, el gesto se inyecta en local para poder enseñar la demo sin red.
document.querySelectorAll('[data-gest]').forEach((b) => {
  b.onclick = () => {
    const g = b.dataset.gest;
    if (!mqttLink.publish(g)) { onGesture(g); toast(`${g} · simulado en local`); }
  };
});
// El botón de pantalla hace lo mismo que el del guante: publica EMERGENCIA en el topic (así la
// ve cualquier otra pantalla conectada); sin broker, la activa en local.
$('btnSos').onclick = () => { if (!S.emergency && !mqttLink.publish('EMERGENCIA')) raiseEmergency(); };
$('sosOk').onclick = () => clearEmergency();

$('btnWpClear').onclick = () => {
  if (!S.waypoints.length) return;
  S.waypoints = [];
  saveWaypoints();
  rebuildWaypoints();
  logEvent('Banderas borradas', '');
  toast('Banderas borradas');
};
// Borrar el historial deja la caja negra vacía y quita también todas las banderas del mapa.
$('btnLogClear').onclick = () => {
  S.log = []; saveLog(); renderLog();
  S.waypoints = []; saveWaypoints(); rebuildWaypoints();
  toast('Historial y banderas borrados');
};
$('wpList').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-k]');
  if (!li || S.pov || !S.terrain) return;
  const wp = S.waypoints[+li.dataset.k];
  if (!wp) return;
  const w = cellWorld(wp.cell);
  const off = camera.position.clone().sub(controls.target);
  controls.target.set(w.x, groundY(w.x, w.z), w.z);
  camera.position.copy(controls.target).add(off);
  toast(`Bandera ${+li.dataset.k + 1} · ${fmtCell(wp.cell)}`);
});

// Reloj propio del gesto: sigue contando aunque la pestaña esté en segundo plano.
setInterval(() => {
  const now = performance.now();
  hold.tick(now);
  updateGestureUi(now);
}, 80);

$('mqttUrl').value = wsUrl(MQTT_HOST);
$('mqttTopic').value = MQTT_TOPIC;
renderMqttStatus();
mqttLink.connect($('mqttUrl').value, MQTT_TOPIC);

// ---------- Mapa en vivo para el móvil del astronauta ----------
// Con la demo activa, la app deja en el servidor (POST /api/state y /api/map) la imagen del mapa
// y, cada vez que algo cambia, las rutas y la posición; phone.html lo pide y lo dibuja. Las
// coordenadas van normalizadas de 0 a 1 sobre el mapa (0,0 = esquina noroeste).
const mapUV = (x, z) => [+(x / W + 0.5).toFixed(4), +(z / H + 0.5).toFixed(4)];
const cellUV = (i) => { if (i < 0) return null; const w = cellWorld(i); return mapUV(w.x, w.z); };
function thinPoints(pts, max) {
  if (pts.length <= max) return pts;
  const out = [], step = (pts.length - 1) / (max - 1);
  for (let j = 0; j < max; j++) out.push(pts[Math.round(j * step)]);
  return out;
}
const phoneSync = { sid: '', body: '', mapKey: '', mapV: 0, busy: false, mapAt: 0 };

function phoneState() {
  const st = navState();
  return {
    widthKm: +(W / U).toFixed(2), heightKm: +(H / U).toFixed(2),
    route: S.path ? thinPoints(S.path.map(cellUV), 400) : [],
    walked: thinPoints(walkedPoints().map((q) => mapUV(q.x, q.z)), 500),
    pos: mapUV(D.tx, D.tz), head: D.compass ?? D.moveBearing ?? null,
    A: cellUV(S.A), B: cellUV(S.B), P: cellUV(cellOfLatLon(LANDING.lat, LANDING.lon)),
    flags: S.waypoints.map((wp) => (wp.x != null ? mapUV(wp.x, wp.z) : cellUV(wp.cell))),
    remainKm: st?.remainKm ?? null, offKm: st && S.path ? st.offKm : null,
    instr: S.legs.length && S.legIdx < S.legs.length ? `Checkpoint ${S.legIdx + 1} de ${S.legs.length}: ${legInstruction(S.legIdx)}` : '',
    sos: !!S.emergency, mapV: phoneSync.mapV,
  };
}

async function pushPhone() {
  const sid = D.on && S.terrain ? D.link?.sid : null;
  if (!sid || phoneSync.busy) return;
  if (sid !== phoneSync.sid) Object.assign(phoneSync, { sid, body: '', mapKey: '' });
  phoneSync.busy = true;
  try {
    // Imagen del mapa: se reenvía si cambia la capa o los reportes, y cada minuto por si cambió la hora.
    const now = performance.now();
    const mapKey = `${S.base}|${S.overlay}|${S.feedback.length}|${Math.floor(now / 60000)}`;
    if (mapKey !== phoneSync.mapKey) {
      const small = document.createElement('canvas');
      small.width = small.height = 768;
      small.getContext('2d').drawImage(texCanvas, 0, 0, 768, 768);
      const blob = await new Promise((res) => small.toBlob(res, 'image/jpeg', 0.72));
      const r = await fetch(`/api/map?s=${sid}`, { method: 'POST', body: blob });
      if (r.ok) { phoneSync.mapKey = mapKey; phoneSync.mapV = Date.now(); }
    }
    const body = JSON.stringify(phoneState());
    if (body !== phoneSync.body) {
      const r = await fetch(`/api/state?s=${sid}`, { method: 'POST', body: `{"v":${Date.now()},${body.slice(1)}` });
      if (r.ok) phoneSync.body = body;
    }
  } catch { /* servidor sin reiniciar o caído: se reintenta en la siguiente vuelta */ }
  phoneSync.busy = false;
}
setInterval(pushPhone, 500);

// ---------- Vistas: control de misión / astronauta ----------
function setView(v) {
  S.view = v === 'astro' ? 'astro' : 'control';
  document.body.classList.toggle('astro', S.view === 'astro');
  document.querySelectorAll('#topbar [data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === S.view));
  $('subtitle').textContent = S.view === 'astro'
    ? 'Vista del astronauta'
    : 'Control de misión · planificador de rutas · área de 100 km';
  $('hover').classList.remove('on');
  try { localStorage.setItem('jezero.view', S.view); } catch { /* sin almacenamiento */ }
  history.replaceState(null, '', `${location.pathname}${location.search}${S.view === 'astro' ? '#astro' : ''}`);
  if (S.terrain) updateAstronaut();
}
document.querySelectorAll('#topbar [data-view]').forEach((b) => { b.onclick = () => setView(b.dataset.view); });
addEventListener('hashchange', () => setView(location.hash === '#astro' ? 'astro' : 'control'));
{
  let saved = null;
  try { saved = localStorage.getItem('jezero.view'); } catch { /* sin almacenamiento */ }
  setView(location.hash === '#astro' ? 'astro' : location.hash === '#control' ? 'control' : saved);
}

function resize() {
  const w = innerWidth, h = innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  for (const o of routeGroup.children) if (o.material.resolution) o.material.resolution.set(w, h);
}
addEventListener('resize', resize);
resize();

// ---------- Bucle ----------
let last = performance.now(), lastTele = 0, lastDemoUi = 0;
function frame(now) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (S.playing && S.path) {
    const missionMin = dt * 2 * +$('speed').value;       // 1 s real = 2 min de misión a ×1
    const total = S.cum[S.cum.length - 1];
    S.progressKm = Math.min(total, S.progressKm + (speedAt(currentCell()) * missionMin) / 60);
    setHour(S.hour + missionMin / 60, false);
    if (S.progressKm >= total) { S.playing = false; updateButtons(); toast('Destino alcanzado'); }
    if (now - lastTele > 150 || !S.playing) { lastTele = now; updateAstronaut(); }
  }
  if (D.on) {
    // El marcador se desliza hacia la última posición del teléfono en lugar de saltar.
    const a = 1 - Math.exp(-dt * 10);                  // ~0,25 s para alcanzar cada paso
    D.x += (D.tx - D.x) * a; D.z += (D.tz - D.z) * a;
    live.position.set(D.x, groundY(D.x, D.z), D.z);
    const ph = ((now / 1000) % 1.6) / 1.6;
    liveRing.scale.setScalar(1 + ph * 1.6);
    liveRing.material.opacity = 0.85 * (1 - ph);
    if (now - lastDemoUi > 1000) { lastDemoUi = now; demoStatus(); updateAstronaut(); }
  }
  animateFlags(now);
  astro.rotation.y += dt * 1.5;
  if (S.pov && (S.path || D.on)) updatePov(dt, now); else controls.update();
  animatePlant(now);
  updateStandDisc(now);
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}

// ---------- Carga ----------
async function init() {
  // Datos locales generados con tools/fetch_dem.py y tools/fetch_thermal.py.
  const loadBin = async (url, Type) => {
    try {
      const r = await fetch(url);
      return r.ok ? new Type(await r.arrayBuffer()) : null;
    } catch { return null; }
  };
  const [dem, thermal, ctxRaw] = await Promise.all([
    loadBin('data/jezero_dem.bin', Int16Array),
    loadBin('data/jezero_thermal.bin', Float32Array),
    loadBin('data/jezero_ctx.bin', Float32Array),      // opcional: pendientes finas CTX de 20 m
  ]);
  const ctx = ctxRaw && ctxRaw.length === 2 * N * N ? ctxRaw : null;
  if (!dem || !thermal || dem.length !== N * N || thermal.length !== 2 * N * N) {
    $('loadText').textContent = 'Faltan los datos de la región. Ejecuta: python tools/fetch_dem.py y python tools/fetch_thermal.py';
    return;
  }

  const total = tileCount(S.base);
  let done = 0;
  const base = await loadMosaic(S.base, TS, () => { done++; $('loadBar').style.width = `${(done / total) * 100}%`; });
  const failed = base.failed;
  $('loadText').textContent = 'Analizando el terreno…';
  await new Promise((r) => setTimeout(r, 30));

  S.canvases[S.base] = base.canvas;
  S.terrain = buildTerrain({ dem, thermal, ctx });
  S.thermal = new ThermalModel(S.terrain.tiMap, S.terrain.albedo, S.terrain.elev);
  S.thermal.setSeason(S.ls);
  S.thermal.update(S.hour);
  updateEnvironment();
  applyHeights();
  rebuildFields();
  refreshTexture();
  rebuildWaypoints();
  renderLog();
  placePins();
  updateButtons();
  updateAstronaut();
  controls.target.set(0, 0, 0);
  $('loading').classList.add('done');
  if (failed) toast(`${failed} teselas no se pudieron descargar`);
  // Ruta óptima por defecto: del aterrizaje de Perseverance (P) al punto objetivo B.
  if (S.A < 0 && S.B < 0) {
    S.A = cellOfLatLon(LANDING.lat, LANDING.lon);
    S.B = cellOfLatLon(TARGET.lat, TARGET.lon);
    S.pick = 'B';
    placePins();
    computeRoute();
  }
  window.__app = S; // para depuración
  S.setAB = (latA, lonA, latB, lonB) => { S.A = cellOfLatLon(latA, lonA); S.B = cellOfLatLon(latB, lonB); S.odometer = 0; S.playing = false; placePins(); return computeRoute(); };
  requestAnimationFrame(frame);
}
init();
