// T0-06B: >1000 条游标续跑、残留核验、管理员交接阻断、账本重放
const { fakeDb } = require('./stubs/fakeDb')
const { prepareSubject, writeEscrowRecord } = require('../cloudfunctions/_shared/keyEscrow')
const { listTicketChain } = require('../cloudfunctions/_shared/auditLedger')
const {
  runDeletionPhase,
  processTicket,
  residualScan,
  findBlockers,
  pageBy,
  jobTake,
  chargeRead,
  DOC_BUDGET_CONTRACT,
  collectSubjectHostIds,
  writeCursorId,
  readCursorId,
  clearCursorId,
  CURSOR_ID_FLAGS
} = require('../cloudfunctions/_shared/deletionWorker')
const {
  DELETION_MATRIX,
  SCAN_PLAN,
  HOST_LINKED_SCAN_PLAN,
  HOST_LINKED_REQUIRED_INDEXES,
  residualScanPlan,
  hostLinkedScanPlan,
  findMatrixRows,
  declaredIdentityFields,
  MATRIX_VERSION
} = require('../cloudfunctions/_shared/deletionMatrix')
const invariant = require('../cloudfunctions/_shared/invariant')
const { REQUIRED_INDEXES } = require('../scripts/preflight')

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
      policyVersion: MATRIX_VERSION,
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
    moderation_jobs: [],
    moderation_callback_inbox: [],
    moderation_worker_state: [{ _id: 'default', jobCursor: null, callbackCursor: null }],
    outbox_events: [],
    moderation_reviews: [],
    invariant_checks: [],
    invariant_events: [],
    invariant_worker_state: [{
      _id: 'default', openCursor: null, heldCursor: null,
      opsUsed: 0, updatedAt: new Date('2026-08-21T00:00:00Z')
    }],
    audit_ledger: [],
    key_escrow: []
  }, over)
}

function residualsOf(result) {
  return result && Array.isArray(result.residuals) ? result.residuals : result
}

function cursorHasRawFilePii(cursor) {
  if (!cursor) return false
  if (cursor.pendingFiles || cursor.reservedFiles) return true
  return JSON.stringify(cursor).indexOf('cloud://') >= 0
}

function collectExactStrings(value, out) {
  if (value == null) return
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (Array.isArray(value)) {
    value.forEach(item => collectExactStrings(item, out))
    return
  }
  if (typeof value === 'object') {
    Object.keys(value).forEach(key => collectExactStrings(value[key], out))
  }
}

function exactStringHits(value, forbidden) {
  const strings = []
  collectExactStrings(value, strings)
  return strings.filter(item => forbidden.indexOf(item) >= 0)
}

function forbiddenPiiValues(rawOpenid, sourceFileIds) {
  const forbidden = []
  if (rawOpenid != null && rawOpenid !== '') forbidden.push(String(rawOpenid))
  ;(sourceFileIds || []).forEach(id => {
    if (id != null && id !== '') forbidden.push(String(id))
  })
  return forbidden
}

function recoverableHasRawPii(ticket, rawOpenid, sourceFileIds) {
  if (!ticket) return false
  if (ticket.cursor && (ticket.cursor.pendingFiles || ticket.cursor.reservedFiles)) return true
  const forbidden = forbiddenPiiValues(rawOpenid, sourceFileIds)
  return exactStringHits(ticket.cursor, forbidden).length > 0 ||
    exactStringHits(ticket.processedTargets, forbidden).length > 0
}

function assertPersistedTicketClean(ticket, rawOpenid, sourceFileIds) {
  const forbidden = forbiddenPiiValues(rawOpenid, sourceFileIds)
  expect(recoverableHasRawPii(ticket, rawOpenid, sourceFileIds)).toBe(false)
  expect(exactStringHits(ticket && ticket.cursor, forbidden)).toEqual([])
  expect(exactStringHits(ticket && ticket.processedTargets, forbidden)).toEqual([])
  expect(exactStringHits(ticket && ticket.cursor && ticket.cursor.reservedIndexes, forbidden)).toEqual([])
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

describe('处置矩阵终审覆盖当前集合', () => {
  test('矩阵覆盖身份/原始PII/位置/文件/保留期/法律保留,且含 T0-05/T0-08 集合', () => {
    expect(MATRIX_VERSION).toBe(4)
    for (const row of DELETION_MATRIX) {
      expect(row.collection).toBeTruthy()
      expect(Array.isArray(row.identityFields)).toBe(true)
      expect(Array.isArray(row.scanIdentityFields)).toBe(true)
      expect(Array.isArray(row.rawPiiFields)).toBe(true)
      expect(Array.isArray(row.freeTextFields)).toBe(true)
      expect(Array.isArray(row.locationFields)).toBe(true)
      expect(Array.isArray(row.fileFields)).toBe(true)
      expect(row.cloudLogs).toBeTruthy()
      expect(row.disposition).toBeTruthy()
      expect(row.retention).toBeTruthy()
      expect(!!(row.legalHold === false || (row.legalHold && row.legalHold.residualReidentificationRisk))).toBe(true)
    }
    const names = new Set(DELETION_MATRIX.map(row => row.collection))
    expect([...names]).toEqual(expect.arrayContaining([
      'users', 'masters', 'orders', 'reviews', 'member_logs', 'complaints',
      'media_checks', 'deletion_requests', 'cron_logs', 'upload_logs',
      'listings', 'contact_logs', 'audit_ledger', 'key_escrow', 'config', 'wx_cloud_logs',
      'moderation_jobs', 'moderation_callback_inbox', 'moderation_worker_state',
      'outbox_events', 'moderation_reviews',
      'invariant_checks', 'invariant_events', 'invariant_worker_state'
    ]))
    expect(SCAN_PLAN.length).toBeGreaterThan(8)
  })

  test('invariant 三集合按真实 schema 分类:根键与机器证据保留,无直接身份/PII', () => {
    const checks = findMatrixRows('invariant_checks')[0]
    const events = findMatrixRows('invariant_events')[0]
    const state = findMatrixRows('invariant_worker_state')[0]

    expect(checks).toMatchObject({
      identityFields: [], scanIdentityFields: [], rawPiiFields: [],
      rootFields: ['_id', 'targetId', 'complaintId'],
      disposition: 'retain_technical', retention: 'invariant_state_machine_evidence'
    })
    expect(checks.preserveFields).toEqual(expect.arrayContaining([
      '_id', 'targetId', 'complaintId', 'status', 'nextCheckAt', 'nextRetryAt',
      'leaseUntil', 'leaseOwner', 'attempts', 'lastCheckedAt', 'lastOutcome',
      'evidence', 'enqueueReason', 'createdAt', 'updatedAt'
    ]))

    expect(events).toMatchObject({
      identityFields: [], scanIdentityFields: [], rawPiiFields: [],
      rootFields: ['checkId', 'orderId', 'complaintId'],
      disposition: 'server_append_only', retention: 'append_only_invariant_audit'
    })
    expect(events.preserveFields).toEqual(expect.arrayContaining([
      '_id', 'checkId', 'kind', 'action', 'attempt', 'orderId', 'complaintId',
      'outcome', 'evidence', 'createdAt'
    ]))

    expect(state).toMatchObject({
      identityFields: [], scanIdentityFields: [], rawPiiFields: [],
      rootFields: ['openCursor', 'heldCursor'],
      disposition: 'retain_system', retention: 'system_cursor'
    })
    expect(state.preserveFields).toEqual(expect.arrayContaining([
      '_id', 'openCursor', 'heldCursor', 'legacyHeldBacklog', 'opsUsed', 'updatedAt'
    ]))
  })

  test('residualScan 覆盖矩阵声明的全部可扫描身份字段', () => {
    const plan = residualScanPlan().map(item => item.collection + '.' + item.field).sort()
    const declared = declaredIdentityFields()
      .filter(item => item.scannable)
      .map(item => item.collection + '.' + item.field)
      .sort()
    expect(plan).toEqual(declared)
    expect(plan).toEqual(expect.arrayContaining([
      'moderation_jobs.targetId',
      'moderation_reviews.operator',
      'moderation_reviews.targetId',
      'deletion_requests.operator',
      'deletion_requests.lastRunBy',
      'deletion_requests.execution.operator',
      'listings.removedBy'
    ]))
    expect(plan).not.toEqual(expect.arrayContaining([
      'config.adminOpenids'
    ]))
    expect(plan).not.toEqual(expect.arrayContaining([
      'outbox_events.targetId',
      'moderation_callback_inbox.traceId',
      'moderation_worker_state._id',
      'audit_ledger.subjectId'
    ]))
  })

  test('HOST_LINKED_SCAN_PLAN 覆盖订单/商品/师傅宿主且测试会执行该契约', () => {
    const plan = hostLinkedScanPlan()
    expect(plan).toEqual(HOST_LINKED_SCAN_PLAN)
    expect(plan).toHaveLength(1)
    expect(plan[0]).toMatchObject({
      key: 'moderation_jobs.host_linked',
      collection: 'moderation_jobs',
      field: 'targetId',
      residualField: 'fileID',
      queryContract: 'page-hosts-by-owner-then-jobs-by-targetId'
    })
    expect(plan[0].viaHosts.map(item => item.collection + '.' + item.ownerField).sort()).toEqual([
      'listings.sellerOpenid',
      'masters._id',
      'masters.openid',
      'orders.masterOpenid',
      'orders.userOpenid'
    ].sort())
    expect(plan[0].requiredIndexes).toEqual(HOST_LINKED_REQUIRED_INDEXES)
    expect(plan[0].primaryKeyQueries).toEqual([
      { collection: 'masters', ownerField: '_id', index: 'builtin-_id' }
    ])
    const declared = REQUIRED_INDEXES.map(item =>
      item.collection + '|' + item.fields.map(field => field[0] + ':' + field[1]).join(','))
    for (const index of HOST_LINKED_REQUIRED_INDEXES) {
      const key = index.collection + '|' + index.fields.map(field => field[0] + ':' + field[1]).join(',')
      expect(declared).toContain(key)
    }
  })
})

describe('T0-04 invariant 集合删除策略', () => {
  test('真实 writer schema 只产生批准字段,不会复制订单上的 raw 用户 PII', async () => {
    const rawOpenid = 'raw-user-schema-forbidden'
    const rawPhone = '13800138000'
    const fx = {
      orders: [{
        _id: 'order-schema-probe',
        status: 'completed',
        disputeHold: true,
        disputeHoldUpdatedAt: new Date(),
        userOpenid: rawOpenid,
        userPhone: rawPhone,
        userName: 'schema-probe-name',
        addressDetail: 'schema-probe-address'
      }],
      complaints: [],
      invariant_checks: [],
      invariant_events: [],
      invariant_worker_state: []
    }
    await invariant.runWorker({
      db: fakeDb(fx), log: { info() {}, warn() {}, error() {} },
      owner: 'invariantWorker', batchSize: 2, seedPages: 1
    })

    const allowed = {
      invariant_checks: new Set(findMatrixRows('invariant_checks')[0].preserveFields),
      invariant_events: new Set(findMatrixRows('invariant_events')[0].preserveFields),
      invariant_worker_state: new Set(findMatrixRows('invariant_worker_state')[0].preserveFields)
    }
    for (const [collection, fields] of Object.entries(allowed)) {
      expect(fx[collection].length).toBeGreaterThan(0)
      for (const row of fx[collection]) {
        expect(Object.keys(row).filter(field => !fields.has(field))).toEqual([])
      }
    }
    const serialized = JSON.stringify({
      checks: fx.invariant_checks,
      events: fx.invariant_events,
      state: fx.invariant_worker_state
    })
    expect(serialized).not.toContain(rawOpenid)
    expect(serialized).not.toContain(rawPhone)
    expect(serialized).not.toContain('schema-probe-name')
    expect(serialized).not.toContain('schema-probe-address')
  })

  test('目标 checks/events 与机器审计字段原样保留,非目标及 worker_state deep-equal', async () => {
    const targetOrderId = 'order-invariant-target'
    const targetComplaintId = 'complaint-invariant-target'
    const targetCheckId = 'check-invariant-target'
    const otherOrderId = 'order-invariant-other'
    const otherCheckId = 'check-invariant-other'
    const createdAt = new Date('2026-08-20T10:00:00Z')
    const fx = baseFx({
      orders: [{
        _id: targetOrderId,
        userOpenid: TARGET,
        masterOpenid: 'master-other',
        status: 'completed',
        userPhone: '13800138000',
        userName: '目标用户',
        address: '目标地址',
        addressDetail: '目标门牌',
        location: { type: 'Point', coordinates: [120.3, 36.06] },
        desc: '目标故障描述',
        photos: []
      }, {
        _id: otherOrderId,
        userOpenid: 'user-other',
        masterOpenid: 'master-other',
        status: 'completed',
        userPhone: '13900000000',
        photos: []
      }],
      complaints: [{
        _id: targetComplaintId,
        orderId: targetOrderId,
        fromOpenid: TARGET,
        status: 'closed',
        content: '依法保留的目标投诉文本'
      }, {
        _id: 'complaint-invariant-other',
        orderId: otherOrderId,
        fromOpenid: 'user-other',
        status: 'closed',
        content: '其他用户投诉文本'
      }],
      invariant_checks: [{
        _id: targetCheckId,
        kind: 'dispute_hold',
        targetType: 'order',
        targetId: targetOrderId,
        complaintId: targetComplaintId,
        status: 'queued',
        nextCheckAt: new Date('2026-08-25T00:00:00Z'),
        nextRetryAt: invariant.FAR_FUTURE,
        leaseUntil: new Date(0),
        leaseOwner: '',
        attempts: 2,
        lastCheckedAt: createdAt,
        lastError: 'check_or_repair_failed',
        lastOutcome: 'failed',
        evidence: {
          orderId: targetOrderId,
          orderStatus: 'completed',
          openComplaintCount: 0,
          holdBefore: false,
          holdAfter: false,
          outcome: 'failed',
          rule: 'check_or_repair_failed',
          attempts: 2
        },
        enqueueReason: 'complaint_closed',
        createdAt,
        updatedAt: createdAt
      }, {
        _id: otherCheckId,
        kind: 'dispute_hold',
        targetType: 'order',
        targetId: otherOrderId,
        complaintId: 'complaint-invariant-other',
        status: 'settled',
        nextCheckAt: new Date(0),
        nextRetryAt: invariant.FAR_FUTURE,
        leaseUntil: new Date(0),
        leaseOwner: '',
        attempts: 0,
        lastCheckedAt: createdAt,
        lastError: '',
        lastOutcome: 'ok',
        evidence: { orderId: otherOrderId, outcome: 'ok', rule: 'consistent', attempts: 0 },
        enqueueReason: 'seed_held_order',
        createdAt,
        updatedAt: createdAt
      }],
      invariant_events: [{
        _id: 'event-invariant-target-1',
        checkId: targetCheckId,
        kind: 'check',
        action: 'check_or_repair_failed',
        attempt: 2,
        orderId: targetOrderId,
        complaintId: targetComplaintId,
        outcome: 'failed',
        evidence: { orderId: targetOrderId, outcome: 'failed', rule: 'check_or_repair_failed', attempts: 2 },
        createdAt
      }, {
        _id: 'event-invariant-other-1',
        checkId: otherCheckId,
        kind: 'check',
        action: 'no_open_complaint_no_hold',
        attempt: 0,
        orderId: otherOrderId,
        complaintId: 'complaint-invariant-other',
        outcome: 'ok',
        evidence: { orderId: otherOrderId, outcome: 'ok', rule: 'consistent', attempts: 0 },
        createdAt
      }],
      invariant_worker_state: [{
        _id: 'default',
        openCursor: targetComplaintId,
        heldCursor: targetOrderId,
        capacityAlarm: false,
        capacityAlarmAt: null,
        legacyHeldAlarm: false,
        legacyHeldBacklog: 0,
        failClosed: false,
        timedOut: true,
        timeBudgetMs: 50000,
        opsUsed: 7,
        openBacklog: 3,
        heldBacklog: 4,
        updatedAt: createdAt
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.deletion_requests[0].summary = { policyVersion: 0 }

    const checksBefore = structuredClone(fx.invariant_checks)
    const eventsBefore = structuredClone(fx.invariant_events)
    const stateBefore = structuredClone(fx.invariant_worker_state)
    const targetCheckIds = checksBefore
      .filter(row => row.targetId === targetOrderId || row.complaintId === targetComplaintId)
      .map(row => row._id)
    const targetEventsBefore = eventsBefore.filter(row =>
      targetCheckIds.includes(row.checkId) || row.orderId === targetOrderId || row.complaintId === targetComplaintId)
    const otherChecksBefore = checksBefore.filter(row => !targetCheckIds.includes(row._id))
    const otherEventsBefore = eventsBefore.filter(row => !targetEventsBefore.some(target => target._id === row._id))

    await runPhase(fx, { docBudget: 500, batchSize: 50 })

    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.deletion_requests[0].execution.policyVersion).toBe(MATRIX_VERSION)
    expect(fx.deletion_requests[0].execution.retained).toEqual(expect.arrayContaining([
      'invariant_checks:state_machine_and_root_evidence_retained_unchanged_no_direct_pii',
      'invariant_events:append_only_audit_retained_unchanged_no_direct_pii',
      'invariant_worker_state:global_recovery_singleton_retained_unchanged'
    ]))
    expect(fx.invariant_checks.filter(row => targetCheckIds.includes(row._id))).toEqual(
      checksBefore.filter(row => targetCheckIds.includes(row._id))
    )
    expect(fx.invariant_events.filter(row => targetEventsBefore.some(target => target._id === row._id))).toEqual(
      targetEventsBefore
    )
    expect(fx.invariant_checks.filter(row => !targetCheckIds.includes(row._id))).toEqual(otherChecksBefore)
    expect(fx.invariant_events.filter(row => !targetEventsBefore.some(target => target._id === row._id))).toEqual(
      otherEventsBefore
    )
    expect(fx.invariant_checks).toEqual(checksBefore)
    expect(fx.invariant_events).toEqual(eventsBefore)
    expect(fx.invariant_worker_state).toEqual(stateBefore)

    const forbiddenPiiFields = /^(openid|userOpenid|masterOpenid|fromOpenid|phone|userPhone|masterPhone|name|userName|masterName|address|addressDetail|location|fileID|content|handleNote|operator)$/i
    for (const collection of [fx.invariant_checks, fx.invariant_events, fx.invariant_worker_state]) {
      for (const row of collection) {
        expect(Object.keys(row).filter(field => forbiddenPiiFields.test(field))).toEqual([])
      }
    }
    const serialized = JSON.stringify({
      checks: fx.invariant_checks,
      events: fx.invariant_events,
      state: fx.invariant_worker_state
    })
    expect(serialized).not.toContain(TARGET)
    expect(serialized).not.toContain('13800138000')
    expect(serialized).not.toContain('目标用户')
    expect(serialized).not.toContain('目标地址')
    for (const collection of ['invariant_checks', 'invariant_events', 'invariant_worker_state']) {
      for (const field of ['openid', 'userOpenid', 'masterOpenid', 'fromOpenid', 'phone']) {
        expect((await db.collection(collection).where({ [field]: TARGET }).count()).total).toBe(0)
      }
    }
  })

  test('删除后过期 lease 可恢复,同一 check 不丢且确定性事件不重放', async () => {
    const orderId = 'order-invariant-recover'
    const checkId = invariant.makeCheckId(orderId)
    const seedEventId = invariant.makeEventId({
      checkId, kind: 'seed', action: 'seed_held_order', attempt: 0
    })
    const fx = baseFx({
      orders: [{
        _id: orderId,
        userOpenid: TARGET,
        masterOpenid: 'master-other',
        status: 'completed',
        disputeHold: true,
        disputeHoldUpdatedAt: new Date(),
        photos: []
      }],
      invariant_checks: [{
        _id: checkId,
        kind: 'dispute_hold',
        targetType: 'order',
        targetId: orderId,
        complaintId: '',
        status: 'leased',
        nextCheckAt: new Date(0),
        nextRetryAt: invariant.FAR_FUTURE,
        leaseUntil: new Date(0),
        leaseOwner: 'dead-worker',
        attempts: 0,
        lastCheckedAt: null,
        lastError: '',
        lastOutcome: '',
        evidence: null,
        enqueueReason: 'seed_held_order',
        createdAt: new Date('2026-08-20T00:00:00Z'),
        updatedAt: new Date('2026-08-20T00:00:00Z')
      }],
      invariant_events: [{
        _id: seedEventId,
        checkId,
        kind: 'seed',
        action: 'seed_held_order',
        attempt: 0,
        orderId,
        complaintId: '',
        outcome: 'ok',
        evidence: null,
        createdAt: new Date('2026-08-20T00:00:00Z')
      }],
      invariant_worker_state: [{
        _id: 'default', openCursor: 'complaint-resume-root', heldCursor: orderId,
        opsUsed: 9, updatedAt: new Date('2026-08-20T00:00:00Z')
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    const stateBeforeDeletion = structuredClone(fx.invariant_worker_state)

    await runPhase(fx, { docBudget: 500, batchSize: 50 })
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.invariant_worker_state).toEqual(stateBeforeDeletion)
    expect(fx.invariant_checks.filter(row => row._id === checkId)).toHaveLength(1)
    expect(fx.invariant_events.filter(row => row._id === seedEventId)).toHaveLength(1)

    const first = await invariant.runWorker({
      db: fakeDb(fx), log: { info() {}, warn() {}, error() {} },
      owner: 'invariantWorker', batchSize: 20, seedPages: 1
    })
    expect(first.leasesRecovered).toBe(1)
    expect(fx.orders[0].disputeHold).toBe(false)
    expect(fx.invariant_checks.filter(row => row._id === checkId)).toHaveLength(1)
    expect(fx.invariant_checks[0]).toMatchObject({
      targetId: orderId, status: 'settled', lastOutcome: 'clear_hold', leaseOwner: ''
    })
    const repairEventsAfterFirst = fx.invariant_events.filter(row =>
      row.checkId === checkId && row.kind === 'repair' && row.outcome === 'clear_hold')
    expect(repairEventsAfterFirst).toHaveLength(1)

    await invariant.runWorker({
      db: fakeDb(fx), log: { info() {}, warn() {}, error() {} },
      owner: 'invariantWorker', batchSize: 20, seedPages: 1
    })
    expect(fx.invariant_checks.filter(row => row._id === checkId)).toHaveLength(1)
    expect(fx.invariant_events.filter(row =>
      row.checkId === checkId && row.kind === 'repair' && row.outcome === 'clear_hold')).toHaveLength(1)
    expect(fx.invariant_events.filter(row => row._id === seedEventId)).toHaveLength(1)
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
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 40) {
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

    const left = residualsOf(await residualScan(db, TARGET, {
      subjectId: prepared.subjectId,
      processedTargets: fx.deletion_requests[0].processedTargets
    }))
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
    const first = await runPhase(fx, { docBudget: 20, batchSize: 50 })
    expect(first.res.counters.deletionExecuted).toBe(0)
    expect(fx.deletion_requests[0].status).toBe('pending_retry')
    expect(fx.deletion_requests[0].cursor.afterId).toBeTruthy()
    const doneAfterFirst = fx.orders.filter(o => o.userOpenid === prepared.subjectId).length
    expect(doneAfterFirst).toBeGreaterThan(0)
    expect(doneAfterFirst).toBeLessThan(120)

    await runPhase(fx, { docBudget: 50, batchSize: 50 })
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 20) {
      rounds += 1
      await runPhase(fx, { docBudget: 200, batchSize: 50 })
    }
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

describe('T0-05/T0-08 集合终审与阶段隔离', () => {
  test('master 审核任务与复核记录解绑,outbox/inbox/worker_state 不按主体处理', async () => {
    const fx = baseFx({
      masters: [{ _id: TARGET, openid: TARGET, realName: '李师傅', qualPhotos: [] }],
      moderation_jobs: [{
        _id: 'job-master',
        targetType: 'master_qualification',
        targetId: TARGET,
        fileID: 'cloud://env/masters/' + TARGET + '/qual.jpg',
        status: 'pass'
      }, {
        _id: 'job-order',
        targetType: 'order',
        targetId: 'order-host-1',
        fileID: 'cloud://env/orders/order-host-1/a.jpg',
        status: 'queued'
      }],
      moderation_reviews: [{
        _id: 'rev-1',
        jobId: 'job-master',
        operator: TARGET,
        targetId: TARGET,
        reason: '人工复核通过',
        action: 'decide'
      }],
      moderation_callback_inbox: [{
        _id: 'cb-1',
        traceId: 'trace-keep',
        payloadDigest: 'abc',
        status: 'queued'
      }],
      outbox_events: [{
        _id: 'ob-1',
        eventType: 'order.new_notification',
        targetId: 'order-host-1',
        orderId: 'order-host-1',
        status: 'blocked_moderation',
        targetRefs: [{ masterIdHash: 'deadbeef' }]
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    const { deleted } = await runPhase(fx)
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.moderation_jobs.find(row => row._id === 'job-master')).toMatchObject({
      targetId: prepared.subjectId,
      fileID: ''
    })
    expect(fx.moderation_jobs.find(row => row._id === 'job-order')).toMatchObject({
      targetId: 'order-host-1',
      fileID: 'cloud://env/orders/order-host-1/a.jpg',
      status: 'queued'
    })
    expect(deleted).not.toContain('cloud://env/masters/' + TARGET + '/qual.jpg')
    expect(deleted).not.toContain('cloud://env/orders/order-host-1/a.jpg')
    expect(fx.moderation_reviews[0].operator).toBe(prepared.subjectId)
    expect(fx.moderation_reviews[0].targetId).toBe(prepared.subjectId)
    expect(fx.moderation_reviews[0].reason).toBe('人工复核通过')
    expect(fx.outbox_events[0]).toMatchObject({ status: 'blocked_moderation', targetId: 'order-host-1' })
    expect(fx.moderation_callback_inbox[0].status).toBe('queued')
    expect(fx.moderation_worker_state[0]._id).toBe('default')
    const left = residualsOf(await residualScan(db, TARGET, {
      subjectId: prepared.subjectId,
      processedTargets: fx.deletion_requests[0].processedTargets
    }))
    expect(left).toEqual([])
  })

  test('残留核验能扫到宿主订单/商品/师傅任务上含主体的 fileID,而不是只看 targetId===OPENID', async () => {
    const fx = baseFx({
      users: [],
      deletion_requests: [],
      orders: [{ _id: 'ord-self', userOpenid: TARGET, status: 'completed', photos: [] }],
      listings: [{ _id: 'lst-self', sellerOpenid: TARGET, photos: [] }],
      masters: [{ _id: 'master-doc-1', openid: TARGET }],
      moderation_jobs: [{
        _id: 'job-ord-self',
        targetType: 'order',
        targetId: 'ord-self',
        fileID: 'cloud://env/orders/' + TARGET + '/req-1/a.jpg',
        status: 'pass'
      }, {
        _id: 'job-lst-self',
        targetType: 'listing',
        targetId: 'lst-self',
        fileID: 'cloud://env/listings/' + TARGET + '/req-2/b.jpg',
        status: 'pass'
      }, {
        _id: 'job-mst-self',
        targetType: 'master_qualification',
        targetId: 'master-doc-1',
        fileID: 'cloud://env/masters/' + TARGET + '/qual.jpg',
        status: 'pass'
      }]
    })
    const db = fakeDb(fx)
    const left = residualsOf(await residualScan(db, TARGET))
    // 预执行夹具:直接身份残留必须仍在,不能为了绿测把 residualScan 收窄掉。
    expect(left).toEqual(expect.arrayContaining([
      expect.objectContaining({ collection: 'orders', field: 'userOpenid', count: 1 }),
      expect.objectContaining({ collection: 'listings', field: 'sellerOpenid', count: 1 }),
      expect.objectContaining({ collection: 'masters', field: 'openid', count: 1 }),
      expect.objectContaining({
        collection: 'moderation_jobs',
        field: 'fileID',
        via: 'host_linked',
        count: 3
      })
    ]))
    expect(left.filter(item => item.via === 'host_linked')).toEqual([
      expect.objectContaining({
        collection: 'moderation_jobs',
        field: 'fileID',
        via: 'host_linked',
        count: 3
      })
    ])
    expect(left.some(item => item.collection === 'moderation_jobs' && item.field === 'targetId')).toBe(false)
  })

  test('owner 超过 batch 时 host 游标续跑,单轮不解完全部宿主', async () => {
    const fx = baseFx()
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.users = []
    fx.orders = Array.from({ length: 40 }, (_, i) => ({
      _id: 'h' + pad(i + 1),
      userOpenid: TARGET,
      status: 'completed',
      photos: []
    }))
    fx.moderation_jobs = fx.orders.map(order => ({
      _id: 'job-' + order._id,
      targetType: 'order',
      targetId: order._id,
      fileID: 'cloud://env/orders/' + TARGET + '/r/' + order._id + '.jpg',
      status: 'pass'
    }))
    let hostSweepSeen = 0
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 80) {
      rounds += 1
      await runPhase(fx, { docBudget: 15, batchSize: 15 })
      const cursor = fx.deletion_requests[0].cursor || {}
      if (fx.deletion_requests[0].status === 'pending_retry' &&
          cursor.scanKey === 'moderation_jobs.host_linked') {
        hostSweepSeen += 1
        const progressed = (cursor.listIdx || 0) > 0 || (cursor.viaIdx || 0) > 0 ||
          !!cursor.hostAfterId || !!cursor.currentHostId || !!cursor.phase
        expect(progressed).toBe(true)
        if (cursor.phase === 'processed' && cursor.hostPart !== 'media') {
          const cleared = fx.moderation_jobs.filter(row => row.fileID === '').length
          expect(cleared).toBeLessThan(fx.moderation_jobs.length)
        }
      }
    }
    expect(rounds).toBeGreaterThan(3)
    expect(hostSweepSeen).toBeGreaterThan(0)
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.moderation_jobs.every(row => row.fileID === '')).toBe(true)
    const left = residualsOf(await residualScan(db, TARGET, {
      subjectId: prepared.subjectId,
      processedTargets: fx.deletion_requests[0].processedTargets
    }))
    expect(left).toEqual([])
  })

  test('单 host 超过 batch 的 jobs 用 jobAfterId 续跑,不一次扫完', async () => {
    const fx = baseFx()
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.users = []
    fx.orders = [{
      _id: 'ord-many-jobs',
      userOpenid: TARGET,
      status: 'completed',
      photos: []
    }]
    fx.moderation_jobs = Array.from({ length: 40 }, (_, i) => ({
      _id: 'job-many-' + pad(i + 1),
      targetType: 'order',
      targetId: 'ord-many-jobs',
      fileID: 'cloud://env/orders/' + TARGET + '/many/' + pad(i + 1) + '.jpg',
      status: 'pass'
    }))
    fx.deletion_requests[0].status = 'pending_retry'
    fx.deletion_requests[0].processedTargets = { orders: ['ord-many-jobs'], listings: [], masters: [] }
    fx.deletion_requests[0].cursor = {
      scanKey: HOST_LINKED_SCAN_PLAN[0].key,
      phase: 'via',
      viaIdx: 0,
      ownerPass: 0,
      hostAfterId: null,
      currentHostId: null
    }
    await runPhase(fx, { docBudget: 7, batchSize: 15 })
    const mid = fx.deletion_requests[0].cursor || {}
    expect(fx.deletion_requests[0].status).toBe('pending_retry')
    expect(mid.scanKey).toBe(HOST_LINKED_SCAN_PLAN[0].key)
    const clearedMid = fx.moderation_jobs.filter(row => row.fileID === '').length
    expect(clearedMid).toBeLessThan(40)
    if (mid.currentHostId === 'ord-many-jobs' && mid.jobAfterId) {
      expect(clearedMid).toBeGreaterThan(0)
      expect(clearedMid).toBeLessThanOrEqual(15)
    }
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 20) {
      rounds += 1
      await runPhase(fx, { docBudget: 15, batchSize: 15 })
    }
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.moderation_jobs.every(row => row.fileID === '')).toBe(true)
  })

  test('masters._id 点查不会把 afterId 覆盖成扫无关师傅', async () => {
    const fx = baseFx({
      users: [],
      masters: [
        { _id: TARGET, openid: TARGET, qualPhotos: [], avatarPhoto: '' },
        { _id: 'zzz-unrelated-master', openid: 'other-master', qualPhotos: [], avatarPhoto: '' }
      ],
      moderation_jobs: [{
        _id: 'job-self-master',
        targetType: 'master_qualification',
        targetId: TARGET,
        fileID: 'cloud://env/masters/' + TARGET + '/qual.jpg',
        status: 'pass'
      }, {
        _id: 'job-unrelated-master',
        targetType: 'master_qualification',
        targetId: 'zzz-unrelated-master',
        fileID: 'cloud://env/masters/other-master/qual.jpg',
        status: 'pass'
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 20) {
      rounds += 1
      await runPhase(fx, { docBudget: 15, batchSize: 15 })
    }
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.moderation_jobs.find(row => row._id === 'job-self-master')).toMatchObject({
      targetId: prepared.subjectId,
      fileID: ''
    })
    expect(fx.moderation_jobs.find(row => row._id === 'job-unrelated-master')).toMatchObject({
      targetId: 'zzz-unrelated-master',
      fileID: 'cloud://env/masters/other-master/qual.jpg'
    })
  })

  test('host-linked residual 受 docBudget 约束并用 residual 游标续跑', async () => {
    const fx = baseFx()
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.users = []
    fx.orders = Array.from({ length: 40 }, (_, i) => ({
      _id: 'r' + pad(i + 1),
      userOpenid: TARGET,
      status: 'completed',
      photos: []
    }))
    let residualSeen = 0
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 40) {
      rounds += 1
      await runPhase(fx, { docBudget: 15, batchSize: 15 })
      const cursor = fx.deletion_requests[0].cursor || {}
      if (fx.deletion_requests[0].status === 'pending_retry' &&
          String(cursor.phase || '').indexOf('residual') === 0) {
        residualSeen += 1
      }
    }
    expect(residualSeen).toBeGreaterThan(0)
    expect(fx.deletion_requests[0].status).toBe('executed')
    const left = residualsOf(await residualScan(db, TARGET, {
      subjectId: prepared.subjectId,
      processedTargets: fx.deletion_requests[0].processedTargets
    }))
    expect(left).toEqual([])
  })

  test('宿主订单/商品审核任务解绑 fileID,无关订单任务不动,T0-05 cleanup 不删文件', async () => {
    const orderFile = 'cloud://env/orders/' + TARGET + '/req-1/ok.jpg'
    const reservedJobFile = 'cloud://env/orders/' + TARGET + '/req-1/risky.jpg'
    const listingFile = 'cloud://env/listings/' + TARGET + '/req-2/ok.jpg'
    const unrelatedFile = 'cloud://env/orders/other-user/req-9/ok.jpg'
    const fx = baseFx({
      orders: [
        {
          _id: 'ord-self',
          userOpenid: TARGET,
          status: 'completed',
          photos: [orderFile, reservedJobFile]
        },
        {
          _id: 'ord-other',
          userOpenid: 'other-user',
          status: 'completed',
          photos: [unrelatedFile]
        }
      ],
      listings: [{
        _id: 'lst-self',
        sellerOpenid: TARGET,
        photos: [listingFile]
      }],
      masters: [{
        _id: 'master-doc-1',
        openid: TARGET,
        qualPhotos: [],
        avatarPhoto: ''
      }],
      moderation_jobs: [{
        _id: 'job-ord-self',
        targetType: 'order',
        targetId: 'ord-self',
        fileID: orderFile,
        status: 'pass'
      }, {
        _id: 'job-ord-risk',
        targetType: 'order',
        targetId: 'ord-self',
        fileID: reservedJobFile,
        status: 'risky',
        cleanupPending: true
      }, {
        _id: 'job-lst-self',
        targetType: 'listing',
        targetId: 'lst-self',
        fileID: listingFile,
        status: 'pass'
      }, {
        _id: 'job-ord-other',
        targetType: 'order',
        targetId: 'ord-other',
        fileID: unrelatedFile,
        status: 'queued'
      }, {
        _id: 'job-master-host',
        targetType: 'master_qualification',
        targetId: 'master-doc-1',
        fileID: 'cloud://env/masters/' + TARGET + '/qual.jpg',
        status: 'pass'
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    const { deleted } = await runPhase(fx)
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.moderation_jobs.find(row => row._id === 'job-ord-self')).toMatchObject({
      targetId: 'ord-self',
      fileID: ''
    })
    expect(fx.moderation_jobs.find(row => row._id === 'job-lst-self')).toMatchObject({
      targetId: 'lst-self',
      fileID: ''
    })
    expect(fx.moderation_jobs.find(row => row._id === 'job-ord-other')).toMatchObject({
      targetId: 'ord-other',
      fileID: unrelatedFile,
      status: 'queued'
    })
    expect(fx.moderation_jobs.find(row => row._id === 'job-ord-risk')).toMatchObject({
      targetId: 'ord-self',
      fileID: reservedJobFile,
      cleanupPending: true
    })
    expect(fx.moderation_jobs.find(row => row._id === 'job-master-host')).toMatchObject({
      targetId: 'master-doc-1',
      fileID: ''
    })
    expect(deleted).toContain(orderFile)
    expect(deleted).toContain(listingFile)
    expect(deleted).not.toContain(reservedJobFile)
    expect(deleted).not.toContain(unrelatedFile)
    expect(deleted).not.toContain('cloud://env/masters/' + TARGET + '/qual.jpg')
    const left = residualsOf(await residualScan(db, TARGET, {
      subjectId: prepared.subjectId,
      processedTargets: fx.deletion_requests[0].processedTargets
    }))
    expect(left).toEqual([])
    expect(fx.audit_ledger.every(row => !JSON.stringify(row).includes(TARGET))).toBe(true)
  })

  test('cleanupPending 文件留给 T0-05 清理阶段,删除阶段不重复 deleteFile', async () => {
    const reserved = 'cloud://env/listings/' + TARGET + '/risky.jpg'
    const ordinary = 'cloud://env/listings/' + TARGET + '/ok.jpg'
    const fx = baseFx({
      listings: [{
        _id: 'lst-1',
        sellerOpenid: TARGET,
        photos: [reserved, ordinary]
      }],
      media_checks: [{
        _id: 'mc-risk',
        targetId: 'lst-1',
        fileID: reserved,
        cleanupPending: true,
        status: 'risky'
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    const { deleted } = await runPhase(fx)
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(deleted).toContain(ordinary)
    expect(deleted).not.toContain(reserved)
    expect(fx.listings).toHaveLength(0)
    expect(fx.media_checks).toHaveLength(1)
    expect(fx.media_checks[0]).toMatchObject({ fileID: reserved, cleanupPending: true })
  })

  test('jobTake 取 batchSize、jobPage 与剩余预算的最小值', () => {
    expect(jobTake({ batchSize: 5 }, { jobPageSize: 50 }, { left: 80 })).toBe(5)
    expect(jobTake({ batchSize: 50 }, { jobPageSize: 20 }, { left: 80 })).toBe(20)
    expect(jobTake({ batchSize: 50 }, { jobPageSize: 50 }, { left: 3 })).toBe(3)
  })

  test('batchSize 小于 docBudget 时 job 页按 batchSize 截断', async () => {
    const fx = baseFx()
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.users = []
    fx.orders = [{ _id: 'ord-batch', userOpenid: TARGET, status: 'completed', photos: [] }]
    fx.moderation_jobs = Array.from({ length: 20 }, (_, i) => ({
      _id: 'job-b-' + pad(i + 1),
      targetType: 'order',
      targetId: 'ord-batch',
      fileID: 'cloud://env/orders/' + TARGET + '/b/' + pad(i + 1) + '.jpg',
      status: 'pass'
    }))
    let maxDelta = 0
    let prev = 0
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 80) {
      rounds += 1
      await runPhase(fx, { docBudget: 8, batchSize: 5 })
      const cleared = fx.moderation_jobs.filter(row => row.fileID === '').length
      const cursor = fx.deletion_requests[0].cursor || {}
      if (cursor.scanKey === 'moderation_jobs.host_linked' &&
          String(cursor.phase || '').indexOf('residual') !== 0) {
        maxDelta = Math.max(maxDelta, cleared - prev)
      }
      prev = cleared
    }
    expect(maxDelta).toBeGreaterThan(0)
    expect(rounds).toBeGreaterThan(1)
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.moderation_jobs.every(row => row.fileID === '')).toBe(true)
  })

  test('pageBy(_id) 不会被 afterId 覆盖成跨租户扫描', async () => {
    const fx = baseFx({
      masters: [
        { _id: TARGET, openid: TARGET },
        { _id: 'zzz-other', openid: 'other-master' }
      ]
    })
    const db = fakeDb(fx)
    const first = await pageBy(db, 'masters', '_id', TARGET, null, 10)
    expect(first.rows.map(row => row._id)).toEqual([TARGET])
    expect(first.next).toBe(null)
    const second = await pageBy(db, 'masters', '_id', TARGET, TARGET, 10)
    expect(second.rows).toEqual([])
  })

  test('文件删除失败后重置身份游标,重试能 executed', async () => {
    const photo = 'cloud://env/orders/' + TARGET + '/fail.jpg'
    const checkId = invariant.makeCheckId('ord-fail')
    const fx = baseFx({
      users: [],
      orders: [{ _id: 'ord-fail', userOpenid: TARGET, status: 'completed', photos: [photo] }],
      invariant_checks: [{
        _id: checkId,
        kind: 'dispute_hold',
        targetType: 'order',
        targetId: 'ord-fail',
        complaintId: '',
        status: 'settled',
        nextCheckAt: new Date(0),
        nextRetryAt: invariant.FAR_FUTURE,
        leaseUntil: new Date(0),
        leaseOwner: '',
        attempts: 0,
        lastOutcome: 'ok'
      }],
      invariant_events: [{
        _id: 'event-fail-retained',
        checkId,
        kind: 'check',
        action: 'no_open_complaint_no_hold',
        attempt: 0,
        orderId: 'ord-fail',
        complaintId: '',
        outcome: 'ok',
        createdAt: new Date('2026-08-20T00:00:00Z')
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    const invariantBefore = structuredClone({
      checks: fx.invariant_checks,
      events: fx.invariant_events,
      state: fx.invariant_worker_state
    })
    let shouldFail = true
    const run = async () => {
      const deleted = []
      const res = await runDeletionPhase({
        db,
        now: new Date('2026-08-22T00:00:00Z'),
        deleteFilesStrict: async (files) => {
          if (shouldFail && files && files.length) throw new Error('cloud delete failed')
          ;(files || []).forEach(file => deleted.push(file))
        },
        log: { info() {}, warn() {}, error() {} },
        options: { batchSize: 50, ticketLimit: 3, docBudget: 200, leaseMs: 60 * 1000 }
      })
      return { res, deleted }
    }
    const first = await run()
    expect(first.res.counters.deletionRetry).toBe(1)
    expect(fx.deletion_requests[0].status).toBe('pending_retry')
    expect(fx.deletion_requests[0].cursor).toMatchObject({
      scanKey: 'upload_logs.openid',
      afterId: null
    })
    expect(fx.deletion_requests[0].failedOps).toEqual(['order photos'])
    expect(fx.orders[0].userOpenid).toBe(TARGET)
    expect({
      checks: fx.invariant_checks,
      events: fx.invariant_events,
      state: fx.invariant_worker_state
    }).toEqual(invariantBefore)
    shouldFail = false
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 20) {
      rounds += 1
      await run()
    }
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.orders[0].userOpenid).toBe(prepared.subjectId)
    expect(fx.deletion_requests[0].execution.policyVersion).toBe(MATRIX_VERSION)
    expect({
      checks: fx.invariant_checks,
      events: fx.invariant_events,
      state: fx.invariant_worker_state
    }).toEqual(invariantBefore)

    const executedSnapshot = structuredClone({
      order: fx.orders[0],
      ticket: fx.deletion_requests[0],
      invariant: invariantBefore
    })
    await run()
    expect({
      order: fx.orders[0],
      ticket: fx.deletion_requests[0],
      invariant: {
        checks: fx.invariant_checks,
        events: fx.invariant_events,
        state: fx.invariant_worker_state
      }
    }).toEqual(executedSnapshot)
  })

  test('超过 1000 条 media_checks 按宿主分页清空,cleanupPending 不计残留', async () => {
    const fx = baseFx()
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.users = []
    fx.orders = [{ _id: 'ord-media', userOpenid: TARGET, status: 'completed', photos: [] }]
    fx.media_checks = Array.from({ length: 1005 }, (_, i) => ({
      _id: 'mc-' + pad(i + 1),
      targetId: 'ord-media',
      fileID: 'cloud://env/orders/' + TARGET + '/m/' + pad(i + 1) + '.jpg',
      cleanupPending: i === 0,
      status: i === 0 ? 'risky' : 'pass'
    }))
    const before = residualsOf(await residualScan(db, TARGET, {
      subjectId: prepared.subjectId,
      processedTargets: { orders: ['ord-media'], listings: [], masters: [] }
    }))
    expect(before).toEqual(expect.arrayContaining([
      expect.objectContaining({ collection: 'media_checks', field: 'fileID', via: 'host_linked', count: 1004 })
    ]))
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 40) {
      rounds += 1
      await runPhase(fx, { docBudget: 200, batchSize: 50 })
    }
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.media_checks[0].fileID).toContain(TARGET)
    expect(fx.media_checks.filter(row => !row.cleanupPending).every(row => row.fileID === '')).toBe(true)
    const left = residualsOf(await residualScan(db, TARGET, {
      subjectId: prepared.subjectId,
      processedTargets: fx.deletion_requests[0].processedTargets
    }))
    expect(left.filter(item => item.collection === 'media_checks')).toEqual([])
  }, 30000)

  test('他人商品上的 removedBy 改为伪名,config.adminOpenids 不作残留扫描', async () => {
    const fx = baseFx({
      users: [],
      listings: [{
        _id: 'lst-other',
        sellerOpenid: 'other-seller',
        removedBy: TARGET,
        removedReason: '违规',
        photos: []
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 20) {
      rounds += 1
      await runPhase(fx)
    }
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.listings[0]).toMatchObject({
      sellerOpenid: 'other-seller',
      removedBy: prepared.subjectId
    })
    const plan = residualScanPlan().map(item => item.collection + '.' + item.field)
    expect(plan).not.toContain('config.adminOpenids')
    expect(fx.config[0].adminOpenids).toEqual(['admin-1'])
  })

  test('pageBy(_id) 只把文档不存在当空页,权限/云错误向上抛', async () => {
    const fx = baseFx({ masters: [{ _id: TARGET, openid: TARGET }] })
    const db = fakeDb(fx)
    const missing = await pageBy(db, 'masters', '_id', 'no-such-master', null, 1)
    expect(missing.rows).toEqual([])
    global.__failGet = (name) => name === 'masters'
    await expect(pageBy(db, 'masters', '_id', TARGET, null, 1)).rejects.toThrow('db read failed')
    delete global.__failGet
  })

  test('via 命中宿主后预算为 0 时不再读 jobs', async () => {
    const fileID = 'cloud://env/orders/' + TARGET + '/held.jpg'
    const fx = baseFx({
      users: [],
      orders: [{ _id: 'ord-via-hold', userOpenid: TARGET, status: 'completed', photos: [] }],
      moderation_jobs: [{
        _id: 'job-via-hold',
        targetType: 'order',
        targetId: 'ord-via-hold',
        fileID,
        status: 'pass'
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.deletion_requests[0].status = 'pending_retry'
    fx.deletion_requests[0].cursor = {
      scanKey: 'moderation_jobs.host_linked',
      phase: 'via',
      kindIdx: 0,
      listIdx: 0,
      viaIdx: 0,
      ownerPass: 0,
      hostAfterId: null,
      currentHostId: null,
      jobAfterId: null
    }
    fx.deletion_requests[0].processedTargets = { orders: [], listings: [], masters: [] }
    await runPhase(fx, { docBudget: 6, batchSize: 1 })
    expect(fx.deletion_requests[0].status).toBe('pending_retry')
    expect(fx.deletion_requests[0].cursor.currentHostId).toBe('ord-via-hold')
    expect(fx.deletion_requests[0].cursor.currentHostIsSubject).toBe(false)
    assertPersistedTicketClean(fx.deletion_requests[0], TARGET)
    expect(fx.moderation_jobs[0].fileID).toBe(fileID)
  })

  test('media_checks.targetId===OPENID 计入残留并改为伪名', async () => {
    const fx = baseFx({
      users: [],
      media_checks: [{
        _id: 'mc-direct',
        targetId: TARGET,
        fileID: 'cloud://env/media/no-subject-token.jpg',
        status: 'pass'
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    const before = residualsOf(await residualScan(db, TARGET, {
      subjectId: prepared.subjectId,
      processedTargets: { orders: [], listings: [], masters: [] }
    }))
    expect(before).toEqual(expect.arrayContaining([
      expect.objectContaining({ collection: 'media_checks', field: 'fileID', via: 'host_linked', count: 1 })
    ]))
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 20) {
      rounds += 1
      await runPhase(fx)
    }
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.media_checks[0]).toMatchObject({
      targetId: prepared.subjectId,
      fileID: ''
    })
  })

  test('reserved 预算用尽停在当前行并续跑,不振荡重置身份游标', async () => {
    const photos = Array.from({ length: 12 }, (_, i) =>
      'cloud://env/orders/' + TARGET + '/p' + pad(i + 1) + '.jpg')
    const fx = baseFx({
      users: [],
      orders: [{
        _id: 'ord-resv12',
        userOpenid: TARGET,
        status: 'completed',
        photos
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.deletion_requests[0].status = 'pending_retry'
    fx.deletion_requests[0].cursor = { scanKey: 'orders.userOpenid', afterId: null }
    const scanKeys = []
    const reservedIdx = []
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 40) {
      rounds += 1
      const { res } = await runPhase(fx, { docBudget: 8, batchSize: 10 })
      const cursor = fx.deletion_requests[0].cursor || {}
      scanKeys.push(cursor.scanKey || '')
      if (cursor.pendingRowId && typeof cursor.reservedFileIdx === 'number') {
        reservedIdx.push(cursor.reservedFileIdx)
      }
      expect(res.budget.spent + res.budget.left).toBe(8)
      expect(scanKeys.filter(key => key === 'upload_logs.openid')).toHaveLength(0)
      expect(cursorHasRawFilePii(cursor)).toBe(false)
    }
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.orders[0].userOpenid).toBe(prepared.subjectId)
    expect(reservedIdx.length).toBeGreaterThan(0)
    for (let i = 1; i < reservedIdx.length; i += 1) {
      expect(reservedIdx[i]).toBeGreaterThanOrEqual(reservedIdx[i - 1])
    }
  })

  test('多行各 1 张图在紧预算下 reserved 续跑能收敛,不卡在 idx=0', async () => {
    const fx = baseFx({
      users: [],
      orders: Array.from({ length: 12 }, (_, i) => ({
        _id: 'ord-m' + pad(i + 1),
        userOpenid: TARGET,
        status: 'completed',
        photos: ['cloud://env/orders/' + TARGET + '/m' + pad(i + 1) + '.jpg']
      }))
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.deletion_requests[0].status = 'pending_retry'
    fx.deletion_requests[0].cursor = { scanKey: 'orders.userOpenid', afterId: null }
    const pauses = []
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 50) {
      rounds += 1
      const { res } = await runPhase(fx, { docBudget: 10, batchSize: 20 })
      const cursor = fx.deletion_requests[0].cursor || {}
      if (cursor.pendingRowId) {
        pauses.push(cursor.pendingRowId + ':' + (cursor.reservedFileIdx || 0))
      }
      expect(res.budget.spent + res.budget.left).toBe(10)
      expect(cursor.scanKey).not.toBe('upload_logs.openid')
      expect(cursorHasRawFilePii(cursor)).toBe(false)
      expect(cursor.pendingFiles).toBeFalsy()
      expect(cursor.reservedFiles).toBeFalsy()
    }
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(cursorHasRawFilePii(fx.deletion_requests[0].cursor)).toBe(false)
    expect(fx.orders.every(row => row.userOpenid === prepared.subjectId)).toBe(true)
    for (let i = 1; i < pauses.length; i += 1) {
      expect(pauses[i]).not.toBe(pauses[i - 1])
    }
  })

  test('cleanupPending 且 master._id===OPENID 时仍把 targetId 改为伪名', async () => {
    const reserved = 'cloud://env/masters/' + TARGET + '/risk.jpg'
    const fx = baseFx({
      users: [],
      masters: [{
        _id: TARGET,
        openid: TARGET,
        qualPhotos: [reserved],
        status: 'approved'
      }],
      media_checks: [{
        _id: 'mc-master-open',
        targetId: TARGET,
        fileID: reserved,
        cleanupPending: true,
        status: 'risky'
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 30) {
      rounds += 1
      await runPhase(fx)
    }
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.media_checks).toHaveLength(1)
    expect(fx.media_checks[0]).toMatchObject({
      targetId: prepared.subjectId,
      fileID: reserved,
      cleanupPending: true
    })
    const stillOpen = (await db.collection('media_checks').where({ targetId: TARGET }).get()).data
    expect(stillOpen).toEqual([])
  })

  test('docBudget 计入 escrow 与 users.count,spent+left 守恒', async () => {
    expect(DOC_BUDGET_CONTRACT.includes).toEqual(expect.arrayContaining([
      'resolveTarget/readEscrowRecord',
      'post-identity users.count'
    ]))
    const fx = baseFx({ users: [] })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    const { res } = await runPhase(fx, { docBudget: 30, batchSize: 20 })
    expect(res.budget.spent + res.budget.left).toBe(30)
    expect(res.budget.byKind.escrow).toBeGreaterThan(0)
    if (fx.deletion_requests[0].status === 'executed') {
      expect(res.budget.byKind['users-count']).toBeGreaterThan(0)
    }
  })

  test('矩阵声明 media fileID 子串匹配不是 PII 检测器', () => {
    const row = DELETION_MATRIX.find(item => item.collection === 'media_checks')
    expect(row.notes).toMatch(/子串/)
    expect(row.notes).toMatch(/不是 PII 检测器/)
  })

  test('空页推进也写回 summary/processedTargets,预算用尽不丢宿主名单', async () => {
    const fx = baseFx({
      users: [],
      orders: [{ _id: 'ord-keep', userOpenid: TARGET, status: 'completed', photos: [] }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.deletion_requests[0].status = 'pending_retry'
    fx.deletion_requests[0].cursor = { scanKey: 'orders.userOpenid', afterId: null }
    fx.deletion_requests[0].processedTargets = { orders: [], listings: [], masters: [] }
    await runPhase(fx, { docBudget: 6, batchSize: 10 })
    expect(fx.deletion_requests[0].status).toBe('pending_retry')
    expect(fx.deletion_requests[0].processedTargets.orders).toContain('ord-keep')
    expect(fx.deletion_requests[0].summary.ordersAnonymized).toBe(1)
  })

  test('residualScan 身份预算用尽时 continued,且不进入 host walk', async () => {
    const fx = baseFx({
      orders: [{ _id: 'ord-x', userOpenid: TARGET, status: 'completed', photos: [] }],
      moderation_jobs: [{
        _id: 'job-hidden',
        targetId: 'ord-x',
        fileID: 'cloud://env/orders/' + TARGET + '/hidden.jpg',
        status: 'pass'
      }]
    })
    const db = fakeDb(fx)
    const result = await residualScan(db, TARGET, {
      budgetState: { left: 1 },
      processedTargets: { orders: ['ord-x'], listings: [], masters: [] }
    })
    expect(result.continued).toBe(true)
    expect(result.cursor.phase).toBe('residual-identity')
    expect(result.residuals.some(item => item.via === 'host_linked')).toBe(false)
  })

  test('超过 1000 条属主订单时 blocker 相关投诉扫描受预算约束', async () => {
    const fx = baseFx({
      users: [],
      orders: Array.from({ length: 1005 }, (_, i) => ({
        _id: 'blk' + pad(i + 1),
        userOpenid: TARGET,
        status: 'completed',
        photos: []
      }))
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    const first = await runPhase(fx, { docBudget: 6, batchSize: 10 })
    expect(first.res.counters.deletionExecuted).toBe(0)
    expect(fx.deletion_requests[0].status).toBe('pending_retry')
    expect(fx.deletion_requests[0].cursor.scanKey).toBe('blockers')
    expect(fx.orders.filter(row => row.userOpenid === TARGET)).toHaveLength(1005)
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 40) {
      rounds += 1
      await runPhase(fx, { docBudget: 200, batchSize: 50 })
    }
    expect(fx.deletion_requests[0].status).toBe('executed')
  }, 30000)

  test('config 读失败不是文档缺失时阻断删除,不把管理员名单当成空', async () => {
    const fx = baseFx({ users: [] })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    global.__failGet = (name) => name === 'config'
    try {
      const { res } = await runPhase(fx)
      expect(res.counters.deletionPhaseFailed).toBe(1)
      expect(fx.deletion_requests[0].status).not.toBe('executed')
    } finally {
      delete global.__failGet
    }
  })
})

describe('可恢复游标不含原始 OPENID/fileID', () => {
  test('writeCursorId 对 7 个已知字段 round-trip,未知字段忽略', () => {
    const fields = Object.keys(CURSOR_ID_FLAGS)
    expect(fields).toEqual([
      'currentHostId', 'hostAfterId', 'afterId', 'pendingRowId',
      'blockerAfterId', 'jobAfterId', 'mediaAfterId'
    ])
    fields.forEach(field => {
      const flag = CURSOR_ID_FLAGS[field]
      const cursor = {}
      writeCursorId(cursor, field, '$subject', TARGET)
      expect(cursor[field]).toBe('$subject')
      expect(cursor[flag]).toBe(false)
      expect(readCursorId(cursor, field, TARGET)).toBe('$subject')
      expect(exactStringHits(cursor, [TARGET])).toEqual([])

      writeCursorId(cursor, field, TARGET, TARGET)
      expect(cursor[field]).toBe(null)
      expect(cursor[flag]).toBe(true)
      expect(readCursorId(cursor, field, TARGET)).toBe(TARGET)
      expect(exactStringHits(cursor, [TARGET])).toEqual([])

      clearCursorId(cursor, field)
      expect(cursor[field]).toBe(null)
      expect(cursor[flag]).toBe(false)
      expect(readCursorId(cursor, field, TARGET)).toBe(null)
    })
    const stray = { keep: 'ok' }
    writeCursorId(stray, 'notACursorField', TARGET, TARGET)
    readCursorId(stray, 'notACursorField', TARGET)
    clearCursorId(stray, 'notACursorField')
    expect(stray).toEqual({ keep: 'ok' })
    expect(Object.prototype.hasOwnProperty.call(stray, 'undefined')).toBe(false)

    expect(writeCursorId(null, 'afterId', TARGET, TARGET)).toBe(null)
    expect(readCursorId(null, 'afterId', TARGET)).toBe(null)
    expect(clearCursorId(null, 'afterId')).toBeUndefined()
    const nullable = {}
    writeCursorId(nullable, 'afterId', null, TARGET)
    expect(nullable).toEqual({ afterId: null, afterIsSubject: false })
  })

  test('master._id===OPENID 时 reserved 暂停只写 pendingRowIsSubject,重跑收敛', async () => {
    const photos = Array.from({ length: 12 }, (_, i) =>
      'cloud://env/masters/' + TARGET + '/q' + pad(i + 1) + '.jpg')
    const fx = baseFx({
      users: [],
      masters: [{
        _id: TARGET,
        openid: TARGET,
        qualPhotos: photos,
        orphanQualPhotos: [],
        avatarPhoto: ''
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.deletion_requests[0].status = 'pending_retry'
    fx.deletion_requests[0].cursor = { scanKey: 'masters.openid', afterId: null }
    const paused = []
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 40) {
      rounds += 1
      await runPhase(fx, { docBudget: 8, batchSize: 10 })
      const ticket = fx.deletion_requests[0]
      const cursor = ticket.cursor || {}
      assertPersistedTicketClean(ticket, TARGET, photos)
      expect(cursor.pendingFiles).toBeFalsy()
      expect(cursor.reservedFiles).toBeFalsy()
      if (cursor.pendingRowIsSubject || cursor.pendingRowId) {
        paused.push({
          pendingRowId: cursor.pendingRowId || null,
          pendingRowIsSubject: !!cursor.pendingRowIsSubject,
          reservedFileIdx: cursor.reservedFileIdx || 0
        })
        expect(cursor.pendingRowId).toBeFalsy()
        expect(cursor.pendingRowIsSubject).toBe(true)
        expect(Array.isArray(cursor.reservedIndexes)).toBe(true)
        cursor.reservedIndexes.forEach(idx => expect(typeof idx).toBe('number'))
      }
      const masters = (ticket.processedTargets && ticket.processedTargets.masters) || []
      expect(masters).not.toContain(TARGET)
    }
    expect(paused.length).toBeGreaterThan(0)
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.masters).toHaveLength(0)
    assertPersistedTicketClean(fx.deletion_requests[0], TARGET, photos)
  })

  test('master 文档 ID 不等于 OPENID 时 processedTargets 只记 _id,预算暂停可续跑', async () => {
    const MASTER_ID = 'master-doc-pause'
    const photos = Array.from({ length: 12 }, (_, i) =>
      'cloud://env/masters/' + TARGET + '/p' + pad(i + 1) + '.jpg')
    const jobFile = 'cloud://env/masters/' + TARGET + '/host.jpg'
    const fx = baseFx({
      users: [],
      masters: [{
        _id: MASTER_ID,
        openid: TARGET,
        qualPhotos: photos,
        status: 'approved'
      }],
      moderation_jobs: [{
        _id: 'job-mst-pause',
        targetType: 'master_qualification',
        targetId: MASTER_ID,
        fileID: jobFile,
        status: 'pass'
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.deletion_requests[0].status = 'pending_retry'
    fx.deletion_requests[0].cursor = { scanKey: 'masters.openid', afterId: null }
    let sawReserved = false
    let sawProcessed = false
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 40) {
      rounds += 1
      await runPhase(fx, { docBudget: 8, batchSize: 10 })
      const ticket = fx.deletion_requests[0]
      const cursor = ticket.cursor || {}
      assertPersistedTicketClean(ticket, TARGET, photos.concat([jobFile]))
      if (cursor.pendingRowId || cursor.pendingRowIsSubject) {
        sawReserved = true
        expect(cursor.pendingRowIsSubject).toBe(false)
        expect(cursor.pendingRowId).toBe(MASTER_ID)
      }
      const masters = (ticket.processedTargets && ticket.processedTargets.masters) || []
      expect(masters).not.toContain(TARGET)
      if (masters.indexOf(MASTER_ID) >= 0) sawProcessed = true
    }
    expect(sawReserved).toBe(true)
    expect(sawProcessed).toBe(true)
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.masters).toHaveLength(0)
    expect(fx.moderation_jobs[0]).toMatchObject({ targetId: MASTER_ID, fileID: '' })
    expect(fx.deletion_requests[0].processedTargets.masters).toEqual([MASTER_ID])
    assertPersistedTicketClean(fx.deletion_requests[0], TARGET, photos.concat([jobFile]))
  })

  test('host self 低预算暂停写 currentHostIsSubject,不含原始 OPENID', async () => {
    const fileID = 'cloud://env/media/' + TARGET + '/self.jpg'
    const fx = baseFx({
      users: [],
      moderation_jobs: [{
        _id: 'job-self-pause',
        targetType: 'master_qualification',
        targetId: TARGET,
        fileID,
        status: 'pass'
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.deletion_requests[0].status = 'pending_retry'
    fx.deletion_requests[0].cursor = {
      scanKey: HOST_LINKED_SCAN_PLAN[0].key,
      phase: 'via',
      kindIdx: 0,
      listIdx: 0,
      viaIdx: 0,
      ownerPass: 0,
      hostAfterId: null,
      currentHostId: null
    }
    fx.deletion_requests[0].processedTargets = { orders: [], listings: [], masters: [] }
    let sawSelf = false
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 20) {
      rounds += 1
      await runPhase(fx, { docBudget: rounds === 1 ? 16 : 30, batchSize: 10 })
      const ticket = fx.deletion_requests[0]
      assertPersistedTicketClean(ticket, TARGET)
      if (ticket.cursor && ticket.cursor.phase === 'self') {
        sawSelf = true
        expect(ticket.cursor.currentHostIsSubject).toBe(true)
        expect(ticket.cursor.currentHostId).toBeFalsy()
      }
    }
    expect(sawSelf).toBe(true)
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.moderation_jobs[0]).toMatchObject({
      targetId: prepared.subjectId,
      fileID: ''
    })
  })

  test('via 命中 master._id===OPENID 时暂停不把 OPENID 写入 currentHostId', async () => {
    const fileID = 'cloud://env/masters/' + TARGET + '/via.jpg'
    const fx = baseFx({
      users: [],
      masters: [{ _id: TARGET, openid: TARGET, qualPhotos: [], avatarPhoto: '' }],
      moderation_jobs: [{
        _id: 'job-via-master',
        targetType: 'master_qualification',
        targetId: TARGET,
        fileID,
        status: 'pass'
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.deletion_requests[0].status = 'pending_retry'
    fx.deletion_requests[0].cursor = {
      scanKey: HOST_LINKED_SCAN_PLAN[0].key,
      phase: 'via',
      kindIdx: 0,
      listIdx: 0,
      viaIdx: 3,
      ownerPass: 0,
      hostAfterId: null,
      currentHostId: null
    }
    fx.deletion_requests[0].processedTargets = { orders: [], listings: [], masters: [] }
    await runPhase(fx, { docBudget: 6, batchSize: 10 })
    const mid = fx.deletion_requests[0]
    expect(mid.status).toBe('pending_retry')
    assertPersistedTicketClean(mid, TARGET)
    if (mid.cursor.currentHostIsSubject) {
      expect(mid.cursor.currentHostId).toBeFalsy()
    }
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 20) {
      rounds += 1
      await runPhase(fx, { docBudget: 30, batchSize: 20 })
      assertPersistedTicketClean(fx.deletion_requests[0], TARGET)
    }
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.moderation_jobs[0]).toMatchObject({
      targetId: prepared.subjectId,
      fileID: ''
    })
  })

  test('residual self 暂停游标不含原始 OPENID,续跑仍收敛', async () => {
    const fileID = 'cloud://env/media/' + TARGET + '/residual.jpg'
    const fx = baseFx({
      users: [],
      moderation_jobs: Array.from({ length: 8 }, (_, i) => ({
        _id: 'job-res-' + pad(i + 1),
        targetType: 'master_qualification',
        targetId: TARGET,
        fileID: 'cloud://env/media/' + TARGET + '/r' + pad(i + 1) + '.jpg',
        status: 'pass'
      }))
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.deletion_requests[0].status = 'pending_retry'
    fx.deletion_requests[0].cursor = {
      scanKey: HOST_LINKED_SCAN_PLAN[0].key,
      phase: 'residual-via',
      kindIdx: 0,
      listIdx: 0,
      viaIdx: 0,
      ownerPass: 0,
      hostAfterId: null,
      currentHostId: null,
      residualCount: 0,
      residualMediaCount: 0
    }
    fx.deletion_requests[0].processedTargets = { orders: [], listings: [], masters: [] }
    await runPhase(fx, { docBudget: 16, batchSize: 2 })
    const mid = fx.deletion_requests[0]
    expect(mid.status).toBe('pending_retry')
    expect(String(mid.cursor.phase || '').indexOf('residual')).toBe(0)
    assertPersistedTicketClean(mid, TARGET)
    if (mid.cursor.phase === 'residual-self') {
      expect(mid.cursor.currentHostIsSubject).toBe(true)
      expect(mid.cursor.currentHostId).toBeFalsy()
    }
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 20) {
      rounds += 1
      await runPhase(fx, { docBudget: 30, batchSize: 20 })
      assertPersistedTicketClean(fx.deletion_requests[0], TARGET)
    }
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fileID).toContain(TARGET)
  })

  test('字面 $subject 宿主 ID 不会被解成 OPENID,host 任务仍能解绑', async () => {
    const collide = '$subject'
    const fileID = 'cloud://env/listings/' + TARGET + '/collide.jpg'
    const fx = baseFx({
      users: [],
      listings: [{ _id: collide, sellerOpenid: TARGET, photos: [] }],
      moderation_jobs: [{
        _id: 'job-collide',
        targetType: 'listing',
        targetId: collide,
        fileID,
        status: 'pass'
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.deletion_requests[0].status = 'pending_retry'
    fx.deletion_requests[0].cursor = { scanKey: 'listings.sellerOpenid', afterId: null }
    let sawCollideHost = false
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 30) {
      rounds += 1
      await runPhase(fx, { docBudget: 8, batchSize: 10 })
      const ticket = fx.deletion_requests[0]
      assertPersistedTicketClean(ticket, TARGET)
      const cursor = ticket.cursor || {}
      if (cursor.currentHostId === collide) {
        sawCollideHost = true
        expect(cursor.currentHostIsSubject).toBe(false)
      }
      const listings = (ticket.processedTargets && ticket.processedTargets.listings) || []
      expect(listings).not.toContain(TARGET)
    }
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.listings).toHaveLength(0)
    expect(fx.deletion_requests[0].processedTargets.listings).toEqual([collide])
    expect(fx.moderation_jobs[0]).toMatchObject({ targetId: collide, fileID: '' })
    expect(sawCollideHost || fx.moderation_jobs[0].fileID === '').toBe(true)
    assertPersistedTicketClean(fx.deletion_requests[0], TARGET, [fileID])
  })

  test('job._id===OPENID 时 jobAfterId 写 jobAfterIsSubject,续跑不丢后续任务', async () => {
    const files = [
      'cloud://env/orders/' + TARGET + '/j0.jpg',
      'cloud://env/orders/' + TARGET + '/j1.jpg',
      'cloud://env/orders/' + TARGET + '/j2.jpg',
      'cloud://env/orders/' + TARGET + '/j3.jpg'
    ]
    const fx = baseFx({
      users: [],
      orders: [{ _id: 'ord-job-after', userOpenid: TARGET, status: 'completed', photos: [] }],
      moderation_jobs: [
        { _id: TARGET, targetType: 'order', targetId: 'ord-job-after', fileID: files[0], status: 'pass' },
        { _id: 'zzz-job-a', targetType: 'order', targetId: 'ord-job-after', fileID: files[1], status: 'pass' },
        { _id: 'zzz-job-b', targetType: 'order', targetId: 'ord-job-after', fileID: files[2], status: 'pass' },
        { _id: 'zzz-job-c', targetType: 'order', targetId: 'ord-job-after', fileID: files[3], status: 'pass' }
      ]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.deletion_requests[0].status = 'pending_retry'
    fx.deletion_requests[0].processedTargets = { orders: ['ord-job-after'], listings: [], masters: [] }
    fx.deletion_requests[0].cursor = {
      scanKey: HOST_LINKED_SCAN_PLAN[0].key,
      phase: 'processed',
      kindIdx: 0,
      listIdx: 0,
      viaIdx: 0,
      ownerPass: 0,
      currentHostId: null,
      hostAfterId: null
    }
    await runPhase(fx, { docBudget: 6, batchSize: 1 })
    const mid = fx.deletion_requests[0]
    expect(mid.status).toBe('pending_retry')
    assertPersistedTicketClean(mid, TARGET, files)
    expect(mid.cursor.jobAfterIsSubject).toBe(true)
    expect(mid.cursor.jobAfterId).toBeFalsy()
    expect(fx.moderation_jobs.find(row => row._id === TARGET).fileID).toBe('')
    expect(fx.moderation_jobs.filter(row => row.fileID === '').length).toBeLessThan(4)
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 20) {
      rounds += 1
      await runPhase(fx, { docBudget: 20, batchSize: 10 })
      assertPersistedTicketClean(fx.deletion_requests[0], TARGET, files)
    }
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.moderation_jobs.every(row => row.fileID === '')).toBe(true)
  })

  test('media._id===OPENID 时 mediaAfterId 写 mediaAfterIsSubject,续跑仍收敛', async () => {
    const files = [
      'cloud://env/orders/' + TARGET + '/m0.jpg',
      'cloud://env/orders/' + TARGET + '/m1.jpg',
      'cloud://env/orders/' + TARGET + '/m2.jpg',
      'cloud://env/orders/' + TARGET + '/m3.jpg'
    ]
    const fx = baseFx({
      users: [],
      orders: [{ _id: 'ord-media-after', userOpenid: TARGET, status: 'completed', photos: [] }],
      media_checks: [
        { _id: TARGET, targetId: 'ord-media-after', fileID: files[0], status: 'pass' },
        { _id: 'zzz-mc-a', targetId: 'ord-media-after', fileID: files[1], status: 'pass' },
        { _id: 'zzz-mc-b', targetId: 'ord-media-after', fileID: files[2], status: 'pass' },
        { _id: 'zzz-mc-c', targetId: 'ord-media-after', fileID: files[3], status: 'pass' }
      ]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.deletion_requests[0].status = 'pending_retry'
    fx.deletion_requests[0].processedTargets = { orders: ['ord-media-after'], listings: [], masters: [] }
    fx.deletion_requests[0].cursor = {
      scanKey: HOST_LINKED_SCAN_PLAN[0].key,
      phase: 'processed',
      currentHostId: 'ord-media-after',
      currentHostIsSubject: false,
      hostPart: 'media',
      jobAfterId: null,
      mediaAfterId: null
    }
    await runPhase(fx, { docBudget: 6, batchSize: 1 })
    const mid = fx.deletion_requests[0]
    expect(mid.status).toBe('pending_retry')
    assertPersistedTicketClean(mid, TARGET, files)
    expect(mid.cursor.mediaAfterIsSubject).toBe(true)
    expect(mid.cursor.mediaAfterId).toBeFalsy()
    expect(fx.media_checks.find(row => row._id === TARGET).fileID).toBe('')
    expect(fx.media_checks.filter(row => row.fileID === '').length).toBeLessThan(4)
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 20) {
      rounds += 1
      await runPhase(fx, { docBudget: 20, batchSize: 10 })
      assertPersistedTicketClean(fx.deletion_requests[0], TARGET, files)
    }
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.media_checks.every(row => row.fileID === '')).toBe(true)
  })

  test('job._id 字面 $subject 作为普通 afterId 保留,不会解成 OPENID', async () => {
    const collide = '$subject'
    const files = [
      'cloud://env/orders/' + TARGET + '/s0.jpg',
      'cloud://env/orders/' + TARGET + '/s1.jpg'
    ]
    const fx = baseFx({
      users: [],
      orders: [{ _id: 'ord-dollar', userOpenid: TARGET, status: 'completed', photos: [] }],
      moderation_jobs: [
        { _id: collide, targetType: 'order', targetId: 'ord-dollar', fileID: files[0], status: 'pass' },
        { _id: 'zzz-after-dollar', targetType: 'order', targetId: 'ord-dollar', fileID: files[1], status: 'pass' }
      ]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.deletion_requests[0].status = 'pending_retry'
    fx.deletion_requests[0].processedTargets = { orders: ['ord-dollar'], listings: [], masters: [] }
    fx.deletion_requests[0].cursor = {
      scanKey: HOST_LINKED_SCAN_PLAN[0].key,
      phase: 'processed',
      kindIdx: 0,
      listIdx: 0,
      currentHostId: null
    }
    await runPhase(fx, { docBudget: 6, batchSize: 1 })
    const mid = fx.deletion_requests[0]
    expect(mid.status).toBe('pending_retry')
    assertPersistedTicketClean(mid, TARGET, files)
    expect(mid.cursor.jobAfterId).toBe(collide)
    expect(mid.cursor.jobAfterIsSubject).toBe(false)
    expect(readCursorId(mid.cursor, 'jobAfterId', TARGET)).toBe(collide)
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 20) {
      rounds += 1
      await runPhase(fx, { docBudget: 20, batchSize: 10 })
      assertPersistedTicketClean(fx.deletion_requests[0], TARGET, files)
    }
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.moderation_jobs.every(row => row.fileID === '')).toBe(true)
  })

  test('零预算 escrow 暂停不读 key_escrow,无 legacy 时剥离 recoverable IDs', async () => {
    const dirtyFiles = [
      'cloud://env/masters/' + TARGET + '/dirty-a.jpg',
      'cloud://env/masters/' + TARGET + '/dirty-b.jpg'
    ]
    const fx = baseFx({ users: [] })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.deletion_requests[0].openid = ''
    fx.deletion_requests[0].status = 'pending_retry'
    fx.deletion_requests[0].processedTargets = {
      orders: [TARGET],
      listings: [],
      masters: [TARGET, 'master-keep']
    }
    fx.deletion_requests[0].cursor = {
      scanKey: 'masters.openid',
      currentHostId: TARGET,
      jobAfterId: TARGET,
      mediaAfterId: TARGET,
      pendingRowId: TARGET,
      afterId: TARGET,
      pendingFiles: [dirtyFiles[0]],
      reservedFiles: [dirtyFiles[1]]
    }
    const { res } = await runPhase(fx, { docBudget: 0, batchSize: 10 })
    expect(res.counters.deletionRetry).toBe(1)
    expect(res.budget.spent).toBe(0)
    expect(res.budget.byKind.escrow || 0).toBe(0)
    const ticket = fx.deletion_requests[0]
    expect(ticket.status).toBe('pending_retry')
    assertPersistedTicketClean(ticket, TARGET, dirtyFiles)
    expect(ticket.cursor.pendingFiles).toBeFalsy()
    expect(ticket.cursor.reservedFiles).toBeFalsy()
    expect(ticket.cursor.currentHostId).toBeFalsy()
    expect(ticket.cursor.jobAfterId).toBeFalsy()
    expect(ticket.cursor.pendingRowId).toBeFalsy()
    expect(ticket.cursor.currentHostIsSubject).toBe(false)
    expect(ticket.processedTargets).toEqual({ orders: [], listings: [], masters: [] })
  })

  test('零预算且有 legacy openid 时按 legacy 消毒,仍不读 escrow', async () => {
    const dirtyFiles = ['cloud://env/masters/' + TARGET + '/legacy.jpg']
    const fx = baseFx({ users: [] })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.deletion_requests[0].openid = TARGET
    fx.deletion_requests[0].status = 'pending_retry'
    fx.deletion_requests[0].processedTargets = {
      orders: [null, '', TARGET, 'order-keep', 'order-keep'],
      masters: [TARGET, 'master-keep']
    }
    fx.deletion_requests[0].cursor = {
      scanKey: 'masters.openid',
      currentHostId: TARGET,
      jobAfterId: TARGET,
      pendingFiles: dirtyFiles,
      reservedFiles: dirtyFiles.slice(),
      reservedIndexes: [0, 'not-an-index', null]
    }
    const { res } = await runPhase(fx, { docBudget: 0, batchSize: 10 })
    expect(res.budget.spent).toBe(0)
    expect(res.budget.byKind.escrow || 0).toBe(0)
    const ticket = fx.deletion_requests[0]
    expect(ticket.status).toBe('pending_retry')
    assertPersistedTicketClean(ticket, TARGET, dirtyFiles)
    expect(ticket.cursor.currentHostIsSubject).toBe(true)
    expect(ticket.cursor.jobAfterIsSubject).toBe(true)
    expect(ticket.cursor.pendingFiles).toBeFalsy()
    expect(ticket.cursor.reservedIndexes).toEqual([0])
    expect(ticket.processedTargets.masters).toEqual(['master-keep'])
    expect(ticket.processedTargets.orders).toEqual(['order-keep'])
    expect(ticket.processedTargets.listings).toEqual([])
  })

  test('SUBJECT_UNRESOLVED 重试不回写脏 recoverable IDs', async () => {
    const dirtyFiles = [
      'cloud://env/orders/' + TARGET + '/u0.jpg',
      'cloud://env/orders/' + TARGET + '/u1.jpg'
    ]
    const fx = baseFx({
      users: [],
      deletion_requests: [{
        _id: TICKET,
        subjectId: null,
        openid: '',
        status: 'pending_retry',
        createdAt: new Date(),
        cursor: {
          scanKey: 'orders.userOpenid',
          currentHostId: TARGET,
          jobAfterId: TARGET,
          pendingRowId: TARGET,
          pendingFiles: dirtyFiles,
          reservedFiles: dirtyFiles.slice()
        },
        processedTargets: { orders: [TARGET], listings: [], masters: [TARGET] },
        progress: { batchSeq: 0 }
      }]
    })
    await runPhase(fx, { docBudget: 20, batchSize: 10 })
    const ticket = fx.deletion_requests[0]
    expect(ticket.status).toBe('pending_retry')
    expect(ticket.lastError).toBe('SUBJECT_UNRESOLVED')
    assertPersistedTicketClean(ticket, TARGET, dirtyFiles)
    expect(ticket.cursor.pendingFiles).toBeFalsy()
    expect(ticket.cursor.reservedFiles).toBeFalsy()
    expect(ticket.cursor.currentHostId).toBeFalsy()
    expect(ticket.cursor.jobAfterId).toBeFalsy()
    expect(ticket.cursor.pendingRowId).toBeFalsy()
    expect(ticket.processedTargets).toEqual({ orders: [], listings: [], masters: [] })
  })
})

describe('覆盖恢复与边界契约', () => {
  describe('processTicket lease/version fencing', () => {
    function directDeps(db) {
      return {
        db,
        now: new Date('2026-08-22T00:00:00Z'),
        deleteFilesStrict: async () => {},
        log: { info() {}, warn() {}, error() {} },
        options: { batchSize: 10, ticketLimit: 1, docBudget: 20, leaseMs: 60 * 1000 }
      }
    }

    function budget(left = 20) {
      return { left, spent: 0, byKind: {} }
    }

    test('stale v3 invocation 不覆盖 executed v4 工单的新 lease/summary/execution', async () => {
      const current = {
        _id: TICKET,
        openid: '',
        subjectId: 'sub-current',
        status: 'executed',
        policyVersion: MATRIX_VERSION,
        leaseOwner: 'new-worker',
        leaseToken: 'lease-new',
        leaseExpiresAt: new Date('2026-08-22T00:05:00Z'),
        cursor: { scanKey: null, afterId: null },
        failedOps: [],
        nextRetryAt: new Date('2026-08-22T00:10:00Z'),
        summary: { policyVersion: MATRIX_VERSION, source: 'v4-summary' },
        execution: { policyVersion: MATRIX_VERSION, source: 'v4-execution' }
      }
      const fx = baseFx({ users: [], deletion_requests: [current] })
      const before = structuredClone(fx.deletion_requests[0])
      const stale = Object.assign({}, structuredClone(current), {
        openid: TARGET,
        status: 'running',
        policyVersion: 3,
        leaseOwner: 'old-worker',
        leaseToken: 'lease-old',
        summary: { policyVersion: 3, source: 'v3-summary' },
        execution: { policyVersion: 3, source: 'v3-execution' }
      })

      const result = await processTicket(directDeps(fakeDb(fx)), stale, budget())

      expect(result).toMatchObject({ lostLease: true, staleInvocation: true })
      expect(fx.deletion_requests[0]).toEqual(before)
      expect(fx.audit_ledger).toEqual([])
    })

    test('同版本旧 lease 不能与新 lease 竞争持久化', async () => {
      const current = {
        _id: TICKET,
        openid: TARGET,
        status: 'running',
        policyVersion: MATRIX_VERSION,
        leaseOwner: 'old-worker',
        leaseToken: 'lease-old',
        leaseExpiresAt: new Date('2026-08-22T00:05:00Z'),
        cursor: { scanKey: null, afterId: null },
        summary: { source: 'old-lease' },
        execution: { source: 'old-execution' }
      }
      const fx = baseFx({ users: [], deletion_requests: [current] })
      const stale = structuredClone(current)
      let persistAttempts = 0
      let expected
      global.__forceUpdateMiss = (name, filter) => {
        if (name !== 'deletion_requests' || filter.leaseToken !== 'lease-old') return false
        persistAttempts += 1
        if (persistAttempts !== 2) return false
        Object.assign(fx.deletion_requests[0], {
          leaseOwner: 'new-worker',
          leaseToken: 'lease-new',
          leaseExpiresAt: new Date('2026-08-22T00:06:00Z'),
          cursor: { scanKey: 'new-worker', afterId: 'new-cursor' },
          summary: { source: 'new-lease' },
          execution: { source: 'new-execution' }
        })
        expected = structuredClone(fx.deletion_requests[0])
        return true
      }

      let result
      try {
        result = await processTicket(directDeps(fakeDb(fx)), stale, budget())
      } finally {
        delete global.__forceUpdateMiss
      }

      expect(persistAttempts).toBe(2)
      expect(result).toMatchObject({ lostLease: true, staleInvocation: true })
      expect(fx.deletion_requests[0]).toEqual(expected)
    })

    test('当前 v4 lease 可以合法持久化 retry 并释放自己的 token', async () => {
      const current = {
        _id: TICKET,
        openid: TARGET,
        status: 'running',
        policyVersion: MATRIX_VERSION,
        leaseOwner: 'current-worker',
        leaseToken: 'lease-current',
        leaseExpiresAt: new Date('2026-08-22T00:05:00Z'),
        cursor: { scanKey: null, afterId: null },
        summary: { source: 'current-lease' },
        processedTargets: { orders: [], listings: [], masters: [] }
      }
      const fx = baseFx({ users: [], deletion_requests: [current] })

      const result = await processTicket(directDeps(fakeDb(fx)), structuredClone(current), budget(0))

      expect(result).toMatchObject({ status: 'pending_retry', continued: true, blockersScan: true })
      expect(fx.deletion_requests[0]).toMatchObject({
        status: 'pending_retry',
        policyVersion: MATRIX_VERSION,
        leaseToken: '',
        leaseExpiresAt: new Date(0),
        summary: { source: 'current-lease' }
      })
      expect(fx.deletion_requests[0].cursor).toMatchObject({ phase: 'blockers', scanKey: 'blockers' })
    })
  })

  test('处置矩阵逐类执行 upload/contact/master-order/complaint/member/audit actor,cleanupPending 文件保留', async () => {
    const ordinaryUpload = 'cloud://env/uploads/' + TARGET + '/ordinary.jpg'
    const mediaReserved = 'cloud://env/uploads/' + TARGET + '/media-reserved.jpg'
    const jobReserved = 'cloud://env/uploads/' + TARGET + '/job-reserved.jpg'
    const completedUpload = 'cloud://env/uploads/' + TARGET + '/completed.jpg'
    const fx = baseFx({
      upload_logs: [{
        _id: 'up-pending',
        openid: TARGET,
        status: 'pending',
        fileIDs: [ordinaryUpload, mediaReserved, jobReserved]
      }, {
        _id: 'up-pending-duplicate',
        openid: TARGET,
        status: 'pending',
        fileIDs: [ordinaryUpload]
      }, {
        _id: 'up-completed',
        openid: TARGET,
        status: 'completed',
        fileIDs: [completedUpload]
      }],
      listings: [{
        _id: 'listing-removed-by',
        sellerOpenid: 'other-seller',
        removedBy: TARGET,
        photos: []
      }],
      contact_logs: [{ _id: 'contact-owned', viewerOpenid: TARGET, viewedMasterId: 'master-other' }],
      orders: [{
        _id: 'order-master-owned',
        userOpenid: 'other-user',
        masterOpenid: TARGET,
        masterName: '待清理师傅',
        masterPhone: '13800138000',
        status: 'completed',
        photos: []
      }],
      reviews: [{
        _id: 'review-both-roles',
        userOpenid: TARGET,
        masterOpenid: TARGET,
        content: '依法保留文本'
      }],
      complaints: [{
        _id: 'complaint-closed',
        orderId: 'old-order',
        fromOpenid: TARGET,
        status: 'closed',
        content: '依法保留投诉'
      }],
      member_logs: [{
        _id: 'member-both-roles',
        masterId: TARGET,
        masterName: '待清理姓名',
        operator: TARGET,
        amountFen: 100
      }],
      media_checks: [{
        _id: 'cleanup-media-reservation',
        targetId: 'unrelated-media-host',
        fileID: mediaReserved,
        cleanupPending: true,
        status: 'risky'
      }],
      moderation_jobs: [{
        _id: 'cleanup-job-reservation',
        targetId: 'unrelated-job-host',
        fileID: jobReserved,
        cleanupPending: true,
        status: 'risky'
      }],
      moderation_reviews: [{
        _id: 'moderation-review-both-roles',
        operator: TARGET,
        targetId: TARGET,
        reason: '依法保留决定'
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.deletion_requests.push({
      _id: 'del_history0000000000000000000001',
      subjectId: prepared.subjectId,
      openid: TARGET,
      operator: TARGET,
      lastRunBy: TARGET,
      execution: { operator: TARGET },
      status: 'executed',
      createdAt: new Date()
    })

    const { deleted } = await runPhase(fx, { docBudget: 500, batchSize: 50 })

    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.upload_logs).toEqual([])
    expect(deleted).toContain(ordinaryUpload)
    expect(deleted.filter(file => file === ordinaryUpload)).toHaveLength(1)
    expect(deleted).not.toContain(mediaReserved)
    expect(deleted).not.toContain(jobReserved)
    expect(deleted).not.toContain(completedUpload)
    expect(fx.contact_logs).toEqual([])
    expect(fx.orders[0]).toMatchObject({
      masterOpenid: prepared.subjectId,
      masterName: '',
      masterPhone: ''
    })
    expect(fx.reviews[0]).toMatchObject({
      userOpenid: prepared.subjectId,
      masterOpenid: prepared.subjectId,
      content: '依法保留文本'
    })
    expect(fx.complaints[0]).toMatchObject({
      fromOpenid: prepared.subjectId,
      content: '依法保留投诉'
    })
    expect(fx.member_logs[0]).toMatchObject({
      masterId: prepared.subjectId,
      masterName: '',
      operator: prepared.subjectId
    })
    expect(fx.moderation_reviews[0]).toMatchObject({
      operator: prepared.subjectId,
      targetId: prepared.subjectId,
      reason: '依法保留决定'
    })
    expect(fx.listings[0].removedBy).toBe(prepared.subjectId)
    expect(fx.media_checks[0]).toMatchObject({ fileID: mediaReserved, cleanupPending: true })
    expect(fx.moderation_jobs[0]).toMatchObject({ fileID: jobReserved, cleanupPending: true })
    expect(fx.deletion_requests[1]).toMatchObject({
      openid: '',
      operator: prepared.subjectId,
      lastRunBy: prepared.subjectId,
      execution: { operator: prepared.subjectId }
    })
    assertPersistedTicketClean(fx.deletion_requests[0], TARGET, [ordinaryUpload, mediaReserved, jobReserved, completedUpload])
  })

  test('blocker 分页把 OPENID afterId 写成 typed marker,续跑从原值之后继续', async () => {
    const beforeTarget = Array.from({ length: 99 }, (_, i) => ({
      _id: 'a-blocker-' + pad(i),
      userOpenid: TARGET,
      status: 'completed',
      photos: []
    }))
    const fx = baseFx({
      users: [],
      orders: beforeTarget.concat([
        { _id: TARGET, userOpenid: TARGET, status: 'completed', photos: [] },
        { _id: 'z-blocker-last', userOpenid: TARGET, status: 'completed', photos: [] }
      ])
    })
    const db = fakeDb(fx)
    const paused = await findBlockers(db, TARGET, { cursor: {} }, { left: 10, spent: 0, byKind: {} })

    expect(paused.continued).toBe(true)
    expect(paused.cursor).toMatchObject({
      phase: 'blockers',
      blockerStep: 'related',
      blockerFieldIdx: 0,
      blockerAfterId: null,
      blockerAfterIsSubject: true
    })
    expect(exactStringHits(paused.cursor, [TARGET])).toEqual([])

    const resumed = await findBlockers(
      db,
      TARGET,
      { cursor: paused.cursor },
      { left: 20, spent: 0, byKind: {} }
    )
    expect(resumed).toMatchObject({ continued: false, blockers: [], reasons: [] })
  })

  test('blocker 每个读预算边界都暂停,越过 blocker gate 后零预算不倒退游标', async () => {
    const fx = baseFx({ users: [], orders: [], complaints: [] })
    const db = fakeDb(fx)
    const integerCases = [
      [0, 'admin'],
      [1, 'userActive'],
      [2, 'masterActive'],
      [3, 'ownOpen']
    ]
    for (const [left, step] of integerCases) {
      const state = { left, spent: 0, byKind: {} }
      const result = await findBlockers(db, TARGET, { cursor: {} }, state)
      expect(result).toMatchObject({ continued: true, cursor: { blockerStep: step } })
      expect(state.left).toBe(0)
    }

    const fractionalCases = [
      [0.5, 'admin'],
      [1.5, 'userActive'],
      [2.5, 'masterActive'],
      [3.5, 'ownOpen']
    ]
    for (const [left, step] of fractionalCases) {
      const state = { left, spent: 0, byKind: {} }
      const result = await findBlockers(db, TARGET, { cursor: {} }, state)
      expect(result).toMatchObject({ continued: true, cursor: { blockerStep: step } })
      expect(state.left).toBe(0)
    }

    const pastGate = await findBlockers(
      db,
      TARGET,
      { cursor: { scanKey: 'orders.userOpenid', afterId: 'already-handled' } },
      { left: 0, spent: 0, byKind: {} }
    )
    expect(pastGate).toEqual({ continued: false, blockers: [], reasons: [] })
  })

  test('master 活跃单、本人投诉、相关订单投诉和工单交接标记分别形成 blocker', async () => {
    const directFx = baseFx({
      users: [],
      orders: [{
        _id: 'active-master-order',
        userOpenid: 'other-user',
        masterOpenid: TARGET,
        status: 'accepted'
      }],
      complaints: [{ _id: 'own-open', fromOpenid: TARGET, orderId: 'old-order', status: 'open' }]
    })
    const direct = await findBlockers(
      fakeDb(directFx),
      TARGET,
      { cursor: {}, adminHandover: { pending: true } },
      { left: 50, spent: 0, byKind: {} }
    )
    expect(direct.continued).toBe(false)
    expect(direct.blockers).toEqual(expect.arrayContaining([
      '进行中订单(作为师傅)',
      '本人发起的未结投诉',
      '管理员未交接或未撤权'
    ]))

    const relatedFx = baseFx({
      users: [],
      orders: [{ _id: 'related-order', userOpenid: TARGET, status: 'completed' }],
      complaints: [{
        _id: 'related-open',
        fromOpenid: 'other-user',
        orderId: 'related-order',
        status: 'open'
      }]
    })
    const related = await findBlockers(
      fakeDb(relatedFx), TARGET, { cursor: {} }, { left: 50, spent: 0, byKind: {} }
    )
    expect(related).toMatchObject({
      continued: false,
      blockers: ['涉及其订单的未结投诉']
    })
  })

  test('host ID 收集跨页、合并 subjectId 与 processedTargets 并去重', async () => {
    const subjectId = 'sub-host-owner'
    const fx = baseFx({
      users: [],
      orders: Array.from({ length: 101 }, (_, i) => ({
        _id: 'owned-order-' + pad(i),
        userOpenid: TARGET,
        status: 'completed'
      })).concat([
        { _id: 'subject-master-order', userOpenid: 'other', masterOpenid: subjectId, status: 'completed' }
      ]),
      listings: [{ _id: 'owned-listing', sellerOpenid: subjectId, photos: [] }],
      masters: [
        { _id: TARGET, openid: TARGET },
        { _id: 'owned-master', openid: subjectId }
      ]
    })
    const db = fakeDb(fx)
    const ids = await collectSubjectHostIds(db, TARGET, {
      subjectId,
      processedTargets: {
        orders: ['owned-order-0000', 'processed-only', 'processed-only'],
        listings: ['owned-listing'],
        masters: []
      }
    })

    expect(ids).toEqual(expect.arrayContaining([
      TARGET,
      'owned-order-0000',
      'owned-order-0100',
      'subject-master-order',
      'owned-listing',
      'owned-master',
      'processed-only'
    ]))
    expect(new Set(ids).size).toBe(ids.length)

    const legacyOnly = await collectSubjectHostIds(db, TARGET)
    expect(legacyOnly).toEqual(expect.arrayContaining([TARGET, 'owned-order-0100']))
  })

  test('config 文档缺失按空管理员名单处理,不会误作权限/云读取错误', async () => {
    const fx = baseFx({ config: [], users: [], orders: [], complaints: [] })
    const result = await findBlockers(
      fakeDb(fx), TARGET, { cursor: {} }, { left: 50, spent: 0, byKind: {} }
    )
    expect(result).toEqual({ continued: false, blockers: [], reasons: [] })
  })

  test('docBudget 扣费默认项、精确扣费和不足时归零但不透支', () => {
    expect(chargeRead(null, 5, 'ignored')).toBe(true)
    const exact = { left: 3 }
    expect(chargeRead(exact)).toBe(true)
    expect(chargeRead(exact, 2, 'escrow')).toBe(true)
    expect(exact).toEqual({ left: 0, spent: 3, byKind: { read: 1, escrow: 2 } })

    const short = { left: 1, spent: 0, byKind: {} }
    expect(chargeRead(short, 2, 'page')).toBe(false)
    expect(short).toEqual({ left: 0, spent: 0, byKind: {} })
    expect(jobTake()).toBe(1)
  })

  test('users.remove 失败记录 failedOps 并从身份游标重跑收敛', async () => {
    const fx = baseFx()
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    let failUserRemove = true
    global.__failRemove = (name, id) => name === 'users' && id === TARGET && failUserRemove
    try {
      const first = await runPhase(fx, { docBudget: 200, batchSize: 50 })
      expect(first.res.counters.deletionRetry).toBe(1)
      expect(fx.deletion_requests[0]).toMatchObject({
        status: 'pending_retry',
        cursor: { scanKey: 'upload_logs.openid', afterId: null },
        failedOps: ['users.remove']
      })
      expect(fx.users).toHaveLength(1)

      failUserRemove = false
      let rounds = 0
      while (fx.deletion_requests[0].status !== 'executed' && rounds < 20) {
        rounds += 1
        await runPhase(fx, { docBudget: 200, batchSize: 50 })
      }
      expect(fx.deletion_requests[0].status).toBe('executed')
      expect(fx.users).toEqual([])
    } finally {
      delete global.__failRemove
    }
  })

  test('upload/listing reserved 扫描可多轮暂停并保持 typed pendingRow,最终只删非 cleanup 文件', async () => {
    const uploadFiles = Array.from({ length: 6 }, (_, i) =>
      'cloud://env/uploads/' + TARGET + '/pause-' + pad(i) + '.jpg')
    const listingFiles = Array.from({ length: 6 }, (_, i) =>
      'cloud://env/listings/' + TARGET + '/pause-' + pad(i) + '.jpg')
    const reservedUpload = uploadFiles[0]
    const fx = baseFx({
      users: [],
      upload_logs: [{ _id: TARGET, openid: TARGET, status: 'pending', fileIDs: uploadFiles }],
      listings: [{ _id: 'listing-reserved-pause', sellerOpenid: TARGET, photos: listingFiles }],
      media_checks: [{
        _id: 'cleanup-upload-pause',
        targetId: 'unrelated',
        fileID: reservedUpload,
        cleanupPending: true,
        status: 'risky'
      }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    const deleted = []
    let sawUploadPause = false
    let sawListingPause = false
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 30) {
      rounds += 1
      await runDeletionPhase({
        db,
        now: new Date('2026-08-22T00:00:00Z'),
        deleteFilesStrict: async files => { (files || []).forEach(file => deleted.push(file)) },
        log: { info() {}, warn() {}, error() {} },
        options: { batchSize: 50, ticketLimit: 3, docBudget: 10, leaseMs: 60 * 1000 }
      })
      const cursor = fx.deletion_requests[0].cursor || {}
      assertPersistedTicketClean(fx.deletion_requests[0], TARGET, uploadFiles.concat(listingFiles))
      if (cursor.scanKey === 'upload_logs.openid' && cursor.pendingRowIsSubject) {
        sawUploadPause = true
        expect(cursor.pendingRowId).toBeFalsy()
      }
      if (cursor.scanKey === 'listings.sellerOpenid' && cursor.pendingRowId) {
        sawListingPause = true
        expect(cursor.pendingRowId).toBe('listing-reserved-pause')
        expect(cursor.pendingRowIsSubject).toBe(false)
      }
    }
    expect(sawUploadPause).toBe(true)
    expect(sawListingPause).toBe(true)
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(deleted).not.toContain(reservedUpload)
    expect(uploadFiles.slice(1).every(file => deleted.includes(file))).toBe(true)
    expect(listingFiles.every(file => deleted.includes(file))).toBe(true)
  })

  test('upload 与 listing 删除失败各自保留文档,身份游标重启后依次恢复', async () => {
    const uploadFile = 'cloud://env/uploads/' + TARGET + '/fail.jpg'
    const listingFile = 'cloud://env/listings/' + TARGET + '/fail.jpg'
    const fx = baseFx({
      users: [],
      upload_logs: [{ _id: 'upload-fail', openid: TARGET, status: 'pending', fileIDs: [uploadFile] }],
      listings: [{ _id: 'listing-fail', sellerOpenid: TARGET, photos: [listingFile] }]
    })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    const failures = new Set([uploadFile, listingFile])
    const run = () => runDeletionPhase({
      db,
      now: new Date('2026-08-22T00:00:00Z'),
      deleteFilesStrict: async files => {
        const failed = (files || []).find(file => failures.has(file))
        if (failed) throw new Error('injected delete failure')
      },
      log: { info() {}, warn() {}, error() {} },
      options: { batchSize: 50, ticketLimit: 3, docBudget: 200, leaseMs: 60 * 1000 }
    })

    await run()
    expect(fx.upload_logs).toHaveLength(1)
    expect(fx.listings).toHaveLength(1)
    expect(fx.deletion_requests[0].failedOps).toContain('upload_logs')

    failures.delete(uploadFile)
    await run()
    expect(fx.upload_logs).toEqual([])
    expect(fx.listings).toHaveLength(1)
    expect(fx.deletion_requests[0].failedOps).toContain('listing photos')

    failures.delete(listingFile)
    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 20) {
      rounds += 1
      await run()
    }
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.listings).toEqual([])
  })

  test('pendingRow 指向已消失的 subject-owned 文档时清理暂停态并继续收敛', async () => {
    const fx = baseFx({ users: [] })
    const db = fakeDb(fx)
    const prepared = await seedSubject(db)
    fx.deletion_requests[0].subjectId = prepared.subjectId
    fx.deletion_requests[0].status = 'pending_retry'
    fx.deletion_requests[0].cursor = {
      scanKey: 'users._id',
      afterId: null,
      pendingRowId: null,
      pendingRowIsSubject: true,
      reservedFileIdx: 3,
      reservedIndexes: [0]
    }

    await runPhase(fx, { docBudget: 100, batchSize: 20 })
    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.deletion_requests[0].cursor).toEqual(expect.objectContaining({
      scanKey: null,
      afterId: null
    }))
  })

  test('standalone residual host walk 在预算边界持久化 typed jobAfterId,续跑累计完整残留', async () => {
    const files = [
      'cloud://env/orders/' + TARGET + '/residual-0.jpg',
      'cloud://env/orders/' + TARGET + '/residual-1.jpg'
    ]
    const fx = baseFx({
      users: [],
      moderation_jobs: [
        { _id: TARGET, targetId: 'host-residual-budget', fileID: files[0], status: 'pass' },
        { _id: 'z-residual-job', targetId: 'host-residual-budget', fileID: files[1], status: 'pass' }
      ]
    })
    const db = fakeDb(fx)
    const first = await residualScan(db, TARGET, {
      budgetState: { left: residualScanPlan().length + 1, spent: 0, byKind: {} },
      processedTargets: { orders: ['host-residual-budget'], listings: [], masters: [] },
      batchSize: 10
    })
    expect(first).toMatchObject({
      continued: true,
      count: 1,
      cursor: {
        phase: 'residual-processed',
        jobAfterId: null,
        jobAfterIsSubject: true
      }
    })
    expect(first.residuals).toContainEqual(expect.objectContaining({
      collection: 'moderation_jobs',
      count: 1
    }))
    expect(exactStringHits(first.cursor, [TARGET])).toEqual([])

    const resumed = await residualScan(db, TARGET, {
      budgetState: { left: 200, spent: 0, byKind: {} },
      cursor: first.cursor,
      processedTargets: { orders: ['host-residual-budget'], listings: [], masters: [] },
      batchSize: 10
    })
    expect(resumed.continued).toBe(false)
    expect(resumed.residuals).toContainEqual(expect.objectContaining({
      collection: 'moderation_jobs',
      count: 2
    }))
  })

  test('未过期 running 租约不抢占,过期租约按 token 重新认领并完成', async () => {
    const future = baseFx({ users: [] })
    const futureDb = fakeDb(future)
    const futureSubject = await seedSubject(futureDb)
    future.deletion_requests[0].subjectId = futureSubject.subjectId
    future.deletion_requests[0].status = 'running'
    future.deletion_requests[0].leaseToken = 'lease-live'
    future.deletion_requests[0].leaseExpiresAt = new Date('2026-08-22T00:05:00Z')
    const skipped = await runPhase(future)
    expect(skipped.res.counters.deletionTicketsClaimed).toBe(0)
    expect(future.deletion_requests[0]).toMatchObject({ status: 'running', leaseToken: 'lease-live' })

    future.deletion_requests[0].leaseExpiresAt = new Date('2026-08-21T23:59:00Z')
    const reclaimed = await runPhase(future, { docBudget: 200, batchSize: 50 })
    expect(reclaimed.res.counters.deletionTicketsClaimed).toBe(1)
    expect(future.deletion_requests[0].status).toBe('executed')
  })

  test('缺失版本迁移不会覆盖并发写入的更高版本工单', async () => {
    const fx = baseFx({ users: [] })
    delete fx.deletion_requests[0].policyVersion
    let raced = false
    let expected
    global.__forceUpdateMiss = (name, filter) => {
      if (raced || name !== 'deletion_requests' ||
        !filter.policyVersion || filter.policyVersion.__cmd !== 'exists') return false
      raced = true
      Object.assign(fx.deletion_requests[0], {
        policyVersion: MATRIX_VERSION + 1,
        leaseOwner: 'future-worker',
        leaseToken: 'lease-future',
        summary: { source: 'future-summary' },
        execution: { source: 'future-execution' }
      })
      expected = structuredClone(fx.deletion_requests[0])
      return false
    }

    let result
    try {
      result = await runPhase(fx)
    } finally {
      delete global.__forceUpdateMiss
    }

    expect(raced).toBe(true)
    expect(result.res.counters.deletionTicketsClaimed).toBe(0)
    expect(fx.deletion_requests[0]).toEqual(expected)
  })

  test('无 subjectId 的 v3 legacy openid 工单仍迁移完成且不把原值留在可恢复状态', async () => {
    const fx = baseFx({ users: [] })
    fx.deletion_requests[0].openid = TARGET
    fx.deletion_requests[0].subjectId = null
    fx.deletion_requests[0].policyVersion = MATRIX_VERSION - 1

    let rounds = 0
    while (fx.deletion_requests[0].status !== 'executed' && rounds < 20) {
      rounds += 1
      await runPhase(fx, { docBudget: 200, batchSize: 50 })
    }

    expect(fx.deletion_requests[0].status).toBe('executed')
    expect(fx.deletion_requests[0].policyVersion).toBe(MATRIX_VERSION)
    expect(fx.deletion_requests[0].openid).toBe('')
    assertPersistedTicketClean(fx.deletion_requests[0], TARGET)
    expect(JSON.stringify(fx.audit_ledger)).not.toContain(TARGET)
  })

  test('无 cursor、subjectId、legacy openid 的随机工单 fail closed 为 SUBJECT_UNRESOLVED', async () => {
    const fx = baseFx({
      users: [],
      deletion_requests: [{
        _id: 'del_unresolved000000000000000000001',
        status: 'open',
        createdAt: new Date(),
        progress: { batchSeq: 0 }
      }]
    })
    await runPhase(fx, { docBudget: 20, batchSize: 10 })
    expect(fx.deletion_requests[0]).toMatchObject({
      status: 'pending_retry',
      lastError: 'SUBJECT_UNRESOLVED',
      cursor: { scanKey: null, afterId: null },
      processedTargets: { orders: [], listings: [], masters: [] }
    })
  })
})
