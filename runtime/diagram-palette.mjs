#!/usr/bin/env node
/**
 * diagram-palette.mjs —— 示意图的**规范色板与 type 词表**（唯一事实源）。
 *
 * 渲染器（runtime/diagram-render.mjs）与守卫（runtime/diagram-check.mjs）都从这里取色，
 * 保证全仓示意图同语义同色；新增图不许自己挑颜色，要加新 type 先在这里登记。
 *
 * 由来：本仓历史图由 archify 生成（作者 Windows 机上的私有全局安装，本机不可得），
 * 颜色是它主题派生的。本模块把这套派生结果**反推固化**成规范值：
 *   - light 变体 = 独立 SVG 的默认配色（半透明填充 + 饱和描边）
 *   - dark  变体 = 交互版 HTML 里 [data-theme="dark"] 的配色（实色填充 + 柔和描边）
 * 取值与既有 31 张图逐一对齐，新旧图视觉零差异。
 *
 * 语义约定（同 type 全仓同义）：
 *   backend     服务 / 插件 / 后端能力
 *   frontend    场景驱动 / 交互入口 / 用户侧
 *   database    装配清单 / 持久化落点 / 状态存储
 *   external    外部系统 / 上游包 / 进程外依赖
 *   messagebus  事件总线 / 消息通道 / 事件派发点
 *   security    权限 / 校验 / 风险拦截
 *   cloud       运行环境 / 部署 / 托管边界
 */

/** 架构型 type：architecture 图里节点盒的类型。 */
export const ARCHITECTURE_TYPES = [
  'backend',
  'frontend',
  'database',
  'external',
  'messagebus',
  'security',
  'cloud',
]

/** 状态型 type：lifecycle / sequence 图里状态节点的类型。 */
export const STATE_TYPES = [
  'start',
  'waiting',
  'active',
  'success',
  'neutral',
  'failure',
]

/** 结构型 class：不是节点类型，是画布上的辅助层（泳道 / 区域 / 蒙版 / 网格）。 */
export const STRUCTURAL_TYPES = [
  'lane',
  'region',
  'mask',
  'grid',
]

/** 全部允许出现在 IR components[].type 的取值。 */
export const TYPES = [...ARCHITECTURE_TYPES, ...STATE_TYPES]

/** 中性色：文字、网格、泳道、区域。 */
export const NEUTRALS = {
  ink: '#0f172a',
  body: '#334155',
  muted: '#64748b',
  faint: '#94a3b8',
  line: '#cbd5e1',
  hairline: '#e5e7eb',
  paper: '#ffffff',
  laneFill: 'rgba(248, 250, 252, 0.65)',
  laneLine: '#cbd5e1',
  regionFill: 'rgba(217, 119, 6, 0.03)',
  regionLine: '#d97706',
}

/**
 * 规范色板：type → 两套主题的填充 / 描边。
 * 取值来自既有图的 archify 主题派生结果，改这里等于改全仓配色。
 */
export const PALETTE = {
  backend: {
    light: { fill: 'rgba(52, 211, 153, 0.18)', stroke: '#059669' },
    dark: { fill: '#dff1ec', stroke: '#4bb393' },
  },
  frontend: {
    light: { fill: 'rgba(34, 211, 238, 0.15)', stroke: '#0891b2' },
    dark: { fill: '#dff1f5', stroke: '#4db0c8' },
  },
  database: {
    light: { fill: 'rgba(167, 139, 250, 0.2)', stroke: '#7c3aed' },
    dark: { fill: '#eee5fd', stroke: '#a171f2' },
  },
  external: {
    light: { fill: 'rgba(148, 163, 184, 0.18)', stroke: '#64748b' },
    dark: { fill: '#ebedf0', stroke: '#8f9bab' },
  },
  messagebus: {
    light: { fill: 'rgba(251, 146, 60, 0.15)', stroke: '#ea580c' },
    dark: { fill: '#fce9df', stroke: '#f08750' },
  },
  security: {
    light: { fill: 'rgba(251, 113, 133, 0.15)', stroke: '#e11d48' },
    dark: { fill: '#fbe2e7', stroke: '#e95c7b' },
  },
  cloud: {
    light: { fill: 'rgba(251, 191, 36, 0.18)', stroke: '#d97706' },
    dark: { fill: '#faeddf', stroke: '#e49d4c' },
  },
}

/**
 * 状态型配色：lifecycle / sequence 图的状态节点。
 * 与架构型共用语义色（active 用 backend 绿、failure 用 security 红），保证跨图不打架。
 */
export const STATE_PALETTE = {
  start: { fill: 'rgba(34, 211, 238, 0.15)', stroke: '#0891b2' },
  waiting: { fill: 'rgba(251, 191, 36, 0.18)', stroke: '#d97706' },
  active: { fill: 'rgba(52, 211, 153, 0.18)', stroke: '#059669' },
  success: { fill: 'rgba(52, 211, 153, 0.18)', stroke: '#059669' },
  neutral: { fill: 'rgba(148, 163, 184, 0.18)', stroke: '#64748b' },
  failure: { fill: 'rgba(251, 113, 133, 0.15)', stroke: '#e11d48' },
}

/** 取某个 type 的配色（架构型或状态型）。 */
export function colorsOf(type) {
  if (PALETTE[type]) return PALETTE[type].light
  if (STATE_PALETTE[type]) return STATE_PALETTE[type]
  return null
}

/** 全部允许出现在图产物里的颜色值（小写 hex / rgba 字符串），守卫据此判定越界。 */
export function allowedColors() {
  const set = new Set()
  for (const value of Object.values(NEUTRALS)) set.add(value)
  for (const theme of Object.values(PALETTE)) {
    set.add(theme.light.fill)
    set.add(theme.light.stroke)
    set.add(theme.dark.fill)
    set.add(theme.dark.stroke)
  }
  for (const theme of Object.values(STATE_PALETTE)) {
    set.add(theme.fill)
    set.add(theme.stroke)
  }
  return set
}

/** 十六进制与 rgb()/rgba() 归一成可比对的字符串（守卫用）。 */
export function normalizeColor(value) {
  const text = String(value ?? '').trim().toLowerCase()
  if (!text) return ''
  if (text.startsWith('#')) {
    if (text.length === 4) {
      return '#' + [...text.slice(1)].map((c) => c + c).join('')
    }
    return text
  }
  const match = text.match(/^rgba?\(([^)]+)\)$/)
  if (!match) return text
  const parts = match[1].split(/[,/\s]+/).filter(Boolean).map((p) => Number(p))
  const [r, g, b] = parts
  const alpha = parts.length > 3 ? parts[3] : 1
  const hex = `#${[r, g, b].map((n) => Math.round(n).toString(16).padStart(2, '0')).join('')}`
  if (alpha === 1) return hex
  return `${hex}@${alpha}`
}
