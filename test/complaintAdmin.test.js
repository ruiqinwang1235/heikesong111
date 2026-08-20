// handleComplaint 的投诉状态与订单冻结必须同事务收敛:任一写入/提交失败都可重试。
const { fakeDb } = require('./stubs/fakeDb')

async function callAdmin(fx, event, openid = 'admin-1') {
  jest.resetModules()
  global.__mockDb = fakeDb(fx)
  global.__mockCtx = { OPENID: openid }
  const { main } = require('../cloudfunctions/admin/index')
  try {
    return await main(event)
  } finally {
    delete global.__mockDb
    delete global.__mockCtx
  }
}

async function callAdminConcurrent(fx, events) {
  jest.resetModules()
  global.__mockDb = fakeDb(fx)
  global.__mockCtx = { OPENID: 'admin-1' }
  const { main } = require('../cloudfunctions/admin/index')
  try {
    return await Promise.all(events.map(event => main(event)))
  } finally {
    delete global.__mockDb
    delete global.__mockCtx
  }
}

function fixtures() {
  return {
    config: [{ _id: 'app', adminOpenids: ['admin-1', 'admin-2'] }],
    complaints: [{ _id: 'c1', orderId: 'o1', status: 'open', fromOpenid: 'u1', content: '投诉内容' }],
    orders: [{ _id: 'o1', status: 'pending_confirm', disputeHold: true }]
  }
}

describe('handleComplaint 事务一致性', () => {
  afterEach(() => {
    delete global.__failUpdate
    delete global.__failCommit
    delete global.__failCommitAfterApply
  })

  test.each([
    ['投诉状态写失败', (collection, filter) => collection === 'complaints' && filter.status === 'open'],
    ['订单冻结写失败', (collection, filter) => collection === 'orders' && filter._id === 'o1']
  ])('%s:投诉保持 open 且冻结保持 true,解除故障后可重试', async (_label, failUpdate) => {
    const fx = fixtures()
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    global.__failUpdate = failUpdate
    const first = await callAdmin(fx, { action: 'handleComplaint', complaintId: 'c1', note: '已电话调解' })
    expect(first.ok).toBe(false)
    expect(fx.complaints[0]).toMatchObject({ status: 'open' })
    expect(fx.orders[0].disputeHold).toBe(true)

    delete global.__failUpdate
    const second = await callAdmin(fx, { action: 'handleComplaint', complaintId: 'c1', note: '已电话调解' })
    errSpy.mockRestore()
    expect(second.ok).toBe(true)
    expect(fx.complaints[0].status).toBe('closed')
    expect(fx.orders[0].disputeHold).toBe(false)
  })

  test('事务提交失败:投诉保持 open 且冻结保持 true,之后可重试', async () => {
    const fx = fixtures()
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    global.__failCommit = true
    const first = await callAdmin(fx, { action: 'handleComplaint', complaintId: 'c1', note: '已电话调解' })
    expect(first.ok).toBe(false)
    expect(fx.complaints[0].status).toBe('open')
    expect(fx.orders[0].disputeHold).toBe(true)

    const second = await callAdmin(fx, { action: 'handleComplaint', complaintId: 'c1', note: '已电话调解' })
    errSpy.mockRestore()
    expect(second.ok).toBe(true)
    expect(fx.complaints[0].status).toBe('closed')
    expect(fx.orders[0].disputeHold).toBe(false)
  })

  test('同管理员同规范化处理载荷重试:closed 读取返回幂等成功', async () => {
    const fx = fixtures()
    const first = await callAdmin(fx, {
      action: 'handleComplaint', complaintId: 'c1', note: '  已电话调解  '
    })
    const second = await callAdmin(fx, {
      action: 'handleComplaint', complaintId: 'c1', note: '已电话调解'
    })
    expect(first.ok).toBe(true)
    expect(second).toMatchObject({ ok: true, duplicated: true })
  })

  test('提交响应异常但事务已提交:仅同管理员同处理载荷可恢复为幂等成功', async () => {
    const fx = fixtures()
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    global.__failCommitAfterApply = true
    const result = await callAdmin(fx, {
      action: 'handleComplaint', complaintId: 'c1', note: '已电话调解'
    })
    errSpy.mockRestore()
    expect(result).toMatchObject({ ok: true, duplicated: true })
    expect(fx.complaints[0]).toMatchObject({ status: 'closed', operator: 'admin-1', handleNote: '已电话调解' })
    expect(fx.orders[0].disputeHold).toBe(false)
  })

  test('同管理员同处理载荷并发:两个调用都成功且只有一次关单结果', async () => {
    const fx = fixtures()
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    const results = await callAdminConcurrent(fx, [
      { action: 'handleComplaint', complaintId: 'c1', note: '已电话调解' },
      { action: 'handleComplaint', complaintId: 'c1', note: '已电话调解' }
    ])
    errSpy.mockRestore()
    expect(results.every(r => r.ok)).toBe(true)
    expect(results.filter(r => r.duplicated)).toHaveLength(1)
    expect(fx.complaints[0]).toMatchObject({ status: 'closed', operator: 'admin-1' })
    expect(fx.orders[0].disputeHold).toBe(false)
  })

  test('不同处理载荷并发:失败副本不得冒充成功', async () => {
    const fx = fixtures()
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    const results = await callAdminConcurrent(fx, [
      { action: 'handleComplaint', complaintId: 'c1', note: '管理员一的处理' },
      { action: 'handleComplaint', complaintId: 'c1', note: '管理员二的处理' }
    ])
    errSpy.mockRestore()
    expect(results.filter(r => r.ok)).toHaveLength(1)
    expect(results.filter(r => !r.ok)).toHaveLength(1)
    expect(fx.complaints[0].status).toBe('closed')
    expect(fx.orders[0].disputeHold).toBe(false)
  })
})
