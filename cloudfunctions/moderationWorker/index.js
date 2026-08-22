// 受控分钟级审核 worker。客户端不可直接调用；真实触发器/ACL 需部署前验证。
const crypto = require('crypto')
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const log = require('./logger')('moderationWorker')
const moderation = require('./moderation')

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
    event.triggerName === 'moderation-minute')
}

exports.main = async (event) => {
  const expected = typeof process.env.MODERATION_WORKER_TOKEN === 'string'
    ? process.env.MODERATION_WORKER_TOKEN.trim() : ''
  const context = cloud.getWXContext ? cloud.getWXContext() : {}
  if (context && context.OPENID) {
    log.warn('moderation worker client invocation rejected', {})
    return { ok: false, msg: 'worker source rejected' }
  }
  const nativeTimer = isNativeTimerEvent(event)
  const manualToken = sameSecret(String(internalToken(event) || ''), expected)
  if (!nativeTimer && !manualToken) {
    log.warn('moderation worker internal token rejected', {})
    return { ok: false, msg: 'worker source rejected' }
  }
  const result = await moderation.runWorker({
    cloud,
    db,
    log,
    batchSize: 25,
    timeBudgetMs: 5000,
    owner: 'moderationWorker'
  })
  return { ok: true, result }
}
