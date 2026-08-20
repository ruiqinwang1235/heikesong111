// 结构化日志:固定字段、关联键、递归 PII 脱敏和不可序列化输入守护
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const makeLogger = require('../cloudfunctions/_shared/logger')

const HMAC_ENV = 'LOG_PII_HMAC_KEY'

function capture(method, fn) {
  const lines = []
  const spy = jest.spyOn(console, method).mockImplementation((s) => lines.push(s))
  try { fn() } finally { spy.mockRestore() }
  return lines.map(line => JSON.parse(line))
}

let inheritedHmacKey
beforeEach(() => {
  inheritedHmacKey = process.env[HMAC_ENV]
  delete process.env[HMAC_ENV]
})

afterEach(() => {
  if (inheritedHmacKey === undefined) delete process.env[HMAC_ENV]
  else process.env[HMAC_ENV] = inheritedHmacKey
})

describe('输出格式与 PII 守护', () => {
  const log = makeLogger('testFn')

  test('info:保留固定字段和安全业务字段,缺少密钥时主体 fail-safe 脱敏', () => {
    const rawOpenid = 'o-user-raw-001'
    const [line] = capture('log', () => log.info('grab success', {
      orderId: 'o1', openid: rawOpenid, masterId: rawOpenid, ms: 42
    }))
    expect(line).toMatchObject({ level: 'info', fn: 'testFn', msg: 'grab success', orderId: 'o1', ms: 42 })
    expect(line.openid).toBe('[REDACTED:subject]')
    expect(line.masterId).toBe('[REDACTED:subject]')
    expect(JSON.stringify(line)).not.toContain(rawOpenid)
    expect(new Date(line.ts).getTime()).not.toBeNaN()
  })

  test('error:原生 Error 与微信云开发错误对象都能诊断且不泄露敏感值', () => {
    const rawPhone = '13800138000'
    const rawFileId = 'cloud://env-1/orders/o-user-raw-001/photo.jpg'
    const native = new Error(`native fail phone=${rawPhone} file=${rawFileId}`)
    native.openid = 'o-error-raw-001'
    native.details = { phone: rawPhone, address: '北京市朝阳区建国路88号' }
    native.cause = native
    const [a] = capture('error', () => log.error('boom', { orderId: 'o1' }, native))
    expect(a.err).toMatchObject({ name: 'Error' })
    expect(a.err.errMsg).toContain('[REDACTED:phone]')
    expect(a.err.errCode).toBeUndefined()
    expect(a.err.openid).toBe('[REDACTED:subject]')
    expect(a.err.details).toEqual({ phone: '[REDACTED:phone]', address: '[REDACTED:address]' })
    expect(a.err.cause).toBe('[Circular]')
    expect(JSON.stringify(a)).not.toContain(rawPhone)
    expect(JSON.stringify(a)).not.toContain(rawFileId)

    const [b] = capture('error', () => log.error('boom', {}, { errCode: 87014, errMsg: 'risky content' }))
    expect(b.err).toEqual({ errCode: 87014, errMsg: 'risky content' })
  })

  test('递归处理嵌套对象、数组和字符串中的手机号、地址、fileID/临时 URL', () => {
    const rawOpenid = 'o-nested-raw-001'
    const rawPhone = '13800138000'
    const rawAddress = '北京市朝阳区建国路88号'
    const rawFileId = 'cloud://env-1/orders/o-nested-raw-001/photo.jpg'
    const rawUrl = 'https://env-1.tcb.qcloud.la/orders/o-nested-raw-001/photo.jpg?sign=secret'
    const [line] = capture('log', () => log.info('payload', {
      nested: {
        openid: rawOpenid,
        contact: { phone: rawPhone, address: rawAddress },
        notes: [`联系电话 ${rawPhone}`, `地址：${rawAddress}`, rawFileId, rawUrl]
      },
      array: [{ fileID: rawFileId }, `请联系 ${rawPhone}`],
      safe: { requestId: 'req-1', correlationId: 'corr-1', orderId: 'o1' }
    }))
    const serialized = JSON.stringify(line)
    expect(serialized).not.toContain(rawOpenid)
    expect(serialized).not.toContain(rawPhone)
    expect(serialized).not.toContain(rawAddress)
    expect(serialized).not.toContain(rawFileId)
    expect(serialized).not.toContain(rawUrl)
    expect(line.nested.openid).toBe('[REDACTED:subject]')
    expect(line.nested.contact).toEqual({ phone: '[REDACTED:phone]', address: '[REDACTED:address]' })
    expect(line.nested.notes[0]).toContain('[REDACTED:phone]')
    expect(line.nested.notes[1]).toContain('[REDACTED:address]')
    expect(line.nested.notes[2]).toBe('[REDACTED:file]')
    expect(line.nested.notes[3]).toBe('[REDACTED:url]')
    expect(line.array[0].fileID).toBe('[REDACTED:file]')
    expect(line.safe).toEqual({ requestId: 'req-1', correlationId: 'corr-1', orderId: 'o1' })
  })

  test('保留 requestId/correlationId/traceId 与业务 ID,且 fields 不能覆盖固定字段', () => {
    const [line] = capture('log', () => log.info('real message', {
      level: 'fake', fn: 'fake', msg: 'fake', ts: 'fake',
      requestId: 'req-42', correlationId: 'corr-42', traceId: 'trace-42',
      orderId: 'order-42', listingId: 'listing-42', targetId: 'media-target-42'
    }))
    expect(line).toMatchObject({
      level: 'info', fn: 'testFn', msg: 'real message',
      requestId: 'req-42', correlationId: 'corr-42', traceId: 'trace-42',
      orderId: 'order-42', listingId: 'listing-42', targetId: 'media-target-42'
    })
    expect(line.ts).not.toBe('fake')
  })

  test('规范化识别主体关联键变体,显式安全业务 ID 优先', () => {
    const rawSubject = 'o-key-variant-raw-001'
    const [line] = capture('log', () => log.info('key variants', {
      operator_id: rawSubject,
      seller_id: rawSubject,
      user_id: rawSubject,
      removed_by: rawSubject,
      owner: rawSubject,
      ownerId: rawSubject,
      createdBy: rawSubject,
      updated_by: rawSubject,
      subjectId: rawSubject,
      order_id: 'order-safe-1',
      request_id: 'request-safe-1',
      target_id: 'target-safe-1'
    }))
    for (const key of ['operator_id', 'seller_id', 'user_id', 'removed_by', 'owner',
      'ownerId', 'createdBy', 'updated_by', 'subjectId']) {
      expect(line[key]).toBe('[REDACTED:subject]')
    }
    expect(line.order_id).toBe('order-safe-1')
    expect(line.request_id).toBe('request-safe-1')
    expect(line.target_id).toBe('target-safe-1')
    expect(JSON.stringify(line)).not.toContain(rawSubject)
  })

  test('有密钥时使用带命名空间的 HMAC-SHA256 稳定伪名,仍不输出原值', () => {
    const rawOpenid = 'o-stable-raw-001'
    process.env[HMAC_ENV] = 'short-secret'
    const [weak] = capture('log', () => log.info('weak key', { openid: rawOpenid }))
    expect(weak.openid).toBe('[REDACTED:subject]')

    process.env[HMAC_ENV] = 'unit-test-hmac-secret-0123456789abcdef'
    const [a] = capture('log', () => log.info('one', { openid: rawOpenid, operator: rawOpenid }))
    const [b] = capture('log', () => log.info('two', { openid: rawOpenid }))
    const expected = `hmac-sha256:${crypto.createHmac('sha256', process.env[HMAC_ENV])
      .update(`subject:${rawOpenid}`, 'utf8').digest('hex')}`
    expect(a.openid).toBe(expected)
    expect(a.operator).toBe(expected)
    expect(b.openid).toBe(expected)
    expect(a.openid).not.toContain(rawOpenid)
    expect(a.openid).not.toMatch(/^[a-f0-9]{64}$/)
  })

  test('循环引用、BigInt 和抛异常 getter 不会把业务打挂', () => {
    const cyc = { requestId: 'req-cycle' }
    cyc.self = cyc
    const broken = {}
    Object.defineProperty(broken, 'phone', {
      enumerable: true,
      get: () => { throw new Error('getter should not escape') }
    })
    expect(() => capture('log', () => log.info('weird', {
      cyc, broken, count: 1n, callback: () => 'not serializable'
    }))).not.toThrow()
    const [line] = capture('log', () => log.info('weird', {
      cyc, broken, count: 1n, callback: () => 'not serializable'
    }))
    expect(line.cyc.self).toBe('[Circular]')
    expect(line.broken.phone).toBe('[unavailable]')
    expect(line.count).toBe('1n')
    expect(line.callback).toBe('[function]')
  })

  test('带自有 __proto__ 字段的对象不会污染日志对象或 Object.prototype', () => {
    const polluted = JSON.parse('{"__proto__":{"polluted":"raw"},"requestId":"req-proto"}')
    expect({}.polluted).toBeUndefined()
    const [line] = capture('log', () => log.info('prototype', { polluted }))
    expect({}.polluted).toBeUndefined()
    expect(line.polluted.__proto__).toEqual({ polluted: 'raw' })
    expect(line.polluted.requestId).toBe('req-proto')
    expect(line.requestId).toBeUndefined()
  })

  test('warn 走 console.warn;省略 fields/err 不报错', () => {
    const [line] = capture('warn', () => log.warn('heads up'))
    expect(line).toMatchObject({ level: 'warn', fn: 'testFn', msg: 'heads up' })
    expect(line.err).toBeUndefined()
  })
})

describe('采用守护:关键函数已迁移(验收)', () => {
  const read = (fn) => fs.readFileSync(path.join(__dirname, '..', 'cloudfunctions', fn, 'index.js'), 'utf8')

  test.each(['grabOrder', 'publishOrder', 'cronTimeout', 'publishListing', 'getListings', 'updateListing'])('%s 使用 logger 且无裸 console.*', (fn) => {
    const src = read(fn)
    expect(src).toMatch(/require\('\.\/logger'\)/)
    expect(src).not.toMatch(/console\.(log|warn|error)/)
  })

  test('订单相关日志带 orderId 关联键(全链路检索的前提)', () => {
    for (const fn of ['grabOrder', 'publishOrder']) {
      expect(read(fn)).toMatch(/log\.(info|warn|error)\('[^']+',\s*\{[^}]*orderId/)
    }
  })

  test('商品相关日志带 listingId 关联键(买空调频道同口径)', () => {
    for (const fn of ['publishListing', 'getListings', 'updateListing']) {
      expect(read(fn)).toMatch(/log\.(info|warn|error)\('[^']+',\s*\{[^}]*listingId/)
    }
  })
})
