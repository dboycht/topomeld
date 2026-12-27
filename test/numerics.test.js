import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze, assemble } from '../src/fea.js';
import { node, preset, remesh, validateModel } from '../src/model.js';
import { createOptimizer } from '../src/optimize.js';

const close = (actual, expected, tolerance) => assert.ok(Math.abs(actual - expected) <= tolerance,
  'Expected ' + actual + ' within ' + tolerance + ' of ' + expected);
const sum = (items, map) => items.reduce((acc, item) => acc + map(item), 0);
const parameters = { method: 'simp', volume: 0.42, radius: 2, penalty: 3, seed: 17 };

function rectangle(nx, ny, width, height) {
  return { ...preset(), nx, ny, width, height, young: 70000, poisson: 0.25, thickness: 4,
    mask: Array(nx * ny).fill(1), supports: [], loads: [] };
}

function balance(model, result) {
  const items = [...model.loads, ...result.reactions];
  const moment = ({ id, fx, fy }) => id % (model.nx + 1) * model.width / model.nx * fy
    - Math.floor(id / (model.nx + 1)) * model.height / model.ny * fx;
  close(sum(items, a => a.fx), 0, 1e-6);
  close(sum(items, a => a.fy), 0, 1e-6);
  close(sum(items, moment), 0, 1e-3);
  assert.ok(result.residual < 1e-6);
}

test('uniaxial plane stress matches displacement, stress and work', t => {
  const model = rectangle(12, 4, 120, 40);
  const { nx, ny, width, height, young, thickness } = model;
  const force = 2500;
  model.supports = Array.from({ length: ny + 1 }, (_, y) => ({ id: node(0, y, nx), x: true, y: y === 0 }));
  model.loads = Array.from({ length: ny + 1 }, (_, y) => ({
    id: node(nx, y, nx), fx: force / ny * (y === 0 || y === ny ? 0.5 : 1), fy: 0,
  }));
  const result = analyze(assemble(model));
  const stress = force / (height * thickness);
  const expected = force * width / (young * height * thickness);
  close(result.displacement[2 * node(nx, ny, nx)], expected, 1e-12);
  close(result.maxStress, stress, 1e-10);
  close(result.compliance, force * expected, 1e-9);
  close(sum(result.energy, a => a), result.compliance, 1e-9);
  balance(model, result);
  t.diagnostic('Ux=' + expected.toFixed(8) + ' mm, von Mises=' + stress + ' MPa');
});

test('cantilever mesh refinement approaches the slender-beam solution', t => {
  const length = 300;
  const depth = 20;
  const load = 10;
  const meshes = [[24, 2], [48, 4], [96, 8]];
  const values = meshes.map(([nx, ny]) => {
    const model = rectangle(nx, ny, length, depth);
    model.supports = Array.from({ length: ny + 1 }, (_, y) => ({ id: node(0, y, nx), x: true, y: true }));
    model.loads = Array.from({ length: ny + 1 }, (_, y) => ({
      id: node(nx, y, nx), fx: 0, fy: -load / ny * (y === 0 || y === ny ? 0.5 : 1),
    }));
    const result = analyze(assemble(model));
    balance(model, result);
    return -result.displacement[2 * node(nx, ny / 2, nx) + 1];
  });
  const inertia = 4 * depth ** 3 / 12;
  const expected = load * length ** 3 / (3 * 70000 * inertia);
  const errors = values.map(a => Math.abs(a / expected - 1));
  assert.ok(errors[0] > errors[1] && errors[1] > errors[2]);
  assert.ok(errors[2] < 0.025);
  t.diagnostic('tip displacements ' + values.map(v => v.toFixed(6)).join(', ')
    + ' mm, Euler-Bernoulli ' + expected.toFixed(6) + ' mm');
});

test('pin and roller balance a symmetric bridge load', t => {
  const model = preset('bridge');
  const result = analyze(assemble(model));
  for (const support of result.reactions) close(support.fy, 500, 1e-7);
  balance(model, result);
  t.diagnostic('reactions ' + result.reactions.map(r => r.fy.toFixed(8)).join(', ') + ' N');
});

test('reject disconnected domains, orphan conditions and rigid-body modes', () => {
  const model = rectangle(5, 3, 50, 30);
  model.loads = [{ id: node(5, 1, 5), fx: 0, fy: -1 }];
  model.supports = [{ id: 0, x: true, y: true }];
  assert.throws(() => analyze(assemble(model)), /奇异|病态/);
  const split = { ...model, mask: model.mask.map((v, i) => i % 5 === 2 ? 0 : v) };
  assert.throws(() => assemble(split), /连通/);
  const orphan = { ...model, mask: model.mask.map((v, i) => i % 5 === 4 ? 0 : v) };
  assert.throws(() => assemble(orphan), /载荷节点/);
});

test('JSON validation and remeshing preserve boundary resultants', () => {
  const model = preset();
  const resized = remesh(validateModel(JSON.parse(JSON.stringify(model))), 24, 12);
  assert.equal(resized.mask.length, 288);
  assert.equal(resized.supports.length, 13);
  assert.equal(sum(resized.loads, load => load.fy), -1000);
  assert.throws(() => validateModel({ ...model, young: '69000' }), /尺寸/);
  assert.throws(() => validateModel({ ...model, loads: [...model.loads, ...model.loads] }), /重复/);
});

test('SIMP honors physical density budget, keep regions and rollback', t => {
  const model = remesh(preset(), 24, 12);
  model.mask[0] = 2;
  const mesh = assemble(model);
  const optimizer = createOptimizer(mesh, parameters);
  const initial = optimizer.begin();
  let state = initial;
  for (let i = 0; i < 18; i++) {
    state = optimizer.step(state);
    close(state.volume, parameters.volume, 1e-8);
    assert.equal(state.density[0], 1);
    assert.ok(state.density.every(rho => rho > 0 && rho <= 1 + 1e-12));
  }
  assert.ok(state.result.compliance < initial.result.compliance * 0.7);
  balance(model, state.result);
  assert.deepEqual(optimizer.step(initial), optimizer.step(initial));
  t.diagnostic('compliance ' + initial.result.compliance.toFixed(4) + ' -> '
    + state.result.compliance.toFixed(4) + ' N mm at ' + state.volume.toFixed(8) + ' volume');
});

test('genetic elitism, mass repair and seeded history replay are deterministic', t => {
  const mesh = assemble(remesh(preset(), 20, 10));
  const optimizer = createOptimizer(mesh, { ...parameters, method: 'genetic' });
  const initial = optimizer.begin();
  const first = optimizer.step(initial);
  let state = first;
  for (let i = 0; i < 8; i++) {
    const next = optimizer.step(state);
    assert.ok(next.result.compliance <= state.result.compliance + 1e-10);
    close(next.volume, parameters.volume, 1e-10);
    state = next;
  }
  assert.deepEqual(optimizer.step(initial), first);
  assert.ok(state.result.compliance < initial.result.compliance);
  t.diagnostic('elite compliance ' + initial.result.compliance.toFixed(4) + ' -> '
    + state.result.compliance.toFixed(4) + ' N mm');
});
