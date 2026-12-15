/**
 * isolate 最小示例：29 行代码讲清「正式区 vs 沙箱」的插座模型。
 *
 * 跑法：
 *   cd examples/C04-cordis-isolate-demo
 *   node minimal.mjs
 */
import { Context } from 'cordis'

const root = new Context()
root.provide('notifier', { send: (msg) => `[正式短信] ${msg}` })
root.provide('logbook', { label: '全局日志本' })

// 1) 不隔离直接再注册同名 notifier -> 撞在同一个插座上报错
const child = root.extend({})
try {
  child.provide('notifier', { send: (msg) => `[沙箱假发信] ${msg}` })
} catch (err) {
  console.log('① 不隔离直接注册同名服务：', err.message)
}

// 2) 只隔离 notifier，不写 logbook -> notifier 换新插座，logbook 自动穿透共用 root
const sandbox = root.isolate('notifier')
sandbox.provide('notifier', { send: (msg) => `[沙箱假发信] ${msg}` })

console.log('② 隔离 notifier 后两份共存：')
console.log('   root.notifier    =', root.get('notifier').send('验证码 1234'))
console.log('   sandbox.notifier =', sandbox.get('notifier').send('验证码 1234'))
console.log('   sandbox.logbook  =', sandbox.get('logbook').label, '（没隔离 logbook，自动穿透）')
