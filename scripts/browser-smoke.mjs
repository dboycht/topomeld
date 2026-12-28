import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { preset } from '../src/model.js';
import { nodeFill } from '../src/truss-view.js';

const browserExecutable = process.env.TOPOMELD_BROWSER;
const base = process.env.TOPOMELD_URL || 'http://127.0.0.1:4188';
if (!browserExecutable) throw new Error('Set TOPOMELD_BROWSER to a Chromium or Edge executable.');

async function eventually(action, label) {
  let lastError;
  for (let i = 0; i < 500; i++) {
    try {
      const result = await action();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await delay(80);
  }
  throw new Error('Timed out: ' + label, { cause: lastError });
}

await mkdir('.tmp', { recursive: true });
await mkdir('out/shots', { recursive: true });
const temp = await mkdtemp(resolve('.tmp/profile-'));
const source = resolve(temp, 'bridge.json');
await writeFile(source, JSON.stringify({ ...preset('bridge'), name: 'Imported bridge' }));
const child = spawn(browserExecutable, [
  '--headless=new', '--remote-debugging-port=0', '--no-first-run', '--disable-breakpad',
  '--disable-background-networking', '--disable-sync', '--no-default-browser-check',
  '--user-data-dir=' + temp, 'about:blank',
], { stdio: 'ignore' });
const exited = new Promise(resolveExit => {
  child.once('exit', resolveExit);
  child.once('error', resolveExit);
});
let socket;

smoke: try {
  const port = await eventually(async () => (await readFile(resolve(temp, 'DevToolsActivePort'), 'utf8')).split('\n')[0],
    'Chromium DevTools');
  const address = 'http://127.0.0.1:' + port;
  const tab = (await (await fetch(address + '/json/list')).json()).find(item => item.type === 'page');
  socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolveOpen, reject) => {
    socket.addEventListener('open', resolveOpen, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  const runtimeErrors = [];
  let confirmRestore = false;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === 'Runtime.exceptionThrown') runtimeErrors.push(message.params);
    if (message.method === 'Page.javascriptDialogOpening') {
      void call('Page.handleJavaScriptDialog', { accept: confirmRestore });
    }
    if (!pending.has(message.id)) return;
    const [accept, reject] = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(JSON.stringify(message.error)));
    else accept(message.result);
  });
  function call(method, params = {}, sessionId) {
    const seq = ++id;
    return new Promise((accept, reject) => {
      pending.set(seq, [accept, reject]);
      socket.send(JSON.stringify({ id: seq, method, params, sessionId }));
    });
  }
  async function evaluate(expression, sessionId) {
    const { result, exceptionDetails } = await call('Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true, userGesture: true }, sessionId);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }
  const get = id => 'document.getElementById(' + JSON.stringify(id) + ')';
  const text = id => evaluate(get(id) + '.textContent');
  const untilText = (id, phrase) => eventually(async () => (await text(id)).includes(phrase), id + ' ' + phrase)
    .catch(async error => {
      console.error('Last displayed value:', await text(id), runtimeErrors.map(e => e.exceptionDetails.exception?.description));
      throw error;
    });
  const click = selector => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
  function input(id, value, event = 'change') {
    return evaluate(get(id) + '.value=' + JSON.stringify(value) + ';'
      + get(id) + '.dispatchEvent(new Event(' + JSON.stringify(event) + ', { bubbles:true }))');
  }
  async function pointer(x, y) {
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  }
  function pointAt(x, y) {
    return evaluate(`(() => { const r = document.querySelector('#view').getBoundingClientRect();
      const m = Math.max(22, Math.min(63, r.width * 0.095, r.height * 0.15));
      const w = Number(document.querySelector('#width').value);
      const h = Number(document.querySelector('#height').value);
      const nx = Number(document.querySelector('#nx').value);
      const ny = Number(document.querySelector('#ny').value);
      const s = Math.min((r.width - 2 * m) / w, (r.height - 2 * m) / h);
      return [r.left + (r.width - w * s) / 2 + w * s * ${x} / nx,
       r.top + (r.height - h * s) / 2 + h * s * (ny - ${y}) / ny]; })()`);
  }
  async function cell(x, y) {
    await pointer(...await pointAt(x, y));
  }
  async function dragBetween(x1, y1, x2, y2) {
    const [x, y] = await pointAt(x1, y1);
    const [endX, endY] = await pointAt(x2, y2);
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: endX, y: endY, buttons: 1 });
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: endX, y: endY, button: 'left', clickCount: 1 });
  }
  async function shot(name) {
    const { data } = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile(resolve('out/shots', name + '.png'), Buffer.from(data, 'base64'));
  }

  await Promise.all([call('Page.enable'), call('Runtime.enable'), call('DOM.enable')]);
  await call('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: temp });
  await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await call('Page.navigate', { url: base });
  await untilText('status', '编辑模型');
  if (process.argv.includes('--guide')) {
    for (const truss of [false, true]) {
      if (truss) {
        await call('Page.navigate', { url: new URL('/truss.html', base).href });
        await untilText('truss-status', '求解完成');
      }
      const state = () => evaluate("Array.from(document.querySelectorAll('main input, main select'), el => [el.value, el.checked])");
      const before = await state();
      const statusId = truss ? 'truss-status' : 'status';
      const message = await text(statusId);
      for (const width of [1440, 390]) {
        await call('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width === 390 });
        await click('.guide-open');
        assert.equal(await evaluate("document.querySelectorAll('#quick-guide:popover-open li').length"), 5);
        assert.equal(await evaluate("document.querySelector('#quick-guide').scrollWidth <= document.querySelector('#quick-guide').clientWidth"), true);
        await shot('topomeld-' + width + 'x844-guide-' + (truss ? 'truss' : 'plate'));
        await click('#quick-guide button');
        assert.equal(await evaluate("document.querySelector('#quick-guide').matches(':popover-open')"), false);
      }
      assert.deepEqual(await state(), before);
      assert.equal(await text(statusId), message);
    }
    assert.deepEqual(runtimeErrors, []);
    console.log('Guide smoke passed on both entry points at 1440 and 390 px.');
    break smoke;
  }

  await click('#analyze');
  await untilText('status', '有限元求解完成');
  assert.ok(Number(await text('compliance')) > 0);
  assert.match(await text('residual'), /e-/);
  await shot('topomeld-1440x900-stress');
  await click('[data-view=deformed]');
  await delay(200);
  const firstImage = await evaluate("document.querySelector('#view').toDataURL()");
  await delay(180);
  assert.notEqual(await evaluate("document.querySelector('#view').toDataURL()"), firstImage);

  await click('[data-tool=void]');
  await cell(9.5, 21.5);
  await click('[data-tool=keep]');
  await cell(10.5, 21.5);
  await click('[data-tool=load]');
  await input('fx', 200);
  await input('fy', -400);
  await cell(42, 12);
  await click('[data-tool=support]');
  await input('axes', 'y');
  await cell(1, 0);
  await click('#save');
  const saved = await evaluate("JSON.parse(localStorage.getItem('topomeld-model-v1'))");
  assert.equal(saved.mask[21 * 48 + 9], 0);
  assert.equal(saved.mask[21 * 48 + 10], 2);
  assert.ok(saved.loads.some(l => l.fx === 200 && l.fy === -400));
  assert.ok(saved.supports.some(s => s.id === 1 && !s.x && s.y));
  await click('#load-preset');
  await click('#restore');
  assert.match(await text('boundary-count'), /26 支撑 \/ 2 载荷/);
  await click('#analyze');
  await untilText('status', '有限元求解完成');

  const { root } = await call('DOM.getDocument');
  const { nodeId } = await call('DOM.querySelector', { nodeId: root.nodeId, selector: '#file' });
  await call('DOM.setFileInputFiles', { nodeId, files: [source] });
  await untilText('title', 'Imported bridge');
  assert.equal(await evaluate(get('probe') + '.hidden'), true);
  await click('#analyze');
  await untilText('status', '有限元求解完成');
  assert.match(await evaluate(get('boundaries') + '.textContent'), /500 N/);

  await click('#load-preset');
  await input('limit', 40);
  await click('#play');
  await eventually(async () => Number((await text('frame-label')).split(' / ')[0]) >= 3, 'live iterations');
  await click('#play');
  await eventually(async () => !(await evaluate(get('step') + '.disabled')), 'pause');
  const paused = await text('frame-label');
  await delay(450);
  assert.equal(await text('frame-label'), paused);
  await input('seek', 2, 'input');
  const compliance = await text('compliance');
  await click('#back');
  await click('#step');
  await untilText('frame-label', '2 / 2');
  assert.equal(await text('compliance'), compliance);
  await click('#pin');
  await click('#play');
  await untilText('status', '已达到迭代上限');
  assert.equal(await text('frame-label'), '40 / 40');
  assert.equal(await text('volume'), '42.0%');
  await delay(240);
  await shot('topomeld-1440x900-optimization');
  await input('export', 'csv');
  await input('export', 'run');
  await input('export', 'model');
  await input('export', 'image');
  await eventually(async () => (await readdir(temp)).includes('topomeld-viewport.png'), 'PNG export');
  const csv = await eventually(() => readFile(resolve(temp, 'topomeld-history.csv'), 'utf8'), 'CSV export');
  assert.equal(csv.trim().split('\n').length, 42);
  const results = await eventually(() => readFile(resolve(temp, 'topomeld-results.json'), 'utf8'), 'results export');
  assert.equal(JSON.parse(results).history.length, 41);
  assert.equal(JSON.parse(await readFile(resolve(temp, 'topomeld-model.json'), 'utf8')).schema, 1);

  await click('[data-view=geometry]');
  await input('geometry-threshold', 1, 'input');
  await click('#geometry-solve');
  await untilText('geometry-status', '复算失败');
  assert.equal(await evaluate(get('geometry-apply') + '.disabled'), true);
  await input('geometry-threshold', 0.45, 'input');
  await click('#geometry-pads');
  await click('#geometry-solve');
  await untilText('geometry-status', '实体复算完成');
  assert.match(await text('geometry-metrics'), /42\.0%/);
  await shot('topomeld-1440x900-geometry');
  await click('#geometry-svg');
  await click('#geometry-json');
  const outline = await eventually(() => readFile(resolve(temp, 'topomeld-outline.svg'), 'utf8'), 'SVG download');
  assert.match(outline, /width="480mm" height="240mm".*fill-rule="evenodd"/s);
  const geometry = JSON.parse(await eventually(() => readFile(resolve(temp, 'topomeld-geometry.json'), 'utf8'), 'geometry JSON'));
  assert.ok(geometry.rings.length && geometry.rings.every(ring => ring.points.length >= 4));
  assert.equal(geometry.threshold, 0.45);
  assert.equal(geometry.attachmentPads, true);
  await click('#geometry-apply');
  const applied = await eventually(async () => (await (await fetch(address + '/json/list')).json())
    .find(page => page.type === 'page' && page.id !== tab.id && page.url.startsWith(base)), 'applied model tab');
  const { sessionId } = await call('Target.attachToTarget', { targetId: applied.id, flatten: true });
  await eventually(() => evaluate(get('title') + "?.textContent.includes('0.45')", sessionId), 'applied title');
  assert.equal(await evaluate('location.hash', sessionId), '');
  await evaluate(get('analyze') + '.click()', sessionId);
  await eventually(() => evaluate(get('status') + "?.textContent.includes('有限元求解完成')", sessionId),
    'applied model analysis');
  assert.equal(await text('frame-label'), '40 / 40');
  await call('Target.closeTarget', { targetId: applied.id });
  await click('[data-view=density]');

  await input('method', 'genetic');
  await input('limit', 3);
  await click('#restart');
  await untilText('status', '已达到迭代上限');
  assert.equal(await text('frame-label'), '3 / 3');
  const genetic = await text('compliance');
  await input('seek', 1, 'input');
  await click('#play');
  await untilText('status', '已达到迭代上限');
  assert.equal(await text('compliance'), genetic);

  await input('seek', 1, 'input');
  await click('#pin');
  const reference = await text('comparison');
  await input('workspace', 'save');
  await input('workspace', 'export');
  const workspaceFile = resolve(temp, 'topomeld-workspace.json');
  const archive = JSON.parse(await eventually(() => readFile(workspaceFile, 'utf8'), 'workspace download'));
  assert.equal(archive.cursor, 1);
  assert.equal(archive.run.checkpoints.length, 4);
  await call('Page.reload');
  await untilText('status', '编辑模型');
  await input('preset', 'bridge');
  await click('#load-preset');
  await input('workspace', 'restore');
  await untilText('status', '已取消恢复');
  await untilText('title', '简支桥架');

  const { root: reloadedRoot } = await call('DOM.getDocument');
  const { nodeId: workspaceInput } = await call('DOM.querySelector', {
    nodeId: reloadedRoot.nodeId, selector: '#workspace-file',
  });
  const uploadWorkspace = path => call('DOM.setFileInputFiles', { nodeId: workspaceInput, files: [path] });
  const oversized = resolve(temp, 'oversized.json');
  await writeFile(oversized, ' '.repeat(2 * 1024 * 1024 + 1));
  await uploadWorkspace(oversized);
  await untilText('status', '超过 2 MiB');
  const incompatible = resolve(temp, 'incompatible.json');
  await writeFile(incompatible, JSON.stringify({ ...archive, engine: 'future-engine' }));
  await uploadWorkspace(incompatible);
  await untilText('status', '版本不兼容');
  confirmRestore = true;
  const corrupt = resolve(temp, 'corrupt.json');
  await writeFile(corrupt, JSON.stringify({ ...archive, run: { ...archive.run, checkpoints: [1, 2, 3, 4] } }));
  await uploadWorkspace(corrupt);
  await untilText('status', '历史柔度与存档不一致');
  await untilText('title', '简支桥架');

  await input('workspace', 'restore');
  await untilText('status', '工作区已恢复');
  assert.equal(await text('frame-label'), '1 / 3');
  assert.equal(await text('comparison'), reference);
  await click('#load-preset');
  await uploadWorkspace(workspaceFile);
  await untilText('status', '工作区已恢复');
  assert.equal(await text('frame-label'), '1 / 3');
  assert.equal(await text('comparison'), reference);
  await click('#play');
  await untilText('status', '已达到迭代上限');
  assert.equal(await text('compliance'), genetic);
  assert.equal(await text('frame-label'), '3 / 3');

  await input('preset', 'cantilever');
  await click('#load-preset');
  await click('#case-edit summary');
  await click('#case-add');
  await click('#analyze');
  await untilText('status', '工况 2');
  await untilText('status', '非零载荷');
  await click('#case-delete');
  await untilText('status', '模型已更新');
  await click('#case-copy');
  await input('case-name', '横向工况');
  await input('case-weight', 0.65);
  await click('#case-apply');
  await click('#case-edit summary');
  await click('[data-tool=load]');
  await input('fx', 650);
  await input('fy', 0);
  await cell(48, 12);
  await input('fx', 200);
  await input('fy', -200);
  await cell(48, 16);
  await click('#analyze');
  await untilText('status', '有限元求解完成');
  await untilText('compliance-caption', '加权柔度');
  await untilText('case-metrics', '横向工况');
  await untilText('case-metrics', '0.65');
  await untilText('boundary-count', '2 载荷');
  assert.match(await text('boundaries'), /650, 0 N/);
  const weighted = await text('compliance');
  const field = await text('stress');
  await input('case-select', 0);
  await untilText('boundary-count', '1 载荷');
  assert.notEqual(await text('stress'), field);
  assert.equal(await text('compliance'), weighted);
  await click('[data-view=deformed]');
  await input('case-select', -1);
  await untilText('view-label', '包络');
  assert.equal(await evaluate("document.querySelector('[data-view=deformed]').disabled"), true);
  assert.match(await text('boundary-count'), /请选择工况/);
  await click('[data-view=stress]');
  await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await delay(100);
  await shot('topomeld-1440x1000-multicase-envelope');

  await input('method', 'simp');
  await input('limit', 24);
  await click('#restart');
  await eventually(async () => Number((await text('frame-label')).split(' / ')[0]) >= 2, 'multi-case optimization');
  await input('case-select', 1);
  await untilText('status', '已达到迭代上限');
  assert.equal(await text('frame-label'), '24 / 24');
  assert.equal(await text('volume'), '42.0%');
  const multiCost = await text('compliance');
  await input('seek', 19, 'input');
  await input('workspace', 'save');
  await click('#load-preset');
  await input('workspace', 'restore');
  await untilText('status', '工作区已恢复');
  assert.equal(await text('frame-label'), '19 / 24');
  assert.equal(await evaluate(get('case-select') + '.value'), '1');
  await click('#play');
  await untilText('status', '已达到迭代上限');
  assert.equal(await text('compliance'), multiCost);
  await delay(240);
  await shot('topomeld-1440x1000-multicase-optimization');
  await click('[data-view=geometry]');
  await input('geometry-threshold', 0.25, 'input');
  await click('#geometry-solve');
  await eventually(async () => (await text('geometry-status')).includes('实体复算完成')
    || (await text('geometry-status')).includes('复算失败'), 'multicase binary solve');
  if ((await text('geometry-status')).includes('复算失败')) {
    await input('geometry-threshold', 0, 'input');
    await click('#geometry-solve');
  }
  await untilText('geometry-status', '实体复算完成');
  assert.match(await text('geometry-compliance-label'), /加权/);
  await shot('topomeld-1440x1000-multicase-geometry');
  await input('export', 'run');
  const multiResult = await eventually(async () => {
    for (const name of await readdir(temp)) {
      if (!name.startsWith('topomeld-results') || !name.endsWith('.json')) continue;
      const result = JSON.parse(await readFile(resolve(temp, name), 'utf8'));
      if (result.model.schema === 2) return result;
    }
    return null;
  }, 'multicase results');
  assert.equal(multiResult.model.schema, 2);
  assert.equal(multiResult.result.result.cases.length, 2);
  assert.equal(multiResult.history[24].cases.length, 2);
  await click('#geometry-apply');
  const multiTab = await eventually(async () => (await (await fetch(address + '/json/list')).json())
    .find(page => page.type === 'page' && page.id !== tab.id && page.url.startsWith(base)), 'applied multicase model tab');
  const multiSession = (await call('Target.attachToTarget', { targetId: multiTab.id, flatten: true })).sessionId;
  await eventually(() => evaluate(get('title') + "?.textContent.includes('阈值')", multiSession), 'multicase solid title');
  assert.equal(await evaluate(get('case-select') + '.options.length', multiSession), 3);
  await evaluate(get('analyze') + '.click()', multiSession);
  await eventually(() => evaluate(get('status') + "?.textContent.includes('有限元求解完成')", multiSession),
    'applied multi-case model analysis');
  await call('Target.closeTarget', { targetId: multiTab.id });
  assert.equal(await text('frame-label'), '24 / 24');
  await click('[data-view=density]');
  await input('method', 'genetic');
  await input('limit', 3);
  await click('#restart');
  await untilText('status', '已达到迭代上限');
  assert.equal(await text('frame-label'), '3 / 3');
  await untilText('case-metrics', '横向工况');

  await input('preset', 'empty');
  await click('#load-preset');
  await untilText('mesh-label', '材料单元 0');
  await click('[data-tool=shape]');
  await dragBetween(4, 4, 44, 20);
  await untilText('shape-status', '640 格变化');
  await untilText('mesh-label', '材料单元 0');
  await click('#shape-apply');
  await untilText('mesh-label', '材料单元 640');
  await click('[data-tool=shape]');
  await input('shape-type', 'ellipse');
  await input('shape-op', 'subtract', 'input');
  for (const [id, value] of [['shape-x', 140], ['shape-y', 80], ['shape-width', 100], ['shape-height', 80]]) {
    await input(id, value, 'input');
  }
  await untilText('shape-status', '面积偏差');
  await shot('topomeld-1440x1000-shape-preview');
  await click('#shape-apply');
  const withHole = await text('mesh-label');
  assert.notEqual(withHole, '48 × 24 网格 · 材料单元 640');
  await click('#undo-model');
  await untilText('mesh-label', '材料单元 640');
  await click('#redo-model');
  assert.equal(await text('mesh-label'), withHole);

  await click('[data-tool=shape]');
  await input('shape-type', 'polygon');
  await input('shape-op', 'keep', 'input');
  await input('shape-points', '40,40\n80,200\n40,200\n80,40', 'input');
  await untilText('shape-status', '交叉');
  await click('#shape-clear');
  for (const [x, y] of [[4, 4], [8, 4], [8, 20], [4, 20]]) await cell(x, y);
  await untilText('shape-status', '64 格变化');
  await click('#shape-apply');
  await click('[data-tool=support]');
  await input('axes', 'xy');
  await cell(4, 4);
  await cell(4, 20);
  await click('[data-tool=load]');
  await input('fx', 0);
  await input('fy', -1000);
  await cell(44, 12);
  await click('#analyze');
  await untilText('status', '有限元求解完成');
  const shapedCost = await text('compliance');
  await shot('topomeld-1440x1000-shape-fea');
  await input('export', 'shape');
  const geometryFile = resolve(temp, 'topomeld-material-geometry.json');
  const material = JSON.parse(await eventually(() => readFile(geometryFile, 'utf8'), 'material geometry download'));
  assert.equal(material.rings.filter(ring => ring.kind === 'hole').length, 1);
  assert.equal(material.keepRings.length, 1);
  await input('export', 'svg');
  const materialSvg = resolve(temp, 'topomeld-material.svg');
  assert.match(await eventually(() => readFile(materialSvg, 'utf8'), 'material SVG'), /data-role="keep"/);

  await click('[data-tool=shape]');
  await input('shape-type', 'rect');
  await input('shape-op', 'add', 'input');
  for (const [id, value] of [['shape-x', 420], ['shape-y', 90], ['shape-width', 50], ['shape-height', 60]]) {
    await input(id, value, 'input');
  }
  await click('#shape-apply');
  const expanded = await text('mesh-label');
  assert.notEqual(expanded, withHole);
  const { nodeId: geometryInput } = await call('DOM.querySelector', {
    nodeId: reloadedRoot.nodeId, selector: '#geometry-file',
  });
  const uploadGeometry = file => call('DOM.setFileInputFiles', { nodeId: geometryInput, files: [file] });
  await uploadGeometry(geometryFile);
  await untilText('shape-source', '480 × 240 mm');
  await click('#shape-native');
  await input('shape-width', 240, 'input');
  await untilText('shape-status', '载荷脱离材料');
  await click('#shape-native');
  assert.equal(await text('mesh-label'), expanded);
  confirmRestore = false;
  await click('#shape-apply');
  await untilText('status', '已取消应用');
  assert.equal(await text('mesh-label'), expanded);
  confirmRestore = true;
  await click('#shape-apply');
  await untilText('status', '几何已应用');
  assert.equal(await text('mesh-label'), withHole);
  await click('#analyze');
  await untilText('status', '有限元求解完成');
  assert.equal(await text('compliance'), shapedCost);
  await click('#undo-model');
  await untilText('mesh-label', expanded);
  await click('[data-tool=shape]');
  const flatSvg = resolve(temp, 'plate.svg');
  await writeFile(flatSvg, '<svg width="48cm" height="24cm" viewBox="0 0 480 240">'
    + '<path fill-rule="evenodd" d="M0 0H480V240H0Z M160 80H280V160H160Z"/>'
    + '<rect width="40" height="240" data-role="keep" fill="#369d81"/></svg>');
  await uploadGeometry(flatSvg);
  await untilText('shape-source', '沿用当前网格和厚度');
  await untilText('shape-status', '保留 96 格');
  await click('#shape-native');
  await input('shape-width', 240, 'input');
  await untilText('shape-status', '载荷脱离材料');
  assert.equal(await text('mesh-label'), expanded);
  await uploadGeometry(materialSvg);
  await untilText('shape-source', 'SVG 480 × 240 mm');
  await untilText('shape-status', '保留 64 格');
  await delay(160);
  await shot('topomeld-1440x1000-svg-import');
  confirmRestore = false;
  await click('#shape-apply');
  await untilText('status', '已取消应用');
  assert.equal(await text('mesh-label'), expanded);
  const rejectedSvg = resolve(temp, 'unsupported.svg');
  await writeFile(rejectedSvg, '<svg width="10mm" height="10mm"><script/></svg>');
  await uploadGeometry(rejectedSvg);
  await untilText('status', '不支持此元素');
  assert.equal(await evaluate(get('shape-apply') + '.disabled'), true);
  assert.equal(await text('mesh-label'), expanded);
  confirmRestore = true;
  await uploadGeometry(materialSvg);
  await untilText('shape-status', '保留 64 格');
  await click('#shape-apply');
  await untilText('status', '几何已应用');
  assert.equal(await text('mesh-label'), withHole);
  await click('#analyze');
  await untilText('status', '有限元求解完成');
  assert.equal(await text('compliance'), shapedCost);
  console.log('SVG round-trip: ' + withHole + ', 64 keep cells, compliance ' + shapedCost);
  await input('method', 'simp');
  await input('limit', 8);
  await click('#play');
  await untilText('status', '已达到迭代上限');
  assert.equal(await text('frame-label'), '8 / 8');
  assert.equal(await text('volume'), '42.0%');
  await delay(240);
  await shot('topomeld-1440x1000-shape-optimization');

  await input('preset', 'bridge');
  await click('#load-preset');
  await uploadGeometry(geometryFile);
  await untilText('shape-status', '支撑脱离材料');
  await untilText('shape-status', '载荷脱离材料');
  await untilText('title', '简支桥架');

  await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await delay(220);
  assert.equal(await evaluate('document.documentElement.scrollWidth'), 390);
  await shot('topomeld-390x844-mobile');

  await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  assert.equal(await evaluate("document.querySelector('a[href=\"/truss.html\"]').target"), '_blank');
  await call('Page.navigate', { url: new URL('/truss.html', base).href });
  await untilText('truss-status', '求解完成');
  await untilText('truss-title', '空间桥架');
  assert.equal(await text('truss-max-displacement'), '6.642');
  await click('#show-reactions');
  await delay(110);
  await shot('topomeld-1440x1000-truss-bridge');
  const nodeRgb = nodeFill.slice(1).match(/../g).map(channel => Number.parseInt(channel, 16));
  const unselectedNode = await evaluate(`(() => {
    const canvas = document.querySelector('#truss-canvas');
    const box = canvas.getBoundingClientRect();
    const pixels = canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
    const [red, green, blue] = ${JSON.stringify(nodeRgb)};
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] !== red || pixels[i + 1] !== green || pixels[i + 2] !== blue) continue;
      const index = i / 4;
      return [box.left + index % canvas.width * box.width / canvas.width,
        box.top + Math.floor(index / canvas.width) * box.height / canvas.height];
    }
  })()`);
  assert.ok(unselectedNode, 'an unselected node is visible on the truss canvas');
  const initialNode = await evaluate(get('node-select') + '.value');
  await pointer(...unselectedNode);
  assert.notEqual(await evaluate(get('node-select') + '.value'), initialNode);
  const trussImage = () => evaluate(get('truss-canvas') + '.toDataURL()');
  const initialOrbit = await trussImage();
  const [orbitX, orbitY] = await evaluate("(() => { const r=document.querySelector('#truss-canvas').getBoundingClientRect(); return [r.left+r.width/2,r.top+r.height/2]; })()");
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: orbitX, y: orbitY, button: 'left', buttons: 1 });
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: orbitX + 140, y: orbitY - 28, buttons: 1 });
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: orbitX + 140, y: orbitY - 28, button: 'left' });
  await eventually(async () => (await trussImage()) !== initialOrbit, 'canvas orbit');
  const rotated = await trussImage();
  await click('#zoom-in');
  await eventually(async () => (await trussImage()) !== rotated, 'canvas zoom');
  await click('#show-deformed');
  await untilText('truss-motion-label', '形变放大');
  const firstPhase = await trussImage();
  await delay(160);
  assert.notEqual(await trussImage(), firstPhase);

  await input('truss-preset', 'empty');
  await click('#truss-load-preset');
  await untilText('node-count', '0 NODES');
  await input('truss-name', 'Edge 自建轴向杆');
  for (const axis of ['x', 'y', 'z']) await click('#fixed-' + axis);
  await click('#node-apply');
  await untilText('node-count', '1 NODES');
  await click('#node-new');
  await input('node-x', 1200);
  await input('load-x', 20000);
  await click('#fixed-y');
  await click('#fixed-z');
  await click('#node-apply');
  await untilText('node-count', '2 NODES');
  await click('.truss-coordinates summary');
  await click('#coordinate-rows tr:first-child button');
  assert.equal(await evaluate(get('node-select') + '.value'), '1');
  await click('#coordinate-rows tr:nth-child(2) button');
  await input('member-a', 1);
  await input('member-b', 2);
  await input('member-area', 400);
  await input('member-young', 200000);
  await click('#member-apply');
  await untilText('member-count', '1 BARS');
  await click('#truss-solve');
  await untilText('truss-status', '求解完成');
  assert.equal(await text('truss-max-displacement'), '0.3');
  assert.equal(await text('member-stress'), '50');
  assert.equal(await text('node-displacement'), '(0.3, 0, 0)');
  await input('node-select', 1);
  assert.equal(await text('node-reaction'), '(-20000, 0, 0)');
  await click('#volume-reference');
  await input('member-area', 800);
  await click('#member-apply');
  await untilText('truss-compare', '+100.0%');
  await click('#truss-solve');
  await untilText('truss-status', '求解完成');
  assert.equal(await text('truss-max-displacement'), '0.15');
  await click('#member-new');
  await click('#member-apply');
  await untilText('truss-status', '已有杆件');

  await input('node-select', 2);
  await click('#fixed-y');
  await click('#node-apply');
  await click('#truss-solve');
  await untilText('truss-status', '欠约束');
  await click('#fixed-y');
  await click('#node-apply');
  await click('#truss-solve');
  await untilText('truss-status', '求解完成');
  await click('#truss-save');
  await click('#truss-export');
  const trussFile = resolve(temp, 'topomeld-truss.json');
  const truss = JSON.parse(await eventually(() => readFile(trussFile, 'utf8'), 'truss JSON download'));
  assert.equal(truss.members[0].area, 800);
  assert.deepEqual(truss.nodes[1].position, [1200, 0, 0]);
  assert.deepEqual(truss.nodes[1].load, [20000, 0, 0]);

  await input('member-select', 1);
  await click('#member-delete');
  await untilText('member-count', '0 BARS');
  await click('#node-delete');
  await untilText('node-count', '1 NODES');
  await click('#truss-restore');
  await untilText('truss-status', '桁架模型已载入');
  await untilText('member-count', '1 BARS');

  await input('truss-preset', 'tetra');
  await click('#truss-load-preset');
  await click('#truss-solve');
  await untilText('truss-status', '求解完成');
  await input('truss-color', 'stress');
  await click('#show-labels');
  await click('#show-deformed');
  await click('#show-motion');
  await delay(110);
  await shot('topomeld-1440x1000-truss-tetrahedron');
  const trussRoot = (await call('DOM.getDocument')).root;
  const trussInput = (await call('DOM.querySelector', { nodeId: trussRoot.nodeId, selector: '#truss-file' })).nodeId;
  confirmRestore = false;
  await call('DOM.setFileInputFiles', { nodeId: trussInput, files: [trussFile] });
  await untilText('truss-status', '已取消载入');
  await untilText('truss-title', '四面体桁架');
  confirmRestore = true;
  await call('DOM.setFileInputFiles', { nodeId: trussInput, files: [trussFile] });
  await untilText('truss-title', 'Edge 自建轴向杆');
  await click('#truss-solve');
  await untilText('truss-status', '求解完成');
  assert.equal(await text('truss-max-displacement'), '0.15');

  await input('truss-preset', 'bridge');
  await click('#truss-load-preset');
  await click('#truss-solve');
  await untilText('truss-status', '求解完成');
  await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await delay(160);
  assert.equal(await evaluate('document.documentElement.scrollWidth'), 390);
  await shot('topomeld-390x844-truss-mobile');

  await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1240, deviceScaleFactor: 1, mobile: false });
  await click('#sizing-panel summary');
  await input('member-select', 1);
  await click('.member-sizing summary');
  await input('member-min', 200);
  await input('member-max', 600);
  await click('#member-locked');
  await click('#member-apply');
  await input('member-select', 9);
  await input('member-min', 625);
  await input('member-max', 680);
  await click('#member-apply');
  await input('sizing-budget', 1000, 'input');
  await click('#sizing-play');
  await untilText('sizing-status', '预算不可行');
  await input('sizing-budget', 15004562.6, 'input');
  await input('sizing-limit', 18);
  await click('#sizing-step');
  await untilText('sizing-index', '0 / 0');
  await input('member-select', 1);
  assert.equal(await text('member-shown-area'), '480');
  assert.equal(await evaluate(get('member-locked') + '.checked'), true);
  await click('#sizing-play');
  await eventually(async () => Number((await text('sizing-index')).split(' / ')[0]) >= 3, 'real 3D sizing iterations');
  await click('#sizing-play');
  await eventually(async () => !(await evaluate(get('sizing-step') + '.disabled')), 'paused sizing');
  const pausedSizing = await text('sizing-index');
  await delay(380);
  assert.equal(await text('sizing-index'), pausedSizing);
  await input('sizing-seek', 2, 'input');
  const secondSizing = await text('sizing-compare');
  await click('#sizing-back');
  await click('#sizing-step');
  await untilText('sizing-index', '2 / 2');
  assert.equal(await text('sizing-compare'), secondSizing);
  await click('#sizing-play');
  await untilText('sizing-status', '已达到迭代上限');
  assert.equal(await text('sizing-index'), '18 / 18');
  assert.equal(await text('member-shown-area'), '480');
  await click('#show-deformed');
  await untilText('truss-motion-label', '截面第 18 帧');
  await click('#show-motion');
  await delay(250);
  await shot('topomeld-1440x1240-truss-sizing');
  await click('#sizing-json');
  await click('#sizing-csv');
  const sizes = JSON.parse(await eventually(() => readFile(resolve(temp, 'topomeld-truss-sizing.json'), 'utf8'), 'sizing results'));
  assert.equal(sizes.history.length, 19);
  assert.ok(sizes.history.at(-1).compliance < sizes.history[0].compliance);
  assert.ok(sizes.history.every(frame => frame.volume <= sizes.range.budget && frame.areas[0] === 480
    && frame.areas[8] >= 625 && frame.areas[8] <= 680));
  const sizingCsv = await eventually(() => readFile(resolve(temp, 'topomeld-truss-sizing.csv'), 'utf8'), 'sizing CSV');
  assert.equal(sizingCsv.trim().split('\n').length, 20);
  confirmRestore = false;
  await click('#sizing-apply');
  assert.equal(await text('sizing-index'), '18 / 18');
  confirmRestore = true;
  await click('#sizing-apply');
  const sizingTab = await eventually(async () => (await (await fetch(address + '/json/list')).json())
    .find(page => page.type === 'page' && page.id !== tab.id && page.url.includes('truss.html')), 'applied sizing tab');
  const sizingSession = (await call('Target.attachToTarget', { targetId: sizingTab.id, flatten: true })).sessionId;
  await eventually(() => evaluate(get('truss-title') + "?.textContent.includes('截面第 18 帧')", sizingSession), 'applied sizes title');
  await eventually(() => evaluate(get('truss-status') + "?.textContent.includes('求解完成')", sizingSession), 'applied sizes solve');
  assert.equal(await evaluate('location.hash', sizingSession), '');
  assert.equal(await evaluate(get('truss-volume') + '.textContent', sizingSession), await text('truss-volume'));
  await call('Target.closeTarget', { targetId: sizingTab.id });
  assert.equal(await text('sizing-index'), '18 / 18');
  await click('#sizing-preview');
  assert.equal(await evaluate(get('member-area') + '.value'), '480');
  await click('#sizing-preview');
  await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await delay(160);
  assert.equal(await evaluate('document.documentElement.scrollWidth'), 390);
  assert.deepEqual(runtimeErrors, []);
  console.log('Browser smoke passed: 2D workflows, 3D truss editing and FEA, section sizing, branch playback, exports, new-tab apply and mobile.');
} finally {
  socket?.close();
  child.kill();
  await exited;
  await rm(temp, { recursive: true, force: true, maxRetries: 3 });
}
