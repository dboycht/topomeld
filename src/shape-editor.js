import { decodeGeometry, polygonPoints, previewImport, previewShape } from './model-geometry.js';
import { decodeSvg } from './svg-geometry.js';

export function shapeEditor({ getModel, onApply, onPick, onDraw, format }) {
  const $ = id => document.getElementById('shape-' + id);
  const coordinates = ['x', 'y', 'width', 'height'];
  let source;
  let preview;
  let start;
  let partial = [];
  let enabled = false;

  const type = () => $('type').value;
  const isImport = () => type() === 'import';
  const native = () => isImport() && $('native').checked;
  const box = () => Object.fromEntries(coordinates.map(id => [id, $(id).valueAsNumber]));

  function layout() {
    $('op').hidden = isImport();
    $('file-info').hidden = !isImport();
    $('box').hidden = type() === 'polygon' || native();
    $('polygon').hidden = type() !== 'polygon';
    for (const id of coordinates) $(id).disabled = native();
  }

  function message(text, error = false) {
    $('status').textContent = text;
    $('status').classList.toggle('error', error);
  }

  function update() {
    preview = null;
    partial = [];
    $('apply').disabled = true;
    if (!enabled) return;
    const model = getModel();
    try {
      if (isImport() && !source) throw new Error('请选择有效的几何文件。');
      if (type() === 'polygon') {
        const text = $('points').value.trim();
        const count = text ? text.split(/\r?\n/).filter(line => line.trim()).length : 0;
        if (count < 3) {
          partial = text.split(/\r?\n/).map(line => line.trim().split(/[\s,，]+/))
            .filter(parts => parts.length === 2 && parts.every(part => part.trim() && Number.isFinite(Number(part))))
            .map(parts => parts.map(Number));
          message('点击画布布置顶点，或每行输入一个 X, Y。第三个顶点后自动闭合预览。');
          return;
        }
      }
      preview = isImport()
        ? previewImport(model, source, { native: native(), ...box() })
        : previewShape(model, { type: type(), ...box(),
          points: type() === 'polygon' ? polygonPoints($('points').value) : undefined }, $('op').value);
      const { idealArea, sampledArea, materialArea, changed, clipped, detached } = preview;
      const revisedGrid = ['width', 'height', 'thickness', 'nx', 'ny'].some(key => model[key] !== preview.model[key]);
      const warnings = [
        detached.supports ? detached.supports + ' 个支撑脱离材料' : '',
        ...detached.cases.map(item => '「' + item.name + '」' + item.count + ' 个载荷脱离材料'),
      ].filter(Boolean);
      const note = clipped ? '，含裁切' : idealArea == null ? '' : '，面积偏差 ' + (100 * (sampledArea / idealArea - 1)).toFixed(1) + '%';
      const summary = idealArea == null
        ? 'SVG 中心采样 ' + format(materialArea) + ' mm² · 保留 ' + preview.model.mask.filter(v => v === 2).length + ' 格'
        : '轮廓 ' + format(idealArea) + ' mm² · 网格采样 ' + format(sampledArea) + ' mm² · 应用后材料 ' + format(materialArea) + ' mm²';
      message(summary + note + ' · ' + changed + ' 格变化'
        + (native() ? ' · 支撑和各工况载荷按相对位置迁移' : '')
        + (warnings.length ? ' · ' + warnings.join('，') : ''), warnings.length > 0);
      $('apply').disabled = !changed && !revisedGrid;
    } catch (error) {
      message(error.message, true);
    } finally {
      onDraw();
    }
  }

  function writeBox(x, y, width, height) {
    for (const [id, value] of Object.entries({ x, y, width, height })) {
      $(id).value = Number(value.toPrecision(8));
    }
  }

  function startImport(text) {
    const svg = text.trimStart().startsWith('<');
    source = svg ? decodeSvg(text) : decodeGeometry(text);
    $('type').querySelector('[value=import]').disabled = false;
    $('type').value = 'import';
    $('native').checked = true;
    $('source').textContent = (svg ? 'SVG ' : '源 ') + format(source.width) + ' × ' + format(source.height)
      + (source.nx ? ' mm · 厚 ' + format(source.thickness) + ' mm · ' + source.nx + ' × ' + source.ny + ' 单元'
        : ' mm · 沿用当前网格和厚度') + (svg ? ' · 已转为 Y 向上' : ' · 左下原点，Y 向上');
    writeBox(0, 0, source.width, source.height);
    layout();
    update();
  }

  function canvasStart(point) {
    if (isImport()) return false;
    if (type() === 'polygon') {
      const line = point.map(value => Number(value.toPrecision(8))).join(', ');
      $('points').value = [$('points').value.trim(), line].filter(Boolean).join('\n');
      update();
      return false;
    }
    start = point;
    return true;
  }

  function canvasMove(point) {
    if (!start) return;
    writeBox(Math.min(start[0], point[0]), Math.min(start[1], point[1]),
      Math.abs(point[0] - start[0]), Math.abs(point[1] - start[1]));
    update();
  }

  $('type').onchange = () => { start = null; layout(); update(); };
  $('native').onchange = () => { layout(); update(); };
  $('import').onclick = onPick;
  $('clear').onclick = () => { $('points').value = ''; update(); };
  for (const id of [...coordinates, 'points', 'op']) $(id).oninput = update;
  $('apply').onclick = () => { if (preview) onApply(preview); };
  return {
    show(active) {
      enabled = active;
      $('editor').hidden = !active;
      if (active) {
        layout();
        update();
      } else {
        start = null;
      }
    },
    refresh: update,
    preview: () => enabled ? preview : null,
    draft: () => enabled ? partial : [],
    startImport, canvasStart, canvasMove,
    clearImport() {
      source = null;
      $('source').textContent = '';
      $('type').querySelector('[value=import]').disabled = true;
      if (isImport()) update();
    },
    endDrag() { start = null; },
  };
}
