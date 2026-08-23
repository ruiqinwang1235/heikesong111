// T0-06 最小 audit_ledger:幂等追加、重放不重复、拒绝 PII、客户端不可读写
const { fakeDb } = require('./stubs/fakeDb')
const {
  CLIENT_ACCESS,
  makeEventId,
  changeDigest,
  appendLedger,
  listTicketChain,
  updateLedger,
  removeLedger,
  LedgerClientDeniedError,
  LedgerPiiError
} = require('../cloudfunctions/_shared/auditLedger')

const SUBJECT = 'sub_v1_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

function baseEvent(over = {}) {
  return Object.assign({
    ticketId: 'del_aaaabbbbccccddddeeeeffff00112233',
    action: 'deletion.request',
    decision: 'accepted',
    reason: 'user_request',
    subjectId: SUBJECT,
    actorId: SUBJECT,
    targetType: 'ticket',
    targetId: 'del_aaaabbbbccccddddeeeeffff00112233',
    seq: 0
  }, over)
}

describe('确定性事件 ID 与幂等追加', () => {
  test('相同业务键生成相同事件 ID', () => {
    const a = makeEventId(baseEvent())
    const b = makeEventId(baseEvent())
    expect(a).toBe(b)
    expect(a.startsWith('ae_')).toBe(true)
  })

  test('不同 seq 生成不同事件 ID', () => {
    expect(makeEventId(baseEvent({ seq: 1 }))).not.toBe(makeEventId(baseEvent({ seq: 2 })))
  })

  test('缺省业务键仍产生稳定 ID,空 changedFields 不伪造摘要', () => {
    expect(makeEventId({})).toBe(makeEventId({ seq: null }))
    expect(makeEventId({})).toMatch(/^ae_[0-9a-f]{40}$/)
    expect(changeDigest()).toBe(null)
    expect(changeDigest([])).toBe(null)
  })

  test('重复追加同一事件 ID 只有一条记录', async () => {
    const fx = { audit_ledger: [] }
    const db = fakeDb(fx)
    const first = await appendLedger(db, baseEvent(), { source: 'server' })
    const second = await appendLedger(db, baseEvent(), { source: 'server' })
    expect(first.ok).toBe(true)
    expect(first.duplicated).toBe(false)
    expect(second.ok).toBe(true)
    expect(second.duplicated).toBe(true)
    expect(second.eventId).toBe(first.eventId)
    expect(fx.audit_ledger).toHaveLength(1)
  })

  test('重放批次事件不产生第二条记录', async () => {
    const fx = { audit_ledger: [] }
    const db = fakeDb(fx)
    const event = baseEvent({
      action: 'deletion.batch',
      decision: 'continued',
      reason: 'batch_ok',
      targetType: 'orders',
      targetId: 'o0500',
      seq: 3,
      changedFields: ['userOpenid', 'userPhone']
    })
    await appendLedger(db, event, { source: 'server' })
    await appendLedger(db, event, { source: 'server' })
    await appendLedger(db, event, { source: 'server' })
    expect(fx.audit_ledger).toHaveLength(1)
    expect(fx.audit_ledger[0].changedFields).toEqual(['userOpenid', 'userPhone'])
    expect(fx.audit_ledger[0].changeDigest).toMatch(/^sha256:[0-9a-f]{64}$/)
  })

  test('最小合法事件使用受控默认值,显式 eventId/batch/docCount 保持幂等键', async () => {
    const fx = { audit_ledger: [] }
    const db = fakeDb(fx)
    const minimal = {
      ticketId: 'del_minimal00000000000000000000001',
      action: 'deletion.request',
      decision: 'accepted',
      reason: 'user_request',
      subjectId: SUBJECT
    }
    const first = await appendLedger(db, minimal)
    expect(first.duplicated).toBe(false)
    expect(fx.audit_ledger[0]).toMatchObject({
      actorId: SUBJECT,
      targetType: 'ticket',
      targetId: minimal.ticketId,
      seq: 0,
      changedFields: [],
      changeDigest: null
    })
    expect(fx.audit_ledger[0].createdAt).toBeInstanceOf(Date)
    expect(fx.audit_ledger[0].retainUntil).toBeInstanceOf(Date)

    const explicit = Object.assign({}, minimal, {
      _id: 'ae_explicit-safe-id',
      batchId: 'batch-safe-1',
      docCount: 0,
      createdAt: new Date('2026-08-22T00:00:00Z'),
      retainUntil: new Date('2027-08-22T00:00:00Z')
    })
    const second = await appendLedger(db, explicit, { source: 'server' })
    expect(second.eventId).toBe('ae_explicit-safe-id')
    expect(fx.audit_ledger[1]).toMatchObject({ batchId: 'batch-safe-1', docCount: 0 })
  })

  test('底层 add 失败且无既存事件时向上抛出,不误报为 duplicate', async () => {
    const fx = { audit_ledger: [] }
    const db = fakeDb(fx)
    global.__failNextAdd = true
    try {
      await expect(appendLedger(db, baseEvent({ seq: 77 }), { source: 'server' }))
        .rejects.toThrow('db write failed')
      expect(fx.audit_ledger).toEqual([])
    } finally {
      delete global.__failNextAdd
    }
  })
})

describe('禁止原始 PII 与应用层追加限制', () => {
  test('缺事件、未知枚举和缺必填主体均 fail closed', async () => {
    const db = fakeDb({ audit_ledger: [] })
    await expect(appendLedger(db, null, { source: 'server' })).rejects.toBeInstanceOf(LedgerPiiError)
    await expect(appendLedger(db, baseEvent({ action: 'deletion.unknown' }), { source: 'server' }))
      .rejects.toThrow('unknown ledger action')
    await expect(appendLedger(db, baseEvent({ decision: 'unknown' }), { source: 'server' }))
      .rejects.toThrow('unknown ledger decision')
    await expect(appendLedger(db, baseEvent({ reason: 'unknown' }), { source: 'server' }))
      .rejects.toThrow('unknown ledger reason')
    await expect(appendLedger(db, baseEvent({ ticketId: '' }), { source: 'server' }))
      .rejects.toThrow('ticketId required')
    await expect(appendLedger(db, baseEvent({ subjectId: '' }), { source: 'server' }))
      .rejects.toThrow('subjectId required')
  })
  test('对象键或值含 OPENID/手机号/地址/fileID 时拒绝写入', async () => {
    const db = fakeDb({ audit_ledger: [] })
    await expect(appendLedger(db, baseEvent({ openid: 'o'.padEnd(28, 'A') }), { source: 'server' }))
      .rejects.toBeInstanceOf(LedgerPiiError)
    await expect(appendLedger(db, baseEvent({ note: '请回拨13800138000' }), { source: 'server' }))
      .rejects.toBeInstanceOf(LedgerPiiError)
    await expect(appendLedger(db, baseEvent({ actorId: 'o'.padEnd(28, 'Z') }), { source: 'server' }))
      .rejects.toBeInstanceOf(LedgerPiiError)
    await expect(appendLedger(db, baseEvent({ targetId: 'cloud://env/orders/x.jpg' }), { source: 'server' }))
      .rejects.toBeInstanceOf(LedgerPiiError)
    expect(db.collection('audit_ledger') && true).toBe(true)
  })

  test('应用层禁止更新或删除账本记录', () => {
    const db = fakeDb({ audit_ledger: [] })
    expect(() => updateLedger()).toThrow(/append-only/)
    expect(() => removeLedger()).toThrow(/append-only/)
    expect(() => updateLedger(db, 'ae_anything', { decision: 'failed' })).toThrow(/append-only/)
    expect(() => removeLedger(db, 'ae_anything')).toThrow(/append-only/)
  })

  test('授权查询按工单还原执行链且不含原始 PII', async () => {
    const fx = { audit_ledger: [] }
    const db = fakeDb(fx)
    const ticketId = 'del_chain000000000000000000000001'
    await appendLedger(db, baseEvent({ ticketId, targetId: ticketId, seq: 0 }), { source: 'server' })
    await appendLedger(db, baseEvent({
      ticketId,
      action: 'deletion.complete',
      decision: 'completed',
      reason: 'completed',
      targetId: ticketId,
      seq: 9001
    }), { source: 'server' })
    const chain = await listTicketChain(db, ticketId, { source: 'server' })
    expect(chain.map(row => row.action)).toEqual(['deletion.request', 'deletion.complete'])
    const dumped = JSON.stringify(chain)
    expect(dumped).not.toMatch(/1[3-9]\d{9}/)
    expect(dumped).not.toMatch(/cloud:\/\//)
    expect(dumped).not.toContain('openid')
    expect(await listTicketChain(db, '', { source: 'server' })).toEqual([])
  })
})

describe('客户端不可读写账本', () => {
  test('声明客户端读写均为 false', () => {
    expect(CLIENT_ACCESS).toMatchObject({ read: false, write: false, source: 'server-only' })
  })

  test('source=client 的读和写都被拒绝,且不落库', async () => {
    const fx = { audit_ledger: [] }
    const db = fakeDb(fx)
    await expect(appendLedger(db, baseEvent(), { source: 'client' }))
      .rejects.toBeInstanceOf(LedgerClientDeniedError)
    await expect(listTicketChain(db, baseEvent().ticketId, { source: 'miniprogram' }))
      .rejects.toBeInstanceOf(LedgerClientDeniedError)
    expect(fx.audit_ledger).toHaveLength(0)
  })
})
