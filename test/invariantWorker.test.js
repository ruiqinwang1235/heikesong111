// T0-04 投诉/冻结不变量:确定性事件、分钟级 worker、租约、故障注入
const { fakeDb } = require('./stubs/fakeDb')

const NOW = new Date('2026-08-01T12:00:00Z').getTime()
const STATUSES = ['published', 'accepted', 'pending_confirm', 'completed', 'cancelled']
const TIMER = { source: 'cloud.timer', triggerType: 'timer', triggerName: 'invariant-minute' }

function loadInvariant() {
  jest.resetModules()
  return require('../cloudfunctions/_shared/invariant')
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

async function runWorker(fx, event = TIMER, context = {}) {
  jest.resetModules()
  global.__mockDb = fakeDb(fx)
  global.__mockCtx = context
  try {
    const { main } = require('../cloudfunctions/invariantWorker/index')
    return await main(event)
  } finally {
    delete global.__mockDb
    delete global.__mockCtx
  }
}

function expectNoSensitiveValues(value, sensitiveValues, seen = new Set()) {
  if (typeof value === 'string') {
    for (const sensitive of sensitiveValues) expect(value).not.toContain(sensitive)
    return
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  for (const [key, nested] of Object.entries(value)) {
    expectNoSensitiveValues(key, sensitiveValues, seen)
    expectNoSensitiveValues(nested, sensitiveValues, seen)
  }
}

beforeAll(() => { jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] }) })
afterAll(() => { jest.useRealTimers() })
afterEach(() => {
  delete global.__failUpdate
  delete global.__failNextAdd
  delete global.__failCommit
  delete global.__failCommitAfterApply
  delete process.env.INVARIANT_WORKER_TOKEN
})

describe('触发器与查询契约', () => {
  test('声明分钟级触发器、复合查询字段且不宣称 5 分钟 SLA', () => {
    const invariant = loadInvariant()
    expect(invariant.TRIGGER).toMatchObject({
      functionName: 'invariantWorker',
      name: 'invariant-minute',
      config: '0 */1 * * * * *',
      slaClaimed: false,
      freshWindowMs: 5 * 60 * 1000
    })
    expect(invariant.FRESH_WINDOW_MS).toBe(5 * 60 * 1000)
    expect(invariant.RUN_DEADLINE_MS).toBe(50 * 1000)
    expect(invariant.CLOUD_TIMEOUT_MS).toBe(60 * 1000)
    expect(invariant.DISCOVERY_BUDGET.slaClaimed).toBe(false)
    expect(invariant.QUERY_CONTRACTS.dueChecks).toMatchObject({
      collection: 'invariant_checks', equality: { status: 'queued' }, range: 'nextCheckAt',
      orderBy: ['nextCheckAt', '_id']
    })
    expect(invariant.QUERY_CONTRACTS.retryChecks).toMatchObject({
      collection: 'invariant_checks', range: 'nextRetryAt', orderBy: ['nextRetryAt', '_id']
    })
    expect(invariant.QUERY_CONTRACTS.expiredLeases).toMatchObject({
      collection: 'invariant_checks', equality: { status: 'leased' }, range: 'leaseUntil',
      orderBy: ['leaseUntil', '_id']
    })
    expect(invariant.QUERY_CONTRACTS.openComplaints).toMatchObject({
      collection: 'complaints', equality: { status: 'open' }, range: '_id'
    })
    expect(invariant.QUERY_CONTRACTS.heldOrders).toMatchObject({
      collection: 'orders', equality: { disputeHold: true }, range: '_id'
    })
    expect(invariant.QUERY_CONTRACTS.freshOpen).toMatchObject({
      collection: 'complaints', equality: { status: 'open' }, range: 'createdAt',
      orderBy: ['createdAt', '_id'], direction: 'both'
    })
    expect(invariant.QUERY_CONTRACTS.freshHeld).toMatchObject({
      collection: 'orders', equality: { disputeHold: true },
      range: 'disputeHoldUpdatedAt', orderBy: ['disputeHoldUpdatedAt', '_id'], direction: 'desc'
    })
  })

  test('带 OPENID 的客户端调用立即拒绝,不改业务数据', async () => {
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: true }],
      complaints: []
    }
    const res = await runWorker(fx, TIMER, { OPENID: 'user-1' })
    expect(res).toMatchObject({ ok: false, sourceRejected: true })
    expect(fx.orders[0].disputeHold).toBe(true)
    expect(fx.invariant_checks || []).toHaveLength(0)
  })

  test('非 timer 且无内部 token:拒绝', async () => {
    const fx = { orders: [], complaints: [] }
    const res = await runWorker(fx, {})
    expect(res.ok).toBe(false)
    expect(res.msg).toContain('rejected')
  })
})

describe('投诉事务写入确定性检查事件', () => {
  test('订单投诉提交同时写入 check 与 seed 事件,open => hold', async () => {
    const invariant = loadInvariant()
    const fx = {
      orders: [{ _id: 'o1', orderNo: 'N1', status: 'accepted', userOpenid: 'u1', masterOpenid: 'm1' }],
      complaints: []
    }
    const r = await complain(fx, { orderId: 'o1', requestId: 'c-req-1', content: '师傅迟到两小时未沟通' })
    expect(r.ok).toBe(true)
    expect(fx.orders[0].disputeHold).toBe(true)
    const checkId = invariant.makeCheckId('o1')
    expect(fx.invariant_checks).toHaveLength(1)
    expect(fx.invariant_checks[0]).toMatchObject({
      _id: checkId, targetId: 'o1', status: 'queued', complaintId: r.complaintId
    })
    expect(new Date(fx.invariant_checks[0].nextCheckAt).getTime()).toBeGreaterThan(0)
    expect(new Date(fx.invariant_checks[0].nextRetryAt).getTime()).toBeGreaterThan(0)
    const seedId = invariant.makeEventId({
      checkId, kind: 'seed', action: 'complaint_created', attempt: 0
    })
    expect(fx.invariant_events.some(e => e._id === seedId && e.kind === 'seed')).toBe(true)
  })

  test('同 requestId 重试不重复检查事件', async () => {
    const fx = {
      orders: [{ _id: 'o1', orderNo: 'N1', status: 'accepted', userOpenid: 'u1', masterOpenid: 'm1' }],
      complaints: []
    }
    const event = { orderId: 'o1', requestId: 'same-key', content: '师傅迟到两小时未沟通' }
    await complain(fx, event)
    const second = await complain(fx, event)
    expect(second.idempotent).toBe(true)
    expect(fx.invariant_checks).toHaveLength(1)
    expect(fx.invariant_events.filter(e => e.kind === 'seed')).toHaveLength(1)
  })
})

describe('覆盖全部订单状态的发现与修复', () => {
  test.each(STATUSES)('孤立 open 投诉在 %s 订单上被发现并打 hold', async (status) => {
    const fx = {
      orders: [{ _id: 'o1', status, disputeHold: false }],
      complaints: [{ _id: 'c1', orderId: 'o1', status: 'open' }]
    }
    const res = await runWorker(fx)
    expect(res.ok).toBe(true)
    expect(res.slaClaimed).toBe(false)
    expect(res.freshWindowMs).toBe(5 * 60 * 1000)
    expect(res.result.timeBudgetMs).toBe(50 * 1000)
    expect(fx.orders[0].disputeHold).toBe(true)
    expect(fx.invariant_checks[0]).toMatchObject({
      lastOutcome: 'set_hold', status: 'queued'
    })
    expect(new Date(fx.invariant_checks[0].lastCheckedAt).getTime()).toBeGreaterThan(0)
    expect(fx.invariant_checks[0].evidence).toMatchObject({
      openComplaintCount: 1, holdAfter: true, rule: 'open_complaint_requires_hold'
    })
    expect(fx.invariant_events.some(e => e.kind === 'repair' && e.outcome === 'set_hold')).toBe(true)
  })

  test.each(STATUSES)('孤立 hold 在 %s 订单上被发现并安全清除', async (status) => {
    const fx = {
      orders: [{ _id: 'o1', status, disputeHold: true }],
      complaints: []
    }
    const res = await runWorker(fx)
    expect(res.ok).toBe(true)
    expect(fx.orders[0].disputeHold).toBe(false)
    expect(fx.invariant_checks[0]).toMatchObject({
      lastOutcome: 'clear_hold', status: 'settled'
    })
    expect(new Date(fx.invariant_checks[0].lastCheckedAt).getTime()).toBeGreaterThan(0)
    expect(fx.invariant_events.some(e => e.kind === 'repair' && e.outcome === 'clear_hold')).toBe(true)
  })

  test('未到期 nextCheckAt 不会被本轮处理', async () => {
    const invariant = loadInvariant()
    const checkId = invariant.makeCheckId('o1')
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: true }],
      complaints: [],
      invariant_checks: [{
        _id: checkId,
        kind: 'dispute_hold',
        targetType: 'order',
        targetId: 'o1',
        status: 'queued',
        nextCheckAt: new Date(NOW + 10 * 60 * 1000),
        nextRetryAt: new Date(NOW + 10 * 60 * 1000),
        leaseUntil: new Date(0),
        attempts: 0
      }]
    }
    const res = await runWorker(fx)
    expect(res.ok).toBe(true)
    expect(fx.orders[0].disputeHold).toBe(true)
    expect(fx.invariant_checks[0].status).toBe('queued')
    expect(fx.invariant_checks[0].lastCheckedAt).toBeFalsy()
  })
})

describe('租约与并发 claim', () => {
  test('未过期租约不会被第二个 worker 抢走', async () => {
    const invariant = loadInvariant()
    const checkId = invariant.makeCheckId('o1')
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: true }],
      complaints: [],
      invariant_checks: [{
        _id: checkId,
        kind: 'dispute_hold',
        targetType: 'order',
        targetId: 'o1',
        status: 'leased',
        nextCheckAt: new Date(NOW - 1000),
        nextRetryAt: new Date(NOW - 1000),
        leaseUntil: new Date(NOW + 60 * 1000),
        leaseOwner: 'other-worker',
        attempts: 0
      }]
    }
    const res = await runWorker(fx)
    expect(res.ok).toBe(true)
    expect(fx.orders[0].disputeHold).toBe(true)
    expect(fx.invariant_checks[0]).toMatchObject({ status: 'leased', leaseOwner: 'other-worker' })
  })

  test('过期租约被回收后修复孤立 hold', async () => {
    const invariant = loadInvariant()
    const checkId = invariant.makeCheckId('o1')
    const fx = {
      orders: [{ _id: 'o1', status: 'completed', disputeHold: true }],
      complaints: [],
      invariant_checks: [{
        _id: checkId,
        kind: 'dispute_hold',
        targetType: 'order',
        targetId: 'o1',
        status: 'leased',
        nextCheckAt: new Date(NOW - 1000),
        nextRetryAt: new Date(NOW - 1000),
        leaseUntil: new Date(NOW - 1000),
        leaseOwner: 'dead-worker',
        attempts: 0
      }]
    }
    const res = await runWorker(fx)
    expect(res.ok).toBe(true)
    expect(res.result.leasesRecovered).toBe(1)
    expect(fx.orders[0].disputeHold).toBe(false)
    expect(fx.invariant_checks[0].status).toBe('settled')
  })
})

describe('故障注入与转人工', () => {
  test('真实 worker 事务异常 fail-closed 丢弃不可信详情,保留机器码并幂等恢复', async () => {
    const sentinel = 'INVARIANT-PII-SENTINEL-20260824-7c91'
    const phone = '13800138000'
    const address = '山东省青岛市市南区香港中路123号海景花园8号楼2单元1802室'
    const openid = 'oAbCdEfGhIjKlMnOpQrStUvWxYz1'
    const sensitiveValues = [sentinel, phone, address, openid]
    const sensitiveDetails = sensitiveValues.join('|')
    const sensitiveError = new Error(`message:${sensitiveDetails}`)
    sensitiveError.errMsg = `errMsg:${sensitiveDetails}`
    sensitiveError.stack = `stack:${sensitiveDetails}`
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: true }],
      complaints: []
    }
    global.__failUpdate = (col, filter) => {
      if (col === 'orders' && filter._id === 'o1') throw sensitiveError
      return false
    }
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const first = await runWorker(fx)
      const check = fx.invariant_checks.find(row => row.targetId === 'o1')
      expect(first.ok).toBe(true)
      expect(first.result.failed).toBe(1)
      expect(fx.orders[0].disputeHold).toBe(true)
      expect(check).toMatchObject({
        status: 'queued',
        lastOutcome: 'failed',
        lastError: 'check_or_repair_failed',
        attempts: 1
      })
      expect(check.nextCheckAt.getTime()).toBe(loadInvariant().FAR_FUTURE.getTime())
      expect(check.nextRetryAt.getTime()).toBe(NOW + 30 * 1000)
      expect(check.evidence.rule).toBe('check_or_repair_failed')
      expect(fx.invariant_events.filter(event => event.action === 'check_or_repair_failed')).toHaveLength(1)

      expectNoSensitiveValues(fx, sensitiveValues)

      const logged = errSpy.mock.calls.map(call => JSON.parse(String(call[0])))
      expectNoSensitiveValues(logged, sensitiveValues)
      const failureLog = logged.find(line => line.msg === 'invariant check failed, will retry or triage')
      expect(failureLog).toMatchObject({
        level: 'error',
        fn: 'invariantWorker',
        errorCode: 'check_or_repair_failed',
        checkId: check._id,
        orderId: 'o1',
        attempts: 1
      })
      expect(failureLog.err).toBeUndefined()

      delete global.__failUpdate
      jest.setSystemTime(NOW + 31 * 1000)
      const second = await runWorker(fx)
      expect(second.ok).toBe(true)
      expect(second.result.repairedClear).toBe(1)
      expect(fx.orders[0].disputeHold).toBe(false)
      expect(fx.invariant_checks.find(row => row._id === check._id)).toMatchObject({
        status: 'settled', lastOutcome: 'clear_hold', lastError: '', attempts: 0
      })
      const eventIds = fx.invariant_events.map(event => event._id)
      const third = await runWorker(fx)
      expect(third.result.claimed).toBe(0)
      expect(fx.invariant_events.map(event => event._id)).toEqual(eventIds)
      expect(new Set(eventIds).size).toBe(eventIds.length)
      expectNoSensitiveValues(fx, sensitiveValues)
      expectNoSensitiveValues(errSpy.mock.calls, sensitiveValues)
    } finally {
      errSpy.mockRestore()
      jest.setSystemTime(NOW)
    }
  })

  test('修复写失败不改 hold,留下 lastError 并可重试成功', async () => {
    const fx = {
      orders: [{ _id: 'o1', status: 'accepted', disputeHold: false }],
      complaints: [{ _id: 'c1', orderId: 'o1', status: 'open' }]
    }
    global.__failUpdate = (col, filter) => col === 'orders' && filter._id === 'o1'
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    const first = await runWorker(fx)
    errSpy.mockRestore()
    expect(first.ok).toBe(true)
    expect(fx.orders[0].disputeHold).toBe(false)
    expect(fx.invariant_checks[0].lastOutcome).toBe('failed')
    expect(fx.invariant_checks[0].lastError).toBe('check_or_repair_failed')
    expect(fx.invariant_checks[0].attempts).toBe(1)
    delete global.__failUpdate
    jest.setSystemTime(NOW + 31 * 1000)
    const second = await runWorker(fx)
    jest.setSystemTime(NOW)
    expect(second.ok).toBe(true)
    expect(fx.orders[0].disputeHold).toBe(true)
    expect(fx.invariant_checks[0].lastOutcome).toBe('set_hold')
    expect(fx.invariant_checks[0].attempts).toBe(0)
  })

  test('连续失败达到上限转入 manual triage,不再自动改 hold', async () => {
    const invariant = loadInvariant()
    const fx = {
      orders: [{ _id: 'o1', status: 'published', disputeHold: true }],
      complaints: []
    }
    global.__failUpdate = (col, filter) => col === 'orders' && filter._id === 'o1'
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    for (let i = 0; i < invariant.MAX_ATTEMPTS; i++) {
      jest.setSystemTime(NOW + i * 10 * 60 * 1000)
      await runWorker(fx)
    }
    errSpy.mockRestore()
    expect(fx.orders[0].disputeHold).toBe(true)
    expect(fx.invariant_checks[0]).toMatchObject({
      status: 'manual_triage', lastOutcome: 'manual_triage'
    })
    expect(fx.invariant_events.some(e => e.kind === 'triage')).toBe(true)
    jest.setSystemTime(NOW + 10 * 60 * 1000)
    delete global.__failUpdate
    const later = await runWorker(fx)
    expect(later.ok).toBe(true)
    expect(fx.orders[0].disputeHold).toBe(true)
    expect(fx.invariant_checks[0].status).toBe('manual_triage')
  })

  test('有投诉但订单缺失:转人工,不丢检查证据', async () => {
    const fx = {
      orders: [],
      complaints: [{ _id: 'c1', orderId: 'ghost', status: 'open' }]
    }
    const res = await runWorker(fx)
    expect(res.ok).toBe(true)
    expect(fx.invariant_checks[0]).toMatchObject({
      status: 'manual_triage', lastOutcome: 'manual_triage'
    })
    expect(fx.invariant_checks[0].evidence.rule).toBe('open_complaint_missing_order')
  })
})
