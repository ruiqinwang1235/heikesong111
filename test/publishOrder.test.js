// publishOrder 发单全闸门行为测试
const fs = require('fs')
const path = require('path')
const { fakeDb } = require('./stubs/fakeDb')

// 北京时间 2026-08-01 10:00(UTC 02:00):当天上午时段(8-12点)仍有效
const NOW = new Date('2026-08-01T02:00:00Z').getTime()
const JPEG = () => Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10])
const fid = (openid, name, requestId = 'req-1', revision = 'revision-1') =>
  `cloud://env.appid/orders/${openid}/${requestId}/${revision}/${name}.jpg`

function baseEvent() {
  return {
    requestId: 'req-1',
    category: 'repair',
    desc: '空调开机不制冷,外机不转',
    photos: [],
    location: { latitude: 23.129112, longitude: 113.264385 },
    address: '天河某小区',
    addressDetail: '3栋502',
    cityName: '广州市',
    expectDate: '2026-08-01',
    slotKey: 'morning',
    phone: '13800138000',
    contactName: '王先生'
  }
}

function fixtures() {
  return { orders: [], users: [{ openid: 'u1' }], config: [{ _id: 'app' }], media_checks: [] }
}

async function publish(event, fx, { msgSec, mediaCheck, download, send, captureError = false } = {}) {
  jest.resetModules()
  global.__mockDb = fakeDb(fx)
  global.__mockCtx = { OPENID: 'u1' }
  global.__mockDownload = download || JPEG
  global.__deletedFiles = []
  const cloudStub = require('wx-server-sdk')
  cloudStub.openapi = {
    security: {
      msgSecCheck: msgSec || (async () => ({})),
      mediaCheckAsync: mediaCheck || (async () => ({ traceId: 'trace-1' }))
    },
    subscribeMessage: { send: send || (async () => ({})) }
  }
  const { main } = require('../cloudfunctions/publishOrder/index')
  let res
  let deleted
  let error
  try {
    res = await main(event)
  } catch (e) {
    if (!captureError) throw e
    error = e
  } finally {
    deleted = global.__deletedFiles
    delete cloudStub.openapi
    delete global.__mockDb
    delete global.__mockCtx
    delete global.__mockDownload
    delete global.__deletedFiles
    delete global.__failNextAdd
    delete global.__failGet
  }
  return { res, deleted, error }
}

async function publishConcurrent(events, fx, { msgSec, mediaCheck, download, send } = {}) {
  jest.resetModules()
  global.__mockDb = fakeDb(fx)
  global.__mockCtx = { OPENID: 'u1' }
  global.__mockDownload = download || JPEG
  global.__deletedFiles = []
  const cloudStub = require('wx-server-sdk')
  cloudStub.openapi = {
    security: {
      msgSecCheck: msgSec || (async () => ({})),
      mediaCheckAsync: mediaCheck || (async () => ({ traceId: 'trace-1' }))
    },
    subscribeMessage: { send: send || (async () => ({})) }
  }
  const { main } = require('../cloudfunctions/publishOrder/index')
  const results = await Promise.all(events.map(event => main(event)))
  delete cloudStub.openapi
  delete global.__mockDb
  delete global.__mockCtx
  delete global.__mockDownload
  delete global.__deletedFiles
  delete global.__failNextAdd
  delete global.__failGet
  return results
}

beforeAll(() => { jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] }) })
afterAll(() => { jest.useRealTimers() })

describe('参数闸门', () => {
  test.each([
    ['缺请求标识', { requestId: '' }, '请求标识'],
    ['请求标识含路径分隔符', { requestId: 'bad/id' }, '请求标识'],
    ['请求标识过长', { requestId: 'a'.repeat(65) }, '请求标识'],
    ['非法品类', { category: 'tv' }, '服务类型'],
    ['描述太短', { desc: '坏了' }, '至少5个字'],
    ['描述超长', { desc: 'x'.repeat(501) }, '太长'],
    ['缺定位', { location: null }, '上门地址'],
    ['缺城市', { cityName: '' }, '城市'],
    ['非法时段 key', { slotKey: 'midnight' }, '期望上门时间'],
    ['日期格式错误', { expectDate: '8月1日' }, '期望上门时间'],
    ['手机号非法', { phone: '12345' }, '手机号'],
    ['照片超6张', { photos: Array.from({ length: 7 }, (_, i) => fid('u1', 'p' + i)) }, '最多6张']
  ])('%s -> 拒绝', async (_label, over, msgPart) => {
    const { res } = await publish(Object.assign(baseEvent(), over), fixtures())
    expect(res.ok).toBe(false)
    expect(res.msg).toContain(msgPart)
  })

  test('期望时段已过 -> 拒绝(昨天上午)', async () => {
    const { res } = await publish(Object.assign(baseEvent(), { expectDate: '2026-07-31' }), fixtures())
    expect(res.ok).toBe(false)
    expect(res.msg).toContain('已过')
  })

  test('超过30天 -> 拒绝', async () => {
    const { res } = await publish(Object.assign(baseEvent(), { expectDate: '2026-09-05' }), fixtures())
    expect(res.ok).toBe(false)
    expect(res.msg).toContain('30天')
  })

  test('第30个北京时间日晚上允许,第31日拒绝', async () => {
    const day30 = await publish(Object.assign(baseEvent(), {
      expectDate: '2026-08-31', slotKey: 'evening'
    }), fixtures())
    const day31 = await publish(Object.assign(baseEvent(), {
      expectDate: '2026-09-01', slotKey: 'evening'
    }), fixtures())
    expect(day30.res.ok).toBe(true)
    expect(day31.res.ok).toBe(false)
    expect(day31.res.msg).toContain('30天')
  })
})

describe('坐标信任边界', () => {
  test.each([
    ['缺经度', { latitude: 23.1 }],
    ['缺纬度', { longitude: 113.2 }],
    ['字符串坐标', { latitude: '23.1', longitude: '113.2' }],
    ['NaN', { latitude: NaN, longitude: 113.2 }],
    ['Infinity', { latitude: 23.1, longitude: Infinity }],
    ['纬度越界', { latitude: 90.01, longitude: 113.2 }],
    ['经度越界', { latitude: 23.1, longitude: -180.5 }]
  ])('%s -> 明确拒绝,不进 Geo.Point / 不写库', async (_label, loc) => {
    const fx = fixtures()
    const { res } = await publish(Object.assign(baseEvent(), { location: loc }), fx)
    expect(res.ok).toBe(false)
    expect(res.msg).toContain('上门地址')
    expect(fx.orders).toHaveLength(0)
  })

  test('边界值 ±90/±180 与合法的 0 值放行', async () => {
    const { res } = await publish(Object.assign(baseEvent(), {
      location: { latitude: 0, longitude: 180 }
    }), fixtures())
    expect(res.ok).toBe(true)
  })
})

describe('日期真实性', () => {
  test.each([
    ['2026-02-31', '2月31日'], ['2026-02-30', '2月30日'], ['2026-04-31', '4月31日'],
    ['2026-00-15', '月份00'], ['2026-13-01', '月份13'],
    ['2026-08-00', '日期00'], ['2026-08-32', '日期32'],
    ['2027-02-29', '非闰年2月29']
  ])('不存在的日期 %s(%s)-> 拒绝,不被 Date.UTC 归一化放行', async (expectDate) => {
    const { res } = await publish(Object.assign(baseEvent(), { expectDate }), fixtures())
    expect(res.ok).toBe(false)
    expect(res.msg).toContain('日期不合法')
  })

  test('闰年 2028-02-29 是真实日期:走后续窗口校验(30天外被拒,而不是日期不合法)', async () => {
    const { res } = await publish(Object.assign(baseEvent(), { expectDate: '2028-02-29' }), fixtures())
    expect(res.ok).toBe(false)
    expect(res.msg).toContain('30天')
  })

  test('合法日期照常建单,expectDate/expectEnd 指同一天', async () => {
    const fx = fixtures()
    const { res } = await publish(Object.assign(baseEvent(), { expectDate: '2026-08-02' }), fx)
    expect(res.ok).toBe(true)
    expect(fx.orders[0].expectDate).toBe('2026-08-02')
    expect(fx.orders[0].expectEnd.getTime()).toBe(Date.UTC(2026, 7, 2, 12 - 8))
  })
})

describe('照片安全闸门', () => {
  test('非本人命名空间的 fileID -> 拒绝(且不删别人的文件)', async () => {
    const ev = Object.assign(baseEvent(), { photos: [fid('someone-else', 'a')] })
    const { res, deleted } = await publish(ev, fixtures())
    expect(res.ok).toBe(false)
    expect(res.msg).toContain('照片校验失败')
    expect(deleted).toEqual([])
  })

  test('伪造扩展名 -> 拒绝', async () => {
    const ev = Object.assign(baseEvent(), { photos: [`cloud://env.appid/orders/u1/x.exe`] })
    const { res } = await publish(ev, fixtures())
    expect(res.ok).toBe(false)
  })

  test('魔数不是图片 -> 拒绝并删除本次上传', async () => {
    const ev = Object.assign(baseEvent(), { photos: [fid('u1', 'a')] })
    const { res, deleted } = await publish(ev, fixtures(), {
      download: () => Buffer.from([0x4D, 0x5A, 0x90, 0x00]) // PE 头伪装 .jpg
    })
    expect(res.ok).toBe(false)
    expect(res.msg).toContain('jpg/png')
    expect(deleted).toEqual(ev.photos)
  })
})

describe('限频与内容安全', () => {
  test('1小时内已发3单 -> 拒绝并清理本次照片', async () => {
    const fx = fixtures()
    fx.orders = [1, 2, 3].map(i => ({ _id: 'o' + i, userOpenid: 'u1', publishedAt: new Date(NOW - 10 * 60 * 1000) }))
    const ev = Object.assign(baseEvent(), { photos: [fid('u1', 'a')] })
    const { res, deleted } = await publish(ev, fx)
    expect(res.ok).toBe(false)
    expect(res.msg).toContain('频繁')
    expect(deleted).toEqual(ev.photos)
  })

  test('文本命中违规(87014)-> 拒绝', async () => {
    const { res } = await publish(baseEvent(), fixtures(), {
      msgSec: async () => { throw { errCode: 87014 } }
    })
    expect(res.ok).toBe(false)
    expect(res.msg).toContain('违规')
  })

  test('内容安全接口自身异常 -> 订单落库但 fail-closed 不公开', async () => {
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    const fx = fixtures()
    const { res } = await publish(baseEvent(), fx, {
      msgSec: async () => { throw { errCode: -1, errMsg: 'timeout' } }
    })
    errSpy.mockRestore()
    expect(res.ok).toBe(true)
    expect(fx.orders[0].moderationState).not.toBe('approved')
    expect(fx.moderation_jobs.some(job => job.kind === 'text' && job.status === 'unknown')).toBe(true)
    expect(fx.outbox_events[0].status).toBe('blocked_moderation')
  })
})

describe('成功路径', () => {
  test('建单字段完整:状态/结构化时段/脱敏相关字段齐备,手机号回填用户档案', async () => {
    const fx = fixtures()
    const ev = Object.assign(baseEvent(), { photos: [fid('u1', 'a')] })
    const { res } = await publish(ev, fx)
    expect(res.ok).toBe(true)
    expect(res.orderNo).toMatch(/^AC\d{10}-\d{8}$/) // AC+年月日时分(10位)-8位随机

    const order = fx.orders[0]
    expect(order.status).toBe('published')
    expect(order.userOpenid).toBe('u1')
    expect(order.expectSlot).toBe('morning')
    expect(order.expectEnd.getTime()).toBe(Date.UTC(2026, 7, 1, 12 - 8))
    expect(order.addressDetail).toBe('3栋502')
    expect(order.reviewed).toBe(false)
    // 手机号回填,下次发单免填
    expect(fx.users[0].phone).toBe('13800138000')
    // 照片送检登记
    expect(fx.media_checks).toHaveLength(1)
    expect(fx.media_checks[0]).toMatchObject({ type: 'order', status: 'pending' })
  })
})

describe('requestId 幂等与确定性副作用', () => {
  const validMaster = (id = 'm1') => ({
    _id: id, openid: id, status: 'approved', cityKey: '广州',
    memberExpireAt: new Date(NOW + 3600 * 1000)
  })

  function notifyFixtures() {
    const fx = fixtures()
    fx.config = [{ _id: 'app', tplNewOrder: 'TPL-NEW' }]
    fx.masters = [validMaster()]
    return fx
  }

  test('首次成功后模拟客户端超时重试:订单、审核任务、通知都只保留一份', async () => {
    const fx = notifyFixtures()
    const ev = Object.assign(baseEvent(), { photos: [fid('u1', 'a')] })
    let mediaCalls = 0
    let sendCalls = 0
    const first = await publish(ev, fx, {
      mediaCheck: async () => {
        mediaCalls++
        return { traceId: 'trace-timeout-retry' }
      },
      send: async () => {
        sendCalls++
        return {}
      }
    })
    const again = await publish(ev, fx, {
      mediaCheck: async () => {
        mediaCalls++
        return { traceId: 'trace-should-not-repeat' }
      },
      send: async () => {
        sendCalls++
        return {}
      }
    })
    expect(first.res.ok).toBe(true)
    expect(again.res).toMatchObject({ ok: true, duplicated: true, orderId: first.res.orderId, orderNo: first.res.orderNo })
    expect(fx.orders).toHaveLength(1)
    expect(fx.media_checks).toHaveLength(1)
    expect(mediaCalls).toBe(1)
    // 带图订单在媒体回调通过前不得外发新单通知
    expect(sendCalls).toBe(0)
    expect(fx.outbox_events[0].status).toBe('blocked_moderation')
  })

  test('同 requestId 但业务 payload 改变 -> 拒绝冲突,不静默返回旧单', async () => {
    const fx = fixtures()
    const first = await publish(baseEvent(), fx)
    const changed = Object.assign(baseEvent(), { desc: '另一台空调已经完全不制冷' })
    const again = await publish(changed, fx)
    expect(first.res.ok).toBe(true)
    expect(again.res.ok).toBe(false)
    expect(again.res.msg).toContain('其他内容')
    expect(fx.orders).toHaveLength(1)
  })

  test('无 requestId 的旧调用每次使用随机兼容键,相同 payload 不永久合并', async () => {
    const fx = fixtures()
    const legacy = baseEvent()
    delete legacy.requestId
    const first = await publish(legacy, fx)
    const second = await publish(Object.assign({}, legacy), fx)
    expect(first.res.ok).toBe(true)
    expect(second.res.ok).toBe(true)
    expect(first.res.orderId).not.toBe(second.res.orderId)
    expect(fx.orders).toHaveLength(2)
    expect(fx.orders[0].requestId).not.toBe(fx.orders[1].requestId)
  })

  test('无 requestId 的旧调用带照片 fail-closed,不删除无法证明归属的文件', async () => {
    const fx = fixtures()
    const legacy = baseEvent()
    delete legacy.requestId
    legacy.photos = [fid('u1', 'legacy-photo')]
    const result = await publish(legacy, fx)
    expect(result.res.ok).toBe(false)
    expect(result.res.msg).toContain('旧客户端')
    expect(result.deleted).toEqual([])
    expect(fx.orders).toHaveLength(0)
  })

  test('两个并发请求只建一单,每张图审核和每个通知目标最多调用一次', async () => {
    const fx = notifyFixtures()
    fx.masters.push(validMaster('m2'))
    const ev = Object.assign(baseEvent(), { photos: [fid('u1', 'parallel')] })
    let mediaCalls = 0
    let sendCalls = 0
    const results = await publishConcurrent([ev, Object.assign({}, ev)], fx, {
      mediaCheck: async () => {
        mediaCalls++
        return { traceId: 'trace-parallel' }
      },
      send: async () => {
        sendCalls++
        return {}
      }
    })
    expect(results.every(r => r.ok)).toBe(true)
    expect(results.map(r => r.orderId)).toEqual([results[0].orderId, results[0].orderId])
    expect(fx.orders).toHaveLength(1)
    expect(fx.media_checks).toHaveLength(1)
    expect(mediaCalls).toBe(1)
    expect(sendCalls).toBe(0)
    const { makeNotifyKey } = require('../cloudfunctions/publishOrder/index')._internals
    expect(fx.orders[0].notificationStates[makeNotifyKey('m1')]).toBe('pending')
    expect(fx.orders[0].notificationStates[makeNotifyKey('m2')]).toBe('pending')
    expect(fx.outbox_events[0].status).toBe('blocked_moderation')
  })

  test('确定性 ID 与 fingerprint 由 OPENID+requestId / 业务 payload 决定', () => {
    const { makeOrderId, makeMediaCheckId, makeRequestFingerprint } = require('../cloudfunctions/publishOrder/index')._internals
    const event = baseEvent()
    expect(makeOrderId('u1', event.requestId)).toBe(makeOrderId('u1', event.requestId))
    expect(makeOrderId('u1', event.requestId)).not.toBe(makeOrderId('u2', event.requestId))
    expect(makeOrderId('u1', event.requestId)).toMatch(/^[0-9a-f]{32}$/)
    expect(makeMediaCheckId(makeOrderId('u1', event.requestId), 'a.jpg'))
      .toBe(makeMediaCheckId(makeOrderId('u1', event.requestId), 'a.jpg'))
    expect(makeRequestFingerprint(event)).not.toBe(makeRequestFingerprint(Object.assign({}, event, { desc: '另一份描述' })))
  })

  test('客户端契约:会话固定 requestId/fileIDs,只在成功分支清缓存', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'miniprogram/pages/publish/publish.js'), 'utf8')
    expect(source).toContain('this._requestId = Date.now().toString(36)')
    expect(source).toContain('requestId: this._requestId')
    expect(source).toContain('Array.isArray(this._uploadedFileIDs)')
    expect(source).toContain('this._uploadedFileIDs.slice()')
    expect(source).toContain('this._uploadedFileIDs = fileIDs.slice()')
    expect(source).toContain('this._photoRevision')
    expect(source).toContain('this.updatePhotoRevision(nextPhotos)')
    expect(source).toContain('cloudPath: `orders/${openid}/${this._requestId}/revision-${photoRevision}/${i}.${imageExt(photoPaths[i])}`')
    expect(source).not.toContain('cloudPath: `orders/${openid}/${Date.now()}')
    expect(source).not.toContain('cloudPath: `orders/${openid}/${this._requestId}/${Date.now()}')
    const cloudPathStart = source.indexOf('cloudPath:')
    const filePathStart = source.indexOf('filePath:', cloudPathStart)
    const cloudPathExpression = source.slice(cloudPathStart, filePathStart)
    expect(cloudPathExpression).toMatch(/this\._requestId.*\bi\b/)
    expect(cloudPathExpression).not.toMatch(/Date\.now|Math\.random/)
    expect(source).toContain('this._uploadHistoryFileIDs')
    expect(source).toContain('this.registerUploadedFiles(fileIDs)')
    expect(source).toContain('REGISTER_UPLOAD_BATCH_SIZE = 6')
    expect(source).toContain('pending.length; i += REGISTER_UPLOAD_BATCH_SIZE')
    expect(source).toContain('fileIDs: batch')
    expect(source).toContain('if (calendarDayOffset(f.date) > 30)')
    expect(source).toContain('Date.UTC(sy, sm - 1, sd, endHour - 8)')
    expect(source).not.toContain('Date.now() + 30 * 24')
    const success = source.indexOf('this._publishSucceeded = true')
    const clear = source.indexOf('this._uploadedFileIDs = null', success)
    const publishCall = source.indexOf("callFn('publishOrder'")
    expect(source.indexOf('this._uploadedFileIDs = fileIDs.slice()')).toBeLessThan(publishCall)
    expect(success).toBeGreaterThan(-1)
    expect(clear).toBeGreaterThan(success)

    const businessReject = source.slice(source.indexOf('if (e && e.ok === false'), source.indexOf('} finally', success))
    expect(businessReject).toContain('e.unknown !== true')
    expect(businessReject).toContain('this._uploadedFileIDs = null')
    expect(businessReject).toContain('this.registerUploadedFiles(submittedFileIDs)')

    const addPhoto = source.slice(source.indexOf('addPhoto()'), source.indexOf('registerUploadedFiles(fileIDs) {'))
    expect(addPhoto).toContain('this.updatePhotoRevision(nextPhotos)')
    expect(addPhoto).not.toMatch(/this\._requestId\s*=/)
    const removePhoto = source.slice(source.indexOf('removePhoto(e)'), source.indexOf('registerUploadedFiles(fileIDs) {'))
    expect(removePhoto).toContain('this.updatePhotoRevision(nextPhotos)')
  })

  test('未知结果后改照片仍复用同 requestId,旧单存在时冲突且不新增订单', async () => {
    const fx = fixtures()
    const original = baseEvent()
    const changed = Object.assign({}, original, { photos: [fid('u1', 'changed-photo')] })
    const first = await publish(original, fx)
    const retry = await publish(changed, fx)
    expect(first.res.ok).toBe(true)
    expect(retry.res.ok).toBe(false)
    expect(retry.res.msg).toContain('其他内容')
    expect(fx.orders).toHaveLength(1)
  })

  test('复用旧 requestId 的照片给新 requestId -> 路径归属拒绝且绝不删除旧订单照片', async () => {
    const fx = fixtures()
    const oldPhoto = fid('u1', 'old-photo', 'old-request')
    const oldEvent = Object.assign(baseEvent(), {
      requestId: 'old-request', photos: [oldPhoto]
    })
    const first = await publish(oldEvent, fx)
    const reused = await publish(Object.assign(baseEvent(), {
      requestId: 'new-request', photos: [oldPhoto]
    }), fx)
    expect(first.res.ok).toBe(true)
    expect(reused.res.ok).toBe(false)
    expect(reused.res.msg).toContain('照片校验失败')
    expect(reused.deleted).toEqual([])
    expect(fx.orders).toHaveLength(1)
    expect(fx.orders[0].photos).toEqual([oldPhoto])
  })

  test('照片路径包含合法片段但前缀不属于 cloud 环境 -> 拒绝且不删除', async () => {
    const fx = fixtures()
    const forgedPhoto = 'https://example.invalid/?path=/orders/u1/req-1/revision-1/forged.jpg'
    const result = await publish(Object.assign(baseEvent(), { photos: [forgedPhoto] }), fx)
    expect(result.res.ok).toBe(false)
    expect(result.res.msg).toContain('照片校验失败')
    expect(result.deleted).toEqual([])
    expect(fx.orders).toHaveLength(0)
  })

  test('requestId 先 trim:带空格和规范值命中同一确定性订单', async () => {
    const fx = fixtures()
    const spaced = Object.assign(baseEvent(), { requestId: '  req-trim  ' })
    const first = await publish(spaced, fx)
    const again = await publish(Object.assign(baseEvent(), { requestId: 'req-trim' }), fx)
    expect(first.res.ok).toBe(true)
    expect(again.res).toMatchObject({ ok: true, duplicated: true, orderId: first.res.orderId })
    expect(fx.orders[0].requestId).toBe('req-trim')
  })

  test('订单读故障不当作不存在,绝不清理可能已被原单引用的照片', async () => {
    const fx = fixtures()
    const ev = Object.assign(baseEvent(), { photos: [fid('u1', 'read-fault')] })
    global.__failGet = name => name === 'orders'
    const result = await publish(ev, fx, { captureError: true })
    expect(result.error).toBeTruthy()
    expect(result.error.message).toContain('db read failed')
    expect(result.deleted).toEqual([])
    expect(fx.orders).toHaveLength(0)
  })

  test('媒体审核外部网络结果未知 -> 封存 unknown,重试不自动重送', async () => {
    const fx = fixtures()
    const ev = Object.assign(baseEvent(), { photos: [fid('u1', 'media-unknown')] })
    let mediaCalls = 0
    const first = await publish(ev, fx, {
      mediaCheck: async () => {
        mediaCalls++
        throw { errCode: -1, errMsg: 'network timeout' }
      }
    })
    const again = await publish(ev, fx, {
      mediaCheck: async () => {
        mediaCalls++
        return { traceId: 'trace-must-not-repeat' }
      }
    })
    expect(first.res.ok).toBe(true)
    expect(again.res).toMatchObject({ ok: true, duplicated: true })
    expect(mediaCalls).toBe(1)
    expect(fx.media_checks).toHaveLength(1)
    expect(fx.media_checks[0].status).toBe('unknown')
  })

  test('建单写入明确失败后重试收敛为一单', async () => {
    const fx = fixtures()
    const ev = Object.assign(baseEvent(), { photos: [fid('u1', 'write-failure')] })
    global.__failNextAdd = true
    const first = await publish(ev, fx)
    const again = await publish(ev, fx)
    expect(first.res.ok).toBe(false)
    expect(first.deleted).toEqual([])
    expect(again.res.ok).toBe(true)
    expect(fx.orders).toHaveLength(1)
  })

  test('add 抛错且后续读故障 -> 写入结果未知,不删照片;同 requestId 后续仍可收敛', async () => {
    const fx = fixtures()
    const ev = Object.assign(baseEvent(), { photos: [fid('u1', 'write-unknown')] })
    let orderReads = 0
    global.__failNextAdd = true
    global.__failGet = name => name === 'orders' && ++orderReads === 2
    const first = await publish(ev, fx)
    const again = await publish(ev, fx)
    expect(first.res).toMatchObject({ ok: false })
    expect(first.res.msg).toContain('未知')
    expect(first.res.unknown).toBe(true)
    expect(first.deleted).toEqual([])
    expect(again.res.ok).toBe(true)
    expect(fx.orders).toHaveLength(1)
  })

  test('通知明确拒绝可重试,网络未知结果封存 unknown 不自动重发', async () => {
    const fx = notifyFixtures()
    const ev = baseEvent()
    let knownCalls = 0
    const rejected = await publish(ev, fx, {
      send: async () => {
        knownCalls++
        throw { errCode: 43101, errMsg: 'user has no subscription' }
      }
    })
    const recovered = await publish(ev, fx, {
      send: async () => {
        knownCalls++
        return {}
      }
    })
    expect(rejected.res.ok).toBe(true)
    expect(recovered.res.ok).toBe(true)
    expect(knownCalls).toBe(2)
    const { makeNotifyKey } = require('../cloudfunctions/publishOrder/index')._internals
    expect(fx.orders[0].notificationStates[makeNotifyKey('m1')]).toBe('sent')

    const fxUnknown = notifyFixtures()
    let unknownCalls = 0
    await publish(ev, fxUnknown, {
      send: async () => {
        unknownCalls++
        throw { errCode: -1, errMsg: 'network timeout' }
      }
    })
    await publish(ev, fxUnknown, {
      send: async () => {
        unknownCalls++
        return {}
      }
    })
    expect(unknownCalls).toBe(1)
    expect(fxUnknown.orders[0].notificationStates[makeNotifyKey('m1')]).toBe('unknown')
  })

  test('通知计划查询故障持久化 unavailable,重试不伪装成确定无目标', async () => {
    const fx = notifyFixtures()
    let sendCalls = 0
    global.__failGet = name => name === 'config'
    const first = await publish(baseEvent(), fx, {
      send: async () => { sendCalls++; return {} }
    })
    expect(first.res.ok).toBe(true)
    expect(fx.orders[0]).toMatchObject({
      notificationPlanState: 'unavailable',
      notificationTargets: [],
      notificationStates: {}
    })
    expect(fx.orders[0].notificationPlanError).toContain('db read failed')

    const again = await publish(baseEvent(), fx, {
      send: async () => { sendCalls++; return {} }
    })
    expect(again.res).toMatchObject({ ok: true, duplicated: true })
    expect(sendCalls).toBe(0)
    expect(fx.orders[0].notificationPlanState).toBe('unavailable')
  })
})

describe('订单号按北京时间生成,不依赖宿主时区', () => {
  const { makeOrderNo } = require('../cloudfunctions/publishOrder/index')._internals

  test('UTC 环境下北京时间 14:00 的单号时间部分仍是 1400', () => {
    // 2026-08-08 06:00 UTC = 北京 14:00
    expect(makeOrderNo(Date.UTC(2026, 7, 8, 6, 0))).toMatch(/^AC2608081400-\d{8}$/)
  })

  test('跨日:北京时间 00:30 不会生成前一天日期', () => {
    // 2026-07-31 16:30 UTC = 北京 2026-08-01 00:30
    expect(makeOrderNo(Date.UTC(2026, 6, 31, 16, 30))).toMatch(/^AC2608010030-\d{8}$/)
  })

  test('发单落库的单号与 publishedAt 的北京时间口径一致', async () => {
    // 测试时钟 2026-08-01T02:00:00Z = 北京 10:00
    const fx = fixtures()
    const { res } = await publish(baseEvent(), fx)
    expect(res.orderNo).toMatch(/^AC2608011000-\d{8}$/)
  })
})

describe('新单通知轮转选取', () => {
  const validMaster = (id, city) => ({
    _id: id, openid: id, status: 'approved', cityKey: city,
    memberExpireAt: new Date(NOW + 3600 * 1000)
  })

  test('同城有效会员被选中即打卡 lastNotifiedAt;异城/过期不选;模板未配置不打扰', async () => {
    const fx = fixtures()
    fx.config = [{ _id: 'app', tplNewOrder: 'TPL-NEW' }]
    fx.masters = [
      validMaster('m1', '广州'),
      validMaster('m2', '广州'),
      validMaster('m3', '深圳'),                                                                 // 异城
      Object.assign(validMaster('m4', '广州'), { memberExpireAt: new Date(NOW - 1000) })          // 会员过期
    ]
    const sent = []
    const { res } = await publish(baseEvent(), fx, { send: async (m) => { sent.push(m.touser); return {} } })
    expect(res.ok).toBe(true)
    // fakeDb 的 orderBy 是空操作,选取顺序不可断言,只断言选中集合与打卡
    expect(sent.sort()).toEqual(['m1', 'm2'])
    expect(fx.masters[0].lastNotifiedAt).toBeDefined()
    expect(fx.masters[1].lastNotifiedAt).toBeDefined()
    expect(fx.masters[2].lastNotifiedAt).toBeUndefined()
    expect(fx.masters[3].lastNotifiedAt).toBeUndefined()

    // 模板未配置:不查询不打扰,发单照常成功
    const fx2 = fixtures()
    fx2.masters = [validMaster('m1', '广州')]
    const sent2 = []
    const r2 = await publish(baseEvent(), fx2, { send: async (m) => { sent2.push(m.touser); return {} } })
    expect(r2.res.ok).toBe(true)
    expect(sent2).toEqual([])
  })
})
