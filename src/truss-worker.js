import { solveTruss } from './truss-fea.js';

self.onmessage = ({ data: model }) => {
  try {
    self.postMessage({ result: solveTruss(model) });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
