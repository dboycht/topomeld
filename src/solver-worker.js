import { assemble, analyze } from './fea.js';
import { createOptimizer } from './optimize.js';

let optimizer;
let timeline = [];

self.onmessage = ({ data }) => {
  try {
    const { action, model, params, from } = data;
    if (action === 'analyze') {
      const result = analyze(assemble(model));
      self.postMessage({ result });
      return;
    }
    if (action === 'begin') {
      optimizer = createOptimizer(assemble(model), params);
      timeline = [optimizer.begin()];
    } else {
      const frame = optimizer.step(timeline[from]);
      timeline.splice(from + 1, timeline.length, frame);
    }
    const { index, density, result, volume, change } = timeline.at(-1);
    self.postMessage({ frame: { index, density, result, volume, change } });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
