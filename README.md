# MarsMaps

**Safe navigation for astronauts on foot on Mars** · NASA Space Apps Challenge 2026

![MarsMaps mission control dashboard over Jezero Crater](docs/img/panel-control.png)

MarsMaps is a navigation system for astronauts walking on the surface of Mars. It combines a 3D mission-control dashboard built from real NASA/USGS data, a phone that tracks the astronaut's steps and heading, and a wrist device that recognizes arm gestures with an on-device machine learning model, so the astronaut never has to touch a screen.

## The problem

In 1971, the Apollo 14 crew set out on foot for the rim of Cone Crater on the Moon. The rolling terrain hid their target, they were navigating with a paper map, and mission control eventually told them to turn back. Later analysis showed they had been within about 40 m of the rim.

Mars is harder:

| Constraint on Mars | How MarsMaps addresses it |
|---|---|
| No GPS: the orbiters around Mars are science and relay spacecraft, not a navigation constellation | The astronaut's position is dead-reckoned from step detection and heading, and shown live on the map |
| No compass: Mars has no global magnetic field | Heading comes from the device's own sensors; the route is broken into checkpoints with a bearing and distance |
| Pressurized gloves make touchscreens unusable | A wrist device recognizes large arm gestures with a TinyML model |
| Minutes of signal delay to Earth | All routing and inference run locally; the gesture model runs on the microcontroller itself |
| No record of what happened if something goes wrong | A "black box" logs every checkpoint, flag, terrain report and emergency with time and position |

Rovers such as Perseverance already plan their own routes through Jezero using orbital maps and slope data. MarsMaps applies the same idea to a human in a spacesuit, using low-cost hardware.

## Architecture

```
 ┌──────────────┐     MQTT (gestures)    ┌──────────────────────────┐
 │ Wrist device │ ─────────────────────► │                          │
 │ ESP32-S3 +   │  broker.emqx.io        │   MarsMaps web dashboard │
 │ MPU-6050     │                        │   · 3D Jezero terrain    │
 └──────────────┘                        │   · A* route planning    │
                                         │   · astronaut POV        │
 ┌──────────────┐  HTTPS + SSE (steps,   │   · mission black box    │
 │ Phone (QR)   │ ─────────────────────► │                          │
 │ phone.html   │  heading, position)    └──────────────────────────┘
 └──────────────┘        ▲
                         └── tools/serve.py (local server + Cloudflare tunnel)
```

### 1. Mission-control dashboard (`web/`)

A 100 × 100 km 3D model of Jezero Crater, rendered with three.js and built from real data:

- **Terrain:** HRSC+MOLA blended DEM at 200 m/px, plus the 20 m/px CTX DEM produced for Mars 2020 landing-site navigation.
- **Imagery:** NASA Mars Trek tiles (CTX mosaic and HRSC+MOLA color relief).
- **Surface temperature:** a 1-D heat-conduction model with a surface energy balance (KRC-style), driven by MGS TES thermal inertia and albedo for each cell. It varies with local solar time and season.
- **Route planning:** A* over a 512 × 512 grid with 8-connected neighbors. Step cost combines distance, slope, roughness, hazard and cold exposure, weighted by user-set safety and temperature priorities. The dashboard shows a recommended route and an alternative, and compares both with the path the astronaut actually walks.
- **Analysis layers:** terrain hazard, temperature, slope, thermal inertia, and fine-DEM coverage.
- **Astronaut feedback:** reports such as "blocked path", "rocks", "loose sand" or "colder" are pinned to the current position, and the route is recomputed immediately.
- **Astronaut view:** first-person view, checkpoint-by-checkpoint guidance with voice prompts, and an emergency button.

![First-person view with a flag planted by a gesture](docs/img/bandera-pov.png)

### 2. Phone tracking (`web/phone.html`, `web/js/steps.js`)

The dashboard shows a QR code. Scanning it opens a page on the phone that streams data back to the dashboard:

- **Pedometer (`steps.js`):** detects steps from vertical acceleration peaks, and estimates whether each step goes forward, backward or sideways by integrating horizontal acceleration around the step and resetting drift whenever the phone is still.
- **Heading:** read from the phone's orientation sensors.
- **Scaling:** each real step maps to a configurable distance on Mars (for example 1 step = 1 km), so a full traverse can be demonstrated in a room.

The avatar moves on the dashboard in real time, and the phone shows its own map with the distance to the target and the next instruction.

![Phone demo: the phone drives the astronaut on the dashboard](docs/img/demo-movil.png)

### 3. Gesture-controlled wrist device (`guante-esp32/`)

An ESP32-S3 with an MPU-6050 accelerometer, written in C++ with ESP-IDF, plus a physical emergency button.

![Wrist device prototype: ESP32-S3 and MPU-6050](docs/img/guante-prototipo.png)

| Gesture | Action in MarsMaps |
|---|---|
| `DELANTE` (arm extended forward, held 2 s) | Fills a progress ring and confirms the current checkpoint |
| `GOLPE` (sharp tap) | Plants a flag at the current position |
| `REPOSO` (rest) | No action |
| Emergency button (GPIO 4) | Raises an alert on the dashboard and the phone |

**Machine learning pipeline** (`guante-esp32/main/main.cpp`):

![Machine learning pipeline on the wrist device](docs/img/proceso-ml.png)

1. **Sampling:** X/Y/Z acceleration at 50 Hz over I²C (±2 g).
2. **Windowing:** 1 s windows of 50 samples × 3 axes = 150 values, sliding by one sample.
3. **Feature extraction:** Edge Impulse spectral-analysis DSP block.
4. **Inference:** int8-quantized TensorFlow Lite model running on the ESP32-S3. About 1 ms per inference, 1.4 KB peak RAM, 15.1 KB flash.
5. **Debouncing:** a gesture is accepted only after 6 consecutive predictions of the same class at 96% confidence or higher, followed by a 1.2 s lockout.
6. **Transport:** the label is published over MQTT and received by the dashboard over WebSocket (`web/js/mqtt.js`).

![Classified samples in Edge Impulse](docs/img/modelo-ml.png)

*Restyled recreation of the Edge Impulse data explorer.*

### 4. Mission black box

Every event (checkpoints, flags, terrain reports, emergencies) is stored with mission time and coordinates, so a traverse can be reconstructed afterwards.

## Getting started

### Dashboard (Windows)

1. Install Python 3 and add it to PATH.
2. Double-click `web/start.bat`. The dashboard opens at `http://localhost:8775`.
3. Optional, for the phone demo from any network: download `cloudflared.exe` and place it in `web/tools/bin/`. Without it, the phone can connect over the local network, with the phone and laptop on the same Wi-Fi.

`*.trycloudflare.com` links are temporary and change every time the server starts, so always scan the QR code shown at that moment.

On other systems: `python web/tools/serve.py 8775`.

### Wrist device (ESP-IDF)

1. Open `guante-esp32/` in VS Code with the ESP-IDF extension.
2. Set `WIFI_SSID` and `WIFI_PASS` in `guante-esp32/main/mqtt.cpp`.
3. Build, flash and monitor.

Wiring: MPU-6050 SDA to GPIO 8, SCL to GPIO 9; emergency button between GPIO 4 and GND.

## Repository structure

```
marsmaps/
├── web/                         Dashboard and phone demo
│   ├── index.html               Main UI (mission control / astronaut views)
│   ├── phone.html               Page opened on the phone via QR
│   ├── start.bat                Windows launcher
│   ├── css/style.css
│   ├── js/
│   │   ├── main.js              3D scene (three.js), UI, navigation, black box
│   │   ├── trek.js              Jezero region and NASA Mars Trek tiles
│   │   ├── analysis.js          512×512 grid: elevation, slope, roughness, hazard
│   │   ├── thermal.js           Surface thermal model (TES thermal inertia + albedo)
│   │   ├── router.js            A* route planning (8 neighbors)
│   │   ├── demo.js              Phone session, QR code, live positions (SSE)
│   │   ├── steps.js             Pedometer: step detection and step direction
│   │   └── mqtt.js              Wrist gestures over MQTT/WebSocket
│   ├── data/                    Preprocessed Jezero data (DEM, CTX, thermal)
│   ├── tools/
│   │   ├── serve.py             Local server, HTTPS, tunnel and phone API
│   │   ├── region.py            Region definition (must match trek.js)
│   │   └── fetch_*.py           Download and preprocessing of USGS / NASA PDS data
│   └── firmware/boton_emergencia.c
├── guante-esp32/                Wrist device firmware (ESP-IDF)
│   ├── main/main.cpp            Sensor sampling, inference, debouncing, button
│   ├── main/mqtt.cpp            Wi-Fi and MQTT publishing
│   └── components/edge-impulse/ Trained model + Edge Impulse SDK
└── docs/img/                    Images used in this README
```

## Tech stack

JavaScript (ES modules, three.js) · Python · C/C++ (ESP-IDF, FreeRTOS) · Edge Impulse / TensorFlow Lite Micro · MQTT · Server-Sent Events · Cloudflare Tunnel

## Data sources

- **USGS Astrogeology:** Mars MGS MOLA – MEX HRSC Blended DEM Global 200 m v2; Jezero CTX DTM at 20 m (Mars 2020 terrain-relative navigation).
- **NASA PDS Geosciences Node:** MGS TES nighttime thermal inertia (Putzig and Mellon, 2007) and bolometric albedo (Christensen et al., 2001).
- **NASA Mars Trek:** CTX mosaic and HRSC+MOLA color relief tiles.
- **Edge Impulse:** training and deployment of the gesture model.
