// 受控分钟级投诉/冻结不变量 worker。客户端不可直接调用；真实触发器/ACL 需部署前验证。
// 不宣称 5 分钟发现 SLA。config.json timeout=60s 是云函数硬杀；runWorker 使用 50s
// timeBudgetMs，超时前落盘游标。吞吐另由 workBudget/seedPages 界定。
const crypto = require('crypto')
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const log = require('./logger')('invariantWorker')
const invariant = require('./invariant')

function sameSecret(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.length === b.length && a.length >= 32 && crypto.timingSafeEqual(a, b)
}

function internalToken(event) {
  return event && (event.internalToken || event.workerToken || event.token)
}

function isNativeTimerEvent(event) {
  return !!(event &&
    event.source === 'cloud.timer' &&
    event.triggerType === 'timer' &&
    event.triggerName === 'invariant-minute')
}

exports.main = async (event) => {
  const expected = typeof process.env.INVARIANT_WORKER_TOKEN === 'string'
    ? process.env.INVARIANT_WORKER_TOKEN.trim() : ''
  const context = cloud.getWXContext ? cloud.getWXContext() : {}
  if (context && context.OPENID) {
    log.warn('invariant worker client invocation rejected', {})
    return { ok: false, sourceRejected: true, msg: 'worker source rejected' }
  }
  const nativeTimer = isNativeTimerEvent(event)
  const manualToken = sameSecret(String(internalToken(event) || ''), expected)
  if (!nativeTimer && !manualToken) {
    log.warn('invariant worker internal token rejected', {})
    return { ok: false, msg: 'worker source rejected' }
  }
  const result = await invariant.runWorker({
    db,
    log,
    batchSize: invariant.BATCH_SIZE,
    owner: 'invariantWorker',
    timeBudgetMs: invariant.RUN_DEADLINE_MS
  })
  return { ok: true, result, slaClaimed: false, freshWindowMs: invariant.FRESH_WINDOW_MS }
}
