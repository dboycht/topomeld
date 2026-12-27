import test from 'node:test';
import assert from 'node:assert/strict';
import { caseField, nodeMagnitude } from '../src/case-fields.js';
import { minStiffness, assemble, analyze } from '../src/fea.js';
import { node, preset, remesh, validateModel, withCases } from '../src/model.js';
import { createOptimizer } from '../src/optimize.js';
import { decodeWorkspace, replayWorkspace, workspaceSchema, workspaceEngine } from '../src/workspace.js';

function close(actual, expected, tolerance = 1e-8) {
  assert.ok(Math.abs(actual - expected) <= tolerance, actual + ' vs ' + expected);
}

function scaled(loads, factor) {
  return loads.map(({ id, fx, fy }) => ({ id, fx: factor * fx, fy: factor * fy }));
}

function balance(model, loads, result) {
  const all = [...loads, ...result.reactions];
  const sum = fn => all.reduce((acc, item) => acc + fn(item), 0);
  close(sum(item => item.fx), 0, 1e-7);
  close(sum(item => item.fy), 0, 1e-7);
  close(sum(({ id, fx, fy }) => (id % (model.nx + 1)) * model.width / model.nx * fy
    - Math.floor(id / (model.nx + 1)) * model.height / model.ny * fx), 0, 1e-6);
  assert.ok(result.residual < 1e-7);
}

function twoDirections() {
  const model = remesh(preset(), 20, 10);
  const axial = [{ id: node(model.nx, 2, model.nx), fx: 600, fy: 0 }];
  const cases = [{ name: 'Vertical', weight: 0.4, loads: model.loads },
    { name: 'Axial', weight: 1.3, loads: axial }];
  return { model, cases, multi: withCases(model, cases) };
}

test('two axial load cases match analytical displacement, stress and weighted equivalent single load', t => {
  const nx = 12;
  const ny = 4;
  const model = { ...preset(), nx, ny, width: 120, height: 40, thickness: 4,
    young: 70000, poisson: 0.25, mask: Array(nx * ny).fill(1),
    supports: Array.from({ length: ny + 1 }, (_, y) => ({ id: node(0, y, nx), x: true, y: y === 0 })) };
  const f = 2500;
  const loads = Array.from({ length: ny + 1 }, (_, y) => ({
    id: node(nx, y, nx), fx: f / ny * (y === 0 || y === ny ? 0.5 : 1), fy: 0,
  }));
  const cases = [{ name: 'Tension', weight: 0.75, loads }, { name: 'Compression', weight: 2, loads: scaled(loads, -0.5) }];
  const result = analyze(assemble(withCases(model, cases)));
  const unit = f * model.width / (model.young * model.height * model.thickness);
  const stress = f / (model.height * model.thickness);
  for (const [i, scale] of [1, -0.5].entries()) {
    const found = result.cases[i];
    close(found.displacement[2 * node(nx, ny, nx)], scale * unit, 1e-12);
    close(found.maxStress, Math.abs(scale) * stress);
    balance(model, cases[i].loads, found);
  }
  const equivalent = analyze(assemble({ ...model, loads: scaled(loads, Math.sqrt(0.75 + 2 * 0.5 ** 2)) }));
  close(result.compliance, 1.25 * unit * f);
  close(result.compliance, equivalent.compliance);
  t.diagnostic('weighted compliance = ' + result.compliance.toFixed(8) + ' N mm');
});

test('shared stiffness gives displacement and reaction superposition with casewise envelopes', () => {
  const { model, cases } = twoDirections();
  const combined = { name: 'Combined', weight: 0, loads: cases.flatMap(item => item.loads) };
  const result = analyze(assemble(withCases(model, [...cases, combined])));
  const [a, b, c] = result.cases;
  close(result.compliance, 0.4 * a.compliance + 1.3 * b.compliance);
  c.displacement.forEach((part, i) => close(part, a.displacement[i] + b.displacement[i], 1e-12));
  c.reactions.forEach(({ fx, fy }, i) => {
    close(fx, a.reactions[i].fx + b.reactions[i].fx);
    close(fy, a.reactions[i].fy + b.reactions[i].fy);
  });
  balance(model, combined.loads, c);
  const envelope = caseField(result, -1);
  const index = node(model.nx, 2, model.nx);
  close(nodeMagnitude(envelope, index), Math.max(...result.cases.map(item => nodeMagnitude(item, index))));
  close(envelope.stress[10], Math.max(a.stress[10], b.stress[10], c.stress[10]));
  assert.equal(envelope.reactions, undefined);
  assert.equal(envelope.displacement, undefined);
  assert.equal(result.cases[result.worstCase].compliance, Math.max(a.compliance, b.compliance, c.compliance));
});

test('SIMP weighted compliance sensitivity matches finite differences', t => {
  const { multi } = twoDirections();
  const mesh = assemble(multi);
  const rho = Float64Array.from(multi.mask, (_, i) => 0.4 + (i % 5) * 0.06);
  const exponent = 3;
  const computed = analyze(mesh, rho, exponent);
  const peak = computed.energy.indexOf(Math.max(...computed.energy));
  const gradient = -exponent * (1 - minStiffness) * rho[peak] ** (exponent - 1) * computed.energy[peak];
  const h = 1e-5;
  rho[peak] += h;
  const plus = analyze(mesh, rho, exponent, false).compliance;
  rho[peak] -= 2 * h;
  const minus = analyze(mesh, rho, exponent, false).compliance;
  const finiteDifference = (plus - minus) / (2 * h);
  close(finiteDifference / gradient, 1, 1e-6);
  t.diagnostic('weighted sensitivity relative error = ' + Math.abs(finiteDifference / gradient - 1).toExponential(4));
});

for (const method of ['simp', 'genetic']) {
  test(method + ' preserves multi-case volume, full history, case selection and branch replay', () => {
    const { multi } = twoDirections();
    const params = { method, volume: 0.42, radius: 2, penalty: 3, seed: 17 };
    const optimizer = createOptimizer(assemble(multi), params);
    const frames = [optimizer.begin()];
    for (let i = 0; i < 8; i++) {
      frames.push(optimizer.step(frames.at(-1)));
      close(frames.at(-1).volume, 0.42);
    }
    assert.ok(frames.at(-1).result.compliance < frames[0].result.compliance);
    const archive = decodeWorkspace(JSON.stringify({ schema: workspaceSchema, engine: workspaceEngine,
      model: multi, settings: params, limit: 20, view: 'stress', caseIndex: -1,
      display: { grid: true, animation: true, threshold: 0.45, pads: false },
      linear: true, cursor: 3, run: { params, checkpoints: frames.map(frame => frame.result.compliance) }, reference: null,
    }));
    assert.equal(archive.caseIndex, -1);
    const replay = replayWorkspace(archive);
    assert.deepEqual(replay.timeline, frames);
    assert.deepEqual(replay.optimizer.step(replay.timeline[3]), frames[4]);
  });
}

test('old schema, remeshing and named validation errors handle independent load cases', () => {
  const { model, cases, multi } = twoDirections();
  assert.equal(validateModel(model).schema, 1);
  const refined = remesh(multi, 40, 20);
  assert.equal(refined.schema, 2);
  assert.equal(refined.loadCases[0].loads[0].fy, -1000);
  assert.equal(refined.loadCases[1].loads[0].fx, 600);
  assert.throws(() => validateModel(withCases(model, [cases[0], cases[0]])), /唯一/);
  assert.throws(() => assemble(withCases(model, [cases[0], { ...cases[1], loads: [] }])), /Axial.*非零载荷/);
  assert.throws(() => assemble(withCases(model, cases.map(item => ({ ...item, weight: 0 })))), /权重/);
});
