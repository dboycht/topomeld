import { casesOf, node, validateModel } from './model.js';

export const minStiffness = 1e-4;
export const stiffnessScale = (density, p) => minStiffness + (1 - minStiffness) * density ** p;

function strainMatrix(xi, eta, dx, dy) {
  const b = Array.from({ length: 3 }, () => new Float64Array(8));
  const signs = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  signs.forEach(([sx, sy], i) => {
    const x = sx * (1 + sy * eta) / (2 * dx);
    const y = sy * (1 + sx * xi) / (2 * dy);
    b[0][2 * i] = b[2][2 * i + 1] = x;
    b[1][2 * i + 1] = b[2][2 * i] = y;
  });
  return b;
}

function section(model) {
  const { young, poisson, nx, ny, width, height, thickness } = model;
  const scale = young / (1 - poisson ** 2);
  const d = [[1, poisson, 0], [poisson, 1, 0], [0, 0, (1 - poisson) / 2]];
  const dx = width / nx;
  const dy = height / ny;
  const db = b => d.map(row => Float64Array.from(b[0], (_, j) =>
    scale * (row[0] * b[0][j] + row[1] * b[1][j] + row[2] * b[2][j])));
  const k = new Float64Array(64);
  const gauss = 1 / Math.sqrt(3);
  for (const xi of [-gauss, gauss]) {
    for (const eta of [-gauss, gauss]) {
      const b = strainMatrix(xi, eta, dx, dy);
      const stress = db(b);
      for (let i = 0; i < 8; i++) {
        for (let j = 0; j < 8; j++) {
          k[8 * i + j] += dx * dy * thickness / 4
            * (b[0][i] * stress[0][j] + b[1][i] * stress[1][j] + b[2][i] * stress[2][j]);
        }
      }
    }
  }
  return { k, centerStress: db(strainMatrix(0, 0, dx, dy)) };
}

function requireConnected(mask, nx, ny) {
  const start = mask.findIndex(Boolean);
  if (start < 0) throw new Error('设计域至少需要一个材料单元。');
  const seen = new Uint8Array(mask.length);
  const queue = [start];
  seen[start] = 1;
  for (let i = 0; i < queue.length; i++) {
    const cell = queue[i];
    const x = cell % nx;
    const y = Math.floor(cell / nx);
    for (const other of [x > 0 ? cell - 1 : -1, x < nx - 1 ? cell + 1 : -1,
      y > 0 ? cell - nx : -1, y < ny - 1 ? cell + nx : -1]) {
      if (mask[other] && !seen[other]) {
        seen[other] = 1;
        queue.push(other);
      }
    }
  }
  if (mask.some((value, i) => value && !seen[i])) throw new Error('材料域必须通过网格边连通。');
}

export function assemble(input) {
  const model = validateModel(input);
  const { nx, ny, mask, supports } = model;
  requireConnected(mask, nx, ny);
  const count = (nx + 1) * (ny + 1);
  const size = 2 * count;
  const present = new Uint8Array(count);
  const fixed = new Uint8Array(size);
  const elements = [];
  mask.forEach((value, cell) => {
    if (!value) return;
    const a = node(cell % nx, Math.floor(cell / nx), nx);
    const ids = [a, a + 1, a + nx + 2, a + nx + 1];
    ids.forEach(id => { present[id] = 1; });
    elements.push({ cell, dofs: ids.flatMap(id => [2 * id, 2 * id + 1]) });
  });
  for (const { id, x, y } of supports) {
    if (!present[id]) throw new Error('存在不与材料域相连的支撑节点。');
    fixed[2 * id] = Number(x);
    fixed[2 * id + 1] = Number(y);
  }
  const free = [];
  const indexed = new Int32Array(size).fill(-1);
  for (let i = 0; i < count; i++) {
    const id = nx > ny ? node(Math.floor(i / (ny + 1)), i % (ny + 1), nx) : i;
    if (!present[id]) continue;
    for (const dof of [2 * id, 2 * id + 1]) {
      if (fixed[dof]) continue;
      indexed[dof] = free.length;
      free.push(dof);
    }
  }
  const cases = casesOf(model).map(({ name, weight, loads }) => {
    const prefix = model.schema === 2 ? '工况「' + name + '」 · ' : '';
    const f = new Float64Array(size);
    for (const { id, fx, fy } of loads) {
      if (!present[id]) throw new Error(prefix + '存在不与材料域相连的载荷节点。');
      f[2 * id] = fx;
      f[2 * id + 1] = fy;
    }
    if (!loads.length) throw new Error(prefix + '请至少施加一个非零载荷。');
    if (!free.some(dof => f[dof] !== 0)) throw new Error(prefix + '至少一个载荷分量必须作用于自由度。');
    return { name, weight, f };
  });
  if (!cases.some(item => item.weight > 0)) throw new Error('至少一个工况的优化权重须大于 0。');
  let bandwidth = 0;
  for (const element of elements) {
    element.rows = element.dofs.map(dof => indexed[dof]);
    const active = element.rows.filter(i => i >= 0);
    if (active.length) bandwidth = Math.max(bandwidth, Math.max(...active) - Math.min(...active));
  }
  return { model, elements, free, cases, fixed, bandwidth, ...section(model) };
}

function factorBand(lower, n, band) {
  const span = band + 1;
  let scale = 0;
  for (let i = 0; i < n; i++) scale = Math.max(scale, lower[i * span]);
  for (let row = 0; row < n; row++) {
    const ri = row * span;
    const start = Math.max(0, row - band);
    for (let col = start; col <= row; col++) {
      const ci = col * span;
      let sum = lower[ri + row - col];
      for (let j = start; j < col; j++) {
        sum -= lower[ri + row - j] * lower[ci + col - j];
      }
      if (col === row) {
        if (!(sum > scale * 1e-12)) throw new Error('刚度矩阵奇异或病态。检查支撑是否约束了平移和转动。');
        lower[ri] = Math.sqrt(sum);
      } else {
        lower[ri + row - col] = sum / lower[ci];
      }
    }
  }
}

function solveBand(lower, rhs, band) {
  const span = band + 1;
  const n = rhs.length;
  for (let i = 0; i < n; i++) {
    for (let j = Math.max(0, i - band); j < i; j++) rhs[i] -= lower[i * span + i - j] * rhs[j];
    rhs[i] /= lower[i * span];
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let j = i + 1; j < Math.min(n, i + band + 1); j++) rhs[i] -= lower[j * span + j - i] * rhs[j];
    rhs[i] /= lower[i * span];
  }
  return rhs;
}

export function analyze(mesh, density, penalty = 3, fields = true) {
  const { model, elements, k, free, cases, bandwidth } = mesh;
  const span = bandwidth + 1;
  const lower = new Float64Array(free.length * span);
  const weights = elements.map(({ cell }) => density ? stiffnessScale(density[cell], penalty) : 1);
  elements.forEach(({ rows }, e) => {
    const scale = weights[e];
    for (let i = 0; i < 8; i++) {
      if (rows[i] < 0) continue;
      for (let j = 0; j < 8; j++) {
        if (rows[j] < 0 || rows[j] > rows[i]) continue;
        lower[rows[i] * span + rows[i] - rows[j]] += k[i * 8 + j] * scale;
      }
    }
  });
  factorBand(lower, free.length, bandwidth);
  if (model.schema === 1) return evaluateCase(mesh, cases[0].f, lower, weights, fields);

  const results = [];
  const energy = fields ? new Float64Array(model.mask.length) : null;
  let compliance = 0;
  for (const { name, weight, f } of cases) {
    if (!fields && weight === 0) continue;
    const { energy: local, ...result } = evaluateCase(mesh, f, lower, weights, fields);
    compliance += weight * result.compliance;
    if (fields) {
      for (const { cell } of elements) energy[cell] += weight * local[cell];
      results.push({ name, weight, ...result });
    }
  }
  if (!(compliance > 0 && Number.isFinite(compliance))) throw new Error('加权柔度超出数值范围。');
  if (!fields) return { compliance };
  const peak = key => Math.max(...results.map(result => result[key]));
  const worstCase = results.reduce((worst, item, index) => item.compliance > results[worst].compliance ? index : worst, 0);
  return { compliance, energy, cases: results, worstCase,
    maxStress: peak('maxStress'), maxDisplacement: peak('maxDisplacement'), residual: peak('residual') };
}

function evaluateCase(mesh, f, lower, weights, fields) {
  const { model, elements, k, centerStress, free, fixed, bandwidth } = mesh;
  const result = solveBand(lower, Float64Array.from(free, i => f[i]), bandwidth);
  const displacement = new Float64Array(f.length);
  let compliance = 0;
  free.forEach((dof, i) => {
    displacement[dof] = result[i];
    compliance += f[dof] * result[i];
  });
  if (!(compliance > 0 && Number.isFinite(compliance))) throw new Error('求解结果超出数值范围。');
  if (!fields) return { compliance };

  const internal = new Float64Array(f.length);
  const stress = new Float64Array(model.mask.length);
  const energy = new Float64Array(model.mask.length);
  let maxStress = 0;
  elements.forEach(({ cell, dofs }, e) => {
    const local = dofs.map(i => displacement[i]);
    for (let i = 0; i < 8; i++) {
      let value = 0;
      for (let j = 0; j < 8; j++) value += k[i * 8 + j] * local[j];
      internal[dofs[i]] += weights[e] * value;
      energy[cell] += local[i] * value;
    }
    const [sx, sy, shear] = centerStress.map(row =>
      row.reduce((sum, value, i) => sum + value * local[i], 0) * weights[e]);
    stress[cell] = Math.hypot(sx - sy / 2, Math.sqrt(0.75) * sy, Math.sqrt(3) * shear);
    maxStress = Math.max(maxStress, stress[cell]);
  });
  const reactions = model.supports.map(({ id, x, y }) => ({
    id, fx: x ? internal[2 * id] - f[2 * id] : 0, fy: y ? internal[2 * id + 1] - f[2 * id + 1] : 0,
  }));
  let maxDisplacement = 0;
  let residual = 0;
  for (let dof = 0; dof < f.length; dof += 2) {
    maxDisplacement = Math.max(maxDisplacement, Math.hypot(displacement[dof], displacement[dof + 1]));
    for (const i of [dof, dof + 1]) {
      if (!fixed[i]) residual = Math.max(residual, Math.abs(internal[i] - f[i]));
    }
  }
  return { compliance, displacement, energy, reactions, stress, maxStress, maxDisplacement, residual };
}
