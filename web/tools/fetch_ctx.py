"""Descarga el modelo de elevación CTX de 20 m/px de Jezero y calcula con él la pendiente
fina de cada celda de análisis que cubre. Guarda el resultado en data/jezero_ctx.bin.

Fuente: USGS Astrogeology, mosaico DTM de MRO CTX elaborado para la navegación de
Mars 2020 (JEZ_ctx_B_soc_008_DTM_MOLAtopography_DeltaGeoid_20m): GeoTIFF Float32 sin
comprimir de 9.7 MB, metros sobre el areoide MOLA, equirectangular (latTs 0, lon 0,
esfera de 3396.19 km). Cubre unos 30 x 30 km en el oeste del cráter (delta y zona de
aterrizaje de Perseverance).

Salida: Float32 little-endian, dos capas GRID x GRID seguidas (fila 0 = norte):
  1. pendiente media de la celda (grados), con base de 40 m;
  2. percentil 90 de la pendiente dentro de la celda (grados).
Las celdas sin cobertura suficiente (< 80 % de píxeles válidos) valen NaN.
Uso:  python tools/fetch_ctx.py
"""
import math
import os
import struct
import sys
import urllib.request
from array import array

from region import GRID, LAT_MAX, LAT_MIN, LON_MAX, LON_MIN

URL = ("https://planetarymaps.usgs.gov/mosaic/mars2020_trn/CTX/"
       "JEZ_ctx_B_soc_008_DTM_MOLAtopography_DeltaGeoid_20m_Eqc_latTs0_lon0.tif")
RADIUS = 3396190.0

print("Descargando el DEM CTX de 20 m (9.7 MB)...", flush=True)
req = urllib.request.Request(URL, headers={"User-Agent": "jezero-route-planner"})
with urllib.request.urlopen(req, timeout=180) as resp:
    tif = resp.read()

# --- Cabecera TIFF clásica ---
if tif[:4] != b"II*\x00":
    sys.exit("Formato inesperado: se esperaba un TIFF little-endian.")
ifd = struct.unpack("<I", tif[4:8])[0]
tags = {}
for i in range(struct.unpack("<H", tif[ifd:ifd + 2])[0]):
    tag, typ, count, raw = struct.unpack("<HHI4s", tif[ifd + 2 + i * 12:ifd + 14 + i * 12])
    tags[tag] = (typ, count, raw)


def scalar(tag):
    typ, _, raw = tags[tag]
    return struct.unpack("<H", raw[:2])[0] if typ == 3 else struct.unpack("<I", raw)[0]


def doubles(tag):
    _, count, raw = tags[tag]
    off = struct.unpack("<I", raw)[0]
    return struct.unpack(f"<{count}d", tif[off:off + count * 8])


width, height = scalar(256), scalar(257)
if scalar(259) != 1 or scalar(258) != 32 or scalar(339) != 3 or scalar(278) != 1:
    sys.exit("Formato inesperado: se esperaba Float32 sin comprimir, una fila por franja.")
strip_off = struct.unpack(f"<{height}I", tif[struct.unpack("<I", tags[273][2])[0]:][:height * 4])
px = doubles(33550)[0]                         # 20 m
tie = doubles(33922)
x_west, y_north = tie[3], tie[4]               # esquina superior izquierda (m)

z = array("f")
for off in strip_off:
    z.frombytes(tif[off:off + width * 4])
if sys.byteorder == "big":
    z.byteswap()


def valid(v):
    return -9000.0 < v < 30000.0               # descarta el valor "sin dato" (-3.4e38)


# --- Pendiente por diferencias centrales (base de 2 píxeles = 40 m) ---
print("Calculando pendientes finas...", flush=True)
dy = 2 * px
cells = {}
d_lat = (LAT_MAX - LAT_MIN) / GRID
d_lon = (LON_MAX - LON_MIN) / GRID
col_cell = [math.floor((math.degrees((x_west + (x + 0.5) * px) / RADIUS) - LON_MIN) / d_lon) for x in range(width)]
total = {}
for y in range(1, height - 1):
    lat = (y_north - (y + 0.5) * px) / RADIUS
    r = math.floor((LAT_MAX - math.degrees(lat)) / d_lat)
    if not 0 <= r < GRID:
        continue
    dx = 2 * px * math.cos(lat)                # el píxel mide 20 m solo en el ecuador
    row = y * width
    for x in range(1, width - 1):
        c = col_cell[x]
        if not 0 <= c < GRID:
            continue
        key = r * GRID + c
        total[key] = total.get(key, 0) + 1
        k = row + x
        e, w, n, s = z[k + 1], z[k - 1], z[k - width], z[k + width]
        if not (valid(e) and valid(w) and valid(n) and valid(s)):
            continue
        slope = math.degrees(math.atan(math.hypot((e - w) / dx, (n - s) / dy)))
        cells.setdefault(key, []).append(slope)

nan = float("nan")
mean = [nan] * (GRID * GRID)
p90 = [nan] * (GRID * GRID)
full_cell = (d_lat * math.pi / 180 * RADIUS / px) * (d_lon * math.pi / 180 * RADIUS / px)
covered = 0
for key, vals in cells.items():
    if len(vals) < 0.8 * total[key] or total[key] < 0.8 * full_cell:
        continue                                # celda en el borde o con huecos
    vals.sort()
    mean[key] = sum(vals) / len(vals)
    p90[key] = vals[int(0.9 * (len(vals) - 1))]
    covered += 1

out = array("f", mean + p90)
if sys.byteorder == "big":
    out.byteswap()
dest = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "jezero_ctx.bin")
os.makedirs(os.path.dirname(dest), exist_ok=True)
with open(dest, "wb") as f:
    out.tofile(f)
good = sorted(v for v in mean if v == v)
good90 = sorted(v for v in p90 if v == v)
print(f"OK: {dest}")
print(f"  DEM {width} x {height} px; celdas cubiertas: {covered} de {GRID * GRID} ({100 * covered / GRID / GRID:.1f} %)")
print(f"  pendiente media por celda: mediana {good[len(good) // 2]:.1f}°, máx {good[-1]:.1f}°; "
      f"p90 por celda: mediana {good90[len(good90) // 2]:.1f}°, máx {good90[-1]:.1f}°")
