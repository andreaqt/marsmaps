@echo off
setlocal
cd /d "%~dp0"
title Jezero Route Planner - servidor
set PY=
where python >nul 2>&1 && set PY=python
if "%PY%"=="" (where py >nul 2>&1 && set PY=py)
if "%PY%"=="" (
  echo No se ha encontrado Python en el PATH.
  echo Instalalo desde https://www.python.org/downloads/ marcando "Add python.exe to PATH".
  pause
  exit /b 1
)
echo Arrancando el servidor en http://localhost:8775 ...
start "" http://localhost:8775
%PY% tools\serve.py 8775
echo.
echo El servidor se ha detenido.
pause
