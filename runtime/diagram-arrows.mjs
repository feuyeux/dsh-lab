#!/usr/bin/env node
/**
 * diagram-arrows.mjs —— 把 archify 产出的箭头几何收敛到本仓库的画图约定。
 *
 * 约定（对应 README「示例配图」一节的箭头规则）：
 *   1. 纯直线折线：去掉 archify 的 L+Q+L 8/10px 圆角钩子；
 *   2. 去掉重复路径点；
 *   3. 端点必须落在节点边框上，首段垂直于出发边、末段垂直于到达边
 *      （切向贴边的对角线一律重排成正交折线）；
 *   4. 走线不穿节点内部、不贴节点边框、不压其他连线的标签；
 *   5. 两个箭头不落在同一点（同点则沿边错开）；
 *   6. 被重排的连线，标签跟到线旁，不飘在半空。
 *
 * archify 的坑：连接件写 {"route":"straight"} 时，它把端点钉在两条边的
 * 「中点」上；当源/目标是斜对角摆放时，这条直线会以近乎相切的角度贴着
 * 边框出发/到达。所以生成之后必须再跑一遍本脚本。
 *
 * 用法：
 *   node runtime/diagram-arrows.mjs examples            # 递归修 examples/**\/diagrams/*.html（同名 .svg 一起改）
 *   node runtime/diagram-arrows.mjs --check examples    # 只检查不写盘；需要改就 exit 1（CI 用）
 *   node runtime/diagram-arrows.mjs --dry-run FILE...   # 打印将要做出的改动
 *   node runtime/diagram-arrows.mjs FILE.html ...       # 单文件；同目录同名 .svg 会同步
 *
 * 作为模块：
 *   import { normalizeDiagram } from './diagram-arrows.mjs'
 *   const result = normalizeDiagram(htmlPath, { write: true })
 *   // -> { changed, edges, warnings: string[], report: string[] }
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const GAP = 10 // 折线拐角的最小臂长 / 与节点边框的最小间距
const PAD = 4 // 判定「穿进节点内部」时对盒子内缩的像素
const MIN_CORNER = 16 // 端点距盒子圆角的最小距离
const LABEL_KEEP = 30 // 标签离新线不超过这个距离就不动
const LABEL_GAP = 5 // 标签与线的间距
const EPS = 0.01

/* ------------------------------------------------------------------ 路径 - */

function parsePath(d) {
  const cmds = []
  for (const m of d.matchAll(/([MLQHVCZ])([^MLQHVCZ]*)/g)) {
    const nums = [...m[2].matchAll(/-?\d+(?:\.\d+)?/g)].map((x) => Number(x[0]))
    cmds.push([m[1], nums])
  }
  return cmds
}

function dedupe(pts) {
  const out = []
  for (const p of pts) {
    const last = out[out.length - 1]
    if (!last || Math.abs(p[0] - last[0]) > EPS || Math.abs(p[1] - last[1]) > EPS) out.push(p)
  }
  return simplify(out)
}

/** 去掉同向共线的中间点：折线的拐点才是真拐点。 */
function simplify(pts) {
  const out = []
  for (const p of pts) {
    while (out.length >= 2) {
      const a = out[out.length - 2]
      const b = out[out.length - 1]
      const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
      const dot = (b[0] - a[0]) * (p[0] - b[0]) + (b[1] - a[1]) * (p[1] - b[1])
      if (Math.abs(cross) < EPS && dot >= 0) out.pop()
      else break
    }
    out.push(p)
  }
  return out
}

/**
 * 把 archify 的圆角折线还原成拐点折线：L 到 ctrl-8px → Q 到 ctrl+8px 的两段
 * 切线短臂会被丢掉，只保留真正的拐角（Q 的控制点）。
 * 返回 { pts, error }；error 非空表示这条线上的 Q 不是可识别的圆角。
 */
function toPolyline(d) {
  const pts = []
  let cur = [0, 0]
  for (const [cmd, n] of parsePath(d)) {
    if (cmd === 'M' || cmd === 'L') {
      for (let i = 0; i + 1 < n.length; i += 2) {
        cur = [n[i], n[i + 1]]
        pts.push(cur)
      }
    } else if (cmd === 'H') {
      for (const v of n) {
        cur = [v, cur[1]]
        pts.push(cur)
      }
    } else if (cmd === 'V') {
      for (const v of n) {
        cur = [cur[0], v]
        pts.push(cur)
      }
    } else if (cmd === 'Q') {
      if (n.length !== 4 || pts.length === 0) return { pts: null, error: 'Q 不是 4 参数圆角' }
      const ctrl = [n[0], n[1]]
      const end = [n[2], n[3]]
      const p1 = pts[pts.length - 1]
      if (!isFilletArm(p1, ctrl) || !isFilletArm(ctrl, end)) {
        return { pts: null, error: 'Q 不是 8/10px 的正交圆角' }
      }
      pts.pop()
      pts.push(ctrl)
      cur = ctrl
    } else {
      return { pts: null, error: `不支持的路径指令 ${cmd}` }
    }
  }
  if (pts.length < 2) return { pts: null, error: '路径点不足' }
  return { pts: dedupe(pts), error: null }
}

function isFilletArm(a, b) {
  for (const r of [8, 10]) {
    if (Math.abs(a[0] - b[0]) < EPS && Math.abs(Math.abs(a[1] - b[1]) - r) < EPS) return true
    if (Math.abs(a[1] - b[1]) < EPS && Math.abs(Math.abs(a[0] - b[0]) - r) < EPS) return true
  }
  return false
}

function fmt(v) {
  if (Math.abs(v - Math.round(v)) < EPS) return String(Math.round(v))
  return String(Math.round(v * 100) / 100).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
}

function toD(pts) {
  return 'M ' + pts.map(([x, y]) => `${fmt(x)} ${fmt(y)}`).join(' L ')
}

/* ---------------------------------------------------------------- 几何 --- */

function sideOf(p, box, tol = 0.6) {
  const [x0, y0, x1, y1] = box
  const sides = []
  if (Math.abs(p[0] - x0) <= tol && p[1] >= y0 - tol && p[1] <= y1 + tol) sides.push('L')
  if (Math.abs(p[0] - x1) <= tol && p[1] >= y0 - tol && p[1] <= y1 + tol) sides.push('R')
  if (Math.abs(p[1] - y0) <= tol && p[0] >= x0 - tol && p[0] <= x1 + tol) sides.push('T')
  if (Math.abs(p[1] - y1) <= tol && p[0] >= x0 - tol && p[0] <= x1 + tol) sides.push('B')
  return sides
}

/** 首/末段与所贴边的夹角余弦：1 = 垂直进出，0 = 完全相切。 */
function perpendicularity(vec, sides) {
  const len = Math.hypot(vec[0], vec[1]) || 1
  const vx = Math.abs(vec[0]) / len
  const vy = Math.abs(vec[1]) / len
  const ideal = { L: vx, R: vx, T: vy, B: vy }
  return sides.reduce((best, s) => Math.max(best, ideal[s] ?? 0), 0)
}

function segInteriorHit(a, b, box, pad = PAD) {
  const x0 = box[0] + pad
  const y0 = box[1] + pad
  const x1 = box[2] - pad
  const y1 = box[3] - pad
  if (x0 >= x1 || y0 >= y1) return false
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  let t0 = 0
  let t1 = 1
  for (const [p, q] of [
    [-dx, a[0] - x0],
    [dx, x1 - a[0]],
    [-dy, a[1] - y0],
    [dy, y1 - a[1]],
  ]) {
    if (p === 0) {
      if (q < 0) return false
      continue
    }
    const t = q / p
    if (p < 0) {
      if (t > t1) return false
      if (t > t0) t0 = t
    } else {
      if (t < t0) return false
      if (t < t1) t1 = t
    }
  }
  return t0 < t1 - 1e-9
}

function sidePoints(box, side) {
  const [x0, y0, x1, y1] = box
  const vertical = side === 'L' || side === 'R'
  const lo = vertical ? y0 : x0
  const hi = vertical ? y1 : x1
  const span = hi - lo
  const ratios = span < 40 ? [0.5] : [0.5, 0.2, 0.8]
  return ratios.map((r) => {
    const v = Math.round(lo + Math.max(MIN_CORNER, Math.min(span - MIN_CORNER, span * r)))
    return vertical ? [side === 'L' ? x0 : x1, v] : [v, side === 'T' ? y0 : y1]
  })
}

function collinearOverlap(a1, a2, b1, b2) {
  if (Math.abs(a1[1] - a2[1]) < EPS && Math.abs(b1[1] - b2[1]) < EPS && Math.abs(a1[1] - b1[1]) < 1) {
    const lo = Math.min(a1[0], a2[0])
    const hi = Math.max(a1[0], a2[0])
    const lo2 = Math.min(b1[0], b2[0])
    const hi2 = Math.max(b1[0], b2[0])
    return Math.max(0, Math.min(hi, hi2) - Math.max(lo, lo2))
  }
  if (Math.abs(a1[0] - a2[0]) < EPS && Math.abs(b1[0] - b2[0]) < EPS && Math.abs(a1[0] - b1[0]) < 1) {
    const lo = Math.min(a1[1], a2[1])
    const hi = Math.max(a1[1], a2[1])
    const lo2 = Math.min(b1[1], b2[1])
    const hi2 = Math.max(b1[1], b2[1])
    return Math.max(0, Math.min(hi, hi2) - Math.max(lo, lo2))
  }
  return 0
}

function* buildCandidates(sbox, tbox) {
  for (const es of ['L', 'R', 'T', 'B']) {
    for (const p0 of sidePoints(sbox, es)) {
      for (const ts of ['L', 'R', 'T', 'B']) {
        for (const p1 of sidePoints(tbox, ts)) {
          if (Math.abs(p0[0] - p1[0]) < EPS && Math.abs(p0[1] - p1[1]) < EPS) continue
          const esH = es === 'L' || es === 'R'
          const tsH = ts === 'L' || ts === 'R'
          let routes = []
          if (esH && tsH) {
            const lows = []
            const highs = []
            if (es === 'R') lows.push(p0[0] + GAP)
            else highs.push(p0[0] - GAP)
            if (ts === 'L') highs.push(p1[0] - GAP)
            else lows.push(p1[0] + GAP)
            const lo = lows.length ? Math.max(...lows) : null
            const hi = highs.length ? Math.min(...highs) : null
            if (lo !== null && hi !== null) {
              if (lo > hi) continue
              routes = [0.34, 0.66].map((f) => Math.round(lo + (hi - lo) * f))
            } else routes = [Math.round(lo ?? hi)]
            for (const mx of routes) {
              yield { route: dedupe([p0, [mx, p0[1]], [mx, p1[1]], p1]), es, ts }
            }
            continue
          }
          if (!esH && !tsH) {
            const lows = []
            const highs = []
            if (es === 'B') lows.push(p0[1] + GAP)
            else highs.push(p0[1] - GAP)
            if (ts === 'T') highs.push(p1[1] - GAP)
            else lows.push(p1[1] + GAP)
            const lo = lows.length ? Math.max(...lows) : null
            const hi = highs.length ? Math.min(...highs) : null
            if (lo !== null && hi !== null) {
              if (lo > hi) continue
              routes = [0.34, 0.66].map((f) => Math.round(lo + (hi - lo) * f))
            } else routes = [Math.round(lo ?? hi)]
            for (const my of routes) {
              yield { route: dedupe([p0, [p0[0], my], [p1[0], my], p1]), es, ts }
            }
            continue
          }
          if (esH) {
            const dx = p1[0] - p0[0]
            const dy = p0[1] - p1[1]
            if ((es === 'R' && dx < GAP) || (es === 'L' && dx > -GAP)) continue
            if ((ts === 'T' && dy > -GAP) || (ts === 'B' && dy < GAP)) continue
            yield { route: dedupe([p0, [p1[0], p0[1]], p1]), es, ts }
          } else {
            const dy = p1[1] - p0[1]
            const dx = p0[0] - p1[0]
            if ((es === 'B' && dy < GAP) || (es === 'T' && dy > -GAP)) continue
            if ((ts === 'L' && dx > -GAP) || (ts === 'R' && dx < GAP)) continue
            yield { route: dedupe([p0, [p0[0], p1[1]], p1]), es, ts }
          }
        }
      }
    }
  }
}

function routeScore(route, boxes, exclude, otherEdges, labelBoxes, ownId) {
  let score = 0
  for (const [a, b] of pairs(route)) {
    score += Math.abs(b[0] - a[0]) + Math.abs(b[1] - a[1])
    for (const [name, box] of boxes) {
      if (exclude.has(name)) continue
      if (segInteriorHit(a, b, box)) return null
      if (segInteriorHit(a, b, box, -6)) score += 80 // 贴着盒子边框走
    }
    for (const pts of otherEdges) {
      for (const [c, d] of pairs(pts)) score += 6 * collinearOverlap(a, b, c, d)
    }
    for (const [leid, lr] of labelBoxes) {
      if (leid === ownId) continue
      if (rectHitsSegments(lr, [a, b], 2)) return null
    }
  }
  score += 60 * (route.length - 2)
  for (const pts of otherEdges) {
    for (const p of [route[0], route[route.length - 1]]) {
      if (Math.abs(p[0] - pts[0][0]) < 10 && Math.abs(p[1] - pts[0][1]) < 10) score += 200
      const last = pts[pts.length - 1]
      if (Math.abs(p[0] - last[0]) < 10 && Math.abs(p[1] - last[1]) < 10) score += 200
    }
  }
  return score
}

function* pairs(arr) {
  for (let i = 0; i + 1 < arr.length; i++) yield [arr[i], arr[i + 1]]
}

function labelDistance(rect, pts) {
  const cx = rect[0] + rect[2] / 2
  const cy = rect[1] + rect[3] / 2
  let best = Infinity
  for (const [a, b] of pairs(pts)) {
    const dx = b[0] - a[0]
    const dy = b[1] - a[1]
    const l2 = dx * dx + dy * dy
    const t = l2 < 1e-9 ? 0 : Math.max(0, Math.min(1, ((cx - a[0]) * dx + (cy - a[1]) * dy) / l2))
    best = Math.min(best, Math.hypot(cx - (a[0] + t * dx), cy - (a[1] + t * dy)))
  }
  return best
}

function rectHitsSegments(rect, pts, pad = 1) {
  const x0 = rect[0] - pad
  const y0 = rect[1] - pad
  const x1 = rect[0] + rect[2] + pad
  const y1 = rect[1] + rect[3] + pad
  for (const [a, b] of pairs(pts)) {
    const dx = b[0] - a[0]
    const dy = b[1] - a[1]
    let t0 = 0
    let t1 = 1
    let ok = true
    for (const [p, q] of [
      [-dx, a[0] - x0],
      [dx, x1 - a[0]],
      [-dy, a[1] - y0],
      [dy, y1 - a[1]],
    ]) {
      if (p === 0) {
        if (q < 0) {
          ok = false
          break
        }
        continue
      }
      const t = q / p
      if (p < 0) {
        if (t > t1) {
          ok = false
          break
        }
        if (t > t0) t0 = t
      } else {
        if (t < t0) {
          ok = false
          break
        }
        if (t < t1) t1 = t
      }
    }
    if (ok && t0 < t1 - 1e-9) return true
  }
  return false
}

function rectsOverlap(a, b, pad = 0) {
  return !(a[0] + a[2] + pad < b[0] || b[0] + b[2] + pad < a[0] ||
    a[1] + a[3] + pad < b[1] || b[1] + b[3] + pad < a[1])
}

/* ---------------------------------------------------------------- 解析 --- */

function parseBoxes(html) {
  const boxes = new Map()
  for (const m of html.matchAll(/<g id="node-([^"]+)"([\s\S]*?)<\/g>/g)) {
    const r = m[2].match(/<rect x="(-?[\d.]+)" y="(-?[\d.]+)" width="(-?[\d.]+)" height="(-?[\d.]+)"/)
    if (!r) continue
    const [x, y, w, h] = r.slice(1).map(Number)
    boxes.set(m[1], [x, y, x + w, y + h])
  }
  return boxes
}

function parseLabels(html) {
  const labels = new Map()
  for (const m of html.matchAll(/<g [^>]*data-edge-id="([^"]+)"[^>]*>([\s\S]*?)<\/g>/g)) {
    const body = m[2]
    const r = body.match(/<rect x="(-?[\d.]+)" y="(-?[\d.]+)" width="(-?[\d.]+)" height="(-?[\d.]+)"[^>]*>/)
    if (!r) continue
    const t = body.match(/<text x="(-?[\d.]+)" y="(-?[\d.]+)"[^>]*>([^<]*)<\/text>/)
    labels.set(m[1], {
      rect: r.slice(1, 5).map(Number),
      rectTag: r[0],
      pos: t ? [Number(t[1]), Number(t[2])] : null,
      text: t ? t[3] : null,
      textTag: t ? t[0] : null,
    })
  }
  return labels
}

function parseEdges(html) {
  const edges = []
  for (const m of html.matchAll(/<path\b([^>]*)>/g)) {
    const attrs = m[1]
    if (!attrs.includes('marker-end')) continue
    const eid = attrs.match(/data-edge-id="([^"]+)"/)
    const from = attrs.match(/data-edge-from="([^"]+)"/)
    const to = attrs.match(/data-edge-to="([^"]+)"/)
    const d = attrs.match(/(?:^|\s)d="([^"]+)"/)
    if (!eid || !from || !to || !d) continue
    const { pts, error } = toPolyline(d[1])
    edges.push({ eid: eid[1], from: from[1], to: to[1], d: d[1], pts, error })
  }
  return edges
}

/* ---------------------------------------------------------------- 诊断 --- */

function problems(pts, from, to, boxes) {
  if (!pts || pts.length < 2) return ['SHORT']
  const out = []
  const sSides = boxes.has(from) ? sideOf(pts[0], boxes.get(from)) : []
  const eSides = boxes.has(to) ? sideOf(pts[pts.length - 1], boxes.get(to)) : []
  if (!sSides.length) out.push('START-OFF-BOUNDARY')
  if (!eSides.length) out.push('END-OFF-BOUNDARY')
  const v0 = [pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]]
  const v1 = [pts[pts.length - 1][0] - pts[pts.length - 2][0], pts[pts.length - 1][1] - pts[pts.length - 2][1]]
  if (sSides.length && perpendicularity(v0, sSides) < 0.6) out.push('TANGENT-DEPARTURE')
  if (eSides.length && perpendicularity(v1, eSides) < 0.6) out.push('TANGENT-ARRIVAL')
  for (const [a, b] of pairs(pts)) {
    for (const [name, box] of boxes) {
      if (name === from || name === to) continue
      if (segInteriorHit(a, b, box)) {
        out.push(`CROSSES:${name}`)
        return out
      }
    }
  }
  return out
}

/* -------------------------------------------------------------- 主流程 --- */

function replaceEdgeD(html, eid, oldD, newD) {
  const re = new RegExp(`<path\\b(?=[^>]*data-edge-id="${escapeRe(eid)}")[^>]*>`)
  let hit = false
  const out = html.replace(re, (tag) => {
    hit = true
    return tag.replace(`d="${oldD}"`, `d="${newD}"`)
  })
  return hit && out !== html ? out : null
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 规范化一张图（HTML 为主，同名 SVG 同步）。
 * @param {string} htmlPath
 * @param {{write?: boolean, log?: (line: string) => void}} [opts]
 */
export function normalizeDiagram(htmlPath, opts = {}) {
  const write = opts.write !== false
  const log = opts.log ?? (() => {})
  const html = readFileSync(htmlPath, 'utf8')
  const svgPath = htmlPath.replace(/\.html$/i, '.svg')
  const hasSvg = existsSync(svgPath)
  const svgIn = hasSvg ? readFileSync(svgPath, 'utf8') : null

  const boxes = parseBoxes(html)
  if (!boxes.size) return { changed: false, edges: 0, warnings: ['没有解析到节点'], report: [], violations: [] }

  const labels = parseLabels(html)
  const edges = parseEdges(html)
  const report = []
  const warnings = []
  const violations = []
  let nextHtml = html
  let nextSvg = svgIn
  const current = new Map(edges.map((e) => [e.eid, e.pts]))
  const changedEdges = []

  for (const edge of edges) {
    if (edge.error) {
      warnings.push(`${edge.eid}: ${edge.error}`)
      continue
    }
    const probs = problems(edge.pts, edge.from, edge.to, boxes)
    let nextPts = edge.pts
    const notes = [...probs]

    // 需要重排的不只是「切向进出」：穿盒（CROSSES）同样要重排。
    // 早期版本只对 TANGENT 重排，于是穿盒被 problems() 算出来却又无人上报——
    // D17 的「父派发 → 子收不到」横穿子 scope 盒子，一直被判「合规」。
    const needsReroute = probs.some((p) => p.startsWith('TANGENT') || p.startsWith('CROSSES'))
    if (needsReroute && boxes.has(edge.from) && boxes.has(edge.to)) {
      const others = edges.filter((e) => e.eid !== edge.eid && e.pts).map((e) => current.get(e.eid))
      const foreign = edges.filter((e) => e.eid !== edge.eid && e.pts)
        .map((e) => ({ ...e, pts: current.get(e.eid) }))
      const labelBoxes = [...labels].map(([k, v]) => [k, v.rect])
      const label = labels.get(edge.eid)
      const scored = []
      for (const cand of buildCandidates(boxes.get(edge.from), boxes.get(edge.to))) {
        if (cand.route.length < 2) continue
        if (cand.route.some((p, i) => i > 0 &&
          Math.abs(p[0] - cand.route[i - 1][0]) < GAP && Math.abs(p[1] - cand.route[i - 1][1]) < GAP)) continue
        const score = routeScore(cand.route, boxes, new Set([edge.from, edge.to]), others, labelBoxes, edge.eid)
        if (score === null) continue
        scored.push({ score, route: cand.route, es: cand.es, ts: cand.ts })
      }
      scored.sort((a, b) => a.score - b.score)
      let best = null
      for (const cand of scored.slice(0, 10)) {
        // 规格相同的走线里，优先选「标签放得下」的那条
        if (label && labelDistance(label.rect, cand.route) > LABEL_KEEP &&
          !findLabelSpot(label, cand.route, boxes, foreign)) continue
        best = cand
        break
      }
      if (!best && scored.length) best = scored[0]
      if (best) {
        nextPts = best.route
        notes.push(`REROUTE:${best.es}>${best.ts}`)
      } else {
        notes.push('NO-ROUTE')
        warnings.push(`${edge.eid}: 找不到合规的正交走线`)
      }
    }

    // 重排后仍不合规的（穿盒 / 切向 / 端点不贴边）：记为违规，由 --check 报出来。
    // 这一步是「合规」二字名副其实的关键——算出来却不上报，等于没算。
    const after = problems(nextPts, edge.from, edge.to, boxes)
    if (after.length > 0) {
      const detail = after.join(',')
      violations.push(`${edge.eid}: ${detail}`)
      notes.push(`VIOLATION:${detail}`)
    }

    // 即使几何合规，也把圆角钩子/重复点/非常规格式统一成「纯直线折线」
    if (!sameRoute(nextPts, edge.pts) || edge.d !== toD(nextPts)) {
      changedEdges.push({ edge, pts: nextPts, notes })
    }
    current.set(edge.eid, nextPts)
  }

  // 同一点落两个箭头：沿到达边错开
  const collisions = fixArrowheadCollisions(edges, current, boxes, labels)
  for (const c of collisions) {
    const item = changedEdges.find((x) => x.edge.eid === c.eid)
    if (item) {
      item.pts = c.pts
      item.notes.push('ARROWHEAD-SHIFT')
    } else {
      changedEdges.push({ edge: edges.find((e) => e.eid === c.eid), pts: c.pts, notes: ['ARROWHEAD-SHIFT'] })
    }
  }
  for (const c of collisions) current.set(c.eid, c.pts)

  // 落盘：路径 + composition-points；SVG 里的所有副本（命中区 / hover 副本）同改
  for (const { edge, pts, notes } of changedEdges) {
    const newD = toD(pts)
    const updated = replaceEdgeD(nextHtml, edge.eid, edge.d, newD)
    if (!updated) {
      warnings.push(`${edge.eid}: HTML 中找不到可替换的 path`)
      continue
    }
    nextHtml = updated
    if (nextSvg) nextSvg = nextSvg.split(`d="${edge.d}"`).join(`d="${newD}"`)
    nextHtml = syncCompositionPoints(nextHtml, edge.eid, pts)
    report.push(`${edge.eid.padEnd(24)} ${notes.join(',')}\n    - ${edge.d}\n    + ${newD}`)
  }

  // 被重排的线：把飘远的标签挪到线旁
  for (const { edge, pts } of changedEdges) {
    const label = labels.get(edge.eid)
    if (!label || labelDistance(label.rect, pts) <= LABEL_KEEP) continue
    const foreign = edges.filter((e) => e.eid !== edge.eid).map((e) => ({ ...e, pts: current.get(e.eid) }))
    const moved = placeLabel(label, pts, boxes, foreign)
    if (!moved) {
      warnings.push(`${edge.eid}: 标签没能贴合新走线`)
      continue
    }
    nextHtml = nextHtml.replace(label.rectTag, moved.rectTag)
    nextHtml = nextHtml.replace(label.textTag, moved.textTag)
    if (nextSvg) {
      nextSvg = nextSvg.split(label.rectTag).join(moved.rectTag)
      nextSvg = nextSvg.split(label.textTag).join(moved.textTag)
    }
    report.push(`label ${label.text} -> (${fmt(moved.rect[0])},${fmt(moved.rect[1])})`)
  }

  // 无 data-edge-id 的装饰线（主流程强调脊）：箭头落在节点内部就没有意义，
  // 去掉箭头、保留那条强调线。
  const stripped = stripDecorationArrows(nextHtml, nextSvg, boxes)
  if (stripped.count) {
    nextHtml = stripped.html
    nextSvg = stripped.svg
    report.push(`去掉 ${stripped.count} 个落在节点内部的装饰线箭头`)
  }

  // 标签底色压住节点边框 1~3px：沿 y 方向抬开，别让底色啃掉边框。
  const lifted = liftLabelsOffNodes(nextHtml, nextSvg, labels, boxes)
  if (lifted.count) {
    nextHtml = lifted.html
    nextSvg = lifted.svg
    for (const item of lifted.moved) report.push(`label ${item} 抬离节点边框`)
  }

  const changed = nextHtml !== html || nextSvg !== svgIn
  if (changed && write) {
    writeFileSync(htmlPath, nextHtml)
    if (nextSvg) writeFileSync(svgPath, nextSvg)
  }
  for (const line of report) log(line)
  return { changed, edges: changedEdges.length, warnings, report, html: nextHtml, svg: nextSvg, violations }
}

function sameRoute(a, b) {
  return a.length === b.length && a.every((p, i) => Math.abs(p[0] - b[i][0]) < EPS && Math.abs(p[1] - b[i][1]) < EPS)
}

function syncCompositionPoints(html, eid, pts) {
  const value = pts.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join(';')
  const re = new RegExp(`(data-edge-id="${escapeRe(eid)}"[^>]*?data-composition-points=")[^"]*(")`)
  return html.replace(re, (_, head, tail) => head + value + tail)
}

/**
 * 同一目标边的落点如果重合，就把后来的箭头沿这条边错开一格。
 * 只挪「首/末段本来垂直于所贴边」的线，挪完重新做穿盒 / 压标签 / 落点校验。
 */
function fixArrowheadCollisions(edges, current, boxes, labels) {
  const fixes = []
  const done = new Set()
  const labelBoxes = labels ? [...labels].map(([k, v]) => [k, v.rect]) : []
  const list = edges.filter((e) => current.get(e.eid) && boxes.has(e.from) && boxes.has(e.to))
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i]
      const b = list[j]
      if (a.to !== b.to || done.has(b.eid)) continue
      const pa = current.get(a.eid)
      const pb = current.get(b.eid)
      const ea = pa[pa.length - 1]
      const eb = pb[pb.length - 1]
      if (Math.abs(ea[0] - eb[0]) >= 6 || Math.abs(ea[1] - eb[1]) >= 6) continue
      const avoid = list
        .filter((e) => e.eid !== b.eid && current.get(e.eid))
        .map((e) => current.get(e.eid)[current.get(e.eid).length - 1])
      const moved = shiftLanding(b, pb, boxes.get(b.from), boxes.get(b.to), boxes, labelBoxes, avoid)
      if (!moved) continue
      current.set(b.eid, moved)
      fixes.push({ eid: b.eid, pts: moved })
      done.add(b.eid)
    }
  }
  return fixes
}

function shiftLanding(edge, pts, fromBox, toBox, boxes, labelBoxes, avoidEnds) {
  const endSides = sideOf(pts[pts.length - 1], toBox)
  if (!endSides.length) return null
  const side = endSides[0]
  const vertical = side === 'L' || side === 'R'
  const lo = vertical ? toBox[1] : toBox[0]
  const hi = vertical ? toBox[3] : toBox[2]
  const end = pts[pts.length - 1]
  const startSides = sideOf(pts[0], fromBox)
  if (!startSides.length) return null
  const startVertical = startSides[0] === 'L' || startSides[0] === 'R'

  for (const delta of [-18, 18, -32, 32]) {
    const next = pts.map((p) => [...p])
    if (next.length === 2) {
      // 两点直线：整条平行移动，两端必须贴在同向的边上
      if (startVertical !== vertical) continue
      next[0][vertical ? 1 : 0] += delta
      next[1][vertical ? 1 : 0] += delta
    } else {
      if (end[vertical ? 1 : 0] + delta < lo + MIN_CORNER) continue
      if (end[vertical ? 1 : 0] + delta > hi - MIN_CORNER) continue
      next[next.length - 1][vertical ? 1 : 0] = end[vertical ? 1 : 0] + delta
      next[next.length - 2][vertical ? 1 : 0] = end[vertical ? 1 : 0] + delta
    }

    if (!sideOf(next[0], fromBox).length) continue
    if (!sideOf(next[next.length - 1], toBox).length) continue
    const v0 = [next[1][0] - next[0][0], next[1][1] - next[0][1]]
    const v1 = [next[next.length - 1][0] - next[next.length - 2][0], next[next.length - 1][1] - next[next.length - 2][1]]
    if (perpendicularity(v0, sideOf(next[0], fromBox)) < 0.6) continue
    if (perpendicularity(v1, [side]) < 0.6) continue
    if (Math.hypot(v1[0], v1[1]) < 8) continue

    let ok = true
    for (const [p, q] of pairs(next)) {
      for (const [name, box] of boxes) {
        if (name === edge.from || name === edge.to) continue
        if (segInteriorHit(p, q, box)) {
          ok = false
          break
        }
      }
      if (!ok) break
    }
    if (!ok) continue
    for (const [leid, rect] of labelBoxes) {
      if (leid === edge.eid) continue
      if (rectHitsSegments(rect, next, 2)) {
        ok = false
        break
      }
    }
    if (!ok) continue
    const landing = next[next.length - 1]
    if (avoidEnds.some((p) => Math.abs(p[0] - landing[0]) < 6 && Math.abs(p[1] - landing[1]) < 6)) continue
    return next
  }
  return null
}

function stripDecorationArrows(html, svg, boxes) {
  let count = 0
  const dlist = []
  for (const m of html.matchAll(/<path\b([^>]*)>/g)) {
    const attrs = m[1]
    if (!attrs.includes('marker-end') || attrs.includes('data-edge-id')) continue
    const dm = attrs.match(/(?:^|\s)d="([^"]+)"/)
    if (!dm) continue
    const { pts } = toPolyline(dm[1])
    if (!pts || pts.length < 2) continue
    const end = pts[pts.length - 1]
    const inside = [...boxes].find(([, b]) =>
      end[0] > b[0] + 1 && end[0] < b[2] - 1 && end[1] > b[1] + 1 && end[1] < b[3] - 1)
    if (!inside) continue
    const stripped = attrs.replace(/\s+marker-end="[^"]*"/, '')
    if (stripped === attrs) continue
    html = html.replace(`<path${attrs}>`, `<path${stripped}>`)
    dlist.push(dm[1])
    count++
  }
  for (const d of dlist) {
    if (!svg) break
    const re = new RegExp(`<path\b(?=[^>]*d="${escapeRe(d)}")[^>]*>`, 'g')
    svg = svg.replace(re, (tag) => tag.replace(/\s+marker-end="[^"]*"/, ''))
  }
  return { html, svg, count }
}

function liftLabelsOffNodes(html, svg, labels, boxes) {
  let count = 0
  const moved = []
  const boxRects = [...boxes].map(([n, b]) => [n, [b[0], b[1], b[2] - b[0], b[3] - b[1]]])
  for (const [eid, lab] of labels) {
    const r = lab.rect
    for (const [name, b] of boxRects) {
      const xo = Math.min(r[0] + r[2], b[0] + b[2]) - Math.max(r[0], b[0])
      const yo = Math.min(r[1] + r[3], b[1] + b[3]) - Math.max(r[1], b[1])
      if (xo <= 0 || yo <= 0 || yo > 3) continue
      const above = r[1] + r[3] / 2 < b[1]
      const dy = above ? -(yo + 1) : (yo + 1)
      const nr = [r[0], r[1] + dy, r[2], r[3]]
      if (boxRects.some(([n2, b2]) => n2 !== name && rectsOverlap(nr, b2, 0))) continue
      if ([...labels].some(([e2, l2]) => e2 !== eid && rectsOverlap(nr, l2.rect, 0))) continue
      const rectTag = replaceAttr(replaceAttr(lab.rectTag, 'x', fmt(nr[0])), 'y', fmt(nr[1]))
      const textTag = lab.textTag
        ? replaceAttr(replaceAttr(lab.textTag, 'x', fmt(nr[0] + nr[2] / 2)), 'y', fmt(nr[1] + nr[3] / 2 + 4))
        : lab.textTag
      html = html.replace(lab.rectTag, rectTag)
      if (lab.textTag && textTag) html = html.replace(lab.textTag, textTag)
      if (svg) {
        svg = svg.split(lab.rectTag).join(rectTag)
        if (lab.textTag && textTag) svg = svg.split(lab.textTag).join(textTag)
      }
      lab.rect = nr
      lab.rectTag = rectTag
      lab.textTag = textTag
      moved.push(`${lab.text} -> (${fmt(nr[0])},${fmt(nr[1])})`)
      count++
      break
    }
  }
  return { html, svg, count, moved }
}

/** 在最长的一段的上下/左右找一个不压节点、不压其他连线、不压自己走线的位置。 */
function findLabelSpot(label, pts, boxes, otherEdges) {
  const [w, h] = [label.rect[2], label.rect[3]]
  const segs = [...pairs(pts)].sort((a, b) =>
    (Math.abs(b[1][0] - b[0][0]) + Math.abs(b[1][1] - b[0][1])) -
    (Math.abs(a[1][0] - a[0][0]) + Math.abs(a[1][1] - a[0][1])))
  const [s0, s1] = segs[0]
  const mx = (s0[0] + s1[0]) / 2
  const my = (s0[1] + s1[1]) / 2
  const horizontal = Math.abs(s1[0] - s0[0]) > Math.abs(s1[1] - s0[1])
  const spots = horizontal
    ? [[mx - w / 2, my - h - LABEL_GAP], [mx - w / 2, my + LABEL_GAP]]
    : [[mx + LABEL_GAP, my - h / 2], [mx - w - LABEL_GAP, my - h / 2]]
  const foreign = otherEdges.filter((e) => e.pts).map((e) => e.pts)
  for (const [x, y] of spots) {
    const r = [x, y, w, h]
    if ([...boxes.values()].some((b) => rectsOverlap(r, [b[0], b[1], b[2] - b[0], b[3] - b[1]], 2))) continue
    if (rectHitsSegments(r, pts, 1)) continue
    if (foreign.some((p) => rectHitsSegments(r, p, 1))) continue
    return [x, y]
  }
  return null
}

function placeLabel(label, pts, boxes, otherEdges) {
  const spot = findLabelSpot(label, pts, boxes, otherEdges)
  if (!spot) return null
  const [x, y] = spot
  const [w, h] = [label.rect[2], label.rect[3]]
  return {
    rect: [x, y, w, h],
    rectTag: replaceAttr(replaceAttr(label.rectTag, 'x', fmt(x)), 'y', fmt(y)),
    textTag: label.textTag
      ? replaceAttr(replaceAttr(label.textTag, 'x', fmt(x + w / 2)), 'y', fmt(y + h / 2 + 4))
      : label.textTag,
  }
}

function replaceAttr(tag, name, value) {
  return tag.replace(new RegExp(`\\b${name}="[^"]*"`), `${name}="${value}"`)
}

/* ------------------------------------------------------------------ CLI -- */

function collectHtml(target) {
  const st = statSync(target)
  if (st.isFile()) return target.endsWith('.html') ? [target] : []
  const out = []
  for (const name of readdirSync(target)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const full = join(target, name)
    const s = statSync(full)
    if (s.isDirectory()) out.push(...collectHtml(full))
    else if (name.endsWith('.html')) out.push(full)
  }
  return out
}

async function main(argv) {
  const args = argv.slice(2)
  const check = args.includes('--check')
  const dryRun = args.includes('--dry-run')
  const quiet = args.includes('--quiet')
  const targets = args.filter((a) => !a.startsWith('--'))
  if (!targets.length) {
    console.error('用法: node runtime/diagram-arrows.mjs [--check|--dry-run] <目录|文件.html>...')
    process.exit(2)
  }
  const files = [...new Set(targets.flatMap((t) => collectHtml(resolve(t))))]
  let dirty = 0
  let warn = 0
  let violated = 0
  for (const file of files) {
    const result = normalizeDiagram(file, {
      write: !check && !dryRun,
      log: (line) => {
        if (!quiet) console.log(line)
      },
    })
    const rel = file.replace(/\\/g, '/')
    if (result.changed) {
      dirty++
      if (!quiet) {
        console.log(`${check ? '✗' : '✓'} ${rel}  ${result.edges} 条连线已${check ? '需' : '被'}修正`)
        if (check || dryRun) for (const line of result.report) console.log('  ' + line.replace(/\n/g, '\n  '))
      }
    } else if (!quiet) {
      console.log(`· ${rel} 合规`)
    }
    for (const w of result.warnings) {
      warn++
      if (!quiet) console.log(`! ${rel}: ${w}`)
    }
    // 违规（穿盒 / 切向 / 端点不贴边）即使本次没改动连线也要报出来并判失败。
    for (const v of result.violations ?? []) {
      violated++
      console.error(`✗ ${rel}: ${v}`)
    }
  }
  if (check) {
    if (dirty) console.log(`\n${dirty} 张图不符合箭头约定，运行 node runtime/diagram-arrows.mjs examples 修正。`)
    if (violated) console.error(`${violated} 处走线违规（穿盒 / 切向 / 端点不贴边）需要修正。`)
    if (warn) console.log(`${warn} 条告警需要人工确认。`)
    process.exit(dirty || warn || violated ? 1 : 0)
  }
  if (!quiet) console.log(`\n完成：${files.length} 张图，${dirty} 张有改动，${violated} 处违规，${warn} 条告警。`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main(process.argv)
}
