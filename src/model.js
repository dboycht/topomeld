export const node = (x, y, nx) => y * (nx + 1) + x;
export const maxCases = 6;
export const casesOf = model => model.schema === 2 ? model.loadCases
  : [{ name: '工况 1', weight: 1, loads: model.loads }];

export function withCases(model, loadCases) {
  const { loads, ...common } = model;
  return { ...common, schema: 2, loadCases };
}

export function preset(kind = 'cantilever') {
  const bridge = kind === 'bridge';
  const empty = kind === 'empty';
  const blank = empty || kind === 'blank';
  const nx = 48;
  const ny = bridge ? 16 : 24;
  return {
    schema: 1, name: blank ? '新建模型' : bridge ? '简支桥架' : '悬臂梁',
    nx, ny, width: 480, height: ny * 10, thickness: 10,
    young: 69000, poisson: 0.33,
    mask: Array(nx * ny).fill(empty ? 0 : 1),
    supports: blank ? [] : bridge
      ? [{ id: 0, x: true, y: true }, { id: nx, x: false, y: true }]
      : Array.from({ length: ny + 1 }, (_, y) => ({ id: node(0, y, nx), x: true, y: true })),
    loads: blank ? [] : [{ id: bridge ? node(nx / 2, ny, nx) : node(nx, ny / 2, nx), fx: 0, fy: -1000 }],
  };
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function validateModel(input) {
  check(input?.schema === 1 || input?.schema === 2, '文件格式无效，需要 TopoMeld 模型（schema 1 或 2）。');
  const { schema, nx, ny, width, height, thickness, young, poisson, name, mask, supports } = input;
  check(Number.isInteger(nx) && Number.isInteger(ny) && nx >= 2 && ny >= 2
    && nx <= 96 && ny <= 64 && nx * ny <= 3200, '网格范围为 2–96 × 2–64，最多 3200 单元。');
  const range = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi;
  check([width, height, thickness].every(v => range(v, 0.001, 1e6))
    && range(young, 0.001, 1e9) && range(poisson, -0.49, 0.49), '材料或尺寸超出有效范围。');
  check(range((width / nx) / (height / ny), 0.05, 20), '单元长宽比必须在 1:20 到 20:1 之间。');
  check(Array.isArray(mask) && mask.length === nx * ny
    && mask.every(v => v === 0 || v === 1 || v === 2), '设计域数据无效。');
  const maxNode = (nx + 1) * (ny + 1);
  const boundary = (items, valid) => Array.isArray(items) && items.length <= maxNode
    && new Set(items.map(item => item?.id)).size === items.length
    && items.every(item => Number.isInteger(item?.id) && item.id >= 0 && item.id < maxNode && valid(item));
  check(boundary(supports, s => typeof s.x === 'boolean' && typeof s.y === 'boolean' && (s.x || s.y)),
    '支撑节点、约束方向或重复节点无效。');
  const cases = casesOf(input);
  check(Array.isArray(cases) && cases.length >= 1 && cases.length <= maxCases,
    '模型需要 1–' + maxCases + ' 个载荷工况。');
  const validCases = cases.map(item => {
    const label = typeof item?.name === 'string' ? item.name.trim() : '';
    check(label.length > 0 && label.length <= 64 && range(item.weight, 0, 1000),
      '工况名称须为 1–64 字符，权重范围为 0–1000。');
    check(boundary(item.loads, l => range(l.fx, -1e9, 1e9) && range(l.fy, -1e9, 1e9) && (l.fx || l.fy)),
      '工况「' + label + '」的载荷节点、分量或重复节点无效。');
    return { name: label, weight: item.weight, loads: item.loads.map(({ id, fx, fy }) => ({ id, fx, fy })) };
  });
  check(new Set(validCases.map(item => item.name)).size === validCases.length, '工况名称须唯一。');
  return { schema, nx, ny, width, height, thickness, young, poisson,
    name: typeof name === 'string' ? name.trim().slice(0, 80) || '新建模型' : '新建模型',
    mask: [...mask], supports: supports.map(({ id, x, y }) => ({ id, x, y })),
    ...(schema === 1 ? { loads: validCases[0].loads } : { loadCases: validCases }) };
}

export function remesh(model, nx, ny) {
  validateModel({ ...model, schema: 1, nx, ny, mask: Array(ny * nx).fill(1), supports: [], loads: [] });
  const mask = Array.from({ length: nx * ny }, (_, i) => {
    const x = Math.floor((i % nx + 0.5) * model.nx / nx);
    const y = Math.floor((Math.floor(i / nx) + 0.5) * model.ny / ny);
    return model.mask[y * model.nx + x];
  });
  const remap = id => node(Math.round(id % (model.nx + 1) * nx / model.nx),
    Math.round(Math.floor(id / (model.nx + 1)) * ny / model.ny), nx);
  const supports = new Map();
  for (const s of model.supports) {
    const id = remap(s.id);
    const previous = supports.get(id);
    supports.set(id, { id, x: s.x || !!previous?.x, y: s.y || !!previous?.y });
  }
  const cases = casesOf(model).map(item => {
    const loads = new Map();
    for (const l of item.loads) {
      const id = remap(l.id);
      const previous = loads.get(id);
      loads.set(id, { id, fx: l.fx + (previous?.fx ?? 0), fy: l.fy + (previous?.fy ?? 0) });
    }
    return { ...item, loads: [...loads.values()].filter(l => l.fx || l.fy) };
  });
  const next = { ...model, nx, ny, mask, supports: [...supports.values()] };
  return validateModel(model.schema === 1 ? { ...next, loads: cases[0].loads } : withCases(next, cases));
}
