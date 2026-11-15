// Mapas numéricos sobre una rejilla N x N: elevación, pendiente, rugosidad,
// riesgo base e insumos térmicos (inercia térmica y albedo).
import { REGION, KM_PER_DEG } from './trek.js';

export const N = 512;                                   // GRID en tools/region.py
const DEG_LAT = (REGION.latMax - REGION.latMin) / N;
const DEG_LON = (REGION.lonMax - REGION.lonMin) / N;
export const cellKmY = DEG_LAT * KM_PER_DEG;            // ~0.195 km

export const latOfRow = (r) => REGION.latMax - (r + 0.5) * DEG_LAT;
export const lonOfCol = (c) => REGION.lonMin + (c + 0.5) * DEG_LON;
export const cellKmX = (r) => DEG_LON * KM_PER_DEG * Math.cos((latOfRow(r) * Math.PI) / 180);
// Lado mínimo de celda: cota inferior de distancia para la heurística del A*.
export const minCellKm = Math.min(cellKmY, cellKmX(0), cellKmX(N - 1));

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

// dem: Int16Array N x N, elevación en metros (data/jezero_dem.bin, HRSC+MOLA 200 m).
// thermal: Float32Array 2 x N x N, inercia térmica y albedo TES (data/jezero_thermal.bin).
// ctx (opcional): Float32Array 2 x N x N, pendiente media y p90 del DEM CTX de 20 m (NaN sin cobertura).
export function buildTerrain({ dem, thermal, ctx }) {
  const elev = Float32Array.from(dem);
  let elevMin = Infinity, elevMax = -Infinity;
  for (let i = 0; i < elev.length; i++) {
    if (elev[i] < elevMin) elevMin = elev[i];
    if (elev[i] > elevMax) elevMax = elev[i];
  }

  // Pendiente (grados) por diferencias centrales: base de ~390 m.
  const slope = new Float32Array(N * N);
  for (let r = 0; r < N; r++) {
    const dx = cellKmX(r) * 1000, dy = cellKmY * 1000;
    const rU = Math.max(0, r - 1), rD = Math.min(N - 1, r + 1);
    for (let c = 0; c < N; c++) {
      const cL = Math.max(0, c - 1), cR = Math.min(N - 1, c + 1);
      const gx = (elev[r * N + cR] - elev[r * N + cL]) / ((cR - cL) * dx);
      const gy = (elev[rD * N + c] - elev[rU * N + c]) / ((rD - rU) * dy);
      slope[r * N + c] = (Math.atan(Math.hypot(gx, gy)) * 180) / Math.PI;
    }
  }

  // Donde hay DEM CTX de 20 m (data/jezero_ctx.bin) se sustituye por la pendiente fina
  // (base de 40 m): punto medio entre la media y el percentil 90 de la celda.
  const fine = new Uint8Array(N * N);
  if (ctx) {
    for (let i = 0; i < N * N; i++) {
      const m = ctx[i], p = ctx[N * N + i];
      if (m === m && p === p) { slope[i] = 0.5 * (m + p); fine[i] = 1; }
    }
  }

  // Rugosidad (m): desviación de cada celda respecto a la media de su vecindario 5 x 5.
  // Marca bordes de cráter, escarpes y crestas aunque la pendiente media sea baja.
  const rough = new Float32Array(N * N);
  for (let r = 0; r < N; r++) {
    for (let c = 0; c < N; c++) {
      let s = 0, n = 0;
      for (let y = Math.max(0, r - 2); y <= Math.min(N - 1, r + 2); y++) {
        for (let x = Math.max(0, c - 2); x <= Math.min(N - 1, c + 2); x++) { s += elev[y * N + x]; n++; }
      }
      rough[r * N + c] = Math.abs(elev[r * N + c] - s / n);
    }
  }

  // Riesgo base 0..1: domina la pendiente (18° ≈ límite práctico de un rover);
  // la rugosidad añade hasta un 30 % (15 m de desnivel local).
  const baseHazard = new Float32Array(N * N);
  for (let i = 0; i < baseHazard.length; i++) {
    baseHazard[i] = clamp01(0.85 * clamp01(slope[i] / 18) + 0.3 * clamp01(rough[i] / 15));
  }

  return {
    elev, slope, rough, baseHazard, elevMin, elevMax, fine,
    tiMap: thermal.subarray(0, N * N),
    albedo: thermal.subarray(N * N, 2 * N * N),
  };
}

// Penalización térmica 0..1: frío por debajo de -45 °C, máxima en -110 °C.
export const coldPenalty = (tc) => clamp01((-45 - tc) / 65);
