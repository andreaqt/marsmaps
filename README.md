# 🔴 MarsMaps

**Navegación segura para astronautas a pie en Marte** · NASA Space Apps Challenge 2026

![Panel de control de MarsMaps sobre el cráter Jezero](docs/img/panel-control.png)

> *Imagina que estás en Marte. Sin satélites para que funcione el GPS. Sin campo magnético para usar una brújula. Con una gravedad que cambia cada paso y unos guantes tan rígidos que no puedes pulsar una pantalla. ¿Cómo te orientas ahí fuera?*

---

## 🎯 La meta

En 1971, los astronautas del **Apolo 14** se perdieron en la Luna buscando el borde del cráter Cone. Iban con un mapa de papel, el relieve les tapaba el objetivo y control de misión les pidió volver. Estaban a unos **40 m** del borde sin saberlo.

En Marte será todavía más difícil:

| Problema en Marte | Qué hace MarsMaps |
|---|---|
| 🛰️ **Sin GPS**: los satélites que hay son científicos, no de navegación | El **móvil** (podómetro y brújula) mueve al astronauta en el mapa en tiempo real |
| 🧭 **Sin brújula**: Marte no tiene campo magnético global | Rumbo calculado con los sensores y ruta guiada **checkpoint a checkpoint** |
| 🧤 **Guantes rígidos**: imposible usar una pantalla táctil | **Guante ESP32-S3** que reconoce gestos del brazo con **Machine Learning** |
| ⏱️ **Minutos de retraso** en las comunicaciones con la Tierra | Todo se calcula **en local**; el modelo de IA corre dentro del guante |
| 📼 Nadie sabe qué pasó si algo sale mal | **Caja negra** que registra cada checkpoint, bandera y emergencia |

Los rovers ya planifican rutas en Jezero con IA, pero esa inteligencia está pensada para **robots**. MarsMaps lleva la misma idea (mapas orbitales, pendiente y riesgo del terreno) a un **humano que camina con un traje espacial**, con hardware de bajo coste.

---

## 🧩 Cómo funciona

```
 ┌──────────────┐     MQTT (gestos)      ┌──────────────────────────┐
 │ Guante       │ ─────────────────────► │                          │
 │ ESP32-S3 +   │  broker.emqx.io        │   Panel MarsMaps (web)   │
 │ MPU-6050     │                        │   · mapa 3D de Jezero    │
 └──────────────┘                        │   · ruta óptima (A*)     │
                                         │   · vista del astronauta │
 ┌──────────────┐  HTTPS + SSE (pasos,   │   · caja negra           │
 │ Móvil (QR)   │ ─────────────────────► │                          │
 │ phone.html   │  rumbo, posición)      └──────────────────────────┘
 └──────────────┘        ▲
                         └── tools/serve.py (servidor local + túnel Cloudflare)
```

### 1. Panel de control: `web/`

Cráter **Jezero en 3D** (100 × 100 km) construido con **datos reales de NASA y USGS**:

- **Relieve**: DEM global HRSC+MOLA a 200 m y DEM fino CTX a 20 m en la zona de Perseverance.
- **Imagen base**: mosaicos de **NASA Mars Trek** (CTX y relieve en color).
- **Temperatura**: modelo térmico de la superficie alimentado con la inercia térmica y el albedo medidos por **MGS TES**. Cambia con la hora solar y la estación.
- **Ruta óptima**: algoritmo **A\*** sobre una rejilla de 512 × 512 celdas. El coste combina distancia, pendiente, rugosidad, riesgo y frío, según las prioridades que elijas con los deslizadores. Calcula una ruta **recomendada (amarilla)** y una alternativa, y las compara con el camino real que sigue el astronauta.
- **Capas científicas**: riesgo del terreno, temperatura, pendiente, inercia térmica y cobertura del DEM fino.
- **Feedback del astronauta**: "paso bloqueado", "rocas", "arena suelta", "más frío"… se registra en su posición y **la ruta se recalcula al instante**.
- **Vista del astronauta (POV)**, navegación por checkpoints con guía por voz y **botón de emergencia**.

![Vista en primera persona con una bandera clavada](docs/img/bandera-pov.png)

### 2. Sincronización con el móvil: `web/phone.html` + `web/js/steps.js`

Al pulsar **📱 Demo** aparece un **código QR**. El móvil lo escanea y empieza a enviar sus datos:

- **Podómetro propio** (`steps.js`): detecta cada paso con el acelerómetro y estima si vas hacia delante, atrás o a un lado.
- **Brújula del teléfono**: da el rumbo, que en Marte se obtendría de los sensores inerciales del traje.
- Cada paso real equivale a una distancia configurable en Marte (por ejemplo, 1 paso = 1 km) para poder cruzar el cráter en una demo.

El avatar se mueve **en tiempo real** en el panel, y el móvil muestra su propio mapa con la distancia hasta B y la siguiente instrucción.

![Demo con el móvil: el teléfono mueve al astronauta en el panel](docs/img/demo-movil.png)

### 3. Guante con Machine Learning: `guante-esp32/`

Prototipo de muñeca con **ESP32-S3** y acelerómetro **MPU-6050**, programado con **ESP-IDF**, y un botón físico de **emergencia** (GPIO 4).

![Prototipo del guante con el ESP32-S3 y el MPU-6050](docs/img/guante-prototipo.png)

| Gesto | Qué hace en MarsMaps |
|---|---|
| ✋ **DELANTE** (brazo extendido 2 s) | Llena un círculo de carga y **confirma el checkpoint** |
| 👊 **GOLPE** (impacto seco) | **Clava una bandera** de interés en la posición actual |
| 💤 **REPOSO** | No hace nada |
| 🆘 **Botón físico** | Lanza una **emergencia** en control de misión y en el móvil |

**Proceso de Machine Learning** (`guante-esp32/main/main.cpp`):

![Proceso de Machine Learning del guante](docs/img/proceso-ml.png)

1. **Sensor**: el MPU-6050 lee la aceleración X·Y·Z **50 veces por segundo** (I²C, ±2 g).
2. **Ventana**: 1 s = 50 muestras × 3 ejes = **150 valores**, en una ventana que se desliza con cada lectura.
3. **Análisis espectral**: bloque DSP de **Edge Impulse**.
4. **Red neuronal**: TensorFlow Lite cuantizada a int8 que corre **dentro del ESP32-S3**: **1 ms** de inferencia, **1,4 KB** de RAM y **15,1 KB** de flash.
5. **Filtro de estabilidad**: solo acepta un gesto con **≥ 96 % de confianza** y **6 predicciones iguales seguidas**, y después espera **1,2 s** para no repetirlo.
6. **MQTT**: publica `DELANTE`, `GOLPE`, `REPOSO` o `EMERGENCIA` en `broker.emqx.io`. El panel lo recibe por WebSocket (`web/js/mqtt.js`).

![Datos clasificados del modelo en Edge Impulse](docs/img/modelo-ml.png)

*Recreación del Data explorer de Edge Impulse con el estilo del proyecto.*

### 4. Caja negra

Cada evento de la misión (checkpoints, banderas, feedback, emergencias) queda guardado con su hora y posición, para poder **reconstruir la salida de principio a fin**.

---

## 🚀 Cómo arrancarlo

### Panel web (Windows)

1. Instala **Python 3** (marca *Add python.exe to PATH*).
2. Doble clic en **`web/start.bat`**. Se abre `http://localhost:8775`.
3. *(Opcional, para la demo con el móvil desde cualquier red)* Descarga **`cloudflared.exe`** de Cloudflare y colócalo en `web/tools/bin/`. Sin él, el móvil puede conectarse por la **red local**, con el móvil y el portátil en la misma wifi.

> Los enlaces `*.trycloudflare.com` son **temporales**: cambian cada vez que arrancas `start.bat`. Escanea siempre el QR que aparece en ese momento.

En otros sistemas: `python web/tools/serve.py 8775`.

### Guante (ESP-IDF)

1. Abre `guante-esp32/` en VS Code con la extensión **ESP-IDF**.
2. En `guante-esp32/main/mqtt.cpp`, cambia `WIFI_SSID` y `WIFI_PASS` por tu red.
3. Pulsa **Build, Flash and Monitor**.

Conexiones: MPU-6050 → SDA **GPIO 8**, SCL **GPIO 9**. Botón de emergencia entre **GPIO 4** y GND.

---

## 📁 Estructura del código

```
marsmaps/
├── web/                         Panel de control y demo con el móvil
│   ├── index.html               Interfaz principal (control de misión / astronauta)
│   ├── phone.html               Página que abre el móvil al escanear el QR
│   ├── start.bat                Arranque en Windows
│   ├── css/style.css
│   ├── js/
│   │   ├── main.js              Escena 3D (three.js), interfaz, navegación, caja negra
│   │   ├── trek.js              Región de Jezero y mosaicos de NASA Mars Trek
│   │   ├── analysis.js          Rejilla 512×512: elevación, pendiente, rugosidad, riesgo
│   │   ├── thermal.js           Modelo térmico de la superficie (inercia térmica + albedo TES)
│   │   ├── router.js            Ruta óptima con A* (8 vecinos)
│   │   ├── demo.js              Sesión del móvil, código QR y posiciones en vivo (SSE)
│   │   ├── steps.js             Podómetro: detección de pasos y su dirección
│   │   └── mqtt.js              Gestos del guante por MQTT/WebSocket
│   ├── data/                    Datos ya procesados de Jezero (DEM, CTX, térmico)
│   ├── tools/
│   │   ├── serve.py             Servidor local, HTTPS, túnel y API del móvil
│   │   ├── region.py            Definición de la región (debe coincidir con trek.js)
│   │   └── fetch_*.py           Descarga y procesado de los datos de USGS / NASA PDS
│   └── firmware/boton_emergencia.c
├── guante-esp32/                Firmware del guante (ESP-IDF)
│   ├── main/main.cpp            Sensor, inferencia, filtro de estabilidad, botón
│   ├── main/mqtt.cpp            Wi-Fi y publicación MQTT
│   └── components/edge-impulse/ Modelo entrenado + SDK de Edge Impulse
└── docs/img/                    Imágenes de este README
```

---

## 🛰️ Fuentes de datos

- **USGS Astrogeology**: Mars MGS MOLA – MEX HRSC Blended DEM Global 200 m v2; DTM CTX de 20 m de Jezero (navegación de Mars 2020).
- **NASA PDS Geosciences Node**: inercia térmica nocturna (Putzig y Mellon, 2007) y albedo bolométrico (Christensen et al., 2001) de MGS TES.
- **NASA Mars Trek**: mosaicos CTX y relieve en color HRSC+MOLA.
- **Edge Impulse**: entrenamiento y despliegue del modelo de gestos.
