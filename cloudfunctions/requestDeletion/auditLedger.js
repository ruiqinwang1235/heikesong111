// 最小 audit_ledger:确定性事件 ID、枚举动作/决定/原因、伪名主体、应用层追加写入
// 禁止原始 OPENID、联系方式、地址、自由文本进入账本。
// 客户端不可读写;服务端按工单查询执行链。
// 应用层禁止 update/delete,重复相同事件 ID 不得产生第二条记录。
// 这不是存储层不可变,也不是密码学不可篡改。

const crypto = require('crypto')
const {
  LEDGER_ACTION,
  LEDGER_DECISION,
  LEDGER_REASON
} = require('./deletionMatrix')

const COLLECTION = 'audit_ledger'
const SCHEMA_VERSION = 1
const DEFAULT_RETAIN_DAYS = 365 * 3

const CLIENT_ACCESS = {
  read: false,
  write: false,
  source: 'server-only',
  note: 'Must be enforced by cloud DB security rules; this module is an application-layer gate only'
}

const ALLOWED_ACTIONS = new Set(Object.values(LEDGER_ACTION))
const ALLOWED_DECISIONS = new Set(Object.values(LEDGER_DECISION))
const ALLOWED_REASONS = new Set(Object.values(LEDGER_REASON))

const FORBIDDEN_KEY_RE = /openid|unionid|phone|mobile|telephone|tel|address|addr|location|latitude|longitude|coordinate|desc|content|note|realname|contactname|username|mastername|fileid|handleNote/i
const PHONE_RE = /(?<!\d)(?:(?:\+?86)[-\s]?)?1[3-9]\d{9}(?!\d)/
const OPENID_RE = /(?<![A-Za-z0-9_-])o[A-Za-z0-9_-]{27}(?![A-Za-z0-9_-])/
const CLOUD_FILE_RE = /cloud:\/\//i

class LedgerClientDeniedError extends Error {
  constructor(op) {
    super('audit_ledger client ' + op + ' denied')
    this.code = 'LEDGER_CLIENT_DENIED'
    this.op = op
  }
}

class LedgerPiiError extends Error {
  constructor(detail) {
    super('audit_ledger refuses PII: ' + detail)
    this.code = 'LEDGER_PII_REJECTED'
    this.detail = detail
  }
}

function assertServerOnly(source, op) {
  if (source === 'client' || source === 'miniprogram') {
    throw new LedgerClientDeniedError(op)
  }
}

function makeEventId({ ticketId, action, targetType, targetId, seq }) {
  const canon = [
    SCHEMA_VERSION,
    ticketId || '',
    action || '',
    targetType || '',
    targetId || '',
    String(seq == null ? 0 : seq)
  ].join('|')
  return 'ae_' + crypto.createHash('sha256').update(canon, 'utf8').digest('hex').slice(0, 40)
}

function changeDigest(changedFields) {
  if (!changedFields || !changedFields.length) return null
  const canon = [...changedFields].map(String).sort().join(',')
  return 'sha256:' + crypto.createHash('sha256').update(canon, 'utf8').digest('hex')
}

function walkForbidden(value, path) {
  if (value == null) return
  if (typeof value === 'string') {
    if (PHONE_RE.test(value)) throw new LedgerPiiError(path + ' looks like a phone')
    if (OPENID_RE.test(value)) throw new LedgerPiiError(path + ' looks like an OPENID')
    if (CLOUD_FILE_RE.test(value)) throw new LedgerPiiError(path + ' looks like a fileID')
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => walkForbidden(item, path + '[' + i + ']'))
    return
  }
  if (typeof value === 'object') {
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEY_RE.test(key)) throw new LedgerPiiError('forbidden key ' + key)
      walkForbidden(value[key], path ? path + '.' + key : key)
    }
  }
}

function sanitizeEvent(input) {
  if (!input || typeof input !== 'object') throw new LedgerPiiError('event required')
  walkForbidden(input, 'input')
  if (!ALLOWED_ACTIONS.has(input.action)) throw new Error('unknown ledger action')
  if (!ALLOWED_DECISIONS.has(input.decision)) throw new Error('unknown ledger decision')
  if (!ALLOWED_REASONS.has(input.reason)) throw new Error('unknown ledger reason')
  if (!input.ticketId) throw new Error('ticketId required')
  if (!input.subjectId) throw new Error('subjectId required')

  const changedFields = Array.isArray(input.changedFields)
    ? [...new Set(input.changedFields.map(String))].sort()
    : []

  const event = {
    schemaVersion: SCHEMA_VERSION,
    action: input.action,
    decision: input.decision,
    reason: input.reason,
    subjectId: String(input.subjectId),
    actorId: String(input.actorId || input.subjectId),
    targetType: String(input.targetType || 'ticket'),
    targetId: String(input.targetId || input.ticketId),
    ticketId: String(input.ticketId),
    seq: input.seq == null ? 0 : Number(input.seq),
    changedFields,
    changeDigest: changeDigest(changedFields),
    createdAt: input.createdAt || new Date(),
    retainUntil: input.retainUntil || new Date(Date.now() + DEFAULT_RETAIN_DAYS * 24 * 3600 * 1000)
  }
  if (input.batchId) event.batchId = String(input.batchId)
  if (input.docCount != null) event.docCount = Number(input.docCount)
  walkForbidden(event, 'event')
  return event
}

async function appendLedger(db, input, opts) {
  const source = opts && opts.source
  assertServerOnly(source, 'write')
  const event = sanitizeEvent(input)
  const eventId = input._id || makeEventId(event)
  const row = Object.assign({ _id: eventId }, event)
  try {
    await db.collection('audit_ledger').add({ data: row })
    return { ok: true, eventId, duplicated: false }
  } catch (e) {
    const existing = (await db.collection('audit_ledger').doc(eventId).get()
      .catch(() => ({ data: null }))).data
    if (existing) return { ok: true, eventId, duplicated: true, existing: true }
    throw e
  }
}

async function listTicketChain(db, ticketId, opts) {
  assertServerOnly(opts && opts.source, 'read')
  if (!ticketId) return []
  const rows = (await db.collection('audit_ledger').where({ ticketId }).orderBy('_id', 'asc').limit(1000).get()).data
  return rows.map(row => ({
    eventId: row._id,
    action: row.action,
    decision: row.decision,
    reason: row.reason,
    subjectId: row.subjectId,
    actorId: row.actorId,
    targetType: row.targetType,
    targetId: row.targetId,
    ticketId: row.ticketId,
    seq: row.seq,
    changedFields: row.changedFields || [],
    changeDigest: row.changeDigest || null,
    createdAt: row.createdAt,
    retainUntil: row.retainUntil,
    batchId: row.batchId,
    docCount: row.docCount
  }))
}

function updateLedger() {
  throw new Error('audit_ledger is append-only; application updates are forbidden')
}

function removeLedger() {
  throw new Error('audit_ledger is append-only; application deletes are forbidden')
}

module.exports = {
  COLLECTION,
  SCHEMA_VERSION,
  CLIENT_ACCESS,
  LedgerClientDeniedError,
  LedgerPiiError,
  makeEventId,
  changeDigest,
  appendLedger,
  listTicketChain,
  updateLedger,
  removeLedger,
  assertServerOnly
}
