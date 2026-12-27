import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze, assemble } from '../src/fea.js';
import { geometryDocument, thresholdGeometry } from '../src/geometry.js';
import { node, preset, remesh, withCases } from '../src/model.js';
import { decodeGeometry, detachedBoundaries, geometryMaxBytes, polygonPoints, previewImport, previewShape } from '../src/model-geometry.js';

const rect = (x, y, width, height) => ({ type: 'rect', x, y, width, height });
const empty = (size = 40) => ({ ...preset('empty'), nx: size, ny: size, width: 40, height: 40, mask: Array(size * size).fill(0) });
const documentFor = model => geometryDocument(thresholdGeometry(model, new Float64Array(model.mask.length), 0));

test('millimeter rectangle, circular area approximation and out-of-bounds clipping', t => {
  const model = empty();
  const added = previewShape(model, rect(5, 10, 20, 8), 'add');
  assert.equal(added.idealArea, 160);
  assert.equal(added.sampledArea, 160);
  assert.equal(added.materialArea, 160);
  assert.equal(added.changed, 160);
  assert.equal(model.mask.filter(Boolean).length, 0);
  const circle = previewShape(model, { type: 'ellipse', x: 7, y: 7, width: 26, height: 26 }, 'add');
  assert.ok(Math.abs(circle.sampledArea / (Math.PI * 13 ** 2) - 1) < 0.02);
  const clipped = previewShape(model, rect(30, 30, 20, 20), 'add');
  assert.ok(clipped.clipped);
  assert.equal(clipped.sampledArea, 100);
  t.diagnostic('circle: exact ' + circle.idealArea.toFixed(3) + ', sampled ' + circle.sampledArea + ' mm2');
});

test('boolean order creates a hole, preserves keep cells on addition, and releases keep without removing material', () => {
  const first = previewShape(empty(), rect(4, 4, 32, 32), 'add');
  const hole = previewShape(first.model, rect(11, 11, 16, 16), 'subtract');
  const keep = previewShape(hole.model, rect(4, 5, 4, 5), 'keep');
  const overlap = previewShape(keep.model, rect(4, 5, 2, 5), 'add');
  assert.equal(overlap.model.mask.filter(v => v === 2).length, 20);
  const released = previewShape(overlap.model, rect(4, 5, 2, 5), 'release');
  assert.equal(released.model.mask.filter(v => v === 2).length, 10);
  assert.equal(released.materialArea, 768);
  assert.equal(documentFor(released.model).rings.filter(ring => ring.kind === 'hole').length, 1);
  assert.equal(previewShape(empty(), rect(11, 11, 16, 16), 'subtract').changed, 0);
});

test('simple concave polygons close; crossing, duplicate and overlapping edges are rejected', () => {
  const points = polygonPoints('0,0\n12,0\n12,3\n3,3\n3,12\n0,12\n0,0');
  const result = previewShape(empty(), { type: 'polygon', points }, 'add');
  assert.equal(result.idealArea, 63);
  assert.equal(result.sampledArea, 63);
  const invalid = [
    [[0, 0], [10, 10], [0, 10], [10, 0]],
    [[0, 0], [3, 0], [3, 3], [3, 0], [0, 3]],
    [[0, 0], [3, 0], [2, 0], [2, 3], [0, 3]],
  ];
  for (const ring of invalid) assert.throws(() => previewShape(empty(), { type: 'polygon', points: ring }, 'add'), /交叉|重复|重叠/);
});

test('all nonempty 3x3 binary masks round-trip through exported rings and native geometry import', () => {
  for (let state = 1; state < 512; state++) {
    const model = { ...empty(), nx: 3, ny: 3, width: 6, height: 9,
      mask: Array.from({ length: 9 }, (_, i) => state & (1 << i) ? (i % 2 ? 2 : 1) : 0) };
    const doc = decodeGeometry(JSON.stringify(documentFor(model)));
    const preview = previewImport(empty(), doc, { native: true });
    assert.deepEqual(preview.model.mask, model.mask);
    assert.equal(preview.idealArea, preview.sampledArea);
    assert.equal(preview.model.width, 6);
  }
});

test('mapped geometry warns about every affected load case and native size preserves boundary resultants', () => {
  const base = remesh(preset(), 24, 12);
  const model = withCases(base, [{ name: 'Vertical', weight: 1, loads: base.loads },
    { name: 'Horizontal', weight: 0.5, loads: [{ id: node(24, 9, 24), fx: 500, fy: 0 }] }]);
  const small = empty(20);
  const box = previewShape(small, rect(0, 0, 40, 40), 'add');
  const geo = decodeGeometry(JSON.stringify(documentFor(box.model)));
  const mapped = previewImport(model, geo, { native: false, x: 0, y: 0, width: 100, height: 100 });
  assert.deepEqual(mapped.detached.cases, [{ name: 'Vertical', count: 1 }, { name: 'Horizontal', count: 1 }]);
  assert.ok(mapped.detached.supports > 0);
  const native = previewImport(model, geo, { native: true });
  assert.deepEqual(detachedBoundaries(native.model), { supports: 0, cases: [] });
  assert.equal(native.model.loadCases[1].loads[0].fx, 500);
  const result = analyze(assemble(native.model));
  assert.ok(result.compliance > 0 && result.residual < 1e-7);
});

test('geometry parse rejects duplicate rings, incompatible units, bad area and oversized payloads', () => {
  const model = previewShape(empty(), rect(0, 0, 20, 20), 'add').model;
  const doc = documentFor(model);
  assert.throws(() => decodeGeometry(JSON.stringify({ ...doc, rings: [...doc.rings, ...doc.rings] })), /重复/);
  assert.throws(() => decodeGeometry(JSON.stringify({ ...doc, units: 'px' })), /单位/);
  assert.throws(() => decodeGeometry(JSON.stringify({ ...doc, area: 99 })), /面积/);
  assert.throws(() => decodeGeometry(' '.repeat(geometryMaxBytes + 1)), /2 MiB/);
  const { keepRings, ...previous } = doc;
  assert.deepEqual(Array.from(decodeGeometry(JSON.stringify(previous)).mask), model.mask);
});
