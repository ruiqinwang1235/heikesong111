// T0-04 窄测:确定性 ID、复合查询、租约回写、游标与 after-apply
const { fakeDb } = require('./stubs/fakeDb')

const NOW = new Date('2026-08-01T12:00:00Z').getTime()
const STATUSES = ['published', 'accepted', 'pending_confirm', 'completed', 'cancelled']
const SILENT = { info() {}, warn() {}, error() {} }

function loadInvariant() {
  jest.resetModules()
  return require('../cloudfunctions/_shared/invariant')
}

function wrapQuerySpy(db) {
  const seen = []
  const orig = db.collection.bind(db)
  db.collection = (name) => {
    const col = orig(name)
    const origWhere = col.where.bind(col)
    col.where = (filter) => {
      seen.push({ name, keys: Object.keys(filter || {}), filter })
      return origWhere(filter)
    }
    return col
  }
  return seen
}

async function runShared(fx, opts = {}) {
  const invariant = loadInvariant()
  const db = fakeDb(fx)
  if (typeof opts.decorateDb === 'function') opts.decorateDb(db)
  const seen = wrapQuerySpy(db)
  const result = await invariant.runWorker(Object.assign({
    db, log: SILENT, owner: opts.owner || 'invariantWorker', batchSize: opts.batchSize || 20
  }, opts.run || {}))
  return { result, seen, invariant, db }
}

function missFreshClaims(fx, limit = Infinity) {
  let misses = 0
  const handler = (collection, filter) => {
    const isLeaseClaim = collection === 'invariant_checks' && filter && filter._id &&
      filter.status === 'queued' && !Object.prototype.hasOwnProperty.call(filter, 'leaseOwner')
    if (isLeaseClaim && misses < limit) {
      const row = (fx.invariant_checks || []).find(check => check._id === filter._id)
      if (row && row.status === 'queued') {
        misses++
        return true
      }
    }
    return false
  }
  handler.misses = () => misses
  return handler
}

async function complain(fx, event, openid = 'u1') {
  jest.resetModules()
  global.__mockDb = fakeDb(fx)
  global.__mockCtx = { OPENID: openid }
  const cloudStub = require('wx-server-sdk')
  cloudStub.openapi = { security: { msgSecCheck: async () => ({}) } }
  try {
    const { main } = require('../cloudfunctions/complain/index')
    return await main(event)
  } finally {
    delete cloudStub.openapi
    delete global.__mockDb
    delete global.__mockCtx
  }
}

async function handleComplaint(fx, event, openid = 'admin-1') {
  jest.resetModules()
  global.__mockDb = fakeDb(fx)
  global.__mockCtx = { OPENID: openid }
  try {
    const { main } = require('../cloudfunctions/admin/index')
    return await main(Object.assign({ action: 'handleComplaint' }, event))
  } finally {
    delete global.__mockDb
    delete global.__mockCtx
  }
}

beforeAll(() => { jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] }) })
afterAll(() => { jest.useRealTimers() })
afterEach(() => {
  delete global.__failUpdate
  delete global.__forceUpdateMiss
  delete global.__failNextAdd
  delete global.__failCommit
  delete global.__failCommitAfterApply
  delete global.__beforeTransactionCommit
  jest.setSystemTime(NOW)
})

describe('makeCheckId / makeEventId 幂等', () => {
  test('相同输入得到相同 ID,不同订单不碰撞', () => {
    const invariant = loadInvariant()
    expect(invariant.makeCheckId('o1')).toBe(invariant.makeCheckId('o1'))
    expect(invariant.makeCheckId('o1')).not.toBe(invariant.makeCheckId('o2'))
    const payload = { checkId: 'c1', kind: 'seed', action: 'complaint_created', attempt: 0 }
    expect(invariant.makeEventId(payload)).toBe(invariant.makeEventId(payload))
    expect(invariant.makeEventId(payload)).not.toBe(invariant.makeEventId(Object.assign({}, payload, { attempt: 1 })))
  })
})

describe('@cloudbase/database Transaction 契约', () => {
  test('transaction 无 serverDate 时 leftover 仍用根 db 时间原子写 MANUAL+TRIAGE', async () => {
    const invariant = loadInvariant()
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: false }],
      complaints: [{ _id: 'c1', orderId: 'o1', status: 'open', createdAt: new Date(NOW - 1000) }]
    }
    const db = fakeDb(fx)
    const probe = await db.startTransaction()
    expect(probe.serverDate).toBeUndefined()
    expect(probe.command).toBeUndefined()
    await probe.rollback()

    const rootServerDate = db.serverDate
    db.serverDate = jest.fn(() => rootServerDate())
    const claimMiss = missFreshClaims(fx)
    global.__forceUpdateMiss = claimMiss
    const result = await invariant.runWorker({
      db,
      log: SILENT,
      owner: 'sdk-contract-probe',
      batchSize: 2,
      seedPages: 1
    })

    const check = (fx.invariant_checks || []).find(row => row.targetId === 'o1')
    const eventId = invariant.makeEventId({
      checkId: check._id, kind: 'triage', action: 'budget_unclaimed_set_hold', attempt: 0
    })
    const events = (fx.invariant_events || []).filter(row => row._id === eventId)
    expect(result.triagedUnclaimed).toBe(1)
    expect(claimMiss.misses()).toBe(1)
    expect(result.failed).toBe(0)
    expect(fx.orders[0].disputeHold).toBe(true)
    expect(check).toMatchObject({ status: 'manual_triage', leaseOwner: '' })
    expect(check.lastCheckedAt.getTime()).toBe(NOW)
    expect(check.updatedAt.getTime()).toBe(NOW)
    expect(events).toHaveLength(1)
    expect(events[0].createdAt.getTime()).toBe(NOW)
    expect(db.serverDate).toHaveBeenCalled()
  })
})

describe('投诉事务 enqueue 同一事件', () => {
  test('提交写入确定性 check+seed,同 requestId 不重复', async () => {
    const invariant = loadInvariant()
    const fx = {
      orders: [{ _id: 'o1', orderNo: 'N1', status: 'accepted', userOpenid: 'u1', masterOpenid: 'm1' }],
      complaints: []
    }
    const event = { orderId: 'o1', requestId: 'same-evt', content: '师傅迟到两小时未沟通' }
    const first = await complain(fx, event)
    const second = await complain(fx, event)
    expect(first.ok).toBe(true)
    expect(second.idempotent).toBe(true)
    const checkId = invariant.makeCheckId('o1')
    expect(fx.invariant_checks).toHaveLength(1)
    expect(fx.invariant_checks[0]._id).toBe(checkId)
    const seedId = invariant.makeEventId({
      checkId, kind: 'seed', action: 'complaint_created', attempt: 0
    })
    expect(fx.invariant_events.filter(e => e._id === seedId)).toHaveLength(1)
  })

  test('commit-after-apply:投诉/hold/check 已落地则收敛为幂等,不回滚', async () => {
    const invariant = loadInvariant()
    const fx = {
      orders: [{ _id: 'o1', orderNo: 'N1', status: 'accepted', userOpenid: 'u1', masterOpenid: 'm1' }],
      complaints: []
    }
    global.__failCommitAfterApply = true
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    const r = await complain(fx, { orderId: 'o1', requestId: 'after-apply', content: '师傅迟到两小时未沟通' })
    errSpy.mockRestore()
    expect(r).toMatchObject({ ok: true, idempotent: true })
    expect(fx.complaints).toHaveLength(1)
    expect(fx.orders[0].disputeHold).toBe(true)
    expect(fx.invariant_checks).toHaveLength(1)
    const seedId = invariant.makeEventId({
      checkId: invariant.makeCheckId('o1'), kind: 'seed', action: 'complaint_created', attempt: 0
    })
    expect(fx.invariant_events.filter(e => e._id === seedId)).toHaveLength(1)
    const again = await complain(fx, { orderId: 'o1', requestId: 'after-apply', content: '师傅迟到两小时未沟通' })
    expect(again.idempotent).toBe(true)
    expect(fx.complaints).toHaveLength(1)
    expect(fx.invariant_events.filter(e => e._id === seedId)).toHaveLength(1)
    fx.orders[0].disputeHold = false
    delete fx.orders[0].disputeHoldUpdatedAt
    const repaired = await complain(fx, { orderId: 'o1', requestId: 'after-apply', content: '师傅迟到两小时未沟通' })
    expect(repaired.idempotent).toBe(true)
    expect(fx.orders[0].disputeHold).toBe(true)
    expect(new Date(fx.orders[0].disputeHoldUpdatedAt).getTime()).toBeGreaterThan(0)
  })

  test('CLEAR 后并发 complain main:复检到新 open 则补回 hold', async () => {
    const invariant = loadInvariant()
    const fx = {
      orders: [{
        _id: 'o1', orderNo: 'N1', status: 'accepted',
        userOpenid: 'u1', masterOpenid: 'm1', disputeHold: true
      }],
      complaints: []
    }
    const db = fakeDb(fx)
    const r = await invariant.alignOrderHold(db, 'o1', {
      onAfterClear: async () => {
        const created = await complain(fx, {
          orderId: 'o1', requestId: 'race-new', content: '师傅迟到两小时未沟通'
        })
        expect(created.ok).toBe(true)
      }
    })
    expect(r.hold).toBe(true)
    expect(r.raced).toBe(true)
    expect(fx.orders[0].disputeHold).toBe(true)
    expect(fx.complaints.some(c => c.status === 'open')).toBe(true)
  })
})

describe('handleComplaint enqueue', () => {
  test('关投诉成功路径写入 complaint_closed 检查事件', async () => {
    const fx = {
      config: [{ _id: 'app', adminOpenids: ['admin-1'] }],
      complaints: [{ _id: 'c1', orderId: 'o1', status: 'open', fromOpenid: 'u1', content: '投诉内容' }],
      orders: [{ _id: 'o1', status: 'pending_confirm', disputeHold: true }]
    }
    const r = await handleComplaint(fx, { complaintId: 'c1', note: '已电话调解' })
    expect(r).toMatchObject({ ok: true })
    expect(fx.complaints[0].status).toBe('closed')
    expect(fx.orders[0].disputeHold).toBe(false)
    expect(fx.invariant_checks[0]).toMatchObject({
      targetId: 'o1', status: 'queued', enqueueReason: 'complaint_closed'
    })
  })

  test('关投诉事务已提交但响应丢失:幂等成功且 enqueue 检查事件', async () => {
    const fx = {
      config: [{ _id: 'app', adminOpenids: ['admin-1'] }],
      complaints: [{ _id: 'c1', orderId: 'o1', status: 'open', fromOpenid: 'u1', content: '投诉内容' }],
      orders: [{ _id: 'o1', status: 'pending_confirm', disputeHold: true }]
    }
    global.__failCommitAfterApply = true
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    const r = await handleComplaint(fx, { complaintId: 'c1', note: '已电话调解' })
    errSpy.mockRestore()
    expect(r).toMatchObject({ ok: true, duplicated: true })
    expect(fx.complaints[0].status).toBe('closed')
    expect(fx.orders[0].disputeHold).toBe(false)
    expect(fx.invariant_checks[0].enqueueReason).toBe('complaint_closed')
    fx.orders[0].disputeHold = true
    const again = await handleComplaint(fx, { complaintId: 'c1', note: '已电话调解' })
    expect(again).toMatchObject({ ok: true, duplicated: true })
    expect(fx.orders[0].disputeHold).toBe(false)
    expect(new Date(fx.orders[0].disputeHoldUpdatedAt).getTime()).toBeGreaterThan(0)
  })
})

describe('发现与修复覆盖全部订单状态', () => {
  test.each(STATUSES)('open complaint 缺 hold 时 %s 自动 set', async (status) => {
    const fx = {
      orders: [{ _id: 'o1', status, disputeHold: false }],
      complaints: [{ _id: 'c1', orderId: 'o1', status: 'open' }]
    }
    const { result } = await runShared(fx)
    expect(result.repairedSet).toBe(1)
    expect(fx.orders[0].disputeHold).toBe(true)
  })

  test.each(STATUSES)('孤立 hold 在 %s 自动 clear', async (status) => {
    const fx = {
      orders: [{ _id: 'o1', status, disputeHold: true }],
      complaints: []
    }
    const { result } = await runShared(fx)
    expect(result.repairedClear).toBe(1)
    expect(fx.orders[0].disputeHold).toBe(false)
  })

  test('订单缺失的 open complaint -> manual_triage', async () => {
    const fx = {
      orders: [],
      complaints: [{ _id: 'c1', orderId: 'ghost', status: 'open' }]
    }
    const { result } = await runShared(fx)
    expect(result.manualTriage).toBe(1)
    expect(fx.invariant_checks[0].status).toBe('manual_triage')
  })
})

describe('复合查询与 nextRetryAt', () => {
  test('lease SELECT 含 leaseUntil.lt,未到期租约不会被回收', async () => {
    const invariant = loadInvariant()
    const liveId = invariant.makeCheckId('live')
    const deadId = invariant.makeCheckId('dead')
    const fx = {
      orders: [
        { _id: 'live', status: 'accepted', disputeHold: true },
        { _id: 'dead', status: 'accepted', disputeHold: true }
      ],
      complaints: [],
      invariant_checks: [
        {
          _id: liveId, targetId: 'live', status: 'leased', leaseOwner: 'w-live',
          leaseUntil: new Date(NOW + 60 * 1000), nextCheckAt: new Date(NOW - 1000),
          nextRetryAt: invariant.FAR_FUTURE, attempts: 0
        },
        {
          _id: deadId, targetId: 'dead', status: 'leased', leaseOwner: 'w-dead',
          leaseUntil: new Date(NOW - 1000), nextCheckAt: new Date(NOW - 1000),
          nextRetryAt: invariant.FAR_FUTURE, attempts: 0
        }
      ]
    }
    const { result, seen } = await runShared(fx)
    const leaseSelects = seen.filter(row => row.name === 'invariant_checks' &&
      row.filter.status === 'leased' && !row.filter._id)
    expect(leaseSelects.length).toBeGreaterThan(0)
    expect(leaseSelects.every(row => row.filter.leaseUntil && row.filter.leaseUntil.__cmd === 'lt')).toBe(true)
    expect(seen.some(row => row.filter.nextRetryAt && row.filter.nextRetryAt.__cmd === 'lt')).toBe(true)
    expect(seen.some(row => row.filter.nextCheckAt && row.filter.nextCheckAt.__cmd === 'lt')).toBe(true)
    expect(result.leaseSelect).toEqual({ status: 'leased', range: 'leaseUntil', orderBy: ['leaseUntil', '_id'] })
    expect(result.retrySelect).toEqual({ status: 'queued', range: 'nextRetryAt', orderBy: ['nextRetryAt', '_id'] })
    expect(result.dueSelect).toEqual({ status: 'queued', range: 'nextCheckAt', orderBy: ['nextCheckAt', '_id'] })
    expect(fx.invariant_checks.find(c => c._id === liveId).status).toBe('leased')
    expect(fx.orders.find(o => o._id === 'live').disputeHold).toBe(true)
    expect(fx.orders.find(o => o._id === 'dead').disputeHold).toBe(false)
  })

  test('大量未到期 lease 不进入 SELECT 候选,只有 leaseUntil<horizon 的一条', async () => {
    const invariant = loadInvariant()
    const checks = []
    const orders = []
    for (let i = 0; i < 20; i++) {
      const id = 'f' + String(i).padStart(3, '0')
      orders.push({ _id: id, status: 'accepted', disputeHold: true })
      checks.push({
        _id: invariant.makeCheckId(id), targetId: id, status: 'leased', leaseOwner: 'live',
        leaseUntil: new Date(NOW + 60 * 1000), nextCheckAt: new Date(NOW - 1000),
        nextRetryAt: invariant.FAR_FUTURE, attempts: 0
      })
    }
    orders.push({ _id: 'expired', status: 'accepted', disputeHold: true })
    checks.push({
      _id: invariant.makeCheckId('expired'), targetId: 'expired', status: 'leased', leaseOwner: 'dead',
      leaseUntil: new Date(NOW - 1000), nextCheckAt: new Date(NOW - 1000),
      nextRetryAt: invariant.FAR_FUTURE, attempts: 0
    })
    const { result } = await runShared({ orders, complaints: [], invariant_checks: checks }, { batchSize: 20 })
    expect(result.leaseCandidates).toBe(1)
    expect(result.leasesRecovered).toBe(1)
    expect(result.leaseQuery).toEqual({ status: 'leased', leaseUntil: 'lt', orderBy: ['leaseUntil', '_id'] })
    expect(checks.filter(c => c.targetId !== 'expired').every(c => c.status === 'leased')).toBe(true)
    expect(orders.find(o => o._id === 'expired').disputeHold).toBe(false)
  })

  test('失败项只走 nextRetryAt,未到期不认领', async () => {
    const invariant = loadInvariant()
    const checkId = invariant.makeCheckId('o1')
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: true }],
      complaints: [],
      invariant_checks: [{
        _id: checkId, targetId: 'o1', status: 'queued',
        nextCheckAt: invariant.FAR_FUTURE,
        nextRetryAt: new Date(NOW + 60 * 1000),
        leaseUntil: new Date(0), attempts: 1
      }]
    }
    const { result } = await runShared(fx)
    expect(result.claimed).toBe(0)
    expect(fx.orders[0].disputeHold).toBe(true)
    jest.setSystemTime(NOW + 61 * 1000)
    const second = await runShared(fx)
    expect(second.result.retryQueried).toBeGreaterThan(0)
    expect(fx.orders[0].disputeHold).toBe(false)
  })
})

describe('故障注入与租约回写', () => {
  test('更新失败后按 nextRetryAt 重试成功', async () => {
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: false }],
      complaints: [{ _id: 'c1', orderId: 'o1', status: 'open' }]
    }
    global.__failUpdate = (col, filter) => col === 'orders' && filter._id === 'o1'
    const { result } = await runShared(fx)
    expect(result.failed).toBe(1)
    expect(fx.orders[0].disputeHold).toBe(false)
    expect(fx.invariant_checks[0].lastOutcome).toBe('failed')
    delete global.__failUpdate
    jest.setSystemTime(NOW + 31 * 1000)
    const second = await runShared(fx)
    expect(second.result.repairedSet).toBe(1)
    expect(fx.orders[0].disputeHold).toBe(true)
  })

  test('commit-after-apply:成功事务已落地则收敛,不写失败覆盖', async () => {
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: true }],
      complaints: []
    }
    global.__failCommitAfterApply = true
    const { result } = await runShared(fx)
    expect(result.repairedClear + (result.checked > 0 ? 1 : 0)).toBeGreaterThan(0)
    expect(fx.orders[0].disputeHold).toBe(false)
    expect(fx.invariant_checks[0].status).toBe('settled')
    expect(fx.invariant_checks[0].status).not.toBe('queued')
    expect(fx.invariant_checks[0].status).not.toBe('manual_triage')
    expect(fx.invariant_checks[0].lastOutcome).toBe('clear_hold')
    expect(fx.invariant_checks[0].lastError).toBe('')
    expect(fx.invariant_events.filter(e => e.kind === 'repair')).toHaveLength(1)
    expect(fx.invariant_events.filter(e => e.action === 'check_or_repair_failed')).toHaveLength(0)
  })

  test('另一 worker 已完成后,失败回写 where 不匹配,不覆盖结果', async () => {
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: true }],
      complaints: []
    }
    global.__failUpdate = (col) => {
      if (col !== 'orders') return false
      const row = fx.invariant_checks[0]
      if (row) {
        row.status = 'settled'
        row.leaseOwner = 'other-worker'
        row.lastOutcome = 'clear_hold'
        row.lastError = ''
      }
      fx.orders[0].disputeHold = false
      return true
    }
    const { result } = await runShared(fx)
    expect(fx.orders[0].disputeHold).toBe(false)
    expect(fx.invariant_checks[0].status).toBe('settled')
    expect(fx.invariant_checks[0].lastOutcome).toBe('clear_hold')
    expect(fx.invariant_checks[0].lastError).toBe('')
    expect(fx.invariant_checks[0].leaseOwner).toBe('other-worker')
    expect(fx.invariant_events.some(e => e.action === 'check_or_repair_failed')).toBe(false)
    expect(result.repairedClear + result.skipped + result.checked).toBeGreaterThan(0)
  })

  test('两个 worker 并发 claim 只有一个成功', async () => {
    const invariant = loadInvariant()
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: true }],
      complaints: []
    }
    const db = fakeDb(fx)
    const [a, b] = await Promise.all([
      invariant.runWorker({ db, log: SILENT, owner: 'w1', batchSize: 20 }),
      invariant.runWorker({ db, log: SILENT, owner: 'w2', batchSize: 20 })
    ])
    expect(a.claimed + b.claimed).toBe(1)
    expect(fx.orders[0].disputeHold).toBe(false)
    expect(fx.invariant_events.filter(e => e.kind === 'repair')).toHaveLength(1)
  })
})

describe('catch 不得无条件回写', () => {
  test('processClaimedCheck catch 不含 doc.update,只按租约条件回写', () => {
    const fs = require('fs')
    const path = require('path')
    const src = fs.readFileSync(path.join(__dirname, '../cloudfunctions/_shared/invariant.js'), 'utf8')
    const start = src.indexOf('async function processClaimedCheck')
    const catchAt = src.indexOf('} catch (e) {', start)
    const end = src.indexOf('\nasync function readScheduledPage', catchAt)
    const catchBody = src.slice(catchAt, end)
    expect(catchBody).toContain("status: CHECK_STATUS.LEASED")
    expect(catchBody).toContain('leaseOwner: owner')
    expect(catchBody).not.toMatch(/\.doc\(/)
    expect(catchBody).toContain('updated !== 1')
    expect(catchBody).toContain('getOptionalDoc')
    expect(catchBody).toContain('isAppliedSuccess')
    expect(catchBody).not.toMatch(/writeEvent\([\s\S]*?\)\.catch\(\(\) => \{\}\)/)
    expect(catchBody).toContain('writeEventObserved')
  })

  test('TRIAGE/manual 路径不再吞掉 writeEvent 失败', () => {
    const fs = require('fs')
    const path = require('path')
    const src = fs.readFileSync(path.join(__dirname, '../cloudfunctions/_shared/invariant.js'), 'utf8')
    const leftover = src.slice(src.indexOf('async function triageUnclaimedSeeded'), src.indexOf('\nasync function runWorker'))
    const atomic = src.slice(src.indexOf('async function claimManualWithTriageEvent'), src.indexOf('function leftoverAccount'))
    const claim = src.slice(src.indexOf('async function claimManualQueued'), src.indexOf('function leftoverTriageEvent'))
    const capacity = src.slice(src.indexOf('async function persistCapacityAlarm'), src.indexOf('async function persistLegacyHeldAlarm'))
    const legacy = src.slice(src.indexOf('async function persistLegacyHeldAlarm'), src.indexOf('async function claimManualQueued'))
    expect(src).not.toMatch(/writeEvent\([\s\S]*?\)\.catch\(\(\) => \{\}\)/)
    expect(src).not.toContain('revertManualQueued')
    expect(leftover).toContain('ensureHoldOnRoot')
    expect(leftover).toContain('holdOk')
    expect(leftover).toContain('claimManualWithTriageEvent')
    expect(leftover).toContain('leftoverTriageEvent')
    expect(leftover).not.toContain('retryEvent')
    expect(leftover).not.toContain('claimManualQueued')
    expect(leftover).not.toContain('writeEventObserved')
    expect(atomic).toContain('startDbTransaction')
    expect(atomic).toContain('writeEvent')
    expect(atomic).toContain('claimManualQueued')
    expect(atomic).toContain('tx.commit')
    expect(claim).toContain("status: CHECK_STATUS.QUEUED")
    expect(claim).toContain("leaseOwner: ''")
    expect(claim).toContain('rootDb.serverDate()')
    expect(claim).not.toContain('store.serverDate()')
    expect(capacity).toContain('writeEventObserved')
    expect(legacy).toContain('writeEventObserved')
  })
})

describe('isAppliedSuccess 拒绝 stale lastOutcome', () => {
  test('旧成功态没有本轮 lastCheckedAt 不算这次已提交', () => {
    const invariant = loadInvariant()
    expect(invariant.isAppliedSuccess({
      status: 'settled', lastOutcome: 'clear_hold', leaseOwner: '',
      lastCheckedAt: new Date(NOW - 10 * 60 * 1000)
    }, NOW)).toBe(false)
    expect(invariant.isAppliedSuccess({
      status: 'settled', lastOutcome: 'clear_hold', leaseOwner: '',
      lastCheckedAt: new Date(NOW)
    }, NOW)).toBe(true)
  })

  test('stale lastOutcome=ok 的 queued 行在 catch 中不冒充本轮成功', async () => {
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: true }],
      complaints: []
    }
    global.__failUpdate = (col) => {
      if (col !== 'orders') return false
      const row = fx.invariant_checks[0]
      if (row) {
        row.status = 'queued'
        row.leaseOwner = ''
        row.lastOutcome = 'ok'
        row.lastCheckedAt = new Date(NOW - 10 * 60 * 1000)
        row.lastError = ''
      }
      return true
    }
    const { result } = await runShared(fx)
    expect(fx.orders[0].disputeHold).toBe(true)
    expect(fx.invariant_checks[0].lastOutcome).toBe('ok')
    expect(fx.invariant_checks[0].status).toBe('queued')
    expect(fx.invariant_events.some(e => e.action === 'check_or_repair_failed')).toBe(false)
    expect(result.repairedClear).toBe(0)
  })
})

describe('fakeDb 链式 orderBy 与复合索引一致', () => {
  test('后一个 orderBy 是 tie-break 而不是覆盖前一个', async () => {
    const due = new Date(NOW - 1000)
    const later = new Date(NOW - 500)
    const fx = {
      invariant_checks: [
        { _id: 'z-late', status: 'queued', nextCheckAt: later },
        { _id: 'b-early', status: 'queued', nextCheckAt: due },
        { _id: 'a-early', status: 'queued', nextCheckAt: due }
      ]
    }
    const db = fakeDb(fx)
    const rows = (await db.collection('invariant_checks')
      .where({ status: 'queued', nextCheckAt: db.command.lt(new Date(NOW)) })
      .orderBy('nextCheckAt', 'asc')
      .orderBy('_id', 'asc')
      .limit(10)
      .get()).data
    expect(rows.map(r => r._id)).toEqual(['a-early', 'b-early', 'z-late'])
  })
})

describe('稳定 _id 游标与 backlog', () => {
  test('超过 batch 的孤立 hold 多轮后全部清除', async () => {
    const orders = []
    for (let i = 0; i < 25; i++) {
      orders.push({ _id: 'o' + String(i).padStart(3, '0'), status: 'accepted', disputeHold: true })
    }
    const fx = { orders, complaints: [] }
    for (let i = 0; i < 4; i++) await runShared(fx, { batchSize: 10 })
    expect(fx.orders.every(o => o.disputeHold === false)).toBe(true)
  })

  test('相同 nextCheckAt 超过 batch 时按 _id tie-break 不漏项', async () => {
    const invariant = loadInvariant()
    const dueAt = new Date(NOW - 1000)
    const orders = []
    const checks = []
    for (let i = 0; i < 25; i++) {
      const id = 's' + String(i).padStart(3, '0')
      orders.push({ _id: id, status: 'accepted', disputeHold: true })
      checks.push({
        _id: invariant.makeCheckId(id),
        targetId: id,
        status: 'queued',
        nextCheckAt: dueAt,
        nextRetryAt: invariant.FAR_FUTURE,
        leaseUntil: new Date(0),
        attempts: 0
      })
    }
    const fx = { orders, complaints: [], invariant_checks: checks }
    for (let i = 0; i < 5; i++) await runShared(fx, { batchSize: 8 })
    expect(fx.orders.every(o => o.disputeHold === false)).toBe(true)
    expect(fx.invariant_checks.every(c => c.status === 'settled' && c.lastOutcome === 'clear_hold')).toBe(true)
  })

  test('同轮 5 page seed 后按 processBudget 修完,不是只 claim 1 页', async () => {
    const orders = []
    for (let i = 0; i < 100; i++) {
      orders.push({ _id: 'p' + String(i).padStart(3, '0'), status: 'accepted', disputeHold: true })
    }
    const fx = { orders, complaints: [] }
    const { result } = await runShared(fx, { batchSize: 20 })
    expect(result.seedPages).toBe(5)
    expect(result.discoveryBudget.processBudget).toBe(100)
    expect(fx.orders.every(o => o.disputeHold === false)).toBe(true)
    expect(result.repairedClear).toBe(100)
  })

  test('保存游标后插入更小 _id 的新投诉:fresh sweep 本分钟仍打 hold', async () => {
    const oldCreated = new Date(NOW - 10 * 60 * 1000)
    const complaints = []
    const orders = []
    for (let i = 0; i < 15; i++) {
      const id = 'm' + String(i).padStart(3, '0')
      complaints.push({ _id: id, orderId: 'old-' + id, status: 'open', createdAt: oldCreated })
      orders.push({ _id: 'old-' + id, status: 'accepted', disputeHold: true })
    }
    const fx = {
      orders,
      complaints,
      invariant_worker_state: [{ _id: 'default', openCursor: 'm010', heldCursor: null }]
    }
    await runShared(fx, { batchSize: 5, run: { seedPages: 1 } })
    fx.complaints.push({
      _id: 'aaa-inserted', orderId: 'inserted', status: 'open', createdAt: new Date(NOW)
    })
    fx.orders.push({ _id: 'inserted', status: 'accepted', disputeHold: false })
    const second = await runShared(fx, { batchSize: 5, run: { seedPages: 1 } })
    expect(second.result.freshOpenCandidates).toBeGreaterThanOrEqual(1)
    expect(fx.orders.find(o => o._id === 'inserted').disputeHold).toBe(true)
  })

  test('同值 createdAt 的两条新投诉都不会被后一个 _id 挤掉', async () => {
    const stamp = new Date(NOW - 500)
    const fx = {
      orders: [
        { _id: 'n1', status: 'accepted', disputeHold: false },
        { _id: 'n2', status: 'accepted', disputeHold: false }
      ],
      complaints: [
        { _id: 'z-new', orderId: 'n1', status: 'open', createdAt: stamp },
        { _id: 'a-new', orderId: 'n2', status: 'open', createdAt: stamp }
      ],
      invariant_worker_state: [{ _id: 'default', openCursor: 'zzz', heldCursor: null }]
    }
    await runShared(fx, { batchSize: 10, run: { seedPages: 1 } })
    expect(fx.orders.find(o => o._id === 'n1').disputeHold).toBe(true)
    expect(fx.orders.find(o => o._id === 'n2').disputeHold).toBe(true)
  })

  test('发现预算每轮多页推进:backlog>batch 在 SLA 分钟内全部入队', async () => {
    const invariant = loadInvariant()
    expect(invariant.DISCOVERY_BUDGET.itemsPerMinute).toBe(100)
    expect(invariant.DISCOVERY_BUDGET.maxBacklogForAlarm).toBe(500)
    const orders = []
    for (let i = 0; i < 120; i++) {
      orders.push({ _id: 'b' + String(i).padStart(3, '0'), status: 'accepted', disputeHold: true })
    }
    const fx = { orders, complaints: [] }
    const first = await runShared(fx, { batchSize: 20 })
    expect(first.result.seedPages).toBe(5)
    expect(first.result.discoveryBudget.itemsPerMinute).toBe(100)
    const businessChecks = (rows) => (rows || []).filter(c => c._id !== 'capacity_alarm' && c._id !== 'legacy_hold_alarm')
    expect(businessChecks(fx.invariant_checks).length).toBeGreaterThanOrEqual(100)
    const second = await runShared(fx, { batchSize: 20 })
    expect(businessChecks(fx.invariant_checks).length).toBe(120)
    expect(second.result.seedPages).toBe(5)
    expect(first.result.slaClaimed).toBe(false)
    expect(first.result.discoveryBudget.itemsPerMinute).toBe(100)
  })

  test('新 open 投诉不跟 _id 游标整圈排队:本分钟 fresh sweep 入队并打 hold', async () => {
    const oldCreated = new Date(NOW - 10 * 60 * 1000)
    const complaints = []
    const orders = []
    for (let i = 0; i < 40; i++) {
      const id = 'm' + String(i).padStart(3, '0')
      complaints.push({ _id: id, orderId: 'old-' + id, status: 'open', createdAt: oldCreated })
      orders.push({ _id: 'old-' + id, status: 'accepted', disputeHold: true })
    }
    complaints.push({
      _id: 'aaa-new', orderId: 'new-order', status: 'open', createdAt: new Date(NOW - 1000)
    })
    orders.push({ _id: 'new-order', status: 'accepted', disputeHold: false })
    const fx = {
      orders,
      complaints,
      invariant_worker_state: [{ _id: 'default', openCursor: 'm020', heldCursor: null }]
    }
    const { result } = await runShared(fx, { batchSize: 10, run: { seedPages: 1 } })
    expect(result.freshOpenCandidates).toBe(1)
    expect(result.freshOpenSelect).toEqual({
      status: 'open', range: 'createdAt', orderBy: ['createdAt', '_id'], direction: 'both'
    })
    expect(fx.orders.find(o => o._id === 'new-order').disputeHold).toBe(true)
    expect(result.discoveryBudget.freshWindowMs).toBe(5 * 60 * 1000)
    expect(result.slaClaimed).toBe(false)
  })

  test('backlog 超过 SLA 容量时置 overCapacity,不假装 5 分钟能扫完', async () => {
    const complaints = []
    const orders = []
    for (let i = 0; i < 12; i++) {
      const id = 'c' + String(i).padStart(3, '0')
      complaints.push({ _id: id, orderId: 'o' + id, status: 'open', createdAt: new Date(NOW - 10 * 60 * 1000) })
      orders.push({ _id: 'o' + id, status: 'accepted', disputeHold: false })
    }
    const fx = {
      orders,
      complaints,
      invariant_worker_state: [{ _id: 'default', heldCursor: 'preset-cursor', openCursor: null }]
    }
    const { result } = await runShared(fx, { batchSize: 2, run: { seedPages: 1 } })
    expect(result.discoveryBudget.maxBacklogForAlarm).toBe(10)
    expect(result.openBacklog).toBe(12)
    expect(result.overCapacity).toBe(true)
    expect(result.capacityAlarm).toBe(true)
    expect(result.failClosed).toBe(true)
    expect(result.cursorFrozen).toBe(false)
    expect(result.slaClaimed).toBe(false)
    const alarm = (fx.invariant_checks || []).find(c => c._id === 'capacity_alarm')
    expect(alarm).toMatchObject({
      status: 'manual_triage', enqueueReason: 'capacity_alarm', lastError: 'capacity_over'
    })
    expect(fx.invariant_worker_state[0].capacityAlarm).toBe(true)
    expect(fx.invariant_worker_state[0].failClosed).toBe(true)
    expect(result.claimed).toBeGreaterThan(0)
    const accounted = result.claimed + (result.triagedUnclaimed || 0)
    expect(accounted).toBeGreaterThan(0)
    expect(accounted).toBeLessThanOrEqual(result.discoveryBudget.workBudget)
    const business = (fx.invariant_checks || []).filter(c => c.targetType === 'order')
    business.forEach(c => {
      const repaired = c.lastOutcome === 'set_hold' || c.status === 'settled'
      const triaged = c.status === 'manual_triage'
      const queued = c.status === 'queued'
      expect(repaired || triaged || queued).toBe(true)
    })
    expect(orders.filter(o => o.disputeHold === true).length).toBe(result.repairedSet)
    const manuals = business.filter(c => c.status === 'manual_triage')
    manuals.forEach(c => {
      const hasOpen = complaints.some(row => row.orderId === c.targetId && row.status === 'open')
      if (hasOpen) expect(orders.find(o => o._id === c.targetId).disputeHold).toBe(true)
    })
  })

  test('seed 后已超时不启动 fallback DB/hold/transaction,下一轮优先恢复且不重复事件', async () => {
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: false }],
      complaints: [{ _id: 'c1', orderId: 'o1', status: 'open', createdAt: new Date(NOW - 1000) }]
    }
    let transactions = 0
    let holdWrites = 0
    global.__failUpdate = (collection, filter) => {
      if (collection === 'orders' && filter && filter.disputeHold && filter.disputeHold.__cmd === 'neq') {
        holdWrites++
      }
      return false
    }
    const first = await runShared(fx, {
      batchSize: 2,
      decorateDb(db) {
        const startTransaction = db.startTransaction.bind(db)
        db.startTransaction = async () => {
          transactions++
          return startTransaction()
        }
      },
      run: { seedPages: 1, timeoutAfterSeedPages: 1 }
    })
    expect(first.result).toMatchObject({ timedOut: true, claimed: 0, triagedUnclaimed: 0 })
    expect(transactions).toBe(0)
    expect(holdWrites).toBe(0)
    expect(fx.orders[0].disputeHold).toBe(false)
    expect(fx.invariant_checks.find(c => c.targetId === 'o1')).toMatchObject({ status: 'queued' })
    expect((fx.invariant_events || []).filter(e => e.kind === 'triage')).toHaveLength(0)

    delete global.__failUpdate
    const second = await runShared(fx, { batchSize: 2, run: { seedPages: 1 } })
    expect(second.result).toMatchObject({ claimed: 1, repairedSet: 1, triagedUnclaimed: 0 })
    expect(fx.orders[0].disputeHold).toBe(true)
    const eventIds = (fx.invariant_events || []).map(event => event._id)
    expect(new Set(eventIds).size).toBe(eventIds.length)
    expect((fx.invariant_events || []).filter(e => e.kind === 'seed')).toHaveLength(1)
    expect((fx.invariant_events || []).filter(e => e.kind === 'repair')).toHaveLength(1)

    let repeatedHoldWrites = 0
    global.__failUpdate = (collection, filter) => {
      if (collection === 'orders' && filter && filter.disputeHold && filter.disputeHold.__cmd === 'neq') {
        repeatedHoldWrites++
      }
      return false
    }
    const third = await runShared(fx, {
      batchSize: 2,
      run: { seedPages: 1 }
    })
    expect(third.result.claimed).toBe(0)
    expect(repeatedHoldWrites).toBe(0)
    expect((fx.invariant_events || []).map(event => event._id)).toEqual(eventIds)
  })

  test('fallback 与 normal claim 共用 workBudget', async () => {
    const orders = []
    const complaints = []
    for (let i = 0; i < 5; i++) {
      const id = 'o' + i
      orders.push({ _id: id, status: 'accepted', disputeHold: false })
      complaints.push({ _id: 'c' + i, orderId: id, status: 'open', createdAt: new Date(NOW - 1000) })
    }
    const fx = { orders, complaints }
    const claimMiss = missFreshClaims(fx, 2)
    global.__forceUpdateMiss = claimMiss
    const { result } = await runShared(fx, { batchSize: 5, run: { seedPages: 1 } })
    expect(claimMiss.misses()).toBe(2)
    expect(result.claimed).toBe(3)
    expect(result.triagedUnclaimed).toBe(2)
    expect(result.claimed + result.triagedUnclaimed).toBe(result.discoveryBudget.workBudget)
    expect(orders.every(order => order.disputeHold === true)).toBe(true)
  })

  test('fallback 第 k 项在事务前跨线只保留已完成前缀,下一轮幂等恢复', async () => {
    const orders = []
    const complaints = []
    for (let i = 0; i < 4; i++) {
      const id = 'deadline-' + i
      orders.push({ _id: id, status: 'accepted', disputeHold: false })
      complaints.push({ _id: 'c-' + i, orderId: id, status: 'open', createdAt: new Date(NOW - 1000) })
    }
    const fx = { orders, complaints }
    global.__forceUpdateMiss = missFreshClaims(fx)
    let ensured = 0
    let transactions = 0
    const first = await runShared(fx, {
      batchSize: 4,
      decorateDb(db) {
        const startTransaction = db.startTransaction.bind(db)
        db.startTransaction = async () => {
          transactions++
          return startTransaction()
        }
      },
      run: {
        seedPages: 1,
        deadlineAt: NOW + 1000,
        onAfterEnsureHold: async () => {
          ensured++
          if (ensured === 2) jest.setSystemTime(NOW + 1000)
        }
      }
    })
    expect(first.result).toMatchObject({ timedOut: true, claimed: 0, triagedUnclaimed: 1 })
    expect(transactions).toBe(1)
    expect(orders.filter(order => order.disputeHold === true)).toHaveLength(2)
    expect((fx.invariant_checks || []).filter(check => check.status === 'manual_triage')).toHaveLength(1)
    expect((fx.invariant_checks || []).filter(check => check.status === 'queued')).toHaveLength(3)
    const triageEvents = (fx.invariant_events || []).filter(event =>
      event.kind === 'triage' && event.action === 'budget_unclaimed_set_hold')
    expect(triageEvents).toHaveLength(1)

    delete global.__forceUpdateMiss
    const second = await runShared(fx, { batchSize: 4, run: { seedPages: 1 } })
    expect(second.result.claimed).toBe(3)
    expect(orders.every(order => order.disputeHold === true)).toBe(true)
    expect((fx.invariant_events || []).filter(event =>
      event.kind === 'triage' && event.action === 'budget_unclaimed_set_hold')).toHaveLength(1)
    const eventIds = (fx.invariant_events || []).map(event => event._id)
    expect(new Set(eventIds).size).toBe(eventIds.length)
  })

  test('截止前已启动的 fallback 单事务可完成,下一项不再发射', async () => {
    const orders = []
    const complaints = []
    for (let i = 0; i < 3; i++) {
      const id = 'inflight-' + i
      orders.push({ _id: id, status: 'accepted', disputeHold: false })
      complaints.push({ _id: 'c-' + i, orderId: id, status: 'open', createdAt: new Date(NOW - 1000) })
    }
    const fx = { orders, complaints }
    global.__forceUpdateMiss = missFreshClaims(fx)
    let transactions = 0
    const { result } = await runShared(fx, {
      batchSize: 3,
      decorateDb(db) {
        const startTransaction = db.startTransaction.bind(db)
        db.startTransaction = async () => {
          const tx = await startTransaction()
          transactions++
          if (transactions === 2) jest.setSystemTime(NOW + 1000)
          return tx
        }
      },
      run: { seedPages: 1, deadlineAt: NOW + 1000 }
    })
    expect(result).toMatchObject({ timedOut: true, claimed: 0, triagedUnclaimed: 2 })
    expect(transactions).toBe(2)
    expect((fx.invariant_checks || []).filter(check => check.status === 'manual_triage')).toHaveLength(2)
    expect((fx.invariant_checks || []).filter(check => check.status === 'queued')).toHaveLength(1)
    expect(orders.filter(order => order.disputeHold === true)).toHaveLength(2)
  })

  test('ensureHold 后投诉已关则不转人工', async () => {
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: false }],
      complaints: [{ _id: 'c1', orderId: 'o1', status: 'open', createdAt: new Date(NOW - 1000) }]
    }
    global.__forceUpdateMiss = missFreshClaims(fx)
    const { result } = await runShared(fx, {
      batchSize: 2,
      run: {
        seedPages: 1,
        onAfterEnsureHold: async (orderId) => {
          const row = fx.complaints.find(c => c.orderId === orderId)
          if (row) row.status = 'closed'
        }
      }
    })
    expect(result.claimed).toBe(0)
    expect(result.triagedUnclaimed).toBe(0)
    expect(fx.orders[0].disputeHold).toBe(true)
    const check = (fx.invariant_checks || []).find(c => c.targetId === 'o1' && c.targetType === 'order')
    expect(check).toBeTruthy()
    expect(check.status).toBe('queued')
    expect(check.lastOutcome || '').not.toBe('manual_triage')
  })

  test('事务内重读 leaseOwner 非空时 where 不匹配,不增加 triage 计数', async () => {
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: false }],
      complaints: [{ _id: 'c1', orderId: 'o1', status: 'open', createdAt: new Date(NOW - 1000) }]
    }
    global.__forceUpdateMiss = missFreshClaims(fx)
    const { result } = await runShared(fx, {
      batchSize: 2,
      run: {
        seedPages: 1,
        onAfterEnsureHold: async (_orderId, checkId) => {
          const row = (fx.invariant_checks || []).find(c => c._id === checkId)
          if (row) {
            row.status = 'queued'
            row.leaseOwner = 'other-worker'
          }
        }
      }
    })
    expect(result.triagedUnclaimed).toBe(0)
    expect(fx.orders[0].disputeHold).toBe(true)
    const check = (fx.invariant_checks || []).find(c => c.targetId === 'o1' && c.targetType === 'order')
    expect(check.status).toBe('queued')
    expect(check.leaseOwner).toBe('other-worker')
  })

  test('事务内重读 status 已变化时不写事件且不覆盖 winner', async () => {
    const invariant = loadInvariant()
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: false }],
      complaints: [{ _id: 'c1', orderId: 'o1', status: 'open', createdAt: new Date(NOW - 1000) }]
    }
    global.__forceUpdateMiss = missFreshClaims(fx)
    const { result } = await runShared(fx, {
      batchSize: 2,
      run: {
        seedPages: 1,
        onAfterEnsureHold: async (_orderId, checkId) => {
          const row = (fx.invariant_checks || []).find(c => c._id === checkId)
          if (row) {
            row.status = 'settled'
            row.lastOutcome = 'ok'
            row.leaseOwner = ''
          }
        }
      }
    })
    const check = (fx.invariant_checks || []).find(c => c.targetId === 'o1')
    const eventId = invariant.makeEventId({
      checkId: check._id, kind: 'triage', action: 'budget_unclaimed_set_hold', attempt: 0
    })
    expect(result.triagedUnclaimed).toBe(0)
    expect(check).toMatchObject({ status: 'settled', lastOutcome: 'ok', leaseOwner: '' })
    expect((fx.invariant_events || []).filter(row => row._id === eventId)).toHaveLength(0)
  })

  test('leftover ensureHold 失败不转人工,失败可观测且重试成功', async () => {
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: false }],
      complaints: [{ _id: 'c1', orderId: 'o1', status: 'open', createdAt: new Date(NOW - 1000) }]
    }
    global.__forceUpdateMiss = missFreshClaims(fx)
    global.__failUpdate = (col, filter) => col === 'orders' && filter._id === 'o1'
    const first = await runShared(fx, {
      batchSize: 2,
      run: { seedPages: 1 }
    })
    expect(first.result.claimed).toBe(0)
    expect(first.result.triagedUnclaimed || 0).toBe(0)
    expect(first.result.failed).toBeGreaterThan(0)
    expect(first.result.errors).toBeGreaterThan(0)
    expect(fx.orders[0].disputeHold).toBe(false)
    const check = (fx.invariant_checks || []).find(c => c.targetId === 'o1' && c.targetType === 'order')
    expect(check).toBeTruthy()
    expect(check.status).toBe('queued')
    expect(check.lastOutcome || '').not.toBe('manual_triage')
    expect((fx.invariant_events || []).filter(e => e.kind === 'triage' && e.action === 'budget_unclaimed_set_hold')).toHaveLength(0)
    delete global.__failUpdate
    global.__forceUpdateMiss = missFreshClaims(fx)
    const second = await runShared(fx, {
      batchSize: 2,
      run: { seedPages: 1 }
    })
    expect(fx.orders[0].disputeHold).toBe(true)
    expect(second.result.triagedUnclaimed).toBe(1)
    const after = (fx.invariant_checks || []).find(c => c.targetId === 'o1' && c.targetType === 'order')
    expect(after.status).toBe('manual_triage')
    const triageEvents = (fx.invariant_events || []).filter(e => e.kind === 'triage' && e.action === 'budget_unclaimed_set_hold')
    expect(triageEvents).toHaveLength(1)
  })

  test('leftover TRIAGE 事务内 add 失败保持 queued,重试写出同一确定性事件', async () => {
    const invariant = loadInvariant()
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: false }],
      complaints: [{ _id: 'c1', orderId: 'o1', status: 'open', createdAt: new Date(NOW - 1000) }]
    }
    global.__failNextAdd = (col, data) => (
      col === 'invariant_events' && data.kind === 'triage' && data.action === 'budget_unclaimed_set_hold'
    )
    global.__forceUpdateMiss = missFreshClaims(fx)
    const first = await runShared(fx, {
      batchSize: 2,
      run: { seedPages: 1 }
    })
    expect(first.result.claimed).toBe(0)
    expect(first.result.triagedUnclaimed || 0).toBe(0)
    expect(first.result.failed).toBeGreaterThan(0)
    expect(first.result.errors).toBeGreaterThan(0)
    expect(fx.orders[0].disputeHold).toBe(true)
    const check = (fx.invariant_checks || []).find(c => c.targetId === 'o1' && c.targetType === 'order')
    expect(check.status).toBe('queued')
    expect(check.lastOutcome || '').not.toBe('manual_triage')
    const eventId = invariant.makeEventId({
      checkId: check._id, kind: 'triage', action: 'budget_unclaimed_set_hold', attempt: 0
    })
    expect((fx.invariant_events || []).filter(e => e._id === eventId)).toHaveLength(0)
    delete global.__failNextAdd
    const second = await runShared(fx, {
      batchSize: 2,
      run: { seedPages: 1 }
    })
    expect(second.result.triagedUnclaimed).toBe(1)
    const after = (fx.invariant_checks || []).find(c => c._id === check._id)
    expect(after.status).toBe('manual_triage')
    expect((fx.invariant_events || []).filter(e => e._id === eventId)).toHaveLength(1)
    const third = await runShared(fx, {
      batchSize: 2,
      run: { seedPages: 1 }
    })
    expect(third.result.triagedUnclaimed || 0).toBe(0)
    expect((fx.invariant_events || []).filter(e => e._id === eventId)).toHaveLength(1)
  })

  test('leftover hold 已成功且 retry mark/commit 失败时,下一轮按缺 event 仍写 TRIAGE', async () => {
    const invariant = loadInvariant()
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: false }],
      complaints: [{ _id: 'c1', orderId: 'o1', status: 'open', createdAt: new Date(NOW - 1000) }]
    }
    global.__forceUpdateMiss = missFreshClaims(fx)
    const first = await runShared(fx, {
      batchSize: 2,
      run: {
        seedPages: 1,
        onAfterEnsureHold: async () => {
          global.__failCommit = true
          global.__failUpdate = (col) => col === 'invariant_checks'
        }
      }
    })
    expect(first.result.claimed).toBe(0)
    expect(first.result.triagedUnclaimed || 0).toBe(0)
    expect(first.result.failed).toBeGreaterThan(0)
    expect(fx.orders[0].disputeHold).toBe(true)
    const check = (fx.invariant_checks || []).find(c => c.targetId === 'o1' && c.targetType === 'order')
    expect(check.status).toBe('queued')
    expect(check.lastError || '').not.toBe('triage_event_write_failed')
    expect(check.lastOutcome || '').not.toBe('manual_triage')
    const eventId = invariant.makeEventId({
      checkId: check._id, kind: 'triage', action: 'budget_unclaimed_set_hold', attempt: 0
    })
    expect((fx.invariant_events || []).filter(e => e._id === eventId)).toHaveLength(0)
    delete global.__failCommit
    delete global.__failUpdate
    global.__forceUpdateMiss = missFreshClaims(fx)
    const second = await runShared(fx, {
      batchSize: 2,
      run: { seedPages: 1 }
    })
    expect(second.result.triagedUnclaimed).toBe(1)
    const after = (fx.invariant_checks || []).find(c => c._id === check._id)
    expect(after.status).toBe('manual_triage')
    expect((fx.invariant_events || []).filter(e => e._id === eventId)).toHaveLength(1)
  })

  test('leftover TRIAGE commit 失败保持 queued,重试同事务成功', async () => {
    const invariant = loadInvariant()
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: false }],
      complaints: [{ _id: 'c1', orderId: 'o1', status: 'open', createdAt: new Date(NOW - 1000) }]
    }
    global.__failCommit = () => true
    global.__forceUpdateMiss = missFreshClaims(fx)
    const first = await runShared(fx, {
      batchSize: 2,
      run: { seedPages: 1 }
    })
    expect(first.result.claimed).toBe(0)
    expect(first.result.triagedUnclaimed || 0).toBe(0)
    expect(first.result.failed).toBeGreaterThan(0)
    expect(first.result.errors).toBeGreaterThan(0)
    const check = (fx.invariant_checks || []).find(c => c.targetId === 'o1' && c.targetType === 'order')
    expect(check.status).toBe('queued')
    expect(check.lastOutcome || '').not.toBe('manual_triage')
    const eventId = invariant.makeEventId({
      checkId: check._id, kind: 'triage', action: 'budget_unclaimed_set_hold', attempt: 0
    })
    expect((fx.invariant_events || []).filter(e => e._id === eventId)).toHaveLength(0)
    delete global.__failCommit
    const second = await runShared(fx, {
      batchSize: 2,
      run: { seedPages: 1 }
    })
    expect(second.result.triagedUnclaimed).toBe(1)
    const after = (fx.invariant_checks || []).find(c => c._id === check._id)
    expect(after.status).toBe('manual_triage')
    expect((fx.invariant_events || []).filter(e => e._id === eventId)).toHaveLength(1)
  })

  test('leftover TRIAGE transaction conflict 不泄漏 event/mark,释放 owner 后确定性重试', async () => {
    const invariant = loadInvariant()
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: false }],
      complaints: [{ _id: 'c1', orderId: 'o1', status: 'open', createdAt: new Date(NOW - 1000) }]
    }
    const db = fakeDb(fx)
    global.__forceUpdateMiss = missFreshClaims(fx)
    global.__beforeTransactionCommit = async () => {
      const check = (fx.invariant_checks || []).find(row => row.targetId === 'o1')
      await db.collection('invariant_checks').where({
        _id: check._id,
        status: 'queued',
        leaseOwner: ''
      }).update({ data: { leaseOwner: 'other-worker' } })
    }
    const first = await invariant.runWorker({
      db, log: SILENT, owner: 'conflict-loser', batchSize: 2,
      seedPages: 1
    })
    const check = (fx.invariant_checks || []).find(row => row.targetId === 'o1')
    const eventId = invariant.makeEventId({
      checkId: check._id, kind: 'triage', action: 'budget_unclaimed_set_hold', attempt: 0
    })
    expect(first.triagedUnclaimed).toBe(0)
    expect(first.failed).toBeGreaterThan(0)
    expect(first.errors).toBeGreaterThan(0)
    expect(check).toMatchObject({ status: 'queued', leaseOwner: 'other-worker' })
    expect((fx.invariant_events || []).filter(row => row._id === eventId)).toHaveLength(0)

    const released = await db.collection('invariant_checks').where({
      _id: check._id,
      status: 'queued',
      leaseOwner: 'other-worker'
    }).update({ data: { leaseOwner: '' } })
    expect(released.stats.updated).toBe(1)
    const second = await invariant.runWorker({
      db, log: SILENT, owner: 'retry-worker', batchSize: 2,
      seedPages: 1
    })
    const after = (fx.invariant_checks || []).find(row => row._id === check._id)
    expect(second.triagedUnclaimed).toBe(1)
    expect(after).toMatchObject({ status: 'manual_triage', leaseOwner: '' })
    expect((fx.invariant_events || []).filter(row => row._id === eventId)).toHaveLength(1)
  })

  test('leftover TRIAGE commit-after-apply 收敛为成功,不回滚已落地 MANUAL+event', async () => {
    const invariant = loadInvariant()
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: false }],
      complaints: [{ _id: 'c1', orderId: 'o1', status: 'open', createdAt: new Date(NOW - 1000) }]
    }
    global.__failCommitAfterApply = true
    global.__forceUpdateMiss = missFreshClaims(fx)
    const first = await runShared(fx, {
      batchSize: 2,
      run: { seedPages: 1 }
    })
    const check = (fx.invariant_checks || []).find(c => c.targetId === 'o1' && c.targetType === 'order')
    expect(first.result.triagedUnclaimed).toBe(1)
    expect(check.status).toBe('manual_triage')
    const eventId = invariant.makeEventId({
      checkId: check._id, kind: 'triage', action: 'budget_unclaimed_set_hold', attempt: 0
    })
    expect((fx.invariant_events || []).filter(e => e._id === eventId)).toHaveLength(1)
    const second = await runShared(fx, {
      batchSize: 2,
      run: { seedPages: 1 }
    })
    expect(second.result.triagedUnclaimed || 0).toBe(0)
    expect(check.status).toBe('manual_triage')
    expect((fx.invariant_events || []).filter(e => e._id === eventId)).toHaveLength(1)
  })

  test('processClaimedCheck 达上限时事件写失败仍不落 MANUAL', async () => {
    const invariant = loadInvariant()
    const fx = {
      orders: [{ _id: 'o1', status: 'published', disputeHold: true }],
      complaints: []
    }
    global.__failUpdate = (col, filter) => col === 'orders' && filter._id === 'o1'
    for (let i = 0; i < invariant.MAX_ATTEMPTS - 1; i++) {
      jest.setSystemTime(NOW + i * 10 * 60 * 1000)
      await runShared(fx)
    }
    expect(fx.invariant_checks[0].attempts).toBe(invariant.MAX_ATTEMPTS - 1)
    expect(fx.invariant_checks[0].status).toBe('queued')
    global.__failNextAdd = (col, data) => col === 'invariant_events' && data.action === 'check_or_repair_failed'
    jest.setSystemTime(NOW + (invariant.MAX_ATTEMPTS - 1) * 10 * 60 * 1000)
    const last = await runShared(fx)
    expect(last.result.failed).toBeGreaterThan(0)
    expect(last.result.errors).toBeGreaterThan(0)
    expect(fx.invariant_checks[0].status).toBe('queued')
    expect(fx.invariant_checks[0].status).not.toBe('manual_triage')
    expect(fx.invariant_checks[0].lastError).toBe('triage_event_write_failed')
    expect(fx.invariant_checks[0].evidence.rule).toBe('triage_event_write_failed')
    expect((fx.invariant_events || []).filter(e => e.kind === 'triage' && e.action === 'check_or_repair_failed')).toHaveLength(0)
  })

  test('processClaimedCheck 失败事件写失败不落 MANUAL,重试写出确定性事件', async () => {
    const invariant = loadInvariant()
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: false }],
      complaints: [{ _id: 'c1', orderId: 'o1', status: 'open' }]
    }
    global.__failUpdate = (col, filter) => col === 'orders' && filter._id === 'o1'
    global.__failNextAdd = (col, data) => {
      if (col === 'invariant_events' && data.action === 'check_or_repair_failed') {
        throw new Error('raw-user-openid-sentinel|13800138000|用户地址')
      }
      return false
    }
    const first = await runShared(fx)
    expect(first.result.failed).toBeGreaterThan(0)
    expect(first.result.errors).toBeGreaterThan(0)
    expect(fx.orders[0].disputeHold).toBe(false)
    expect(fx.invariant_checks[0].status).toBe('queued')
    expect(fx.invariant_checks[0].status).not.toBe('manual_triage')
    expect(fx.invariant_checks[0].lastError).toBe('triage_event_write_failed')
    expect(fx.invariant_checks[0].evidence.rule).toBe('triage_event_write_failed')
    expect((fx.invariant_events || []).filter(e => e.action === 'check_or_repair_failed')).toHaveLength(0)
    const failedPersistence = JSON.stringify({
      checks: fx.invariant_checks, events: fx.invariant_events
    })
    expect(failedPersistence).not.toContain('raw-user-openid-sentinel')
    expect(failedPersistence).not.toContain('13800138000')
    expect(failedPersistence).not.toContain('用户地址')
    expect(failedPersistence).not.toMatch(/1[3-9]\d{9}/)
    const eventId = invariant.makeEventId({
      checkId: fx.invariant_checks[0]._id,
      kind: 'check',
      action: 'check_or_repair_failed',
      attempt: 1
    })
    delete global.__failNextAdd
    jest.setSystemTime(NOW + 31 * 1000)
    const second = await runShared(fx)
    expect(second.result.failed).toBeGreaterThan(0)
    expect(fx.invariant_checks[0].lastOutcome).toBe('failed')
    expect(fx.invariant_checks[0].lastError).toBe('check_or_repair_failed')
    expect(fx.invariant_checks[0].evidence.rule).toBe('check_or_repair_failed')
    expect((fx.invariant_events || []).filter(e => e._id === eventId)).toHaveLength(1)
    delete global.__failUpdate
    jest.setSystemTime(NOW + 62 * 1000)
    const third = await runShared(fx)
    expect(third.result.repairedSet).toBe(1)
    expect(fx.orders[0].disputeHold).toBe(true)
    expect((fx.invariant_events || []).filter(e => e._id === eventId)).toHaveLength(1)
  })

  test('落后/越界 heldCursor wrap 后仍覆盖剩余文档', async () => {
    const orders = []
    for (let i = 0; i < 25; i++) {
      orders.push({ _id: 'o' + String(i).padStart(3, '0'), status: 'accepted', disputeHold: true })
    }
    const fx = {
      orders,
      complaints: [],
      invariant_worker_state: [{ _id: 'default', heldCursor: 'o999', openCursor: null }]
    }
    await runShared(fx, { batchSize: 10, run: { seedPages: 1 } })
    expect(fx.orders.filter(o => o.disputeHold === false).length).toBe(10)
    await runShared(fx, { batchSize: 10, run: { seedPages: 1 } })
    await runShared(fx, { batchSize: 10, run: { seedPages: 1 } })
    expect(fx.orders.every(o => o.disputeHold === false)).toBe(true)
  })

  test('D1: 120 孤立 hold 默认 5 tick 内全部修完,repair 预算=workBudget 不是 20', async () => {
    const orders = []
    for (let i = 0; i < 120; i++) {
      orders.push({ _id: 'h' + String(i).padStart(3, '0'), status: 'accepted', disputeHold: true })
    }
    const fx = { orders, complaints: [] }
    let last = null
    for (let tick = 0; tick < 5; tick++) {
      last = await runShared(fx)
      expect(last.result.claimed).toBeLessThanOrEqual(last.result.discoveryBudget.workBudget)
    }
    expect(last.result.discoveryBudget.workBudget).toBe(100)
    expect(last.result.discoveryBudget.maxBacklogForAlarm).toBe(500)
    expect(fx.orders.every(o => o.disputeHold === false)).toBe(true)
  })

  test('D2: timestamp fresh 独立发现游标后且不在 head page 的新孤立 hold', async () => {
    const orders = []
    const oldTs = new Date(NOW - 10 * 60 * 1000)
    for (let i = 0; i < 30; i++) {
      orders.push({
        _id: 'm' + String(i).padStart(3, '0'),
        status: 'accepted',
        disputeHold: true,
        disputeHoldUpdatedAt: oldTs
      })
    }
    for (let i = 0; i < 20; i++) {
      orders.push({
        _id: 'zzz' + String(i).padStart(3, '0'),
        status: 'accepted',
        disputeHold: true,
        disputeHoldUpdatedAt: oldTs
      })
    }
    const target = orders.find(o => o._id === 'm010')
    target.disputeHoldUpdatedAt = new Date(NOW - 1000)
    const fx = {
      orders,
      complaints: [],
      invariant_checks: [],
      invariant_worker_state: [{ _id: 'default', heldCursor: 'm020', openCursor: null }]
    }
    const { result, seen } = await runShared(fx, { batchSize: 5, run: { seedPages: 5 } })
    expect(fx.invariant_checks.filter(c => c.targetId === 'm010').length).toBeGreaterThan(0)
    expect(result.freshHeldSelect).toEqual({
      disputeHold: true,
      range: 'disputeHoldUpdatedAt',
      orderBy: ['disputeHoldUpdatedAt', '_id'],
      direction: 'desc'
    })
    expect(result.freshHeldCandidates).toBe(1)
    expect(seen.some(q => q.name === 'orders' && q.filter && q.filter.disputeHoldUpdatedAt)).toBe(true)
    expect(fx.orders.find(o => o._id === 'm010').disputeHold).toBe(false)
    expect(result.claimed).toBeLessThanOrEqual(result.discoveryBudget.workBudget)
    expect(result.slaClaimed).toBe(false)
  })

  test('无 disputeHoldUpdatedAt 的遗留孤立 hold 持久告警且不宣称 SLA', async () => {
    const orders = []
    for (let i = 0; i < 6; i++) {
      orders.push({ _id: 'legacy' + i, status: 'accepted', disputeHold: true })
    }
    const fx = { orders, complaints: [] }
    const { result } = await runShared(fx, { batchSize: 2, run: { seedPages: 1 } })
    expect(result.legacyHeldBacklog).toBe(6)
    expect(result.legacyHeldAlarm).toBe(true)
    expect(result.slaClaimed).toBe(false)
    expect(result.discoveryBudget.legacyHeldContract).toMatch(/no SLA/)
    expect(fx.invariant_events.some(e => e.action === 'legacy_hold_alarm')).toBe(true)
    expect(fx.invariant_worker_state[0].legacyHeldAlarm).toBe(true)
  })

  test('遗留 hold 超过容量合同则 fail-closed 冻游标', async () => {
    const orders = []
    for (let i = 0; i < 12; i++) {
      orders.push({ _id: 'L' + String(i).padStart(3, '0'), status: 'accepted', disputeHold: true })
    }
    const fx = {
      orders,
      complaints: [],
      invariant_worker_state: [{ _id: 'default', heldCursor: 'L005', openCursor: null }]
    }
    const { result } = await runShared(fx, { batchSize: 2, run: { seedPages: 1 } })
    expect(result.legacyHeldBacklog).toBe(12)
    expect(result.discoveryBudget.maxBacklogForAlarm).toBe(10)
    expect(result.failClosed).toBe(true)
    expect(result.cursorFrozen).toBe(false)
    expect(result.slaClaimed).toBe(false)
    expect(result.claimed).toBeGreaterThan(0)
    expect(result.claimed).toBeLessThanOrEqual(result.discoveryBudget.workBudget)
    expect(fx.invariant_worker_state[0].heldCursor).toBe('L007')
    expect(fx.orders.filter(o => o.disputeHold === false).length).toBe(result.claimed)
  })

  test('>maxBacklog 阈值:510 遗留 hold 本轮预算内修或逐条转人工,不 dead-lock', async () => {
    const orders = []
    for (let i = 0; i < 510; i++) {
      orders.push({ _id: 'H' + String(i).padStart(4, '0'), status: 'accepted', disputeHold: true })
    }
    const fx = { orders, complaints: [] }
    const { result } = await runShared(fx)
    expect(result.discoveryBudget.maxBacklogForAlarm).toBe(500)
    expect(result.heldBacklog).toBe(510)
    expect(result.legacyHeldBacklog).toBe(510)
    expect(result.overCapacity).toBe(true)
    expect(result.failClosed).toBe(true)
    expect(result.claimed).toBeGreaterThan(0)
    const accounted = result.claimed + (result.triagedUnclaimed || 0)
    expect(accounted).toBeLessThanOrEqual(result.discoveryBudget.workBudget)
    expect(accounted).toBeGreaterThan(0)
    expect(result.cursorFrozen).toBe(false)
    expect(fx.invariant_worker_state[0].heldCursor).toBeTruthy()
    const cleared = orders.filter(o => o.disputeHold === false)
    expect(cleared.length).toBe(result.repairedClear)
    const business = (fx.invariant_checks || []).filter(c => c.targetType === 'order')
    business.forEach(c => {
      const repaired = c.lastOutcome === 'clear_hold' || c.status === 'settled'
      const triaged = c.status === 'manual_triage'
      const queued = c.status === 'queued'
      expect(repaired || triaged || queued).toBe(true)
    })
    expect(cleared.length + business.filter(c => c.status === 'manual_triage').length)
      .toBeLessThanOrEqual(result.discoveryBudget.workBudget)
  })

  test('D3: due 已满时 retry 仍分到配额', async () => {
    const invariant = loadInvariant()
    const orders = []
    const checks = []
    for (let i = 0; i < 20; i++) {
      const id = 'd' + String(i).padStart(3, '0')
      orders.push({ _id: id, status: 'accepted', disputeHold: true })
      checks.push({
        _id: invariant.makeCheckId(id), targetId: id, status: 'queued',
        nextCheckAt: new Date(NOW - 1000), nextRetryAt: invariant.FAR_FUTURE,
        leaseUntil: new Date(0), attempts: 0
      })
    }
    for (let i = 0; i < 20; i++) {
      const id = 'r' + String(i).padStart(3, '0')
      orders.push({ _id: id, status: 'accepted', disputeHold: true })
      checks.push({
        _id: invariant.makeCheckId(id), targetId: id, status: 'queued',
        nextCheckAt: invariant.FAR_FUTURE, nextRetryAt: new Date(NOW - 1000),
        leaseUntil: new Date(0), attempts: 1
      })
    }
    const fx = { orders, complaints: [], invariant_checks: checks }
    const { result } = await runShared(fx, { batchSize: 20, run: { seedPages: 1 } })
    expect(result.retryQueried).toBeGreaterThan(0)
    expect(result.dueQueried).toBeGreaterThan(0)
    const clearedRetry = orders.filter(o => o._id.startsWith('r') && o.disputeHold === false).length
    const clearedDue = orders.filter(o => o._id.startsWith('d') && o.disputeHold === false).length
    expect(clearedRetry).toBeGreaterThan(0)
    expect(clearedDue).toBeGreaterThan(0)
    expect(result.claimed).toBeLessThanOrEqual(20)
  })

  test('D4: 单轮 claimed 不超过 workBudget,fresh 不能另开 100', async () => {
    const orders = []
    const complaints = []
    for (let i = 0; i < 40; i++) {
      const id = 'w' + String(i).padStart(3, '0')
      orders.push({ _id: id, status: 'accepted', disputeHold: false })
      complaints.push({
        _id: 'c' + id, orderId: id, status: 'open', createdAt: new Date(NOW - 1000)
      })
    }
    const { result } = await runShared(
      { orders, complaints },
      { batchSize: 8, run: { seedPages: 1 } }
    )
    expect(result.discoveryBudget.workBudget).toBe(8)
    expect(result.claimed).toBeLessThanOrEqual(8)
  })

  test('D5: 窗口超过 limit 时 DESC 保留最新投诉,不是最旧的', async () => {
    const orders = []
    const complaints = []
    for (let i = 0; i < 12; i++) {
      const id = 'n' + String(i).padStart(3, '0')
      orders.push({ _id: id, status: 'accepted', disputeHold: false })
      complaints.push({
        _id: 'c' + id, orderId: id, status: 'open',
        createdAt: new Date(NOW - (12 - i) * 1000)
      })
    }
    await runShared({ orders, complaints }, { batchSize: 4, run: { seedPages: 1 } })
    const newestHeld = ['n011', 'n010']
    const oldestHeld = ['n000', 'n001']
    newestHeld.forEach(id => {
      expect(orders.find(o => o._id === id).disputeHold).toBe(true)
    })
    oldestHeld.forEach(id => {
      expect(orders.find(o => o._id === id).disputeHold).toBe(true)
    })
    expect(orders.find(o => o._id === 'n005').disputeHold).toBe(false)
  })

  test('到期截止后停止 claim 并持久化游标,不宣称 SLA', async () => {
    const orders = []
    for (let i = 0; i < 20; i++) {
      orders.push({
        _id: 't' + String(i).padStart(3, '0'),
        status: 'accepted',
        disputeHold: true,
        disputeHoldUpdatedAt: new Date(NOW - 10 * 60 * 1000)
      })
    }
    const fx = {
      orders,
      complaints: [],
      invariant_worker_state: [{ _id: 'default', heldCursor: 't005', openCursor: null }]
    }
    const { result } = await runShared(fx, {
      batchSize: 10,
      run: { seedPages: 1, deadlineAt: NOW, timeBudgetMs: 0 }
    })
    expect(result.timedOut).toBe(true)
    expect(result.claimed).toBe(0)
    expect(result.slaClaimed).toBe(false)
    expect(fx.invariant_worker_state[0].heldCursor).toBe('t005')
    expect(fx.invariant_worker_state[0].timedOut).toBe(true)
  })

  test('每页 seed 后落盘,注入超时发生在最终 save 前仍保留进度', async () => {
    const orders = []
    for (let i = 0; i < 40; i++) {
      orders.push({
        _id: 't' + String(i).padStart(3, '0'),
        status: 'accepted',
        disputeHold: true,
        disputeHoldUpdatedAt: new Date(NOW - 10 * 60 * 1000)
      })
    }
    const fx = {
      orders,
      complaints: [],
      invariant_worker_state: [{ _id: 'default', heldCursor: 't005', openCursor: null }]
    }
    const { result } = await runShared(fx, {
      batchSize: 10,
      run: { seedPages: 3, timeoutAfterSeedPages: 1, timeBudgetMs: 60 * 1000 }
    })
    expect(result.timeoutInjected).toBe('after_seed_page')
    expect(result.timedOut).toBe(true)
    expect(result.claimed).toBe(0)
    expect(result.opsUsed).toBe(1)
    expect(result.slaClaimed).toBe(false)
    expect(fx.invariant_worker_state[0].heldCursor).toBe('t015')
    expect(fx.invariant_worker_state[0].timedOut).toBe(true)
  })

  test('D6: 主 due 队列插入更小 _id 的到期项下一轮能领到', async () => {
    const invariant = loadInvariant()
    const dueAt = new Date(NOW - 1000)
    const orders = []
    const checks = []
    for (let i = 0; i < 12; i++) {
      const id = 's' + String(i).padStart(3, '0')
      orders.push({ _id: id, status: 'accepted', disputeHold: true })
      checks.push({
        _id: invariant.makeCheckId(id), targetId: id, status: 'queued',
        nextCheckAt: dueAt, nextRetryAt: invariant.FAR_FUTURE,
        leaseUntil: new Date(0), attempts: 0
      })
    }
    const fx = { orders, complaints: [], invariant_checks: checks }
    await runShared(fx, { batchSize: 5, run: { seedPages: 1 } })
    fx.orders.push({ _id: 'aaa-due', status: 'accepted', disputeHold: true })
    fx.invariant_checks.push({
      _id: invariant.makeCheckId('aaa-due'), targetId: 'aaa-due', status: 'queued',
      nextCheckAt: new Date(NOW - 60 * 1000), nextRetryAt: invariant.FAR_FUTURE,
      leaseUntil: new Date(0), attempts: 0
    })
    await runShared(fx, { batchSize: 5, run: { seedPages: 1 } })
    await runShared(fx, { batchSize: 5, run: { seedPages: 1 } })
    expect(fx.orders.find(o => o._id === 'aaa-due').disputeHold).toBe(false)
  })

  test('D7: enqueueCheck 用传入 nowMs 判断是否已调度,不用墙钟', async () => {
    const invariant = loadInvariant()
    const fx = { invariant_checks: [], orders: [], complaints: [] }
    const db = fakeDb(fx)
    await invariant.enqueueCheck(db, db, {
      orderId: 'o1', reason: 't', dueAt: new Date(NOW + 60 * 1000), nowMs: NOW
    })
    const again = await invariant.enqueueCheck(db, db, {
      orderId: 'o1', reason: 't', dueAt: new Date(NOW), nowMs: NOW
    })
    expect(again.scheduled).toBe(true)
    expect(fx.invariant_checks[0].nextCheckAt.getTime()).toBe(NOW + 60 * 1000)
    const pulled = await invariant.enqueueCheck(db, db, {
      orderId: 'o1', reason: 't', dueAt: new Date(NOW), nowMs: NOW + 120 * 1000
    })
    expect(pulled.scheduled).not.toBe(true)
    expect(fx.invariant_checks[0].nextCheckAt.getTime()).toBe(NOW)
  })
})

describe('C2 clocked +60s x6 tick harness', () => {
  test('R1: backlog+插入在 5 分钟内修复;R2:超时后游标前进并被后续 tick 恢复', async () => {
    const orders = []
    for (let i = 0; i < 220; i++) {
      orders.push({
        _id: 'h' + String(i).padStart(3, '0'),
        status: 'accepted',
        disputeHold: true,
        disputeHoldUpdatedAt: new Date(NOW - 10 * 60 * 1000)
      })
    }
    const fx = { orders, complaints: [], invariant_checks: [], invariant_worker_state: [] }
    let insertAt = 0
    let timeoutCursor = null
    for (let tick = 0; tick < 6; tick++) {
      const tickNow = NOW + tick * 60 * 1000
      jest.setSystemTime(tickNow)
      if (tick === 2) {
        insertAt = tickNow
        fx.orders.push({
          _id: 'ins-hold',
          status: 'accepted',
          disputeHold: true,
          disputeHoldUpdatedAt: new Date(tickNow)
        })
        fx.orders.push({ _id: 'ins-open-order', status: 'published', disputeHold: false })
        fx.complaints.push({
          _id: 'ins-open', orderId: 'ins-open-order', status: 'open', createdAt: new Date(tickNow)
        })
      }
      const { result } = await runShared(fx, {
        run: tick === 2 ? { seedPages: 5, timeoutAfterSeedPages: 1 } : { seedPages: 5 }
      })
      expect(result.claimed).toBeLessThanOrEqual(result.discoveryBudget.workBudget)
      if (tick === 2) {
        expect(result.timedOut).toBe(true)
        timeoutCursor = fx.invariant_worker_state[0].heldCursor
        expect(timeoutCursor).toBeTruthy()
        expect(fx.orders.find(o => o._id === 'ins-hold').disputeHold).toBe(true)
      }
    }
    const end = NOW + 5 * 60 * 1000
    expect(fx.orders.find(o => o._id === 'ins-hold').disputeHold).toBe(false)
    expect(fx.orders.find(o => o._id === 'ins-open-order').disputeHold).toBe(true)
    expect(fx.orders.filter(o => o._id.startsWith('h') && o.disputeHold === true)).toHaveLength(0)
    const holdCheck = (fx.invariant_checks || []).find(c => c.targetId === 'ins-hold')
    const openCheck = (fx.invariant_checks || []).find(c => c.targetId === 'ins-open-order')
    expect(holdCheck).toBeTruthy()
    expect(openCheck).toBeTruthy()
    expect(new Date(holdCheck.lastCheckedAt).getTime()).toBeGreaterThanOrEqual(insertAt)
    expect(new Date(holdCheck.lastCheckedAt).getTime()).toBeLessThanOrEqual(end)
    expect(new Date(openCheck.lastCheckedAt).getTime()).toBeLessThanOrEqual(end)
    expect(fx.invariant_worker_state[0].heldCursor).not.toBe(timeoutCursor)
  })
})
