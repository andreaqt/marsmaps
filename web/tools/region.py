"""Región de trabajo: cuadro de SIZE_KM x SIZE_KM centrado en el cráter Jezero.
Debe coincidir con CENTER y SIZE_KM de js/trek.js.
"""
import math

CENTER_LAT, CENTER_LON = 18.38, 77.58     # grados Norte / Este
SIZE_KM = 100.0
GRID = 512                                 # celdas por lado de la rejilla de análisis (N en js/analysis.js)

KM_PER_DEG = math.pi * 3389.5 / 180
_half_lat = SIZE_KM / 2 / KM_PER_DEG
_half_lon = _half_lat / math.cos(math.radians(CENTER_LAT))
LAT_MIN, LAT_MAX = CENTER_LAT - _half_lat, CENTER_LAT + _half_lat
LON_MIN, LON_MAX = CENTER_LON - _half_lon, CENTER_LON + _half_lon


def cell_lat(r):
    return LAT_MAX - (r + 0.5) * (LAT_MAX - LAT_MIN) / GRID


def cell_lon(c):
    return LON_MIN + (c + 0.5) * (LON_MAX - LON_MIN) / GRID
