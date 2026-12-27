import { geometryMaxBytes } from './model-geometry.js';

const px = 25.4 / 96;
const units = { mm: 1, cm: 10, in: 25.4, px };
const number = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?/y;
const allowed = {
  svg: ['xmlns', 'width', 'height', 'viewBox', 'data-nx', 'data-ny', 'data-thickness'],
  rect: ['x', 'y', 'width', 'height'],
  circle: ['cx', 'cy', 'r'],
  ellipse: ['cx', 'cy', 'rx', 'ry'],
  polygon: ['points'],
  path: ['d'],
};

function check(ok, message = '文件不符合支持的闭合几何子集。') {
  if (!ok) throw new Error('SVG · ' + message);
}

// Consume every character. No DOM, XML entities, resource loading or style evaluation.
function elements(text) {
  check(text.length <= geometryMaxBytes && new TextEncoder().encode(text).length <= geometryMaxBytes, '文件超过 2 MiB。');
  text = text.trim().replace(/^<\?xml\s+version=(?:"1\.0"|'1\.0')(?:\s+encoding=(?:"UTF-8"|'UTF-8'))?\s*\?>/i, '').trim();
  check(!/[&\x00-\x08\x0b\x0c\x0e-\x1f]|<!|<\?/.test(text), '禁止实体、声明、注释和处理指令。');
  const open = /<([a-z]+)((?:\s+[\w-]+\s*=\s*(?:"[^"<>]*"|'[^'<>]*'))*)\s*(\/?)>\s*/y;
  const attr = /([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  const list = [];
  let pos = 0;
  while (!text.startsWith('</svg>', pos)) {
    open.lastIndex = pos;
    const match = open.exec(text);
    check(match && list.length <= 256, '仅支持平铺的几何元素，最多 256 个。');
    const [, tag, raw, closed] = match;
    check(Object.hasOwn(allowed, tag) && (list.length === 0) === (tag === 'svg'), '不支持此元素或嵌套结构。');
    const attrs = Object.create(null);
    for (const [, key, a, b] of raw.matchAll(attr)) {
      check(allowed[tag].includes(key) || (tag !== 'svg' && ['fill', 'fill-rule', 'data-role'].includes(key)),
        '含不支持的属性。请移除样式、事件、变换与外部引用。');
      check(!(key in attrs), '属性重复。');
      attrs[key] = (a ?? b).trim();
    }
    pos = open.lastIndex;
    if (tag === 'svg') check(!closed && (!('xmlns' in attrs) || attrs.xmlns === 'http://www.w3.org/2000/svg'));
    else if (!closed) {
      const end = '</' + tag + '>';
      check(text.startsWith(end, pos));
      pos += end.length;
      while (/\s/.test(text[pos] ?? '')) pos++;
    }
    list.push({ tag, attrs });
  }
  check(text.slice(pos) === '</svg>' && list.length > 1);
  return list;
}

function tokens(text, commands = false) {
  check(text);
  const result = [];
  let i = 0;
  while (i < text.length) {
    const before = i;
    while (/\s/.test(text[i] ?? '')) i++;
    const previousNumber = typeof result.at(-1) === 'number';
    const comma = text[i] === ',';
    if (comma) {
      check(previousNumber);
      i++;
      while (/\s/.test(text[i] ?? '')) i++;
    }
    check(result.length < 90000, '路径过于复杂。');
    if (commands && !comma && /[mMlLhHvVzZ]/.test(text[i] ?? '')) {
      result.push(text[i++]);
      continue;
    }
    check(!previousNumber || i > before || (commands && /[+-]/.test(text[i] ?? '')));
    number.lastIndex = i;
    const match = number.exec(text);
    check(match && Number.isFinite(Number(match[0])), '坐标无效，闭合路径仅支持 M、L、H、V、Z 及小写形式。');
    result.push(Number(match[0]));
    i = number.lastIndex;
  }
  return result;
}

function length(value, fallbackUnit) {
  check(value);
  number.lastIndex = 0;
  const match = number.exec(value);
  check(match);
  const unit = value.slice(number.lastIndex);
  check(!unit || Object.hasOwn(units, unit), '仅支持 mm、cm、in、px 或无单位数值。');
  const result = Number(match[0]) * (unit ? units[unit] * (fallbackUnit / px) : fallbackUnit);
  check(Number.isFinite(result));
  return result;
}

function pathRings(data, polygon) {
  const stream = tokens(data, !polygon);
  if (polygon) {
    stream.unshift('M');
    stream.push('Z');
  }
  const rings = [];
  let i = 0, x = 0, y = 0, cmd, ring;
  function read() {
    const v = stream[i++];
    check(typeof v === 'number', '路径坐标不完整。');
    return v;
  }
  while (i < stream.length) {
    if (typeof stream[i] === 'string') cmd = stream[i++];
    check(cmd);
    const op = cmd.toUpperCase();
    const relative = cmd !== op;
    if (op === 'M') {
      check(!ring, '每个子路径都必须用 Z 闭合。');
      ring = [];
      cmd = relative ? 'l' : 'L';
    }
    check(ring);
    if (op === 'Z') {
      [x, y] = ring[0];
      if (ring.at(-1)[0] === x && ring.at(-1)[1] === y) ring.pop();
      check(ring.length >= 3 && new Set(ring.map(p => p.join(','))).size >= 3, '闭合轮廓至少需要三个不同顶点。');
      rings.push(ring);
      ring = cmd = null;
      continue;
    }
    if (op !== 'V') x = (relative ? x : 0) + read();
    if (op !== 'H') y = (relative ? y : 0) + read();
    ring.push([x, y]);
  }
  check(!ring && rings.length, '每个子路径都必须用 Z 闭合。');
  return rings;
}

// Compute crossings once per sampled row. Winding is local to one SVG element.
function scan(rings, evenOdd) {
  let row, events, index, winding, lastX;
  return (x, y) => {
    if (row !== y) {
      row = y;
      events = [];
      for (const points of rings) {
        let [a, b] = points.at(-1);
        for (const [u, v] of points) {
          if ((v > y) !== (b > y)) events.push([a + (y - b) / (v - b) * (u - a), v > b ? 1 : -1]);
          a = u;
          b = v;
        }
      }
      events.sort((a, b) => a[0] - b[0]);
      index = winding = 0;
    }
    if (x < lastX) index = winding = 0;
    lastX = x;
    while (index < events.length && events[index][0] <= x) winding += events[index++][1];
    return evenOdd ? winding % 2 !== 0 : winding !== 0;
  };
}

export function decodeSvg(text) {
  const [{ attrs: root }, ...objects] = elements(text);
  const width = length(root.width, px);
  const height = length(root.height, px);
  check([width, height].every(v => v >= 0.001 && v <= 1e6), '画布毫米尺寸超出范围。');
  const box = 'viewBox' in root ? tokens(root.viewBox) : [0, 0, width / px, height / px];
  const [ox, oy, w, h] = box;
  const scale = width / w;
  check(box.length === 4 && w > 0 && h > 0 && Number.isFinite(scale) && scale > 0
    && Math.abs(scale / (height / h) - 1) < 1e-9, 'viewBox 必须与画布宽高比一致。');
  const grid = {};
  const metadata = ['data-nx', 'data-ny', 'data-thickness'];
  if (metadata.some(key => key in root)) {
    check(metadata.every(key => key in root && tokens(root[key]).length === 1), '需要完整的源网格与厚度信息。');
    grid.nx = Number(root['data-nx']);
    grid.ny = Number(root['data-ny']);
    grid.thickness = Number(root['data-thickness']);
    check(Number.isInteger(grid.nx) && grid.nx >= 2 && grid.nx <= 96
      && Number.isInteger(grid.ny) && grid.ny >= 2 && grid.ny <= 64 && grid.nx * grid.ny <= 3200
      && grid.thickness >= 0.001 && grid.thickness <= 1e6, '源网格与厚度信息无效。');
  }
  const rings = [];
  const material = [], kept = [];
  let vertices = 0;
  for (const { tag, attrs } of objects) {
    check(!('fill' in attrs) || /^(?:#[\da-f]{3}|#[\da-f]{6}|black|white|red|green|blue)$/i.test(attrs.fill),
      '请使用纯色填充，不支持透明、引用或样式。');
    check(['evenodd', 'nonzero'].includes(attrs['fill-rule'] ?? 'nonzero'));
    check(['keep', 'material'].includes(attrs['data-role'] ?? 'material'));
    const coord = key => length(attrs[key] ?? '0', scale);
    const x = key => coord(key) - ox * scale;
    const y = key => height - (coord(key) - oy * scale);
    let outlines, contains;
    if (tag === 'path' || tag === 'polygon') {
      outlines = pathRings(attrs.d ?? attrs.points, tag === 'polygon').map(ring =>
        ring.map(([u, v]) => [(u - ox) * scale, height - (v - oy) * scale]));
    } else if (tag === 'rect') {
      const a = x('x'), b = y('y'), dx = coord('width'), dy = coord('height');
      check(dx > 0 && dy > 0, '矩形宽高必须为正。');
      outlines = [[[a, b], [a + dx, b], [a + dx, b - dy], [a, b - dy]]];
    } else {
      const cx = x('cx'), cy = y('cy');
      const rx = coord(tag === 'circle' ? 'r' : 'rx'), ry = coord(tag === 'circle' ? 'r' : 'ry');
      check(rx > 0 && ry > 0, '半径必须为正。');
      contains = (a, b) => ((a - cx) / rx) ** 2 + ((b - cy) / ry) ** 2 <= 1;
      outlines = [Array.from({ length: 64 }, (_, i) => [cx + rx * Math.cos(i * Math.PI / 32),
        cy + ry * Math.sin(i * Math.PI / 32)])];
    }
    for (const ring of outlines) {
      vertices += ring.length;
      check(vertices <= 25600 && ring.every(point => point.every(v => Math.abs(v) <= 1e7)), '顶点数或坐标超出范围。');
      rings.push(ring);
    }
    const target = attrs['data-role'] === 'keep' ? kept : material;
    target.push(contains ?? scan(outlines, attrs['fill-rule'] === 'evenodd'));
  }
  check(material.length, '缺少实体轮廓。');
  return { width, height, ...grid, rings, hasKeep: kept.length > 0,
    sample(x, y) {
      const solid = material.some(hit => hit(x, y));
      const keep = kept.some(hit => hit(x, y));
      check(!keep || solid, '保留区采样点必须位于实体内。');
      return keep ? 2 : Number(solid);
    } };
}
