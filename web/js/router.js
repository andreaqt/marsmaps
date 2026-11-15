// A* sobre la rejilla N x N con 8 vecinos.
// Coste de un paso = distancia (km) x multiplicador medio de las dos celdas.
import { N, cellKmY, cellKmX, minCellKm } from './analysis.js';

class Heap {
  constructor() { this.f = []; this.n = []; }
  get size() { return this.n.length; }
  push(f, node) {
    const F = this.f, Nn = this.n;
    let i = Nn.length;
    F.push(f); Nn.push(node);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (F[p] <= f) break;
      F[i] = F[p]; Nn[i] = Nn[p]; i = p;
    }
    F[i] = f; Nn[i] = node;
  }
  pop() {
    const F = this.f, Nn = this.n;
    const top = Nn[0];
    const f = F.pop(), node = Nn.pop();
    const len = Nn.length;
    if (len > 0) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= len) break;
        if (c + 1 < len && F[c + 1] < F[c]) c++;
        if (F[c] >= f) break;
        F[i] = F[c]; Nn[i] = Nn[c]; i = c;
      }
      F[i] = f; Nn[i] = node;
    }
    return top;
  }
}

// elev (m) y gradeK: penalización por desnivel en el sentido de la marcha,
// gradeK x (desnivel / distancia)² sumado al multiplicador del paso.
export function findPath(start, goal, mul, blocked, elev, gradeK = 0) {
  const total = N * N;
  const g = new Float32Array(total).fill(Infinity);
  const from = new Int32Array(total).fill(-1);
  const closed = new Uint8Array(total);
  const gr = (goal / N) | 0, gc = goal % N;

  const h = (i) => {
    const dr = Math.abs(((i / N) | 0) - gr), dc = Math.abs((i % N) - gc);
    return minCellKm * (Math.max(dr, dc) + 0.41421 * Math.min(dr, dc));   // admisible: nunca sobreestima
  };

  const heap = new Heap();
  g[start] = 0;
  heap.push(h(start), start);

  while (heap.size) {
    const cur = heap.pop();
    if (closed[cur]) continue;
    if (cur === goal) break;
    closed[cur] = 1;
    const r = (cur / N) | 0, c = cur % N;
    const kx = cellKmX(r);
    for (let dr = -1; dr <= 1; dr++) {
      const nr = r + dr;
      if (nr < 0 || nr >= N) continue;
      for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const nc = c + dc;
        if (nc < 0 || nc >= N) continue;
        const nb = nr * N + nc;
        if (closed[nb] || (blocked[nb] && nb !== goal)) continue;
        const dist = Math.hypot(dc * kx, dr * cellKmY);
        const grade = gradeK ? (elev[nb] - elev[cur]) / (dist * 1000) : 0;
        const ng = g[cur] + dist * (0.5 * (mul[cur] + mul[nb]) + gradeK * grade * grade);
        if (ng < g[nb]) {
          g[nb] = ng;
          from[nb] = cur;
          heap.push(ng + h(nb), nb);
        }
      }
    }
  }

  if (from[goal] === -1 && goal !== start) return null;
  const path = [];
  for (let i = goal; i !== -1; i = from[i]) path.push(i);
  return path.reverse();
}
