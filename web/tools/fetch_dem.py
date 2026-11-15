"""Descarga la elevación real de la región (ver tools/region.py) y la guarda en data/jezero_dem.bin.

Fuente: USGS Astrogeology, "Mars MGS MOLA - MEX HRSC Blended DEM Global 200m v2"
(Fergason et al., 2018): GeoTIFF global de 11 GB, Int16 sin comprimir, metros sobre el
areoide, proyección equirectangular centrada en 0°, 200 m por píxel. Solo se piden por
rango de bytes las porciones de fila que cubren la región (menos de 1 MB en total).

Salida: Int16 little-endian, GRID x GRID, fila 0 = norte, columna 0 = oeste,
interpolada en el centro de cada celda de análisis.
Uso:  python tools/fetch_dem.py
"""
import os
import struct
import sys
import urllib.request
from array import array
from concurrent.futures import ThreadPoolExecutor

from region import GRID, LAT_MAX, LAT_MIN, LON_MAX, LON_MIN, cell_lat, cell_lon

URL = ("https://planetarymaps.usgs.gov/mosaic/Mars/HRSC_MOLA_Blend/"
       "Mars_HRSC_MOLA_BlendDEM_Global_200mp_v2.tif")
NODATA = -32768


def get(start, length):
    req = urllib.request.Request(URL, headers={
        "Range": f"bytes={start}-{start + length - 1}",
        "User-Agent": "jezero-route-planner",
    })
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                data = resp.read()
            if len(data) == length:
                return data
        except OSError:
            if attempt == 3:
                raise
    sys.exit("Descarga incompleta.")


# --- Cabecera BigTIFF: dimensiones y tabla de desplazamientos de las filas ---
head = get(0, 4096)
if head[:4] != b"II+\x00":
    sys.exit("Formato inesperado: se esperaba un BigTIFF little-endian.")
ifd = struct.unpack("<Q", head[8:16])[0]
tags = {}
for i in range(struct.unpack("<Q", head[ifd:ifd + 8])[0]):
    tag, typ, count = struct.unpack("<HHQ", head[ifd + 8 + i * 20:ifd + 20 + i * 20])
    raw = head[ifd + 20 + i * 20:ifd + 28 + i * 20]
    tags[tag] = struct.unpack("<Q", raw)[0] if typ in (16, 18) else struct.unpack("<I", raw[:4])[0] if typ == 4 \
        else struct.unpack("<H", raw[:2])[0]
width, height = tags[256], tags[257]
if tags[259] != 1 or tags[258] != 16 or tags[278] != 1:
    sys.exit("Formato inesperado: se esperaba Int16 sin comprimir, una fila por franja.")

px_lon, px_lat = width / 360, height / 180            # píxeles por grado
x0 = int((LON_MIN + 180) * px_lon) - 1
x1 = int((LON_MAX + 180) * px_lon) + 2
y0 = int((90 - LAT_MAX) * px_lat) - 1
y1 = int((90 - LAT_MIN) * px_lat) + 2
cols, rows = x1 - x0, y1 - y0
offsets = struct.unpack(f"<{rows}Q", get(tags[273] + y0 * 8, rows * 8))

print(f"Descargando {rows} x {cols} muestras del DEM HRSC+MOLA de 200 m...", flush=True)
with ThreadPoolExecutor(8) as pool:
    lines = list(pool.map(lambda off: get(off + x0 * 2, cols * 2), offsets))
win = array("h")
for line in lines:
    win.frombytes(line)
if sys.byteorder == "big":
    win.byteswap()
if NODATA in win:
    sys.exit("La región contiene píxeles sin dato.")

# --- Interpolación bilineal en el centro de cada celda ---
out = array("h", bytes(2 * GRID * GRID))
for r in range(GRID):
    y = (90 - cell_lat(r)) * px_lat - 0.5 - y0
    yi = int(y); fy = y - yi
    for c in range(GRID):
        x = (cell_lon(c) + 180) * px_lon - 0.5 - x0
        xi = int(x); fx = x - xi
        k = yi * cols + xi
        top = win[k] * (1 - fx) + win[k + 1] * fx
        bot = win[k + cols] * (1 - fx) + win[k + cols + 1] * fx
        out[r * GRID + c] = round(top * (1 - fy) + bot * fy)
if sys.byteorder == "big":
    out.byteswap()
dest = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "jezero_dem.bin")
os.makedirs(os.path.dirname(dest), exist_ok=True)
with open(dest, "wb") as f:
    out.tofile(f)
print(f"OK: {dest}  {GRID}x{GRID}  elevación {min(out)} a {max(out)} m")
