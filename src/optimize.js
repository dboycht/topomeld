import { analyze, minStiffness } from './fea.js';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const mean = (values, ids) => ids.reduce((sum, i) => sum + values[i], 0) / ids.length;

export function createOptimizer(mesh, params) {
  const { model } = mesh;
  const { mask, nx, ny } = model;
  const { volume, radius, penalty, method, seed } = params;
  if (!(volume >= 0.1 && volume <= 1 && radius >= 1 && radius <= 5
    && penalty >= 1 && penalty <= 5 && Number.isInteger(seed) && seed > 0 && seed <= 0xffffffff
    && ['simp', 'genetic'].includes(method))) throw new Error('优化参数超出有效范围。');
  const active = mesh.elements.map(e => e.cell);
  const design = active.filter(i => mask[i] === 1);
  if (!design.length) throw new Error('设计域中需要至少一个可优化单元。');
  const budget = volume * active.length;
  const floor = 0.001;
  const weights = new Float64Array(mask.length);
  const filter = active.map(i => {
    if (mask[i] === 2) return { i, entries: [[i, 1]] };
    const x = i % nx;
    const y = Math.floor(i / nx);
    const entries = [];
    const reach = Math.ceil(radius) - 1;
    let total = 0;
    for (let b = Math.max(0, y - reach); b <= Math.min(ny - 1, y + reach); b++) {
      for (let a = Math.max(0, x - reach); a <= Math.min(nx - 1, x + reach); a++) {
        const j = b * nx + a;
        const w = radius - Math.hypot(a - x, b - y);
        if (mask[j] && w > 0) {
          total += w;
          entries.push([j, w]);
        }
      }
    }
    return { i, entries: entries.map(([j, w]) => [j, w / total]) };
  });
  for (const { entries } of filter) {
    for (const [j, w] of entries) weights[j] += w;
  }
  const lockedMass = active.reduce((sum, i) => sum + (mask[i] === 2 ? weights[i] : 0), 0);
  const designWeight = active.length - lockedMass;
  const initial = (budget - lockedMass) / designWeight;
  if (initial < floor - 1e-10) {
    throw new Error('体积分数过低。增加目标体积，或减少保留材料与滤波半径。');
  }

  function physical(x) {
    const rho = new Float64Array(mask.length);
    for (const { i, entries } of filter) {
      for (const [j, w] of entries) rho[i] += w * x[j];
    }
    return rho;
  }

  function fit(x, transform, lo, hi) {
    const result = x.slice();
    for (let iteration = 0; iteration < 48; iteration++) {
      const multiplier = (lo + hi) / 2;
      let mass = lockedMass;
      for (const i of design) {
        result[i] = transform(i, multiplier);
        mass += weights[i] * result[i];
      }
      if (mass > budget) lo = multiplier;
      else hi = multiplier;
    }
    return result;
  }

  function measure(x, state) {
    const density = physical(x);
    const result = analyze(mesh, density, penalty);
    return { ...state, x, density, result, volume: mean(density, active) };
  }

  function begin() {
    const x = Float64Array.from(mask, value => value === 2 ? 1 : value === 1 ? clamp(initial, floor, 1) : 0);
    const state = measure(x, { index: 0, change: 0, rng: seed });
    if (method === 'genetic') state.population = [{ x, cost: state.result.compliance }];
    return state;
  }

  function gradient(state) {
    const sensitivity = new Float64Array(mask.length);
    for (const { i, entries } of filter) {
      const magnitude = penalty * (1 - minStiffness) * state.density[i] ** (penalty - 1)
        * Math.max(0, state.result.energy[i]);
      for (const [j, w] of entries) sensitivity[j] += magnitude * w;
    }
    return sensitivity;
  }

  function optimality(state) {
    const sensitivity = gradient(state);
    const ratios = design.map(i => sensitivity[i] / weights[i]);
    const max = Math.max(...ratios);
    if (!(max > 0)) return state.x.slice();
    const scores = new Float64Array(mask.length);
    design.forEach((i, j) => { scores[i] = Math.max(1e-16, ratios[j] / max); });
    return fit(state.x, (i, lambda) => clamp(state.x[i] * Math.sqrt(scores[i] / Math.exp(lambda)),
      Math.max(floor, state.x[i] - 0.15), Math.min(1, state.x[i] + 0.15)), -80, 80);
  }

  function evolve(state) {
    let rng = state.rng;
    const random = () => {
      rng ^= rng << 13;
      rng ^= rng >>> 17;
      rng ^= rng << 5;
      rng >>>= 0;
      return rng / 0x100000000;
    };
    const pool = [...state.population];
    for (let child = 0; child < 8; child++) {
      const a = state.population[Math.floor(random() * state.population.length)].x;
      const b = state.population[Math.floor(random() * state.population.length)].x;
      const vertical = random() < 0.5;
      const split = random() * (vertical ? nx : ny);
      const patch = design[Math.floor(random() * design.length)];
      const extent = 2 + random() * 6;
      const amplitude = (0.15 + random() * 0.35) * (random() < 0.5 ? -1 : 1);
      const genome = a.slice();
      for (const i of design) {
        const axis = vertical ? i % nx : Math.floor(i / nx);
        const distance = Math.hypot(i % nx - patch % nx, Math.floor(i / nx) - Math.floor(patch / nx));
        genome[i] = (axis <= split ? a[i] : b[i]) + amplitude * Math.max(0, 1 - distance / extent)
          + (random() - 0.5) * 0.04;
      }
      const x = fit(genome, (i, shift) => clamp(genome[i] - shift, floor, 1), -2, 2);
      pool.push({ x, cost: analyze(mesh, physical(x), penalty, false).compliance });
    }
    pool.sort((a, b) => a.cost - b.cost);
    const population = pool.slice(0, 5);
    return { x: population[0].x, rng, population };
  }

  function step(state) {
    const next = method === 'genetic' ? evolve(state) : { x: optimality(state), rng: state.rng };
    const change = Math.max(...design.map(i => Math.abs(next.x[i] - state.x[i])));
    const { x, ...data } = next;
    return measure(x, { ...data, index: state.index + 1, change });
  }
  return { begin, step };
}
