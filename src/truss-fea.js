import { validateTruss, vectorBetween } from './truss-model.js';

const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);

function cholesky(matrix, rhs) {
  const n = rhs.length;
  let max = 0;
  for (let i = 0; i < n; i++) max = Math.max(max, matrix[i * n + i]);
  for (let i = 0; i < n; i++) {
    const row = i * n;
    for (let j = 0; j <= i; j++) {
      const col = j * n;
      let value = matrix[row + j];
      for (let k = 0; k < j; k++) value -= matrix[row + k] * matrix[col + k];
      if (i === j) {
        if (!(value > max * 1e-12)) throw new Error('刚度矩阵奇异或病态。检查欠约束、机构、共面杆系或刚度跨度。');
        matrix[row + j] = Math.sqrt(value);
      } else {
        matrix[row + j] = value / matrix[col + j];
      }
    }
  }
  for (let i = 0; i < n; i++) {
    const row = i * n;
    for (let j = 0; j < i; j++) rhs[i] -= matrix[row + j] * rhs[j];
    rhs[i] /= matrix[row + i];
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let j = i + 1; j < n; j++) rhs[i] -= matrix[j * n + i] * rhs[j];
    rhs[i] /= matrix[i * n + i];
  }
  return rhs;
}

export function solveTruss(input) {
  const { nodes, members } = validateTruss(input);
  if (!members.length) throw new Error('请至少建立一根连接杆件。');
  const connected = new Set(members.flatMap(({ a, b }) => [a, b]));
  const isolated = nodes.find(item => !connected.has(item.id));
  if (isolated) throw new Error('节点 #' + isolated.id + ' 未连接杆件。');
  const ids = new Map(nodes.map((item, i) => [item.id, i]));
  const free = [];
  const rows = new Int32Array(nodes.length * 3).fill(-1);
  const forces = Float64Array.from(nodes.flatMap(item => item.load));
  nodes.forEach(({ fixed }, i) => fixed.forEach((value, axis) => {
    if (!value) {
      rows[3 * i + axis] = free.length;
      free.push(3 * i + axis);
    }
  }));
  const n = free.length;
  const matrix = new Float64Array(n * n);
  const elements = members.map(member => {
    const a = ids.get(member.a);
    const b = ids.get(member.b);
    const delta = vectorBetween(nodes[a], nodes[b]);
    const length = Math.hypot(...delta);
    const axial = delta.map(value => value / length);
    const direction = [...axial.map(value => -value), ...axial];
    const stiffness = member.young * member.area / length;
    const dofs = [3 * a, 3 * a + 1, 3 * a + 2, 3 * b, 3 * b + 1, 3 * b + 2];
    const index = dofs.map(dof => rows[dof]);
    for (let i = 0; i < 6; i++) {
      if (index[i] < 0) continue;
      for (let j = 0; j < 6; j++) {
        if (index[j] >= 0 && index[j] <= index[i]) {
          matrix[index[i] * n + index[j]] += stiffness * direction[i] * direction[j];
        }
      }
    }
    return { member, length, direction, stiffness, dofs };
  });
  const reduced = cholesky(matrix, Float64Array.from(free, dof => forces[dof]));
  const displacement = new Float64Array(forces.length);
  free.forEach((dof, i) => { displacement[dof] = reduced[i]; });
  const internal = new Float64Array(forces.length);
  const bars = elements.map(({ member, length, direction, stiffness, dofs }) => {
    const extension = dot(direction, dofs.map(dof => displacement[dof]));
    const force = stiffness * extension;
    dofs.forEach((dof, i) => { internal[dof] += direction[i] * force; });
    return { id: member.id, length, extension, force, stress: force / member.area, volume: member.area * length };
  });
  let residual = 0;
  const results = nodes.map((item, i) => {
    const u = [0, 1, 2].map(axis => displacement[3 * i + axis]);
    const reaction = item.fixed.map((fixed, axis) => {
      const dof = 3 * i + axis;
      const difference = internal[dof] - forces[dof];
      if (!fixed) residual = Math.max(residual, Math.abs(difference));
      return fixed ? difference : 0;
    });
    return { id: item.id, displacement: u, reaction };
  });
  const maxDisplacement = Math.max(...results.map(item => Math.hypot(...item.displacement)));
  const maxStress = Math.max(...bars.map(item => Math.abs(item.stress)));
  const volume = bars.reduce((sum, bar) => sum + bar.volume, 0);
  const compliance = dot(forces, displacement);
  if (![maxDisplacement, maxStress, residual, volume, compliance].every(Number.isFinite)) {
    throw new Error('求解数值超出有效范围。请检查输入和单位。');
  }
  return { nodes: results, bars, maxDisplacement, maxStress, volume, residual, compliance };
}
