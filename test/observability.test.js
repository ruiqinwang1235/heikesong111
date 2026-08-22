// T0-08:关联 ID 从客户端写操作传到云函数/日志/outbox,且事件不含 PII
const { fakeDb } = require('./stubs/fakeDb')

const clientObs = require('../miniprogram/utils/observability')
const serverObs = require('../cloudfunctions/_shared/observability')
const makeLogger = require('../cloudfunctions/_shared/logger')

function capture(method, fn) {
  const lines = []
  const spy = jest.spyOn(console, method).mockImplementation((s) => lines.push(s))
  try { fn() } finally { spy.mockRestore() }
  return lines.map(line => JSON.parse(line))
}

describe('客户端 callFn 关联协议', () => {
  let sent, callFn

  beforeEach(() => {
    jest.resetModules()
    sent = null
    global.wx = {
      cloud: {
        callFunction: async ({ name, data }) => {
          sent = { name, data }
          return { result: { ok: true, orderId: 'o1' } }
        }
      },
      showToast() {}
    }
    callFn = require('../miniprogram/utils/util').callFn
  })
  afterEach(() => { delete global.wx })

  test('写操作自动补 correlationId/requestId,并回传到结果', async () => {
    const res = await callFn('grabOrder', { orderId: 'o1' })
    expect(sent.name).toBe('grabOrder')
    expect(sent.data.orderId).toBe('o1')
    expect(sent.data.correlationId).toMatch(clientObs.ASSOCIATION_ID_PATTERN)
    expect(sent.data.requestId).toMatch(clientObs.ASSOCIATION_ID_PATTERN)
    expect(res.correlationId).toBe(sent.data.correlationId)
    expect(res.requestId).toBe(sent.data.requestId)
    expect(res.ok).toBe(true)
  })

  test('页面已有合法 requestId 不改写,只补 correlationId', async () => {
    const res = await callFn('publishOrder', { requestId: 'req-keep', category: 'repair' })
    expect(sent.data.requestId).toBe('req-keep')
    expect(sent.data.correlationId).toMatch(/^c/)
    expect(res.requestId).toBe('req-keep')
    expect(res.correlationId).toBe(sent.data.correlationId)
  })

  test('读操作不强制生成 requestId', async () => {
    await callFn('getOrders', { action: 'pool' })
    expect(sent.data).toEqual({ action: 'pool' })
    expect(sent.data.requestId).toBeUndefined()
    expect(sent.data.correlationId).toBeUndefined()
  })

  test('业务失败也会回传关联 ID,且不改写调用方原对象', async () => {
    const original = { orderId: 'o1' }
    global.wx.cloud.callFunction = async ({ data }) => {
      sent = data
      return { result: { ok: false, msg: '手慢了' } }
    }
    await expect(callFn('grabOrder', original)).rejects.toMatchObject({
      ok: false,
      msg: '手慢了',
      correlationId: sent.correlationId,
      requestId: sent.requestId
    })
    expect(original.correlationId).toBeUndefined()
    expect(original.requestId).toBeUndefined()
  })
})

describe('服务端事件/指标/outbox 约定', () => {
  const ctx = { correlationId: 'corr-1', requestId: 'req-1' }

  test('resolve/attach 传播同一组 ID', () => {
    const resolved = serverObs.resolveRequestContext({
      correlationId: '  corr-1  ', requestId: 'req-1', phone: '13800138000'
    })
    expect(resolved).toEqual(ctx)
    const result = serverObs.attachIds({ ok: true, orderId: 'o1' }, resolved)
    expect(result).toMatchObject({ ok: true, orderId: 'o1', correlationId: 'corr-1', requestId: 'req-1' })
  })

  test('业务事件继承父 ID,丢弃 OPENID/手机号/地址/fileID', () => {
    const event = serverObs.makeBusinessEvent({
      type: serverObs.EVENT_TYPES.ORDER_PUBLISHED,
      ctx,
      fields: {
        orderId: 'order-1',
        openid: 'oUpF8uMuAJO_M2pxb1Q9zNjWeS6o',
        phone: '13800138000',
        address: '北京市朝阳区建国路88号',
        fileID: 'cloud://env/orders/photo.jpg',
        outcome: 'ok'
      }
    })
    expect(event).toMatchObject({
      type: 'order.published',
      correlationId: 'corr-1',
      requestId: 'req-1',
      orderId: 'order-1',
      outcome: 'ok'
    })
    const serialized = JSON.stringify(event)
    expect(serialized).not.toContain('oUpF8uMuAJO_M2pxb1Q9zNjWeS6o')
    expect(serialized).not.toContain('13800138000')
    expect(serialized).not.toContain('建国路')
    expect(serialized).not.toContain('cloud://')
    expect(event.openid).toBeUndefined()
    expect(event.phone).toBeUndefined()
    expect(event.address).toBeUndefined()
    expect(event.fileID).toBeUndefined()
  })

  test('outbox 记录授权/尝试/API 结果,不把 accepted 写成送达', () => {
    const record = serverObs.makeOutboxRecord({
      ctx,
      kind: 'subscribe.new_order',
      attempt: 2,
      authResult: 'authorized',
      apiResult: 'accepted',
      fields: { orderId: 'order-1', phone: '13800138000' }
    })
    expect(record).toMatchObject({
      kind: 'subscribe.new_order',
      attempt: 2,
      authResult: 'authorized',
      apiResult: 'accepted',
      deliveryClaim: 'not_claimed',
      correlationId: 'corr-1',
      requestId: 'req-1',
      orderId: 'order-1'
    })
    expect(record.delivered).toBeUndefined()
    expect(record.deliveryState).toBeUndefined()
    expect(record.phone).toBeUndefined()
    expect(serverObs.makeOutboxRecord({ ctx, kind: 'x', apiResult: 'delivered' })).toBeNull()
  })

  test('技术指标只接受约定名称,可挂父关联 ID', () => {
    const sample = serverObs.makeMetricSample({
      name: serverObs.METRIC_NAMES.FN_DURATION_MS,
      fn: 'publishOrder',
      value: 120,
      unit: 'ms',
      stat: 'p95',
      window: '1h',
      ctx
    })
    expect(sample).toMatchObject({
      name: 'fn.duration_ms', fn: 'publishOrder', value: 120, unit: 'ms', stat: 'p95',
      correlationId: 'corr-1', requestId: 'req-1'
    })
    expect(serverObs.makeMetricSample({ name: 'wechat.delivered', value: 1, unit: 'count' })).toBeNull()
  })

  test('日志字段继承关联 ID,原始 OPENID/手机号被脱敏', () => {
    const log = makeLogger('publishOrder')
    const rawOpenid = 'oUpF8uMuAJO_M2pxb1Q9zNjWeS6o'
    const [line] = capture('log', () => log.info('order published', serverObs.withIds(ctx, {
      orderId: 'order-1', openid: rawOpenid, phone: '13800138000'
    })))
    expect(line).toMatchObject({
      fn: 'publishOrder',
      orderId: 'order-1',
      correlationId: 'corr-1',
      requestId: 'req-1'
    })
    expect(line.openid).toBe('[REDACTED:subject]')
    expect(line.phone).toBe('[REDACTED:phone]')
    expect(JSON.stringify(line)).not.toContain(rawOpenid)
    expect(JSON.stringify(line)).not.toContain('13800138000')
  })
})

describe('发单/抢单继承父关联 ID', () => {
  const JPEG = () => Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10])
  const NOW = new Date('2026-08-01T02:00:00Z').getTime()

  beforeAll(() => { jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] }) })
  afterAll(() => { jest.useRealTimers() })

  test('publishOrder 响应、订单和 moderation_jobs 继承 correlationId,日志无 PII', async () => {
    jest.resetModules()
    const fx = {
      orders: [], users: [{ openid: 'u1' }], config: [{ _id: 'app' }],
      media_checks: [], moderation_jobs: [], outbox_events: []
    }
    global.__mockDb = fakeDb(fx)
    global.__mockCtx = { OPENID: 'u1' }
    global.__mockDownload = JPEG
    global.__deletedFiles = []
    const cloudStub = require('wx-server-sdk')
    cloudStub.openapi = {
      security: {
        msgSecCheck: async () => ({}),
        mediaCheckAsync: async () => ({ traceId: 'trace-wx-1' })
      },
      subscribeMessage: { send: async () => ({}) }
    }
    const logs = []
    const logSpy = jest.spyOn(console, 'log').mockImplementation((s) => {
      try { logs.push(JSON.parse(s)) } catch (e) { /* ignore */ }
    })
    const { main } = require('../cloudfunctions/publishOrder/index')
    const event = {
      correlationId: 'corr-pub-1',
      requestId: 'req-pub-1',
      category: 'repair',
      desc: '空调开机不制冷,外机不转',
      photos: ['cloud://env.appid/orders/u1/req-pub-1/revision-1/a.jpg'],
      location: { latitude: 23.129112, longitude: 113.264385 },
      address: '天河某小区',
      addressDetail: '3栋502',
      cityName: '广州市',
      expectDate: '2026-08-01',
      slotKey: 'morning',
      phone: '13800138000',
      contactName: '王先生'
    }
    const res = await main(event)
    logSpy.mockRestore()
    delete cloudStub.openapi
    delete global.__mockDb
    delete global.__mockCtx
    delete global.__mockDownload
    delete global.__deletedFiles

    expect(res).toMatchObject({
      ok: true,
      correlationId: 'corr-pub-1',
      requestId: 'req-pub-1'
    })
    expect(fx.orders[0].correlationId).toBe('corr-pub-1')
    expect(fx.orders[0].requestId).toBe('req-pub-1')
    expect(fx.moderation_jobs.length).toBeGreaterThan(0)
    expect(fx.moderation_jobs.every(job => job.correlationId === 'corr-pub-1')).toBe(true)
    expect(fx.moderation_jobs.every(job => job.requestId === 'req-pub-1')).toBe(true)
    const mediaJob = fx.moderation_jobs.find(job => job.kind === 'media')
    expect(mediaJob).toMatchObject({
      correlationId: 'corr-pub-1',
      requestId: 'req-pub-1',
      traceId: 'trace-wx-1'
    })
    expect(fx.outbox_events[0]).toMatchObject({
      correlationId: 'corr-pub-1',
      requestId: 'req-pub-1',
      status: 'blocked_moderation'
    })
    const published = logs.find(line => line.msg === 'order published')
    expect(published).toMatchObject({ correlationId: 'corr-pub-1', requestId: 'req-pub-1' })
    const observable = JSON.stringify({ res, jobs: fx.moderation_jobs, outbox: fx.outbox_events[0], published })
    expect(observable).not.toContain('13800138000')
    expect(observable).not.toContain('王先生')
    expect(observable).not.toContain('3栋502')
  })

  test('grabOrder 成功/冲突响应都回传关联 ID', async () => {
    const FUTURE = () => new Date(Date.now() + 3600 * 1000)
    const fx = {
      orders: [{
        _id: 'o1', status: 'published', userOpenid: 'user-1', cityName: '广州市', cityKey: '广州',
        category: 'repair', publishedAt: new Date(Date.now() - 1000), expectEnd: FUTURE(),
        userPhone: '13800138000', userName: '王先生', address: '某小区', addressDetail: '3栋502',
        orderNo: 'AC1', masterOpenid: '',
        moderationState: 'approved', moderationVersion: 1, moderationApprovedVersion: 1,
        moderationJobIds: ['job-o1']
      }],
      masters: [
        { _id: 'm1', openid: 'master-1', status: 'approved', serviceCity: '广州市',
          categories: ['repair'], memberExpireAt: FUTURE(), realName: '李师傅', phone: '13911112222' },
        { _id: 'm2', openid: 'master-2', status: 'approved', serviceCity: '广州市',
          categories: ['repair'], memberExpireAt: FUTURE(), realName: '张师傅', phone: '13933334444' }
      ],
      config: [{ _id: 'app', adminOpenids: [], tplOrderTaken: '' }]
    }
    const db = fakeDb(fx)
    async function grab(openid, event) {
      jest.resetModules()
      global.__mockDb = db
      global.__mockCtx = { OPENID: openid }
      const { main } = require('../cloudfunctions/grabOrder/index')
      const res = await main(event)
      delete global.__mockDb
      delete global.__mockCtx
      return res
    }
    const ids = { correlationId: 'corr-grab-1', requestId: 'req-grab-1', orderId: 'o1' }
    const first = await grab('master-1', ids)
    const second = await grab('master-2', ids)
    expect(first).toMatchObject({ ok: true, correlationId: 'corr-grab-1', requestId: 'req-grab-1' })
    expect(second).toMatchObject({ ok: false, correlationId: 'corr-grab-1', requestId: 'req-grab-1' })
    expect(JSON.stringify(first)).not.toContain('13911112222')
  })
})
