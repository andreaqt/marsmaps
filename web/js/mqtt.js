// Enlace con el dispositivo de muñeca (ESP32-S3) del traje: el guante publica gestos en un topic
// MQTT y la app los recibe. Entradas del topic:
//
//   DELANTE  brazo extendido al frente -> confirma el checkpoint actual (hay que sostener el gesto)
//   GOLPE    impacto seco             -> clava una bandera (waypoint) en la posición actual
//   EMERGENCIA  botón físico del guante (GPIO 4) -> alarma en control de misión y en el móvil
//   REPOSO   no pasa nada: se reconoce como mensaje válido y la app no hace nada con él
//
// El firmware publica por TCP (mqtt://broker.emqx.io, puerto 1883). Un navegador no puede abrir
// sockets TCP, así que la app habla con el mismo broker por WebSocket: 8083 en claro y 8084 con
// TLS. Es el mismo bus de mensajes, así que ambos extremos se ven sin pasarela ninguna.

const ALIAS = {
  DELANTE: 'DELANTE', ADELANTE: 'DELANTE', FRENTE: 'DELANTE', FORWARD: 'DELANTE', FRONT: 'DELANTE',
  REPOSO: 'REPOSO', REST: 'REPOSO', IDLE: 'REPOSO', QUIETO: 'REPOSO', NEUTRO: 'REPOSO', STOP: 'REPOSO',
  EMERGENCIA: 'EMERGENCIA', EMERGENCY: 'EMERGENCIA', SOS: 'EMERGENCIA', AYUDA: 'EMERGENCIA',
  GOLPE: 'GOLPE', IMPACTO: 'GOLPE', HIT: 'GOLPE', TAP: 'GOLPE', KNOCK: 'GOLPE', PUNCH: 'GOLPE',
};
// Claves que se miran si el dispositivo publica JSON en lugar de texto suelto.
const KEYS = ['gesto', 'gesture', 'accion', 'action', 'msg', 'mensaje', 'evento', 'event', 'tipo',
  'type', 'estado', 'state', 'valor', 'value', 'data'];

const letters = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z]/g, '');

// Acepta "DELANTE", " delante\n", {"gesto":"delante"} o {"msg":"GOLPE","n":3}.
export function parseGesture(payload) {
  const raw = (payload ?? '').toString().trim();
  if (!raw) return null;
  const words = [raw];
  if (raw[0] === '{' || raw[0] === '[') {
    try {
      const o = JSON.parse(raw);
      for (const k of KEYS) if (typeof o?.[k] === 'string') words.push(o[k]);
    } catch { /* no era JSON: se usa el texto tal cual */ }
  }
  for (const w of words) { const g = ALIAS[letters(w)]; if (g) return g; }
  // Último recurso: el gesto va dentro de una frase ("golpe fuerte", "brazo DELANTE ok").
  for (const w of words) {
    const L = letters(w);
    for (const key of Object.keys(ALIAS)) if ((key.length >= 5 || key === 'SOS') && L.includes(key)) return ALIAS[key];
  }
  return null;
}

// Puerto WebSocket del broker según cómo se sirva la página (desde https hace falta TLS).
export const wsUrl = (host = 'broker.emqx.io') =>
  (location.protocol === 'https:' ? `wss://${host}:8084/mqtt` : `ws://${host}:8083/mqtt`);

// Latido de la app: broker.emqx.io es público y con cuotas, y cuando corta la conexión el
// navegador puede tardar en enterarse (el cliente sigue diciendo «conectado» y no llega nada).
// Cada PING_MS la app se manda un mensaje a sí misma por un topic aparte; si no vuelve, el enlace
// está muerto y se reconecta. El topic de gestos no se toca.
const PING_MS = 20000;
const PING_LOST_MS = 12000;

export class MqttLink {
  constructor({ onGesture, onMessage, onStatus } = {}) {
    this.onGesture = onGesture;   // ('DELANTE' | 'REPOSO' | 'GOLPE')
    this.onMessage = onMessage;   // (topic, texto, gesto | null) todo lo que llega, reconocido o no
    this.onStatus = onStatus;
    this.client = null;
    this.state = 'off';           // off | connecting | ready | error
    this.error = null;
    this.url = ''; this.topic = '';
    this.count = 0; this.last = null; this.lastAt = 0;
    this.pingTopic = ''; this.pingSent = 0; this.pingOkAt = 0; this.reconnects = 0; this.timer = null;
  }

  setState(state, error = null) {
    this.state = state; this.error = error;
    this.onStatus?.();
  }

  connect(url, topic) {
    this.disconnect();
    if (typeof window.mqtt?.connect !== 'function') {
      this.setState('error', 'La librería MQTT no se ha cargado: hace falta internet para bajarla del CDN.');
      return;
    }
    if (!url || !topic) { this.setState('error', 'Falta el broker o el topic.'); return; }
    this.url = url; this.topic = topic;
    this.pingTopic = `${topic}/_app`;
    this.setState('connecting');
    let client;
    try {
      client = window.mqtt.connect(url, {
        clientId: `jezero-${Math.random().toString(16).slice(2, 10)}`,
        clean: true, keepalive: 15, connectTimeout: 8000, reconnectPeriod: 4000,
      });
    } catch (e) { this.setState('error', String(e?.message || e)); return; }
    this.client = client;
    client.on('connect', () => {
      client.subscribe([topic, this.pingTopic], { qos: 0 }, (err) => {
        if (err) this.setState('error', `No se pudo suscribir a ${topic}`);
        else { this.pingSent = 0; this.setState('ready'); }
      });
    });
    client.on('reconnect', () => { if (this.client === client) this.setState('connecting'); });
    client.on('close', () => { if (this.client === client && this.state === 'ready') this.setState('connecting'); });
    client.on('error', (e) => { if (this.client === client) this.setState('error', String(e?.message || e)); });
    client.on('message', (t, buf) => { if (this.client === client) this.receive(t, buf.toString()); });
    clearInterval(this.timer);
    this.timer = setInterval(() => this.watchdog(), PING_MS / 4);
  }

  // Vigila el enlace: manda un latido cada PING_MS y reconecta si no vuelve.
  watchdog() {
    if (this.state !== 'ready' || !this.client) return;
    const now = performance.now();
    if (this.pingSent && now - this.pingSent > PING_LOST_MS) {
      this.reconnects++;
      this.setState('connecting', null);
      this.connect(this.url, this.topic);               // el socket estaba muerto: se abre otro
      return;
    }
    if (!this.pingSent && now - Math.max(this.lastAt, this.pingOkAt || 0) > PING_MS) {
      this.pingSent = now;
      try { this.client.publish(this.pingTopic, '1', { qos: 0 }); } catch { /* el socket ya no está */ }
    }
  }

  receive(topic, text) {
    if (topic === this.pingTopic) {                     // es nuestro propio latido: el enlace vive
      this.pingSent = 0;
      this.pingOkAt = performance.now();
      return;
    }
    this.count++;
    this.last = text.length > 90 ? `${text.slice(0, 90)}…` : text;
    this.lastAt = performance.now();
    const g = parseGesture(text);
    // Un fallo al pintar un gesto no puede tumbar el enlace: el guante tiene que seguir llegando.
    try { this.onMessage?.(topic, this.last, g); } catch (e) { console.error('MQTT onMessage', e); }
    if (g) { try { this.onGesture?.(g); } catch (e) { console.error('MQTT onGesture', e); } }
  }

  // Publica en el mismo topic: los botones de prueba imitan al dispositivo y el mensaje vuelve
  // por el broker, así se comprueba el camino completo sin tener el ESP32 delante.
  publish(text) {
    if (this.state !== 'ready' || !this.client) return false;
    this.client.publish(this.topic, text, { qos: 0 });
    return true;
  }

  disconnect() {
    const client = this.client;
    this.client = null;
    clearInterval(this.timer);
    this.timer = null;
    this.pingSent = 0;
    if (client) { try { client.end(true); } catch { /* ya estaba cerrado */ } }
    if (this.state !== 'off') this.setState('off');
  }
}

// Confirmación por gesto sostenido: el círculo se llena en `holdMs` mientras sigan llegando DELANTE.
// REPOSO no interviene. Lo único que cancela es que el guante deje de mandar DELANTE: si ya había
// llegado más de uno (el guante publica en continuo) y pasan `gapMs` sin otro, el brazo ha bajado.
// Si el guante manda un único DELANTE por gesto, no hay nada que vigilar y se completa a los `holdMs`.
//
// Tras confirmar, el gesto queda "gastado": el brazo sigue extendido y el guante sigue publicando
// DELANTE, así que sin esto se confirmaría un checkpoint cada `holdMs` en cadena. Se vuelve a
// armar cuando pasan `rearmMs` sin un solo DELANTE.
export class GestureHold {
  constructor({ holdMs = 2000, gapMs = 1000, rearmMs = 1200, onDone, onCancel, onStart } = {}) {
    this.holdMs = holdMs; this.gapMs = gapMs; this.rearmMs = rearmMs;
    this.onDone = onDone; this.onCancel = onCancel; this.onStart = onStart;
    this.t0 = 0; this.seen = 0; this.n = 0; this.spent = false;
  }

  get active() { return this.t0 > 0; }

  progress(now = performance.now()) {
    return this.t0 ? Math.min(1, (now - this.t0) / this.holdMs) : 0;
  }

  // DELANTE
  push(now = performance.now()) {
    if (this.spent) {
      if (now - this.seen <= this.rearmMs) { this.seen = now; return; }   // el brazo no ha bajado todavía
      this.spent = false;
    }
    this.seen = now;
    if (!this.t0) { this.t0 = now; this.n = 1; this.onStart?.(); } else this.n++;
  }

  tick(now = performance.now()) {
    if (this.spent && now - this.seen > this.rearmMs) this.spent = false;
    if (!this.t0) return;
    if (this.n > 1 && now - this.seen > this.gapMs) { this.t0 = 0; this.onCancel?.(); return; }
    if (now - this.t0 >= this.holdMs) {
      this.t0 = 0;
      this.spent = true; this.seen = now;
      this.onDone?.();
    }
  }
}
