// Modelo térmico de la superficie de Marte.
//
// Resuelve la conducción de calor 1-D en el suelo con balance de energía en la superficie
// (el planteamiento estándar tipo KRC), alimentado con la inercia térmica y el albedo
// medidos por MGS TES en cada celda:
//
//   (1 - A)·S·cos(i) + F_atm - ε·σ·T⁴ + I·sqrt(π/P)·∂T/∂z' = 0      (z' en profundidades de penetración)
//   ∂T/∂t = (π/P)·∂²T/∂z'²
//
// Simplificaciones: sin pendiente ni orientación del terreno, atmósfera reducida a un
// término infrarrojo constante (4 % de la insolación de mediodía) y sin tormentas de polvo.
// La temperatura no baja del punto de escarcha del CO2 (~148 K).
import { N, latOfRow, cellKmX, cellKmY } from './analysis.js';

const SOL = 88775;              // duración del sol (s)
const SIGMA = 5.670374e-8;
const EMIS = 0.98;
const S0 = 1361;                // constante solar a 1 UA (W/m²)
const A_AU = 1.52366, ECC = 0.0934, LS_PERI = 251, OBLIQ = 25.19;
const T_FROST = 148;

const LAYERS = 16, DZ = 0.25;   // 4 profundidades de penetración diurna
const STEPS = 480;              // pasos por sol (10 por cada media hora)
const SOLS = 14;                // soles de arranque hasta estabilizar
const SAMPLES = 48;             // muestras guardadas por sol (cada media hora)

// Nodos de la tabla precalculada.
const TI_NODES = [20, 50, 90, 140, 200, 270, 350, 450, 600];
const AL_NODES = [0.10, 0.16, 0.22, 0.28, 0.34];
const LAT_NODES = [10, 16, 22, 28, 34];

const rad = (d) => (d * Math.PI) / 180;

// Curva diurna (K, SAMPLES valores desde las 00:00) para una inercia, albedo, latitud y estación.
function diurnalCurve(ti, albedo, latDeg, ls) {
  const r = (A_AU * (1 - ECC * ECC)) / (1 + ECC * Math.cos(rad(ls - LS_PERI)));
  const flux = S0 / (r * r);
  const decl = Math.asin(Math.sin(rad(OBLIQ)) * Math.sin(rad(ls)));
  const sl = Math.sin(rad(latDeg)) * Math.sin(decl), cl = Math.cos(rad(latDeg)) * Math.cos(decl);
  const fAtm = 0.04 * flux * Math.max(0, sl + cl);
  const cond = ti * Math.sqrt(Math.PI / SOL);            // W m⁻² K⁻¹ por profundidad de penetración
  const dt = SOL / STEPS;
  const alpha = ((Math.PI / SOL) * dt) / (DZ * DZ);      // < 0.5 para estabilidad

  // Arranque: temperatura de equilibrio radiativo medio.
  let mean = 0;
  for (let k = 0; k < 48; k++) mean += Math.max(0, sl + cl * Math.cos((2 * Math.PI * k) / 48));
  const t0 = Math.max(T_FROST, Math.pow(((1 - albedo) * flux * (mean / 48) + fAtm) / (EMIS * SIGMA), 0.25));
  const T = new Float64Array(LAYERS).fill(t0);
  const next = new Float64Array(LAYERS);
  const out = new Float32Array(SAMPLES);
  let ts = t0;

  for (let sol = 0; sol < SOLS; sol++) {
    for (let s = 0; s < STEPS; s++) {
      const hourAngle = 2 * Math.PI * (s / STEPS) - Math.PI;       // 0 al mediodía
      const absorbed = (1 - albedo) * flux * Math.max(0, sl + cl * Math.cos(hourAngle)) + fAtm;
      // Balance de superficie por Newton; el primer nodo está a DZ/2 de la superficie.
      const g = cond / (DZ / 2);
      for (let it = 0; it < 4; it++) {
        const f = absorbed - EMIS * SIGMA * ts ** 4 + g * (T[0] - ts);
        ts -= f / (-4 * EMIS * SIGMA * ts ** 3 - g);
      }
      if (ts < T_FROST) ts = T_FROST;
      // Difusión explícita; fondo aislado.
      next[0] = T[0] + alpha * (T[1] - T[0] + 2 * (ts - T[0]));
      for (let j = 1; j < LAYERS - 1; j++) next[j] = T[j] + alpha * (T[j + 1] - 2 * T[j] + T[j - 1]);
      next[LAYERS - 1] = T[LAYERS - 1] + alpha * (T[LAYERS - 2] - T[LAYERS - 1]);
      T.set(next);
      if (sol === SOLS - 1 && s % (STEPS / SAMPLES) === 0) out[s / (STEPS / SAMPLES)] = ts;
    }
  }
  return out;
}

function locate(nodes, v) {
  let i = 0;
  while (i < nodes.length - 2 && v > nodes[i + 1]) i++;
  const f = (v - nodes[i]) / (nodes[i + 1] - nodes[i]);
  return [i, f < 0 ? 0 : f > 1 ? 1 : f];
}

export class ThermalModel {
  // tiMap y albedoMap: Float32Array N x N con los valores medidos por TES.
  constructor(tiMap, albedoMap, elev) {
    this.field = new Float32Array(N * N);       // °C, a la hora y estación actuales
    this.ls = null;
    this.albedo = albedoMap;
    // Inclinación del terreno hacia el este y el norte (m/m), para la corrección por orientación.
    this.gE = new Float32Array(N * N);
    this.gN = new Float32Array(N * N);
    for (let r = 0; r < N; r++) {
      const dx = cellKmX(r) * 1000, dy = cellKmY * 1000;
      const rU = Math.max(0, r - 1), rD = Math.min(N - 1, r + 1);
      for (let c = 0; c < N; c++) {
        const cL = Math.max(0, c - 1), cR = Math.min(N - 1, c + 1);
        this.gE[r * N + c] = (elev[r * N + cR] - elev[r * N + cL]) / ((cR - cL) * dx);
        this.gN[r * N + c] = (elev[rU * N + c] - elev[rD * N + c]) / ((rD - rU) * dy);
      }
    }
    // Posición de cada celda dentro de la tabla (índices y pesos de interpolación).
    this.idx = new Uint16Array(N * N);
    this.w = new Float32Array(N * N * 3);
    const nA = AL_NODES.length, nL = LAT_NODES.length;
    for (let r = 0; r < N; r++) {
      const [il, fl] = locate(LAT_NODES, latOfRow(r));
      for (let c = 0; c < N; c++) {
        const i = r * N + c;
        const [it, ft] = locate(TI_NODES, tiMap[i]);
        const [ia, fa] = locate(AL_NODES, albedoMap[i]);
        this.idx[i] = (it * nA + ia) * nL + il;
        this.w[i * 3] = ft; this.w[i * 3 + 1] = fa; this.w[i * 3 + 2] = fl;
      }
    }
  }

  // Recalcula la tabla de curvas diurnas para la estación (longitud solar Ls, grados).
  setSeason(ls) {
    if (ls === this.ls) return;
    this.ls = ls;
    const r = (A_AU * (1 - ECC * ECC)) / (1 + ECC * Math.cos(rad(ls - LS_PERI)));
    this.flux = S0 / (r * r);                                       // W/m² a la distancia actual del Sol
    this.decl = Math.asin(Math.sin(rad(OBLIQ)) * Math.sin(rad(ls))); // declinación solar
    const nT = TI_NODES.length, nA = AL_NODES.length, nL = LAT_NODES.length;
    this.table = new Float32Array(nT * nA * nL * SAMPLES);
    let k = 0;
    for (const ti of TI_NODES) for (const al of AL_NODES) for (const lat of LAT_NODES) {
      this.table.set(diurnalCurve(ti, al, lat, ls), k);
      k += SAMPLES;
    }
  }

  // Rellena this.field con la temperatura (°C) de todas las celdas a la hora solar local dada.
  update(hour) {
    const nA = AL_NODES.length, nL = LAT_NODES.length;
    const x = (((hour % 24) + 24) % 24) / 24 * SAMPLES;
    const s0 = Math.floor(x) % SAMPLES, s1 = (s0 + 1) % SAMPLES, fs = x - Math.floor(x);
    // Primero se interpola en el tiempo cada nodo de la tabla; después, en el espacio.
    const nodes = this.table.length / SAMPLES;
    const now = (this.now ??= new Float32Array(nodes));
    for (let n = 0; n < nodes; n++) now[n] = this.table[n * SAMPLES + s0] * (1 - fs) + this.table[n * SAMPLES + s1] * fs;
    const dT = nA * nL, dA = nL;
    const { idx, w, field } = this;
    for (let i = 0; i < field.length; i++) {
      const b = idx[i], ft = w[i * 3], fa = w[i * 3 + 1], fl = w[i * 3 + 2];
      const lerpL = (o) => now[o] * (1 - fl) + now[o + 1] * fl;
      const a0 = lerpL(b) * (1 - fa) + lerpL(b + dA) * fa;
      const a1 = lerpL(b + dT) * (1 - fa) + lerpL(b + dT + dA) * fa;
      field[i] = a0 * (1 - ft) + a1 * ft;
    }

    // Corrección por orientación (aproximada): de día, una ladera que mira al Sol absorbe más
    // que el suelo llano y una que le da la espalda, menos. Se escala la temperatura con la
    // raíz cuarta del cociente de flujos absorbidos, amortiguada (el suelo no responde al
    // instante) y limitada a ±25 K. De noche no se aplica. No incluye sombras proyectadas.
    const { gE, gN, albedo } = this;
    for (let r = 0; r < N; r++) {
      const s = this.sunVector(hour, latOfRow(r));
      if (s.u <= 0) continue;
      const fAtm = 0.04 * this.flux * s.noon;
      for (let c = 0; c < N; c++) {
        const i = r * N + c;
        const e = gE[i], n = gN[i];
        const tilted = Math.max(0, (-e * s.e - n * s.n + s.u) / Math.sqrt(e * e + n * n + 1));
        const a = (1 - albedo[i]) * this.flux;
        let d = 0.6 * field[i] * (Math.pow((a * tilted + fAtm) / (a * s.u + fAtm), 0.25) - 1);
        d = d > 25 ? 25 : d < -25 ? -25 : d;
        field[i] += d;
      }
    }
    for (let i = 0; i < field.length; i++) field[i] -= 273.15;
  }

  // Dirección del Sol en ejes locales (e = este, n = norte, u = arriba) a una hora solar local.
  sunVector(hour, latDeg = (latOfRow(0) + latOfRow(N - 1)) / 2) {
    const h = (2 * Math.PI * (hour - 12)) / 24, lat = rad(latDeg), d = this.decl;
    return {
      e: -Math.cos(d) * Math.sin(h),
      n: Math.cos(lat) * Math.sin(d) - Math.sin(lat) * Math.cos(d) * Math.cos(h),
      u: Math.sin(lat) * Math.sin(d) + Math.cos(lat) * Math.cos(d) * Math.cos(h),
      noon: Math.max(0, Math.cos(lat - d)),
    };
  }
}

// Solo para verificación desde la consola.
export const _diurnalCurve = diurnalCurve;
