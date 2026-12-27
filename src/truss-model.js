export const trussSchema = 'topomeld.truss.v1';
export const trussLimits = { nodes: 180, members: 1000, bytes: 512 * 1024 };

function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function trussPreset(kind = 'bridge') {
  const model = { schema: trussSchema, name: '新建桁架', nodes: [], members: [] };
  if (kind === 'empty') return model;
  function addNode(position, fixed = [false, false, false], load = [0, 0, 0]) {
    model.nodes.push({ id: model.nodes.length + 1, position, fixed, load });
  }
  function addMember(a, b, area) {
    model.members.push({ id: model.members.length + 1, a, b, young: 200000, area });
  }
  if (kind === 'tetra') {
    model.name = '四面体桁架';
    addNode([0, 0, 0], [true, true, true]);
    addNode([600, 0, 0], [false, true, true]);
    addNode([300, 520, 0], [false, false, true]);
    addNode([300, 520 / 3, 420], [false, false, false], [1200, -450, -8500]);
    for (let a = 1; a <= 4; a++) {
      for (let b = a + 1; b <= 4; b++) addMember(a, b, 420);
    }
    return model;
  }
  model.name = '空间桥架';
  const stations = 5;
  for (let i = 0; i < stations; i++) {
    const x = i * 850;
    const start = i === 0;
    const end = i === stations - 1;
    addNode([x, -340, 0], start ? [true, true, true] : end ? [false, true, true] : undefined);
    addNode([x, 340, 0], end ? [false, false, true] : undefined);
    addNode([x, 0, 590], undefined, [0, i === 2 ? 1800 : 0, start || end ? 0 : -12000]);
    const first = 3 * i + 1;
    for (let vertex = 0; vertex < 3; vertex++) {
      const a = first + vertex;
      const next = first + (vertex + 1) % 3;
      addMember(a, next, 480);
      if (!start) {
        addMember(a - 3, a, vertex === 2 ? 850 : 720);
        addMember(a - 3, next, 540);
      }
    }
  }
  return model;
}

export const vectorBetween = (a, b) => b.position.map((value, i) => value - a.position[i]);
export const barLength = (a, b) => Math.hypot(...vectorBetween(a, b));
export const sizingBounds = member => member.sizing ?? {
  min: Math.max(0.001, member.area * 0.2), max: Math.min(1e9, member.area * 2.5), locked: false,
};

export function validateTruss(value) {
  const range = (x, lower, upper) => Number.isFinite(x) && x >= lower && x <= upper;
  const id = x => Number.isInteger(x) && range(x, 1, 1000000);
  const vector = (v, valid) => Array.isArray(v) && v.length === 3 && v.every(valid);
  check(value?.schema === trussSchema, '请选择 TopoMeld 三维桁架 JSON。');
  check(Array.isArray(value.nodes) && value.nodes.length <= trussLimits.nodes
    && Array.isArray(value.members) && value.members.length <= trussLimits.members,
  '模型最多 180 个节点和 1000 根杆件。');
  const nodes = new Map();
  for (const item of value.nodes) {
    check(id(item?.id) && !nodes.has(item.id), '节点编号无效或重复。');
    check(vector(item.position, v => range(v, -1e6, 1e6))
      && vector(item.fixed, v => typeof v === 'boolean') && vector(item.load, v => range(v, -1e9, 1e9)),
    '节点 #' + item.id + ' 的坐标、约束或载荷无效。');
    nodes.set(item.id, { id: item.id, position: [...item.position], fixed: [...item.fixed], load: [...item.load] });
  }
  const edges = new Set();
  const members = new Map();
  for (const item of value.members) {
    check(id(item?.id) && !members.has(item.id), '杆件编号无效或重复。');
    const { id: number, a, b, area, young } = item;
    check(nodes.has(a) && nodes.has(b) && a !== b, '杆件 #' + number + ' 需要两个不同的有效节点。');
    const key = Math.min(a, b) + ',' + Math.max(a, b);
    check(!edges.has(key), '节点 #' + a + ' 和 #' + b + ' 之间已有杆件。');
    check(barLength(nodes.get(a), nodes.get(b)) >= 1e-8, '杆件 #' + number + ' 的长度为零或过小。');
    check(range(area, 0.001, 1e9) && range(young, 0.001, 1e9), '杆件 #' + number + ' 的截面积或弹性模量无效。');
    const sizing = item.sizing;
    if (sizing !== undefined) {
      check(sizing && range(sizing.min, 0.001, 1e9) && range(sizing.max, sizing.min, 1e9)
        && typeof sizing.locked === 'boolean', '杆件 #' + number + ' 的截面上下界无效。');
      check(!sizing.locked || range(area, sizing.min, sizing.max), '杆件 #' + number + ' 的锁定截面不在上下界内。');
    }
    edges.add(key);
    members.set(number, { id: number, a, b, area, young,
      ...(sizing ? { sizing: { min: sizing.min, max: sizing.max, locked: sizing.locked } } : {}) });
  }
  const name = typeof value.name === 'string' ? value.name.trim().slice(0, 80) : '';
  return { schema: trussSchema, name: name || '新建桁架', nodes: [...nodes.values()], members: [...members.values()] };
}

export function materialVolume(model) {
  const nodes = new Map(model.nodes.map(item => [item.id, item]));
  return model.members.reduce((sum, member) => sum + member.area * barLength(nodes.get(member.a), nodes.get(member.b)), 0);
}
