# MarsMaps

Navegación segura para astronautas a pie en Marte · NASA Space Apps Challenge 2026

- **`web/`** — Panel de control: cráter Jezero en 3D con datos de NASA / USGS, ruta óptima, capas de relieve, riesgo y temperatura, demo con el móvil (QR) y caja negra de la misión.
  Para arrancarlo en Windows: doble clic en `web/start.bat` (necesita Python) y se abre `http://localhost:8775`.
- **`guante-esp32/`** — Firmware del guante (ESP32-S3 + MPU-6050, ESP-IDF). Un modelo de Machine Learning entrenado con Edge Impulse reconoce los gestos DELANTE, GOLPE y REPOSO y los publica por MQTT (`broker.emqx.io`, topic `prueba/luisa`).
  Antes de compilar, pon tu red Wi-Fi en `guante-esp32/main/mqtt.cpp` (`WIFI_SSID` / `WIFI_PASS`).

Resumen del proyecto: `web/Claude outputs/MarsWalk_resumen_del_proyecto.pdf`
