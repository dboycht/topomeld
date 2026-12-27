import { casesOf, remesh, validateModel } from './model.js';

export const geometryMaxBytes = 2 * 1024 * 1024;
const sizeLimit = 1e6;
const operations = ['add', 'subtract', 'keep', 'release'];

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function bounded(value, min, max) {
  return Number.isFinite(value) && value >= min && value <= max;
}

function areaOf(points) {
  const [originX, originY] = points[0];
  return points.reduce((total, [x, y], i) => {
    const [nextX, nextY] = points[(i + 1) % points.length];
    return total + (x - originX) * (nextY - originY) - (nextX - originX) * (y - originY);
  }, 0) / 2;
}

function direction(a, b, p) {
  const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  const tolerance = 1e-10 * Math.max(1, Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]));
  return Math.abs(cross) <= tolerance ? 0 : Math.sign(cross);
}

function onSegment(a, b, p) {
  return direction(a, b, p) === 0 && [0, 1].every(axis =>
    p[axis] >= Math.min(a[axis], b[axis]) - 1e-10 && p[axis] <= Math.max(a[axis], b[axis]) + 1e-10);
}

function intersects(a, b, c, d) {
  return onSegment(a, b, c) || onSegment(a, b, d) || onSegment(c, d, a) || onSegment(c, d, b)
    || (direction(a, b, c) * direction(a, b, d) < 0 && direction(c, d, a) * direction(c, d, b) < 0);
}

function insidePolygon(points, x, y) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[j];
    const b = points[i];
    if (onSegment(a, b, [x, y])) return true;
    if ((a[1] > y) !== (b[1] > y) && x < a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1])) {
      inside = !inside;
    }
  }
  return inside;
}

export function polygonPoints(text) {
  const lines = text.trim().split(/\r?\n/).filter(line => line.trim());
  requireValue(lines.length >= 3 && lines.length <= 129, '多边形需要 3–128 个顶点，每行输入 X, Y。');
  const points = lines.map(line => {
    const parts = line.trim().split(/[\s,，]+/);
    requireValue(parts.length === 2 && parts.every(part => /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(part)),
      '每行须输入两个毫米坐标，如 120, 40。');
    return parts.map(Number);
  });
  if (points[0].every((value, axis) => value === points.at(-1)[axis])) points.pop();
  return points;
}

function polygon(points) {
  requireValue(Array.isArray(points) && points.length >= 3 && points.length <= 128
    && points.every(point => Array.isArray(point) && point.length === 2
      && point.every(value => bounded(value, -sizeLimit, sizeLimit))), '多边形顶点坐标无效。');
  requireValue(new Set(points.map(point => point.join(','))).size === points.length, '多边形包含重复顶点。');
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    const previous = points[(i + points.length - 1) % points.length];
    requireValue(!onSegment(previous, a, b) && !onSegment(a, b, previous), '多边形包含回折或重叠边。');
    for (let j = i + 2; j < points.length; j++) {
      if (i === 0 && j === points.length - 1) continue;
      requireValue(!intersects(a, b, points[j], points[(j + 1) % points.length]), '多边形边不能交叉或相切。');
    }
  }
  const area = Math.abs(areaOf(points));
  requireValue(area > 1e-12, '多边形面积必须大于零。');
  return { area, rings: [points], contains: (x, y) => insidePolygon(points, x, y) };
}

function idealShape(shape) {
  if (shape.type === 'polygon') return polygon(shape.points);
  const { type, x, y, width, height } = shape;
  requireValue(['rect', 'ellipse'].includes(type) && [x, y].every(value => bounded(value, -sizeLimit, sizeLimit))
    && [width, height].every(value => bounded(value, 1e-6, sizeLimit)), '请输入有效的毫米坐标与正尺寸。');
  if (type === 'rect') {
    return { area: width * height, rings: [[[x, y], [x + width, y], [x + width, y + height], [x, y + height]]],
      contains: (px, py) => px >= x && px <= x + width && py >= y && py <= y + height };
  }
  const a = width / 2;
  const b = height / 2;
  const cx = x + a;
  const cy = y + b;
  const boundary = Array.from({ length: 64 }, (_, i) => {
    const angle = i * Math.PI / 32;
    return [cx + a * Math.cos(angle), cy + b * Math.sin(angle)];
  });
  return { area: Math.PI * a * b, rings: [boundary],
    contains: (px, py) => ((px - cx) / a) ** 2 + ((py - cy) / b) ** 2 <= 1 };
}

export function detachedBoundaries(model) {
  const { nx, ny, mask } = model;
  const touches = ({ id }) => {
    const x = id % (nx + 1);
    const y = Math.floor(id / (nx + 1));
    return [x - 1, x].some(i => i >= 0 && i < nx && [y - 1, y].some(j =>
      j >= 0 && j < ny && mask[j * nx + i]));
  };
  return { supports: model.supports.filter(support => !touches(support)).length,
    cases: casesOf(model).map(item => ({ name: item.name, count: item.loads.filter(load => !touches(load)).length }))
      .filter(item => item.count) };
}

function describe(model, baseMask, shape, sampled) {
  const { width, height, nx, ny, mask } = model;
  const cellArea = width * height / (nx * ny);
  const changed = mask.reduce((sum, value, i) => sum + Number(value !== baseMask[i]), 0);
  const material = mask.filter(Boolean).length;
  const clipped = shape.rings.some(ring => ring.some(([x, y]) => x < -1e-8 || x > width + 1e-8 || y < -1e-8 || y > height + 1e-8));
  return { model, baseMask, rings: shape.rings, idealArea: shape.area, sampledArea: sampled * cellArea,
    materialArea: material * cellArea, changed, clipped, detached: detachedBoundaries(model) };
}

export function previewShape(model, shape, operation) {
  requireValue(operations.includes(operation), '几何操作无效。');
  const ideal = idealShape(shape);
  const dx = model.width / model.nx;
  const dy = model.height / model.ny;
  let sampled = 0;
  const mask = model.mask.map((value, i) => {
    if (!ideal.contains((i % model.nx + 0.5) * dx, (Math.floor(i / model.nx) + 0.5) * dy)) return value;
    sampled++;
    if (operation === 'subtract') return 0;
    if (operation === 'keep') return 2;
    if (operation === 'release') return value === 2 ? 1 : value;
    return value || 1;
  });
  return describe({ ...model, mask }, model.mask, ideal, sampled);
}

function decodeRings(rings, nx, ny, width, height) {
  requireValue(Array.isArray(rings) && rings.length <= nx * ny, '几何文件的轮廓数无效。');
  const stride = nx + 1;
  const edges = new Set();
  const crossings = new Int16Array(stride * ny);
  const points = [];
  let count = 0;
  for (const ring of rings) {
    requireValue(['outer', 'hole'].includes(ring?.kind) && Array.isArray(ring.points)
      && ring.points.length >= 4, '轮廓须包含至少四个有效网格角点。');
    count += ring.points.length;
    requireValue(count <= 4 * nx * ny, '轮廓顶点数超过网格上限。');
    const snapped = ring.points.map(point => {
      requireValue(Array.isArray(point) && point.length === 2, '轮廓坐标无效。');
      return point.map((value, axis) => {
        const bound = axis === 0 ? width : height;
        const cells = axis === 0 ? nx : ny;
        const index = value / bound * cells;
        const rounded = Math.round(index);
        requireValue(Number.isFinite(value) && bounded(rounded, 0, cells) && Math.abs(index - rounded) <= 1e-8,
          '轮廓必须落在源网格线上。');
        return rounded;
      });
    });
    requireValue(Math.sign(areaOf(snapped)) === (ring.kind === 'outer' ? 1 : -1), '轮廓绕向或面积无效。');
    snapped.forEach(([x, y], i) => {
      const [a, b] = snapped[(i + 1) % snapped.length];
      requireValue((x === a) !== (y === b), '轮廓含零长边或斜边。');
      const distance = Math.abs(a - x) + Math.abs(b - y);
      const sx = Math.sign(a - x);
      const sy = Math.sign(b - y);
      for (let s = 0; s < distance; s++) {
        const u = (y + s * sy) * stride + x + s * sx;
        const v = u + sy * stride + sx;
        const key = Math.min(u, v) * 2 + Number(sy !== 0);
        requireValue(!edges.has(key), '轮廓存在重复或重叠边。');
        edges.add(key);
        if (sy) crossings[(Math.min(u, v))] -= sy;
      }
    });
    points.push(snapped.map(([x, y]) => [x * width / nx, y * height / ny]));
  }
  const mask = new Uint8Array(nx * ny);
  for (let y = 0; y < ny; y++) {
    let inside = 0;
    for (let x = 0; x <= nx; x++) {
      inside += crossings[y * stride + x];
      requireValue(inside === 0 || (inside === 1 && x < nx), '轮廓重叠，或孔洞未包含在实体内。');
      if (x < nx) mask[y * nx + x] = inside;
    }
  }
  return { mask, points };
}

export function decodeGeometry(text) {
  requireValue(new TextEncoder().encode(text).length <= geometryMaxBytes, '几何 JSON 超过 2 MiB。');
  let doc;
  try { doc = JSON.parse(text); } catch { throw new Error('几何 JSON 无法解析。'); }
  requireValue(doc?.schema === 'topomeld.geometry.v1' && doc.units === 'mm'
    && doc.origin === 'bottom-left' && doc.xAxis === 'right' && doc.yAxis === 'up',
  '需要 TopoMeld 几何 JSON，单位 mm，原点在左下角。');
  const { nx, ny, width, height, thickness } = doc;
  requireValue(Number.isInteger(nx) && bounded(nx, 2, 96) && Number.isInteger(ny) && bounded(ny, 2, 64)
    && nx * ny <= 3200 && [width, height, thickness].every(value => bounded(value, 0.001, sizeLimit))
    && bounded((width / nx) / (height / ny), 0.05, 20), '源几何的网格或毫米尺寸无效。');
  const solid = decodeRings(doc.rings, nx, ny, width, height);
  const kept = decodeRings(doc.keepRings ?? [], nx, ny, width, height);
  requireValue(solid.mask.some(Boolean), '几何文件没有实体材料。');
  requireValue(kept.mask.every((value, i) => !value || solid.mask[i]), '保留区必须位于实体内。');
  const area = solid.mask.reduce((sum, value) => sum + value, 0) * width * height / (nx * ny);
  if (doc.area !== undefined) {
    requireValue(Number.isFinite(doc.area) && Math.abs(doc.area / area - 1) <= 1e-8, '几何面积与轮廓不一致。');
  }
  return { nx, ny, width, height, thickness, rings: solid.points, area,
    mask: solid.mask.map((value, i) => kept.mask[i] ? 2 : value) };
}

export function previewImport(model, doc, mapping) {
  const { native, x, y, width, height } = mapping;
  if (!native) {
    requireValue([x, y].every(value => bounded(value, -sizeLimit, sizeLimit))
      && [width, height].every(value => bounded(value, 1e-6, sizeLimit)), '请输入有效的导入位置与尺寸。');
  }
  const base = native
    ? remesh({ ...model, width: doc.width, height: doc.height, thickness: doc.thickness ?? model.thickness },
      doc.nx ?? model.nx, doc.ny ?? model.ny)
    : model;
  const [left, bottom, w, h] = native ? [0, 0, doc.width, doc.height] : [x, y, width, height];
  const shape = { area: doc.area == null ? null : doc.area * (w / doc.width) * (h / doc.height), rings: doc.rings.map(ring =>
    ring.map(([px, py]) => [left + px * w / doc.width, bottom + py * h / doc.height])) };
  const mask = Array.from({ length: base.nx * base.ny }, (_, i) => {
    const sx = ((i % base.nx + 0.5) * base.width / base.nx - left) / w;
    const sy = ((Math.floor(i / base.nx) + 0.5) * base.height / base.ny - bottom) / h;
    if (sx < 0 || sx >= 1 || sy < 0 || sy >= 1) return 0;
    if (doc.sample) return doc.sample(sx * doc.width, sy * doc.height);
    return doc.mask[Math.floor(sy * doc.ny) * doc.nx + Math.floor(sx * doc.nx)];
  });
  if (doc.sample) {
    requireValue(mask.some(Boolean), 'SVG 未覆盖任何单元中心，请检查位置、缩放与网格。');
    requireValue(!doc.hasKeep || mask.includes(2), 'SVG 保留区没有覆盖单元中心，请检查位置、缩放与网格。');
  }
  const ideal = describe({ ...base, mask }, base.mask, shape, mask.filter(Boolean).length);
  return { ...ideal, native, imported: true };
}
