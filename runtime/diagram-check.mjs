#!/usr/bin/env node
/**
 * diagram-check.mjs —— 示意图守卫：示意图是「IR 为事实源 + SVG + HTML」三件套，
 * 配色必须落在 runtime/diagram-palette.mjs 的规范色板里，README 的引用必须对得上。
 *
 * 查五件事：
 *   1. 三件套齐平：每个 IR 有同名 SVG + HTML，每个 SVG / HTML 也有 IR；
 *   2. IR 合法：components[].type 在规范词表内，connections 的端点都存在；
 *   3. 用色合规：图里的 .c-<type> 规则与色板一致（light 与 dark 两套），不认识的 type 直接报错；
 *   4. 图面布局：渲染器产物里不许出现「…」（文字被截断）、首行节点不许压住标题（y < 60）；
 *   5. README 对得上：README 引用的图都存在，示例里的图也都被 README 引用到。
 *
 * 用法：
 *   node runtime/diagram-check.mjs            # 查 examples/
 *   node runtime/diagram-check.mjs --check     # 同上（语义一致：有问题就 exit 1）
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PALETTE, STATE_PALETTE, TYPES } from './diagram-palette.mjs'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const EXAMPLES = join(ROOT, 'examples')

const problems = []
const notes = []

/** 容器/子树框的 tone 词表（渲染器 .c-<tone> 的样式来源）。 */
const FRAME_TONES = ['frame', 'frame-root', 'frame-subtree', 'frame-fiber']

function fail(message) {
  problems.push(message)
}

/** 取出 `.c-<type> { ... }` 这条规则（选择器就是 `.c-<type>`，不含 dark 覆盖那条）。 */
function lightRule(source, type) {
  const pattern = new RegExp(`(?:^|[;{}\\s])\\.c-${type}\\s*\\{([^}]*)\\}`, 'gm')
  const match = pattern.exec(source)
  return match ? match[1] : null
}

/** 取出 dark 主题覆盖里 `rect.c-<type> { ... }` 的属性。 */
function darkRule(source, type) {
  const pattern = new RegExp(`rect\\.c-${type}\\s*\\{([^}]*)\\}`, 'gm')
  const match = pattern.exec(source)
  return match ? match[1] : null
}

function ruleValue(rule, key) {
  const match = new RegExp(`${key}\\s*:\\s*([^;]+)`).exec(rule ?? '')
  return match ? match[1].trim() : null
}

/**
 * 交互版 HTML 把颜色抽成 CSS 变量（--backend-fill / --backend-stroke），
 * 这里收齐一个 type 的全部变量取值，规范值必须在内（暗色 / 强调态另有其值，不在此列）。
 */
function cssVariableValues(source, name) {
  const pattern = new RegExp(`--${name}\\s*:\\s*([^;]+);`, 'g')
  const values = []
  for (const match of source.matchAll(pattern)) values.push(match[1].trim())
  return values
}

function checkPalette(source, label, file) {
  const isHtml = file.endsWith('.html')
  for (const type of Object.keys(PALETTE)) {
    const expected = PALETTE[type].light
    if (isHtml) {
      const fills = cssVariableValues(source, `${type}-fill`)
      const strokes = cssVariableValues(source, `${type}-stroke`)
      if (fills.length === 0 && strokes.length === 0) continue
      if (!fills.includes(expected.fill)) {
        fail(`${label}：${type} 的填充色不在色板里（规范 ${expected.fill}，实际 ${fills.join(' / ') || '（无）'}）—— ${file}`)
      }
      if (!strokes.includes(expected.stroke)) {
        fail(`${label}：${type} 的描边色不在色板里（规范 ${expected.stroke}，实际 ${strokes.join(' / ') || '（无）'}）—— ${file}`)
      }
      continue
    }
    const rule = lightRule(source, type)
    if (!rule) continue
    const fill = ruleValue(rule, 'fill')
    const stroke = ruleValue(rule, 'stroke')
    if (fill !== expected.fill || stroke !== expected.stroke) {
      fail(`${label}：${type} 的配色偏离色板（期望 fill ${expected.fill} / stroke ${expected.stroke}，实际 ${fill} / ${stroke}）—— ${file}`)
    }
  }
  for (const type of Object.keys(PALETTE)) {
    const rule = darkRule(source, type)
    if (!rule) continue
    const expected = PALETTE[type].dark
    const fill = ruleValue(rule, 'fill')
    const stroke = ruleValue(rule, 'stroke')
    if (fill !== expected.fill || stroke !== expected.stroke) {
      fail(`${label}：${type} 的 dark 配色偏离色板（期望 fill ${expected.fill} / stroke ${expected.stroke}，实际 ${fill} / ${stroke}）—— ${file}`)
    }
  }
}

/**
 * 图面布局守卫 —— 只查渲染器产物（老 archify SVG 的标题位置与留白由旧工具决定，不在此列）。
 * 六条都是 2026-11-30 C05 / C06 返工时踩出来的（见 CONTRIBUTING §6.1 反例库）：
 *   1. 文字截断：渲染器内宽只有 size[0]-32，超宽自己补「…」；出现「…」说明 IR 文案或 size 没量好；
 *   2. 标题压节点：标题基线固定在 y=42，首行节点 y<60 会把标题盖住；
 *   3. 标签压节点：连线的标签底色落在节点框上，字和图挤在一起；
 *   4. 连线穿盒：正交走线从节点内部穿过（走线门禁的盲区，实测 D17 漏网）；
 *   5. 共线重叠：两条连线在同一车道（同 x 竖线 / 同 y 横线）上重叠，画出来像一条线；
 *   6. 连线相交 / 共点：两条正交折线交叉，或一条的端点搭在另一条上（T 形接头），
 *      读起来像「同一条线分叉」——C08 config-tree 两条线同时从 sub 底边出发就栽在这里。
 */
const RENDERER_TITLE = /<text x="60" y="42" class="t-title/
const NODE_RECT = /<g id="node-([^"]+)"[^>]*>[\s\S]*?<rect x="([0-9.]+)" y="([0-9.]+)" width="([0-9.]+)" height="([0-9.]+)"/g
const LABEL_RECT = /<g data-edge-id="([^"]+)">\s*<rect x="([0-9.]+)" y="([0-9.]+)" width="([0-9.]+)" height="([0-9.]+)"/g
const EDGE_PATH = /<path d="([^"]+)" marker-end[^>]*data-edge-id="([^"]+)"/g

/**
 * 两条正交折线是否接触：交叉（两段都在内部相交，判「交叉」）或端点搭在另一条线段上
 * （含两段端点重合，判「共点」）。同一条边的相邻线段不参与。
 */
function edgeContact(first, second) {
  for (let i = 0; i < first.points.length - 1; i++) {
    for (let j = 0; j < second.points.length - 1; j++) {
      const a = first.points[i]
      const b = first.points[i + 1]
      const c = second.points[j]
      const d = second.points[j + 1]
      const aVertical = a.x === b.x
      const cVertical = c.x === d.x
      if (aVertical === cVertical) continue
      const vertical = aVertical ? [a, b] : [c, d]
      const horizontal = aVertical ? [c, d] : [a, b]
      const x = vertical[0].x
      const y = horizontal[0].y
      const lowY = Math.min(vertical[0].y, vertical[1].y)
      const highY = Math.max(vertical[0].y, vertical[1].y)
      const lowX = Math.min(horizontal[0].x, horizontal[1].x)
      const highX = Math.max(horizontal[0].x, horizontal[1].x)
      if (x < lowX || x > highX || y < lowY || y > highY) continue
      const interior = x > lowX && x < highX && y > lowY && y < highY
      return interior ? '交叉' : '共点'
    }
  }
  return null
}

/**
 * 存量问题基线：巡检时已经存在、待重排的图。列入后只提示、不判失败；
 * 修好一张就删一行，**不许把新图加进来**。
 */
const LAYOUT_BASELINE = new Map([
  ['D18-dsh-web-host-demo/host-gateway.svg', '浏览器扇出四个座位待重排（需要像 C06 那样加汇合节点）'],
])

function layoutIssues(source) {
  const nodes = [...source.matchAll(NODE_RECT)].map((match) => ({
    id: match[1],
    x: Number(match[2]),
    y: Number(match[3]),
    w: Number(match[4]),
    h: Number(match[5]),
  }))
  const labels = [...source.matchAll(LABEL_RECT)].map((match) => ({
    edge: match[1],
    x: Number(match[2]),
    y: Number(match[3]),
    w: Number(match[4]),
    h: Number(match[5]),
  }))
  const edges = [...source.matchAll(EDGE_PATH)].map((match) => ({
    id: match[2],
    points: [...match[1].matchAll(/[ML]\s+([0-9.]+)\s+([0-9.]+)/g)].map((point) => ({ x: Number(point[1]), y: Number(point[2]) })),
  }))

  const issues = []
  const overlaps = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y

  for (const label of labels) {
    for (const node of nodes) {
      if (overlaps(label, node)) issues.push(`标签「${label.edge}」压住节点 ${node.id}`)
    }
  }

  const segments = []
  for (const edge of edges) {
    for (let index = 0; index < edge.points.length - 1; index++) {
      segments.push({ id: edge.id, a: edge.points[index], b: edge.points[index + 1] })
    }
  }

  for (const edge of edges) {
    for (const node of nodes) {
      const box = { x1: node.x + 4, y1: node.y + 4, x2: node.x + node.w - 4, y2: node.y + node.h - 4 }
      for (let index = 0; index < edge.points.length - 1; index++) {
        const a = edge.points[index]
        const b = edge.points[index + 1]
        const through =
          a.x === b.x
            ? a.x > box.x1 && a.x < box.x2 && Math.max(a.y, b.y) > box.y1 && Math.min(a.y, b.y) < box.y2
            : a.y > box.y1 && a.y < box.y2 && Math.max(a.x, b.x) > box.x1 && Math.min(a.x, b.x) < box.x2
        if (through) issues.push(`连线 ${edge.id} 从节点 ${node.id} 内部穿过`)
      }
    }
  }

  for (let i = 0; i < segments.length; i++) {
    for (let j = i + 1; j < segments.length; j++) {
      const s = segments[i]
      const t = segments[j]
      if (s.id === t.id) continue
      const sVertical = s.a.x === s.b.x
      const tVertical = t.a.x === t.b.x
      if (sVertical !== tVertical) continue
      if (sVertical && s.a.x !== t.a.x) continue
      if (!sVertical && s.a.y !== t.a.y) continue
      const low = sVertical ? Math.max(Math.min(s.a.y, s.b.y), Math.min(t.a.y, t.b.y)) : Math.max(Math.min(s.a.x, s.b.x), Math.min(t.a.x, t.b.x))
      const high = sVertical ? Math.min(Math.max(s.a.y, s.b.y), Math.max(t.a.y, t.b.y)) : Math.min(Math.max(s.a.x, s.b.x), Math.max(t.a.x, t.b.x))
      if (high - low > 4) issues.push(`连线 ${s.id} 与 ${t.id} 共线重叠 ${(high - low).toFixed(0)}px`)
    }
  }

  for (let i = 0; i < edges.length; i++) {
    for (let j = i + 1; j < edges.length; j++) {
      const contact = edgeContact(edges[i], edges[j])
      if (contact) issues.push(`连线 ${edges[i].id} 与 ${edges[j].id} ${contact}（交叉/共点的线读起来像同一条）`)
    }
  }

  return issues
}

function checkLayout(source, label, file, key) {
  if (!RENDERER_TITLE.test(source)) return
  const truncated = (source.match(/…/g) ?? []).length
  if (truncated > 0) {
    fail(`${label}：${truncated} 处文字被截断成「…」——缩短 sublabel / tag，或把 size 加宽 —— ${file}`)
  }
  const tops = [...source.matchAll(NODE_RECT)].map((match) => Number(match[3]))
  if (tops.length > 0 && Math.min(...tops) < 60) {
    fail(`${label}：首行节点 y=${Math.min(...tops)} < 60，会压住标题（标题基线 y=42）—— 首行 y 至少 60 —— ${file}`)
  }
  const issues = layoutIssues(source)
  if (issues.length === 0) return
  const baselined = LAYOUT_BASELINE.get(key)
  if (baselined) {
    notes.push(`基线内（${baselined}）：${key} 仍有 ${issues.length} 处版面问题待重排`)
    return
  }
  for (const issue of issues) fail(`${label}：${issue} —— ${file}`)
}

// 扫描范围：每个示例的 diagrams/ + 根 diagrams/（仓库自身那两张图）。
// 根目录的 README 就是仓根 README.md，所以「图必须被 README 引用」这条对它们同样成立。
const TARGETS = [
  ...readdirSync(EXAMPLES).sort().map((example) => ({
    label: example,
    dir: join(EXAMPLES, example),
    readme: join(EXAMPLES, example, 'README.md'),
  })),
  { label: '根 diagrams', dir: ROOT, readme: join(ROOT, 'README.md') },
]

for (const target of TARGETS) {
  const example = target.label
  const exampleDir = target.dir
  const diagramsDir = join(exampleDir, 'diagrams')
  if (!existsSync(diagramsDir)) continue

  const files = readdirSync(diagramsDir)
  const svgFiles = files.filter((file) => file.endsWith('.svg'))
  const htmlFiles = files.filter((file) => file.endsWith('.html'))
  const irFiles = files.filter((file) => file.endsWith('.json'))

  // 1) 三件套齐平
  for (const ir of irFiles) {
    const base = ir.replace(/\.[a-z]+\.json$/, '')
    if (!svgFiles.includes(`${base}.svg`)) fail(`${example}：${ir} 缺同名 SVG`)
    if (!htmlFiles.includes(`${base}.html`)) fail(`${example}：${ir} 缺同名 HTML`)
  }
  for (const svg of svgFiles) {
    const base = svg.replace(/\.svg$/, '')
    const hasIr = irFiles.some((ir) => ir.replace(/\.[a-z]+\.json$/, '') === base)
    if (!hasIr) fail(`${example}：${svg} 没有对应的 IR（IR 才是事实源）`)
  }
  for (const html of htmlFiles) {
    const base = html.replace(/\.html$/, '')
    const hasIr = irFiles.some((ir) => ir.replace(/\.[a-z]+\.json$/, '') === base)
    if (!hasIr) fail(`${example}：${html} 没有对应的 IR（IR 才是事实源）`)
  }

  // 2) IR 合法
  for (const ir of irFiles) {
    const irPath = join(diagramsDir, ir)
    let data
    try {
      data = JSON.parse(readFileSync(irPath, 'utf8'))
    } catch (error) {
      fail(`${example}：${ir} 不是合法 JSON（${error.message}）`)
      continue
    }
    const ids = new Set((data.components ?? []).map((component) => component.id))
    for (const component of data.components ?? []) {
      if (!TYPES.includes(component.type)) {
        fail(`${example}：${ir} 里 type="${component.type}" 不在规范词表内（${TYPES.join(' / ')}）`)
      }
      if (!component.pos || !component.size) {
        fail(`${example}：${ir} 里组件 ${component.id} 缺 pos / size（渲染器要靠它定位）`)
      }
    }
    // frames 是容器/子树框（画在节点背后），不算节点：只查 id 唯一、pos/size、tone 词表
    const frameIds = new Set((data.frames ?? []).map((frame) => frame.id))
    for (const frame of data.frames ?? []) {
      if (!frame.id) fail(`${example}：${ir} 里有 frame 缺 id`)
      if (ids.has(frame.id)) fail(`${example}：${ir} 里 frame ${frame.id} 与节点 id 重名`)
      if (!frame.pos || !frame.size) fail(`${example}：${ir} 里 frame ${frame.id} 缺 pos / size`)
      if (!FRAME_TONES.includes(frame.tone ?? 'frame')) {
        fail(`${example}：${ir} 里 frame ${frame.id} 的 tone="${frame.tone}" 不在词表内（${FRAME_TONES.join(' / ')}）`)
      }
    }
    for (const connection of data.connections ?? []) {
      if (!ids.has(connection.from) && !frameIds.has(connection.from)) {
        fail(`${example}：${ir} 的连线 ${connection.id} 的起点 ${connection.from} 不存在`)
      }
      if (!ids.has(connection.to) && !frameIds.has(connection.to)) {
        fail(`${example}：${ir} 的连线 ${connection.id} 的终点 ${connection.to} 不存在`)
      }
    }
  }

  // 3) 用色合规
  for (const svg of svgFiles) {
    checkPalette(readFileSync(join(diagramsDir, svg), 'utf8'), `${example} SVG`, svg)
  }
  for (const html of htmlFiles) {
    checkPalette(readFileSync(join(diagramsDir, html), 'utf8'), `${example} HTML`, html)
  }

  // 3.5) 图面布局：文字不截断、标题不被首行节点压住
  for (const svg of svgFiles) {
    checkLayout(readFileSync(join(diagramsDir, svg), 'utf8'), `${example} SVG`, svg, `${example}/${svg}`)
  }

  // 4) README 对得上
  const readmePath = target.readme
  if (existsSync(readmePath)) {
    const readme = readFileSync(readmePath, 'utf8')
    for (const match of readme.matchAll(/diagrams\/([\w.-]+\.svg)/g)) {
      if (!svgFiles.includes(match[1])) {
        fail(`${example}：README 引用了不存在的图 diagrams/${match[1]}`)
      }
    }
    for (const svg of svgFiles) {
      if (!readme.includes(`diagrams/${svg}`)) {
        fail(`${example}：${svg} 没有被 README 引用（示例里的图都要在 README 里可见）`)
      }
    }
  }
}

if (problems.length > 0) {
  console.error(`✗ DIAGRAM_CHECK_FAILED ${problems.length} 处`)
  for (const problem of problems) console.error(`  · ${problem}`)
  process.exit(1)
}
const noteText = notes.length > 0 ? ` ${notes.join(' ')}` : ''
console.log(`DIAGRAM_CHECK_OK 三件套齐平 · type 词表与色板一致 · 图面不截断不压标题 · 标签不压节点 · 连线不穿盒不共线不交叉 · README 引用对得上${noteText}`)
