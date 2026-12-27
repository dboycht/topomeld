import { casesOf } from './model.js';

const turns = [1, 0, 3, 2];

function contours(mask, nx, ny) {
  const stride = nx + 1;
  const outgoing = new Map();
  const edges = [];
  function edge(from, to, direction) {
    const next = { from, to, direction, used: false };
    edges.push(next);
    if (!outgoing.has(from)) outgoing.set(from, []);
    outgoing.get(from).push(next);
  }
  mask.forEach((value, i) => {
    if (!value) return;
    const x = i % nx;
    const y = Math.floor(i / nx);
    const a = y * stride + x;
    const b = a + 1;
    const c = b + stride;
    const d = a + stride;
    if (y === 0 || !mask[i - nx]) edge(a, b, 0);
    if (x === nx - 1 || !mask[i + 1]) edge(b, c, 1);
    if (y === ny - 1 || !mask[i + nx]) edge(c, d, 2);
    if (x === 0 || !mask[i - 1]) edge(d, a, 3);
  });
  const rings = [];
  for (const first of edges) {
    if (first.used) continue;
    const ring = [];
    let current = first;
    do {
      current.used = true;
      const outgoingEdges = outgoing.get(current.to);
      const next = turns.map(turn => outgoingEdges.find(edge => edge.direction === (current.direction + turn) % 4))
        .find(Boolean);
      if (current.direction !== next.direction) {
        ring.push([current.to % stride, Math.floor(current.to / stride)]);
      }
      current = next;
    } while (current !== first);
    rings.push(ring);
  }
  return rings;
}

export function thresholdGeometry(model, densities, threshold, attachmentPads = false) {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1
    || densities?.length !== model.mask.length
    || !Array.from(densities).every(value => Number.isFinite(value) && value >= 0 && value <= 1 + 1e-12)) {
    throw new Error('请选择有效的优化密度场与阈值。');
  }
  const mask = model.mask.map((value, i) => value === 2 ? 2 : Number(value === 1 && densities[i] >= threshold));
  if (attachmentPads) {
    for (const { id } of [...model.supports, ...casesOf(model).flatMap(item => item.loads)]) {
      const x = id % (model.nx + 1);
      const y = Math.floor(id / (model.nx + 1));
      for (const j of [y - 1, y]) {
        for (const i of [x - 1, x]) {
          if (i < 0 || j < 0 || i >= model.nx || j >= model.ny) continue;
          const cell = j * model.nx + i;
          if (model.mask[cell]) mask[cell] = model.mask[cell];
        }
      }
    }
  }
  const solid = mask.filter(Boolean).length;
  const active = model.mask.filter(Boolean).length;
  const { nx, ny, width, height } = model;
  const dx = width / nx;
  const dy = height / ny;
  const rings = physicalRings(mask, nx, ny, dx, dy);
  return { model: { ...model, mask }, threshold, attachmentPads, rings,
    area: solid * dx * dy, fraction: active ? solid / active : 0 };
}

function physicalRings(mask, nx, ny, dx, dy) {
  return contours(mask, nx, ny).map(ring => {
    const signedArea = ring.reduce((sum, [x, y], i) => {
      const [nextX, nextY] = ring[(i + 1) % ring.length];
      return sum + x * nextY - nextX * y;
    }, 0) / 2;
    return { kind: signedArea > 0 ? 'outer' : 'hole',
      points: ring.map(([x, y]) => [x * dx, y * dy]) };
  });
}

export function geometryDocument(geometry, iteration) {
  const { model, threshold, attachmentPads, rings, area, fraction } = geometry;
  const { width, height, thickness, nx, ny } = model;
  const keepRings = physicalRings(model.mask.map(value => value === 2), nx, ny, width / nx, height / ny);
  return { schema: 'topomeld.geometry.v1', units: 'mm', origin: 'bottom-left',
    xAxis: 'right', yAxis: 'up', width, height, thickness, nx, ny, iteration,
    threshold, attachmentPads, area, materialFraction: fraction, rings, keepRings };
}

export function geometrySvg(geometry) {
  const { width, height, nx, ny, thickness, rings, keepRings } = geometryDocument(geometry);
  const path = list => list.map(({ points }) => 'M '
    + points.map(([x, y]) => x + ' ' + (height - y)).join(' L ') + ' Z').join(' ');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}mm" height="${height}mm" `
    + `viewBox="0 0 ${width} ${height}" data-nx="${nx}" data-ny="${ny}" data-thickness="${thickness}">\n`
    + `  <path fill="#202d2c" fill-rule="evenodd" d="${path(rings)}"/>\n`
    + (keepRings.length ? `  <path data-role="keep" fill="#369d81" fill-rule="evenodd" d="${path(keepRings)}"/>\n` : '')
    + '</svg>\n';
}
