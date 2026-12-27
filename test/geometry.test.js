import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze, assemble } from '../src/fea.js';
import { preset, remesh } from '../src/model.js';
import { createOptimizer } from '../src/optimize.js';
import { geometryDocument, geometrySvg, thresholdGeometry } from '../src/geometry.js';

const setup = (mask, nx, ny) => ({ ...preset('blank'), mask, nx, ny, width: nx * 2, height: ny * 3 });
const area = ring => ring.points.reduce((sum, [x, y], i) => {
  const [nextX, nextY] = ring.points[(i + 1) % ring.points.length];
  return sum + x * nextY - nextX * y;
}, 0) / 2;

test('physical rings preserve an interior hole, exact cell area and SVG dimensions', () => {
  const model = setup(Array(9).fill(1), 3, 3);
  const density = [1, 1, 1, 1, 0, 1, 1, 1, 1];
  const geometry = thresholdGeometry(model, density, 0.5);
  assert.equal(geometry.area, 48);
  assert.deepEqual(geometry.rings.map(ring => [ring.kind, area(ring), ring.points.length]),
    [['outer', 54, 4], ['hole', -6, 4]]);
  assert.equal(geometryDocument(geometry, 7).units, 'mm');
  assert.match(geometrySvg(geometry), /width="6mm" height="9mm".*fill-rule="evenodd"/s);
  assert.deepEqual(model.mask, Array(9).fill(1));
});

test('diagonal islands split, keep cells survive, and original void stays empty', () => {
  const model = setup([2, 0, 1, 1], 2, 2);
  const geometry = thresholdGeometry(model, [0, 1, 0, 0.8], 0.8);
  assert.deepEqual(geometry.model.mask, [2, 0, 0, 1]);
  assert.deepEqual(geometry.rings.map(area), [6, 6]);
  assert.equal(geometry.fraction, 2 / 3);
  assert.throws(() => assemble(geometry.model), /连通/);
  model.supports = [{ id: 1, x: true, y: true }];
  const padded = thresholdGeometry(model, [0, 1, 0, 0.8], 0.8, true);
  assert.deepEqual(padded.model.mask, geometry.model.mask);
});

test('threshold sweep conserves cell area across arbitrary raster boundaries', () => {
  for (let state = 0; state < 512; state++) {
    const mask = Array.from({ length: 9 }, (_, i) => Number(Boolean(state & (1 << i))));
    const shape = thresholdGeometry(setup(Array(9).fill(1), 3, 3), mask, 0.5);
    assert.equal(shape.rings.reduce((sum, ring) => sum + area(ring), 0), shape.area);
  }
});

test('binary FEA uses solid cells and reports lost support or load', t => {
  const model = remesh(preset(), 24, 12);
  const mesh = assemble(model);
  const optimizer = createOptimizer(mesh, { method: 'simp', volume: 0.42, radius: 2, penalty: 3, seed: 17 });
  let frame = optimizer.begin();
  for (let i = 0; i < 18; i++) frame = optimizer.step(frame);
  const filled = thresholdGeometry(model, frame.density, 0);
  assert.equal(analyze(assemble(filled.model)).compliance, analyze(mesh).compliance);
  const density = Array(model.mask.length).fill(1);
  for (let y = 0; y < model.ny; y++) density[y * model.nx] = 0;
  assert.throws(() => assemble(thresholdGeometry(model, density, 0.5).model), /支撑节点/);
  assert.deepEqual(thresholdGeometry(model, density, 0.5, true).model.mask, model.mask);
  density.fill(1);
  density[5 * model.nx + 23] = density[6 * model.nx + 23] = 0;
  assert.throws(() => assemble(thresholdGeometry(model, density, 0.5).model), /载荷节点/);
  for (const support of model.supports) {
    const y = Math.floor(support.id / (model.nx + 1));
    if (y < model.ny) model.mask[y * model.nx] = 2;
  }
  const solid = thresholdGeometry(model, frame.density, 0.45);
  const result = analyze(assemble(solid.model));
  assert.ok(result.residual < 1e-7);
  assert.ok(solid.fraction < 0.7 && result.compliance > 0);
  t.diagnostic('density ' + frame.result.compliance.toFixed(4) + ' -> solid '
    + result.compliance.toFixed(4) + ' N mm, volume ' + solid.fraction.toFixed(6));
});
