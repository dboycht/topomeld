import { createSizer } from './truss-sizing.js';

let sizing;
let frames = [];

self.onmessage = ({ data }) => {
  try {
    if (data.action === 'start') {
      sizing = createSizer(data.model, data.budget);
      frames = [sizing.begin()];
      self.postMessage({ frame: frames[0], baseline: sizing.baseline, range: sizing.range });
      return;
    }
    const frame = sizing.step(frames[data.from]);
    frames.splice(data.from + 1, frames.length, frame);
    self.postMessage({ frame });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
