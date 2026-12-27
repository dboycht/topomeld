import { assemble, analyze } from './fea.js';
import { createOptimizer } from './optimize.js';
import { replayWorkspace } from './workspace.js';

let optimizer;
let timeline = [];

function publicFrame({ index, density, result, volume, change }) {
  const { energy, ...fields } = result;
  return { index, density, result: fields, volume, change };
}

function checkpoint({ result: { compliance, energy }, ...state }) {
  return { ...state, result: { compliance, energy } };
}

self.onmessage = ({ data }) => {
  try {
    const { action, model, params, from } = data;
    if (action === 'restore') {
      const restored = replayWorkspace(data.workspace, (done, total) => self.postMessage({ progress: { done, total } }));
      optimizer = restored.optimizer;
      timeline = restored.timeline.map(checkpoint);
      self.postMessage({ restored: { frames: restored.timeline.map(publicFrame), solid: restored.solid } });
      return;
    }
    if (action === 'analyze') {
      const result = analyze(assemble(model));
      self.postMessage({ result });
      return;
    }
    let frame;
    if (action === 'begin') {
      optimizer = createOptimizer(assemble(model), params);
      frame = optimizer.begin();
      timeline = [checkpoint(frame)];
    } else {
      frame = optimizer.step(timeline[from]);
      timeline.splice(from + 1, timeline.length, checkpoint(frame));
    }
    self.postMessage({ frame: publicFrame(frame) });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
