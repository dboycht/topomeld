import test from 'node:test';
import assert from 'node:assert/strict';
import { solveTruss } from '../src/truss-fea.js';
import { materialVolume, trussPreset, validateTruss } from '../src/truss-model.js';
import { applyAreas, complianceGradient, createSizer } from '../src/truss-sizing.js';

const close = (a, b, tolerance) => assert.ok(Math.abs(a - b) <= tolerance, a + ' differs from ' + b);
const series = { ...trussPreset('empty'),
  nodes: [0, 500, 1200].map((x, i) => ({ id: i + 1, position: [x, 0, 0],
    fixed: [i === 0, true, true], load: [i === 2 ? 20000 : 0, 0, 0] })),
  members: [{ id: 1, a: 1, b: 2, young: 200000, area: 900, sizing: { min: 50, max: 2000, locked: false } },
    { id: 2, a: 2, b: 3, young: 200000, area: 100, sizing: { min: 50, max: 2000, locked: false } }] };

test('serial bars approach the analytical constant-area optimum at fixed budget', t => {
  const budget = 500000;
  const optimizer = createSizer(series, budget);
  const first = optimizer.begin();
  let frame = first;
  for (let i = 0; i < 32; i++) {
    const next = optimizer.step(frame);
    close(next.result.volume, budget, 1e-6);
    assert.ok(next.result.compliance <= frame.result.compliance * (1 + 1e-10));
    frame = next;
  }
  const target = budget / 1200;
  frame.areas.forEach(area => close(area, target, 1e-6));
  close(frame.result.compliance, 20000 ** 2 * 1200 / (200000 * target), 1e-6);
  t.diagnostic('serial compliance ' + first.result.compliance.toFixed(5) + ' -> ' + frame.result.compliance.toFixed(5) + ' N mm');
});

test('axial compliance gradient matches spatial bridge finite difference', t => {
  const model = trussPreset();
  const areas = model.members.map(member => member.area);
  const result = solveTruss(model);
  const gradient = complianceGradient(model, result);
  const index = gradient.indexOf(Math.min(...gradient));
  const h = 0.01;
  areas[index] += h;
  const plus = solveTruss(applyAreas(model, areas)).compliance;
  areas[index] -= 2 * h;
  const minus = solveTruss(applyAreas(model, areas)).compliance;
  const finite = (plus - minus) / (2 * h);
  const error = Math.abs(finite / gradient[index] - 1);
  assert.ok(error < 1e-7);
  t.diagnostic('sizing gradient relative error ' + error.toExponential(3));
});

test('spatial bridge enforces area bounds, locks and volume, and replays a frame deterministically', t => {
  const model = trussPreset();
  model.members[0].sizing = { min: 200, max: 1000, locked: true };
  model.members[8].sizing = { min: 625, max: 680, locked: false };
  const budget = materialVolume(model) * 0.76;
  const optimizer = createSizer(model, budget);
  const initial = optimizer.begin();
  const frames = [initial];
  for (let i = 0; i < 18; i++) {
    const frame = optimizer.step(frames.at(-1));
    assert.ok(frame.result.volume <= budget * (1 + 1e-12));
    assert.equal(frame.areas[0], model.members[0].area);
    assert.ok(frame.areas[8] >= 625 && frame.areas[8] <= 680);
    assert.ok(frame.result.residual < 1e-7);
    const applied = model.nodes.reduce((sum, node) => sum + node.load[2], 0);
    close(frame.result.nodes.reduce((sum, node) => sum + node.reaction[2], 0), -applied, 1e-7);
    frames.push(frame);
  }
  assert.deepEqual(optimizer.step(frames[5]), frames[6]);
  assert.ok(frames.at(-1).result.compliance < initial.result.compliance);
  t.diagnostic('bridge compliance ' + initial.result.compliance.toFixed(2) + ' -> ' + frames.at(-1).result.compliance.toFixed(2)
    + ' N mm at budget ' + budget.toFixed(1) + ' mm3');
});

test('reject bad budgets, locks and absent effective loads', () => {
  const model = trussPreset('tetra');
  assert.throws(() => createSizer(model, 0), /须为正数/);
  assert.throws(() => createSizer(model, 99), /不可行/);
  const locked = model.members.map(item => ({ ...item, sizing: { min: 1, max: 1000, locked: true } }));
  assert.throws(() => createSizer({ ...model, members: locked }, 1e9), /没有可优化/);
  locked[0].sizing.min = 800;
  assert.throws(() => validateTruss({ ...model, members: locked }), /锁定截面/);
  const nodes = model.nodes.map(item => ({ ...item, load: [0, 0, 0] }));
  assert.throws(() => createSizer({ ...model, nodes }, 1e9), /非零载荷/);
});

test('a budget above all area caps uses the caps rather than inventing material', () => {
  const sizer = createSizer(series, 1e12);
  const frame = sizer.step(sizer.begin());
  assert.deepEqual(frame.areas, [2000, 2000]);
  assert.equal(frame.result.volume, 2400000);
});
