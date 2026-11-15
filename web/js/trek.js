// Acceso a los mosaicos WMTS de NASA Mars Trek (proyección equirectangular).
// Nivel z: 2^(z+1) x 2^z teselas de 256 px, origen en (-180, 90).

const BASE = 'https://trek.nasa.gov/tiles/Mars/EQ';

// Región de trabajo: cuadro de SIZE_KM x SIZE_KM centrado en el cráter Jezero.
// Debe coincidir con tools/region.py.
export const CENTER = { lat: 18.38, lon: 77.58 };
export const SIZE_KM = 100;
export const KM_PER_DEG = (Math.PI * 3389.5) / 180;
const halfLat = SIZE_KM / 2 / KM_PER_DEG;
const halfLon = halfLat / Math.cos((CENTER.lat * Math.PI) / 180);
export const REGION = {
  latMin: CENTER.lat - halfLat, latMax: CENTER.lat + halfLat,
  lonMin: CENTER.lon - halfLon, lonMax: CENTER.lon + halfLon,
};

export const LAYERS = {
  ctx:   { id: 'Jezero_CTX_BlockAdj_dd', ext: 'png', z: 10 },                              // MRO CTX, ~40 m/px a este nivel
  color: { id: 'Mars_MOLA_blend200ppx_HRSC_ClrShade_clon0dd_200mpp_lzw', ext: 'jpg', z: 8 }, // relieve en color HRSC+MOLA
};

function loadImage(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function tileRange(z, box) {
  const deg = 180 / 2 ** z;
  const col0 = Math.floor((box.lonMin + 180) / deg), col1 = Math.floor((box.lonMax + 180) / deg);
  const row0 = Math.floor((90 - box.latMax) / deg), row1 = Math.floor((90 - box.latMin) / deg);
  return { deg, col0, row0, cols: col1 - col0 + 1, rows: row1 - row0 + 1 };
}

export const tileCount = (name) => { const t = tileRange(LAYERS[name].z, REGION); return t.cols * t.rows; };

// Descarga las teselas que cubren la región (o el recuadro `box`, en grados) y devuelve un
// canvas size x size recortado exactamente a ella (fila 0 = norte, columna 0 = oeste).
// `z` permite pedir un nivel de zoom distinto del habitual de la capa.
export async function loadMosaic(name, size, onTile, { z = LAYERS[name].z, box = REGION } = {}) {
  const { id, ext } = LAYERS[name];
  const { deg, col0, row0, cols, rows } = tileRange(z, box);
  const full = document.createElement('canvas');
  full.width = cols * 256;
  full.height = rows * 256;
  const fctx = full.getContext('2d');
  fctx.fillStyle = '#3a2a22';
  fctx.fillRect(0, 0, full.width, full.height);

  let failed = 0;
  const jobs = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const url = `${BASE}/${id}/1.0.0/default/default028mm/${z}/${row0 + r}/${col0 + c}.${ext}`;
      jobs.push(loadImage(url).then((img) => {
        if (img) fctx.drawImage(img, c * 256, r * 256);
        else failed++;
        if (onTile) onTile();
      }));
    }
  }
  await Promise.all(jobs);

  const pxPerDeg = 256 / deg;
  const sx = (box.lonMin + 180 - col0 * deg) * pxPerDeg;
  const sy = (90 - box.latMax - row0 * deg) * pxPerDeg;
  const sw = (box.lonMax - box.lonMin) * pxPerDeg;
  const sh = (box.latMax - box.latMin) * pxPerDeg;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(full, sx, sy, sw, sh, 0, 0, size, size);
  return { canvas, failed, total: rows * cols };
}
