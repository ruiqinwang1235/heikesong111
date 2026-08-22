// T0-06B: >1000 条游标续跑、残留核验、管理员交接阻断、账本重放
const { fakeDb } = require('./stubs/fakeDb')
const { prepareSubject, writeEscrowRecord } = require('../cloudfunctions/_shared/keyEscrow')
const { listTicketChain } = require('../cloudfunctions/_shared/auditLedger')
const { runDeletionPhase, residualScan } = require('../cloudfunctions/_shared/deletionWorker')
const { DELETION_MATRIX, SCAN_PLAN } = require('../cloudfunctions/_shared/deletionMatrix')

const KEY = 't006-deletion-pseudonym-key-32bytes!'
const TARGET = 'user-del-1000'
const TICKET = 'del_worker000000000000000000000001'

function pad(n) {
  return String(n).padStart(4, '0')
}

async function seedSubject(db) {
  const prepared = prepareSubject(TARGET)
  expect(prepared.ok).toBe(true)
  await writeEscrowRecord(db, prepared, 'deletion_subject')
  return prepared
}

function baseFx(over = {}) {
  return Object.assign({
    config: [{ _id: 'app', adminOpenids: ['admin-1'] }],
    deletion_requests: [{
      _id: TICKET,
      subjectId: null,
      status: 'open',
      createdAt: new Date(),
      cursor: { scanKey: null, afterId: null },
      progress: { batchSeq: 0 }
    }],
    users: [{ _id: TARGET, openid: TARGET, phone: '13800138000', contactName: '王先生' }],
    masters: [],
    orders: [],
    reviews: [],
    complaints: [],
    member_logs: [],
    media_checks: [],
    upload_logs: [],
    listings: [],
    contact_logs: [],
    audit_ledger: [],
    key_escrow: []
  }, over)
}

async function runPhase(fx, options) {
  const db = fakeDb(fx)
  const deleted = []
  const res = await runDeletionPhase({
    db,
    now: new Date('2026-08-22T00:00:00Z'),
    deleteFilesStrict: async (files) => {
      (files || []).forEach(f => deleted.push(f))
    },
    log: { info() {}, warn() {}, error() {} },
    options: Object.assign({ batchSize: 50, ticketLimit: 3, docBudget: 200, leaseMs: 60 * 1000 }, options)
  })
  return { res, deleted, db }
}

let inheritedKey
beforeAll(() => {
  inheritedKey = process.env.DELETION_PSEUDONYM_KEY
  process.env.DELETION_PSEUDONYM_KEY = KEY
})
afterAll(() => {
  if (inheritedKey === undefined) delete process.env.DELETION_PSEUDONYM_KEY
  else process.env.DELETION_PSEUDONYM_KEY = inheritedKey
})

describe('处置矩阵草案覆盖当前集合', () => {
  test('矩阵覆盖身份字段/自由文本/位置/文件/云日志五列,且含全部扫描计划集合', () => {
    for (const row of DELETION_MATRIX) {
      expect(row.collection).toBeTruthy()
      expect(Array.isArray(row.identityFields)).toBe(true)
      expect(Array.isArray(row.freeTextFields)).toBe(true)
      expect(Array.isArray(row.locationFields)).toBe(true)
      expect(Array.isArray(row.fileFields)).toBe(true)
      expect(row.cloudLogs).toBeTruthy()
      expect(row.disposition).toBeTruthy()
    }
    const names = new Set(DELETION_MATRIX.map(row => row.collection))
    expect([...names]).toEqual(expect.arrayContaining([
      'users', 'masters', 'orders', 'reviews', 'member_logs', 'complaints',
      'media_checks', 'deletion_requests', 'cron_logs', 'upload_logs',
      'listings', 'contact_logs', 'audit_ledger', 'key_escrow', 'config', 'wx_cloud_logs'
    ]))
    expect(SCAN_PLAN.length).toBeGreaterThan(8)
  })
})

describe('超过 1000 条稳定游标续跑', () => {
  test('1005 条订单分多轮处理完,executed 后无法按原 OPENID 检索', async () => {
    const fx = baseFx()
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.orders = Array.from({ length: 1005 }, (_, i) => ({
      _id: 'o' + pad(i + 1),
      userOpenid: TARGET,
      status: 'completed',
      userPhone: '13800138000',
      userName: '王先生',
      addressDetail: '3栋502',
      address: '青岛市市南区示例路1号',
      location: { type: 'Point', coordinates: [120.3, 36.06] },
      desc: '外机噪音很大',
      photos: i === 0 ? ['cloud://orders/' + TARGET + '/a.jpg'] : []
    }))
    fx.reviews = [{ _id: 'o0001', userOpenid: TARGET, masterOpenid: 'm-other', stars: 5, content: '很好' }]

    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 20) {
      rounds += 1
      await runPhase(fx, { docBudget: 200, batchSize: 50 })
    }
    expect(rounds).toBeGreaterThan(1)
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.users).toHaveLength(0)
    expect(fx.orders).toHaveLength(1005)
    expect(fx.orders.every(o => o.userOpenid === prepared.subjectId)).toBe(true)
    expect(fx.orders.every(o => o.desc === '' && o.location == null && o.address === '')).toBe(true)
    expect(fx.orders[0].photos).toEqual([])
    expect(fx.reviews[0].userOpenid).toBe(prepared.subjectId)
    expect(fx.reviews[0].content).toBe('很好')

    const left = await residualScan(db, TARGET)
    expect(left).toEqual([])
    expect(fx.orders.some(o => o.userOpenid === TARGET)).toBe(false)
    expect(fx.deletion_requests[0].openid || '').toBe('')
    expect(JSON.stringify(fx.audit_ledger)).not.toContain(TARGET)
    expect(JSON.stringify(fx.audit_ledger)).not.toContain('13800138000')
  }, 30000)

  test('中断后从游标续跑,不会把已处理文档再处理一遍', async () => {
    const fx = baseFx()
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.users = []
    fx.orders = Array.from({ length: 120 }, (_, i) => ({
      _id: 'p' + pad(i + 1),
      userOpenid: TARGET,
      status: 'completed',
      photos: []
    }))
    const first = await runPhase(fx, { docBudget: 50, batchSize: 50 })
    expect(first.res.counters.deletionExecuted).toBe(0)
    expect(fx.deletion_requests[0].status).toBe('pending_retry')
    expect(fx.deletion_requests[0].cursor.afterId).toBeTruthy()
    const doneAfterFirst = fx.orders.filter(o => o.userOpenid === prepared.subjectId).length
    expect(doneAfterFirst).toBeGreaterThan(0)
    expect(doneAfterFirst).toBeLessThan(120)

    await runPhase(fx, { docBudget: 50, batchSize: 50 })
    await runPhase(fx, { docBudget: 200, batchSize: 50 })
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.orders.filter(o => o.userOpenid === prepared.subjectId)).toHaveLength(120)
  })
})

describe('管理员交接 / 阻断 / 残留', () => {
  test('目标仍在 adminOpenids:阻断且不删档案', async () => {
    const fx = baseFx({
      config: [{ _id: 'app', adminOpenids: [TARGET, 'admin-2'] }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    const { res } = await runPhase(fx)
    expect(res.counters.deletionBlocked).toBe(1)
    expect(fx.users).toHaveLength(1)
    expect(fx.deletion_requests[0].status).toBe('open')
    expect(fx.deletion_requests[0].lastBlockers.join()).toContain('管理员')
    const chain = await listTicketChain(db, TICKET, { source: 'server' })
    expect(chain.some(row => row.action === 'deletion.handover_required')).toBe(true)
  })

  test('已从管理员白名单撤权后可以执行', async () => {
    const fx = baseFx({
      config: [{ _id: 'app', adminOpenids: ['admin-2'] }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    const { res } = await runPhase(fx)
    expect(res.counters.deletionExecuted).toBe(1)
    expect(fx.users).toHaveLength(0)
  })

  test('进行中订单阻断,数据保持不动', async () => {
    const fx = baseFx({
      orders: [{ _id: 'live1', userOpenid: TARGET, status: 'accepted', userPhone: '13800138000' }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    await runPhase(fx)
    expect(fx.users).toHaveLength(1)
    expect(fx.orders[0].userPhone).toBe('13800138000')
    expect(fx.deletion_requests[0].status).toBe('open')
  })
})

describe('账本覆盖申请链且重放不重复', () => {
  test('同一工单再次跑 worker:已 executed 不再追加完成事件', async () => {
    const fx = baseFx()
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    await runPhase(fx)
    expect(fx.deletion_requests[0].status).toBe('executed')
    const afterFirst = fx.audit_ledger.length
    await runPhase(fx)
    expect(fx.audit_ledger).toHaveLength(afterFirst)
    const completes = fx.audit_ledger.filter(row => row.action === 'deletion.complete')
    expect(completes).toHaveLength(1)
  })
})
