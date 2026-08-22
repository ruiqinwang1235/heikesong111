// mediaCheckCallback 只做 HMAC fail-closed capture;业务处置由 worker 认领。
const { fakeDb } = require('./stubs/fakeDb')
const { LISTING_STATUS } = require('../cloudfunctions/_shared/biz')
const moderation = require('../cloudfunctions/_shared/moderation')

const HMAC_KEY = 'moderation-callback-hmac-key-32bytes!!'
const fid = (ns, o, n) => `cloud://env.x/${ns}/${o}/${n}.jpg`

function signed(payload) {
  const event = Object.assign({}, payload)
  event.signature = moderation.signCallbackEnvelope(event, HMAC_KEY)
  return event
}

async function callCb(event, fx) {
  jest.resetModules()
  process.env.MODERATION_CALLBACK_HMAC_KEY = HMAC_KEY
  global.__mockDb = fakeDb(fx)
  const { main } = require('../cloudfunctions/mediaCheckCallback/index')
  const res = await main(event)
  delete global.__mockDb
  return res
}

beforeAll(() => { process.env.MODERATION_CALLBACK_HMAC_KEY = HMAC_KEY })
afterAll(() => { delete process.env.MODERATION_CALLBACK_HMAC_KEY })

describe('capture-only 边界', () => {
  test('缺签名/伪造签名拒绝且不写收件箱', async () => {
    const fx = { moderation_callback_inbox: [] }
    expect(await callCb({ trace_id: 't1', result: { suggest: 'pass' } }, fx)).toContain('rejected')
    expect(await callCb({
      trace_id: 't1', result: { suggest: 'pass' }, signature: 'ab'
    }, fx)).toContain('rejected')
    expect(fx.moderation_callback_inbox).toHaveLength(0)
  })

  test('合法 HMAC 只落收件箱,不改业务文档、不删文件', async () => {
    const f = fid('listings', 'm1', 'a')
    const fx = {
      moderation_callback_inbox: [],
      listings: [{ _id: 'l1', status: LISTING_STATUS.ON_SALE, photos: [f] }]
    }
    global.__deletedFiles = []
    const res = await callCb(signed({ trace_id: 't1', result: { suggest: 'risky', label: 20001 } }), fx)
    const deleted = global.__deletedFiles
    delete global.__deletedFiles
    expect(res).toContain('captured: t1')
    expect(fx.moderation_callback_inbox).toHaveLength(1)
    expect(fx.moderation_callback_inbox[0]).toMatchObject({
      traceId: 't1', suggest: 'risky', status: 'queued'
    })
    expect(fx.moderation_callback_inbox[0].payload).toBeUndefined()
    expect(fx.listings[0].photos).toEqual([f])
    expect(deleted).toEqual([])
  })

  test('重复信封幂等 capture,不重复写', async () => {
    const fx = { moderation_callback_inbox: [] }
    const event = signed({ trace_id: 't2', result: { suggest: 'pass' } })
    expect(await callCb(event, fx)).toContain('captured: t2')
    expect(await callCb(event, fx)).toContain('captured duplicate: t2')
    expect(fx.moderation_callback_inbox).toHaveLength(1)
  })
})
