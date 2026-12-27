import { drawMesh, drawOutline } from './drawing.js';
import { geometryDocument, geometrySvg, thresholdGeometry } from './geometry.js';

export function geometryPanel({ format, percent, download }) {
  const $ = id => document.getElementById('geometry-' + id);
  let source;
  let geometry;
  let result;
  let solver;
  let message;
  let loads = [];
  let failed = false;

  function cancel() {
    solver?.terminate();
    solver = null;
  }

  function paint() {
    if (!source || $('workbench').hidden) return;
    drawMesh($('density'), { model: source.model, frame: source.frame, blend: 1, view: 'density',
      grid: false, selected: null, phase: 1, loads });
    drawOutline($('outline'), geometry);
  }

  function row(label, fraction, fields) {
    const tr = document.createElement('tr');
    [label, percent(fraction), format(fields?.compliance), format(fields?.maxDisplacement)].forEach((value, i) => {
      const cell = document.createElement(i === 0 ? 'th' : 'td');
      if (i === 0) cell.scope = 'row';
      cell.textContent = value;
      tr.append(cell);
    });
    return tr;
  }

  function update() {
    if (!source) return;
    $('metrics').replaceChildren(
      row('优化密度场', source.frame.volume, source.frame.result),
      row('阈值实体', geometry.fraction, result),
    );
    $('status').textContent = message || '面积 ' + format(geometry.area) + ' mm² · 复算后可验证支撑与载荷，并在新标签页打开实体。';
    $('compliance-label').textContent = source.model.schema === 2 ? '加权柔度 (N·mm)' : '柔度 (N·mm)';
    $('displacement-label').textContent = source.model.schema === 2 ? '工况峰值位移 (mm)' : '最大位移 (mm)';
    $('status').classList.toggle('error', failed);
    $('value').textContent = geometry.threshold.toFixed(2);
    $('solve').disabled = Boolean(solver);
    $('svg').disabled = $('json').disabled = !geometry.rings.length;
    $('apply').disabled = !result;
    paint();
  }

  function rebuild() {
    cancel();
    result = message = null;
    failed = false;
    if (source) {
      geometry = thresholdGeometry(source.model, source.frame.density, $('threshold').valueAsNumber, $('pads').checked);
      update();
    }
  }

  $('threshold').oninput = rebuild;
  $('pads').onchange = rebuild;
  $('solve').onclick = () => {
    if (!geometry || solver) return;
    result = null;
    solver = new Worker(new URL('./solver-worker.js', import.meta.url), { type: 'module' });
    solver.onmessage = ({ data }) => {
      cancel();
      result = data.result;
      failed = Boolean(data.error);
      message = data.error ? '复算失败 · ' + data.error
        : '实体复算完成 · 自由度最大残差 ' + format(result.residual) + ' N';
      update();
    };
    solver.onerror = () => {
      cancel();
      failed = true;
      message = '复算线程启动失败。';
      update();
    };
    message = '正在复算二值材料域…';
    failed = false;
    solver.postMessage({ action: 'analyze', model: geometry.model });
    update();
  };
  $('svg').onclick = () => download('topomeld-outline.svg', 'image/svg+xml', geometrySvg(geometry));
  $('json').onclick = () => download('topomeld-geometry.json', 'application/json',
    JSON.stringify(geometryDocument(geometry, source.frame.index), null, 2));
  $('apply').onclick = () => {
    if (!result) return;
    const target = new URL('/', location.href);
    const serialized = JSON.stringify({
      ...geometry.model, name: geometry.model.name.slice(0, 65) + ' · 阈值 ' + geometry.threshold.toFixed(2),
    });
    const encoded = encodeURIComponent(serialized);
    if (encoded.length < 90000) target.hash = 'model=' + encoded;
    else {
      try {
        const key = 'topomeld-transfer-' + crypto.randomUUID();
        localStorage.setItem(key, serialized);
        setTimeout(() => localStorage.removeItem(key), 30000);
        target.hash = 'entity=' + key;
      } catch {
        message = '无法打开大型实体，浏览器临时存储不可用。';
        failed = true;
        update();
        return;
      }
    }
    const link = document.createElement('a');
    link.href = target;
    link.target = '_blank';
    link.rel = 'noopener';
    link.click();
  };
  new ResizeObserver(paint).observe($('density'));

  return {
    sync(visible, model, frame, activeLoads) {
      loads = activeLoads;
      $('view').disabled = !frame?.density;
      $('workbench').hidden = !visible;
      if (!visible) {
        if (source && (source.frame !== frame || source.model !== model)) {
          cancel();
          source = null;
        }
        return;
      }
      if (source?.frame === frame && source.model === model) paint();
      else {
        source = { model, frame };
        rebuild();
      }
    },
  };
}
