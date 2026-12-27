import { barLength, materialVolume, sizingBounds, trussLimits, trussPreset, validateTruss } from './truss-model.js';
import { defaultCamera, drawTruss, hitTruss } from './truss-view.js';
import { readSizingTransfer, sizingPanel } from './truss-sizing-panel.js';

const $ = id => document.getElementById(id);
const axes = ['x', 'y', 'z'];
const canvas = $('truss-canvas');
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const slot = 'topomeld-truss-v1';

let model = trussPreset();
let selectedNode = 9;
let selectedMember = null;
let result;
let reference;
let worker;
let camera = { ...defaultCamera };
let drag;
let scene;
let renderId = 0;

const currentNode = () => model.nodes.find(node => node.id === selectedNode);
const currentMember = () => model.members.find(member => member.id === selectedMember);
const num = id => $(id).valueAsNumber;
const sizing = sizingPanel({ getModel: () => model, format, onUpdate: refresh });
const visibleResult = () => sizing.displayed()?.frame.result ?? result;

function format(value) {
  if (!Number.isFinite(value)) return '—';
  if (value === 0) return '0';
  if (Math.abs(value) < 0.001) return value.toExponential(2);
  if (Math.abs(value) > 99999) return Math.round(value).toLocaleString('en-US');
  return Number(value.toPrecision(4)).toString();
}

function vector(value) {
  return value ? '(' + value.map(format).join(', ') + ')' : '—';
}

function status(label, error = false) {
  $('truss-status').textContent = label;
  $('truss-status').classList.toggle('error', error);
}

function guarded(action) {
  return async event => {
    try { await action(event); } catch (error) { status(error.message, true); }
  };
}

function nextId(items) {
  const used = new Set(items.map(item => item.id));
  let id = 1;
  while (used.has(id)) id++;
  return id;
}

function fillNode() {
  const node = currentNode();
  $('node-select').value = node?.id ?? '';
  axes.forEach((axis, i) => {
    $('node-' + axis).value = node?.position[i] ?? 0;
    $('fixed-' + axis).checked = node?.fixed[i] ?? false;
    $('load-' + axis).value = node?.load[i] ?? 0;
  });
  $('node-apply').textContent = node ? '更新节点' : '添加节点';
  $('node-delete').disabled = !node;
}

function fillMember() {
  const member = currentMember();
  $('member-select').value = member?.id ?? '';
  $('member-a').value = member?.a ?? model.nodes[0]?.id ?? '';
  $('member-b').value = member?.b ?? model.nodes[1]?.id ?? '';
  $('member-area').value = member?.area ?? 600;
  $('member-young').value = member?.young ?? 200000;
  $('member-min').value = member?.sizing?.min ?? '';
  $('member-max').value = member?.sizing?.max ?? '';
  $('member-locked').checked = member?.sizing?.locked ?? false;
  $('member-apply').textContent = member ? '更新杆件' : '添加杆件';
  $('member-apply').disabled = model.nodes.length < 2;
  $('member-delete').disabled = !member;
}

function fillChoices() {
  const nodes = () => model.nodes.map(({ id, position }) => new Option('#' + id + ' · ' + vector(position), id));
  $('node-select').replaceChildren(new Option('新建节点', ''), ...nodes());
  $('member-a').replaceChildren(new Option('选择节点', ''), ...nodes());
  $('member-b').replaceChildren(new Option('选择节点', ''), ...nodes());
  $('member-select').replaceChildren(new Option('新建杆件', ''), ...model.members.map(({ id, a, b }) =>
    new Option('#' + id + ' · ' + a + ' → ' + b, id)));
  $('coordinate-rows').replaceChildren(...model.nodes.map(({ id, position }) => {
    const row = document.createElement('tr');
    const heading = document.createElement('th');
    const button = document.createElement('button');
    heading.scope = 'row';
    button.textContent = '#' + id;
    button.onclick = () => selectNode(id);
    heading.append(button);
    row.append(heading);
    for (const value of position) {
      const data = document.createElement('td');
      data.textContent = format(value);
      row.append(data);
    }
    return row;
  }));
  fillNode();
  fillMember();
}

function refresh() {
  const preview = sizing.displayed();
  const shown = preview?.frame.result ?? result;
  $('truss-result-heading').textContent = preview ? '截面第 ' + preview.frame.index + ' 帧结果' : '求解结果';
  $('truss-title').textContent = model.name;
  $('node-count').textContent = model.nodes.length + ' NODES';
  $('member-count').textContent = model.members.length + ' BARS';
  $('truss-solve').disabled = Boolean(worker);
  const volume = shown?.volume ?? materialVolume(model);
  $('truss-volume').textContent = format(volume);
  $('truss-max-displacement').textContent = format(shown?.maxDisplacement);
  $('truss-max-tension').textContent = shown ? format(Math.max(0, ...shown.bars.map(item => item.force))) : '—';
  $('truss-max-compression').textContent = shown ? format(Math.max(0, ...shown.bars.map(item => -item.force))) : '—';
  $('truss-residual').textContent = shown ? '自由度最大残差 ' + format(shown.residual) + ' N' : '';
  $('volume-reference').disabled = volume <= 0;
  const delta = reference ? (volume / reference - 1) * 100 : 0;
  $('truss-compare').textContent = reference
    ? '相对参照 ' + (delta >= 0 ? '+' : '') + delta.toFixed(1) + '%'
    : '可保存参照后比较截面修改前后的体积。';

  const node = shown?.nodes.find(item => item.id === selectedNode);
  const bar = shown?.bars.find(item => item.id === selectedMember);
  const member = currentMember();
  const a = member && model.nodes.find(item => item.id === member.a);
  const b = member && model.nodes.find(item => item.id === member.b);
  $('node-result-title').textContent = selectedNode ? '节点 #' + selectedNode + ' · XYZ' : '节点结果';
  $('node-displacement').textContent = vector(node?.displacement);
  $('node-reaction').textContent = vector(node?.reaction);
  $('member-result-title').textContent = selectedMember ? '杆件 #' + selectedMember + ' · ' + member.a + ' → ' + member.b
    : '杆件结果';
  $('member-length').textContent = format(a && b ? barLength(a, b) : undefined);
  const areas = preview?.frame.areas;
  $('member-shown-area').textContent = format(member ? (areas?.[model.members.indexOf(member)] ?? member.area) : undefined);
  $('member-force').textContent = format(bar?.force);
  $('member-stress').textContent = format(bar?.stress);
  $('member-extension').textContent = format(bar?.extension);
  legend();
  requestDraw();
}

function legend() {
  const shown = visibleResult();
  const color = $('truss-color').value;
  $('truss-scale').hidden = !shown || color === 'plain';
  if (!shown || color === 'plain') return;
  const key = color === 'stress' ? 'stress' : 'force';
  const max = Math.max(0, ...shown.bars.map(item => Math.abs(item[key])));
  const units = color === 'stress' ? ' MPa' : ' N';
  $('compression').textContent = format(-max) + units;
  $('tension').textContent = format(max) + units;
}

function requestDraw() {
  if (!renderId) renderId = requestAnimationFrame(draw);
}

function draw(time) {
  renderId = 0;
  const preview = sizing.displayed();
  const shown = preview?.frame.result ?? result;
  const deformed = $('show-deformed').checked && Boolean(shown?.maxDisplacement);
  const animate = deformed && $('show-motion').checked && !reduceMotion.matches;
  const blend = preview && !reduceMotion.matches ? Math.max(0, Math.min(1, (time - preview.since) / 210)) : 1;
  const areas = preview?.frame.areas.map((area, i) => {
    const previous = preview.previous?.areas[i] ?? area;
    return previous + (area - previous) * blend;
  });
  scene = drawTruss(canvas, model, shown, camera, {
    deformed, phase: animate ? 0.55 - 0.45 * Math.cos(time / 350) : 1,
    color: $('truss-color').value, labels: $('show-labels').checked, reactions: $('show-reactions').checked,
    selectedNode, selectedMember, areas, areaScale: preview?.areaScale,
  });
  const frameLabel = preview ? '截面第 ' + preview.frame.index + ' 帧 · ' : '';
  $('truss-motion-label').textContent = deformed
    ? frameLabel + '形变放大 ×' + format(scene.magnification) + ' · 虚线为原结构'
    : frameLabel + (preview ? '杆宽按截面积平方根显示' : '拖动旋转 · 滚轮缩放 · 点击选择');
  if (animate || blend < 1) requestDraw();
}

function selectNode(id) {
  selectedNode = id;
  fillNode();
  refresh();
}

function selectMember(id) {
  selectedMember = id;
  fillMember();
  refresh();
}

function edit(next, label, selected = {}) {
  model = validateTruss(next);
  worker?.terminate();
  worker = null;
  result = null;
  if ('node' in selected) selectedNode = selected.node;
  if ('member' in selected) selectedMember = selected.member;
  if (!currentNode()) selectedNode = null;
  if (!currentMember()) selectedMember = null;
  $('truss-name').value = model.name;
  fillChoices();
  sizing.reset(selected.defaultBudget);
  status(label);
  refresh();
}

function replace(next, label) {
  const valid = validateTruss(next);
  edit(valid, label, {
    node: valid.nodes.find(item => item.load.some(Boolean))?.id ?? valid.nodes[0]?.id, member: null, defaultBudget: true,
  });
  reference = null;
  camera = { ...defaultCamera };
  $('show-deformed').checked = false;
  refresh();
}

function solve() {
  const job = new Worker(new URL('./truss-worker.js', import.meta.url), { type: 'module' });
  worker = job;
  status('正在组装空间刚度矩阵并求解…');
  refresh();
  const complete = ({ error, result: solved }) => {
    if (worker !== job) return;
    job.terminate();
    worker = null;
    result = solved;
    status(error || '求解完成 · 正为拉力，负为压力。', Boolean(error));
    refresh();
  };
  job.onmessage = ({ data }) => complete(data);
  job.onerror = () => complete({ error: '求解线程无法启动。请通过本地 HTTP 入口访问。' });
  job.postMessage(model);
}

$('node-select').onchange = () => selectNode(Number($('node-select').value) || null);
$('node-new').onclick = () => {
  selectNode(null);
  $('node-x').focus();
};
$('node-apply').onclick = guarded(() => {
  const id = selectedNode ?? nextId(model.nodes);
  const candidate = { id, position: axes.map(axis => num('node-' + axis)),
    fixed: axes.map(axis => $('fixed-' + axis).checked), load: axes.map(axis => num('load-' + axis)) };
  const nodes = selectedNode ? model.nodes.map(item => item.id === id ? candidate : item) : [...model.nodes, candidate];
  edit({ ...model, nodes }, '节点 #' + id + ' 已写入。', { node: id });
});
$('node-delete').onclick = guarded(() => {
  if (!selectedNode) return;
  const filter = member => member.a !== selectedNode && member.b !== selectedNode;
  const members = model.members.filter(filter);
  const attached = model.members.length - members.length;
  if (attached && !window.confirm('删除节点 #' + selectedNode + '，并移除相连的 ' + attached + ' 根杆件？')) return;
  edit({ ...model, nodes: model.nodes.filter(node => node.id !== selectedNode), members },
    '节点已删除。', { node: null });
});
$('member-select').onchange = () => selectMember(Number($('member-select').value) || null);
$('member-new').onclick = () => {
  selectMember(null);
  $('member-a').focus();
};
$('member-apply').onclick = guarded(() => {
  const id = selectedMember ?? nextId(model.members);
  const candidate = { id, a: Number($('member-a').value), b: Number($('member-b').value),
    area: num('member-area'), young: num('member-young') };
  if ($('member-locked').checked || $('member-min').value || $('member-max').value) {
    const bounds = sizingBounds(candidate);
    candidate.sizing = { min: $('member-min').value ? num('member-min') : bounds.min,
      max: $('member-max').value ? num('member-max') : bounds.max, locked: $('member-locked').checked };
  }
  const members = selectedMember ? model.members.map(item => item.id === id ? candidate : item)
    : [...model.members, candidate];
  edit({ ...model, members }, '杆件 #' + id + ' 已写入。', { member: id });
});
$('member-delete').onclick = guarded(() => {
  if (!selectedMember) return;
  edit({ ...model, members: model.members.filter(item => item.id !== selectedMember) },
    '杆件已删除。', { member: null });
});
$('truss-name').onchange = () => {
  model = { ...model, name: $('truss-name').value.trim() || '新建桁架' };
  $('truss-name').value = model.name;
  refresh();
};
$('truss-load-preset').onclick = () => replace(trussPreset($('truss-preset').value), '模板已载入，可编辑节点和杆件。');
$('truss-solve').onclick = guarded(solve);
$('volume-reference').onclick = () => {
  reference = visibleResult()?.volume ?? materialVolume(model);
  refresh();
};

function readModel(text) {
  if (new TextEncoder().encode(text).length > trussLimits.bytes) throw new Error('桁架 JSON 超过 512 KiB。');
  let value;
  try { value = JSON.parse(text); } catch { throw new Error('桁架 JSON 无法解析。'); }
  const next = validateTruss(value);
  if ((model.nodes.length || model.members.length) && !window.confirm('载入「' + next.name + '」将替换本标签页的模型。继续？')) {
    status('已取消载入。');
    return;
  }
  replace(next, '桁架模型已载入，可重新求解。');
}

$('truss-open').onclick = () => $('truss-file').click();
$('truss-file').onchange = guarded(async () => {
  const [file] = $('truss-file').files;
  $('truss-file').value = '';
  if (!file) return;
  if (file.size > trussLimits.bytes) throw new Error('桁架 JSON 超过 512 KiB。');
  readModel(await file.text());
});
$('truss-save').onclick = guarded(() => {
  localStorage.setItem(slot, JSON.stringify(model));
  status('桁架模型已保存到此浏览器。');
});
$('truss-restore').onclick = guarded(() => {
  const text = localStorage.getItem(slot);
  if (!text) throw new Error('此浏览器尚无桁架存档。');
  readModel(text);
});
$('truss-export').onclick = () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(model, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'topomeld-truss.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  status('已发起桁架 JSON 下载。');
};

function orbit(x, y) {
  camera.yaw += x * 0.008;
  camera.pitch = Math.max(-1.42, Math.min(1.42, camera.pitch + y * 0.008));
  requestDraw();
}
function zoom(factor) {
  camera.zoom = Math.max(0.35, Math.min(5, camera.zoom * factor));
  requestDraw();
}

canvas.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  drag = { x: event.clientX, y: event.clientY, startX: event.clientX, startY: event.clientY, moved: false };
  canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener('pointermove', event => {
  if (!drag) return;
  if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) >= 4) drag.moved = true;
  if (drag.moved) {
    orbit(event.clientX - drag.x, event.clientY - drag.y);
    drag.x = event.clientX;
    drag.y = event.clientY;
  }
});
canvas.addEventListener('pointerup', event => {
  if (drag && !drag.moved) {
    const box = canvas.getBoundingClientRect();
    const picked = hitTruss(scene, event.clientX - box.left, event.clientY - box.top);
    if (picked?.type === 'node') selectNode(picked.id);
    if (picked?.type === 'member') selectMember(picked.id);
  }
  drag = null;
});
for (const type of ['pointercancel', 'lostpointercapture']) canvas.addEventListener(type, () => { drag = null; });
canvas.addEventListener('wheel', event => {
  event.preventDefault();
  zoom(Math.exp(-Math.max(-120, Math.min(120, event.deltaY)) * 0.003));
}, { passive: false });
canvas.addEventListener('keydown', event => {
  const rotations = { ArrowLeft: [-15, 0], ArrowRight: [15, 0], ArrowUp: [0, -15], ArrowDown: [0, 15] };
  if (event.key in rotations) orbit(...rotations[event.key]);
  else if (event.key === '=' || event.key === '+') zoom(1.15);
  else if (event.key === '-') zoom(1 / 1.15);
  else return;
  event.preventDefault();
});
$('zoom-in').onclick = () => zoom(1.2);
$('zoom-out').onclick = () => zoom(1 / 1.2);
$('camera-reset').onclick = () => { camera = { ...defaultCamera }; requestDraw(); };
$('truss-color').onchange = () => { legend(); requestDraw(); };
for (const id of ['show-deformed', 'show-motion', 'show-labels', 'show-reactions']) $(id).onchange = requestDraw;
reduceMotion.addEventListener('change', requestDraw);
new ResizeObserver(requestDraw).observe(canvas);

let opening = '空间桥架已载入。';
let openingError;
if (location.hash.startsWith('#sizing=')) {
  try {
    model = validateTruss(readSizingTransfer(location.hash));
    opening = '已应用独立截面帧。';
  } catch (error) {
    openingError = error.message;
  }
  history.replaceState(null, '', location.pathname + location.search);
}
replace(model, opening);
if (openingError) status(openingError, true);
else solve();
