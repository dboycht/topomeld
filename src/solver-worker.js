import { assemble, analyze } from './fea.js';
import { createOptimizer } from './optimize.js';
import { replayWorkspace } from './workspace.js';

let optimizer;
let timeline = [];

function publicFrame({ index, density, result, volume, change }) {
  return { index, density, result, volume, change };
}

self.onmessage = ({ data }) => {
  try {
    const { action, model, params, from } = data;
    if (action === 'restore') {
      const restored = replayWorkspace(data.workspace, (done, total) => self.postMessage({ progress: { done, total } }));
      ({ timeline, optimizer } = restored);
      self.postMessage({ restored: { frames: timeline.map(publicFrame), solid: restored.solid } });
      return;
    }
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
    self.postMessage({ frame: publicFrame(timeline.at(-1)) });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
