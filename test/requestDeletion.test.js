// 删除申请:随机工单 ID、伪名主体、密钥缺失 fail-closed、不把 OPENID 写入新工单
const { fakeDb } = require('./stubs/fakeDb')
const { prepareSubject } = require('../cloudfunctions/_shared/keyEscrow')
const { MATRIX_VERSION } = require('../cloudfunctions/_shared/deletionMatrix')

const KEY = 't006-deletion-pseudonym-key-32bytes!'
const U = 'user-x'

async function callReq(fx, openid = U) {
  jest.resetModules()
  global.__mockDb = fakeDb(fx)
  global.__mockCtx = { OPENID: openid }
  const { main } = require('../cloudfunctions/requestDeletion/index')
  const res = await main()
  delete global.__mockDb
  delete global.__mockCtx
  return res
}

let inheritedKey
beforeEach(() => {
  inheritedKey = process.env.DELETION_PSEUDONYM_KEY
  process.env.DELETION_PSEUDONYM_KEY = KEY
})
afterEach(() => {
  if (inheritedKey === undefined) delete process.env.DELETION_PSEUDONYM_KEY
  else process.env.DELETION_PSEUDONYM_KEY = inheritedKey
})

describe('requestDeletion 随机工单与伪名主体', () => {
  test('新申请使用随机工单 ID,只存 subjectId,并追加申请账本', async () => {
    const fx = { deletion_requests: [], masters: [], key_escrow: [], audit_ledger: [], config: [] }
    const r = await callReq(fx)
    expect(r.ok).toBe(true)
    expect(r.already).toBe(false)
    expect(r.requestId).toMatch(/^del_[a-f0-9]{32}$/)
    expect(r.requestId).not.toBe(U)
    expect(fx.deletion_requests).toHaveLength(1)
    const ticket = fx.deletion_requests[0]
    expect(ticket._id).toBe(r.requestId)
    expect(ticket.openid).toBeUndefined()
    expect(ticket.subjectId).toMatch(/^sub_v1_[a-f0-9]{64}$/)
    expect(ticket.status).toBe('open')
    expect(ticket.policyVersion).toBe(MATRIX_VERSION)
    expect(fx.key_escrow).toHaveLength(1)
    expect(JSON.stringify(fx.key_escrow[0])).not.toContain(U)
    expect(fx.audit_ledger).toHaveLength(1)
    expect(fx.audit_ledger[0].action).toBe('deletion.request')
    expect(fx.audit_ledger[0].subjectId).toBe(ticket.subjectId)
    expect(JSON.stringify(fx.audit_ledger)).not.toContain(U)
  })

  test('同一主体重复申请:返回 already,不新建工单,不重复账本', async () => {
    const fx = { deletion_requests: [], masters: [], key_escrow: [], audit_ledger: [], config: [] }
    const first = await callReq(fx)
    const second = await callReq(fx)
    expect(second.already).toBe(true)
    expect(second.requestId).toBe(first.requestId)
    expect(fx.deletion_requests).toHaveLength(1)
    expect(fx.audit_ledger).toHaveLength(1)
  })

  test('closed 后再次申请:新建随机工单,旧单保持 closed', async () => {
    const prepared = prepareSubject(U)
    const fx = {
      deletion_requests: [{ _id: 'del_old', subjectId: prepared.subjectId, status: 'closed' }],
      masters: [],
      key_escrow: [],
      audit_ledger: [],
      config: []
    }
    const r = await callReq(fx)
    expect(r.already).toBe(false)
    expect(r.requestId).not.toBe('del_old')
    expect(fx.deletion_requests).toHaveLength(2)
    const old = fx.deletion_requests.find(row => row._id === 'del_old')
    const neu = fx.deletion_requests.find(row => row._id === r.requestId)
    expect(old.status).toBe('closed')
    expect(neu.status).toBe('open')
    expect(neu.subjectId).toBe(prepared.subjectId)
  })

  test('兼容旧工单:_id/openid 仍为 OPENID 时重复申请不重置', async () => {
    const fx = {
      deletion_requests: [{ _id: U, openid: U, status: 'pending_retry' }],
      masters: []
    }
    const r = await callReq(fx)
    expect(r.already).toBe(true)
    expect(fx.deletion_requests).toHaveLength(1)
    expect(fx.deletion_requests[0].status).toBe('pending_retry')
  })

  test('管理员申请会标记交接要求,仍只存伪名', async () => {
    const fx = {
      deletion_requests: [],
      masters: [],
      key_escrow: [],
      audit_ledger: [],
      config: [{ _id: 'app', adminOpenids: [U] }]
    }
    const r = await callReq(fx)
    expect(r.ok).toBe(true)
    expect(r.adminHandoverRequired).toBe(true)
    expect(fx.deletion_requests[0].isAdmin).toBe(true)
    expect(fx.deletion_requests[0].openid).toBeUndefined()
  })
})

describe('密钥托管缺失 fail-closed', () => {
  test('没有伪名化密钥时拒绝新建工单,不写原始 OPENID', async () => {
    delete process.env.DELETION_PSEUDONYM_KEY
    const fx = { deletion_requests: [], masters: [] }
    const r = await callReq(fx)
    expect(r.ok).toBe(false)
    expect(r.code).toBe('KEY_ESCROW_UNAVAILABLE')
    expect(fx.deletion_requests).toHaveLength(0)
  })
})
