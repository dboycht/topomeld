import test from 'node:test';
import assert from 'node:assert/strict';
import { assemble } from '../src/fea.js';
import { createOptimizer } from '../src/optimize.js';
import { preset, remesh } from '../src/model.js';
import { decodeWorkspace, replayWorkspace, workspaceEngine, workspaceMaxBytes, workspaceSchema } from '../src/workspace.js';

function example(method) {
  const model = remesh(preset(), 20, 10);
  const params = { method, volume: 0.42, radius: 2, penalty: 3, seed: 17 };
  const optimizer = createOptimizer(assemble(model), params);
  const timeline = [optimizer.begin()];
  for (let i = 0; i < 5; i++) timeline.push(optimizer.step(timeline.at(-1)));
  const reference = { label: 'Frame 2', volume: timeline[2].volume,
    compliance: timeline[2].result.compliance, maxDisplacement: timeline[2].result.maxDisplacement };
  const snapshot = { schema: workspaceSchema, engine: workspaceEngine, model, settings: params, limit: 20,
    display: { grid: true, animation: true, threshold: 0.45, pads: false },
    view: 'stress', linear: true, cursor: 2, run: { params, checkpoints: timeline.map(s => s.result.compliance) },
    reference };
  return { snapshot, optimizer, timeline };
}

for (const method of ['simp', 'genetic']) {
  test(method + ' archive reconstructs every solver and optimizer state, and resumes a branch', () => {
    const { snapshot, optimizer, timeline } = example(method);
    const archive = decodeWorkspace(JSON.stringify(snapshot));
    const restored = replayWorkspace(archive);
    assert.deepEqual(archive.reference, snapshot.reference);
    assert.equal(archive.cursor, 2);
    assert.equal(archive.view, 'stress');
    assert.deepEqual(restored.timeline, timeline);
    assert.ok(restored.solid.compliance > 0);
    assert.deepEqual(restored.optimizer.step(restored.timeline[archive.cursor]), optimizer.step(timeline[2]));
  });
}

test('archive rejects corruption, incompatible solver and unsafe input size', () => {
  const { snapshot } = example('simp');
  const parse = patch => decodeWorkspace(JSON.stringify({ ...snapshot, ...patch }));
  assert.throws(() => parse({ engine: 'future-engine' }), /不兼容/);
  assert.throws(() => parse({ cursor: 999 }), /当前帧/);
  assert.throws(() => parse({ settings: { ...snapshot.settings, seed: 0 } }), /参数/);
  assert.throws(() => decodeWorkspace(' '.repeat(workspaceMaxBytes + 1)), /512 KiB/);
  assert.throws(() => decodeWorkspace('{'), /解析/);
  assert.throws(() => decodeWorkspace(JSON.stringify(snapshot.model)), /格式/);
  assert.throws(() => replayWorkspace(parse({ run: { ...snapshot.run, checkpoints: [1] }, cursor: 0 })), /不一致/);
});

test('model-only workspace restores without requiring supports or running a solve', () => {
  const { snapshot } = example('simp');
  const archive = decodeWorkspace(JSON.stringify({ ...snapshot, model: preset('blank'),
    cursor: -1, run: null, linear: false, reference: null }));
  assert.deepEqual(replayWorkspace(archive), { timeline: [], optimizer: null, solid: null });
});
