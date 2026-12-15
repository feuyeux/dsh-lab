#!/usr/bin/env node
/**
 * diagram-render.mjs —— 把 IR 渲染成 SVG（README 嵌的那份）与 HTML（交互版）。
 *
 * 本仓的示意图以 **IR 为事实源**：
 *   examples/<示例>/diagrams/<slug>.<type>.json   # IR：节点、连线、图例、标题
 *        │ 本脚本
 *        ├─> diagrams/<slug>.svg                  # 静态图，README 内嵌
 *        └─> diagrams/<slug>.html                 # 交互版（内嵌同一份 SVG + 明暗主题切换）
 *
 * 用法：
 *   node runtime/diagram-render.mjs <示例目录|.> <slug> [architecture|workflow|sequence|lifecycle]
 *   node runtime/diagram-render.mjs examples/C04-cordis-isolate-demo isolate-domains architecture
 *   node runtime/diagram-render.mjs . stack-rings architecture          # 根 diagrams/
 *
 * 配色走 runtime/diagram-palette.mjs 的规范色板，不在本文件里挑颜色。
 *
 * 产出要满足 runtime/diagram-arrows.mjs 的走线约定，否则 `pnpm diagram:arrows:check` 会报错：
 *   1. 纯直线折线：只用 M / L，没有贝塞尔；
 *   2. 端点贴边框：起点落在源盒边框、终点落在目标盒边框；
 *   3. 垂直进出：首段垂直于出发边、末段垂直于到达边；
 *   4. 不穿盒、不贴边：线段不穿节点内部，也不沿节点边框平行擦过；
 *   5. 落点不重合：同一目标边上的两个箭头错开；
 *   6. 标签跟线：标签底色不压连线、不压节点。
 *
 * DOM 契约（diagram-arrows.mjs 按这些标记解析，不要改）：
 *   节点：<g id="node-<id>"> 里第一个 <rect x y width height> 是盒子；
 *   连线：<path marker-end data-edge-id data-edge-from data-edge-to d="M .. L ..">；
 *   标签：<g data-edge-id> 里第一个 <rect> 是底色、<text> 是字。
 *
 * 容器与树（IR 可选段，画在节点背后）：
 *   frames[]   { id, label?, sublabel?, pos, size, tone? } —— 嵌套的「谁包住谁」。
 *              tone: frame（虚线根框）| frame-subtree（子树）| frame-fiber（Fiber 容器）。
 *              frames 不是节点：连线可以落在 frame 边框上（容器端点），
 *              但走线门禁只把 components 当「盒子」，穿 frame 不算穿盒。
 *   annotations[] { text, pos, size?: heading|caption|mono, anchor? } —— 列标题 / 旁注。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NEUTRALS, PALETTE, STATE_PALETTE, colorsOf } from './diagram-palette.mjs'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

const exampleName = process.argv[2]
const slug = process.argv[3]
const type = process.argv[4] ?? 'architecture'
if (!exampleName || !slug) {
  console.error('用法: node runtime/diagram-render.mjs <示例目录|仓库内目录> <slug> [type]')
  process.exit(2)
}

// 目标目录：先按「仓库根下的相对路径」找（支持根 diagrams/），找不到再按「examples/ 下的示例名」找。
const rootRelative = resolve(ROOT, exampleName)
const exampleDir = existsSync(rootRelative) ? rootRelative : resolve(ROOT, 'examples', exampleName)
const irPath = resolve(exampleDir, 'diagrams', `${slug}.${type}.json`)
const svgPath = resolve(exampleDir, 'diagrams', `${slug}.svg`)
const htmlPath = resolve(exampleDir, 'diagrams', `${slug}.html`)

if (!existsSync(irPath)) {
  console.error(`找不到 IR: ${irPath}`)
  process.exit(2)
}

const ir = JSON.parse(readFileSync(irPath, 'utf8'))

/* --------------------------------------------------------------- 几何 --- */

const GAP = 10 // 折线拐角的最小臂长 / 与节点边框的最小间距
const PAD = 4 // 判定「穿进节点内部」时对盒子内缩的像素
const EPS = 0.01

function boxOf(component) {
  const [x, y] = component.pos
  const [w, h] = component.size
  return { x, y, w, h, cx: x + w / 2, cy: y + h / 2 }
}

/** 盒子的某一边上的锚点（端点贴边框）。 */
function anchor(box, side) {
  switch (side) {
    case 'top': return { x: box.cx, y: box.y }
    case 'bottom': return { x: box.cx, y: box.y + box.h }
    case 'left': return { x: box.x, y: box.cy }
    default: return { x: box.x + box.w, y: box.cy }
  }
}

const OUTWARD = {
  top: { x: 0, y: -1 },
  bottom: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
}

/** 两侧朝向对方时的自动选边：先看横向差，再看纵向差。 */
function autoSides(from, to) {
  const dx = to.cx - from.cx
  const dy = to.cy - from.cy
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? ['right', 'left'] : ['left', 'right']
  }
  return dy >= 0 ? ['bottom', 'top'] : ['top', 'bottom']
}

/** 线段是否穿进某个盒子内部（端点所在的盒子除外）。 */
function crossesBox(points, box, exclude) {
  if (exclude && exclude.has(box.id)) return false
  const x1 = box.x + PAD
  const y1 = box.y + PAD
  const x2 = box.x + box.w - PAD
  const y2 = box.y + box.h - PAD
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]
    const b = points[i + 1]
    if (a.x === b.x) {
      if (a.x > x1 && a.x < x2) {
        const lo = Math.min(a.y, b.y)
        const hi = Math.max(a.y, b.y)
        if (hi > y1 && lo < y2) return true
      }
    } else if (a.y > y1 && a.y < y2) {
      const lo = Math.min(a.x, b.x)
      const hi = Math.max(a.x, b.x)
      if (hi > x1 && lo < x2) return true
    }
  }
  return false
}

/**
 * 去掉重复点与共线中间点——退化情形（首尾同轴）应当直接是直线，
 * 留着冗余点会被 diagram-arrows 的「纯直线折线」判违规。
 */
function simplify(points) {
  const deduped = []
  for (const point of points) {
    const last = deduped[deduped.length - 1]
    if (last && Math.abs(last.x - point.x) < EPS && Math.abs(last.y - point.y) < EPS) continue
    deduped.push(point)
  }
  const result = []
  for (const point of deduped) {
    const previous = result[result.length - 1]
    const next = deduped[deduped.indexOf(point) + 1]
    if (previous && next) {
      const sameVertical = Math.abs(previous.x - point.x) < EPS && Math.abs(point.x - next.x) < EPS
      const sameHorizontal = Math.abs(previous.y - point.y) < EPS && Math.abs(point.y - next.y) < EPS
      if (sameVertical || sameHorizontal) continue
    }
    result.push(point)
  }
  return result.length >= 2 ? result : deduped
}

/**
 * 正交折线：首段垂直于出发边、末段垂直于到达边，端点贴边框。
 *
 * 做法：两端各留一截短桩（沿边的法线向外），中间用一段正交路径接上。
 *   E（贴源边框）→ 源法线短桩 → 正交中段 → 目标法线短桩 → T（贴目标边框）
 * 中段只有两种拐法（先横后竖 / 先竖后横），挨个试，取不穿盒的那个。
 */
function route(from, to, fromSide, toSide, allBoxes, anchors) {
  const sides = autoSides(from, to)
  const start = fromSide ?? sides[0]
  const end = toSide ?? sides[1]
  const startPoint = reserveAnchor(anchors, from, start, anchor(from, start))
  const endPoint = reserveAnchor(anchors, to, end, anchor(to, end))

  const exitDir = OUTWARD[start]
  const entryDir = OUTWARD[end]
  const stub = 14
  const p1 = { x: startPoint.x + exitDir.x * stub, y: startPoint.y + exitDir.y * stub }
  const p2 = { x: endPoint.x + entryDir.x * stub, y: endPoint.y + entryDir.y * stub }

  const exclude = new Set([from.id, to.id])
  const middles = [
    [p1, { x: p2.x, y: p1.y }, p2],
    [p1, { x: p1.x, y: p2.y }, p2],
  ]
  for (const middle of middles) {
    const points = [startPoint, p1, ...middle.slice(1, -1), p2, endPoint]
    const blocked = allBoxes.some((box) => crossesBox(points, box, exclude))
    if (!blocked) return { points: simplify(points), start, end }
  }
  const fallback = [startPoint, p1, ...middles[0].slice(1, -1), p2, endPoint]
  return { points: simplify(fallback), start, end }
}

/** 同一节点同一条边上落多个箭头时错开落点（不重合）。 */
function reserveAnchor(anchors, box, side, point) {
  const key = `${box.id}:${side}`
  const used = anchors.get(key) ?? 0
  anchors.set(key, used + 1)
  if (used === 0) return point
  const shift = used * 8 * (used % 2 === 1 ? 1 : -1)
  if (side === 'top' || side === 'bottom') return { x: point.x + shift, y: point.y }
  return { x: point.x, y: point.y + shift }
}

/* --------------------------------------------------------------- 排版 --- */

/** 粗略字宽：CJK 按一个字宽，ASCII 按 0.58 个字宽。 */
function textWidth(text, fontSize) {
  let width = 0
  for (const ch of String(text ?? '')) {
    width += ch.charCodeAt(0) > 0x7f ? fontSize : fontSize * 0.58
  }
  return width
}

/** 超宽就截断加省略号——图里的字不许溢盒子。 */
function fitText(text, maxWidth, fontSize) {
  const value = String(text ?? '')
  if (textWidth(value, fontSize) <= maxWidth) return value
  let result = ''
  for (const ch of value) {
    if (textWidth(result + ch, fontSize) > maxWidth - fontSize * 0.6) break
    result += ch
  }
  return `${result}…`
}

function escapeXml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 没有 pos 就按行排：每行 NODE_PER_ROW 个。 */
function autoLayout(components) {
  const perRow = 3
  const width = 260
  const height = 86
  const gapX = 90
  const gapY = 70
  components.forEach((component, index) => {
    const row = Math.floor(index / perRow)
    const column = index % perRow
    const x = 60 + column * (width + gapX)
    const y = 90 + row * (height + gapY)
    component.pos = [x, y]
    component.size = [width, height]
  })
}

/* --------------------------------------------------------------- 渲染 --- */

function styleBlock() {
  const rules = []
  for (const [type, themes] of Object.entries(PALETTE)) {
    rules.push(`.c-${type} { fill: ${themes.light.fill}; stroke: ${themes.light.stroke}; }`)
    rules.push(`:is([data-theme="dark"] svg[data-node-ui], svg[data-node-ui][data-theme="dark"]) [data-node-id] > rect.c-${type} { fill: ${themes.dark.fill}; stroke: ${themes.dark.stroke}; }`)
  }
  for (const [type, theme] of Object.entries(STATE_PALETTE)) {
    rules.push(`.c-${type} { fill: ${theme.fill}; stroke: ${theme.stroke}; }`)
  }
  rules.push(`.c-grid { stroke: ${NEUTRALS.hairline}; fill: none; }`)
  rules.push(`.c-mask { fill: ${NEUTRALS.paper}; stroke: none; }`)
  rules.push('svg[data-node-ui] [data-node-id] > rect { stroke-width: 1.5px; }')
  rules.push('.a-default { fill: none; stroke: #64748b; stroke-width: 1.5px; }')
  rules.push('.a-emphasis { fill: none; stroke: #0f172a; stroke-width: 2px; }')
  rules.push('.a-dashed { fill: none; stroke: #64748b; stroke-width: 1.5px; stroke-dasharray: 5 4; }')
  rules.push('.a-plain { fill: none; stroke: #94a3b8; stroke-width: 1.2px; }')
  // 容器 / 树：全是「框住 = 挂在这里面」，用填充不透明度分层，不新增色值
  rules.push('.c-frame { fill: none; stroke: #64748b; stroke-width: 1.2px; stroke-dasharray: 6 5; }')
  rules.push('.c-frame-root { fill: none; stroke: #94a3b8; stroke-width: 1.2px; stroke-dasharray: 3 4; }')
  rules.push('.c-frame-key { fill: none; stroke: #64748b; stroke-width: 1px; stroke-dasharray: 3 2; }')
  rules.push('.c-frame-subtree { fill: rgba(148, 163, 184, 0.18); fill-opacity: 0.35; stroke: #64748b; stroke-width: 1.2px; }')
  rules.push('.c-frame-fiber { fill: rgba(52, 211, 153, 0.18); fill-opacity: 0.35; stroke: #059669; stroke-width: 1.2px; }')
  rules.push(`:is([data-theme="dark"] svg[data-node-ui], svg[data-node-ui][data-theme="dark"]) [data-frame-id] > rect.c-frame-subtree { fill: #ebedf0; fill-opacity: 0.12; stroke: #8f9bab; }`)
  rules.push(`:is([data-theme="dark"] svg[data-node-ui], svg[data-node-ui][data-theme="dark"]) [data-frame-id] > rect.c-frame-fiber { fill: #dff1ec; fill-opacity: 0.14; stroke: #4bb393; }`)
  rules.push('.t-frame { font-size: 11px; font-weight: 600; fill: #334155; }')
  rules.push('.t-frame-sub { font-size: 10px; fill: #64748b; }')
  rules.push('.t-anno { font-size: 13px; font-weight: 600; fill: #0f172a; }')
  rules.push('.t-anno-cap { font-size: 11px; fill: #64748b; }')
  rules.push('.t-label { font-size: 14px; font-weight: 600; fill: #0f172a; }')
  rules.push('.t-sub { font-size: 10.5px; fill: #475569; }')
  rules.push('.t-tag { font-size: 10px; fill: #94a3b8; }')
  rules.push('.t-type { font-size: 9px; letter-spacing: 0.08em; }')
  rules.push('.t-title { font-size: 15px; font-weight: 600; fill: #0f172a; }')
  rules.push('.t-legend { font-size: 11px; fill: #475569; }')
  rules.push('.t-edge { font-size: 10px; fill: #334155; }')
  rules.push('.t-edge-bg { fill: #ffffff; fill-opacity: 0.92; stroke: #e5e7eb; stroke-width: 0.5px; }')
  rules.push('.t-mono { font-family: \'JetBrains Mono\', ui-monospace, SFMono-Regular, Menlo, Consolas, \'DejaVu Sans Mono\', \'Liberation Mono\', \'Noto Sans Mono CJK SC\', \'PingFang SC\', \'Hiragino Sans GB\', \'Microsoft YaHei\', monospace; }')
  rules.push('.t-sans { font-family: -apple-system, BlinkMacSystemFont, \'Segoe UI\', \'Noto Sans CJK SC\', \'PingFang SC\', \'Hiragino Sans GB\', \'Microsoft YaHei\', sans-serif; }')
  return rules.join('\n')
}

function markerBlock() {
  return [
    '<marker id="arrowhead" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">',
    '<path d="M 0 0 L 10 5 L 0 10 z" fill="#64748b"></path>',
    '</marker>',
    '<marker id="arrowhead-emphasis" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">',
    '<path d="M 0 0 L 10 5 L 0 10 z" fill="#0f172a"></path>',
    '</marker>',
    '<marker id="arrowhead-dashed" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">',
    '<path d="M 0 0 L 10 5 L 0 10 z" fill="#64748b"></path>',
    '</marker>',
  ].join('\n')
}

function renderNode(component, showTypeBadge) {
  const box = boxOf(component)
  const theme = colorsOf(component.type) ?? { fill: NEUTRALS.laneFill, stroke: NEUTRALS.muted }
  const parts = []
  parts.push(`<g id="node-${component.id}" data-node-id="${component.id}">`)
  parts.push(`<title>${escapeXml([component.label, component.sublabel, component.tag].filter(Boolean).join(' · '))}</title>`)
  parts.push(`<rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" rx="8" class="c-${component.type}" stroke-width="1.5"></rect>`)
  const inner = box.w - 32
  parts.push(`<text x="${box.x + 16}" y="${box.y + 26}" class="t-label t-sans">${escapeXml(fitText(component.label, inner, 14))}</text>`)
  if (component.sublabel) {
    parts.push(`<text x="${box.x + 16}" y="${box.y + 46}" class="t-sub t-sans">${escapeXml(fitText(component.sublabel, inner, 10.5))}</text>`)
  }
  if (component.tag) {
    parts.push(`<text x="${box.x + 16}" y="${box.y + 64}" class="t-tag t-mono">${escapeXml(fitText(component.tag, inner, 10))}</text>`)
  }
  if (showTypeBadge) {
    parts.push(`<text x="${box.x + box.w - 14}" y="${box.y + 22}" class="t-type t-mono" text-anchor="end" fill="${theme.stroke}">${escapeXml(component.type.toUpperCase())}</text>`)
  }
  parts.push('</g>')
  return parts.join('\n')
}

/** 容器 / 子树框：画在连线和节点背后，只表达「框住 = 挂在这里面」。 */
function renderFrame(frame) {
  const box = boxOf(frame)
  const tone = frame.tone ?? 'frame'
  const parts = []
  parts.push(`<g class="frame" data-frame-id="${frame.id}">`)
  parts.push(`<rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" rx="14" class="c-${tone}"></rect>`)
  if (frame.label) {
    parts.push(`<text x="${box.x + 16}" y="${box.y + 24}" class="t-frame t-sans">${escapeXml(frame.label)}</text>`)
  }
  if (frame.sublabel) {
    parts.push(`<text x="${box.x + 16}" y="${box.y + 40}" class="t-frame-sub t-sans">${escapeXml(frame.sublabel)}</text>`)
  }
  parts.push('</g>')
  return parts.join('\n')
}

/** 旁注：列标题 / 树头说明。不是节点，不参与任何几何判定。 */
function renderAnnotation(annotation) {
  const [x, y] = annotation.pos
  const style = annotation.size === 'caption' ? 't-anno-cap t-sans' : annotation.size === 'mono' ? 't-anno-cap t-mono' : 't-anno t-sans'
  const textAnchor = annotation.anchor === 'middle' ? ' text-anchor="middle"' : annotation.anchor === 'end' ? ' text-anchor="end"' : ''
  return `<text x="${x}" y="${y}" class="${style}"${textAnchor}>${escapeXml(annotation.text)}</text>`
}

function renderEdge(connection, points) {
  const d = points.map((point, index) => `${index === 0 ? 'M' : 'L'} ${round(point.x)} ${round(point.y)}`).join(' ')
  const variant = connection.variant ?? 'default'
  const marker = variant === 'emphasis' ? 'arrowhead-emphasis' : variant === 'dashed' ? 'arrowhead-dashed' : 'arrowhead'
  // plain：无箭头（树形连线 / 汇合线），不参与走线门禁
  const markerAttr = variant === 'plain' ? '' : ` marker-end="url(#${marker})"`
  const lineClass = variant === 'plain' ? 'a-plain' : variant === 'emphasis' ? 'a-emphasis' : variant === 'dashed' ? 'a-dashed' : 'a-default'
  const parts = []
  parts.push(`<path d="${d}"${markerAttr} data-edge-id="${connection.id}" data-edge-from="${connection.from}" data-edge-to="${connection.to}" class="${lineClass}"></path>`)
  if (connection.label) {
    const spot = labelSpot(points)
    const width = textWidth(connection.label, 10) + 12
    const height = 16
    const x = spot.x - width / 2
    const y = spot.y - height / 2
    parts.push(`<g data-edge-id="${connection.id}">`)
    parts.push(`<rect x="${round(x)}" y="${round(y)}" width="${round(width)}" height="${height}" rx="3" class="t-edge-bg"></rect>`)
    parts.push(`<text x="${round(spot.x)}" y="${round(spot.y + 3.5)}" text-anchor="middle" class="t-edge t-sans">${escapeXml(connection.label)}</text>`)
    parts.push('</g>')
  }
  return parts.join('\n')
}

/** 标签落在最长一段的中点（标签跟线）。 */
function labelSpot(points) {
  let best = null
  let bestLength = -1
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]
    const b = points[i + 1]
    const length = Math.abs(a.x - b.x) + Math.abs(a.y - b.y)
    if (length > bestLength) {
      bestLength = length
      best = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
    }
  }
  return best
}

function round(value) {
  return Math.round(value * 100) / 100
}

function renderLegend(legend, usedTypes, x, y) {
  const parts = []
  const entries = Object.entries(legend?.entries ?? {}).filter(([type]) => usedTypes.has(type))
  if (entries.length === 0) return { markup: '', height: 0 }
  parts.push('<g id="legend">')
  let cursor = x
  for (const [type, entry] of entries) {
    const theme = colorsOf(type) ?? { fill: NEUTRALS.laneFill, stroke: NEUTRALS.muted }
    const swatch = type === 'frame' ? 'c-frame-key' : `c-${type}`
    parts.push(`<rect x="${round(cursor)}" y="${round(y - 9)}" width="12" height="12" rx="3" class="${swatch}" stroke-width="1"></rect>`)
    parts.push(`<text x="${round(cursor + 18)}" y="${round(y + 1)}" class="t-legend t-sans">${escapeXml(entry.label ?? type)}</text>`)
    cursor += 26 + textWidth(entry.label ?? type, 11)
  }
  parts.push('</g>')
  return { markup: parts.join('\n'), height: 40 }
}

function renderSvg() {
  const components = ir.components ?? []
  if (components.some((component) => !component.pos)) autoLayout(components)
  const frames = ir.frames ?? []
  const annotations = ir.annotations ?? []
  const nodeBoxes = components.map((component) => ({ ...boxOf(component), id: component.id }))
  const frameBoxes = frames.map((frame) => ({ ...boxOf(frame), id: frame.id }))
  // 端点可以是节点，也可以是容器框；但「不穿盒」只对节点判定——容器本来就该被穿过。
  const endpoints = [...nodeBoxes, ...frameBoxes]
  const showTypeBadge = ir.meta?.showTypeBadge !== false

  const anchors = new Map()
  const edges = (ir.connections ?? []).map((connection) => {
    const from = endpoints.find((box) => box.id === connection.from)
    const to = endpoints.find((box) => box.id === connection.to)
    if (!from || !to) {
      console.error(`连线 ${connection.id} 的端点不存在：${connection.from} → ${connection.to}`)
      return null
    }
    return { connection, ...route(from, to, connection.fromSide, connection.toSide, nodeBoxes, anchors) }
  }).filter(Boolean)

  const allBoxes = [...nodeBoxes, ...frameBoxes]
  const minX = Math.min(...allBoxes.map((box) => box.x))
  const minY = Math.min(...allBoxes.map((box) => box.y))
  const maxX = Math.max(...allBoxes.map((box) => box.x + box.w))
  const maxY = Math.max(...allBoxes.map((box) => box.y + box.h))
  const usedTypes = new Set(components.map((component) => component.type))
  if (frames.length > 0) usedTypes.add('frame')
  const legendMarkup = renderLegend(ir.meta?.legend, usedTypes, 60, 0)
  const legendY = maxY + 46
  const authoredWidth = ir.meta?.viewBox?.[0] ?? 0
  const authoredHeight = ir.meta?.viewBox?.[1] ?? 0
  // 内容超出作者给的 viewBox 就撑开，不裁切；比作者给的宽就照用（留白是有意为之）。
  const width = Math.max(authoredWidth, Math.ceil(maxX + 60))
  const height = Math.max(authoredHeight, Math.ceil(legendY + 24))

  const parts = []
  parts.push('<?xml version="1.0" encoding="UTF-8"?>')
  parts.push(`<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg" data-node-ui="1">`)
  parts.push('<defs>')
  parts.push('<pattern id="grid" width="40" height="40" patternUnits="userSpaceOnUse">')
  parts.push('<path d="M 40 0 L 0 0 0 40" class="c-grid" stroke-width="0.5"></path>')
  parts.push('</pattern>')
  parts.push(markerBlock())
  parts.push('</defs>')
  parts.push(`<style>\n${styleBlock()}\n</style>`)
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="${NEUTRALS.paper}"></rect>`)
  parts.push('<rect width="100%" height="100%" fill="url(#grid)"></rect>')
  parts.push(`<text x="60" y="42" class="t-title t-sans">${escapeXml(ir.meta?.title ?? slug)}</text>`)
  // 层序：容器底 → 旁注 → 连线 → 节点（节点永远压在容器和自己的连线上）
  for (const frame of frames) parts.push(renderFrame(frame))
  for (const annotation of annotations) parts.push(renderAnnotation(annotation))
  for (const edge of edges) parts.push(renderEdge(edge.connection, edge.points))
  for (const component of components) parts.push(renderNode(component, showTypeBadge))
  if (legendMarkup.markup) {
    parts.push(renderLegend(ir.meta?.legend, usedTypes, 60, legendY).markup)
  }
  parts.push('</svg>')
  return parts.join('\n')
}

function renderHtml(svg) {
  const title = ir.meta?.title ?? slug
  const notes = ir.meta?.notes ?? []
  const parts = []
  parts.push('<!DOCTYPE html>')
  parts.push('<html lang="zh-CN">')
  parts.push('<head>')
  parts.push('<meta charset="UTF-8">')
  parts.push('<meta name="viewport" content="width=device-width, initial-scale=1">')
  parts.push(`<title>${escapeXml(title)}</title>`)
  parts.push(`<style>\n${styleBlock()}\nhtml, body { margin: 0; padding: 0; background: #f8fafc; color: #0f172a; }\nbody { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans CJK SC', 'PingFang SC', sans-serif; }\n.wrap { max-width: 1240px; margin: 0 auto; padding: 32px 24px 64px; }\n.toolbar { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 16px; }\nh1 { font-size: 18px; margin: 0; }\nbutton { border: 1px solid #cbd5e1; background: #ffffff; color: #334155; border-radius: 6px; padding: 6px 12px; font-size: 13px; cursor: pointer; }\nbutton:hover { border-color: #94a3b8; }\n.card { background: #ffffff; border: 1px solid #e5e7eb; border-radius: 10px; overflow: auto; }\n.card svg { display: block; width: 100%; height: auto; }\n.notes { margin: 20px 0 0; padding-left: 20px; color: #475569; font-size: 13px; line-height: 1.7; }\n[data-theme="dark"] body, body[data-theme="dark"] { background: #0f172a; color: #e2e8f0; }\nbody[data-theme="dark"] .card { background: #111827; border-color: #334155; }\nbody[data-theme="dark"] h1 { color: #e2e8f0; }\n</style>`)
  parts.push('</head>')
  parts.push('<body data-node-ui="1">')
  parts.push('<div class="wrap">')
  parts.push('<div class="toolbar">')
  parts.push(`<h1>${escapeXml(title)}</h1>`)
  parts.push('<button id="toggle" type="button">切换明暗</button>')
  parts.push('</div>')
  parts.push('<div class="card">')
  parts.push(svg)
  parts.push('</div>')
  if (notes.length > 0) {
    parts.push('<ul class="notes">')
    for (const note of notes) parts.push(`<li>${escapeXml(note)}</li>`)
    parts.push('</ul>')
  }
  parts.push('</div>')
  parts.push('<script>')
  parts.push("document.getElementById('toggle').addEventListener('click', function () {")
  parts.push("  var body = document.body")
  parts.push("  body.dataset.theme = body.dataset.theme === 'dark' ? '' : 'dark'")
  parts.push('})')
  parts.push('</script>')
  parts.push('</body>')
  parts.push('</html>')
  return parts.join('\n')
}

const svg = renderSvg()
writeFileSync(svgPath, svg, 'utf8')
writeFileSync(htmlPath, renderHtml(svg), 'utf8')
console.log(`✓ ${exampleName}/diagrams/${slug}.{svg,html}  节点 ${(ir.components ?? []).length} · 连线 ${(ir.connections ?? []).length} · ${(readFileSync(svgPath).byteLength / 1024).toFixed(0)}KB`)
