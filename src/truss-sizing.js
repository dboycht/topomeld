import { solveTruss } from './truss-fea.js';
import { sizingBounds, validateTruss } from './truss-model.js';

export const maxSizingSteps = 120;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function complianceGradient(model, result) {
  return model.members.map((member, i) => {
    const bar = result.bars[i];
    return -(member.young / bar.length) * bar.extension ** 2;
  });
}

export function applyAreas(model, areas) {
  return { ...model, members: model.members.map((member, i) => ({ ...member, area: areas[i] })) };
}

export function createSizer(input, budget) {
  if (!Number.isFinite(budget) || budget <= 0) throw new Error('体积预算须为正数（mm³）。');
  const model = validateTruss(input);
  const result = solveTruss(model);
  if (!(result.compliance > 0)) throw new Error('截面优化需要至少一个作用于自由度的非零载荷。');
  const original = model.members.map(member => member.area);
  const lengths = result.bars.map(bar => bar.length);
  const bounds = model.members.map(member => {
    const bound = sizingBounds(member);
    return bound.locked ? { min: member.area, max: member.area } : bound;
  });
  const volume = areas => areas.reduce((sum, area, i) => sum + area * lengths[i], 0);
  const minimum = volume(bounds.map(item => item.min));
  const maximum = volume(bounds.map(item => item.max));
  const tolerance = Math.max(minimum, Number.MIN_VALUE) * 1e-12;
  if (budget < minimum - tolerance) throw new Error('预算不可行，截面下界与锁定杆件至少需要 ' + minimum.toPrecision(8) + ' mm³。');
  if (!bounds.some(item => item.min < item.max)) throw new Error('没有可优化的杆件。请检查锁定和截面上下界。');
  const limit = Math.max(minimum, Math.min(maximum, budget));
  const baseline = { areas: original, result };
  const range = { budget, minimum, maximum };

  function fit(lower, upper, candidate) {
    const values = lower.slice();
    if (limit <= volume(lower)) return values;
    if (limit >= volume(upper)) return upper.slice();
    let best = values;
    let left = -100;
    let right = 100;
    for (let i = 0; i < 64; i++) {
      const middle = (left + right) / 2;
      for (let j = 0; j < values.length; j++) {
        values[j] = clamp(candidate(j, middle), lower[j], upper[j]);
      }
      if (volume(values) <= limit) {
        left = middle;
        best = values.slice();
      } else {
        right = middle;
      }
    }
    return best;
  }

  function begin() {
    const low = bounds.map(item => item.min);
    const high = bounds.map(item => item.max);
    const areas = fit(low, high, (i, x) => original[i] * Math.exp(x));
    return { index: 0, areas, result: solveTruss(applyAreas(model, areas)), change: 0 };
  }

  function step(state) {
    const gradients = complianceGradient(model, state.result);
    const ratios = gradients.map((value, i) => bounds[i].min < bounds[i].max ? -value / lengths[i] : 0);
    const highest = Math.max(...ratios);
    if (!(highest > 0)) return { ...state, index: state.index + 1, change: 0 };
    const lower = state.areas.map((area, i) => Math.max(bounds[i].min, area * 0.75));
    const upper = state.areas.map((area, i) => Math.min(bounds[i].max, area * 1.25));
    const target = fit(lower, upper, (i, x) => state.areas[i]
      * Math.sqrt(Math.max(1e-16, ratios[i] / highest)) * Math.exp(x));
    let areas = target;
    let next = solveTruss(applyAreas(model, areas));
    for (let i = 0; i < 8 && next.compliance > state.result.compliance * (1 + 1e-10); i++) {
      areas = areas.map((value, j) => (value + state.areas[j]) / 2);
      next = solveTruss(applyAreas(model, areas));
    }
    if (next.compliance > state.result.compliance * (1 + 1e-10)) {
      return { ...state, index: state.index + 1, change: 0 };
    }
    const change = Math.max(...areas.map((value, i) => Math.abs(value / state.areas[i] - 1)));
    return { index: state.index + 1, areas, result: next, change };
  }
  return { baseline, range, begin, step };
}
