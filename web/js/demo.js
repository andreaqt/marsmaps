// Demo con teléfono: sesión, código QR y flujo de posiciones (Server-Sent Events) desde
// tools/serve.py. Convierte las posiciones GPS terrestres en desplazamientos locales en
// metros (este, norte) respecto a la primera posición fiable.

const M_PER_DEG = 111320;   // metros por grado de latitud en la Tierra (aproximado)
export const MAX_ACC = 50;  // se ignoran posiciones con un error mayor que este (m)
const LOST_MS = 10000;      // sin mensajes durante este tiempo = teléfono desconectado

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => (b % 36).toString(36)).join('') +
  Date.now().toString(36).slice(-4);

export class PhoneLink {
  constructor({ onFix, onStep, onHeading, onStatus }) {
    this.onFix = onFix;         // ({ e, n, step }) desplazamiento GPS en metros desde el origen
    this.onStep = onStep;       // (rumbo | null, rel) paso del podómetro; rel = grados respecto al frente (0, 180, ±90)
    this.onHeading = onHeading; // (rumbo) la brújula del móvil ha girado; grados desde el norte
    this.onStatus = onStatus;   // cambio de estado de la conexión
    this.es = null;
    this.reset();
  }

  reset() {
    this.phone = false;         // el teléfono ha dicho hola y no se ha despedido
    this.everConnected = false;
    this.lastSeen = 0;
    this.acc = null;
    this.weak = false;
    this.origin = null;         // primera posición fiable (lat, lon)
    this.raw = null;            // última posición fiable
    this.last = null;           // último desplazamiento aceptado { e, n }
  }

  async start() {
    await this.refreshInfo();
    this.sid = randomId();
    this.connect();
  }

  // Estado del servidor: IPs locales, puerto HTTPS y túnel público (off | starting | ready | error).
  async refreshInfo() {
    const r = await fetch('/api/info', { cache: 'no-store' });
    if (!r.ok) throw new Error('El servidor no tiene la API de demo');
    this.info = await r.json();
    return this.info;
  }

  get secure() { return !!this.info.httpsPort || !!this.info.publicUrl; }

  // Formas de llegar al servidor desde el móvil: el túnel (por internet) primero, luego la red local.
  routes() {
    const list = this.info.ips.map((ip) => ({ value: ip, label: `Red local · ${ip}` }));
    if (this.info.publicUrl) list.unshift({ value: 'tunnel', label: 'Internet · túnel HTTPS (recomendado)' });
    return list;
  }

  url(route = this.routes()[0].value) {
    if (route === 'tunnel' && this.info.publicUrl) return `${this.info.publicUrl}/phone.html?s=${this.sid}`;
    return this.info.httpsPort
      ? `https://${route}:${this.info.httpsPort}/phone.html?s=${this.sid}`
      : `http://${route}:${location.port || 80}/phone.html?s=${this.sid}`;
  }

  connect() {
    this.es?.close();
    this.es = new EventSource(`/api/stream?s=${this.sid}`);
    this.es.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      this.handle(msg);
    };
  }

  // Nueva sesión: el teléfono anterior deja de controlar el marcador.
  newSession() {
    this.sid = randomId();
    this.reset();
    this.connect();
    this.onStatus();
  }

  stop() {
    this.es?.close();
    this.es = null;
  }

  get connected() { return this.phone && performance.now() - this.lastSeen < LOST_MS; }
  get silentFor() { return (performance.now() - this.lastSeen) / 1000; }

  handle(msg) {
    this.lastSeen = performance.now();
    const was = this.connected;
    this.phone = msg.type !== 'bye';
    if (this.phone) this.everConnected = true;
    if (msg.type === 'pos') this.position(msg);
    if (msg.type === 'step') this.onStep(msg.heading ?? null, msg.rel ?? (msg.dir < 0 ? 180 : 0));
    if (msg.type === 'head' && msg.heading != null) this.onHeading(msg.heading);
    if (was !== this.connected || msg.type === 'hello' || msg.type === 'bye') this.onStatus();
  }

  position(msg) {
    this.acc = msg.acc ?? null;
    this.weak = this.acc != null && this.acc > MAX_ACC;
    if (this.weak) return;
    this.raw = { lat: msg.lat, lon: msg.lon };
    if (!this.origin) { this.setOrigin(); return; }
    const e = (msg.lon - this.origin.lon) * M_PER_DEG * this.cosLat;
    const n = (msg.lat - this.origin.lat) * M_PER_DEG;
    const step = Math.hypot(e - this.last.e, n - this.last.n);
    // Pequeña zona muerta proporcional al error: filtra el temblor del GPS sin retrasar el movimiento.
    if (step < clamp((this.acc ?? 10) * 0.2, 1, 4)) return;
    this.last = { e, n };
    this.onFix({ e, n, step });
  }

  // La posición actual del teléfono pasa a ser el origen (se corresponde con el punto A).
  setOrigin() {
    if (!this.raw) { this.origin = null; return; }
    this.origin = { ...this.raw };
    this.cosLat = Math.cos((this.origin.lat * Math.PI) / 180);
    this.last = { e: 0, n: 0 };
    this.onFix({ e: 0, n: 0, step: 0, origin: true });
  }
}

// Dibuja el código QR en un canvas con la librería qrcode-generator (global `qrcode`).
export function drawQR(canvas, text) {
  const g = canvas.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, canvas.width, canvas.height);
  if (typeof window.qrcode !== 'function') return false;
  const qr = window.qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount(), margin = 3;
  const px = Math.floor(canvas.width / (n + 2 * margin));
  const off = Math.floor((canvas.width - px * n) / 2);
  g.fillStyle = '#0b0806';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) g.fillRect(off + c * px, off + r * px, px, px);
  return true;
}
