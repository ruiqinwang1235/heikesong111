// T0-05 内容审核 fail-closed:确定性任务 ID、先落库再调外部接口、可见性闸、
// 回调竞态、outbox blocked_moderation、死信复核。
const { fakeDb } = require('./stubs/fakeDb')
const moderation = require('../cloudfunctions/_shared/moderation')
const { LISTING_STATUS, STATUS } = require('../cloudfunctions/_shared/biz')

const HMAC_KEY = 'moderation-callback-hmac-key-32bytes!!'
const JPEG_FID = 'cloud://env.x/orders/u1/req-1/a.jpg'

function silentLog() {
  return { error() {}, warn() {}, info() {} }
}

function approvedFields(over = {}) {
  return Object.assign({
    moderationState: 'approved',
    moderationVersion: 1,
    moderationApprovedVersion: 1,
    moderationJobIds: ['job-approved']
  }, over)
}

function signedCallback(payload) {
  const event = Object.assign({}, payload)
  event.signature = moderation.signCallbackEnvelope(event, HMAC_KEY)
  return event
}

function cloudStub({ msgSec, mediaCheck, tempFileURL, deleteFile } = {}) {
  return {
    getTempFileURL: tempFileURL || (async ({ fileList }) => ({
      fileList: (fileList || []).map(f => ({ fileID: f, tempFileURL: 'https://tmp/' + f }))
    })),
    deleteFile: deleteFile || (async () => ({})),
    openapi: {
      security: {
        msgSecCheck: msgSec || (async () => ({})),
        mediaCheckAsync: mediaCheck || (async () => ({ traceId: 'trace-1' }))
      }
    }
  }
}

async function captureAndProcess(fx, event, cloud) {
  const db = fakeDb(fx)
  const captured = await moderation.captureCallback(db, event)
  if (!captured.accepted) return { captured, processed: null, db }
  const inbox = fx.moderation_callback_inbox.find(row => row._id === captured.captureId) ||
    fx.moderation_callback_inbox.find(row => row.status === 'queued')
  const processed = inbox
    ? await moderation.processCallbackCapture(db, inbox, silentLog(), 'test', cloud)
    : { skipped: true }
  return { captured, processed, db }
}

beforeAll(() => {
  process.env.MODERATION_CALLBACK_HMAC_KEY = HMAC_KEY
})
afterAll(() => {
  delete process.env.MODERATION_CALLBACK_HMAC_KEY
})

describe('确定性任务 ID 与先落库再调外部接口', () => {
  test('同一目标/版本/槽位生成稳定 jobId,不含裸 targetId', () => {
    const a = moderation.makeModerationJobId({
      targetType: 'order', targetId: 'openid-u1', targetVersion: 1, assetKey: 'text', slot: 'body'
    })
    const b = moderation.makeModerationJobId({
      targetType: 'order', targetId: 'openid-u1', targetVersion: 1, assetKey: 'text', slot: 'body'
    })
    const c = moderation.makeModerationJobId({
      targetType: 'order', targetId: 'openid-u1', targetVersion: 2, assetKey: 'text', slot: 'body'
    })
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a).toMatch(/^[0-9a-f]{32}$/)
    expect(a).not.toContain('openid')
    expect(a).not.toContain('u1')
  })

  test('ensureTargetJobs 继承父 correlationId,微信 traceId 只作子标识', async () => {
    const order = {
      _id: 'o-corr', status: STATUS.PUBLISHED, desc: '外机不转需要上门', photos: [JPEG_FID],
      requestId: 'req-corr-1', correlationId: 'corr-parent-1',
      moderationState: 'pending', moderationVersion: 1, moderationApprovedVersion: null,
      moderationJobIds: []
    }
    const fx = { orders: [order], moderation_jobs: [], outbox_events: [] }
    const db = fakeDb(fx)
    const prepared = await moderation.ensureTargetJobs(db, {
      targetType: moderation.TARGET_TYPE.ORDER,
      targetId: 'o-corr',
      targetVersion: 1,
      photos: [JPEG_FID],
      content: order.desc,
      requestId: order.requestId,
      correlationId: order.correlationId,
      orderId: order._id,
      legacyType: 'order'
    })
    expect(prepared.jobs.every(job => job.correlationId === 'corr-parent-1')).toBe(true)
    expect(prepared.jobs.every(job => job.requestId === 'req-corr-1')).toBe(true)
    expect(fx.outbox_events[0]).toMatchObject({
      correlationId: 'corr-parent-1',
      requestId: 'req-corr-1',
      status: 'blocked_moderation'
    })
    const media = prepared.jobs.find(job => job.kind === 'media')
    const result = await moderation.submitModerationJob({
      cloud: cloudStub({ mediaCheck: async () => ({ traceId: 'trace-wx-corr' }) }),
      db,
      job: media,
      owner: 'test',
      log: silentLog()
    })
    expect(result.traceId).toBe('trace-wx-corr')
    const stored = fx.moderation_jobs.find(row => row._id === media._id)
    expect(stored).toMatchObject({
      correlationId: 'corr-parent-1',
      requestId: 'req-corr-1',
      traceId: 'trace-wx-corr'
    })
  })

  test('getTempFileURL 断网:任务已落库可重试,目标保持不可见', async () => {
    const order = {
      _id: 'o1', status: STATUS.PUBLISHED, desc: '外机不转需要上门', photos: [JPEG_FID],
      moderationState: 'pending', moderationVersion: 1, moderationApprovedVersion: null,
      moderationJobIds: []
    }
    const fx = { orders: [order], moderation_jobs: [], outbox_events: [] }
    const db = fakeDb(fx)
    const prepared = await moderation.ensureTargetJobs(db, {
      targetType: moderation.TARGET_TYPE.ORDER,
      targetId: 'o1',
      targetVersion: 1,
      photos: [JPEG_FID],
      content: order.desc,
      legacyType: 'order'
    })
    expect(prepared.jobs.length).toBe(2)
    expect(fx.moderation_jobs).toHaveLength(2)
    expect(fx.moderation_jobs.every(job => job.status === 'queued')).toBe(true)
    expect(fx.outbox_events[0].status).toBe('blocked_moderation')

    const media = prepared.jobs.find(job => job.kind === 'media')
    const result = await moderation.submitModerationJob({
      cloud: cloudStub({
        tempFileURL: async () => { throw { errMsg: 'network timeout' } }
      }),
      db,
      job: media,
      owner: 'test',
      log: silentLog()
    })
    expect(result.status).toBe('queued')
    const job = fx.moderation_jobs.find(row => row._id === media._id)
    expect(job.status).toBe('queued')
    expect(job.attempts).toBe(1)
    expect(job.nextRetryAt).toBeTruthy()
    expect(moderation.isPublicApproved(fx.orders[0], 'order')).toBe(false)
    expect(fx.outbox_events[0].status).toBe('blocked_moderation')
  })

  test('mediaCheckAsync 权限失败:封存 unknown,不公开且不自动重送', async () => {
    const order = {
      _id: 'o2', status: STATUS.PUBLISHED, desc: '外机噪音很大需要检修', photos: [JPEG_FID],
      moderationState: 'pending', moderationVersion: 1, moderationApprovedVersion: null,
      moderationJobIds: []
    }
    const fx = { orders: [order], moderation_jobs: [], outbox_events: [] }
    const db = fakeDb(fx)
    const prepared = await moderation.ensureTargetJobs(db, {
      targetType: 'order', targetId: 'o2', targetVersion: 1, photos: [JPEG_FID], content: order.desc
    })
    const media = prepared.jobs.find(job => job.kind === 'media')
    let calls = 0
    const first = await moderation.submitModerationJob({
      cloud: cloudStub({
        mediaCheck: async () => {
          calls++
          throw { errCode: -1, errMsg: 'permission denied' }
        }
      }),
      db,
      job: media,
      owner: 'test',
      log: silentLog()
    })
    const again = await moderation.submitModerationJob({
      cloud: cloudStub({
        mediaCheck: async () => {
          calls++
          return { traceId: 'should-not-repeat' }
        }
      }),
      db,
      job: fx.moderation_jobs.find(row => row._id === media._id),
      owner: 'test',
      log: silentLog()
    })
    expect(first.status).toBe('unknown')
    expect(again.skipped).toBe(true)
    expect(calls).toBe(1)
    expect(moderation.isPublicApproved(fx.orders[0], 'order')).toBe(false)
  })
})

describe('可见性闸与 outbox', () => {
  test('缺 moderation 字段的存量订单/商品一律不可公开', () => {
    expect(moderation.isPublicApproved({ status: 'published' }, 'order')).toBe(false)
    expect(moderation.isPublicApproved({
      status: 'on_sale', moderationState: 'pending', moderationVersion: 1, moderationApprovedVersion: null
    }, 'listing')).toBe(false)
    expect(moderation.isPublicApproved(approvedFields({ status: 'published' }), 'order')).toBe(true)
  })

  test('全部任务 pass 才 approved 并释放 outbox;任一 risky/dead_letter 保持隐藏并取消事件', async () => {
    const textId = moderation.makeModerationJobId({
      targetType: 'order', targetId: 'o3', targetVersion: 1, assetKey: 'text', slot: 'body'
    })
    const photoId = moderation.makeModerationJobId({
      targetType: 'order', targetId: 'o3', targetVersion: 1,
      assetKey: moderation.hashText(JPEG_FID), slot: 'photo:0'
    })
    const fx = {
      orders: [{
        _id: 'o3', status: STATUS.PUBLISHED, desc: '不制冷',
        moderationState: 'pending', moderationVersion: 1, moderationApprovedVersion: null,
        moderationJobIds: [textId, photoId], notificationTemplateId: 'TPL'
      }],
      moderation_jobs: [
        { _id: textId, status: 'pass', targetType: 'order', targetId: 'o3', targetVersion: 1 },
        { _id: photoId, status: 'queued', targetType: 'order', targetId: 'o3', targetVersion: 1 }
      ],
      outbox_events: []
    }
    const db = fakeDb(fx)
    await moderation.ensureOutboxEvent(db, fx.orders[0])
    const pending = await moderation.recomputeTarget(db, 'order', 'o3', 1, silentLog())
    expect(pending.state).toBe('pending')
    expect(fx.outbox_events[0].status).toBe('blocked_moderation')

    fx.moderation_jobs[1].status = 'pass'
    const approved = await moderation.recomputeTarget(db, 'order', 'o3', 1, silentLog())
    expect(approved.state).toBe('approved')
    expect(fx.orders[0].moderationApprovedVersion).toBe(1)
    expect(fx.outbox_events[0].status).toBe('released')

    fx.moderation_jobs[1].status = 'risky'
    fx.orders[0].moderationState = 'pending'
    fx.orders[0].moderationApprovedVersion = null
    fx.outbox_events[0].status = 'blocked_moderation'
    const rejected = await moderation.recomputeTarget(db, 'order', 'o3', 1, silentLog())
    expect(rejected.state).toBe('risky')
    expect(fx.outbox_events[0].status).toBe('voided')
    expect(moderation.isPublicApproved(fx.orders[0], 'order')).toBe(false)
  })
})

describe('回调 HMAC / 竞态', () => {
  test('缺密钥或伪造签名拒绝,不写收件箱', async () => {
    const fx = { moderation_callback_inbox: [] }
    const unsigned = await moderation.captureCallback(fakeDb(fx), {
      trace_id: 't-forged', result: { suggest: 'pass' }
    })
    expect(unsigned.accepted).toBe(false)
    expect(fx.moderation_callback_inbox).toHaveLength(0)

    const forged = await moderation.captureCallback(fakeDb(fx), {
      trace_id: 't-forged', result: { suggest: 'pass' }, signature: '00'.repeat(32)
    })
    expect(forged.accepted).toBe(false)
    expect(forged.reason).toBe('invalid_callback_signature')
  })

  test('未知 traceId 不批准目标,先回 queued 待认领', async () => {
    const fx = {
      moderation_jobs: [],
      moderation_callback_inbox: [],
      media_checks: [],
      orders: []
    }
    const { captured, processed } = await captureAndProcess(
      fx,
      signedCallback({ trace_id: 'ghost-trace', result: { suggest: 'pass' } }),
      cloudStub()
    )
    expect(captured.accepted).toBe(true)
    expect(processed.unknownTrace).toBe(true)
    expect(processed.status).toBe('queued')
    expect(fx.orders).toHaveLength(0)
  })

  test('重复回调不重复摘图或删文件', async () => {
    const fileID = 'cloud://env.x/listings/m1/a.jpg'
    const jobId = moderation.makeModerationJobId({
      targetType: 'listing', targetId: 'l1', targetVersion: 1,
      assetKey: moderation.hashText(fileID), slot: 'photo:0'
    })
    const fx = {
      listings: [{
        _id: 'l1', status: LISTING_STATUS.ON_SALE, photos: [fileID, 'keep.jpg'],
        moderationState: 'pending', moderationVersion: 1, moderationApprovedVersion: null,
        moderationJobIds: [jobId]
      }],
      moderation_jobs: [{
        _id: jobId, targetType: 'listing', targetId: 'l1', targetVersion: 1,
        kind: 'media', fileID, status: 'pending_callback', traceId: 't-dup',
        applyState: null, aggregateState: null
      }],
      moderation_callback_inbox: [],
      media_checks: []
    }
    const deleted = []
    const cloud = cloudStub({
      deleteFile: async ({ fileList }) => { deleted.push(...fileList); return {} }
    })
    const first = await captureAndProcess(
      fx, signedCallback({ trace_id: 't-dup', result: { suggest: 'risky', label: 20001 } }), cloud
    )
    expect(first.processed.applied).toBe(true)
    expect(fx.listings[0].photos).toEqual(['keep.jpg'])
    expect(deleted).toEqual([fileID])

    const second = await captureAndProcess(
      fx, signedCallback({ trace_id: 't-dup', result: { suggest: 'risky', label: 20001 } }), cloud
    )
    expect(second.captured.duplicate).toBe(true)
    expect(fx.listings[0].photos).toEqual(['keep.jpg'])
    expect(deleted).toEqual([fileID])
    expect(fx.listings[0].status).toBe(LISTING_STATUS.ON_SALE)
  })

  test('旧头像回调不能覆盖新版本,也不删新文件', async () => {
    const oldFile = 'cloud://env.x/avatars/m1/old.jpg'
    const newFile = 'cloud://env.x/avatars/m1/new.jpg'
    const oldJob = moderation.makeModerationJobId({
      targetType: 'master_avatar', targetId: 'm1', targetVersion: 1,
      assetKey: moderation.hashText(oldFile), slot: 'photo:0'
    })
    const fx = {
      masters: [{
        _id: 'm1', avatarPhoto: newFile,
        avatarModerationVersion: 2, avatarModerationState: 'pending',
        avatarModerationApprovedVersion: null, avatarApprovedPhoto: '', avatarApprovedVersion: null,
        avatarModerationJobIds: ['new-job']
      }],
      moderation_jobs: [{
        _id: oldJob, targetType: 'master_avatar', targetId: 'm1', targetVersion: 1,
        kind: 'media', fileID: oldFile, status: 'pending_callback', traceId: 't-old'
      }],
      moderation_callback_inbox: [],
      media_checks: []
    }
    const deleted = []
    const { processed } = await captureAndProcess(
      fx,
      signedCallback({ trace_id: 't-old', result: { suggest: 'pass' } }),
      cloudStub({ deleteFile: async ({ fileList }) => { deleted.push(...fileList); return {} } })
    )
    expect(processed.status).toBe('superseded')
    expect(fx.masters[0].avatarPhoto).toBe(newFile)
    expect(fx.moderation_jobs[0].status).toBe('superseded')
    expect(deleted).toEqual([])
  })

  test('多图乱序:先到的 risky 不能让未完成目标被批准', async () => {
    const a = 'cloud://env.x/orders/u1/a.jpg'
    const b = 'cloud://env.x/orders/u1/b.jpg'
    const jobA = moderation.makeModerationJobId({
      targetType: 'order', targetId: 'o4', targetVersion: 1,
      assetKey: moderation.hashText(a), slot: 'photo:0'
    })
    const jobB = moderation.makeModerationJobId({
      targetType: 'order', targetId: 'o4', targetVersion: 1,
      assetKey: moderation.hashText(b), slot: 'photo:1'
    })
    const fx = {
      orders: [{
        _id: 'o4', status: STATUS.PUBLISHED, photos: [a, b],
        moderationState: 'pending', moderationVersion: 1, moderationApprovedVersion: null,
        moderationJobIds: [jobA, jobB]
      }],
      moderation_jobs: [
        { _id: jobA, targetType: 'order', targetId: 'o4', targetVersion: 1, kind: 'media', fileID: a, status: 'pending_callback', traceId: 't-a' },
        { _id: jobB, targetType: 'order', targetId: 'o4', targetVersion: 1, kind: 'media', fileID: b, status: 'pending_callback', traceId: 't-b' }
      ],
      moderation_callback_inbox: [],
      media_checks: [],
      outbox_events: []
    }
    await captureAndProcess(fx, signedCallback({ trace_id: 't-b', result: { suggest: 'pass' } }), cloudStub())
    expect(fx.moderation_jobs.find(j => j._id === jobB).status).toBe('pass')
    expect(moderation.isPublicApproved(fx.orders[0], 'order')).toBe(false)

    await captureAndProcess(fx, signedCallback({ trace_id: 't-a', result: { suggest: 'risky', label: 20001 } }), cloudStub())
    expect(fx.orders[0].moderationState).toBe('risky')
    expect(moderation.isPublicApproved(fx.orders[0], 'order')).toBe(false)
  })
})

describe('死信复核与人工决定', () => {
  test('死信可重提回 queued;人工通过后聚合放行', async () => {
    const jobId = 'dead-1'
    const fx = {
      orders: [{
        _id: 'o5', status: STATUS.PUBLISHED,
        moderationState: 'dead_letter', moderationVersion: 1, moderationApprovedVersion: null,
        moderationJobIds: [jobId]
      }],
      moderation_jobs: [{
        _id: jobId, targetType: 'order', targetId: 'o5', targetVersion: 1,
        kind: 'text', status: 'dead_letter', attempts: 5, lastError: 'timeout'
      }],
      moderation_reviews: [],
      outbox_events: []
    }
    const db = fakeDb(fx)
    const retried = await moderation.retryDeadLetterJob(db, fx.moderation_jobs[0], 'admin-1', 'req-retry')
    expect(retried.ok).toBe(true)
    expect(fx.moderation_jobs[0].status).toBe('queued')
    expect(fx.moderation_reviews).toHaveLength(1)

    fx.moderation_jobs[0].status = 'unknown'
    const decided = await moderation.applyManualDecision(
      db, cloudStub(), fx.moderation_jobs[0], 'pass', 'admin-1', '人工复核通过', 'req-decide', silentLog()
    )
    expect(decided.ok).toBe(true)
    expect(fx.moderation_jobs[0].status).toBe('pass')
    expect(fx.orders[0].moderationState).toBe('approved')
    expect(fx.outbox_events[0].status).toBe('released')
    expect(fx.moderation_reviews).toHaveLength(2)
  })
})

function wrapCollectionUpdate(col, name, onUpdate) {
  const origWhere = col.where.bind(col)
  col.where = (filter) => {
    const query = origWhere(filter)
    const origUpdate = query.update.bind(query)
    query.update = async (payload) => {
      await onUpdate(name, filter, payload)
      return origUpdate(payload)
    }
    return query
  }
  return col
}

function wrapDbBeforeUpdate(db, onUpdate) {
  const orig = db.collection.bind(db)
  db.collection = (name) => wrapCollectionUpdate(orig(name), name, onUpdate)
  if (typeof db.startTransaction === 'function') {
    const origStart = db.startTransaction.bind(db)
    db.startTransaction = async () => {
      const tx = await origStart()
      const origCol = tx.collection.bind(tx)
      tx.collection = (name) => wrapCollectionUpdate(origCol(name), name, onUpdate)
      return tx
    }
  }
  return db
}

function outboxIdFor(orderId, version = 1) {
  return moderation.makeOutboxEventId({
    eventType: 'order.new_notification', targetId: orderId, targetVersion: version
  })
}

function passingOrderFixture(orderId, options = {}) {
  const jobId = moderation.makeModerationJobId({
    targetType: 'order', targetId: orderId, targetVersion: 1, assetKey: 'text', slot: 'body'
  })
  const eventId = outboxIdFor(orderId)
  return {
    orders: [{
      _id: orderId,
      status: options.status || STATUS.PUBLISHED,
      moderationState: options.moderationState || 'pending',
      moderationVersion: 1,
      moderationApprovedVersion: options.moderationApprovedVersion === undefined
        ? null : options.moderationApprovedVersion,
      moderationJobIds: [jobId]
    }],
    moderation_jobs: [{
      _id: jobId, status: 'pass', targetType: 'order', targetId: orderId, targetVersion: 1
    }],
    outbox_events: [{
      _id: eventId,
      eventId,
      targetType: 'order',
      targetId: orderId,
      targetVersion: 1,
      status: options.eventStatus || 'blocked_moderation'
    }]
  }
}

describe('过期租约回收 fail-closed', () => {
  test('过期 submit lease 按读到的 owner+expiresAt 回收,计数只在命中时增加', async () => {
    const nowMs = Date.now()
    const expired = new Date(nowMs - 1000)
    const fx = {
      moderation_jobs: [{
        _id: 'job-expired', status: 'submitting',
        lease: { owner: 'old-worker', expiresAt: expired }
      }, {
        _id: 'job-live', status: 'submitting',
        lease: { owner: 'live-worker', expiresAt: new Date(nowMs + 60000) }
      }],
      moderation_callback_inbox: [],
      moderation_worker_state: []
    }
    const recovered = await moderation.recoverExpiredLeases(fakeDb(fx), nowMs, silentLog(), {
      deadline: nowMs + 10000
    })
    expect(recovered.jobs).toBe(1)
    expect(fx.moderation_jobs[0].status).toBe('unknown')
    expect(fx.moderation_jobs[0].lease).toBe(null)
    expect(fx.moderation_jobs[1].status).toBe('submitting')
    expect(fx.moderation_jobs[1].lease.owner).toBe('live-worker')
  })

  test('陈旧 submit 读之后新 lease 已建立则回收 0 命中,不能覆盖新 owner', async () => {
    const nowMs = Date.now()
    const expired = new Date(nowMs - 5000)
    const fresh = new Date(nowMs + 120000)
    const fx = {
      moderation_jobs: [{
        _id: 'job-race', status: 'submitting',
        lease: { owner: 'old-worker', expiresAt: expired }
      }],
      moderation_callback_inbox: []
    }
    const db = wrapDbBeforeUpdate(fakeDb(fx), (name, filter) => {
      if (name === 'moderation_jobs' && filter.status === 'submitting' && filter['lease.owner'] === 'old-worker') {
        fx.moderation_jobs[0].lease = { owner: 'new-worker', expiresAt: fresh }
      }
    })
    const recovered = await moderation.recoverExpiredLeases(db, nowMs, silentLog(), { deadline: nowMs + 10000 })
    expect(recovered.jobs).toBe(0)
    expect(fx.moderation_jobs[0].status).toBe('submitting')
    expect(fx.moderation_jobs[0].lease.owner).toBe('new-worker')
    expect(fx.moderation_jobs[0].lease.expiresAt.getTime()).toBe(fresh.getTime())
  })

  test('陈旧 callback 读之后新 lease 已建立则不能把 processing 打回 queued', async () => {
    const nowMs = Date.now()
    const expired = new Date(nowMs - 5000)
    const fresh = new Date(nowMs + 120000)
    const fx = {
      moderation_jobs: [],
      moderation_callback_inbox: [{
        _id: 'cap-race', status: 'processing', attempts: 1,
        lease: { owner: 'old-worker', expiresAt: expired }
      }]
    }
    const db = wrapDbBeforeUpdate(fakeDb(fx), (name, filter) => {
      if (name === 'moderation_callback_inbox' && filter.status === 'processing' && filter['lease.owner'] === 'old-worker') {
        fx.moderation_callback_inbox[0].lease = { owner: 'new-worker', expiresAt: fresh }
      }
    })
    const recovered = await moderation.recoverExpiredLeases(db, nowMs, silentLog(), { deadline: nowMs + 10000 })
    expect(recovered.callbacks).toBe(0)
    expect(recovered.deadLettered).toBe(0)
    expect(fx.moderation_callback_inbox[0].status).toBe('processing')
    expect(fx.moderation_callback_inbox[0].lease.owner).toBe('new-worker')
  })

  test('过期 callback lease 命中后才计入 recovered/dead_letter', async () => {
    const nowMs = Date.now()
    const expired = new Date(nowMs - 1000)
    const fx = {
      moderation_jobs: [],
      moderation_callback_inbox: [{
        _id: 'cap-expired', status: 'processing', attempts: 5,
        lease: { owner: 'old-worker', expiresAt: expired }
      }, {
        _id: 'cap-retry', status: 'processing', attempts: 1,
        lease: { owner: 'old-worker', expiresAt: expired }
      }]
    }
    const recovered = await moderation.recoverExpiredLeases(fakeDb(fx), nowMs, silentLog(), {
      deadline: nowMs + 10000
    })
    expect(recovered.deadLettered).toBe(1)
    expect(recovered.callbacks).toBe(1)
    expect(fx.moderation_callback_inbox[0].status).toBe('dead_letter')
    expect(fx.moderation_callback_inbox[1].status).toBe('queued')
    expect(fx.moderation_callback_inbox[1].lease).toBe(null)
  })

  test('陈旧 cleanup 读之后新 cleanupLease 已建立则不能标 unknown', async () => {
    const nowMs = Date.now()
    const expired = new Date(nowMs - 5000)
    const fresh = new Date(nowMs + 120000)
    const fx = {
      moderation_jobs: [{
        _id: 'cleanup-race', status: 'risky', cleanupPending: true, cleanupState: 'submitted',
        cleanupLease: { owner: 'old-cleanup', expiresAt: expired }
      }],
      moderation_callback_inbox: []
    }
    const db = wrapDbBeforeUpdate(fakeDb(fx), (name, filter) => {
      if (name === 'moderation_jobs' && filter.cleanupState === 'submitted' && filter['cleanupLease.owner'] === 'old-cleanup') {
        fx.moderation_jobs[0].cleanupLease = { owner: 'new-cleanup', expiresAt: fresh }
      }
    })
    const recovered = await moderation.recoverExpiredLeases(db, nowMs, silentLog(), { deadline: nowMs + 10000 })
    expect(recovered.cleanups).toBe(0)
    expect(recovered.deadLettered).toBe(0)
    expect(fx.moderation_jobs[0].cleanupState).toBe('submitted')
    expect(fx.moderation_jobs[0].cleanupLease.owner).toBe('new-cleanup')
  })

  test('过期 cleanup lease 命中才计入 cleanups/deadLettered', async () => {
    const nowMs = Date.now()
    const expired = new Date(nowMs - 1000)
    const fx = {
      moderation_jobs: [{
        _id: 'cleanup-expired', status: 'risky', cleanupPending: true, cleanupState: 'submitted',
        cleanupLease: { owner: 'cleanup-worker', expiresAt: expired }
      }],
      moderation_callback_inbox: []
    }
    const recovered = await moderation.recoverExpiredLeases(fakeDb(fx), nowMs, silentLog(), {
      deadline: nowMs + 10000
    })
    expect(recovered.cleanups).toBe(1)
    expect(recovered.deadLettered).toBe(1)
    expect(fx.moderation_jobs[0].cleanupState).toBe('unknown')
    expect(fx.moderation_jobs[0].cleanupLease).toBe(null)
    expect(fx.moderation_jobs[0].manualReviewRequired).toBe(true)
  })
})

describe('outbox 释放 fail-closed', () => {
  afterEach(() => {
    delete global.__failCommit
    delete global.__failCommitAfterApply
  })

  test('正常 recompute 在单一事务中同时批准 order 并释放 outbox', async () => {
    const fx = passingOrderFixture('o-atomic')
    let beforeRelease
    const db = wrapDbBeforeUpdate(fakeDb(fx), (name, filter, payload) => {
      if (name === 'outbox_events' && payload && payload.data && payload.data.status === 'released') {
        beforeRelease = {
          order: fx.orders[0].moderationState,
          outbox: fx.outbox_events[0].status
        }
      }
    })

    const result = await moderation.recomputeTarget(db, 'order', 'o-atomic', 1, silentLog())

    expect(beforeRelease).toEqual({ order: 'pending', outbox: 'blocked_moderation' })
    expect(result.state).toBe('approved')
    expect(result.outboxReleased).toBe(true)
    expect(fx.orders[0].moderationState).toBe('approved')
    expect(fx.orders[0].moderationApprovedVersion).toBe(1)
    expect(fx.outbox_events[0].status).toBe('released')
  })

  test('commit-before-apply 持续失败保持 pending/blocked，解除故障后可重试收敛', async () => {
    const fx = passingOrderFixture('o-before-apply')
    const db = fakeDb(fx)
    global.__failCommit = () => true

    const failed = await moderation.recomputeTarget(db, 'order', 'o-before-apply', 1, silentLog())

    expect(failed.error).toBe('outbox_release_failed')
    expect(failed.retryable).toBe(true)
    expect(fx.orders[0].moderationState).toBe('pending')
    expect(fx.orders[0].moderationApprovedVersion).toBe(null)
    expect(fx.outbox_events[0].status).toBe('blocked_moderation')

    delete global.__failCommit
    const retried = await moderation.recomputeTarget(db, 'order', 'o-before-apply', 1, silentLog())
    expect(retried.state).toBe('approved')
    expect(fx.orders[0].moderationState).toBe('approved')
    expect(fx.outbox_events[0].status).toBe('released')
  })

  test('commit-after-apply 响应丢失时回读持久态，不将 order 补偿回 pending', async () => {
    const fx = passingOrderFixture('o-after-apply')
    const db = fakeDb(fx)
    global.__failCommitAfterApply = true

    const result = await moderation.recomputeTarget(db, 'order', 'o-after-apply', 1, silentLog())

    expect(result.state).toBe('approved')
    expect(result.outboxReleased).toBe(true)
    expect(result.commitResponseUnknown).toBe(true)
    expect(fx.orders[0].moderationState).toBe('approved')
    expect(fx.orders[0].moderationApprovedVersion).toBe(1)
    expect(fx.outbox_events[0].status).toBe('released')
  })

  test('历史 pending/released 分裂态可重试原子收敛，重复 recompute 幂等', async () => {
    const fx = passingOrderFixture('o-split', { eventStatus: 'released' })
    const db = fakeDb(fx)

    const converged = await moderation.recomputeTarget(db, 'order', 'o-split', 1, silentLog())
    const repeated = await moderation.recomputeTarget(db, 'order', 'o-split', 1, silentLog())

    expect(converged.state).toBe('approved')
    expect(converged.converged).toBe(true)
    expect(repeated.state).toBe('approved')
    expect(repeated.duplicate).toBe(true)
    expect(fx.orders[0].moderationState).toBe('approved')
    expect(fx.outbox_events).toHaveLength(1)
    expect(fx.outbox_events[0].status).toBe('released')
  })

  test('jobs 在事务提交前变为 risky 时 TOCTOU 冲突不会释放', async () => {
    const fx = passingOrderFixture('o-job-race')
    const jobId = fx.moderation_jobs[0]._id
    let flipped = false
    const db = wrapDbBeforeUpdate(fakeDb(fx), async (name, filter, payload) => {
      if (!flipped && name === 'orders' && payload && payload.data &&
          payload.data.moderationState === 'approved') {
        flipped = true
        await db.collection('moderation_jobs').where({ _id: jobId }).update({
          data: { status: 'risky' }
        })
      }
    })

    const result = await moderation.recomputeTarget(db, 'order', 'o-job-race', 1, silentLog())

    expect(result.error).toBe('outbox_release_failed')
    expect(fx.orders[0].moderationState).toBe('pending')
    expect(fx.orders[0].moderationApprovedVersion).toBe(null)
    expect(fx.outbox_events[0].status).toBe('blocked_moderation')
  })

  test('误引用其他目标的 pass job 不能批准或释放', async () => {
    const fx = passingOrderFixture('o-misbound-job')
    fx.moderation_jobs[0].targetId = 'another-order'

    const result = await moderation.recomputeTarget(
      fakeDb(fx), 'order', 'o-misbound-job', 1, silentLog()
    )

    expect(result.error).toBe('outbox_release_failed')
    expect(fx.orders[0].moderationState).toBe('pending')
    expect(fx.orders[0].moderationApprovedVersion).toBe(null)
    expect(fx.outbox_events[0].status).toBe('blocked_moderation')
  })

  test('voided/撤单事件不能重新释放', async () => {
    const eventId = outboxIdFor('o-void')
    const order = {
      _id: 'o-void', status: STATUS.PUBLISHED,
      moderationState: 'approved', moderationVersion: 1, moderationApprovedVersion: 1
    }
    const fx = {
      orders: [order],
      outbox_events: [{
        _id: eventId, eventId, targetId: 'o-void', targetVersion: 1, status: 'voided',
        cancelReason: 'order withdrawn'
      }]
    }
    const released = await moderation.releaseOrderOutbox(fakeDb(fx), order)
    expect(released.released).toBe(false)
    expect(released.reason).toBe('voided')
    expect(fx.outbox_events[0].status).toBe('voided')
  })

  test('订单已取消时即使 outbox 仍 blocked 也只能收敛为 voided', async () => {
    const eventId = outboxIdFor('o-cancel')
    const order = {
      _id: 'o-cancel', status: STATUS.CANCELLED,
      moderationState: 'approved', moderationVersion: 1, moderationApprovedVersion: 1
    }
    const fx = {
      orders: [order],
      outbox_events: [{
        _id: eventId, eventId, targetId: 'o-cancel', targetVersion: 1, status: 'blocked_moderation'
      }]
    }
    const released = await moderation.releaseOrderOutbox(fakeDb(fx), order)
    expect(released.released).toBe(false)
    expect(released.reason).toBe('order_not_releasable')
    expect(fx.outbox_events[0].status).toBe('voided')
  })

  test('仅 published + blocked_moderation 才释放;已 released 幂等', async () => {
    const eventId = outboxIdFor('o-ok')
    const order = {
      _id: 'o-ok', status: STATUS.PUBLISHED,
      moderationState: 'approved', moderationVersion: 1, moderationApprovedVersion: 1
    }
    const fx = {
      orders: [order],
      outbox_events: [{
        _id: eventId, eventId, targetId: 'o-ok', targetVersion: 1, status: 'blocked_moderation'
      }]
    }
    const db = fakeDb(fx)
    const first = await moderation.releaseOrderOutbox(db, order)
    expect(first.released).toBe(true)
    expect(first.duplicate).toBe(false)
    expect(fx.outbox_events[0].status).toBe('released')
    const second = await moderation.releaseOrderOutbox(db, order)
    expect(second.released).toBe(true)
    expect(second.duplicate).toBe(true)
    expect(fx.outbox_events[0].status).toBe('released')
  })

  test('cancel 后 recompute 不能把 voided 事件重新释放', async () => {
    const textId = moderation.makeModerationJobId({
      targetType: 'order', targetId: 'o-x', targetVersion: 1, assetKey: 'text', slot: 'body'
    })
    const eventId = outboxIdFor('o-x')
    const fx = {
      orders: [{
        _id: 'o-x', status: STATUS.CANCELLED, desc: '不制冷',
        moderationState: 'pending', moderationVersion: 1, moderationApprovedVersion: null,
        moderationJobIds: [textId]
      }],
      moderation_jobs: [
        { _id: textId, status: 'pass', targetType: 'order', targetId: 'o-x', targetVersion: 1 }
      ],
      outbox_events: [{
        _id: eventId, eventId, targetId: 'o-x', targetVersion: 1, status: 'voided',
        cancelReason: 'order withdrawn'
      }]
    }
    const recomputed = await moderation.recomputeTarget(fakeDb(fx), 'order', 'o-x', 1, silentLog())
    expect(fx.outbox_events[0].status).toBe('voided')
    expect(moderation.isPublicApproved(fx.orders[0], 'order')).toBe(false)
    expect(recomputed.error).toBe('outbox_release_failed')
    expect(fx.orders[0].moderationState).not.toBe('approved')
  })

  test('recompute 批准与撤单交错:voided 后不得释放且回滚可见性', async () => {
    const textId = moderation.makeModerationJobId({
      targetType: 'order', targetId: 'o-race', targetVersion: 1, assetKey: 'text', slot: 'body'
    })
    const eventId = outboxIdFor('o-race')
    const fx = {
      orders: [{
        _id: 'o-race', status: STATUS.PUBLISHED, desc: '外机不转',
        moderationState: 'pending', moderationVersion: 1, moderationApprovedVersion: null,
        moderationJobIds: [textId]
      }],
      moderation_jobs: [
        { _id: textId, status: 'pass', targetType: 'order', targetId: 'o-race', targetVersion: 1 }
      ],
      outbox_events: [{
        _id: eventId, eventId, targetId: 'o-race', targetVersion: 1, status: 'blocked_moderation'
      }]
    }
    const db = wrapDbBeforeUpdate(fakeDb(fx), async (name, filter, payload) => {
      if (name === 'outbox_events' && payload && payload.data && payload.data.status === 'released') {
        await db.collection('orders').where({ _id: 'o-race' }).update({
          data: { status: STATUS.CANCELLED }
        })
        await db.collection('outbox_events').where({ _id: eventId }).update({
          data: { status: 'voided', cancelReason: 'order withdrawn' }
        })
      }
    })
    const recomputed = await moderation.recomputeTarget(db, 'order', 'o-race', 1, silentLog())
    expect(fx.outbox_events[0].status).toBe('voided')
    expect(fx.outbox_events[0].status).not.toBe('released')
    expect(moderation.isPublicApproved(fx.orders[0], 'order')).toBe(false)
    expect(recomputed.error).toBe('outbox_release_failed')
  })

  test('事务提交前只取消订单时重读后只收敛 voided，不得释放', async () => {
    const eventId = outboxIdFor('o-toc')
    const order = {
      _id: 'o-toc', status: STATUS.PUBLISHED,
      moderationState: 'approved', moderationVersion: 1, moderationApprovedVersion: 1
    }
    const fx = {
      orders: [order],
      outbox_events: [{
        _id: eventId, eventId, targetId: 'o-toc', targetVersion: 1, status: 'blocked_moderation'
      }]
    }
    const db = wrapDbBeforeUpdate(fakeDb(fx), async (name, filter, payload) => {
      if (name === 'outbox_events' && payload && payload.data && payload.data.status === 'released') {
        await db.collection('orders').where({ _id: 'o-toc' }).update({
          data: { status: STATUS.CANCELLED }
        })
      }
    })
    const released = await moderation.releaseOrderOutbox(db, order)
    expect(released.released).toBe(false)
    expect(fx.outbox_events[0].status).toBe('voided')
    expect(fx.outbox_events[0].status).not.toBe('released')
    expect(fx.orders[0].status).toBe(STATUS.CANCELLED)
  })
})

describe('listing 末图违规自动下架', () => {
  test('最后一张 risky 摘光后在售商品下架', async () => {
    const fileID = 'cloud://env.x/listings/m1/only.jpg'
    const job = {
      _id: 'job-last', targetType: 'listing', targetId: 'l2', targetVersion: 1,
      kind: 'media', fileID, status: 'risky'
    }
    const fx = {
      listings: [{
        _id: 'l2', status: LISTING_STATUS.ON_SALE, photos: [fileID],
        moderationState: 'pending', moderationVersion: 1, moderationApprovedVersion: null
      }],
      moderation_jobs: [job]
    }
    await moderation.applyRiskDocument(fakeDb(fx), cloudStub(), job, silentLog())
    expect(fx.listings[0].photos).toEqual([])
    expect(fx.listings[0].status).toBe(LISTING_STATUS.OFF_SHELF)
    expect(fx.listings[0].offShelfReason).toContain('照片违规')
  })
})
