import { casesOf } from './model.js';
import { nodeMagnitude } from './case-fields.js';

const densityStops = [[24, 37, 39], [104, 68, 49], [212, 120, 69], [255, 211, 146]];
const thermalStops = [[35, 59, 99], [51, 154, 154], [241, 187, 105], [255, 98, 75]];

function color(stops, value) {
  const t = Math.max(0, Math.min(1, value)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(t));
  return 'rgb(' + stops[i].map((channel, j) => Math.round(channel + (stops[i + 1][j] - channel) * (t - i))).join(' ') + ')';
}

function prepare(canvas) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const scale = Math.min(2, devicePixelRatio);
  const w = Math.round(width * scale);
  const h = Math.round(height * scale);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return { ctx, width, height };
}

export function placement(canvas, model) {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const m = Math.max(22, Math.min(63, w * 0.095, h * 0.15));
  const scale = Math.max(0, Math.min((w - 2 * m) / model.width, (h - 2 * m) / model.height));
  const left = (w - model.width * scale) / 2;
  const top = (h - model.height * scale) / 2;
  return { scale, left, top, dx: model.width * scale / model.nx, dy: model.height * scale / model.ny };
}

export function drawMesh(canvas, { model, frame, previous, blend, view, grid, selected, phase,
  field = frame?.result, loads = casesOf(model)[0].loads }) {
  const { ctx, width, height } = prepare(canvas);
  const { nx, ny, mask } = model;
  const { left, top, dx, dy, scale } = placement(canvas, model);
  if (!dx || !dy) return;
  ctx.fillStyle = '#101718';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#283636';
  for (let x = 12; x < width; x += 21) {
    for (let y = 12; y < height; y += 21) ctx.fillRect(x, y, 1, 1);
  }

  const result = field;
  const thermal = view === 'stress' || view === 'displacement';
  const deform = view === 'deformed' && result?.displacement;
  const amp = deform && result.maxDisplacement ? Math.min(nx * dx, ny * dy) * 0.18 * phase / result.maxDisplacement : 0;
  function point(id, deformed) {
    const x = id % (nx + 1);
    const y = Math.floor(id / (nx + 1));
    return [left + x * dx + (deformed ? amp * result.displacement[id * 2] : 0),
      top + (ny - y) * dy - (deformed ? amp * result.displacement[id * 2 + 1] : 0)];
  }

  const outline = () => {
    ctx.strokeStyle = '#52635e';
    ctx.setLineDash([4, 4]);
    ctx.strokeRect(left, top, nx * dx, ny * dy);
    ctx.setLineDash([]);
  };
  outline();

  ctx.lineWidth = 0.48;
  mask.forEach((kind, cell) => {
    if (!kind) return;
    const x = cell % nx;
    const y = Math.floor(cell / nx);
    const id = y * (nx + 1) + x;
    const ids = [id, id + 1, id + nx + 2, id + nx + 1];
    const current = frame?.density?.[cell] ?? 1;
    const old = previous?.density?.[cell] ?? current;
    let value = old + (current - old) * blend;
    if (view === 'stress' && result) value = result.stress[cell] / (result.maxStress || 1);
    if (view === 'displacement' && result) {
      value = ids.reduce((sum, n) => sum + nodeMagnitude(result, n), 0) / (4 * (result.maxDisplacement || 1));
    }
    ctx.fillStyle = kind === 2 && !thermal ? '#83d8bc' : color(thermal ? thermalStops : densityStops, value);
    ctx.strokeStyle = 'rgba(15, 25, 25, 0.32)';
    if (deform) {
      ctx.beginPath();
      ids.forEach((n, i) => {
        const [px, py] = point(n, true);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.closePath();
      ctx.fill();
      if (grid) ctx.stroke();
    } else {
      const px = left + x * dx;
      const py = top + (ny - y - 1) * dy;
      ctx.fillRect(px, py, dx + 0.3, dy + 0.3);
      if (grid) ctx.strokeRect(px, py, dx, dy);
    }
  });

  ctx.lineWidth = 1.4;
  for (const { id, x, y } of model.supports) {
    const [px, py] = point(id, false);
    ctx.fillStyle = '#8be8ca';
    ctx.strokeStyle = '#182d2b';
    ctx.beginPath();
    if (x && !y) {
      ctx.moveTo(px, py); ctx.lineTo(px - 7, py - 4); ctx.lineTo(px - 7, py + 4);
    } else {
      ctx.moveTo(px, py); ctx.lineTo(px - 4, py + 7); ctx.lineTo(px + 4, py + 7);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    if (x && y) ctx.fillRect(px - 5, py + 7, 10, 1.5);
  }
  const maxLoad = Math.max(1, ...loads.map(l => Math.hypot(l.fx, l.fy)));
  for (const { id, fx, fy } of loads) {
    const [x, y] = point(id, Boolean(deform));
    const angle = Math.atan2(-fy, fx);
    const length = 14 + 25 * Math.hypot(fx, fy) / maxLoad;
    const tail = [x - length * Math.cos(angle), y - length * Math.sin(angle)];
    ctx.lineWidth = 2;
    ctx.strokeStyle = ctx.fillStyle = '#ff896a';
    ctx.beginPath();
    ctx.moveTo(...tail);
    ctx.lineTo(x, y);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x, y);
    for (const offset of [-0.5, 0.5]) ctx.lineTo(x - 9 * Math.cos(angle + offset), y - 9 * Math.sin(angle + offset));
    ctx.closePath();
    ctx.fill();
  }
  if (selected !== null) {
    const [x, y] = point(selected, Boolean(deform));
    ctx.beginPath();
    ctx.arc(x, y, 5.5, 0, 2 * Math.PI);
    ctx.strokeStyle = '#f3fff9';
    ctx.stroke();
  }

  const bar = Math.min(width * 0.15, nx * dx);
  ctx.font = '10px monospace';
  ctx.fillStyle = '#9cadab';
  ctx.textAlign = 'right';
  ctx.fillText((bar / scale).toPrecision(2) + ' mm', width - 15, height - 21);
  ctx.fillRect(width - bar - 15, height - 15, bar, 1);
}

export function drawHistory(canvas, frames, cursor) {
  const { ctx, width, height } = prepare(canvas);
  if (width < 110) return;
  const left = 57;
  const right = width - 12;
  const top = 10;
  const bottom = height - 13;
  const values = frames.map(f => f.result.compliance);
  const max = Math.max(...values);
  const min = Math.min(...values);
  const pad = max === min ? Math.max(0.01, max * 0.04) : (max - min) * 0.08;
  const x = i => left + i * (right - left) / Math.max(1, frames.length - 1);
  const y = v => bottom - (v - min + pad) / (max - min + 2 * pad) * (bottom - top);
  ctx.font = '10px monospace';
  ctx.fillStyle = '#a8b5b1';
  if (!frames.length) {
    ctx.fillText('运行优化后，在此查看每一帧的柔度。', 2, height / 2);
    return;
  }
  ctx.textAlign = 'right';
  [top, (top + bottom) / 2, bottom].forEach((py, i) => {
    ctx.strokeStyle = '#30393a';
    ctx.beginPath();
    ctx.moveTo(left, py);
    ctx.lineTo(right, py);
    ctx.stroke();
    ctx.fillText((max + pad - i * (max - min + 2 * pad) / 2).toPrecision(3), left - 6, py + 3);
  });
  ctx.strokeStyle = '#83d8bc';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  values.forEach((v, i) => i ? ctx.lineTo(x(i), y(v)) : ctx.moveTo(x(i), y(v)));
  ctx.stroke();
  ctx.strokeStyle = '#a26e3e';
  ctx.beginPath();
  ctx.moveTo(x(cursor), top);
  ctx.lineTo(x(cursor), bottom);
  ctx.stroke();
  ctx.fillStyle = '#ffb266';
  ctx.beginPath();
  ctx.arc(x(cursor), y(values[cursor]), 3.5, 0, Math.PI * 2);
  ctx.fill();
}

export function drawOutline(canvas, geometry) {
  const { ctx, width, height } = prepare(canvas);
  const { model, rings } = geometry;
  const { left, top, scale } = placement(canvas, model);
  ctx.fillStyle = '#101718';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#283636';
  for (let x = 12; x < width; x += 21) {
    for (let y = 12; y < height; y += 21) ctx.fillRect(x, y, 1, 1);
  }
  ctx.strokeStyle = '#52635e';
  ctx.setLineDash([4, 4]);
  ctx.strokeRect(left, top, model.width * scale, model.height * scale);
  ctx.setLineDash([]);
  ctx.beginPath();
  for (const { points } of rings) {
    points.forEach(([x, y], i) => {
      const px = left + x * scale;
      const py = top + (model.height - y) * scale;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.closePath();
  }
  ctx.fillStyle = '#316b5e';
  ctx.strokeStyle = '#9deed7';
  ctx.lineWidth = 1.5;
  ctx.fill('evenodd');
  ctx.stroke();
}

export function drawShapePreview(canvas, model, preview, draft = []) {
  const ctx = canvas.getContext('2d');
  const { left, top, dx, dy, scale } = placement(canvas, model);
  const point = ([x, y]) => [left + x * scale, top + (model.height - y) * scale];
  if (preview) {
    const { mask, nx, ny } = preview.model;
    mask.forEach((value, i) => {
      if (value === preview.baseMask[i]) return;
      ctx.fillStyle = value === 0 ? '#101718d9' : value === 2 ? '#73e1bda6' : '#ffb266bf';
      ctx.fillRect(left + dx * (i % nx), top + dy * (ny - 1 - Math.floor(i / nx)), dx + 0.1, dy + 0.1);
      if (value === 0) {
        ctx.strokeStyle = '#ff9d6f80';
        ctx.lineWidth = 0.8;
        ctx.strokeRect(left + dx * (i % nx), top + dy * (ny - 1 - Math.floor(i / nx)), dx, dy);
      }
    });
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(left, top, dx * model.nx, dy * model.ny);
  ctx.clip();
  ctx.strokeStyle = '#fff0b8';
  ctx.fillStyle = '#fff0b8';
  ctx.lineWidth = 1.6;
  ctx.setLineDash([5, 3]);
  for (const ring of preview?.rings ?? [draft]) {
    if (!ring?.length) continue;
    ctx.beginPath();
    ctx.moveTo(...point(ring[0]));
    for (const vertex of ring.slice(1)) ctx.lineTo(...point(vertex));
    if (preview) ctx.closePath();
    ctx.stroke();
  }
  if (!preview) {
    for (const vertex of draft) {
      ctx.beginPath();
      ctx.arc(...point(vertex), 3, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}
