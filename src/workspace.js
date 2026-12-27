import { casesOf, validateModel } from './model.js';
import { analyze, assemble } from './fea.js';
import { createOptimizer } from './optimize.js';

export const workspaceSchema = 'topomeld.workspace.v1';
export const workspaceEngine = 'q4-simp-genetic-1';
export const workspaceMaxBytes = 2 * 1024 * 1024;

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

const within = (value, lo, hi) => Number.isFinite(value) && value >= lo && value <= hi;
const positive = value => Number.isFinite(value) && value > 0;

function recipe(value) {
  requireValue(value && ['simp', 'genetic'].includes(value.method) && within(value.volume, 0.1, 1)
    && within(value.radius, 1, 5) && within(value.penalty, 1, 5) && Number.isInteger(value.seed)
    && within(value.seed, 1, 0xffffffff), '存档中的优化参数无效。');
  const { method, volume, radius, penalty, seed } = value;
  return { method, volume, radius, penalty, seed };
}

export function validateWorkspace(value) {
  requireValue(value?.schema === workspaceSchema, '工作区存档格式无效或版本不兼容。');
  requireValue(value.engine === workspaceEngine, '工作区求解器版本不兼容，无法复现历史。');
  const model = validateModel(value.model);
  const caseIndex = value.caseIndex ?? 0;
  const count = casesOf(model).length;
  requireValue(Number.isInteger(caseIndex) && within(caseIndex, count > 1 ? -1 : 0, count - 1)
    && !(caseIndex === -1 && value.view === 'deformed'), '存档中的工况选择无效。');
  const settings = recipe(value.settings);
  const { limit, view, linear, cursor } = value;
  requireValue(Number.isInteger(limit) && within(limit, 1, 200)
    && ['density', 'stress', 'displacement', 'deformed', 'geometry'].includes(view)
    && typeof linear === 'boolean', '工作区显示或迭代设置无效。');
  const { grid, animation, threshold, pads } = value.display ?? {};
  requireValue(typeof grid === 'boolean' && typeof animation === 'boolean' && typeof pads === 'boolean'
    && within(threshold, 0, 1), '工作区视图设置无效。');
  let run = null;
  if (value.run !== null) {
    const checkpoints = value.run?.checkpoints;
    requireValue(Array.isArray(checkpoints) && within(checkpoints.length, 1, 201)
      && checkpoints.every(positive) && Number.isInteger(cursor) && within(cursor, 0, checkpoints.length - 1),
    '存档历史长度、柔度检查点或当前帧无效。');
    run = { params: recipe(value.run.params), checkpoints: [...checkpoints] };
  } else {
    requireValue(cursor === -1 && view !== 'geometry', '此工作区没有可用的优化历史。');
  }
  let reference = null;
  if (value.reference !== null) {
    const pin = value.reference;
    requireValue(typeof pin?.label === 'string' && pin.label.length > 0 && pin.label.length <= 80
      && within(pin.volume, 0, 1 + 1e-12) && positive(pin.compliance) && positive(pin.maxDisplacement),
    '存档中的参照结果无效。');
    const { label, volume, compliance, maxDisplacement } = pin;
    reference = { label, volume, compliance, maxDisplacement };
  }
  return { schema: workspaceSchema, engine: workspaceEngine, model, settings, limit, view,
    display: { grid, animation, threshold, pads }, linear, cursor, caseIndex, run, reference };
}

export function decodeWorkspace(text) {
  requireValue(new TextEncoder().encode(text).length <= workspaceMaxBytes, '工作区存档超过 2 MiB。');
  let value;
  try { value = JSON.parse(text); } catch { throw new Error('工作区 JSON 无法解析。'); }
  return validateWorkspace(value);
}

export function replayWorkspace(workspace, progress = () => {}) {
  const { model, run, linear } = validateWorkspace(workspace);
  const mesh = run || linear ? assemble(model) : null;
  const solid = linear ? analyze(mesh) : null;
  const timeline = [];
  const optimizer = run ? createOptimizer(mesh, run.params) : null;
  if (run) {
    for (const [index, expected] of run.checkpoints.entries()) {
      const state = index ? optimizer.step(timeline[index - 1]) : optimizer.begin();
      const actual = state.result.compliance;
      requireValue(Math.abs(actual / expected - 1) <= 1e-8, '历史柔度与存档不一致，无法恢复。');
      timeline.push(state);
      if (index % 5 === 0 || index === run.checkpoints.length - 1) progress(index + 1, run.checkpoints.length);
    }
  }
  return { timeline, optimizer, solid };
}
