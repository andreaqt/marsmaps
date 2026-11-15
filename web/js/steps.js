// Podómetro para el móvil: detecta pasos con el acelerómetro y estima hacia dónde va cada uno
// respecto al frente del usuario (adelante, atrás, izquierda o derecha).
//
// Pasos: picos de la aceleración vertical (sin gravedad), con histéresis y un intervalo mínimo.
//
// Dirección: la aceleración horizontal se integra para estimar la velocidad del móvil en sus
// ejes "frente" y "derecha" (el frente es hacia donde apunta el móvil, el mismo que usa la
// brújula). Cada paso va hacia donde apunta la velocidad media alrededor del paso.
//   * Cuando el móvil está quieto, la velocidad se pone a cero y se mide el sesgo del sensor,
//     así el error no se acumula entre pasos.
//   * Andando sin parar la estimación se desvanece (no hay paradas con las que corregirla): se
//     mantiene el último sentido y solo cambia si dos pasos seguidos indican otro.
//   * Los primeros pasos tras empezar se suponen hacia delante y fijan el signo del sensor, que
//     cambia entre fabricantes.

const MIN_STEP_MS = 300;     // dos pasos no pueden estar más cerca que esto
const DECIDE_MS = 200;       // espera tras el pico vertical antes de decidir la dirección
const WINDOW_MS = 550;       // la velocidad se promedia en esta ventana (acaba al decidir)
const TAU_VEL = 1.2;         // s: fuga de la velocidad integrada (limita la deriva andando)
const TAU_GRAV = 4;          // s: media lenta que separa la gravedad en móviles sin giroscopio
const TAU_GRAV_GYRO = 0.15;  // s: suavizado de la gravedad cuando el móvil ya la da separada
const STILL_ACC = 0.3;       // m/s² por encima del ruido de fondo: por debajo, el móvil está quieto
const MAX_FLOOR = 0.6;       // m/s²: ruido de fondo máximo admitido
const STILL_MS = 200;        // tiempo quieto para poner la velocidad a cero
const CALIBRATION = 3;       // pasos hacia delante con los que se fija el signo
const MIN_FRESH = 0.12;      // m/s: velocidad media mínima para fiarse, viniendo de parado
const MIN_WALKING = 0.25;    // m/s: lo mismo andando sin parar (la estimación es peor)
const SIDE_RATIO = 1.5;      // lateral si la componente lateral supera a la frontal por este factor

const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const norm = (a) => Math.hypot(a.x, a.y, a.z) || 1;
const cross = (a, b) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });

// Eje "frente" del móvil en horizontal: la cara trasera (−z) si va en vertical,
// la parte de arriba (+y) si va tumbado.
function forwardAxis(up) {
  let best = null, bestLen = 0;
  for (const c of [{ x: 0, y: 0, z: -1 }, { x: 0, y: 1, z: 0 }]) {
    const k = dot(c, up);
    const h = { x: c.x - k * up.x, y: c.y - k * up.y, z: c.z - k * up.z };
    const len = norm(h);
    if (len > bestLen) { bestLen = len; best = { x: h.x / len, y: h.y / len, z: h.z / len }; }
  }
  return best;
}

export class StepDetector {
  // inverted: iOS entrega la aceleración con el signo contrario al de Android y al estándar.
  constructor({ threshold = 0.8, onStep = () => {}, inverted = false } = {}) {
    this.threshold = threshold;  // m/s² de aceleración vertical para contar un paso
    this.onStep = onStep;        // ({ rel: 0 | 180 | 90 | -90, calibrating, speed })
    this.inverted = inverted;
    this.detectDirection = true; // si es false, todos los pasos cuentan hacia delante
    this.lastT = null;
    this.linSign = 1; this.errSame = 0; this.errOpp = 0;
    this.grav = null;
    this.smooth = 0;
    this.armed = true;
    this.lastStep = -Infinity;
    this.decideAt = null;        // hay un paso detectado pendiente de decidir su dirección
    this.peak = 0;               // intensidad del último paso (para ajustar la sensibilidad)
    this.slow = { x: 0, y: 0, z: 0 };   // aceleración suavizada (~0,1 s)
    this.activity = 0;           // nivel de movimiento (m/s²)
    this.floor = MAX_FLOOR;      // ruido de fondo: el nivel más bajo visto últimamente
    this.stillMs = 0;
    this.still = false;
    this.rested = true;          // el móvil ha estado quieto desde el último paso
    this.vel = { f: 0, s: 0 };   // velocidad estimada: frente y derecha (m/s)
    this.bias = { f: 0, s: 0 };
    this.buf = [];               // velocidades recientes { t, f, s }
    this.samples = 0;            // lecturas recibidas (para comprobar que el sensor funciona)
    this.resetDirection();
  }

  // Vuelve a aprender el signo con los próximos pasos, que se suponen hacia delante.
  resetDirection() {
    this.sign = 1;
    this.calSum = 0;
    this.calLeft = CALIBRATION;
    this.lastRel = 0;
    this.doubt = 0;
  }

  // t en ms; withGravity = accelerationIncludingGravity; linear = acceleration (puede ser null).
  push(t, withGravity, linear) {
    if (!withGravity || withGravity.x == null) return;
    this.samples++;
    const k = this.inverted ? -1 : 1;
    const g = { x: k * withGravity.x, y: k * withGravity.y, z: k * withGravity.z };
    const dt = this.lastT == null ? 0.016 : Math.min(0.1, Math.max(0.001, (t - this.lastT) / 1000));
    this.lastT = t;

    // Gravedad: si el móvil da la aceleración sin gravedad (tiene giroscopio), la diferencia entre
    // las dos lecturas es la gravedad exacta; si no, se aproxima con una media lenta.
    const hasLin = !!linear && linear.x != null;
    let lin0 = null;
    if (hasLin) {
      // Las dos lecturas tienen que diferir justo en la gravedad (9,81 m/s²). Si eso solo se cumple
      // sumándolas, este navegador da la aceleración sin gravedad con el signo contrario.
      const L = { x: k * linear.x, y: k * linear.y, z: k * linear.z };
      const same = Math.hypot(g.x - L.x, g.y - L.y, g.z - L.z) - 9.81;
      const opp = Math.hypot(g.x + L.x, g.y + L.y, g.z + L.z) - 9.81;
      this.errSame += (same * same - this.errSame) * 0.03;
      this.errOpp += (opp * opp - this.errOpp) * 0.03;
      if (this.errSame > 0.05 && this.errOpp < 0.3 * this.errSame) this.linSign = -1;
      else if (this.errOpp > 0.05 && this.errSame < 0.3 * this.errOpp) this.linSign = 1;
      lin0 = { x: this.linSign * L.x, y: this.linSign * L.y, z: this.linSign * L.z };
    }
    const gs = hasLin ? { x: g.x - lin0.x, y: g.y - lin0.y, z: g.z - lin0.z } : g;
    if (!this.grav) this.grav = { ...gs };
    else {
      const a = 1 - Math.exp(-dt / (hasLin ? TAU_GRAV_GYRO : TAU_GRAV));
      this.grav.x += (gs.x - this.grav.x) * a;
      this.grav.y += (gs.y - this.grav.y) * a;
      this.grav.z += (gs.z - this.grav.z) * a;
    }
    const n = norm(this.grav);
    const up = { x: this.grav.x / n, y: this.grav.y / n, z: this.grav.z / n };
    const lin = lin0 ?? { x: g.x - this.grav.x, y: g.y - this.grav.y, z: g.z - this.grav.z };
    const fwd = forwardAxis(up), right = cross(fwd, up);
    const v = dot(lin, up), af = dot(lin, fwd), as = dot(lin, right);

    // ¿Quieto? Entonces la velocidad es cero y lo que marque el sensor es su sesgo.
    // El nivel de movimiento se compara con el ruido de fondo, que depende del móvil y de la mano.
    const q = 1 - Math.exp(-dt / 0.1);
    this.slow.x += (lin.x - this.slow.x) * q;
    this.slow.y += (lin.y - this.slow.y) * q;
    this.slow.z += (lin.z - this.slow.z) * q;
    this.activity = Math.hypot(this.slow.x, this.slow.y, this.slow.z);
    this.floor = Math.min(MAX_FLOOR, this.activity < this.floor ? this.activity : this.floor + dt * 0.05);
    this.stillMs = this.activity < this.floor + STILL_ACC ? this.stillMs + dt * 1000 : 0;
    this.still = this.stillMs >= STILL_MS;
    if (this.still) {
      const b = 1 - Math.exp(-dt / 0.5);
      this.bias.f += (af - this.bias.f) * b;
      this.bias.s += (as - this.bias.s) * b;
      this.vel.f = this.vel.s = 0;
      if (this.decideAt == null) this.rested = true;
    } else {
      const leak = Math.exp(-dt / TAU_VEL);
      this.vel.f = this.vel.f * leak + (af - this.bias.f) * dt;
      this.vel.s = this.vel.s * leak + (as - this.bias.s) * dt;
    }
    this.buf.push({ t, f: this.vel.f, s: this.vel.s });
    while (this.buf.length && t - this.buf[0].t > WINDOW_MS) this.buf.shift();

    // Pico vertical = paso. La dirección se decide un poco después, con la velocidad de alrededor.
    this.smooth += (v - this.smooth) * (1 - Math.exp(-dt / 0.035));   // quita el temblor de la mano
    if (this.smooth > this.peak) this.peak = this.smooth;
    if (this.armed && this.smooth > this.threshold && t - this.lastStep > MIN_STEP_MS) {
      this.armed = false;
      this.lastStep = t;
      this.peak = this.smooth;
      this.decideAt = t + DECIDE_MS;
    } else if (!this.armed && this.smooth < this.threshold * 0.3) {
      this.armed = true;
    }
    if (this.decideAt != null && t >= this.decideAt) {
      this.decideAt = null;
      this.emitStep();
    }
  }

  emitStep() {
    let f = 0, s = 0;
    for (const p of this.buf) { f += p.f; s += p.s; }
    f /= this.buf.length || 1; s /= this.buf.length || 1;
    const speed = Math.hypot(f, s);
    const fresh = this.rested;
    this.rested = false;

    let rel = this.lastRel;
    if (this.calLeft > 0) {                        // calibrando: pasos hacia delante
      if (speed >= MIN_FRESH) { this.calSum += f; this.calLeft--; }
      if (this.calLeft === 0 && this.calSum < 0) this.sign = -1;
      rel = 0;
    } else if (!this.detectDirection) {
      rel = 0;
    } else if (speed >= (fresh ? MIN_FRESH : MIN_WALKING)) {
      const cf = f * this.sign, cs = s * this.sign;
      const seen = Math.abs(cs) > SIDE_RATIO * Math.abs(cf) ? (cs > 0 ? 90 : -90) : (cf >= 0 ? 0 : 180);
      if (fresh || seen === this.lastRel) { rel = seen; this.doubt = 0; }
      else if (++this.doubt >= 2) { rel = seen; this.doubt = 0; }   // andando: hace falta confirmarlo
    } else {
      this.doubt = 0;
    }
    this.lastRel = rel;
    this.onStep({ rel, calibrating: this.calLeft, speed });
  }
}
