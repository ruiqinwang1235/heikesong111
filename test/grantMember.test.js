// grantMember 会员开通:requestId 幂等+ 顺延日期计算()+ 金额口径()
const { fakeDb } = require('./stubs/fakeDb')

const NOW = new Date('2026-08-01T12:00:00Z').getTime()
const DAY = 24 * 3600 * 1000

function fixtures(masterOver = {}) {
  return {
    config: [{ _id: 'app', adminOpenids: ['admin-1', 'admin-2'] }],
    masters: [Object.assign({ _id: 'M1', openid: 'master-1', status: 'approved', realName: '李师傅', memberExpireAt: null }, masterOver)],
    member_logs: []
  }
}

async function grant(params, fx, openid = 'admin-1') {
  jest.resetModules()
  global.__mockDb = fakeDb(fx)
  global.__mockCtx = { OPENID: openid }
  const { main } = require('../cloudfunctions/admin/index')
  const res = await main(Object.assign({ action: 'grantMember' }, params))
  delete global.__mockDb
  delete global.__mockCtx
  return res
}

async function grantConcurrent(params, fx, openid = 'admin-1') {
  jest.resetModules()
  global.__mockDb = fakeDb(fx)
  global.__mockCtx = { OPENID: openid }
  const { main } = require('../cloudfunctions/admin/index')
  try {
    return await Promise.all([
      main(Object.assign({ action: 'grantMember' }, params)),
      main(Object.assign({ action: 'grantMember' }, params))
    ])
  } finally {
    delete global.__mockDb
    delete global.__mockCtx
  }
}

beforeAll(() => { jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] }) })
afterAll(() => { jest.useRealTimers() })

describe('权限与参数闸门', () => {
  test('非管理员调用:拒绝', async () => {
    const r = await grant({ masterId: 'M1', months: 3, amount: 100, requestId: 'r1' }, fixtures(), 'not-admin')
    expect(r.ok).toBe(false)
    expect(r.msg).toContain('无管理权限')
  })
  test.each([
    ['月数为0', { masterId: 'M1', months: 0, amount: 100, requestId: 'r1' }, '月数'],
    ['月数超36', { masterId: 'M1', months: 37, amount: 100, requestId: 'r1' }, '月数'],
    ['缺 requestId', { masterId: 'M1', months: 3, amount: 100 }, '请求标识'],
    ['备注非字符串', { masterId: 'M1', months: 3, amount: 100, requestId: 'r1', note: 123 }, '备注格式'],
    ['金额空串(区分免费0元)', { masterId: 'M1', months: 3, amount: '', requestId: 'r1' }, '实收金额'],
    ['金额为负', { masterId: 'M1', months: 3, amount: -1, requestId: 'r1' }, '金额不合法']
  ])('%s -> 拒绝', async (_label, params, msgPart) => {
    const r = await grant(params, fixtures())
    expect(r.ok).toBe(false)
    expect(r.msg).toContain(msgPart)
  })
  test('未过审的师傅不能开通', async () => {
    const r = await grant({ masterId: 'M1', months: 3, amount: 100, requestId: 'r1' }, fixtures({ status: 'pending' }))
    expect(r.ok).toBe(false)
    expect(r.msg).toContain('入驻审核')
  })
  test('免费开通 0 元是合法的(与"没填"可区分)', async () => {
    const fx = fixtures()
    const r = await grant({ masterId: 'M1', months: 1, amount: 0, requestId: 'r1' }, fx)
    expect(r.ok).toBe(true)
    expect(fx.member_logs[0].amount).toBe(0)
  })
})

describe('顺延日期计算(1个月=30天口径)', () => {
  test('无会员记录:从现在起 +3×30 天', async () => {
    const fx = fixtures()
    const r = await grant({ masterId: 'M1', months: 3, amount: 300, requestId: 'r1' }, fx)
    expect(r.ok).toBe(true)
    expect(new Date(fx.masters[0].memberExpireAt).getTime()).toBe(NOW + 90 * DAY)
  })
  test('会员未到期:在原到期日基础上顺延(续费不吃亏)', async () => {
    const future = new Date(NOW + 10 * DAY)
    const fx = fixtures({ memberExpireAt: future })
    await grant({ masterId: 'M1', months: 1, amount: 100, requestId: 'r1' }, fx)
    expect(new Date(fx.masters[0].memberExpireAt).getTime()).toBe(NOW + 40 * DAY)
  })
  test('会员已过期:从现在起算,不从过期日起算', async () => {
    const past = new Date(NOW - 100 * DAY)
    const fx = fixtures({ memberExpireAt: past })
    await grant({ masterId: 'M1', months: 1, amount: 100, requestId: 'r1' }, fx)
    expect(new Date(fx.masters[0].memberExpireAt).getTime()).toBe(NOW + 30 * DAY)
  })
})

describe('auditMaster 前置态条件更新', () => {
  async function audit(params, fx) {
    jest.resetModules()
    global.__mockDb = fakeDb(fx)
    global.__mockCtx = { OPENID: 'admin-1' }
    const { main } = require('../cloudfunctions/admin/index')
    const res = await main(Object.assign({ action: 'auditMaster' }, params))
    delete global.__mockDb
    delete global.__mockCtx
    return res
  }

  test('资质审核未收敛时禁止静默通过', async () => {
    const fx = fixtures({ status: 'pending' })
    const r = await audit({ masterId: 'M1', pass: true }, fx)
    expect(r.ok).toBe(false)
    expect(r.msg).toContain('审核')
    expect(fx.masters[0].status).toBe('pending')
  })

  test('pending 可通过;再审同一人命中 0 行拒绝,状态不被覆盖', async () => {
    const fx = fixtures({
      status: 'pending',
      qualificationModerationState: 'approved',
      qualificationModerationVersion: 1,
      qualificationModerationApprovedVersion: 1,
      qualificationModerationJobIds: ['q1']
    })
    const r1 = await audit({ masterId: 'M1', pass: true }, fx)
    expect(r1.ok).toBe(true)
    expect(fx.masters[0].status).toBe('approved')

    const r2 = await audit({ masterId: 'M1', pass: false, reason: '重复驳回' }, fx)
    expect(r2.ok).toBe(false)
    expect(r2.msg).toContain('已被处理')
    expect(fx.masters[0].status).toBe('approved') // 不被第二次操作改写
  })

  test('驳回写入原因', async () => {
    const fx = fixtures({ status: 'pending' })
    const r = await audit({ masterId: 'M1', pass: false, reason: '照片模糊' }, fx)
    expect(r.ok).toBe(true)
    expect(fx.masters[0].status).toBe('rejected')
    expect(fx.masters[0].rejectReason).toBe('照片模糊')
  })
})

describe('requestId 幂等(:失败重试不能重复延长会员)', () => {
  test('同一 requestId 第二次提交:幂等成功,到期日不再变,日志只有一条', async () => {
    const fx = fixtures()
    const p = { masterId: 'M1', months: 3, amount: 300, requestId: 'same-req' }
    const r1 = await grant(p, fx)
    const afterFirst = new Date(fx.masters[0].memberExpireAt).getTime()
    const r2 = await grant(p, fx)
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    expect(r2.duplicated).toBe(true)
    expect(new Date(r2.memberExpireAt).getTime()).toBe(afterFirst)
    expect(new Date(fx.masters[0].memberExpireAt).getTime()).toBe(afterFirst)
    expect(fx.member_logs).toHaveLength(1)
  })
  test('不同 requestId:正常累计两次', async () => {
    const fx = fixtures()
    await grant({ masterId: 'M1', months: 1, amount: 100, requestId: 'r1' }, fx)
    await grant({ masterId: 'M1', months: 1, amount: 100, requestId: 'r2' }, fx)
    expect(new Date(fx.masters[0].memberExpireAt).getTime()).toBe(NOW + 60 * DAY)
    expect(fx.member_logs).toHaveLength(2)
  })
  test('同 requestId 不同操作人:作用域隔离,不会把另一管理员的账误判为重复', async () => {
    const fx = fixtures()
    const p = { masterId: 'M1', months: 1, amount: 100, requestId: 'operator-scoped' }
    await grant(p, fx, 'admin-1')
    const second = await grant(p, fx, 'admin-2')
    expect(second.ok).toBe(true)
    expect(second.duplicated).toBeUndefined()
    expect(fx.member_logs).toHaveLength(2)
    expect(new Date(fx.masters[0].memberExpireAt).getTime()).toBe(NOW + 60 * DAY)
  })
  test('账务日志记录完整(操作人/新旧到期日/金额)', async () => {
    const fx = fixtures()
    await grant({ masterId: 'M1', months: 2, amount: 200, requestId: 'r1', note: '微信转账' }, fx)
    const log = fx.member_logs[0]
    expect(log._id).toMatch(/^m_[0-9a-f]{48}$/)
    expect(log.requestId).toBe('r1')
    expect(log.operator).toBe('admin-1')
    expect(log.oldExpireAt).toBeNull()
    expect(new Date(log.newExpireAt).getTime()).toBe(NOW + 60 * DAY)
    expect(log.amount).toBe(200)
    expect(log.note).toBe('微信转账')
  })

  test('相同 requestId 并发:只有一个事务成功,会员只顺延一次', async () => {
    const fx = fixtures()
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    const results = await grantConcurrent({ masterId: 'M1', months: 1, amount: 100, requestId: 'parallel' }, fx)
    errSpy.mockRestore()
    expect(results.every(r => r.ok)).toBe(true)
    expect(results.filter(r => r.duplicated)).toHaveLength(1)
    expect(fx.member_logs).toHaveLength(1)
    expect(new Date(fx.masters[0].memberExpireAt).getTime()).toBe(NOW + 30 * DAY)
  })

  test('同 requestId 不同 payload:拒绝,不覆盖原账务', async () => {
    const fx = fixtures()
    await grant({ masterId: 'M1', months: 1, amount: 100, requestId: 'same' }, fx)
    const before = new Date(fx.masters[0].memberExpireAt).getTime()
    const r = await grant({ masterId: 'M1', months: 2, amount: 200, requestId: 'same' }, fx)
    expect(r.ok).toBe(false)
    expect(r.msg).toContain('其他开通')
    expect(new Date(fx.masters[0].memberExpireAt).getTime()).toBe(before)
    expect(fx.member_logs).toHaveLength(1)
  })

  describe('事务故障注入:任一写入失败都不留单边状态', () => {
    let errSpy
    beforeEach(() => { errSpy = jest.spyOn(console, 'error').mockImplementation(() => {}) })
    afterEach(() => {
      delete global.__failNextAdd
      delete global.__failUpdate
      delete global.__failCommit
      errSpy.mockRestore()
    })

    test('member_logs 写失败:到期日不变,同 requestId 可重试成功', async () => {
      const fx = fixtures()
      global.__failNextAdd = true
      const first = await grant({ masterId: 'M1', months: 1, amount: 100, requestId: 'add-fail' }, fx)
      expect(first.ok).toBe(false)
      expect(fx.member_logs).toHaveLength(0)
      expect(fx.masters[0].memberExpireAt).toBeNull()
      const second = await grant({ masterId: 'M1', months: 1, amount: 100, requestId: 'add-fail' }, fx)
      expect(second.ok).toBe(true)
      expect(fx.member_logs).toHaveLength(1)
    })

    test('memberExpireAt 写失败:日志不提交,重试只产生一条完整记录', async () => {
      const fx = fixtures()
      global.__failUpdate = (col, filter) => col === 'masters' && filter._id === 'M1'
      const first = await grant({ masterId: 'M1', months: 1, amount: 100, requestId: 'update-fail' }, fx)
      expect(first.ok).toBe(false)
      expect(fx.member_logs).toHaveLength(0)
      expect(fx.masters[0].memberExpireAt).toBeNull()
      delete global.__failUpdate
      const second = await grant({ masterId: 'M1', months: 1, amount: 100, requestId: 'update-fail' }, fx)
      expect(second.ok).toBe(true)
      expect(fx.member_logs).toHaveLength(1)
    })

    test('事务提交失败:没有单边写,重试仍只有一笔会员账', async () => {
      const fx = fixtures()
      global.__failCommit = true
      const first = await grant({ masterId: 'M1', months: 1, amount: 100, requestId: 'commit-fail' }, fx)
      expect(first.ok).toBe(false)
      expect(fx.member_logs).toHaveLength(0)
      expect(fx.masters[0].memberExpireAt).toBeNull()
      const second = await grant({ masterId: 'M1', months: 1, amount: 100, requestId: 'commit-fail' }, fx)
      expect(second.ok).toBe(true)
      expect(fx.member_logs).toHaveLength(1)
    })
  })
})
