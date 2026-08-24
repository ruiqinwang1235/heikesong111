// 用户申请删除账号数据:随机工单 ID,主体只存受控伪名,重复提交幂等
// 执行由 cronTimeout 删除 worker 续跑;本函数只建单并追加申请账本。
const crypto = require('crypto')
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

const {
  MATRIX_VERSION, ACTIVE_DELETION_STATUSES, LEDGER_ACTION, LEDGER_DECISION, LEDGER_REASON
} = require('./deletionMatrix')
const { prepareSubject, writeEscrowRecord } = require('./keyEscrow')
const { appendLedger } = require('./auditLedger')
const log = require('./logger')('requestDeletion')

function newTicketId() {
  return 'del_' + crypto.randomBytes(16).toString('hex')
}

async function findActiveTicket(OPENID, subjectId) {
  if (subjectId) {
    const bySubject = (await db.collection('deletion_requests').where({ subjectId }).limit(20).get()).data
    const active = bySubject.find(row => ACTIVE_DELETION_STATUSES.indexOf(row.status) >= 0)
    if (active) return active
  }
  const legacy = (await db.collection('deletion_requests').doc(OPENID).get()
    .catch(() => ({ data: null }))).data
  if (legacy && ACTIVE_DELETION_STATUSES.indexOf(legacy.status) >= 0) return legacy
  const byOpenid = (await db.collection('deletion_requests').where({ openid: OPENID }).limit(20).get()).data
  return byOpenid.find(row => ACTIVE_DELETION_STATUSES.indexOf(row.status) >= 0) || null
}

exports.main = async () => {
  const { OPENID } = cloud.getWXContext()
  if (!OPENID) return { ok: false, msg: '登录态异常,请重试' }

  const prepared = prepareSubject(OPENID)
  const subjectId = prepared.ok ? prepared.subjectId : null
  const existing = await findActiveTicket(OPENID, subjectId)
  if (existing) {
    return { ok: true, already: true, requestId: existing._id, msg: '你的删除申请已在处理中' }
  }

  if (!prepared.ok) {
    log.warn('deletion request rejected, key escrow unavailable', {})
    return { ok: false, code: prepared.code, msg: '删除申请暂时不可用,请稍后重试' }
  }

  const isMaster = !!(await db.collection('masters').where({ openid: OPENID }).count()).total
  let isAdmin = false
  try {
    const cfg = (await db.collection('config').doc('app').get()).data
    isAdmin = ((cfg && cfg.adminOpenids) || []).indexOf(OPENID) >= 0
  } catch (e) { /* config 未初始化时按非管理员 */ }

  await writeEscrowRecord(db, prepared, 'deletion_subject')

  const ticketId = newTicketId()
  await db.collection('deletion_requests').add({
    data: {
      _id: ticketId,
      subjectId: prepared.subjectId,
      isMaster,
      isAdmin,
      status: 'open',
      policyVersion: MATRIX_VERSION,
      createdAt: db.serverDate(),
      cursor: { scanKey: null, afterId: null },
      progress: { batchSeq: 0 }
    }
  })

  await appendLedger(db, {
    ticketId,
    action: LEDGER_ACTION.REQUEST,
    decision: LEDGER_DECISION.ACCEPTED,
    reason: LEDGER_REASON.USER_REQUEST,
    subjectId: prepared.subjectId,
    actorId: prepared.subjectId,
    targetType: 'ticket',
    targetId: ticketId,
    seq: 0
  }, { source: 'server' })

  log.info('deletion requested', { deletionRequestId: ticketId, isMaster, isAdmin })
  return { ok: true, already: false, requestId: ticketId, adminHandoverRequired: isAdmin }
}
