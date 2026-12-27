import test from 'node:test';
import assert from 'node:assert/strict';
import { solveTruss } from '../src/truss-fea.js';
import { materialVolume, trussPreset, validateTruss } from '../src/truss-model.js';

const close = (a, b, tolerance = 1e-8) => assert.ok(Math.abs(a - b) <= tolerance, a + ' differs from ' + b);
const cross = ([a, b, c], [x, y, z]) => [b * z - c * y, c * x - a * z, a * y - b * x];
const axial = { ...trussPreset('empty'),
  nodes: [{ id: 1, position: [0, 0, 0], fixed: [true, true, true], load: [0, 0, 0] },
    { id: 2, position: [1200, 0, 0], fixed: [false, true, true], load: [20000, 0, 0] }],
  members: [{ id: 1, a: 1, b: 2, young: 200000, area: 400 }] };

function equilibrium(model, result) {
  const force = [0, 0, 0];
  const moment = [0, 0, 0];
  model.nodes.forEach((node, i) => {
    const combined = node.load.map((v, j) => v + result.nodes[i].reaction[j]);
    const torque = cross(node.position, combined);
    for (let axis = 0; axis < 3; axis++) {
      force[axis] += combined[axis];
      moment[axis] += torque[axis];
    }
  });
  force.forEach(value => close(value, 0, 1e-7));
  moment.forEach(value => close(value, 0, 1e-4));
  assert.ok(result.residual < 1e-7);
}

test('axial bar matches displacement, signed stress, reaction and material volume', t => {
  const result = solveTruss(axial);
  close(result.nodes[1].displacement[0], 0.3);
  close(result.bars[0].force, 20000);
  close(result.bars[0].stress, 50);
  close(result.nodes[0].reaction[0], -20000);
  close(result.volume, 480000);
  close(result.compliance, 6000);
  equilibrium(axial, result);
  const compression = solveTruss({ ...axial, nodes: axial.nodes.map(node => ({ ...node, load: node.load.map(v => -v) })) });
  close(compression.bars[0].stress, -50);
  t.diagnostic('analytical ux=0.300 mm, stress=50 MPa, volume=480000 mm3');
});

test('fully constrained body supports reaction-only loading', () => {
  const model = { ...axial, nodes: axial.nodes.map(node => ({ ...node, fixed: [true, true, true] })) };
  const result = solveTruss(model);
  close(result.maxDisplacement, 0);
  close(result.bars[0].force, 0);
  close(result.nodes[1].reaction[0], -20000);
  equilibrium(model, result);
});

for (const kind of ['tetra', 'bridge']) {
  test(kind + ' resists loads in space and satisfies equilibrium and energy balance', t => {
    const model = trussPreset(kind);
    const result = solveTruss(model);
    const work = result.bars.reduce((sum, bar) => sum + bar.force * bar.extension, 0);
    assert.ok(result.maxDisplacement > 0);
    assert.ok(result.bars.some(bar => bar.force > 0));
    assert.ok(result.bars.some(bar => bar.force < 0));
    close(result.compliance, work, 1e-6);
    close(materialVolume(model), result.volume, 1e-6);
    equilibrium(model, result);
    t.diagnostic('max displacement=' + result.maxDisplacement.toFixed(6) + ' mm, residual=' + result.residual.toExponential(2) + ' N');
  });
}

test('true spatial rotation preserves forces, stress and global displacement metrics', () => {
  const model = trussPreset('tetra');
  const rotate = ([x, y, z]) => [y, -z, -x];
  const rotated = { ...model, nodes: model.nodes.map(node => ({ ...node,
    position: rotate(node.position), load: rotate(node.load), fixed: [node.fixed[1], node.fixed[2], node.fixed[0]] })) };
  const base = solveTruss(model);
  const next = solveTruss(rotated);
  base.bars.forEach((item, i) => close(item.force, next.bars[i].force));
  base.nodes.forEach((item, i) => rotate(item.displacement).forEach((value, axis) =>
    close(value, next.nodes[i].displacement[axis], 1e-12)));
  close(base.maxDisplacement, next.maxDisplacement, 1e-12);
  equilibrium(rotated, next);
});

test('arbitrary-axis rotation preserves displacement and reaction vectors', () => {
  const model = trussPreset('tetra');
  model.nodes.slice(0, 3).forEach(node => { node.fixed = [true, true, true]; });
  const axis = [1, 2, 3].map(value => value / Math.sqrt(14));
  const angle = 0.67;
  const rotate = vector => {
    const along = axis.reduce((sum, value, i) => sum + value * vector[i], 0);
    const perpendicular = cross(axis, vector);
    return vector.map((value, i) => value * Math.cos(angle)
      + perpendicular[i] * Math.sin(angle) + axis[i] * along * (1 - Math.cos(angle)));
  };
  const rotated = { ...model, nodes: model.nodes.map(node => ({ ...node,
    position: rotate(node.position), load: rotate(node.load) })) };
  const base = solveTruss(model);
  const next = solveTruss(rotated);
  base.bars.forEach((item, i) => close(item.force, next.bars[i].force));
  base.nodes.forEach((item, i) => {
    rotate(item.displacement).forEach((value, j) => close(value, next.nodes[i].displacement[j], 1e-12));
    rotate(item.reaction).forEach((value, j) => close(value, next.nodes[i].reaction[j]));
  });
  equilibrium(rotated, next);
});

test('reject unsupported mechanisms, duplicate bars, zero length and isolated nodes', () => {
  const mechanism = { ...axial, nodes: [axial.nodes[0], { ...axial.nodes[1], fixed: [false, false, true] }] };
  assert.throws(() => solveTruss(mechanism), /机构|欠约束/);
  assert.throws(() => validateTruss({ ...axial, members: [...axial.members, { ...axial.members[0], id: 2, a: 2, b: 1 }] }), /已有杆件/);
  assert.throws(() => validateTruss({ ...axial, nodes: [axial.nodes[0], { ...axial.nodes[1], position: [0, 0, 0] }] }), /长度/);
  assert.throws(() => solveTruss({ ...axial, nodes: [...axial.nodes, { id: 3, position: [0, 0, 10],
    fixed: [false, false, false], load: [0, 0, 0] }] }), /未连接/);
  assert.throws(() => validateTruss({ ...axial, members: [{ ...axial.members[0], area: 0 }] }), /截面积/);
});
