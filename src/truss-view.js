export const defaultCamera = { yaw: -0.96, pitch: 0.38, zoom: 1 };
export const nodeFill = '#e4edf5';

function basis(camera) {
  const s = Math.sin(camera.yaw);
  const c = Math.cos(camera.yaw);
  const sp = Math.sin(camera.pitch);
  const cp = Math.cos(camera.pitch);
  return { right: [-s, c, 0], up: [-c * sp, -s * sp, cp], toward: [c * cp, s * cp, sp] };
}

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function sceneBounds(nodes) {
  if (!nodes.length) return { lo: [-300, -300, 0], hi: [300, 300, 300], center: [0, 0, 150], span: 700 };
  const lo = [0, 1, 2].map(i => Math.min(...nodes.map(node => node.position[i])));
  const hi = [0, 1, 2].map(i => Math.max(...nodes.map(node => node.position[i])));
  const center = lo.map((value, i) => (value + hi[i]) / 2);
  return { lo, hi, center, span: Math.max(1, Math.hypot(...lo.map((value, i) => hi[i] - value))) };
}

function line(ctx, a, b) {
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.stroke();
}

function arrow(ctx, start, tip, color, maxPixels = 44) {
  const x = tip.x - start.x;
  const y = tip.y - start.y;
  const size = Math.hypot(x, y);
  if (size < 2) return;
  const ux = x / size;
  const uy = y / size;
  const length = Math.min(maxPixels, size);
  const tail = { x: tip.x - ux * length, y: tip.y - uy * length };
  ctx.strokeStyle = ctx.fillStyle = color;
  ctx.lineWidth = 1.7;
  line(ctx, tail, tip);
  ctx.beginPath();
  ctx.moveTo(tip.x, tip.y);
  ctx.lineTo(tip.x - ux * 8 - uy * 3.5, tip.y - uy * 8 + ux * 3.5);
  ctx.lineTo(tip.x - ux * 8 + uy * 3.5, tip.y - uy * 8 - ux * 3.5);
  ctx.closePath();
  ctx.fill();
}

function niceStep(value) {
  const magnitude = 10 ** Math.floor(Math.log10(value));
  return [1, 2, 5, 10].find(v => v * magnitude >= value) * magnitude;
}

function axialColor(value, extent) {
  const strength = Math.sqrt(Math.min(1, Math.abs(value) / (extent || 1)));
  const base = [98, 113, 125];
  const target = value < 0 ? [29, 102, 166] : [175, 79, 25];
  return 'rgb(' + base.map((v, i) => Math.round(v + strength * (target[i] - v))).join(' ') + ')';
}

export function drawTruss(canvas, model, result, camera, options) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const dpr = Math.min(2, devicePixelRatio);
  const w = Math.round(width * dpr);
  const h = Math.round(height * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#c1ccd6';
  for (let x = 12; x < width; x += 21) {
    for (let y = 12; y < height; y += 21) ctx.fillRect(x, y, 1, 1);
  }
  const { lo, hi, center, span } = sceneBounds(model.nodes);
  const { right, up, toward } = basis(camera);
  let horizontal = 1;
  let vertical = 1;
  for (const node of model.nodes) {
    const delta = node.position.map((value, i) => value - center[i]);
    horizontal = Math.max(horizontal, Math.abs(dot(delta, right)));
    vertical = Math.max(vertical, Math.abs(dot(delta, up)));
  }
  const scale = Math.min(width * 0.88 / span, height * 1.34 / span,
    width * 0.43 / horizontal, height * 0.36 / vertical) * camera.zoom;
  const z = lo[2] - span * 0.055;
  function project(position) {
    const shifted = position.map((value, i) => value - center[i]);
    return { x: width / 2 + scale * dot(shifted, right),
      y: height / 2 - scale * dot(shifted, up) - 10, depth: dot(shifted, toward) };
  }

  const step = niceStep(span / 12);
  const margin = span * 0.10;
  const gridX = [Math.floor((lo[0] - margin) / step), Math.ceil((hi[0] + margin) / step)];
  const gridY = [Math.floor((lo[1] - margin) / step), Math.ceil((hi[1] + margin) / step)];
  ctx.strokeStyle = '#c4d0dc';
  ctx.lineWidth = 1;
  for (let i = gridX[0]; i <= gridX[1]; i++) {
    line(ctx, project([i * step, gridY[0] * step, z]), project([i * step, gridY[1] * step, z]));
  }
  for (let i = gridY[0]; i <= gridY[1]; i++) {
    line(ctx, project([gridX[0] * step, i * step, z]), project([gridX[1] * step, i * step, z]));
  }

  const nodeResult = new Map((result?.nodes ?? []).map(item => [item.id, item]));
  const barResult = new Map((result?.bars ?? []).map(item => [item.id, item]));
  const magnification = options.deformed && result?.maxDisplacement
    ? span * 0.12 * options.phase / result.maxDisplacement : 0;
  const projected = new Map(model.nodes.map(item => {
    const u = nodeResult.get(item.id)?.displacement;
    const position = magnification ? item.position.map((value, i) => value + magnification * u[i]) : item.position;
    return [item.id, { ...project(position), item, position }];
  }));
  const memberPaths = model.members.map((member, index) => ({
    member, index, a: projected.get(member.a), b: projected.get(member.b),
  })).sort((a, b) => a.a.depth + a.b.depth - b.a.depth - b.b.depth);

  if (magnification) {
    ctx.strokeStyle = '#75898769';
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 4]);
    for (const { a, b } of memberPaths) line(ctx, project(a.item.position), project(b.item.position));
    ctx.setLineDash([]);
  }

  const field = options.color === 'stress' ? 'stress' : 'force';
  const extent = Math.max(0, ...(result?.bars ?? []).map(bar => Math.abs(bar[field])));
  ctx.lineCap = 'round';
  for (const { member, index, a, b } of memberPaths) {
    const active = member.id === options.selectedMember;
    const value = barResult.get(member.id)?.[field];
    const thickness = options.areas ? 1.8 + 5 * Math.sqrt(options.areas[index] / options.areaScale) : 3.3;
    if (active) {
      ctx.strokeStyle = '#e3b34b';
      ctx.lineWidth = thickness + 3.2;
      line(ctx, a, b);
    }
    ctx.strokeStyle = value === undefined || options.color === 'plain' ? '#455d71' : axialColor(value, extent);
    ctx.lineWidth = thickness;
    line(ctx, a, b);
  }

  const entries = [...projected.values()].sort((a, b) => a.depth - b.depth);
  const maxLoad = Math.max(1, ...model.nodes.map(item => Math.hypot(...item.load)));
  const maxReaction = Math.max(1, ...(result?.nodes ?? []).map(item => Math.hypot(...item.reaction)));
  for (const { item, position, x, y } of entries) {
    const at = { x, y };
    const applied = item.load;
    if (applied.some(Boolean)) {
      const tail = project(position.map((v, i) => v - span * 0.13 * applied[i] / maxLoad));
      arrow(ctx, tail, at, '#bc2839');
    }
    const reaction = nodeResult.get(item.id)?.reaction;
    if (options.reactions && reaction?.some(Boolean)) {
      const tip = project(position.map((v, i) => v + span * 0.13 * reaction[i] / maxReaction));
      arrow(ctx, at, tip, '#7651a6');
    }
    if (item.fixed.some(Boolean)) {
      ctx.fillStyle = '#08765b';
      ctx.beginPath();
      ctx.moveTo(x, y + 1);
      ctx.lineTo(x - 7, y + 10);
      ctx.lineTo(x + 7, y + 10);
      ctx.closePath();
      ctx.fill();
    }
    ctx.fillStyle = item.id === options.selectedNode ? '#e3b34b' : nodeFill;
    ctx.strokeStyle = '#0f1b1c';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(x, y, item.id === options.selectedNode ? 6 : 4.1, 0, 2 * Math.PI);
    ctx.fill();
    ctx.stroke();
    if (options.labels || item.id === options.selectedNode) {
      ctx.font = '10px monospace';
      ctx.textAlign = 'left';
      ctx.fillText('#' + item.id, x + 8, y - 7);
    }
  }

  ctx.font = '10px monospace';
  const hud = { x: 35, y: height - 38 };
  [[1, 0, 0], [0, 1, 0], [0, 0, 1]].forEach((axis, i) => {
    const tip = { x: hud.x + 22 * dot(axis, right), y: hud.y - 22 * dot(axis, up) };
    const color = ['#af4f19', '#08765b', '#1d66a6'][i];
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.lineWidth = 1.6;
    line(ctx, hud, tip);
    ctx.fillText('XYZ'[i], tip.x + 3, tip.y - 3);
  });
  if (scale > 0) {
    const length = niceStep(26 / scale);
    const pixels = scale * length;
    ctx.fillStyle = '#465d70';
    ctx.textAlign = 'right';
    ctx.fillText(Number(length.toPrecision(4)) + ' mm', width - 14, height - 17);
    ctx.fillRect(width - 14 - pixels, height - 11, pixels, 1);
  }
  return { nodes: entries, bars: memberPaths, magnification };
}

export function hitTruss(scene, x, y) {
  if (!scene) return null;
  let distance = 11;
  let result;
  for (const node of [...scene.nodes].reverse()) {
    const d = Math.hypot(x - node.x, y - node.y);
    if (d < distance) {
      distance = d;
      result = { type: 'node', id: node.item.id };
    }
  }
  if (result) return result;
  distance = 8;
  for (const { member, a, b } of [...scene.bars].reverse()) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const t = Math.min(1, Math.max(0, ((x - a.x) * dx + (y - a.y) * dy) / (dx ** 2 + dy ** 2 || 1)));
    const d = Math.hypot(x - a.x - dx * t, y - a.y - dy * t);
    if (d < distance) {
      distance = d;
      result = { type: 'member', id: member.id };
    }
  }
  return result ?? null;
}
