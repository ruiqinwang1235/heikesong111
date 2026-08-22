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
const DISCOVERY_SLA_MS = 5 * 60 * 1000
const SEED_PAGES_PER_RUN = 5
const DISCOVERY_BUDGET = Object.freeze({
  seedPagesPerRun: SEED_PAGES_PER_RUN,
  batchSize: BATCH_SIZE,
  itemsPerMinute: SEED_PAGES_PER_RUN * BATCH_SIZE,
  slaMinutes: DISCOVERY_SLA_MS / 60000,
  maxBacklogForSla: SEED_PAGES_PER_RUN * BATCH_SIZE * (DISCOVERY_SLA_MS / 60000)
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
  discoverySlaMs: DISCOVERY_SLA_MS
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
  // 5 分钟窗口内的新 open 投诉:与 _id 轮转扫描独立,避免新行卡在游标后一整圈。
  // wx-server-sdk DatabaseQuery.orderBy 可链式叠加,对应复合索引 status+createdAt+_id。
  freshOpen: Object.freeze({
    collection: 'complaints',
    equality: { status: 'open' },
    range: 'createdAt',
    orderBy: ['createdAt', '_id']
  })
})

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
      if (next && next.getTime() > Date.now()) {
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
        lastError: '',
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
    dueAt: new Date(nowMs)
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
  if (queued && reason === 'seed_fresh_open' && result.freshCheckIds) {
    result.freshCheckIds.push(queued.checkId)
  }
}

async function seedFreshOpen(db, nowMs, limit, result) {
  const since = new Date(nowMs - DISCOVERY_SLA_MS)
  const filter = { status: 'open', createdAt: db.command.gt(since) }
  result.freshOpenSelect = { status: 'open', range: 'createdAt', orderBy: ['createdAt', '_id'] }
  const page = (await db.collection('complaints')
    .where(filter)
    .orderBy('createdAt', 'asc')
    .orderBy('_id', 'asc')
    .limit(limit)
    .get()).data
  result.freshOpenCandidates = page.length
  for (const row of page) {
    await enqueueOpenRow(db, row, result, nowMs, 'seed_fresh_open', 'seededOpen')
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
      dueAt: new Date(nowMs)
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
  try { await tx.rollback() } catch (e) {
    if (log) log.error('invariant transaction rollback failed', fields || {}, e)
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

async function processClaimedCheck(db, check, owner, nowMs, log) {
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
      const upd = await tx.collection('orders').doc(orderId).update({ data: { disputeHold: decision.repair } })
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
    } catch (readError) {
      if (log) log.error('invariant failure reread failed', { checkId: check._id, orderId }, readError)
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
    const lastError = String(e && (e.errMsg || e.message) || e || 'invariant check failed').slice(0, 240)
    const released = await db.collection('invariant_checks').where({
      _id: check._id,
      status: CHECK_STATUS.LEASED,
      leaseOwner: owner
    }).update({
      data: {
        status: manual ? CHECK_STATUS.MANUAL : CHECK_STATUS.QUEUED,
        nextCheckAt: FAR_FUTURE,
        nextRetryAt: manual ? EPOCH : new Date(nowMs + backoffMs(attempts)),
        leaseOwner: '',
        leaseUntil: EPOCH,
        lastCheckedAt: db.serverDate(),
        lastError,
        lastOutcome: manual ? OUTCOME.MANUAL : OUTCOME.FAILED,
        attempts,
        evidence: leafEvidence({
          orderId,
          orderStatus: null,
          openComplaintCount: 0,
          holdBefore: false,
          holdAfter: false,
          outcome: manual ? OUTCOME.MANUAL : OUTCOME.FAILED,
          rule: 'check_or_repair_failed',
          attempts
        }),
        updatedAt: db.serverDate()
      }
    })
    if (!released || released.stats.updated !== 1) {
      return { outcome: OUTCOME.SKIPPED, skipped: true }
    }
    await writeEvent(db, db, {
      checkId: check._id,
      kind: manual ? EVENT_KIND.TRIAGE : EVENT_KIND.CHECK,
      action: 'check_or_repair_failed',
      attempt: attempts,
      orderId,
      outcome: manual ? OUTCOME.MANUAL : OUTCOME.FAILED,
      evidence: { orderId, outcome: manual ? OUTCOME.MANUAL : OUTCOME.FAILED, rule: 'check_or_repair_failed', attempts }
    }).catch(() => {})
    if (log) log.error('invariant check failed, will retry or triage', { checkId: check._id, orderId, attempts }, e)
    return { outcome: manual ? OUTCOME.MANUAL : OUTCOME.FAILED, failed: true, manual }
  }
}

async function readScheduledPage(db, rangeField, horizon, batchSize) {
  return (await db.collection('invariant_checks').where({
    status: CHECK_STATUS.QUEUED,
    [rangeField]: db.command.lt(horizon)
  }).orderBy(rangeField, 'asc').orderBy('_id', 'asc').limit(batchSize).get()).data
}

async function claimOne(db, check, owner, nowMs, log, result) {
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
  }), owner, nowMs, log)
  if (processed.skipped) result.skipped++
  else if (processed.outcome === OUTCOME.SET_HOLD) { result.checked++; result.repairedSet++ }
  else if (processed.outcome === OUTCOME.CLEAR_HOLD) { result.checked++; result.repairedClear++ }
  else if (processed.outcome === OUTCOME.MANUAL) { result.manualTriage++; result.failed++ }
  else if (processed.failed) result.failed++
  else result.checked++
}

async function claimFreshChecks(db, ids, owner, nowMs, log, result) {
  for (const id of ids || []) {
    const check = await getOptionalDoc(db.collection('invariant_checks'), id)
    if (!check || check.status !== CHECK_STATUS.QUEUED) continue
    await claimOne(db, check, owner, nowMs, log, result)
  }
}

async function claimAndProcessDue(db, owner, nowMs, batchSize, log, result) {
  const horizon = dueHorizon(nowMs)
  const due = await readScheduledPage(db, 'nextCheckAt', horizon, batchSize)
  const retry = await readScheduledPage(db, 'nextRetryAt', horizon, batchSize)
  result.dueQueried = due.length
  result.retryQueried = retry.length
  result.dueSelect = { status: CHECK_STATUS.QUEUED, range: 'nextCheckAt', orderBy: ['nextCheckAt', '_id'] }
  result.retrySelect = { status: CHECK_STATUS.QUEUED, range: 'nextRetryAt', orderBy: ['nextRetryAt', '_id'] }
  const seen = new Set()
  const merged = []
  for (const row of due.concat(retry)) {
    if (seen.has(row._id)) continue
    seen.add(row._id)
    merged.push(row)
    if (merged.length >= batchSize) break
  }
  for (const check of merged) {
    await claimOne(db, check, owner, nowMs, log, result)
  }
}

async function runWorker(opts) {
  const db = opts.db
  const log = opts.log
  const owner = opts.owner || 'invariantWorker'
  const batchSize = opts.batchSize || BATCH_SIZE
  const seedPages = opts.seedPages || SEED_PAGES_PER_RUN
  const processBudget = seedPages * batchSize
  const nowMs = Date.now()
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
    discoverySlaMs: DISCOVERY_SLA_MS,
    trigger: TRIGGER.config,
    seedPages,
    freshCheckIds: [],
    discoveryBudget: {
      seedPagesPerRun: seedPages,
      batchSize,
      processBudget,
      itemsPerMinute: processBudget,
      slaMinutes: DISCOVERY_BUDGET.slaMinutes,
      maxBacklogForSla: processBudget * DISCOVERY_BUDGET.slaMinutes
    }
  }
  let state = { openCursor: null, heldCursor: null }
  try {
    const saved = await readWorkerState(db)
    if (saved) {
      state.openCursor = saved.openCursor || null
      state.heldCursor = saved.heldCursor || null
    }
  } catch (e) {
    result.errors++
    if (log) log.error('invariant worker state read failed, will retry saved cursors next run', {}, e)
    return result
  }
  result.openCursor = state.openCursor
  result.heldCursor = state.heldCursor
  try {
    await recoverExpiredLeases(db, log, nowMs, processBudget, result)
    const openBacklog = (await db.collection('complaints').where({ status: 'open' }).count()).total
    const heldBacklog = (await db.collection('orders').where({ disputeHold: true }).count()).total
    result.openBacklog = openBacklog
    result.heldBacklog = heldBacklog
    result.overCapacity = openBacklog > result.discoveryBudget.maxBacklogForSla ||
      heldBacklog > result.discoveryBudget.maxBacklogForSla
    await seedFreshOpen(db, nowMs, processBudget, result)
    await claimFreshChecks(db, result.freshCheckIds, owner, nowMs, log, result)
    let openCursor = state.openCursor
    let heldCursor = state.heldCursor
    for (let page = 0; page < seedPages; page++) {
      openCursor = await seedPage(db, 'open', openCursor, batchSize, result, nowMs)
      heldCursor = await seedPage(db, 'held', heldCursor, batchSize, result, nowMs)
    }
    result.openCursor = openCursor
    result.heldCursor = heldCursor
    await claimAndProcessDue(db, owner, nowMs, processBudget, log, result)
    await saveWorkerState(db, {
      openCursor: result.openCursor,
      heldCursor: result.heldCursor
    })
  } catch (e) {
    result.errors++
    if (log) log.error('invariant worker run failed', {}, e)
  }
  return result
}

module.exports = {
  KIND, CHECK_STATUS, EVENT_KIND, OUTCOME,
  BATCH_SIZE, LEASE_MS, RECHECK_MS, DISCOVERY_SLA_MS, SEED_PAGES_PER_RUN,
  DISCOVERY_BUDGET, MAX_ATTEMPTS, APPLIED_OUTCOMES,
  FAR_FUTURE, TRIGGER, QUERY_CONTRACTS,
  makeCheckId, makeEventId, enqueueCheck, enqueueComplaintInvariant, writeEvent,
  expiredLeaseFilter, isAppliedSuccess, runWorker, decideHold
}
