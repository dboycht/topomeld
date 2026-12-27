import { drawHistory } from './drawing.js';
import { materialVolume, sizingBounds } from './truss-model.js';
import { applyAreas, maxSizingSteps } from './truss-sizing.js';

const transferPrefix = 'topomeld-truss-sizing-';

export function readSizingTransfer(hash) {
  const id = /^#sizing=([a-f\d-]{36})$/i.exec(hash)?.[1];
  if (!id) throw new Error('截面帧链接无效。');
  const key = transferPrefix + id;
  const json = localStorage.getItem(key);
  if (!json) throw new Error('截面帧链接已过期。请从原标签页重新应用。');
  localStorage.removeItem(key);
  return JSON.parse(json);
}

function download(name, type, content) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function sizingPanel({ getModel, format, onUpdate }) {
  const $ = id => document.getElementById('sizing-' + id);
  let worker;
  let busy = false;
  let playing = false;
  let timer;
  let frames = [];
  let cursor = -1;
  let baseline;
  let previous;
  let since = 0;
  let areaScale = 1;
  let range;
  let sentBudget;
  let customBudget = false;

  const current = () => frames[cursor];
  const numeric = id => $(id).valueAsNumber;

  function status(text, error = false) {
    $('status').textContent = text;
    $('status').classList.toggle('error', error);
  }

  function pause() {
    playing = false;
    clearTimeout(timer);
  }

  function redraw() {
    if ($('panel').open) drawHistory($('chart'), frames, cursor);
  }

  function update() {
    const frame = current();
    $('play').textContent = playing ? '暂停' : frame ? '继续' : '开始优化';
    $('play').disabled = busy && !playing;
    $('step').disabled = busy || playing;
    $('restart').disabled = busy;
    $('back').disabled = busy || cursor <= 0;
    $('seek').disabled = busy || frames.length < 2;
    $('seek').max = Math.max(0, frames.length - 1);
    $('seek').value = Math.max(0, cursor);
    $('index').textContent = frame ? cursor + ' / ' + (frames.length - 1) : '—';
    $('apply').disabled = $('json').disabled = $('csv').disabled = !frame;
    if (frame) {
      const delta = (frame.result.compliance / frames[0].result.compliance - 1) * 100;
      $('compare').textContent = '原结构 ' + format(baseline.result.compliance) + ' N·mm / '
        + format(baseline.result.volume) + ' mm³ · 当前 ' + format(frame.result.compliance) + ' N·mm / '
        + format(frame.result.volume) + ' mm³ · 同预算第 0 帧 ' + format(frames[0].result.compliance)
        + ' N·mm（' + delta.toFixed(2) + '%）';
    } else {
      $('compare').textContent = '目标为最小柔度。每根杆的面积上下界和锁定可在杆件编辑器中设置。';
    }
    redraw();
    onUpdate();
  }

  function reset(defaultBudget = false) {
    pause();
    worker?.terminate();
    worker = null;
    busy = false;
    frames = [];
    cursor = -1;
    baseline = previous = range = sentBudget = null;
    if (defaultBudget) customBudget = false;
    if (!customBudget) {
      const volume = materialVolume(getModel());
      $('budget').value = volume > 0 ? Number((volume * 0.75).toPrecision(9)) : '';
    }
    status('');
    update();
  }

  function validIterations() {
    const value = numeric('limit');
    return Number.isInteger(value) && value >= 1 && value <= maxSizingSteps;
  }

  function start(play) {
    if (busy) return;
    const budget = numeric('budget');
    if (!Number.isFinite(budget) || budget <= 0 || !validIterations()) {
      status('请输入正体积预算及 1–120 的迭代上限。', true);
      return;
    }
    reset();
    const model = getModel();
    sentBudget = budget;
    areaScale = Math.max(1, ...model.members.map(member => Math.max(member.area, sizingBounds(member).max)));
    const job = new Worker(new URL('./truss-sizing-worker.js', import.meta.url), { type: 'module' });
    worker = job;
    playing = play;
    busy = true;
    $('preview').checked = true;
    status('正在计算原结构和同预算初始截面…');
    job.onmessage = ({ data }) => {
      if (job !== worker) return;
      busy = false;
      if (data.error) {
        pause();
        status(data.error, true);
      } else {
        baseline = data.baseline ?? baseline;
        range = data.range ?? range;
        previous = current() ?? baseline;
        since = performance.now();
        cursor = data.frame.index;
        frames.splice(cursor, frames.length, data.frame);
        status('第 ' + cursor + ' 轮 · 最大截面相对变化 ' + (data.frame.change * 100).toFixed(2) + '%');
        if (playing) timer = setTimeout(() => advance(), 245);
      }
      update();
    };
    job.onerror = () => {
      if (job !== worker) return;
      pause();
      busy = false;
      job.terminate();
      worker = null;
      status('截面优化线程无法启动。', true);
      update();
    };
    job.postMessage({ action: 'start', model, budget });
    update();
  }

  function advance() {
    if (busy) return;
    if (!frames.length) return start(playing);
    if (numeric('budget') !== sentBudget || !validIterations()) {
      pause();
      status('预算已修改或迭代上限无效。请按当前预算重跑。', true);
    } else if (cursor >= numeric('limit')) {
      pause();
      status('已达到迭代上限，可增加上限或回退。');
    } else if (!worker) {
      pause();
      status('请重新启动优化线程。', true);
    } else {
      busy = true;
      worker.postMessage({ action: 'step', from: cursor });
    }
    update();
  }

  function seek(index) {
    pause();
    previous = current();
    since = performance.now();
    cursor = index;
    status('查看第 ' + cursor + ' 帧。继续或单步将从此帧重建后续历史。');
    update();
  }

  $('restart').onclick = () => start(true);
  $('play').onclick = () => {
    if (playing) {
      pause();
      status(busy ? '当前轮完成后暂停。' : '已暂停。');
      update();
    } else if (frames.length) {
      playing = true;
      advance();
    } else start(true);
  };
  $('step').onclick = advance;
  $('back').onclick = () => seek(cursor - 1);
  $('seek').oninput = () => seek(numeric('seek'));
  $('preview').onchange = update;
  $('panel').ontoggle = redraw;
  $('budget').oninput = () => {
    customBudget = true;
    pause();
    status('预算调整后可重新优化。');
    update();
  };
  $('limit').onchange = update;
  $('json').onclick = () => {
    const history = frames.map(({ index, areas, change, result }) => ({
      index, areas, change, compliance: result.compliance, volume: result.volume,
      maxDisplacement: result.maxDisplacement, maxStress: result.maxStress, residual: result.residual,
    }));
    download('topomeld-truss-sizing.json', 'application/json', JSON.stringify({
      schema: 'topomeld.truss-sizing-result.v1', model: getModel(), range, baseline, cursor,
      selected: current(), history,
    }));
  };
  $('csv').onclick = () => {
    const head = ['iteration', 'compliance_N_mm', 'volume_mm3', 'max_displacement_mm', 'max_abs_stress_MPa',
      ...getModel().members.map(member => 'area_bar_' + member.id + '_mm2')];
    const rows = frames.map(({ index, areas, result }) =>
      [index, result.compliance, result.volume, result.maxDisplacement, result.maxStress, ...areas].join(','));
    download('topomeld-truss-sizing.csv', 'text/csv', [head.join(','), ...rows].join('\n') + '\n');
  };
  $('apply').onclick = () => {
    const frame = current();
    if (!frame || !window.confirm('将第 ' + frame.index + ' 帧截面作为独立桁架打开？')) return;
    try {
      const model = applyAreas(getModel(), frame.areas);
      model.name = model.name.slice(0, 63) + ' · 截面第 ' + frame.index + ' 帧';
      const id = crypto.randomUUID();
      const key = transferPrefix + id;
      localStorage.setItem(key, JSON.stringify(model));
      setTimeout(() => localStorage.removeItem(key), 60000);
      const link = document.createElement('a');
      link.href = '/truss.html#sizing=' + id;
      link.target = '_blank';
      link.rel = 'noopener';
      link.click();
      status('已在新标签页打开当前帧。');
    } catch (error) {
      status('无法打开截面帧：' + error.message, true);
    }
  };

  new ResizeObserver(redraw).observe($('chart'));

  return {
    reset,
    displayed: () => $('preview').checked && current()
      ? { frame: current(), previous, since, areaScale } : null,
  };
}
