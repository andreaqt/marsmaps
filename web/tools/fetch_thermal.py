"""Descarga las propiedades térmicas medidas por MGS TES para la región (ver tools/region.py)
y las guarda en data/jezero_thermal.bin.

Fuentes (NASA PDS Geosciences Node):
  - Inercia térmica nocturna, 20 px/grado (Putzig y Mellon, 2007), Int16 big-endian,
    unidades J m^-2 K^-1 s^-1/2:  mgs-m-tes-5-timap-v1/.../global_ti_night_2007.img
  - Albedo bolométrico, 8 px/grado (Christensen et al., 2001), Float32 little-endian:
    mgs-m-tes-special-v1/global_albedo_8ppd.img
Ambos mapas: cilíndrica simple, 90°N arriba, longitudes -180..180 Este.

Salida: Float32 little-endian, dos capas GRID x GRID seguidas (inercia térmica, albedo),
fila 0 = norte, columna 0 = oeste, muestreadas en el centro de cada celda de análisis.
Uso:  python tools/fetch_thermal.py
"""
import os
import sys
import urllib.request
from array import array

from region import GRID as SIZE, LAT_MAX, LAT_MIN, cell_lat, cell_lon

PDS = "https://pds-geosciences.wustl.edu/mgs/"


def fetch_rows(url, ppd, line_samples, code, big_endian):
    """Descarga solo las filas que cubren la región (con un margen de 1 píxel)."""
    row0 = int((90 - LAT_MAX) * ppd) - 1
    row1 = int((90 - LAT_MIN) * ppd) + 2
    item = array(code).itemsize
    row_bytes = line_samples * item
    req = urllib.request.Request(url, headers={
        "Range": f"bytes={row0 * row_bytes}-{row1 * row_bytes - 1}",
        "User-Agent": "jezero-route-planner",
    })
    with urllib.request.urlopen(req, timeout=120) as resp:
        if resp.status != 206:
            sys.exit(f"El servidor no devolvió un rango parcial (HTTP {resp.status}).")
        raw = resp.read()
    if len(raw) != (row1 - row0) * row_bytes:
        sys.exit("Descarga incompleta.")
    data = array(code)
    data.frombytes(raw)
    if big_endian != (sys.byteorder == "big"):
        data.byteswap()
    return data, row0, line_samples


def resample(data, row0, line_samples, ppd, valid):
    """Interpolación bilineal en el centro de cada celda; ignora píxeles sin dato."""
    out: list = [None] * (SIZE * SIZE)
    for r in range(SIZE):
        y = (90 - cell_lat(r)) * ppd - 0.5 - row0
        y0 = int(y); fy = y - y0
        for c in range(SIZE):
            x = (cell_lon(c) + 180) * ppd - 0.5
            x0 = int(x); fx = x - x0
            acc = wsum = 0.0
            for dy, wy in ((0, 1 - fy), (1, fy)):
                for dx, wx in ((0, 1 - fx), (1, fx)):
                    v = data[(y0 + dy) * line_samples + x0 + dx]
                    if valid(v):
                        acc += v * wy * wx
                        wsum += wy * wx
            if wsum > 0:
                out[r * SIZE + c] = acc / wsum
    good = sorted(v for v in out if v is not None)
    if not good:
        sys.exit("La región no tiene datos válidos.")
    median = good[len(good) // 2]
    missing = sum(v is None for v in out)
    out = [median if v is None else v for v in out]
    return out, good, missing


print("Inercia térmica (TES, 20 px/grado)...", flush=True)
ti, ti_good, ti_missing = resample(
    *fetch_rows(PDS + "mgs-m-tes-5-timap-v1/mgst_9001/data/global_ti_night_2007.img", 20, 7200, "h", True),
    20, lambda v: 5 <= v <= 5000)
print("Albedo (TES, 8 px/grado)...", flush=True)
al, al_good, al_missing = resample(
    *fetch_rows(PDS + "mgs-m-tes-special-v1/global_albedo_8ppd.img", 8, 2880, "f", False),
    8, lambda v: 0.02 < v < 0.9)

out = array("f", ti + al)
if sys.byteorder == "big":
    out.byteswap()
dest = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "jezero_thermal.bin")
os.makedirs(os.path.dirname(dest), exist_ok=True)
with open(dest, "wb") as f:
    out.tofile(f)


def pct(v, p):
    return v[min(len(v) - 1, int(p * len(v)))]


print(f"OK: {dest}")
print(f"  inercia térmica: {ti_good[0]:.0f} a {ti_good[-1]:.0f}, mediana {pct(ti_good, .5):.0f}, "
      f"p5 {pct(ti_good, .05):.0f}, p95 {pct(ti_good, .95):.0f}; celdas sin dato: {ti_missing}")
print(f"  albedo: {al_good[0]:.3f} a {al_good[-1]:.3f}, mediana {pct(al_good, .5):.3f}; celdas sin dato: {al_missing}")
