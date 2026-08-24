// 投诉/冻结不变量内核 —— 【母本】,修改后执行 node scripts/sync-shared.js 同步副本
//
// 不变量: 存在 status=open 的订单投诉 => orders.disputeHold === true。
// 孤立 hold(无 open 投诉)可在事务内安全清除。覆盖全部订单状态,不限 pending_confirm。
// 调度查询只使用仓库已验证的 command 形状(lt/gt/neq/in)和 db.serverDate();
// 事务对象只用 collection/commit/rollback。
const crypto = require('crypto')

const KIND = 'dispute_hold'
const CHECK_STATUS = Object.freeze({
  QUEUED: 'queued',
  LEASED: 'leased',
  SETTLED: 'settled',
  MANUAL: 'manual_triage'
})
const EVENT_KIND = Object.freeze({
  SEED: 'seed',
  CHECK: 'check',
  REPAIR: 'repair',
  TRIAGE: 'triage'
})
const OUTCOME = Object.freeze({
  OK: 'ok',
  SET_HOLD: 'set_hold',
  CLEAR_HOLD: 'clear_hold',
  SKIPPED: 'skipped',
  FAILED: 'failed',
  MANUAL: 'manual_triage'
})

const BATCH_SIZE = 20
const LEASE_MS = 2 * 60 * 1000
const RECHECK_MS = 5 * 60 * 1000
const FRESH_WINDOW_MS = 5 * 60 * 1000
const DISCOVERY_SLA_MS = FRESH_WINDOW_MS
const SEED_PAGES_PER_RUN = 5
const CLOUD_TIMEOUT_MS = 60 * 1000
const RUN_DEADLINE_MS = 50 * 1000
const DISCOVERY_BUDGET = Object.freeze({
  seedPagesPerRun: SEED_PAGES_PER_RUN,
  batchSize: BATCH_SIZE,
  itemsPerMinute: SEED_PAGES_PER_RUN * BATCH_SIZE,
  freshWindowMs: FRESH_WINDOW_MS,
  slaClaimed: false,
  maxBacklogForAlarm: SEED_PAGES_PER_RUN * BATCH_SIZE * 5,
  legacyHeldContract: 'cursor-only, no SLA, alarm if any, claims continue at workBudget'
})
const APPLIED_OUTCOMES = Object.freeze([
  OUTCOME.OK, OUTCOME.SET_HOLD, OUTCOME.CLEAR_HOLD, OUTCOME.MANUAL
])
const MAX_ATTEMPTS = 5
const RETRY_BASE_MS = 30 * 1000
const WORKER_STATE_ID = 'default'
const EPOCH = new Date(0)
// 非失败项不进入 retry 队列;失败项把 nextCheckAt 推到该值,只走 nextRetryAt 查询。
const FAR_FUTURE = new Date('9999-01-01T00:00:00.000Z')

const TRIGGER = Object.freeze({
  functionName: 'invariantWorker',
  name: 'invariant-minute',
  type: 'timer',
  config: '0 */1 * * * * *',
  source: 'cloud.timer',
  clientCallable: false,
  slaClaimed: false,
  freshWindowMs: FRESH_WINDOW_MS,
  discoverySlaMs: FRESH_WINDOW_MS
})

// 可审查复合查询契约:WHERE 等值 + 一个到期范围;ORDER/游标只用唯一 _id,不用可能同值的时间字段。
// nextCheckAt = 常规巡检到期; nextRetryAt = 失败退避到期(成功项为 FAR_FUTURE,不会误入 retry 查询)。
const QUERY_CONTRACTS = Object.freeze({
  dueChecks: Object.freeze({
    collection: 'invariant_checks',
    equality: { status: CHECK_STATUS.QUEUED },
    range: 'nextCheckAt',
    orderBy: ['nextCheckAt', '_id']
  }),
  retryChecks: Object.freeze({
    collection: 'invariant_checks',
    equality: { status: CHECK_STATUS.QUEUED },
    range: 'nextRetryAt',
    orderBy: ['nextRetryAt', '_id']
  }),
  expiredLeases: Object.freeze({
    collection: 'invariant_checks',
    equality: { status: CHECK_STATUS.LEASED },
    range: 'leaseUntil',
    orderBy: ['leaseUntil', '_id']
  }),
  openComplaints: Object.freeze({
    collection: 'complaints',
    equality: { status: 'open' },
    range: '_id',
    orderBy: '_id'
  }),
  heldOrders: Object.freeze({
    collection: 'orders',
    equality: { disputeHold: true },
    range: '_id',
    orderBy: '_id'
  }),
  // 窗口内最新 open 投诉:createdAt 降序,避免 ASC+limit 丢掉刚插入的行。
  freshOpen: Object.freeze({
    collection: 'complaints',
    equality: { status: 'open' },
    range: 'createdAt',
    orderBy: ['createdAt', '_id'],
    direction: 'both'
  }),
  freshHeld: Object.freeze({
    collection: 'orders',
    equality: { disputeHold: true },
    range: 'disputeHoldUpdatedAt',
    orderBy: ['disputeHoldUpdatedAt', '_id'],
    direction: 'desc'
  })
})

function holdWrite(shouldHold, db) {
  return {
    disputeHold: !!shouldHold,
    disputeHoldUpdatedAt: db.serverDate()
  }
}

async function ensureHoldOnRoot(db, orderId) {
  const upd = await db.collection('orders').where({
    _id: orderId,
    disputeHold: db.command.neq(true)
  }).update({ data: holdWrite(true, db) })
  return !!(upd && upd.stats && upd.stats.updated === 1)
}

// after-apply 补偿不用 snapshot 事务:整库快照 commit 会覆盖并发 complain 已写入的
// complaint+hold。主路径 complain/admin 已在同一事务里写投诉与冻结。此处只做根库
// 条件更新:有 open 则 SET;CLEAR 后立刻复检,若并发 complain 已插入则再 SET。
async function alignOrderHold(db, orderId, hooks) {
  if (!orderId) return { changed: false }
  const onAfterClear = hooks && typeof hooks.onAfterClear === 'function' ? hooks.onAfterClear : null
  const stillOpen = (await db.collection('complaints').where({ orderId, status: 'open' }).count()).total
  if (stillOpen > 0) {
    const changed = await ensureHoldOnRoot(db, orderId)
    return { changed, hold: true }
  }
  const cleared = await db.collection('orders').where({
    _id: orderId,
    disputeHold: true
  }).update({ data: holdWrite(false, db) })
  if (onAfterClear) await onAfterClear()
  const racedOpen = (await db.collection('complaints').where({ orderId, status: 'open' }).count()).total
  if (racedOpen > 0) {
    await ensureHoldOnRoot(db, orderId)
    return { changed: true, hold: true, raced: true }
  }
  return {
    changed: !!(cleared && cleared.stats && cleared.stats.updated === 1),
    hold: false
  }
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    if (value instanceof Date) return { $date: value.toISOString() }
    return Object.keys(value).sort().reduce((out, key) => {
      out[key] = stable(value[key])
      return out
    }, {})
  }
  return value
}

function digest(value, length = 32) {
  return crypto.createHash('sha256').update(JSON.stringify(stable(value)), 'utf8').digest('hex').slice(0, length)
}

// Worker dependencies may include user-controlled details in Error message/errMsg/stack.
// Keep that exception object outside the logging boundary; static codes and correlation
// fields are sufficient for diagnosis without attempting to recognize arbitrary PII.
function logFailure(log, msg, errorCode, fields) {
  if (!log) return
  log.error(msg, Object.assign({}, fields || {}, { errorCode }))
}

function makeCheckId(orderId) {
  return digest({ purpose: 'dispute-hold', orderId: String(orderId || '') }, 32)
}

function makeEventId({ checkId, kind, action, attempt }) {
  return digest({
    purpose: 'dispute-hold-event',
    checkId: String(checkId || ''),
    kind: String(kind || ''),
    action: String(action || ''),
    attempt: Number(attempt) || 0
  }, 32)
}

function asDate(value) {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function dueHorizon(nowMs) {
  return new Date(nowMs + 1)
}

function backoffMs(attempts) {
  const n = Math.max(1, Number(attempts) || 1)
  return Math.min(RECHECK_MS, RETRY_BASE_MS * Math.pow(2, n - 1))
}

async function getOptionalDoc(collection, id) {
  const result = await collection.where({ _id: id }).limit(1).get()
  return result.data[0] || null
}

function leafEvidence(input) {
  return {
    orderId: input.orderId || '',
    orderStatus: input.orderStatus || null,
    openComplaintCount: Number(input.openComplaintCount) || 0,
    holdBefore: input.holdBefore === true,
    holdAfter: input.holdAfter === true,
    outcome: input.outcome || '',
    rule: input.rule || '',
    attempts: Number(input.attempts) || 0
  }
}

async function writeEvent(store, db, payload) {
  const eventId = payload.eventId || makeEventId(payload)
  const existing = await getOptionalDoc(store.collection('invariant_events'), eventId)
  if (existing) return { eventId, existed: true }
  await store.collection('invariant_events').add({
    data: {
      _id: eventId,
      checkId: payload.checkId,
      kind: payload.kind,
      action: payload.action || payload.kind,
      attempt: Number(payload.attempt) || 0,
      orderId: payload.orderId || '',
      complaintId: payload.complaintId || '',
      outcome: payload.outcome || '',
      evidence: payload.evidence ? leafEvidence(payload.evidence) : null,
      createdAt: db.serverDate()
    }
  })
  return { eventId, existed: false }
}

async function writeEventObserved(store, db, result, payload, log, fields) {
  try {
    return await writeEvent(store, db, payload)
  } catch {
    if (result) result.errors = (Number(result.errors) || 0) + 1
    logFailure(log, 'invariant event write failed', 'event_write_failed', fields || {
      checkId: payload.checkId,
      kind: payload.kind,
      action: payload.action
    })
    return { failed: true }
  }
}

async function enqueueCheck(store, db, payload) {
  const orderId = payload.orderId
  if (!orderId) return null
  const checkId = makeCheckId(orderId)
  const dueAt = payload.dueAt instanceof Date ? payload.dueAt : db.serverDate()
  const existing = await getOptionalDoc(store.collection('invariant_checks'), checkId)
  if (existing) {
    if (existing.status === CHECK_STATUS.LEASED) {
      return { checkId, existed: true, leased: true }
    }
    if (existing.status === CHECK_STATUS.MANUAL && payload.force !== true) {
      return { checkId, existed: true, leased: false, manual: true }
    }
    if (payload.force !== true && existing.status === CHECK_STATUS.QUEUED) {
      const next = asDate(existing.nextCheckAt)
      const nowMs = payload.nowMs == null ? Date.now() : Number(payload.nowMs)
      if (next && next.getTime() > nowMs) {
        return { checkId, existed: true, leased: false, scheduled: true }
      }
    }
    await store.collection('invariant_checks').doc(checkId).update({
      data: {
        status: CHECK_STATUS.QUEUED,
        nextCheckAt: dueAt,
        nextRetryAt: FAR_FUTURE,
        complaintId: payload.complaintId || existing.complaintId || '',
        enqueueReason: payload.reason || 'enqueue',
        lastError: existing.lastError === 'triage_event_write_failed'
          ? existing.lastError
          : '',
        updatedAt: db.serverDate()
      }
    })
    return { checkId, existed: true, leased: false }
  }
  await store.collection('invariant_checks').add({
    data: {
      _id: checkId,
      kind: KIND,
      targetType: 'order',
      targetId: orderId,
      complaintId: payload.complaintId || '',
      status: CHECK_STATUS.QUEUED,
      nextCheckAt: dueAt,
      nextRetryAt: FAR_FUTURE,
      leaseUntil: EPOCH,
      leaseOwner: '',
      attempts: 0,
      lastCheckedAt: null,
      lastError: '',
      lastOutcome: '',
      evidence: null,
      enqueueReason: payload.reason || 'enqueue',
      createdAt: db.serverDate(),
      updatedAt: db.serverDate()
    }
  })
  return { checkId, existed: false, leased: false }
}

async function enqueueComplaintInvariant(store, db, payload) {
  const queued = await enqueueCheck(store, db, Object.assign({}, payload, { force: true }))
  if (!queued) return null
  await writeEvent(store, db, {
    checkId: queued.checkId,
    kind: EVENT_KIND.SEED,
    action: payload.reason || 'complaint_created',
    attempt: 0,
    orderId: payload.orderId,
    complaintId: payload.complaintId || '',
    outcome: OUTCOME.OK
  })
  return queued
}

async function readWorkerState(db) {
  return getOptionalDoc(db.collection('invariant_worker_state'), WORKER_STATE_ID)
}

async function saveWorkerState(db, state) {
  const existing = await readWorkerState(db)
  const data = Object.assign({}, state, { updatedAt: db.serverDate() })
  if (existing) {
    await db.collection('invariant_worker_state').doc(WORKER_STATE_ID).update({ data })
    return
  }
  await db.collection('invariant_worker_state').add({
    data: Object.assign({ _id: WORKER_STATE_ID }, data)
  })
}

async function readStablePage(db, collectionName, equality, cursorField, cursor, limit, rangeCmd) {
  const filter = Object.assign({}, equality)
  if (cursor) filter[cursorField] = rangeCmd(cursor)
  const raw = (await db.collection(collectionName).where(filter).orderBy(cursorField, 'asc').limit(limit).get()).data
  if (cursor && raw.length === 0) {
    const wrapped = (await db.collection(collectionName).where(Object.assign({}, equality))
      .orderBy(cursorField, 'asc').limit(limit).get()).data
    const next = wrapped.length === limit ? wrapped[wrapped.length - 1][cursorField] : null
    return { data: wrapped, next, wrapped: true }
  }
  const next = raw.length === limit ? raw[raw.length - 1][cursorField] : null
  return { data: raw, next, wrapped: false }
}

function expiredLeaseFilter(db, horizon) {
  return {
    status: CHECK_STATUS.LEASED,
    leaseUntil: db.command.lt(horizon)
  }
}

async function recoverExpiredLeases(db, _, nowMs, batchSize, result) {
  const horizon = new Date(nowMs)
  const filter = expiredLeaseFilter(db, horizon)
  result.leaseSelect = { status: CHECK_STATUS.LEASED, range: 'leaseUntil', orderBy: ['leaseUntil', '_id'] }
  result.leaseQuery = { status: CHECK_STATUS.LEASED, leaseUntil: 'lt', orderBy: ['leaseUntil', '_id'] }
  const page = (await db.collection('invariant_checks')
    .where(filter)
    .orderBy('leaseUntil', 'asc')
    .orderBy('_id', 'asc')
    .limit(batchSize)
    .get()).data
  result.leaseCandidates = page.length
  for (const row of page) {
    const released = await db.collection('invariant_checks').where({
      _id: row._id,
      status: CHECK_STATUS.LEASED,
      leaseUntil: db.command.lt(horizon)
    }).update({
      data: {
        status: CHECK_STATUS.QUEUED,
        leaseOwner: '',
        leaseUntil: EPOCH,
        nextCheckAt: new Date(nowMs),
        nextRetryAt: FAR_FUTURE,
        updatedAt: db.serverDate()
      }
    })
    if (released.stats.updated === 1) result.leasesRecovered++
  }
}

async function enqueueOpenRow(db, row, result, nowMs, reason, counterKey) {
  if (!row.orderId) return
  const queued = await enqueueCheck(db, db, {
    orderId: row.orderId,
    complaintId: row._id,
    reason,
    dueAt: new Date(nowMs),
    nowMs
  })
  if (queued && !queued.existed) {
    result[counterKey]++
    await writeEvent(db, db, {
      checkId: queued.checkId,
      kind: EVENT_KIND.SEED,
      action: reason,
      attempt: 0,
      orderId: row.orderId,
      complaintId: row._id,
      outcome: OUTCOME.OK
    })
  } else if (queued && queued.existed && !queued.leased && !queued.scheduled && !queued.manual) {
    result[counterKey]++
  }
  if (queued && result.freshCheckIds && !queued.scheduled && !queued.leased && !queued.manual) {
    result.freshCheckIds.push(queued.checkId)
  }
}

async function seedFreshOpen(db, nowMs, limit, result) {
  const since = new Date(nowMs - DISCOVERY_SLA_MS)
  const filter = { status: 'open', createdAt: db.command.gt(since) }
  const newestLimit = Math.max(1, Math.ceil(limit / 2))
  const oldestLimit = Math.max(0, limit - newestLimit)
  result.freshOpenSelect = {
    status: 'open', range: 'createdAt', orderBy: ['createdAt', '_id'], direction: 'both'
  }
  const newest = (await db.collection('complaints')
    .where(filter)
    .orderBy('createdAt', 'desc')
    .orderBy('_id', 'desc')
    .limit(newestLimit)
    .get()).data
  const oldest = oldestLimit
    ? (await db.collection('complaints')
      .where(filter)
      .orderBy('createdAt', 'asc')
      .orderBy('_id', 'asc')
      .limit(oldestLimit)
      .get()).data
    : []
  const seen = Object.create(null)
  const page = []
  newest.concat(oldest).forEach(row => {
    if (!row || seen[row._id]) return
    seen[row._id] = true
    page.push(row)
  })
  result.freshOpenCandidates = page.length
  result.freshOpenNewest = newest.length
  result.freshOpenOldest = oldest.length
  for (const row of page) {
    await enqueueOpenRow(db, row, result, nowMs, 'seed_fresh_open', 'seededOpen')
  }
}

async function seedFreshHeld(db, nowMs, limit, result) {
  const since = new Date(nowMs - DISCOVERY_SLA_MS)
  const filter = {
    disputeHold: true,
    disputeHoldUpdatedAt: db.command.gt(since)
  }
  result.freshHeldSelect = {
    disputeHold: true,
    range: 'disputeHoldUpdatedAt',
    orderBy: ['disputeHoldUpdatedAt', '_id'],
    direction: 'desc'
  }
  const page = (await db.collection('orders')
    .where(filter)
    .orderBy('disputeHoldUpdatedAt', 'desc')
    .orderBy('_id', 'desc')
    .limit(limit)
    .get()).data
  result.freshHeldCandidates = page.length
  for (const row of page) {
    const queued = await enqueueCheck(db, db, {
      orderId: row._id,
      reason: 'seed_fresh_held',
      dueAt: new Date(nowMs),
      nowMs
    })
    if (queued && !queued.existed) {
      result.seededHeld++
      await writeEvent(db, db, {
        checkId: queued.checkId,
        kind: EVENT_KIND.SEED,
        action: 'seed_fresh_held',
        attempt: 0,
        orderId: row._id,
        outcome: OUTCOME.OK
      })
    } else if (queued && queued.existed && !queued.leased && !queued.scheduled && !queued.manual) {
      result.seededHeld++
    }
    if (queued && result.freshCheckIds && !queued.scheduled && !queued.leased && !queued.manual) {
      result.freshCheckIds.push(queued.checkId)
    }
  }
}

async function seedPage(db, kind, cursor, batchSize, result, nowMs) {
  if (kind === 'open') {
    const page = await readStablePage(
      db, 'complaints', { status: 'open' }, '_id', cursor, batchSize, db.command.gt
    )
    for (const row of page.data) {
      await enqueueOpenRow(db, row, result, nowMs, 'seed_open_complaint', 'seededOpen')
    }
    return page.next
  }
  const page = await readStablePage(
    db, 'orders', { disputeHold: true }, '_id', cursor, batchSize, db.command.gt
  )
  for (const row of page.data) {
    const queued = await enqueueCheck(db, db, {
      orderId: row._id,
      reason: 'seed_held_order',
      dueAt: new Date(nowMs),
      nowMs
    })
    if (queued && !queued.existed) {
      result.seededHeld++
      await writeEvent(db, db, {
        checkId: queued.checkId,
        kind: EVENT_KIND.SEED,
        action: 'seed_held_order',
        attempt: 0,
        orderId: row._id,
        outcome: OUTCOME.OK
      })
    } else if (queued && queued.existed && !queued.leased && !queued.scheduled && !queued.manual) {
      result.seededHeld++
    }
  }
  return page.next
}

async function startDbTransaction(db) {
  if (typeof db.startTransaction !== 'function') throw new Error('database transaction unavailable')
  const tx = await db.startTransaction()
  if (!tx || typeof tx.collection !== 'function' || typeof tx.commit !== 'function' || typeof tx.rollback !== 'function') {
    throw new Error('database transaction API incomplete')
  }
  return tx
}

async function rollbackQuietly(tx, log, fields) {
  if (!tx) return
  try { await tx.rollback() } catch {
    logFailure(log, 'invariant transaction rollback failed', 'transaction_rollback_failed', fields)
  }
}

function isAppliedSuccess(row, nowMs) {
  if (!row || row.status === CHECK_STATUS.LEASED) return false
  if (APPLIED_OUTCOMES.indexOf(row.lastOutcome) < 0) return false
  if (row.leaseOwner) return false
  const checked = asDate(row.lastCheckedAt)
  // 必须是本轮事务写入的 lastCheckedAt,避免把上次成功的 stale lastOutcome 当成这次已提交。
  if (!checked || checked.getTime() < Number(nowMs) - 2000) return false
  return true
}

function decideHold(order, openCount) {
  const shouldHold = openCount > 0
  if (!order && shouldHold) {
    return {
      outcome: OUTCOME.MANUAL,
      rule: 'open_complaint_missing_order',
      shouldHold: true,
      repair: null
    }
  }
  if (!order) {
    return {
      outcome: OUTCOME.SKIPPED,
      rule: 'missing_order_without_open_complaint',
      shouldHold: false,
      repair: null
    }
  }
  const holdBefore = order.disputeHold === true
  if (shouldHold && !holdBefore) {
    return {
      outcome: OUTCOME.SET_HOLD,
      rule: 'open_complaint_requires_hold',
      shouldHold: true,
      repair: true
    }
  }
  if (!shouldHold && holdBefore) {
    return {
      outcome: OUTCOME.CLEAR_HOLD,
      rule: 'no_open_complaint_clears_hold',
      shouldHold: false,
      repair: false
    }
  }
  return {
    outcome: OUTCOME.OK,
    rule: shouldHold ? 'open_complaint_hold_consistent' : 'no_open_complaint_no_hold',
    shouldHold,
    repair: null
  }
}

async function processClaimedCheck(db, check, owner, nowMs, log, result) {
  let tx
  let committed = false
  const orderId = check.targetId
  try {
    tx = await startDbTransaction(db)
    const current = await getOptionalDoc(tx.collection('invariant_checks'), check._id)
    if (!current || current.status !== CHECK_STATUS.LEASED || current.leaseOwner !== owner) {
      await rollbackQuietly(tx, log, { checkId: check._id })
      return { outcome: OUTCOME.SKIPPED, skipped: true }
    }
    const order = await getOptionalDoc(tx.collection('orders'), orderId)
    const openCount = (await tx.collection('complaints').where({ orderId, status: 'open' }).count()).total
    const decision = decideHold(order, openCount)
    if (decision.repair === true || decision.repair === false) {
      const upd = await tx.collection('orders').doc(orderId).update({
        data: holdWrite(decision.repair, db)
      })
      if (upd.stats.updated !== 1) throw new Error('disputeHold changed concurrently')
    }
    const attempts = Number(current.attempts) || 0
    const evidence = leafEvidence({
      orderId,
      orderStatus: order ? order.status : null,
      openComplaintCount: openCount,
      holdBefore: !!(order && order.disputeHold === true),
      holdAfter: decision.shouldHold,
      outcome: decision.outcome,
      rule: decision.rule,
      attempts
    })
    const eventKind = decision.outcome === OUTCOME.SET_HOLD || decision.outcome === OUTCOME.CLEAR_HOLD
      ? EVENT_KIND.REPAIR
      : decision.outcome === OUTCOME.MANUAL ? EVENT_KIND.TRIAGE : EVENT_KIND.CHECK
    await writeEvent(tx, db, {
      checkId: check._id,
      kind: eventKind,
      action: decision.rule,
      attempt: attempts,
      orderId,
      complaintId: current.complaintId || '',
      outcome: decision.outcome,
      evidence
    })
    const nextStatus = decision.outcome === OUTCOME.MANUAL
      ? CHECK_STATUS.MANUAL
      : decision.shouldHold ? CHECK_STATUS.QUEUED : CHECK_STATUS.SETTLED
    const nextCheckAt = nextStatus === CHECK_STATUS.QUEUED ? new Date(nowMs + RECHECK_MS) : EPOCH
    await tx.collection('invariant_checks').doc(check._id).update({
      data: {
        status: nextStatus,
        nextCheckAt,
        nextRetryAt: FAR_FUTURE,
        leaseOwner: '',
        leaseUntil: EPOCH,
        lastCheckedAt: db.serverDate(),
        lastError: decision.outcome === OUTCOME.MANUAL ? decision.rule : '',
        lastOutcome: decision.outcome,
        evidence,
        attempts: 0,
        updatedAt: db.serverDate()
      }
    })
    await tx.commit()
    committed = true
    return { outcome: decision.outcome, evidence }
  } catch (e) {
    if (!committed) await rollbackQuietly(tx, log, { checkId: check._id, orderId })
    let persisted = null
    try {
      persisted = await getOptionalDoc(db.collection('invariant_checks'), check._id)
    } catch {
      logFailure(log, 'invariant failure reread failed', 'failure_reread_failed', {
        checkId: check._id, orderId
      })
    }
    if (isAppliedSuccess(persisted, nowMs)) {
      return {
        outcome: persisted.lastOutcome,
        evidence: persisted.evidence || null,
        recovered: true
      }
    }
    if (persisted && persisted.status !== CHECK_STATUS.LEASED) {
      return { outcome: OUTCOME.SKIPPED, skipped: true }
    }
    if (persisted && persisted.leaseOwner && persisted.leaseOwner !== owner) {
      return { outcome: OUTCOME.SKIPPED, skipped: true }
    }
    const attempts = (Number(persisted && persisted.attempts != null ? persisted.attempts : check.attempts) || 0) + 1
    const manual = attempts >= MAX_ATTEMPTS
    const lastError = 'check_or_repair_failed'
    const written = await writeEventObserved(db, db, result, {
      checkId: check._id,
      kind: manual ? EVENT_KIND.TRIAGE : EVENT_KIND.CHECK,
      action: 'check_or_repair_failed',
      attempt: attempts,
      orderId,
      outcome: manual ? OUTCOME.MANUAL : OUTCOME.FAILED,
      evidence: { orderId, outcome: manual ? OUTCOME.MANUAL : OUTCOME.FAILED, rule: 'check_or_repair_failed', attempts }
    }, log, { checkId: check._id, orderId, attempts, action: 'check_or_repair_failed' })
    const eventWriteFailed = !!(written && written.failed)
    // 事件没写上就不要落 MANUAL：保持 queued 以便同一确定性事件可重试。
    const settleManual = manual && !eventWriteFailed
    const persistAttempts = eventWriteFailed
      ? (Number(persisted && persisted.attempts != null ? persisted.attempts : check.attempts) || 0)
      : attempts
    const released = await db.collection('invariant_checks').where({
      _id: check._id,
      status: CHECK_STATUS.LEASED,
      leaseOwner: owner
    }).update({
      data: {
        status: settleManual ? CHECK_STATUS.MANUAL : CHECK_STATUS.QUEUED,
        nextCheckAt: FAR_FUTURE,
        nextRetryAt: settleManual ? EPOCH : new Date(nowMs + backoffMs(Math.max(1, persistAttempts || attempts))),
        leaseOwner: '',
        leaseUntil: EPOCH,
        lastCheckedAt: db.serverDate(),
        lastError: eventWriteFailed ? 'triage_event_write_failed' : lastError,
        lastOutcome: settleManual ? OUTCOME.MANUAL : OUTCOME.FAILED,
        attempts: persistAttempts,
        evidence: leafEvidence({
          orderId,
          orderStatus: null,
          openComplaintCount: 0,
          holdBefore: false,
          holdAfter: false,
          outcome: settleManual ? OUTCOME.MANUAL : OUTCOME.FAILED,
          rule: eventWriteFailed ? 'triage_event_write_failed' : 'check_or_repair_failed',
          attempts: persistAttempts
        }),
        updatedAt: db.serverDate()
      }
    })
    if (!released || released.stats.updated !== 1) {
      return { outcome: OUTCOME.SKIPPED, skipped: true }
    }
    logFailure(log, 'invariant check failed, will retry or triage', 'check_or_repair_failed', {
      checkId: check._id, orderId, attempts
    })
    if (eventWriteFailed) {
      return { outcome: OUTCOME.FAILED, failed: true, eventWriteFailed: true }
    }
    return { outcome: settleManual ? OUTCOME.MANUAL : OUTCOME.FAILED, failed: true, manual: settleManual }
  }
}

async function readScheduledPage(db, rangeField, horizon, batchSize) {
  return (await db.collection('invariant_checks').where({
    status: CHECK_STATUS.QUEUED,
    [rangeField]: db.command.lt(horizon)
  }).orderBy(rangeField, 'asc').orderBy('_id', 'asc').limit(batchSize).get()).data
}

async function claimOne(db, check, owner, nowMs, log, result) {
  if (!result.claimedThisRun) result.claimedThisRun = Object.create(null)
  if (result.claimedThisRun[check._id]) return
  result.claimedThisRun[check._id] = true
  const claim = await db.collection('invariant_checks').where({
    _id: check._id,
    status: CHECK_STATUS.QUEUED
  }).update({
    data: {
      status: CHECK_STATUS.LEASED,
      leaseOwner: owner,
      leaseUntil: new Date(nowMs + LEASE_MS),
      updatedAt: db.serverDate()
    }
  })
  if (claim.stats.updated !== 1) {
    result.skipped++
    return
  }
  result.claimed++
  const processed = await processClaimedCheck(db, Object.assign({}, check, {
    status: CHECK_STATUS.LEASED, leaseOwner: owner
  }), owner, nowMs, log, result)
  if (processed.skipped) result.skipped++
  else if (processed.eventWriteFailed) result.failed++
  else if (processed.outcome === OUTCOME.SET_HOLD) { result.checked++; result.repairedSet++ }
  else if (processed.outcome === OUTCOME.CLEAR_HOLD) { result.checked++; result.repairedClear++ }
  else if (processed.outcome === OUTCOME.MANUAL) { result.manualTriage++; result.failed++ }
  else if (processed.failed) result.failed++
  else result.checked++
}

function runGuard(result) {
  if (result.timedOut) return false
  if (result.deadlineAt != null && Date.now() >= Number(result.deadlineAt)) {
    result.timedOut = true
    return false
  }
  if (result.timeBudgetMs != null && (Date.now() - Number(result.startedAt || 0)) >= Number(result.timeBudgetMs)) {
    result.timedOut = true
    return false
  }
  return true
}

function remainingBudget(result, workBudget) {
  if (!runGuard(result)) return 0
  const used = (Number(result.claimed) || 0) + (Number(result.triagedUnclaimed) || 0)
  return Math.max(0, workBudget - used)
}

async function persistProgress(db, result, nowMs, extras) {
  await saveWorkerState(db, Object.assign({
    openCursor: result.openCursor,
    heldCursor: result.heldCursor,
    capacityAlarm: result.capacityAlarm === true,
    capacityAlarmAt: result.capacityAlarm ? new Date(nowMs) : null,
    legacyHeldAlarm: result.legacyHeldAlarm === true,
    legacyHeldBacklog: Number(result.legacyHeldBacklog) || 0,
    failClosed: result.failClosed === true,
    timedOut: result.timedOut === true,
    timeBudgetMs: result.timeBudgetMs,
    opsUsed: Number(result.opsUsed) || 0
  }, extras || {}))
}

function mergeDueRetryFair(due, retry, budget) {
  const seen = new Set()
  const merged = []
  let di = 0
  let ri = 0
  while (merged.length < budget && (di < due.length || ri < retry.length)) {
    if (ri < retry.length) {
      const row = retry[ri++]
      if (!seen.has(row._id)) {
        seen.add(row._id)
        merged.push(row)
      }
    }
    if (merged.length >= budget) break
    if (di < due.length) {
      const row = due[di++]
      if (!seen.has(row._id)) {
        seen.add(row._id)
        merged.push(row)
      }
    }
  }
  return merged
}

async function claimFreshChecks(db, ids, owner, nowMs, log, result, workBudget) {
  for (const id of ids || []) {
    if (remainingBudget(result, workBudget) <= 0) break
    const check = await getOptionalDoc(db.collection('invariant_checks'), id)
    if (!check || check.status !== CHECK_STATUS.QUEUED) continue
    await claimOne(db, check, owner, nowMs, log, result)
  }
}

async function claimAndProcessDue(db, owner, nowMs, workBudget, log, result) {
  const left = remainingBudget(result, workBudget)
  if (left <= 0) {
    result.dueQueried = 0
    result.retryQueried = 0
    return
  }
  const horizon = dueHorizon(nowMs)
  const due = await readScheduledPage(db, 'nextCheckAt', horizon, left)
  const retry = await readScheduledPage(db, 'nextRetryAt', horizon, left)
  result.dueQueried = due.length
  result.retryQueried = retry.length
  result.dueSelect = { status: CHECK_STATUS.QUEUED, range: 'nextCheckAt', orderBy: ['nextCheckAt', '_id'] }
  result.retrySelect = { status: CHECK_STATUS.QUEUED, range: 'nextRetryAt', orderBy: ['nextRetryAt', '_id'] }
  const merged = mergeDueRetryFair(due, retry, left)
  result.dueRetryMerged = merged.length
  for (const check of merged) {
    if (remainingBudget(result, workBudget) <= 0) break
    await claimOne(db, check, owner, nowMs, log, result)
  }
}

const CAPACITY_ALARM_ID = 'capacity_alarm'
const LEGACY_HOLD_ALARM_ID = 'legacy_hold_alarm'

async function persistCapacityAlarm(db, result, nowMs) {
  const over = result.overCapacity === true
  result.capacityAlarm = over
  const existing = await getOptionalDoc(db.collection('invariant_checks'), CAPACITY_ALARM_ID)
  if (!over && !existing) return
  const data = {
    kind: KIND,
    targetType: 'worker',
    targetId: WORKER_STATE_ID,
    status: over ? CHECK_STATUS.MANUAL : CHECK_STATUS.SETTLED,
    lastOutcome: over ? OUTCOME.MANUAL : OUTCOME.OK,
    lastError: over ? 'capacity_over' : '',
    lastCheckedAt: db.serverDate(),
    enqueueReason: 'capacity_alarm',
    nextCheckAt: EPOCH,
    nextRetryAt: EPOCH,
    leaseOwner: '',
    leaseUntil: EPOCH,
    updatedAt: db.serverDate()
  }
  if (!existing) {
    await db.collection('invariant_checks').add({
      data: Object.assign({ _id: CAPACITY_ALARM_ID, createdAt: db.serverDate() }, data)
    })
  } else if (existing.status !== data.status || existing.lastError !== data.lastError) {
    await db.collection('invariant_checks').doc(CAPACITY_ALARM_ID).update({ data })
  }
  await writeEventObserved(db, db, result, {
    checkId: CAPACITY_ALARM_ID,
    kind: EVENT_KIND.TRIAGE,
    action: over ? 'capacity_over' : 'capacity_ok',
    attempt: over ? 1 : 0,
    outcome: over ? OUTCOME.MANUAL : OUTCOME.OK
  })
}

async function persistLegacyHeldAlarm(db, result, nowMs) {
  const active = (Number(result.legacyHeldBacklog) || 0) > 0
  result.legacyHeldAlarm = active
  if (!active) return
  await writeEventObserved(db, db, result, {
    checkId: LEGACY_HOLD_ALARM_ID,
    kind: EVENT_KIND.TRIAGE,
    action: 'legacy_hold_alarm',
    attempt: 1,
    outcome: OUTCOME.MANUAL
  })
}

async function claimManualQueued(store, rootDb, checkId, evidence) {
  const upd = await store.collection('invariant_checks').where({
    _id: checkId,
    status: CHECK_STATUS.QUEUED,
    leaseOwner: ''
  }).update({
    data: {
      status: CHECK_STATUS.MANUAL,
      lastOutcome: OUTCOME.MANUAL,
      lastCheckedAt: rootDb.serverDate(),
      lastError: evidence.rule || 'budget_unclaimed',
      evidence,
      leaseOwner: '',
      updatedAt: rootDb.serverDate()
    }
  })
  return !!(upd && upd.stats && upd.stats.updated === 1)
}

function leftoverTriageEvent(checkId, orderId) {
  return {
    checkId,
    kind: EVENT_KIND.TRIAGE,
    action: 'budget_unclaimed_set_hold',
    attempt: 0,
    orderId,
    outcome: OUTCOME.MANUAL,
    evidence: {
      orderId,
      outcome: OUTCOME.MANUAL,
      rule: 'budget_unclaimed_set_hold',
      attempts: 0
    }
  }
}

async function claimManualWithTriageEvent(db, check, evidence, result, log) {
  const payload = leftoverTriageEvent(check._id, check.targetId)
  const eventId = makeEventId(payload)
  let tx
  let committed = false
  try {
    tx = await startDbTransaction(db)
    const current = await getOptionalDoc(tx.collection('invariant_checks'), check._id)
    if (!current || current.status !== CHECK_STATUS.QUEUED || current.leaseOwner) {
      await rollbackQuietly(tx, log, { checkId: check._id })
      return { won: false }
    }
    await writeEvent(tx, db, payload)
    const won = await claimManualQueued(tx, db, check._id, evidence)
    if (!won) {
      await rollbackQuietly(tx, log, { checkId: check._id })
      return { won: false }
    }
    await tx.commit()
    committed = true
    return { won: true, eventId }
  } catch {
    if (!committed) await rollbackQuietly(tx, log, { checkId: check._id })
    let persisted = null
    let event = null
    try {
      persisted = await getOptionalDoc(db.collection('invariant_checks'), check._id)
      event = await getOptionalDoc(db.collection('invariant_events'), eventId)
    } catch {
      logFailure(log, 'invariant leftover triage reread failed', 'leftover_triage_reread_failed', {
        checkId: check._id
      })
    }
    if (persisted && persisted.status === CHECK_STATUS.MANUAL && event) {
      return { won: true, recovered: true, eventId }
    }
    if (result) result.errors = (Number(result.errors) || 0) + 1
    logFailure(log, 'invariant leftover triage transaction failed', 'leftover_triage_transaction_failed', {
      checkId: check._id, orderId: check.targetId
    })
    return { won: false, failed: true }
  }
}

function leftoverAccount(result, workBudget) {
  return remainingBudget(result, workBudget)
}

async function triageUnclaimedSeeded(db, result, nowMs, workBudget, opts) {
  const onAfterEnsureHold = opts && typeof opts.onAfterEnsureHold === 'function'
    ? opts.onAfterEnsureHold
    : null
  const log = opts && opts.log
  const seenIds = Object.create(null)
  const ids = (result.freshCheckIds || []).filter(id => {
    if (!id || seenIds[id]) return false
    seenIds[id] = true
    return true
  })
  for (const checkId of ids) {
    if (leftoverAccount(result, workBudget) <= 0) break
    const check = await getOptionalDoc(db.collection('invariant_checks'), checkId)
    if (!runGuard(result)) break
    if (!check || check.status !== CHECK_STATUS.QUEUED) continue
    if (check.lastOutcome || check.lastCheckedAt || (Number(check.attempts) || 0) > 0) continue
    const openCount = (await db.collection('complaints')
      .where({ orderId: check.targetId, status: 'open' }).count()).total
    if (!runGuard(result)) break
    if (openCount <= 0) continue
    const order = await getOptionalDoc(db.collection('orders'), check.targetId)
    if (!runGuard(result)) break
    if (order && order.disputeHold === true) {
      const leftoverEventId = makeEventId(leftoverTriageEvent(checkId, check.targetId))
      const leftoverEvent = await getOptionalDoc(db.collection('invariant_events'), leftoverEventId)
      if (!runGuard(result)) break
      if (leftoverEvent) continue
    }
    let holdOk = !!(order && order.disputeHold === true)
    if (!holdOk) {
      if (!runGuard(result)) break
      try {
        holdOk = await ensureHoldOnRoot(db, check.targetId)
      } catch {
        result.failed++
        result.errors = (Number(result.errors) || 0) + 1
        logFailure(log, 'invariant ensureHold failed during leftover triage', 'ensure_hold_failed', {
          checkId, orderId: check.targetId
        })
        continue
      }
      if (!runGuard(result)) break
      if (!holdOk) {
        const after = await getOptionalDoc(db.collection('orders'), check.targetId)
        if (!runGuard(result)) break
        holdOk = !!(after && after.disputeHold === true)
      }
      if (!holdOk) {
        result.failed++
        continue
      }
    }
    if (onAfterEnsureHold) await onAfterEnsureHold(check.targetId, checkId)
    if (!runGuard(result)) break
    const stillOpen = (await db.collection('complaints')
      .where({ orderId: check.targetId, status: 'open' }).count()).total
    if (!runGuard(result)) break
    if (stillOpen <= 0) continue
    const evidence = {
      rule: 'budget_unclaimed_set_hold',
      orderId: check.targetId,
      openBacklog: result.openBacklog,
      heldBacklog: result.heldBacklog
    }
    if (!runGuard(result)) break
    const claimed = await claimManualWithTriageEvent(db, check, evidence, result, log)
    if (!claimed.won) {
      if (claimed.failed) result.failed++
      continue
    }
    result.manualTriage++
    result.triagedUnclaimed = (Number(result.triagedUnclaimed) || 0) + 1
  }
}

async function runWorker(opts) {
  const db = opts.db
  const log = opts.log
  const owner = opts.owner || 'invariantWorker'
  const batchSize = opts.batchSize || BATCH_SIZE
  const seedPages = opts.seedPages || SEED_PAGES_PER_RUN
  const workBudget = seedPages * batchSize
  const nowMs = Date.now()
  const timeBudgetMs = opts.timeBudgetMs == null ? null : Number(opts.timeBudgetMs)
  const deadlineAt = opts.deadlineAt != null
    ? Number(opts.deadlineAt)
    : (timeBudgetMs == null ? null : nowMs + timeBudgetMs)
  const result = {
    seededOpen: 0,
    seededHeld: 0,
    leasesRecovered: 0,
    claimed: 0,
    checked: 0,
    repairedSet: 0,
    repairedClear: 0,
    failed: 0,
    manualTriage: 0,
    skipped: 0,
    errors: 0,
    openCursor: null,
    heldCursor: null,
    freshWindowMs: FRESH_WINDOW_MS,
    trigger: TRIGGER.config,
    seedPages,
    freshCheckIds: [],
    deadlineAt,
    timeBudgetMs,
    startedAt: nowMs,
    opsUsed: 0,
    triagedUnclaimed: 0,
    timedOut: false,
    slaClaimed: false,
    discoveryBudget: {
      seedPagesPerRun: seedPages,
      batchSize,
      workBudget,
      processBudget: workBudget,
      itemsPerMinute: workBudget,
      freshWindowMs: FRESH_WINDOW_MS,
      slaClaimed: false,
      timeBudgetMs,
      legacyHeldContract: DISCOVERY_BUDGET.legacyHeldContract,
      maxBacklogForAlarm: workBudget * 5
    }
  }
  let state = { openCursor: null, heldCursor: null }
  try {
    const saved = await readWorkerState(db)
    if (saved) {
      state.openCursor = saved.openCursor || null
      state.heldCursor = saved.heldCursor || null
    }
  } catch {
    result.errors++
    logFailure(log, 'invariant worker state read failed, will retry saved cursors next run', 'worker_state_read_failed')
    return result
  }
  result.openCursor = state.openCursor
  result.heldCursor = state.heldCursor
  try {
    await recoverExpiredLeases(db, log, nowMs, workBudget, result)
    const openBacklog = (await db.collection('complaints').where({ status: 'open' }).count()).total
    const heldBacklog = (await db.collection('orders').where({ disputeHold: true }).count()).total
    result.openBacklog = openBacklog
    result.heldBacklog = heldBacklog
    const heldWithTs = (await db.collection('orders').where({
      disputeHold: true,
      disputeHoldUpdatedAt: db.command.gt(new Date(0))
    }).count()).total
    result.legacyHeldBacklog = Math.max(0, heldBacklog - heldWithTs)
    result.overCapacity = openBacklog > result.discoveryBudget.maxBacklogForAlarm ||
      heldBacklog > result.discoveryBudget.maxBacklogForAlarm
    result.failClosed = result.overCapacity ||
      result.legacyHeldBacklog > result.discoveryBudget.maxBacklogForAlarm
    await persistCapacityAlarm(db, result, nowMs)
    await persistLegacyHeldAlarm(db, result, nowMs)
    if (runGuard(result)) await seedFreshOpen(db, nowMs, workBudget, result)
    if (runGuard(result)) await seedFreshHeld(db, nowMs, workBudget, result)
    let openCursor = state.openCursor
    let heldCursor = state.heldCursor
    for (let page = 0; page < seedPages; page++) {
      if (!runGuard(result)) break
      openCursor = await seedPage(db, 'open', openCursor, batchSize, result, nowMs)
      heldCursor = await seedPage(db, 'held', heldCursor, batchSize, result, nowMs)
      result.opsUsed = (Number(result.opsUsed) || 0) + 1
      result.openCursor = openCursor
      result.heldCursor = heldCursor
      await persistProgress(db, result, nowMs, { openBacklog, heldBacklog })
      if (opts.timeoutAfterSeedPages != null && page + 1 >= Number(opts.timeoutAfterSeedPages)) {
        result.timedOut = true
        result.timeoutInjected = 'after_seed_page'
        break
      }
    }
    if (runGuard(result)) {
      await seedPage(db, 'open', null, batchSize, result, nowMs)
      await seedPage(db, 'held', null, batchSize, result, nowMs)
    }
    if (runGuard(result)) {
      await claimFreshChecks(db, result.freshCheckIds, owner, nowMs, log, result, workBudget)
      await claimAndProcessDue(db, owner, nowMs, workBudget, log, result)
    }
    if (runGuard(result)) {
      await triageUnclaimedSeeded(db, result, nowMs, workBudget, opts)
    }
    result.cursorFrozen = false
    result.openCursor = openCursor
    result.heldCursor = heldCursor
    await persistProgress(db, result, nowMs, { openBacklog, heldBacklog })
  } catch {
    result.errors++
    logFailure(log, 'invariant worker run failed', 'worker_run_failed')
  }
  return result
}

module.exports = {
  KIND, CHECK_STATUS, EVENT_KIND, OUTCOME,
  BATCH_SIZE, LEASE_MS, RECHECK_MS, FRESH_WINDOW_MS, DISCOVERY_SLA_MS, SEED_PAGES_PER_RUN,
  CLOUD_TIMEOUT_MS, RUN_DEADLINE_MS, DISCOVERY_BUDGET, MAX_ATTEMPTS, APPLIED_OUTCOMES,
  FAR_FUTURE, TRIGGER, QUERY_CONTRACTS,
  makeCheckId, makeEventId, enqueueCheck, enqueueComplaintInvariant, writeEvent,
  expiredLeaseFilter, isAppliedSuccess, runWorker, decideHold, holdWrite, alignOrderHold
}
