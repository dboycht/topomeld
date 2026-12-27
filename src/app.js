import { casesOf, maxCases, node, preset, remesh, validateModel, withCases } from './model.js';
import { drawMesh, drawHistory, drawShapePreview, placement } from './drawing.js';
import { geometryPanel } from './geometry-panel.js';
import { decodeWorkspace, validateWorkspace, workspaceEngine, workspaceMaxBytes, workspaceSchema } from './workspace.js';
import { caseField, nodeMagnitude } from './case-fields.js';
import { geometryDocument, geometrySvg, thresholdGeometry } from './geometry.js';
import { geometryMaxBytes } from './model-geometry.js';
import { shapeEditor } from './shape-editor.js';

const $ = id => document.getElementById(id);
const canvas = $('view');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const fields = ['width', 'height', 'nx', 'ny', 'young', 'poisson', 'thickness'];
const optimizationInputs = ['method', 'volume-param', 'radius', 'penalty', 'seed'];
const workspaceSlot = 'topomeld-workspace-v1';
const toolHelp = {
  inspect: '悬停查看单元数值。点击节点查看边界条件。',
  solid: '拖动填充可优化材料。',
  void: '拖动挖空单元。挖空区不参与求解。',
  keep: '拖动保留材料。该区域在优化中保持满密度。',
  support: '选择轴向约束后点击节点。',
  load: '设置载荷分量后点击节点。两个分量均为零时移除载荷。',
  shape: '在画布拖拉矩形或椭圆，或逐点绘制多边形。应用前可调整毫米坐标。',
};

let model = preset();
let tool = 'inspect';
let view = 'density';
let selected = null;
let caseIndex = 0;
let caseControlsKey = '';
let worker;
let busy = false;
let playing = false;
let timer;
let frames = [];
let cursor = -1;
let linear = null;
let pinned = null;
let sessionKey = '';
let runParams = null;
let previous = null;
let blendStarted = 0;
let animation = 0;
let brushPoint = null;
let brushRecorded = false;
const undoModels = [];
const redoModels = [];

const current = () => frames[cursor] ?? linear;
const caseLoads = () => casesOf(model)[caseIndex]?.loads ?? [];
const numeric = id => $(id).valueAsNumber;
const format = value => {
  if (!Number.isFinite(value)) return '—';
  if (value === 0) return '0';
  if (Math.abs(value) < 0.001 || Math.abs(value) >= 10000) return value.toExponential(2);
  return Number(value.toPrecision(4)).toString();
};
const percent = fraction => (100 * fraction).toFixed(1) + '%';
const geometry = geometryPanel({ format, percent, download });
const shapes = shapeEditor({
  getModel: () => model, format, onDraw: requestDraw,
  onPick: () => $('geometry-file').click(),
  onApply: preview => {
    const { imported, detached } = preview;
    let prompt = imported ? '以预览轮廓替换本项目的材料域？' : '应用几何并清除当前求解结果？';
    if (detached.supports || detached.cases.length) prompt += ' 有支撑或载荷脱离材料，应用后需修正。';
    if ((imported || current() || busy) && !window.confirm(prompt)) {
      status('已取消应用，当前模型保持原样。');
      return;
    }
    applyModel(preview.model);
    setTool('inspect');
    status('几何已应用。');
  },
});
function params() {
  return { method: $('method').value, volume: numeric('volume-param') / 100,
    radius: numeric('radius'), penalty: numeric('penalty'), seed: numeric('seed') };
}

function status(message, error = false) {
  $('status').textContent = message;
  $('status').classList.toggle('error', error);
}

function report(error) {
  status(error.message, true);
}

function syncFields() {
  $('name').value = model.name;
  for (const id of fields) $(id).value = model[id];
}

function pause() {
  playing = false;
  clearTimeout(timer);
}

function discardResults() {
  $('probe').hidden = true;
  pause();
  worker?.terminate();
  worker = null;
  busy = false;
  frames = [];
  cursor = -1;
  linear = pinned = previous = null;
  sessionKey = '';
  runParams = null;
}

function rememberModel() {
  undoModels.push({ model, caseIndex });
  if (undoModels.length > 30) undoModels.shift();
  redoModels.length = 0;
}

function moveModelHistory(from, to, message) {
  const edit = from.pop();
  if (!edit) return;
  to.push({ model, caseIndex });
  applyModel(edit.model, true, edit.caseIndex, false);
  status(message);
}

function applyModel(next, resetSelection = true, nextCase = caseIndex, record = true) {
  const valid = validateModel(next);
  if (record) rememberModel();
  discardResults();
  model = valid;
  caseIndex = nextCase >= -1 && nextCase < casesOf(model).length ? nextCase : 0;
  if (resetSelection) selected = null;
  syncFields();
  shapes.refresh();
  status('模型已更新，可运行有限元。');
  refresh();
}

function refreshBoundaries() {
  const rows = [];
  const loads = new Map(caseLoads().map(load => [load.id, load]));
  const supports = new Map(model.supports.map(support => [support.id, support]));
  const fields = caseIndex < 0 ? null : caseField(current()?.result, caseIndex);
  const reactions = new Map((fields?.reactions ?? [])
    .map(reaction => [reaction.id, reaction]));
  const ids = [...new Set([...loads.keys(), ...supports.keys()])].sort((a, b) => a - b);
  for (const id of ids) {
    const row = document.createElement('div');
    const button = document.createElement('button');
    const text = document.createElement('span');
    const label = '(' + id % (model.nx + 1) + ', ' + Math.floor(id / (model.nx + 1)) + ')';
    button.textContent = label;
    button.onclick = () => {
      selected = id;
      probeNode(id);
      requestDraw();
    };
    const load = loads.get(id);
    const support = supports.get(id);
    const reaction = reactions.get(id);
    text.textContent = [
      support && ('锁 ' + (support.x ? 'X' : '') + (support.y ? 'Y' : '')),
      load && ('F ' + format(load.fx) + ', ' + format(load.fy) + ' N'),
      reaction && ('R ' + format(reaction.fx) + ', ' + format(reaction.fy) + ' N'),
    ].filter(Boolean).join(' · ');
    row.append(button, text);
    if (support) row.append(removeButton('删支撑', () => {
      applyModel({ ...model, supports: model.supports.filter(s => s.id !== id) }, false);
    }));
    if (load) row.append(removeButton('删载荷', () => {
      replaceLoads(caseLoads().filter(l => l.id !== id));
    }));
    rows.push(row);
  }
  $('boundary-count').textContent = model.supports.length + ' 支撑 / '
    + (caseIndex < 0 ? '请选择工况查看载荷与反力' : caseLoads().length + ' 载荷');
  $('boundaries').replaceChildren(...rows);
}

function removeButton(label, action) {
  const button = document.createElement('button');
  button.textContent = label;
  button.onclick = action;
  return button;
}

function comparison(frame) {
  if (!pinned || !frame) return '可固定任一求解结果，对比柔度、材料体积与位移。';
  const diff = (a, b) => (a >= b ? '+' : '') + ((a / b - 1) * 100).toFixed(1) + '%';
  const dv = Math.round(1000 * (frame.volume - pinned.volume)) / 10;
  return '相比' + pinned.label + ' · 柔度 ' + diff(frame.result.compliance, pinned.result.compliance)
    + ' · 材料 ' + (dv >= 0 ? '+' : '') + dv.toFixed(1) + ' 个百分点'
    + ' · 峰值位移 ' + diff(frame.result.maxDisplacement, pinned.result.maxDisplacement);
}

function selectCase(index) {
  caseIndex = index;
  selected = null;
  $('probe').hidden = true;
  if (index < 0) {
    setTool('inspect');
    if (view === 'deformed') selectView('displacement');
  }
  refresh();
}

function refreshCases(result) {
  const cases = casesOf(model);
  if (caseIndex < 0 && cases.length < 2) caseIndex = 0;
  const key = JSON.stringify([caseIndex, cases.map(({ name, weight }) => [name, weight])]);
  if (key !== caseControlsKey) {
    caseControlsKey = key;
    const options = cases.map(({ name }, index) => new Option(name, index));
    if (cases.length > 1) options.push(new Option('工况包络', -1));
    $('case-select').replaceChildren(...options);
    $('case-select').value = caseIndex;
    $('case-name').value = cases[caseIndex]?.name ?? '';
    $('case-weight').value = cases[caseIndex]?.weight ?? '';
  }
  $('case-name').disabled = $('case-weight').disabled = $('case-apply').disabled = caseIndex < 0;
  $('case-add').disabled = cases.length >= maxCases;
  $('case-copy').disabled = caseIndex < 0 || cases.length >= maxCases;
  $('case-delete').disabled = caseIndex < 0 || cases.length < 2;
  $('case-results').hidden = !result?.cases;
  $('compliance-caption').textContent = model.schema === 2 ? '加权柔度' : '柔度';
  $('chart').setAttribute('aria-label', model.schema === 2 ? '加权柔度历史曲线' : '柔度历史曲线');
  const deformed = document.querySelector('[data-view=deformed]');
  deformed.disabled = caseIndex < 0;
  deformed.title = caseIndex < 0 ? '选择具体工况查看形变' : '';
  if (!result?.cases) return;
  $('worst-case').textContent = '最大柔度 · ' + result.cases[result.worstCase].name;
  $('case-metrics').replaceChildren(...result.cases.map((fields, index) => {
    const tr = document.createElement('tr');
    const label = document.createElement('th');
    const button = document.createElement('button');
    button.textContent = button.title = fields.name;
    button.setAttribute('aria-pressed', String(index === caseIndex));
    button.onclick = () => selectCase(index);
    label.scope = 'row';
    label.append(button);
    tr.append(label);
    for (const value of [fields.weight, fields.compliance, fields.maxStress, fields.maxDisplacement]) {
      const td = document.createElement('td');
      td.textContent = format(value);
      tr.append(td);
    }
    return tr;
  }));
}

function refresh() {
  const frame = current();
  const result = frame?.result;
  refreshCases(result);
  const field = caseIndex < 0 ? result : caseField(result, caseIndex);
  if (view === 'geometry' && !frame?.density) selectView('density');
  const showGeometry = view === 'geometry';
  $('canvas-wrap').hidden = showGeometry;
  $('stage-footer').hidden = showGeometry;
  $('grid').parentElement.hidden = $('deform-motion').parentElement.hidden = showGeometry;
  geometry.sync(showGeometry, model, frame, caseLoads());
  $('title').textContent = model.name;
  $('model-meta').textContent = 'PLANE STRESS / 2D';
  $('mesh-label').textContent = model.nx + ' × ' + model.ny + ' 网格 · 材料单元 ' + model.mask.filter(Boolean).length;
  $('compliance').textContent = format(result?.compliance);
  $('volume').textContent = percent(frame?.volume ?? Number(model.mask.some(Boolean)));
  $('displacement').textContent = format(field?.maxDisplacement);
  $('stress').textContent = format(field?.maxStress);
  const context = casesOf(model).length > 1
    ? (caseIndex < 0 ? '包络' : casesOf(model)[caseIndex].name) + ' · ' : '';
  $('residual').textContent = field ? context + '自由度最大残差 ' + format(field.residual) + ' N' : '';
  $('comparison').textContent = comparison(frame);
  $('pin').disabled = !frame;
  $('history-count').textContent = frames.length ? frames.length + ' 帧' : '';
  $('frame-label').textContent = frames.length ? cursor + ' / ' + (frames.length - 1) : '—';
  $('seek').disabled = busy || frames.length < 2;
  $('seek').max = Math.max(0, frames.length - 1);
  $('seek').value = Math.max(0, cursor);
  $('back').disabled = busy || cursor <= 0;
  const editing = tool === 'shape';
  $('step').disabled = editing || busy || playing;
  $('analyze').disabled = editing || busy || playing;
  $('play').disabled = editing || (busy && !playing);
  $('restart').disabled = editing || busy || playing;
  $('undo-model').disabled = !undoModels.length;
  $('redo-model').disabled = !redoModels.length;
  const playLabel = playing ? '暂停' : (frames.length ? '继续' : '开始优化');
  $('play').textContent = playLabel;
  $('play').setAttribute('aria-label', playLabel);
  $('seed-label').hidden = params().method !== 'genetic';
  $('view-label').textContent = {
    density: frame?.density ? '物理密度 ρ' : '设计域 · 绿色为保留区',
    stress: field ? context + '单元中心 von Mises (MPa)' : '运行求解后查看应力',
    displacement: field ? context + '节点位移模长 (mm) · 单元平均色带' : '运行求解后查看位移',
    deformed: field ? context + '放大显示 · 峰值 ' + format(field.maxDisplacement) + ' mm' : '运行求解后查看形变',
  }[view];
  const thermal = view === 'stress' || view === 'displacement';
  document.querySelector('.colorbar').classList.toggle('thermal', thermal);
  $('legend-max').textContent = view === 'stress' ? format(field?.maxStress)
    : view === 'displacement' ? format(field?.maxDisplacement) : '1';
  refreshBoundaries();
  drawHistory($('chart'), frames, cursor);
  requestDraw();
}

function requestDraw() {
  if (!animation) animation = requestAnimationFrame(render);
}

function render(now) {
  animation = 0;
  if (view === 'geometry') return;
  const frame = current();
  const smooth = !reducedMotion.matches && $('deform-motion').checked;
  const blend = smooth && previous ? Math.max(0, Math.min(1, (now - blendStarted) / 210)) : 1;
  const deforming = smooth && view === 'deformed' && frame;
  const phase = deforming ? 0.55 - 0.45 * Math.cos(now / 310) : 1;
  if (tool === 'shape') {
    const preview = shapes.preview();
    const shown = preview ? { ...preview.model, mask: preview.baseMask } : model;
    drawMesh(canvas, { model: shown, blend: 1, view: 'density', grid: $('grid').checked,
      selected: null, phase: 1, loads: casesOf(shown)[caseIndex]?.loads ?? [] });
    drawShapePreview(canvas, shown, preview, shapes.draft());
  } else {
    drawMesh(canvas, { model, frame, previous, blend, view, grid: $('grid').checked, selected, phase,
      field: view === 'density' ? frame?.result : caseField(frame?.result, caseIndex), loads: caseLoads() });
  }
  if (blend === 1) previous = null;
  if (deforming || blend < 1) requestDraw();
}

function changeFrame(next) {
  previous = current();
  blendStarted = performance.now();
  cursor = next;
}

function newWorker() {
  return new Worker(new URL('./solver-worker.js', import.meta.url), { type: 'module' });
}

function bindWorker(next) {
  worker = next;
  worker.onmessage = ({ data }) => {
    busy = false;
    if (data.error) {
      pause();
      if (!frames.length) sessionKey = '';
      status(data.error, true);
    } else if (data.frame) {
      previous = current();
      blendStarted = performance.now();
      cursor = data.frame.index;
      if (cursor === 0 && !pinned) {
        pinned = { label: '第 0 帧', result: data.frame.result, volume: data.frame.volume };
      }
      frames.splice(cursor, frames.length, data.frame);
      status('第 ' + cursor + ' 轮 · 最大密度更新 ' + format(data.frame.change));
      if (playing) timer = setTimeout(() => advance(), 245);
    } else {
      linear = { result: data.result, volume: 1 };
      pinned ??= { label: '实体分析', ...linear };
      setView('stress');
      status('有限元求解完成。');
    }
    refresh();
  };
  worker.onerror = () => {
    discardResults();
    status('求解线程启动失败。请通过本地 HTTP 服务打开应用。', true);
    refresh();
  };
}

function send(action, data) {
  if (!worker) bindWorker(newWorker());
  busy = true;
  worker.postMessage({ action, ...data });
  refresh();
}

function start(run) {
  if (busy) return;
  const parameters = params();
  if (!validLimit()) {
    status('迭代上限必须为 1–200 的整数。', true);
    return;
  }
  if (!optimizationInputs.every(id => $(id).checkValidity()) ||
      !Object.values(parameters).every(value => typeof value === 'string' || Number.isFinite(value))) {
    status('请填写有效的优化参数。', true);
    return;
  }
  pause();
  playing = run;
  cursor = -1;
  frames = [];
  sessionKey = JSON.stringify(parameters);
  runParams = parameters;
  setView('density');
  status('求解初始密度场…');
  send('begin', { model, params: parameters });
}

function validLimit() {
  const limit = numeric('limit');
  return Number.isInteger(limit) && limit >= 1 && limit <= 200;
}

function advance() {
  if (busy) return;
  if (!frames.length) {
    start(playing);
    return;
  }
  if (JSON.stringify(params()) !== sessionKey || !validLimit()) {
    pause();
    status('算法参数已变更，请重新优化。迭代上限须为 1–200。', true);
    refresh();
    return;
  }
  if (cursor >= numeric('limit')) {
    pause();
    status('已达到迭代上限。可增加上限或回退后继续。');
    refresh();
    return;
  }
  status('正在求解第 ' + (cursor + 1) + ' 轮…');
  send('step', { from: cursor });
}

function setTool(next) {
  tool = next;
  if (next === 'shape') pause();
  if (next === 'load' && caseIndex < 0) selectCase(0);
  document.querySelectorAll('[data-tool]').forEach(button =>
    button.setAttribute('aria-pressed', String(button.dataset.tool === tool)));
  $('tool-help').textContent = toolHelp[tool];
  $('brush-params').hidden = !['solid', 'void', 'keep'].includes(tool);
  $('support-params').hidden = tool !== 'support';
  $('load-params').hidden = tool !== 'load';
  canvas.style.cursor = tool === 'inspect' ? 'default' : 'crosshair';
  shapes.show(tool === 'shape');
  if (tool !== 'inspect') setView('density');
  else refresh();
}

function selectView(next) {
  view = next;
  document.querySelectorAll('[data-view]').forEach(button =>
    button.setAttribute('aria-pressed', String(button.dataset.view === view)));
}

function setView(next) {
  if (next === 'geometry') pause();
  selectView(next);
  if (next !== 'density' && tool !== 'inspect') setTool('inspect');
  refresh();
}

function probeNode(id) {
  const x = id % (model.nx + 1);
  const y = Math.floor(id / (model.nx + 1));
  const support = model.supports.find(s => s.id === id);
  const load = caseLoads().find(l => l.id === id);
  const field = caseField(current()?.result, caseIndex);
  const u = field?.displacement;
  $('probe').textContent = '节点 (' + x + ', ' + y + ')'
    + (support ? ' · 锁 ' + (support.x ? 'X' : '') + (support.y ? 'Y' : '') : '')
    + (load ? ' · F = (' + format(load.fx) + ', ' + format(load.fy) + ') N' : '')
    + (u ? ' · U = (' + format(u[2 * id]) + ', ' + format(u[2 * id + 1]) + ') mm'
      : field ? ' · |U| 包络 ' + format(nodeMagnitude(field, id)) + ' mm' : '');
  $('probe').hidden = false;
}

function coordinates(event) {
  const rect = canvas.getBoundingClientRect();
  const p = placement(canvas, model);
  return [(event.clientX - rect.left - p.left) / p.dx,
    model.ny - (event.clientY - rect.top - p.top) / p.dy];
}

function paint(a, b) {
  const radius = Math.min(8, Math.max(0, Math.round(numeric('brush') || 0)));
  const { nx, ny } = model;
  const kind = { solid: 1, void: 0, keep: 2 }[tool];
  const clampX = x => Math.max(-1, Math.min(nx, Math.floor(x)));
  const clampY = y => Math.max(-1, Math.min(ny, Math.floor(y)));
  const start = [clampX(a[0]), clampY(a[1])];
  const end = [clampX(b[0]), clampY(b[1])];
  const length = Math.max(1, Math.abs(end[0] - start[0]), Math.abs(end[1] - start[1]));
  let changed = false;
  const mask = [...model.mask];
  for (let i = 0; i <= length; i++) {
    const cx = Math.round(start[0] + i / length * (end[0] - start[0]));
    const cy = Math.round(start[1] + i / length * (end[1] - start[1]));
    for (let y = Math.max(0, cy - radius); y <= Math.min(ny - 1, cy + radius); y++) {
      for (let x = Math.max(0, cx - radius); x <= Math.min(nx - 1, cx + radius); x++) {
        if ((x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2 && mask[y * nx + x] !== kind) {
          mask[y * nx + x] = kind;
          changed = true;
        }
      }
    }
  }
  if (changed) {
    if (!brushRecorded) rememberModel();
    brushRecorded = true;
    discardResults();
    model = { ...model, mask };
    selected = null;
    status('设计域已修改。');
    refresh();
  }
}

function editNode(id) {
  selected = id;
  if (tool === 'support') {
    const axes = $('axes').value;
    const supports = model.supports.filter(s => s.id !== id);
    if (axes) supports.push({ id, x: axes.includes('x'), y: axes.includes('y') });
    applyModel({ ...model, supports }, false);
  } else if (tool === 'load') {
    const fx = numeric('fx');
    const fy = numeric('fy');
    if (!Number.isFinite(fx) || !Number.isFinite(fy)) throw new Error('请填写 Fx 和 Fy。');
    const loads = caseLoads().filter(l => l.id !== id);
    if (fx || fy) loads.push({ id, fx, fy });
    replaceLoads(loads);
  }
  probeNode(id);
  requestDraw();
}

function replaceLoads(loads) {
  if (model.schema === 1) {
    applyModel({ ...model, loads }, false);
    return;
  }
  const cases = casesOf(model).map((item, index) => index === caseIndex ? { ...item, loads } : item);
  applyModel(withCases(model, cases), false);
}

canvas.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  const [x, y] = coordinates(event);
  if (tool === 'shape') {
    if (x < -1e-8 || y < -1e-8 || x > model.nx + 1e-8 || y > model.ny + 1e-8) return;
    if (shapes.canvasStart([x * model.width / model.nx, y * model.height / model.ny])) {
      canvas.setPointerCapture(event.pointerId);
    }
    return;
  }
  if (['solid', 'void', 'keep'].includes(tool)) {
    if (x < 0 || y < 0 || x >= model.nx || y >= model.ny) return;
    canvas.setPointerCapture(event.pointerId);
    brushRecorded = false;
    brushPoint = [x, y];
    paint(brushPoint, brushPoint);
    return;
  }
  const i = Math.round(x);
  const j = Math.round(y);
  if (i < 0 || j < 0 || i > model.nx || j > model.ny) return;
  try { editNode(node(i, j, model.nx)); } catch (error) { report(error); }
});
canvas.addEventListener('pointermove', event => {
  const p = coordinates(event);
  if (tool === 'shape') {
    shapes.canvasMove([p[0] * model.width / model.nx, p[1] * model.height / model.ny]);
    return;
  }
  if (brushPoint) {
    paint(brushPoint, p);
    brushPoint = p;
    return;
  }
  if (tool !== 'inspect') return;
  const [x, y] = p.map(Math.floor);
  if (x < 0 || y < 0 || x >= model.nx || y >= model.ny) {
    $('probe').hidden = true;
    return;
  }
  const cell = y * model.nx + x;
  const frame = current();
  const field = caseField(frame?.result, caseIndex);
  $('probe').textContent = '单元 (' + x + ', ' + y + ')'
    + (model.mask[cell] ? ' · ρ ' + format(frame?.density?.[cell] ?? 1) : ' · 空区')
    + (field && model.mask[cell] ? ' · σvM ' + format(field.stress[cell]) + ' MPa' : '');
  $('probe').hidden = false;
});
for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  canvas.addEventListener(event, () => {
    brushPoint = null;
    brushRecorded = false;
    shapes.endDrag();
  });
}
canvas.addEventListener('pointerleave', () => { $('probe').hidden = true; });

function download(name, type, contents) {
  const anchor = document.createElement('a');
  const url = URL.createObjectURL(new Blob([contents], { type }));
  anchor.download = name;
  anchor.href = url;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function serializeResult({ stress, displacement, energy, cases, ...metrics }) {
  return cases ? { ...metrics, cases: cases.map(serializeResult) }
    : { ...metrics, stress: Array.from(stress), displacement: Array.from(displacement) };
}

function serialize(frame) {
  return { ...frame, density: frame.density ? Array.from(frame.density) : undefined,
    result: serializeResult(frame.result) };
}

function exportFile(kind) {
  const frame = current();
  if (kind === 'model') download('topomeld-model.json', 'application/json', JSON.stringify(model, null, 2));
  if (kind === 'shape' || kind === 'svg') {
    if (!model.mask.some(Boolean)) throw new Error('模型没有可导出的材料。');
    const outline = thresholdGeometry(model, new Float64Array(model.mask.length), 0);
    if (kind === 'svg') download('topomeld-material.svg', 'image/svg+xml', geometrySvg(outline));
    else download('topomeld-material-geometry.json', 'application/json', JSON.stringify(geometryDocument(outline), null, 2));
  }
  if (kind === 'run') {
    if (!frame) throw new Error('请先求解，再导出结果。');
    const history = frames.map(({ index, change, volume, density, result }) => ({
      index, change, volume, compliance: result.compliance, maxStress: result.maxStress,
      maxDisplacement: result.maxDisplacement, density: Array.from(density),
      cases: result.cases?.map(({ name, weight, compliance, maxStress, maxDisplacement }) =>
        ({ name, weight, compliance, maxStress, maxDisplacement })),
    }));
    download('topomeld-results.json', 'application/json',
      JSON.stringify({ model, params: runParams, cursor, result: serialize(frame), history }));
  }
  if (kind === 'csv') {
    if (!frames.length) throw new Error('请先运行优化，再导出历史。');
    const rows = frames.map(f => [f.index, f.result.compliance, f.volume,
      f.result.maxDisplacement, f.result.maxStress, f.change].join(','));
    const label = model.schema === 2 ? 'weighted_compliance_N_mm' : 'compliance_N_mm';
    download('topomeld-history.csv', 'text/csv',
      ['iteration,' + label + ',volume_fraction,max_displacement_mm,max_stress_MPa,max_density_change', ...rows].join('\n') + '\n');
  }
  if (kind === 'image') canvas.toBlob(blob => {
    if (blob) download('topomeld-viewport.png', 'image/png', blob);
  });
  if (kind) status('已发起下载。');
}

function guarded(action) {
  return async event => {
    try { await action(event); } catch (error) { report(error); }
  };
}

function archiveWorkspace() {
  return JSON.stringify(validateWorkspace({
    schema: workspaceSchema, engine: workspaceEngine, model, settings: params(),
    limit: numeric('limit'), view, linear: Boolean(linear), cursor, caseIndex,
    display: { grid: $('grid').checked, animation: $('deform-motion').checked,
      threshold: numeric('geometry-threshold'), pads: $('geometry-pads').checked },
    run: frames.length ? { params: runParams, checkpoints: frames.map(frame => frame.result.compliance) } : null,
    reference: pinned ? { label: pinned.label, volume: pinned.volume, compliance: pinned.result.compliance,
      maxDisplacement: pinned.result.maxDisplacement } : null,
  }));
}

function restoreWorkspace(text) {
  const archive = decodeWorkspace(text);
  if (!window.confirm('恢复「' + archive.model.name + '」将替换本标签页的工作区。确定恢复？')) {
    status('已取消恢复。');
    return;
  }
  const dialog = $('workspace-progress');
  const progress = $('workspace-progress-text');
  const candidate = newWorker();
  const finish = () => {
    dialog.onclose = null;
    dialog.close();
  };
  const fail = message => {
    candidate.terminate();
    finish();
    status(message, true);
  };
  dialog.onclose = () => {
    // A queued close from a rejected archive can arrive after a new restore starts.
    if (dialog.open) return;
    candidate.terminate();
    status('已取消恢复。');
  };
  candidate.onerror = () => fail('恢复线程启动失败。');
  candidate.onmessage = ({ data }) => {
    if (!dialog.open) return;
    if (data.error) {
      fail(data.error);
      return;
    }
    if (data.progress) {
      progress.textContent = '已重建 ' + data.progress.done + ' / ' + data.progress.total + ' 帧…';
      return;
    }
    discardResults();
    undoModels.length = redoModels.length = 0;
    bindWorker(candidate);
    model = archive.model;
    caseIndex = archive.caseIndex;
    selected = null;
    linear = data.restored.solid ? { result: data.restored.solid, volume: 1 } : null;
    frames = data.restored.frames;
    cursor = archive.cursor;
    runParams = archive.run?.params ?? null;
    sessionKey = runParams ? JSON.stringify(runParams) : '';
    if (archive.reference) {
      const { label, volume, compliance, maxDisplacement } = archive.reference;
      pinned = { label, volume, result: { compliance, maxDisplacement } };
    }
    $('method').value = archive.settings.method;
    $('volume-param').value = archive.settings.volume * 100;
    $('radius').value = archive.settings.radius;
    $('penalty').value = archive.settings.penalty;
    $('seed').value = archive.settings.seed;
    $('limit').value = archive.limit;
    $('grid').checked = archive.display.grid;
    $('deform-motion').checked = archive.display.animation;
    $('geometry-threshold').value = archive.display.threshold;
    $('geometry-pads').checked = archive.display.pads;
    syncFields();
    setTool('inspect');
    setView(archive.view);
    finish();
    status('工作区已恢复 · ' + frames.length + ' 帧。');
  };
  progress.textContent = '正在验证并重建求解状态…';
  dialog.showModal();
  candidate.postMessage({ action: 'restore', workspace: archive });
}

$('load-preset').onclick = () => applyModel(preset($('preset').value), true, 0);
$('undo-model').onclick = () => moveModelHistory(undoModels, redoModels, '已撤销模型编辑。');
$('redo-model').onclick = () => moveModelHistory(redoModels, undoModels, '已重做模型编辑。');
$('case-select').onchange = () => selectCase(Number($('case-select').value));
$('case-apply').onclick = guarded(() => {
  const cases = casesOf(model).map((item, index) => index === caseIndex ? {
    ...item, name: $('case-name').value, weight: numeric('case-weight'),
  } : item);
  applyModel(withCases(model, cases));
});
function addCase(copy) {
  const cases = casesOf(model);
  if (cases.length >= maxCases) return;
  const base = copy ? cases[caseIndex] : { weight: 1, loads: [] };
  const title = copy ? base.name.slice(0, 48) + ' · 副本' : '工况';
  let serial = copy ? 1 : cases.length + 1;
  const name = () => title + (copy && serial === 1 ? '' : ' ' + serial);
  while (cases.some(item => item.name === name())) serial++;
  applyModel(withCases(model, [...cases, { ...base, name: name() }]), true, cases.length);
}
$('case-add').onclick = () => addCase(false);
$('case-copy').onclick = () => addCase(true);
$('case-delete').onclick = () => {
  const cases = casesOf(model);
  if (cases.length < 2 || caseIndex < 0) return;
  if (!window.confirm('删除工况「' + cases[caseIndex].name + '」及其载荷？')) return;
  applyModel(withCases(model, cases.filter((_, index) => index !== caseIndex)),
    true, Math.min(caseIndex, cases.length - 2));
};
$('apply-model').onclick = guarded(() => {
  const input = Object.fromEntries(fields.map(id => [id, numeric(id)]));
  const { nx, ny, ...properties } = input;
  if (!Number.isInteger(nx) || !Number.isInteger(ny) || nx < 2 || nx > 96 || ny < 2 || ny > 64) {
    throw new Error('请输入有效网格尺寸。');
  }
  const base = { ...model, ...properties, name: $('name').value };
  applyModel(nx === model.nx && ny === model.ny ? base : remesh(base, nx, ny));
});
$('name').onchange = () => {
  const name = $('name').value.trim().slice(0, 80) || '新建模型';
  if (name !== model.name) {
    rememberModel();
    model = { ...model, name };
  }
  $('name').value = model.name;
  refresh();
};
$('tools').onclick = event => {
  if (event.target.dataset.tool) setTool(event.target.dataset.tool);
};
$('views').onclick = event => {
  if (event.target.dataset.view) setView(event.target.dataset.view);
};
$('analyze').onclick = () => {
  discardResults();
  status('正在计算刚度矩阵和节点位移…');
  send('analyze', { model });
};
$('restart').onclick = () => start(true);
$('step').onclick = () => advance();
$('play').onclick = () => {
  if (playing) {
    pause();
    status(busy ? '暂停，并等待当前迭代结束。' : '已暂停。');
    refresh();
  } else {
    playing = true;
    advance();
  }
};
$('seek').oninput = () => {
  pause();
  changeFrame(numeric('seek'));
  status('查看第 ' + cursor + ' 帧。继续求解将从此帧重建后续历史。');
  refresh();
};
$('back').onclick = () => {
  if (cursor > 0) {
    $('seek').value = cursor - 1;
    $('seek').oninput();
  }
};
for (const id of optimizationInputs) {
  $(id).onchange = () => {
    if (frames.length || busy) {
      pause();
      status('参数已修改。使用「按当前参数重新优化」应用。');
    }
    refresh();
  };
}
$('grid').onchange = requestDraw;
$('deform-motion').onchange = requestDraw;
reducedMotion.addEventListener('change', requestDraw);
$('pin').onclick = () => {
  pinned = { ...current(), label: cursor < 0 ? '实体分析' : '第 ' + cursor + ' 帧' };
  refresh();
};
$('open').onclick = () => $('file').click();
$('file').onchange = guarded(async () => {
  const [file] = $('file').files;
  $('file').value = '';
  if (!file) return;
  if (file.size > 64 * 1024 * 1024) throw new Error('JSON 文件超过 64 MB。');
  const text = await file.text();
  const value = JSON.parse(text);
  if (typeof value?.schema === 'string' && value.schema.startsWith('topomeld.workspace.')) {
    restoreWorkspace(text);
    return;
  }
  if (value?.schema === 'topomeld.geometry.v1') {
    shapes.startImport(text);
    setTool('shape');
    return;
  }
  applyModel(value?.model ?? value, true, 0);
});
$('geometry-file').onchange = guarded(async () => {
  const [file] = $('geometry-file').files;
  $('geometry-file').value = '';
  if (!file) return;
  shapes.clearImport();
  if (file.size > geometryMaxBytes) throw new Error('几何文件超过 2 MiB。');
  shapes.startImport(await file.text());
  setTool('shape');
});
$('save').onclick = guarded(() => {
  localStorage.setItem('topomeld-model-v1', JSON.stringify(model));
  status('模型已保存到此浏览器。');
});
$('restore').onclick = guarded(() => {
  const saved = localStorage.getItem('topomeld-model-v1');
  if (!saved) throw new Error('此浏览器还没有保存的模型。');
  applyModel(JSON.parse(saved), true, 0);
});
$('workspace').onchange = guarded(() => {
  const action = $('workspace').value;
  $('workspace').value = '';
  if (action === 'import') $('workspace-file').click();
  if (action === 'export') {
    download('topomeld-workspace.json', 'application/json', archiveWorkspace());
    status('已发起工作区下载。');
  }
  if (action === 'save') {
    localStorage.setItem(workspaceSlot, archiveWorkspace());
    status('完整工作区已保存到此浏览器。');
  }
  if (action === 'restore') {
    const saved = localStorage.getItem(workspaceSlot);
    if (!saved) throw new Error('此浏览器还没有工作区存档。');
    restoreWorkspace(saved);
  }
});
$('workspace-file').onchange = guarded(async () => {
  const [file] = $('workspace-file').files;
  $('workspace-file').value = '';
  if (!file) return;
  if (file.size > workspaceMaxBytes) throw new Error('工作区存档超过 2 MiB。');
  restoreWorkspace(await file.text());
});
$('export').onchange = guarded(() => {
  const kind = $('export').value;
  $('export').value = '';
  exportFile(kind);
});

new ResizeObserver(() => {
  requestDraw();
  drawHistory($('chart'), frames, cursor);
}).observe($('canvas-wrap'));
fetch('/package.json').then(response => response.json()).then(meta => {
  $('version').textContent = 'TopoMeld ' + meta.version;
}).catch(() => {});
let landingStatus = '编辑模型，或直接运行有限元与优化。';
const modelPrefix = '#model=';
const modelTransfer = /^#entity=(topomeld-transfer-[a-f\d-]+)$/.exec(location.hash);
if (location.hash.startsWith(modelPrefix) || modelTransfer) {
  try {
    if (location.hash.length > 100000) throw new Error('模型链接过长。');
    const text = modelTransfer ? localStorage.getItem(modelTransfer[1])
      : decodeURIComponent(location.hash.slice(modelPrefix.length));
    if (modelTransfer) localStorage.removeItem(modelTransfer[1]);
    model = validateModel(JSON.parse(text));
    landingStatus = '已打开阈值实体。可继续编辑或运行有限元。';
  } catch {
    landingStatus = '无法从链接读取模型，已载入悬臂梁。';
  }
  history.replaceState(null, '', location.pathname + location.search);
}
syncFields();
status(landingStatus);
refresh();
