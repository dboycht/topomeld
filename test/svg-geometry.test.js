import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze, assemble } from '../src/fea.js';
import { preset, remesh, withCases } from '../src/model.js';
import { geometrySvg, thresholdGeometry } from '../src/geometry.js';
import { previewImport, geometryMaxBytes } from '../src/model-geometry.js';
import { decodeSvg } from '../src/svg-geometry.js';

const svg = body => '<svg width="20mm" height="10mm" viewBox="0 0 20 10">' + body + '</svg>';
const exportSvg = model => geometrySvg(thresholdGeometry(model, model.mask.map(Boolean).map(Number), 0.5));
const native = { native: true };
const sample = (text, model = remesh(preset(), 20, 10)) => previewImport(model, decodeSvg(text), native).model;

test('all 511 nonempty masks preserve holes, diagonal contacts, dimensions and keep cells in SVG', () => {
  for (let state = 1; state < 512; state++) {
    const model = { ...preset('empty'), nx: 3, ny: 3, width: 6.1, height: 9.2, thickness: 2.3,
      mask: Array.from({ length: 9 }, (_, i) => state & (1 << i) ? (i % 2 ? 2 : 1) : 0) };
    const result = sample(exportSvg(model), preset('empty'));
    for (const key of ['mask', 'width', 'height', 'nx', 'ny', 'thickness']) assert.deepEqual(result[key], model[key]);
  }
});

test('two load cases on a perforated plate give identical displacements, stresses and reactions after SVG transfer', t => {
  const base = remesh(preset(), 36, 18);
  const model = withCases(base, [{ name: 'Y', weight: 1, loads: base.loads },
    { name: 'X', weight: 0.4, loads: [{ id: base.loads[0].id, fx: 350, fy: 0 }] }]);
  model.mask = model.mask.map((_, i) => i % 36 < 2 ? 2 : Math.hypot(i % 36 - 16, Math.floor(i / 36) - 9) < 4 ? 0 : 1);
  const result = sample(exportSvg(model), { ...model, mask: base.mask });
  assert.deepEqual(result, model);
  const before = analyze(assemble(model));
  const after = analyze(assemble(result));
  assert.deepEqual(after, before);
  assert.equal(after.cases.length, 2);
  t.diagnostic('cells ' + result.mask.filter(Boolean).length + ', compliance ' + after.compliance
    + ', max displacement ' + after.maxDisplacement + ', residual ' + after.residual);
});

test('SVG physical units, shifted viewBox, Y reversal, union, polygon, rect, circle, ellipse and remapping', () => {
  const text = '<svg width="2cm" height="10mm" viewBox="-2 5 40 20">'
    + '<rect x="-2" y="5" width="8" height="4"></rect><polygon points="6,5 10,5 10,9 6,9"/>'
    + '<circle cx="18" cy="15" r="4"/><ellipse cx="32" cy="21" rx="4" ry="2"/>'
    + '<rect x="-2" y="5" width="2" height="4" data-role="keep"/></svg>';
  const result = sample(text);
  assert.deepEqual(result.mask.slice(180, 187), [2, 1, 1, 1, 1, 1, 0]);
  assert.equal(result.mask.filter(Boolean).length, 12 + 12 + 8);
  assert.equal(result.mask[0], 0);
  const paper = decodeSvg('<svg width="1in" height="96px"><rect width="25.4mm" height="96"/></svg>');
  assert.equal(paper.width, 25.4);
  assert.equal(paper.height, 25.4);
  const preview = previewImport(preset(), paper, { native: false, x: 60, y: 30, width: 100, height: 50 });
  assert.equal(preview.materialArea, 5000);
  assert.equal(preview.model.mask[3 * 48 + 6], 1);
  assert.ok(preview.detached.supports);
});

test('legacy SVG paths, implicit lines, relative commands, evenodd and nonzero winding', () => {
  const outer = 'M 0 0 L 20 0 20 10 0 10 Z ';
  const path = (d, rule) => sample(svg('<path fill="#202d2c" fill-rule="' + rule + '" d="' + outer + d + '"/>'))
    .mask.filter(Boolean).length;
  assert.equal(path('m2,2h4v5h-4z', 'evenodd'), 180);
  assert.equal(path('m2,2h4v5h-4z', 'nonzero'), 200);
  assert.equal(path('M2 2 V7 H6 V2Z', 'nonzero'), 180);
  assert.equal(path('M2 2l0 5 4 0 0-5z', 'nonzero'), 180);
});

test('reject active content, unsupported syntax, malformed XML, unsafe sizes and invalid keep samples without editing', () => {
  const base = preset();
  const copy = structuredClone(base);
  for (const body of ['<script/>', '<image href="a"/>', '<g/>', '<rect onload="x"/>',
    '<rect width="1" height="2" style="fill:red"/>', '<rect width="1" height="2" fill="url(a)"/>',
    '<rect width="1" height="2" transform="scale(2)"/>', '<rect width="1" height="2" rx="1"/>',
    '<path d="M0 0L1 1L1 0"/>', '<path d="M0 0C1 1 0 0 1 0Z"/>', '<path d="M0,,0L1 1L1 0Z"/>',
    '<rect width="1" height="2" height="3"/>', '<circle r="1e999"/>', '<rect width="5%" height="2"/>',
    '<polygon points="0,0 1,1 0,2"/>junk', '<circle r="1"/>'.repeat(257),
    '<rect width="2" height="2"/><rect x="5" width="4" height="4" data-role="keep"/>']) {
    assert.throws(() => sample(svg(body), base), /SVG/);
  }
  for (const text of ['<!DOCTYPE svg>' + svg(''), svg('&unsafe;'), svg('<circle r="1"/>').replace('20 10', '30 10'),
    ' '.repeat(geometryMaxBytes + 1), exportSvg(base).replace('data-nx="48"', 'data-nx="1e9"')]) {
    assert.throws(() => decodeSvg(text), /SVG/);
  }
  assert.deepEqual(base, copy);
});
