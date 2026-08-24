// 删除 worker:随机工单上的稳定游标、小批量、租约与完成前残留核验
// 由 cronTimeout 删除阶段调用;超过 1000 条靠续跑收敛,不在单次 limit(1000) 内假装完成。
// 管理员主体必须先从 config.adminOpenids 撤权/交接。
// 本阶段只处理 deletion_requests 工单;不得把 moderation_jobs / outbox_events
// / callback inbox 当任务队列出队,也不得删除 T0-05 cleanupPending 已认领的文件。
// 宿主关联的 moderation_jobs(targetId=订单/商品/师傅文档 ID)按 HOST_LINKED_SCAN_PLAN
// 有界查询解绑,禁止全表扫描。

const {
  MATRIX_VERSION,
  DELETION_STATUS,
  ACTIVE_DELETION_STATUSES,
  LEDGER_ACTION,
  LEDGER_DECISION,
  LEDGER_REASON,
  ORDER_USER_CLEAR_FIELDS,
  SCAN_PLAN,
  HOST_LINKED_SCAN_PLAN,
  residualScanPlan
} = require('./deletionMatrix')
const { appendLedger } = require('./auditLedger')
const { readEscrowRecord } = require('./keyEscrow')

const DEFAULTS = {
  batchSize: 50,
  ticketLimit: 3,
  docBudget: 200,
  leaseMs: 60 * 1000
}

const ACTIVE_ORDER_STATUSES = ['published', 'accepted', 'pending_confirm']

function noopLog() {
  return { info() {}, warn() {}, error() {} }
}

function nowMs(now) {
  return now instanceof Date ? now.getTime() : new Date(now || Date.now()).getTime()
}

function leaseExpired(ticket, now) {
  if (!ticket || !ticket.leaseExpiresAt) return true
  return new Date(ticket.leaseExpiresAt).getTime() <= nowMs(now)
}

const IN_QUERY_CHUNK = 20

function identityRestartCursor() {
  return { scanKey: SCAN_PLAN[0] ? SCAN_PLAN[0].key : null, afterId: null }
}

const DOC_BUDGET_CONTRACT = {
  includes: [
    'resolveTarget/readEscrowRecord',
    'findBlockers/config and related-complaint pages',
    'identity pageBy as one query (not per row)',
    'empty-page reads',
    'reservedFilesFor per fileID',
    'pending reserved resume without recharging identity page',
    'applyAction users.count when leftover remains',
    'host job/media/residual pageBy as one query',
    'via-host owner page as one query',
    'post-identity users.count'
  ],
  excludes: [
    'ticket claim/lease update',
    'ledger append',
    'mutation writes (doc.update/remove)'
  ]
}

function jobTake(options, plan, budgetState) {
  const batch = (options && options.batchSize) || DEFAULTS.batchSize
  const jobPage = (plan && plan.jobPageSize) || 50
  const left = budgetState && budgetState.left > 0 ? budgetState.left : 1
  return Math.max(1, Math.min(batch, jobPage, left))
}

function isDocumentNotFound(err) {
  if (!err) return false
  const msg = String(err.message || err.errMsg || '').toLowerCase()
  return msg.indexOf('not found') >= 0 ||
    msg.indexOf('not exist') >= 0 ||
    msg.indexOf('does not exist') >= 0
}

async function pageBy(db, collection, field, value, afterId, limit) {
  // ownerField=_id 是主键点查。不能先写等值再被 _id>afterId 覆盖,否则会扫到跨租户文档。
  if (field === '_id') {
    if (afterId) return { rows: [], next: null }
    try {
      const doc = (await db.collection(collection).doc(String(value)).get()).data
      return { rows: doc ? [doc] : [], next: null }
    } catch (err) {
      if (isDocumentNotFound(err)) return { rows: [], next: null }
      throw err
    }
  }
  const filter = {}
  filter[field] = value
  if (afterId) filter._id = db.command.gt(afterId)
  const rows = (await db.collection(collection).where(filter).orderBy('_id', 'asc').limit(limit).get()).data
  return {
    rows,
    next: rows.length === limit ? rows[rows.length - 1]._id : null
  }
}

function chunkIds(ids, size) {
  const out = []
  const list = ids || []
  const n = size || IN_QUERY_CHUNK
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n))
  return out
}

function ticketLeaseFilter(ticket) {
  if (!ticket || !ticket._id || ticket.status !== DELETION_STATUS.RUNNING ||
    !ticket.leaseToken || ticket.policyVersion !== MATRIX_VERSION) return null
  return {
    _id: ticket._id,
    status: DELETION_STATUS.RUNNING,
    leaseToken: ticket.leaseToken,
    policyVersion: MATRIX_VERSION
  }
}

async function ownsTicketLease(db, ticket) {
  const filter = ticketLeaseFilter(ticket)
  if (!filter) return false
  const rows = (await db.collection('deletion_requests').where(filter).limit(1).get()).data || []
  return rows.length === 1
}

async function updateTicket(db, ticket, data, rawOpenid) {
  const filter = ticketLeaseFilter(ticket)
  if (!filter) return false
  const payload = Object.assign({}, data)
  if (payload.cursor) payload.cursor = sanitizeCursor(payload.cursor, rawOpenid)
  if (payload.processedTargets) {
    payload.processedTargets = sanitizeProcessedTargets(payload.processedTargets, rawOpenid)
  }
  const result = await db.collection('deletion_requests').where(filter).update({ data: payload })
  return !!(result && result.stats && result.stats.updated === 1)
}

const LOST_LEASE_CODE = 'DELETION_LEASE_LOST'

function lostLeaseError(ticket) {
  const err = new Error('deletion ticket lease lost')
  err.code = LOST_LEASE_CODE
  err.ticketId = ticket && ticket._id
  return err
}

async function writeLedger(db, event) {
  return appendLedger(db, event, { source: 'server' })
}

function changedFieldNames(clearFields) {
  return Object.keys(clearFields || {})
}

// Typed subject markers: never persist the raw OPENID as an id value.
// A real document whose _id is the literal string "$subject" stays as that id
// with *IsSubject=false; resume must not remap it to the OPENID.
const CURSOR_ID_FLAGS = {
  currentHostId: 'currentHostIsSubject',
  hostAfterId: 'hostAfterIsSubject',
  afterId: 'afterIsSubject',
  pendingRowId: 'pendingRowIsSubject',
  blockerAfterId: 'blockerAfterIsSubject',
  jobAfterId: 'jobAfterIsSubject',
  mediaAfterId: 'mediaAfterIsSubject'
}
const CURSOR_ID_FIELDS = Object.keys(CURSOR_ID_FLAGS)

function subjectFlag(field) {
  return CURSOR_ID_FLAGS[field]
}

function isSubjectId(id, rawOpenid) {
  return rawOpenid != null && id != null && id !== '' && String(id) === String(rawOpenid)
}

function writeCursorId(cursor, field, id, rawOpenid) {
  if (!cursor) return cursor
  const flag = subjectFlag(field)
  if (!flag) return cursor
  if (isSubjectId(id, rawOpenid)) {
    cursor[field] = null
    cursor[flag] = true
  } else {
    cursor[field] = id == null ? null : id
    cursor[flag] = false
  }
  return cursor
}

function readCursorId(cursor, field, rawOpenid) {
  if (!cursor) return null
  const flag = subjectFlag(field)
  if (!flag) return null
  if (cursor[flag]) return rawOpenid
  return cursor[field]
}

function clearCursorId(cursor, field) {
  if (!cursor) return
  const flag = subjectFlag(field)
  if (!flag) return
  cursor[field] = null
  cursor[flag] = false
}

function hasCurrentHost(cursor) {
  return !!(cursor && (cursor.currentHostIsSubject || cursor.currentHostId))
}

function liveHostId(cursor, rawOpenid) {
  return readCursorId(cursor, 'currentHostId', rawOpenid)
}

function sanitizeCursor(cursor, rawOpenid) {
  if (!cursor || typeof cursor !== 'object') return cursor
  const out = Object.assign({}, cursor)
  // Known reserved-file snapshots only. Do not drop arbitrary cloud:// strings:
  // a real document id could theoretically contain that substring.
  delete out.pendingFiles
  delete out.reservedFiles
  // Only internally known flags rehydrate the raw target. Stale/malicious
  // *IsSubject keys that are not in CURSOR_ID_FLAGS are ignored.
  CURSOR_ID_FIELDS.forEach(field => {
    const flag = subjectFlag(field)
    const marked = !!out[flag]
    const value = out[field]
    if (marked || isSubjectId(value, rawOpenid)) {
      out[field] = null
      out[flag] = true
    } else {
      out[flag] = false
    }
  })
  if (Array.isArray(out.reservedIndexes)) {
    out.reservedIndexes = out.reservedIndexes.filter(idx => typeof idx === 'number')
  }
  return out
}

function sanitizeProcessedTargets(pt, rawOpenid) {
  const out = { orders: [], listings: [], masters: [] }
  PROCESSED_HOST_KINDS.forEach(kind => {
    out[kind] = ((pt && pt[kind]) || []).filter((id, idx, arr) => {
      if (!id) return false
      if (isSubjectId(id, rawOpenid)) return false
      return arr.indexOf(id) === idx
    })
  })
  return out
}

function emptyProcessedTargets() {
  return { orders: [], listings: [], masters: [] }
}

function stripRecoverableIds(cursor) {
  if (!cursor || typeof cursor !== 'object') return { scanKey: null, afterId: null }
  const out = sanitizeCursor(cursor, null)
  CURSOR_ID_FIELDS.forEach(field => {
    out[field] = null
    const flag = subjectFlag(field)
    if (flag) out[flag] = false
  })
  return out
}

function ledgerTargetId(docId, rawOpenid) {
  if (!docId) return 'unknown'
  if (rawOpenid && String(docId) === String(rawOpenid)) return 'subject-owned-doc'
  return String(docId)
}

function setPathData(field, value) {
  const data = {}
  data[field] = value
  return data
}

function t05OwnsCleanup(row) {
  return !!(row && row.cleanupPending === true)
}

function fileIdBearsSubject(fileID, subjectOpenid) {
  return !!(fileID && subjectOpenid && String(fileID).indexOf(String(subjectOpenid)) >= 0)
}

function rememberHost(processedTargets, kind, id, target) {
  // Never persist the raw OPENID. Subject-owned hosts resume via *IsSubject / self phase.
  if (!id || isSubjectId(id, target)) return
  if (!processedTargets[kind]) processedTargets[kind] = []
  if (processedTargets[kind].indexOf(id) < 0) processedTargets[kind].push(id)
}

function pushUnique(list, id) {
  if (id && list.indexOf(id) < 0) list.push(id)
}

async function fileIsCleanupPending(db, fileID) {
  if (!fileID) return false
  const media = (await db.collection('media_checks').where({
    fileID: fileID,
    cleanupPending: true
  }).limit(1).get()).data || []
  if (media.length) return true
  const jobs = (await db.collection('moderation_jobs').where({
    fileID: fileID,
    cleanupPending: true
  }).limit(1).get()).data || []
  return jobs.length > 0
}

async function reservedFilesFor(db, files, budgetState, startIdx, priorReserved) {
  const reserved = new Set(priorReserved || [])
  const list = (files || []).filter(Boolean)
  let i = startIdx || 0
  for (; i < list.length; i += 1) {
    if (budgetState && budgetState.left <= 0) {
      return { reserved, exhausted: true, nextIdx: i }
    }
    if (await fileIsCleanupPending(db, list[i])) reserved.add(list[i])
    // 每个 fileID 计 1 读预算,底层最多 2 次等值查询(media_checks / moderation_jobs)。
    chargeRead(budgetState, 1, 'reserved')
  }
  return { reserved, exhausted: false, nextIdx: list.length }
}

const PROCESSED_HOST_KINDS = ['orders', 'listings', 'masters']

function emptyHostLinkedCursor(plan) {
  return {
    scanKey: plan.key,
    phase: 'processed',
    kindIdx: 0,
    listIdx: 0,
    viaIdx: 0,
    ownerPass: 0,
    hostAfterId: null,
    hostAfterIsSubject: false,
    currentHostId: null,
    currentHostIsSubject: false,
    jobAfterId: null,
    jobAfterIsSubject: false,
    mediaAfterId: null,
    mediaAfterIsSubject: false
  }
}

function ownerValueForPass(pass, target, subjectId) {
  return pass === 1 ? subjectId : target
}

async function collectHostIdsByOwner(db, ownerValue, viaHosts, pageSize) {
  const ids = []
  for (const via of viaHosts || []) {
    let afterId = null
    for (;;) {
      const page = await pageBy(db, via.collection, via.ownerField, ownerValue, afterId, pageSize)
      page.rows.forEach(row => pushUnique(ids, row[via.hostIdField] || row._id))
      if (!page.next) break
      afterId = page.next
    }
  }
  return ids
}

async function collectSubjectHostIds(db, target, options) {
  const plan = HOST_LINKED_SCAN_PLAN[0]
  const pageSize = (plan && plan.hostPageSize) || 100
  const ids = []
  const pt = (options && options.processedTargets) || {}
  PROCESSED_HOST_KINDS.forEach(kind => {
    (pt[kind] || []).forEach(id => pushUnique(ids, id))
  })
  ;(await collectHostIdsByOwner(db, target, plan.viaHosts, pageSize)).forEach(id => pushUnique(ids, id))
  if (options && options.subjectId) {
    (await collectHostIdsByOwner(db, options.subjectId, plan.viaHosts, pageSize)).forEach(id => pushUnique(ids, id))
  }
  pushUnique(ids, target)
  return ids
}

async function pageJobsForHost(db, hostId, afterId, limit) {
  const filter = { targetId: hostId }
  if (afterId) filter._id = db.command.gt(afterId)
  const rows = (await db.collection('moderation_jobs').where(filter).orderBy('_id', 'asc').limit(limit).get()).data || []
  return {
    rows,
    next: rows.length === limit ? rows[rows.length - 1]._id : null
  }
}

async function unlinkOneModerationJob(db, row, subjectId, subjectOpenid, summary) {
  if (!row || !row._id) return false
  const data = { deletionUnlinkedAt: db.serverDate() }
  let changed = false
  if (row.targetId && String(row.targetId) === String(subjectOpenid)) {
    data.targetId = subjectId
    changed = true
  }
  // T0-05 认领的 cleanupPending 文件必须留下 fileID,否则清理阶段无法 deleteFile。
  if (!t05OwnsCleanup(row) && row.fileID) {
    data.fileID = ''
    changed = true
  }
  if (!changed && row.deletionUnlinkedAt) return false
  await db.collection('moderation_jobs').doc(row._id).update({ data })
  if (summary) summary.moderationJobsUnlinked++
  return true
}

async function pageDocsByTarget(db, collection, hostId, afterId, limit) {
  const filter = { targetId: hostId }
  if (afterId) filter._id = db.command.gt(afterId)
  const rows = (await db.collection(collection).where(filter).orderBy('_id', 'asc').limit(limit).get()).data || []
  return {
    rows,
    next: rows.length === limit ? rows[rows.length - 1]._id : null
  }
}

async function drainHostJobs(db, cursor, subjectId, subjectOpenid, summary, budgetState, options, plan) {
  const hostId = liveHostId(cursor, subjectOpenid)
  if (!hostId) return 'no-host'
  while (budgetState.left > 0) {
    const take = jobTake(options, plan, budgetState)
    const page = await pageJobsForHost(
      db, hostId, readCursorId(cursor, 'jobAfterId', subjectOpenid), take
    )
    if (!page.rows.length) {
      chargeRead(budgetState, 1, 'host-jobs-empty')
      clearCursorId(cursor, 'jobAfterId')
      return 'jobs-done'
    }
    for (const row of page.rows) {
      await unlinkOneModerationJob(db, row, subjectId, subjectOpenid, summary)
    }
    chargeRead(budgetState, 1, 'host-jobs')
    if (page.next) {
      writeCursorId(cursor, 'jobAfterId', page.next, subjectOpenid)
      if (budgetState.left <= 0) return 'continue'
    } else {
      clearCursorId(cursor, 'jobAfterId')
      return 'jobs-done'
    }
  }
  return 'continue'
}

async function drainHostMedia(db, cursor, subjectId, subjectOpenid, summary, budgetState, options, plan) {
  const hostId = liveHostId(cursor, subjectOpenid)
  if (!hostId) return 'no-host'
  while (budgetState.left > 0) {
    const take = jobTake(options, plan, budgetState)
    const page = await pageDocsByTarget(
      db, 'media_checks', hostId, readCursorId(cursor, 'mediaAfterId', subjectOpenid), take
    )
    if (!page.rows.length) {
      chargeRead(budgetState, 1, 'host-media-empty')
      clearCursorId(cursor, 'mediaAfterId')
      return 'host-done'
    }
    for (const row of page.rows) {
      const data = {}
      let changed = false
      if (row.targetId && String(row.targetId) === String(subjectOpenid)) {
        data.targetId = subjectId
        changed = true
      }
      if (!t05OwnsCleanup(row) && row.fileID) {
        data.fileID = ''
        changed = true
      }
      if (!changed) continue
      await db.collection('media_checks').doc(row._id).update({ data })
      if (summary) summary.mediaChecksUnlinked++
    }
    chargeRead(budgetState, 1, 'host-media')
    if (page.next) {
      writeCursorId(cursor, 'mediaAfterId', page.next, subjectOpenid)
      if (budgetState.left <= 0) return 'continue'
    } else {
      clearCursorId(cursor, 'mediaAfterId')
      return 'host-done'
    }
  }
  return 'continue'
}

async function drainHostLinked(db, cursor, subjectId, subjectOpenid, summary, budgetState, options, plan) {
  cursor.hostPart = cursor.hostPart || 'jobs'
  if (cursor.hostPart === 'jobs') {
    const result = await drainHostJobs(db, cursor, subjectId, subjectOpenid, summary, budgetState, options, plan)
    if (result === 'continue') return result
    cursor.hostPart = 'media'
    clearCursorId(cursor, 'mediaAfterId')
  }
  const mediaResult = await drainHostMedia(
    db, cursor, subjectId, subjectOpenid, summary, budgetState, options, plan
  )
  if (mediaResult === 'continue') return mediaResult
  cursor.hostPart = 'jobs'
  clearCursorId(cursor, 'currentHostId')
  clearCursorId(cursor, 'jobAfterId')
  clearCursorId(cursor, 'mediaAfterId')
  return 'host-done'
}

async function countHostResidualJobs(db, cursor, subjectOpenid, budgetState, options, plan) {
  const hostId = liveHostId(cursor, subjectOpenid)
  if (!hostId) return 'no-host'
  cursor.residualCount = cursor.residualCount || 0
  while (budgetState.left > 0) {
    const take = jobTake(options, plan, budgetState)
    const page = await pageJobsForHost(
      db, hostId, readCursorId(cursor, 'jobAfterId', subjectOpenid), take
    )
    if (!page.rows.length) {
      chargeRead(budgetState, 1, 'residual-jobs-empty')
      clearCursorId(cursor, 'jobAfterId')
      return 'jobs-done'
    }
    page.rows.forEach(row => {
      if (t05OwnsCleanup(row)) return
      if (fileIdBearsSubject(row.fileID, subjectOpenid)) cursor.residualCount += 1
    })
    chargeRead(budgetState, 1, 'residual-jobs')
    if (page.next) {
      writeCursorId(cursor, 'jobAfterId', page.next, subjectOpenid)
      if (budgetState.left <= 0) return 'continue'
    } else {
      clearCursorId(cursor, 'jobAfterId')
      return 'jobs-done'
    }
  }
  return 'continue'
}

async function countHostResidualMedia(db, cursor, subjectOpenid, budgetState, options, plan) {
  const hostId = liveHostId(cursor, subjectOpenid)
  if (!hostId) return 'no-host'
  cursor.residualMediaCount = cursor.residualMediaCount || 0
  while (budgetState.left > 0) {
    const take = jobTake(options, plan, budgetState)
    const page = await pageDocsByTarget(
      db, 'media_checks', hostId, readCursorId(cursor, 'mediaAfterId', subjectOpenid), take
    )
    if (!page.rows.length) {
      chargeRead(budgetState, 1, 'residual-media-empty')
      clearCursorId(cursor, 'mediaAfterId')
      return 'host-done'
    }
    page.rows.forEach(row => {
      const targetHit = row.targetId && String(row.targetId) === String(subjectOpenid)
      if (targetHit) {
        cursor.residualMediaCount += 1
        return
      }
      if (t05OwnsCleanup(row)) return
      // fileID 只做路径子串匹配:不含 OPENID 的云路径会漏报,他人路径碰巧包含该串会误报。
      if (fileIdBearsSubject(row.fileID, subjectOpenid)) cursor.residualMediaCount += 1
    })
    chargeRead(budgetState, 1, 'residual-media')
    if (page.next) {
      writeCursorId(cursor, 'mediaAfterId', page.next, subjectOpenid)
      if (budgetState.left <= 0) return 'continue'
    } else {
      clearCursorId(cursor, 'mediaAfterId')
      return 'host-done'
    }
  }
  return 'continue'
}

async function countHostResidualLinked(db, cursor, subjectOpenid, budgetState, options, plan) {
  cursor.hostPart = cursor.hostPart || 'jobs'
  if (cursor.hostPart === 'jobs') {
    const result = await countHostResidualJobs(db, cursor, subjectOpenid, budgetState, options, plan)
    if (result === 'continue') return result
    cursor.hostPart = 'media'
    clearCursorId(cursor, 'mediaAfterId')
  }
  const mediaResult = await countHostResidualMedia(db, cursor, subjectOpenid, budgetState, options, plan)
  if (mediaResult === 'continue') return mediaResult
  cursor.hostPart = 'jobs'
  clearCursorId(cursor, 'currentHostId')
  clearCursorId(cursor, 'jobAfterId')
  clearCursorId(cursor, 'mediaAfterId')
  return 'host-done'
}

function advanceViaCursor(cursor, subjectId, target) {
  if (cursor.ownerPass === 0 && subjectId && subjectId !== target) {
    cursor.ownerPass = 1
    clearCursorId(cursor, 'hostAfterId')
    return
  }
  cursor.viaIdx = (cursor.viaIdx || 0) + 1
  cursor.ownerPass = 0
  clearCursorId(cursor, 'hostAfterId')
}

async function nextProcessedHost(ticket, cursor) {
  for (let hops = 0; hops < PROCESSED_HOST_KINDS.length + 1; hops++) {
    const kind = PROCESSED_HOST_KINDS[cursor.kindIdx || 0]
    if (!kind) return null
    const list = (ticket.processedTargets && ticket.processedTargets[kind]) || []
    if ((cursor.listIdx || 0) >= list.length) {
      cursor.kindIdx = (cursor.kindIdx || 0) + 1
      cursor.listIdx = 0
      continue
    }
    const hostId = list[cursor.listIdx]
    cursor.listIdx = (cursor.listIdx || 0) + 1
    return hostId
  }
  return null
}

function isProcessedHost(ticket, hostId) {
  const pt = ticket.processedTargets || {}
  return PROCESSED_HOST_KINDS.some(kind => (pt[kind] || []).indexOf(hostId) >= 0)
}

async function pageOneOwnerHost(db, via, ownerValue, afterId) {
  const page = await pageBy(db, via.collection, via.ownerField, ownerValue, afterId, 1)
  if (!page.rows.length) return { row: null, exhausted: true }
  return { row: page.rows[0], exhausted: via.ownerField === '_id' || !page.next }
}

async function nextViaHost(db, cursor, target, subjectId, plan, ticket, budgetState) {
  const viaHosts = plan.viaHosts || []
  let hops = 0
  while (hops < 8) {
    if (budgetState && budgetState.left <= 0) return { skipped: true }
    const via = viaHosts[cursor.viaIdx || 0]
    if (!via) return null
    const ownerValue = ownerValueForPass(cursor.ownerPass || 0, target, subjectId)
    if (!ownerValue) {
      advanceViaCursor(cursor, subjectId, target)
      hops += 1
      continue
    }
    const found = await pageOneOwnerHost(
      db, via, ownerValue, readCursorId(cursor, 'hostAfterId', target)
    )
    hops += 1
    chargeRead(budgetState, 1, 'via-host')
    if (!found.row) {
      advanceViaCursor(cursor, subjectId, target)
      if (budgetState && budgetState.left <= 0) return { skipped: true }
      continue
    }
    writeCursorId(cursor, 'hostAfterId', found.row._id, target)
    if (found.exhausted) {
      advanceViaCursor(cursor, subjectId, target)
    }
    const hostId = found.row[via.hostIdField] || found.row._id
    if (isProcessedHost(ticket, hostId)) return { skipped: true }
    return { hostId }
  }
  return { skipped: true }
}

async function sweepHostLinkedModerationJobs(db, ticket, target, subjectId, budgetState, options) {
  const plan = HOST_LINKED_SCAN_PLAN[0]
  const cursor = (ticket.cursor && ticket.cursor.scanKey === plan.key)
    ? Object.assign(emptyHostLinkedCursor(plan), ticket.cursor)
    : emptyHostLinkedCursor(plan)
  if (!budgetState || budgetState.left <= 0) {
    return { continued: true, cursor }
  }

  while (budgetState.left > 0) {
    if (!hasCurrentHost(cursor)) {
      if (cursor.phase === 'processed') {
        const hostId = await nextProcessedHost(ticket, cursor)
        if (!hostId) {
          cursor.phase = 'via'
          cursor.viaIdx = 0
          cursor.ownerPass = 0
          clearCursorId(cursor, 'hostAfterId')
          continue
        }
        writeCursorId(cursor, 'currentHostId', hostId, target)
        cursor.hostPart = 'jobs'
        clearCursorId(cursor, 'jobAfterId')
        clearCursorId(cursor, 'mediaAfterId')
      } else if (cursor.phase === 'via') {
        const found = await nextViaHost(db, cursor, target, subjectId, plan, ticket, budgetState)
        if (!found) {
          cursor.phase = 'self'
          writeCursorId(cursor, 'currentHostId', target, target)
          cursor.hostPart = 'jobs'
          clearCursorId(cursor, 'jobAfterId')
          clearCursorId(cursor, 'mediaAfterId')
          continue
        }
        if (found.skipped) continue
        writeCursorId(cursor, 'currentHostId', found.hostId, target)
        cursor.hostPart = 'jobs'
        clearCursorId(cursor, 'jobAfterId')
        clearCursorId(cursor, 'mediaAfterId')
        if (budgetState.left <= 0) return { continued: true, cursor }
      } else if (cursor.phase === 'self') {
        cursor.phase = 'done'
        break
      } else {
        break
      }
    }

    if (budgetState.left <= 0) return { continued: true, cursor }

    const result = await drainHostLinked(
      db, cursor, subjectId, target, ticket.summary, budgetState, options, plan
    )
    if (result === 'continue') return { continued: true, cursor }
    if (cursor.phase === 'self' && result === 'host-done') {
      cursor.phase = 'done'
      break
    }
  }

  if (cursor.phase !== 'done' || hasCurrentHost(cursor)) {
    return { continued: true, cursor }
  }
  return { continued: false, cursor: { scanKey: null, afterId: null } }
}

function isResidualPhase(phase) {
  return String(phase || '').indexOf('residual') === 0
}

function startResidualCursor(plan, prev) {
  const cursor = emptyHostLinkedCursor(plan)
  cursor.phase = 'residual-processed'
  cursor.residualCount = (prev && prev.residualCount) || 0
  return cursor
}

async function residualHostLinkedWalk(db, ticket, target, subjectId, budgetState, options) {
  const plan = HOST_LINKED_SCAN_PLAN[0]
  const incoming = ticket.cursor || {}
  if (incoming.phase === 'residual-identity') {
    return {
      continued: false,
      cursor: incoming,
      count: incoming.residualCount || 0,
      mediaCount: incoming.residualMediaCount || 0
    }
  }
  const cursor = isResidualPhase(incoming.phase)
    ? Object.assign(startResidualCursor(plan, incoming), incoming)
    : startResidualCursor(plan, incoming)
  if (!budgetState || budgetState.left <= 0) {
    return { continued: true, cursor, count: cursor.residualCount || 0, mediaCount: cursor.residualMediaCount || 0 }
  }

  while (budgetState.left > 0) {
    if (!hasCurrentHost(cursor)) {
      if (cursor.phase === 'residual-processed') {
        const hostId = await nextProcessedHost(ticket, cursor)
        if (!hostId) {
          cursor.phase = 'residual-via'
          cursor.viaIdx = 0
          cursor.ownerPass = 0
          clearCursorId(cursor, 'hostAfterId')
          continue
        }
        writeCursorId(cursor, 'currentHostId', hostId, target)
        cursor.hostPart = 'jobs'
        clearCursorId(cursor, 'jobAfterId')
        clearCursorId(cursor, 'mediaAfterId')
      } else if (cursor.phase === 'residual-via') {
        const found = await nextViaHost(db, cursor, target, subjectId, plan, ticket, budgetState)
        if (!found) {
          cursor.phase = 'residual-self'
          writeCursorId(cursor, 'currentHostId', target, target)
          cursor.hostPart = 'jobs'
          clearCursorId(cursor, 'jobAfterId')
          clearCursorId(cursor, 'mediaAfterId')
          continue
        }
        if (found.skipped) continue
        writeCursorId(cursor, 'currentHostId', found.hostId, target)
        cursor.hostPart = 'jobs'
        clearCursorId(cursor, 'jobAfterId')
        clearCursorId(cursor, 'mediaAfterId')
        if (budgetState.left <= 0) {
          return {
            continued: true,
            cursor,
            count: cursor.residualCount || 0,
            mediaCount: cursor.residualMediaCount || 0
          }
        }
      } else if (cursor.phase === 'residual-self') {
        cursor.phase = 'residual-done'
        break
      } else {
        break
      }
    }

    if (budgetState.left <= 0) {
      return {
        continued: true,
        cursor,
        count: cursor.residualCount || 0,
        mediaCount: cursor.residualMediaCount || 0
      }
    }

    const result = await countHostResidualLinked(db, cursor, target, budgetState, options, plan)
    if (result === 'continue') {
      return {
        continued: true,
        cursor,
        count: cursor.residualCount || 0,
        mediaCount: cursor.residualMediaCount || 0
      }
    }
    if (cursor.phase === 'residual-self' && result === 'host-done') {
      cursor.phase = 'residual-done'
      break
    }
  }

  if (cursor.phase !== 'residual-done' || hasCurrentHost(cursor)) {
    return {
      continued: true,
      cursor,
      count: cursor.residualCount || 0,
      mediaCount: cursor.residualMediaCount || 0
    }
  }
  return {
    continued: false,
    cursor: { scanKey: null, afterId: null },
    count: cursor.residualCount || 0,
    mediaCount: cursor.residualMediaCount || 0
  }
}

// 独立核验 API:流式走宿主,不先把全部 hostId 读进内存。
// processTicket 必须走 residualHostLinkedWalk 才能受 docBudget 约束。
async function residualHostLinkedJobs(db, target, options) {
  const ticket = {
    processedTargets: (options && options.processedTargets) || {},
    cursor: (options && options.cursor) || null,
    summary: {}
  }
  const budgetState = (options && options.budgetState) || { left: Number.MAX_SAFE_INTEGER }
  const walked = await residualHostLinkedWalk(
    db, ticket, target, options && options.subjectId, budgetState, options
  )
  if (options && options.returnWalk) return walked
  const out = []
  if (walked.count) {
    out.push({ collection: 'moderation_jobs', field: 'fileID', via: 'host_linked', count: walked.count })
  }
  if (walked.mediaCount) {
    out.push({ collection: 'media_checks', field: 'fileID', via: 'host_linked', count: walked.mediaCount })
  }
  return out
}

async function tryDeleteFiles(deleteFilesStrict, files, failedFiles, tag, seen, reserved) {
  const list = (files || []).filter(Boolean).filter(file => {
    if (seen && seen.has(file)) return false
    if (reserved && reserved.has(file)) return false
    return true
  })
  if (!list.length) return true
  try {
    await deleteFilesStrict(list)
    if (seen) list.forEach(file => seen.add(file))
    return true
  } catch (e) {
    failedFiles.push({ tag, count: list.length })
    return false
  }
}

async function loadAdminOpenids(db) {
  try {
    const cfg = (await db.collection('config').doc('app').get()).data
    return (cfg && cfg.adminOpenids) || []
  } catch (err) {
    if (isDocumentNotFound(err)) return []
    throw err
  }
}

function budgetExhausted(budgetState) {
  return !!(budgetState && budgetState.left <= 0)
}

function chargeRead(budgetState, n, kind) {
  if (!budgetState) return true
  const cost = n || 1
  budgetState.spent = budgetState.spent || 0
  budgetState.byKind = budgetState.byKind || {}
  if (budgetState.left < cost) {
    budgetState.left = 0
    return false
  }
  budgetState.left -= cost
  budgetState.spent += cost
  const key = kind || 'read'
  budgetState.byKind[key] = (budgetState.byKind[key] || 0) + cost
  return true
}

async function findBlockers(db, target, ticket, budgetState) {
  const blockers = []
  const reasons = []
  const incoming = (ticket && ticket.cursor) || {}
  const pastGate = incoming.scanKey && incoming.scanKey !== 'blockers' && incoming.phase !== 'blockers'
  function pause(step) {
    if (pastGate) return { continued: false, blockers, reasons }
    return {
      continued: true,
      blockers,
      reasons,
      cursor: { phase: 'blockers', scanKey: 'blockers', blockerStep: step }
    }
  }
  if (budgetExhausted(budgetState)) return pause('admin')

  const admins = await loadAdminOpenids(db)
  if (!chargeRead(budgetState, 1, 'blockers-admin')) return pause('admin')
  if (admins.indexOf(target) >= 0) {
    blockers.push('管理员未交接或未撤权')
    reasons.push(LEDGER_REASON.ADMIN_HANDOVER_REQUIRED)
    return { continued: false, blockers, reasons }
  }

  if (budgetExhausted(budgetState)) return pause('userActive')
  const userActive = (await db.collection('orders').where({
    userOpenid: target,
    status: db.command.in(ACTIVE_ORDER_STATUSES)
  }).limit(1).get()).data
  if (!chargeRead(budgetState, 1, 'blockers-userActive')) return pause('userActive')
  if (userActive.length) {
    blockers.push('进行中订单(作为用户)')
    reasons.push(LEDGER_REASON.ACTIVE_ORDER)
  }

  if (budgetExhausted(budgetState)) return pause('masterActive')
  const masterActive = (await db.collection('orders').where({
    masterOpenid: target,
    status: db.command.in(ACTIVE_ORDER_STATUSES)
  }).limit(1).get()).data
  if (!chargeRead(budgetState, 1, 'blockers-masterActive')) return pause('masterActive')
  if (masterActive.length) {
    blockers.push('进行中订单(作为师傅)')
    reasons.push(LEDGER_REASON.ACTIVE_ORDER)
  }

  if (budgetExhausted(budgetState)) return pause('ownOpen')
  const ownOpen = (await db.collection('complaints').where({
    fromOpenid: target,
    status: 'open'
  }).count()).total
  if (!chargeRead(budgetState, 1, 'blockers-ownOpen')) return pause('ownOpen')
  if (ownOpen) {
    blockers.push('本人发起的未结投诉')
    reasons.push(LEDGER_REASON.OPEN_COMPLAINT)
  }

  if (pastGate) return { continued: false, blockers, reasons }
  if (!blockers.length) {
    const related = await hasRelatedOpenComplaint(db, target, budgetState, incoming)
    if (related.continued) {
      return {
        continued: true,
        blockers,
        reasons,
        cursor: {
          phase: 'blockers',
          scanKey: 'blockers',
          blockerStep: 'related',
          blockerFieldIdx: related.blockerFieldIdx,
          blockerAfterId: isSubjectId(related.blockerAfterId, target) ? null : related.blockerAfterId,
          blockerAfterIsSubject: isSubjectId(related.blockerAfterId, target)
        }
      }
    }
    if (related.found) {
      blockers.push('涉及其订单的未结投诉')
      reasons.push(LEDGER_REASON.OPEN_COMPLAINT)
    }
  }

  if (ticket && ticket.adminHandover && ticket.adminHandover.pending) {
    blockers.push('管理员未交接或未撤权')
    reasons.push(LEDGER_REASON.ADMIN_HANDOVER_REQUIRED)
  }
  return { continued: false, blockers, reasons }
}

async function hasRelatedOpenComplaint(db, target, budgetState, cursor) {
  const fields = ['userOpenid', 'masterOpenid']
  let fieldIdx = cursor && cursor.blockerStep === 'related' && typeof cursor.blockerFieldIdx === 'number'
    ? cursor.blockerFieldIdx
    : 0
  let afterId = cursor && cursor.blockerStep === 'related'
    ? (readCursorId(cursor, 'blockerAfterId', target) || null)
    : null
  for (; fieldIdx < fields.length; fieldIdx += 1) {
    for (;;) {
      if (budgetExhausted(budgetState)) {
        return { continued: true, found: false, blockerFieldIdx: fieldIdx, blockerAfterId: afterId }
      }
      const page = await pageBy(db, 'orders', fields[fieldIdx], target, afterId, 100)
      if (!chargeRead(budgetState, 1, 'blockers-related-page')) {
        return { continued: true, found: false, blockerFieldIdx: fieldIdx, blockerAfterId: afterId }
      }
      const ids = page.rows.map(row => row._id)
      if (ids.length) {
        for (const group of chunkIds(ids, IN_QUERY_CHUNK)) {
          if (budgetExhausted(budgetState)) {
            return { continued: true, found: false, blockerFieldIdx: fieldIdx, blockerAfterId: afterId }
          }
          const cnt = (await db.collection('complaints').where({
            orderId: db.command.in(group),
            status: 'open'
          }).count()).total
          if (!chargeRead(budgetState, 1, 'blockers-related-count')) {
            return { continued: true, found: false, blockerFieldIdx: fieldIdx, blockerAfterId: afterId }
          }
          if (cnt) return { continued: false, found: true }
        }
      }
      if (!page.next) break
      afterId = page.next
    }
    afterId = null
  }
  return { continued: false, found: false }
}

function reservedSetFromIndexes(files, indexes) {
  const reserved = new Set()
  ;(indexes || []).forEach(idx => {
    if (files[idx]) reserved.add(files[idx])
  })
  return reserved
}

function reservedIndexesFromSet(files, reserved) {
  const indexes = []
  files.forEach((file, idx) => {
    if (reserved && reserved.has(file)) indexes.push(idx)
  })
  return indexes
}

function reservedResumeFor(ticket, row, step, target) {
  const cursor = (ticket && ticket.cursor) || {}
  const pending = readCursorId(cursor, 'pendingRowId', target)
  if (pending && String(pending) === String(row._id)) {
    const files = filesForStep(step, row)
    return {
      startIdx: cursor.reservedFileIdx || 0,
      prior: reservedSetFromIndexes(files, cursor.reservedIndexes)
    }
  }
  return { startIdx: 0, prior: [] }
}

function filesForStep(step, row) {
  if (!step || !row) return []
  if (step.action === 'delete_uploads') return (row.fileIDs || []).filter(Boolean)
  if (step.action === 'delete_listings' || step.action === 'anonymize_order_user') {
    return (row.photos || []).filter(Boolean)
  }
  if (step.action === 'delete_master') {
    return [].concat(row.qualPhotos || [], row.orphanQualPhotos || [], row.avatarPhoto ? [row.avatarPhoto] : []).filter(Boolean)
  }
  return []
}

function persistReservedPause(ticket, step, lastHandledId, pageAfterId, row, looked, target) {
  const files = filesForStep(step, row)
  ticket.cursor = {
    scanKey: step.key,
    reservedFileIdx: looked.nextIdx || 0,
    reservedIndexes: reservedIndexesFromSet(files, looked.reserved)
  }
  writeCursorId(ticket.cursor, 'afterId', lastHandledId || pageAfterId || null, target)
  writeCursorId(ticket.cursor, 'pendingRowId', row._id, target)
}

function clearReservedPause(ticket) {
  if (!ticket.cursor) return
  clearCursorId(ticket.cursor, 'pendingRowId')
  ticket.cursor.reservedFileIdx = 0
  ticket.cursor.reservedIndexes = []
}

async function continueReservedPause(db, ticket, step, budgetState, target) {
  const cursor = ticket.cursor || {}
  if (!cursor.pendingRowId && !cursor.pendingRowIsSubject) {
    return { pause: false, reserved: new Set(), row: null }
  }
  let row = null
  const liveId = readCursorId(cursor, 'pendingRowId', target)
  try {
    row = (await db.collection(step.collection).doc(String(liveId)).get()).data
  } catch (err) {
    if (!isDocumentNotFound(err)) throw err
  }
  chargeRead(budgetState, 1, 'identity-pending-row')
  if (!row) return { pause: false, reserved: new Set(), row: null }
  const files = filesForStep(step, row)
  const looked = await reservedFilesFor(
    db,
    files,
    budgetState,
    cursor.reservedFileIdx || 0,
    reservedSetFromIndexes(files, cursor.reservedIndexes)
  )
  ticket.cursor = Object.assign({}, cursor, {
    reservedFileIdx: looked.nextIdx || 0,
    reservedIndexes: reservedIndexesFromSet(files, looked.reserved)
  })
  if (looked.exhausted) return { pause: true, reserved: looked.reserved, row }
  return { pause: false, reserved: looked.reserved, row }
}

async function applyAction(deps, ticket, target, subjectId, step, rows, failedFiles) {
  const { db, deleteFilesStrict, deletedFiles, reservedFiles, budgetState, afterId } = deps
  const summary = Object.assign({
    ordersAnonymized: 0,
    masterOrdersAnonymized: 0,
    reviewsUnlinked: 0,
    complaintsUnlinked: 0,
    uploadLogsRemoved: 0,
    listingsRemoved: 0,
    contactLogsRemoved: 0,
    memberLogsRetained: 0,
    mediaChecksUnlinked: 0,
    moderationJobsUnlinked: 0,
    moderationReviewsUnlinked: 0,
    filesDeleted: 0,
    userRemoved: false,
    masterRemoved: false,
    ticketsScrubbed: 0
  }, ticket.summary || {})
  const processedTargets = ticket.processedTargets || { orders: [], listings: [], masters: [] }
  let handled = 0
  let lastHandledId = null

  for (const row of rows) {
    if (step.action === 'delete_uploads') {
      const resume = reservedResumeFor(ticket, row, step, target)
      const looked = await reservedFilesFor(db, row.fileIDs, budgetState, resume.startIdx, resume.prior)
      looked.reserved.forEach(file => reservedFiles.add(file))
      if (looked.exhausted) {
        persistReservedPause(ticket, step, lastHandledId, afterId, row, looked, target)
        ticket.summary = summary
        ticket.processedTargets = processedTargets
        return { handled, pause: 'reserved_budget' }
      }
      clearReservedPause(ticket)
      if (row.status === 'pending' && !(await tryDeleteFiles(deleteFilesStrict, row.fileIDs, failedFiles, 'upload_logs', deletedFiles, reservedFiles))) continue
      await db.collection('upload_logs').doc(row._id).remove()
      summary.uploadLogsRemoved++
      if (row.fileIDs && row.fileIDs.length && row.status === 'pending') summary.filesDeleted += row.fileIDs.length
    } else if (step.action === 'delete_listings') {
      const resume = reservedResumeFor(ticket, row, step, target)
      const looked = await reservedFilesFor(db, row.photos, budgetState, resume.startIdx, resume.prior)
      looked.reserved.forEach(file => reservedFiles.add(file))
      if (looked.exhausted) {
        persistReservedPause(ticket, step, lastHandledId, afterId, row, looked, target)
        ticket.summary = summary
        ticket.processedTargets = processedTargets
        return { handled, pause: 'reserved_budget' }
      }
      clearReservedPause(ticket)
      if (!(await tryDeleteFiles(deleteFilesStrict, row.photos, failedFiles, 'listing photos', deletedFiles, reservedFiles))) continue
      await db.collection('listings').doc(row._id).remove()
      // cleanupPending 记录属于 T0-05 媒体清理阶段,保留到阶段 4 再删文件并清标记。
      await db.collection('media_checks').where({ targetId: row._id, cleanupPending: db.command.neq(true) }).remove()
      summary.listingsRemoved++
      if (row.photos) summary.filesDeleted += (row.photos || []).filter(Boolean).length
      rememberHost(processedTargets, 'listings', row._id, target)
    } else if (step.action === 'delete_docs') {
      await db.collection(step.collection).doc(row._id).remove()
      if (step.collection === 'contact_logs') summary.contactLogsRemoved++
    } else if (step.action === 'anonymize_order_user') {
      const resume = reservedResumeFor(ticket, row, step, target)
      const looked = await reservedFilesFor(db, row.photos, budgetState, resume.startIdx, resume.prior)
      looked.reserved.forEach(file => reservedFiles.add(file))
      if (looked.exhausted) {
        persistReservedPause(ticket, step, lastHandledId, afterId, row, looked, target)
        ticket.summary = summary
        ticket.processedTargets = processedTargets
        return { handled, pause: 'reserved_budget' }
      }
      clearReservedPause(ticket)
      if (!(await tryDeleteFiles(deleteFilesStrict, row.photos, failedFiles, 'order photos', deletedFiles, reservedFiles))) continue
      const data = Object.assign({
        userOpenid: subjectId,
        privacyCleaned: true,
        deletionCleanedAt: db.serverDate()
      }, ORDER_USER_CLEAR_FIELDS)
      await db.collection('orders').doc(row._id).update({ data })
      summary.ordersAnonymized++
      if (row.photos) summary.filesDeleted += (row.photos || []).filter(Boolean).length
      rememberHost(processedTargets, 'orders', row._id, target)
    } else if (step.action === 'anonymize_order_master') {
      await db.collection('orders').doc(row._id).update({
        data: { masterOpenid: subjectId, masterName: '', masterPhone: '' }
      })
      summary.masterOrdersAnonymized++
      rememberHost(processedTargets, 'orders', row._id, target)
    } else if (step.action === 'unlink_listing_removed_by') {
      await db.collection('listings').doc(row._id).update({ data: { removedBy: subjectId } })
    } else if (step.action === 'unlink_subject') {
      await db.collection(step.collection).doc(row._id).update({ data: setPathData(step.field, subjectId) })
      summary.reviewsUnlinked++
    } else if (step.action === 'unlink_closed_complaint') {
      if (row.status !== 'closed') continue
      await db.collection('complaints').doc(row._id).update({ data: { fromOpenid: subjectId } })
      summary.complaintsUnlinked++
    } else if (step.action === 'retain_member_log') {
      await db.collection('member_logs').doc(row._id).update({
        data: { masterId: subjectId, masterName: '' }
      })
      summary.memberLogsRetained++
    } else if (step.action === 'retain_member_log_operator') {
      await db.collection('member_logs').doc(row._id).update({
        data: { operator: subjectId }
      })
      summary.memberLogsRetained++
    } else if (step.action === 'unlink_moderation_job') {
      // 只解绑主体与清空非 T0-05 认领的 fileID;绝不删除云文件,也不改 status/outbox。
      await unlinkOneModerationJob(db, row, subjectId, target, summary)
    } else if (step.action === 'unlink_moderation_review') {
      await db.collection('moderation_reviews').doc(row._id).update({
        data: setPathData(step.field, subjectId)
      })
      summary.moderationReviewsUnlinked++
    } else if (step.action === 'delete_master') {
      const masterFiles = [].concat(row.qualPhotos || [], row.orphanQualPhotos || [], row.avatarPhoto ? [row.avatarPhoto] : [])
      await db.collection('media_checks').where({ targetId: row._id, status: 'pending' })
        .update({ data: { status: 'superseded' } })
      const resume = reservedResumeFor(ticket, row, step, target)
      const looked = await reservedFilesFor(db, masterFiles, budgetState, resume.startIdx, resume.prior)
      looked.reserved.forEach(file => reservedFiles.add(file))
      if (looked.exhausted) {
        persistReservedPause(ticket, step, lastHandledId, afterId, row, looked, target)
        ticket.summary = summary
        ticket.processedTargets = processedTargets
        return { handled, pause: 'reserved_budget' }
      }
      clearReservedPause(ticket)
      if (!(await tryDeleteFiles(deleteFilesStrict, masterFiles, failedFiles, 'masterPhotos', deletedFiles, reservedFiles))) continue
      await db.collection('masters').doc(row._id).remove()
      summary.masterRemoved = true
      summary.filesDeleted += masterFiles.filter(Boolean).length
      rememberHost(processedTargets, 'masters', row._id, target)
    } else if (step.action === 'delete_user') {
      try {
        await db.collection('users').doc(row._id).remove()
      } catch (e) {
        failedFiles.push({ tag: 'users.remove', count: 1 })
        continue
      }
      if (chargeRead(budgetState, 1, 'users-count')) {
        const left = (await db.collection('users').where({ _id: target }).count()).total
        if (left === 0) summary.userRemoved = true
        else failedFiles.push({ tag: 'users.remove', count: 1 })
      }
    } else if (step.action === 'scrub_ticket') {
      const data = {
        openid: '',
        operator: row.operator ? subjectId : '',
        lastRunBy: row.lastRunBy ? subjectId : ''
      }
      if (row._id === ticket._id) await deps.persist(data)
      else await db.collection('deletion_requests').doc(row._id).update({ data })
      summary.ticketsScrubbed++
    } else if (step.action === 'scrub_ticket_actor') {
      const data = setPathData(step.field, subjectId)
      if (row._id === ticket._id) await deps.persist(data)
      else await db.collection('deletion_requests').doc(row._id).update({ data })
      summary.ticketsScrubbed++
    }
    lastHandledId = row._id
    handled++
  }

  ticket.summary = summary
  ticket.processedTargets = processedTargets
  return { handled }
}

async function residualIdentityScan(db, target, budgetState, cursor) {
  const plan = residualScanPlan()
  let idx = cursor && typeof cursor.identityCheckIdx === 'number' ? cursor.identityCheckIdx : 0
  const residuals = (cursor && Array.isArray(cursor.identityResiduals))
    ? cursor.identityResiduals.slice()
    : []
  while (idx < plan.length) {
    if (budgetState && budgetState.left <= 0) {
      return { continued: true, residuals, identityCheckIdx: idx }
    }
    const check = plan[idx]
    const filter = {}
    filter[check.field] = target
    const total = (await db.collection(check.collection).where(filter).count()).total
    if (total > 0) residuals.push({ collection: check.collection, field: check.field, count: total })
    chargeRead(budgetState, 1, 'residual-identity')
    idx += 1
  }
  return { continued: false, residuals, identityCheckIdx: idx }
}

// 独立核验 API。processTicket 里 host-linked 走 budgeted residualHostLinkedWalk,
// 这里的 host-linked 仅给测试/离线调用,同样流式分页,不先收集全部 hostId。
async function residualScan(db, target, options) {
  const identity = await residualIdentityScan(
    db, target, options && options.budgetState, options && options.cursor
  )
  const residuals = identity.residuals || []
  if (identity.continued) {
    return {
      residuals,
      continued: true,
      cursor: {
        phase: 'residual-identity',
        identityCheckIdx: identity.identityCheckIdx,
        identityResiduals: residuals
      }
    }
  }
  const walked = await residualHostLinkedJobs(db, target, Object.assign({}, options || {}, { returnWalk: true }))
  if (walked.count) {
    residuals.push({ collection: 'moderation_jobs', field: 'fileID', via: 'host_linked', count: walked.count })
  }
  if (walked.mediaCount) {
    residuals.push({ collection: 'media_checks', field: 'fileID', via: 'host_linked', count: walked.mediaCount })
  }
  if (walked.continued) {
    return {
      residuals,
      continued: true,
      cursor: walked.cursor,
      count: walked.count || 0,
      mediaCount: walked.mediaCount || 0
    }
  }
  return {
    residuals,
    continued: false,
    cursor: { scanKey: null, afterId: null }
  }
}

async function claimTicket(db, ticket, now, leaseMs, owner) {
  if (ticket.policyVersion != null && Number(ticket.policyVersion) > MATRIX_VERSION) return null
  const token = 'lease_' + nowMs(now) + '_' + Math.random().toString(36).slice(2, 10)
  const leaseExpiresAt = new Date(nowMs(now) + leaseMs)
  const base = {
    status: DELETION_STATUS.RUNNING,
    leaseOwner: owner,
    leaseToken: token,
    leaseExpiresAt,
    policyVersion: MATRIX_VERSION
  }
  const claimWhere = { _id: ticket._id, status: ticket.status }
  // 缺失/旧 policyVersion 只在领取迁移入口升级;领取时必须确认候选版本未变。
  claimWhere.policyVersion = ticket.policyVersion === undefined
    ? db.command.exists(false)
    : ticket.policyVersion
  if (ticket.status === DELETION_STATUS.RUNNING) {
    if (!leaseExpired(ticket, now)) return null
    claimWhere.leaseToken = ticket.leaseToken || ''
  }
  const res = await db.collection('deletion_requests').where(claimWhere).update({ data: base })
  if (!res.stats.updated) return null
  // 迁移/领取可能建立在旧候选快照上;处理必须使用写后数据库中的最新工单内容。
  const claimed = (await db.collection('deletion_requests').doc(ticket._id).get()).data
  if (!claimed || claimed.status !== DELETION_STATUS.RUNNING ||
    claimed.leaseToken !== token || claimed.policyVersion !== MATRIX_VERSION) return null
  return claimed
}

async function pickTickets(db, now, limit) {
  const rows = (await db.collection('deletion_requests')
    .where({ status: db.command.in([DELETION_STATUS.OPEN, DELETION_STATUS.PENDING_RETRY, DELETION_STATUS.RUNNING]) })
    .limit(50).get()).data
  const ready = rows.filter(row => {
    if (row.status === DELETION_STATUS.RUNNING) return leaseExpired(row, now)
    return row.status === DELETION_STATUS.OPEN || row.status === DELETION_STATUS.PENDING_RETRY
  })
  return ready.slice(0, limit)
}

async function resolveTarget(db, ticket, budgetState) {
  const legacy = ticket.openid || null
  if (ticket.subjectId) {
    if (budgetExhausted(budgetState)) {
      return {
        ok: false,
        continued: true,
        code: 'BUDGET',
        sanitizeTarget: legacy || null
      }
    }
    const rec = await readEscrowRecord(db, ticket.subjectId)
    if (!chargeRead(budgetState, 1, 'escrow')) {
      return {
        ok: false,
        continued: true,
        code: 'BUDGET',
        sanitizeTarget: (rec.ok && rec.openid) || legacy || null
      }
    }
    if (rec.ok) {
      return {
        ok: true,
        target: rec.openid,
        subjectId: ticket.subjectId,
        sanitizeTarget: rec.openid
      }
    }
  }
  if (legacy) {
    return {
      ok: true,
      target: legacy,
      subjectId: ticket.subjectId || 'legacy',
      sanitizeTarget: legacy
    }
  }
  if (ticket._id && !String(ticket._id).startsWith('del_')) {
    return {
      ok: true,
      target: ticket._id,
      subjectId: ticket.subjectId || 'legacy',
      sanitizeTarget: ticket._id
    }
  }
  return { ok: false, code: 'SUBJECT_UNRESOLVED', sanitizeTarget: null }
}

function nextScanIndex(ticket) {
  const cursor = ticket.cursor || {}
  if (!cursor.scanKey) return 0
  if (HOST_LINKED_SCAN_PLAN[0] && cursor.scanKey === HOST_LINKED_SCAN_PLAN[0].key) return SCAN_PLAN.length
  if (cursor.scanKey === 'users.count') return SCAN_PLAN.length
  if (cursor.scanKey === 'blockers' || cursor.phase === 'blockers') return 0
  const idx = SCAN_PLAN.findIndex(step => step.key === cursor.scanKey)
  return idx < 0 ? 0 : idx
}

async function processClaimedTicket(deps, ticket, budgetState) {
  const { db, now, deleteFilesStrict, log, options } = deps
  const logger = log || noopLog()
  const failedFiles = []
  let persistOpenid = ticket.openid || null
  const persist = async (data) => {
    if (!(await updateTicket(db, ticket, data, persistOpenid))) throw lostLeaseError(ticket)
  }
  // processTicket 也可能由恢复路径直接调用;入口先 fencing,阻止 stale invocation 继续写。
  if (!(await ownsTicketLease(db, ticket))) throw lostLeaseError(ticket)
  const resolved = await resolveTarget(db, ticket, budgetState)
  if (resolved.sanitizeTarget) persistOpenid = resolved.sanitizeTarget
  if (resolved.continued) {
    await persist(persistOpenid
      ? {
        status: DELETION_STATUS.PENDING_RETRY,
        cursor: ticket.cursor,
        summary: ticket.summary,
        processedTargets: ticket.processedTargets,
        leaseToken: '',
        leaseExpiresAt: new Date(0),
        lastRunAt: db.serverDate()
      }
      : {
        status: DELETION_STATUS.PENDING_RETRY,
        cursor: stripRecoverableIds(ticket.cursor),
        processedTargets: emptyProcessedTargets(),
        leaseToken: '',
        leaseExpiresAt: new Date(0),
        lastRunAt: db.serverDate()
      })
    return { status: DELETION_STATUS.PENDING_RETRY, continued: true, escrowBudget: true }
  }
  if (!resolved.ok) {
    await persist(persistOpenid
      ? {
        status: DELETION_STATUS.PENDING_RETRY,
        lastError: resolved.code,
        cursor: ticket.cursor,
        processedTargets: ticket.processedTargets,
        leaseToken: '',
        leaseExpiresAt: new Date(0)
      }
      : {
        status: DELETION_STATUS.PENDING_RETRY,
        lastError: resolved.code,
        cursor: stripRecoverableIds(ticket.cursor),
        processedTargets: emptyProcessedTargets(),
        leaseToken: '',
        leaseExpiresAt: new Date(0)
      })
    return { status: DELETION_STATUS.PENDING_RETRY, reason: resolved.code }
  }
  const target = resolved.target
  persistOpenid = target
  const subjectId = resolved.subjectId === 'legacy'
    ? (ticket.subjectId || 'sub_legacy')
    : resolved.subjectId

  const blocked = await findBlockers(db, target, ticket, budgetState)
  if (blocked.continued) {
    await persist( {
      status: DELETION_STATUS.PENDING_RETRY,
      cursor: blocked.cursor,
      summary: ticket.summary,
      processedTargets: ticket.processedTargets,
      leaseToken: '',
      leaseExpiresAt: new Date(0),
      lastRunAt: db.serverDate()
    })
    return { status: DELETION_STATUS.PENDING_RETRY, continued: true, blockersScan: true }
  }
  if (blocked.blockers.length) {
    await writeLedger(db, {
      ticketId: ticket._id,
      action: blocked.reasons[0] === LEDGER_REASON.ADMIN_HANDOVER_REQUIRED
        ? LEDGER_ACTION.HANDOVER_REQUIRED
        : LEDGER_ACTION.BLOCKED,
      decision: LEDGER_DECISION.BLOCKED,
      reason: blocked.reasons[0],
      subjectId,
      actorId: 'system',
      targetType: 'ticket',
      targetId: ticket._id,
      seq: 0
    })
    await persist( {
      status: DELETION_STATUS.OPEN,
      lastBlockers: blocked.blockers,
      lastBlockedAt: db.serverDate(),
      leaseToken: '',
      leaseExpiresAt: new Date(0)
    })
    return { status: DELETION_STATUS.OPEN, blocked: true, blockers: blocked.blockers }
  }

  ticket.summary = ticket.summary || {}
  ticket.processedTargets = sanitizeProcessedTargets(
    ticket.processedTargets || { orders: [], listings: [], masters: [] },
    target
  )
  const deletedFiles = new Set()
  const reservedFiles = new Set()
  let scanIdx = nextScanIndex(ticket)
  const onHostSweep = !!(ticket.cursor && HOST_LINKED_SCAN_PLAN[0] &&
    ticket.cursor.scanKey === HOST_LINKED_SCAN_PLAN[0].key)
  let afterId = onHostSweep
    ? null
    : readCursorId(ticket.cursor, 'afterId', target)
  let batches = 0

  while (scanIdx < SCAN_PLAN.length && budgetState.left > 0) {
    const step = SCAN_PLAN[scanIdx]
    const pending = ticket.cursor || {}
    if ((pending.pendingRowId || pending.pendingRowIsSubject) && pending.scanKey === step.key) {
      const cont = await continueReservedPause(db, ticket, step, budgetState, target)
      cont.reserved.forEach(file => reservedFiles.add(file))
      if (cont.pause) {
        await persist( {
          status: DELETION_STATUS.PENDING_RETRY,
          cursor: ticket.cursor,
          progress: ticket.progress,
          summary: ticket.summary,
          processedTargets: ticket.processedTargets,
          failedOps: [],
          leaseToken: '',
          leaseExpiresAt: new Date(0),
          lastRunAt: db.serverDate()
        })
        return { status: DELETION_STATUS.PENDING_RETRY, continued: true, batches, reservedPause: true }
      }
      if (!cont.row) {
        clearReservedPause(ticket)
        afterId = readCursorId(pending, 'afterId', target) || afterId
        continue
      }
      const appliedPending = await applyAction(
        { db, deleteFilesStrict, deletedFiles, reservedFiles, budgetState, afterId, step, persist },
        ticket, target, subjectId, step, [cont.row], failedFiles
      )
      batches += 1
      if (appliedPending && appliedPending.pause === 'reserved_budget') {
        await persist( {
          status: DELETION_STATUS.PENDING_RETRY,
          cursor: ticket.cursor,
          progress: ticket.progress,
          summary: ticket.summary,
          processedTargets: ticket.processedTargets,
          failedOps: [],
          leaseToken: '',
          leaseExpiresAt: new Date(0),
          lastRunAt: db.serverDate()
        })
        return { status: DELETION_STATUS.PENDING_RETRY, continued: true, batches, reservedPause: true }
      }
      afterId = cont.row._id
      clearReservedPause(ticket)
      if (failedFiles.length) break
      continue
    }

    const take = Math.min(options.batchSize, Math.max(1, budgetState.left || 1))
    const page = await pageBy(db, step.collection, step.field, target, afterId, take)
    if (!page.rows.length) {
      chargeRead(budgetState, 1, 'identity-empty')
      scanIdx += 1
      afterId = null
      await persist( {
        cursor: { scanKey: SCAN_PLAN[scanIdx] ? SCAN_PLAN[scanIdx].key : null, afterId: null },
        progress: ticket.progress,
        summary: ticket.summary,
        processedTargets: ticket.processedTargets
      })
      continue
    }

    chargeRead(budgetState, 1, 'identity-page')
    const applied = await applyAction(
      { db, deleteFilesStrict, deletedFiles, reservedFiles, budgetState, afterId, step, persist },
      ticket, target, subjectId, step, page.rows, failedFiles
    )
    const handled = applied && typeof applied.handled === 'number' ? applied.handled : applied
    batches += 1
    if (applied && applied.pause === 'reserved_budget') {
      await persist( {
        status: DELETION_STATUS.PENDING_RETRY,
        cursor: ticket.cursor,
        progress: ticket.progress,
        summary: ticket.summary,
        processedTargets: ticket.processedTargets,
        failedOps: [],
        leaseToken: '',
        leaseExpiresAt: new Date(0),
        lastRunAt: db.serverDate()
      })
      return { status: DELETION_STATUS.PENDING_RETRY, continued: true, batches, reservedPause: true }
    }
    afterId = page.next

    const seq = ((ticket.progress && ticket.progress.batchSeq) || 0) + 1
    ticket.progress = Object.assign({}, ticket.progress, { batchSeq: seq })
    await writeLedger(db, {
      ticketId: ticket._id,
      action: failedFiles.length ? LEDGER_ACTION.BATCH_FAILED : LEDGER_ACTION.BATCH,
      decision: failedFiles.length ? LEDGER_DECISION.FAILED : LEDGER_DECISION.CONTINUED,
      reason: failedFiles.length ? LEDGER_REASON.FILE_DELETE_FAILED : LEDGER_REASON.BATCH_OK,
      subjectId,
      actorId: 'system',
      targetType: step.collection,
      targetId: ledgerTargetId(page.rows[page.rows.length - 1]._id, target),
      seq,
      batchId: step.key + ':' + seq,
      docCount: handled,
      changedFields: step.action.indexOf('anonymize') === 0
        ? changedFieldNames(ORDER_USER_CLEAR_FIELDS)
        : [step.field]
    })

    if (page.next) {
      await persist( {
        cursor: { scanKey: step.key, afterId: page.next },
        progress: ticket.progress,
        summary: ticket.summary,
        processedTargets: ticket.processedTargets,
        status: DELETION_STATUS.RUNNING
      })
    } else {
      scanIdx += 1
      afterId = null
      await persist( {
        cursor: { scanKey: SCAN_PLAN[scanIdx] ? SCAN_PLAN[scanIdx].key : null, afterId: null },
        progress: ticket.progress,
        summary: ticket.summary,
        processedTargets: ticket.processedTargets
      })
    }
    if (failedFiles.length) break
  }

  if (failedFiles.length) {
    await persist( {
      status: DELETION_STATUS.PENDING_RETRY,
      cursor: identityRestartCursor(),
      failedOps: failedFiles.map(item => item.tag),
      leaseToken: '',
      leaseExpiresAt: new Date(0),
      lastRunAt: db.serverDate()
    })
    return { status: DELETION_STATUS.PENDING_RETRY, batches, failed: failedFiles.length }
  }

  if (scanIdx < SCAN_PLAN.length || afterId) {
    await persist( {
      status: DELETION_STATUS.PENDING_RETRY,
      cursor: {
        scanKey: SCAN_PLAN[scanIdx] ? SCAN_PLAN[scanIdx].key : null,
        afterId: afterId || null
      },
      progress: ticket.progress,
      summary: ticket.summary,
      processedTargets: ticket.processedTargets,
      leaseToken: '',
      leaseExpiresAt: new Date(0),
      lastRunAt: db.serverDate()
    })
    return { status: DELETION_STATUS.PENDING_RETRY, continued: true, batches }
  }

  const residualPhase = isResidualPhase(ticket.cursor && ticket.cursor.phase)
  // 用户文档可能本来就不存在:核验通过才算 userRemoved。计入 docBudget。
  // 已进入 host/residual 续跑时不再占用预算,避免吃掉 via/job 页。
  if (!onHostSweep && !residualPhase) {
    if (budgetExhausted(budgetState)) {
      await persist( {
        status: DELETION_STATUS.PENDING_RETRY,
        cursor: { scanKey: 'users.count', afterId: null },
        progress: ticket.progress,
        summary: ticket.summary,
        processedTargets: ticket.processedTargets,
        leaseToken: '',
        leaseExpiresAt: new Date(0),
        lastRunAt: db.serverDate()
      })
      return { status: DELETION_STATUS.PENDING_RETRY, continued: true, batches, userCount: true }
    }
    const userLeft = (await db.collection('users').where({ _id: target }).count()).total
    chargeRead(budgetState, 1, 'users-count')
    if (userLeft === 0) {
      ticket.summary = Object.assign({}, ticket.summary, { userRemoved: true })
    }
  }
  if (!residualPhase) {
    const sweep = await sweepHostLinkedModerationJobs(db, ticket, target, subjectId, budgetState, options)
    if (sweep.continued) {
      await persist( {
        status: DELETION_STATUS.PENDING_RETRY,
        cursor: sweep.cursor,
        progress: ticket.progress,
        summary: ticket.summary,
        processedTargets: ticket.processedTargets,
        leaseToken: '',
        leaseExpiresAt: new Date(0),
        lastRunAt: db.serverDate()
      })
      return { status: DELETION_STATUS.PENDING_RETRY, continued: true, batches, hostSweep: true }
    }
  }

  const residualWalk = await residualHostLinkedWalk(db, ticket, target, subjectId, budgetState, options)
  if (residualWalk.continued) {
    await persist( {
      status: DELETION_STATUS.PENDING_RETRY,
      cursor: residualWalk.cursor,
      progress: ticket.progress,
      summary: ticket.summary,
      processedTargets: ticket.processedTargets,
      leaseToken: '',
      leaseExpiresAt: new Date(0),
      lastRunAt: db.serverDate()
    })
    return { status: DELETION_STATUS.PENDING_RETRY, continued: true, batches, residualWalk: true }
  }

  const identityCursor = Object.assign({}, residualWalk.cursor || {}, {
    phase: 'residual-identity',
    scanKey: HOST_LINKED_SCAN_PLAN[0] ? HOST_LINKED_SCAN_PLAN[0].key : 'moderation_jobs.host_linked',
    residualCount: residualWalk.count || 0,
    residualMediaCount: residualWalk.mediaCount || 0
  })
  const identityWalk = await residualIdentityScan(
    db,
    target,
    budgetState,
    ticket.cursor && ticket.cursor.phase === 'residual-identity'
      ? ticket.cursor
      : { identityCheckIdx: 0, identityResiduals: [] }
  )
  if (identityWalk.continued) {
    await persist( {
      status: DELETION_STATUS.PENDING_RETRY,
      cursor: Object.assign({}, identityCursor, {
        identityCheckIdx: identityWalk.identityCheckIdx,
        identityResiduals: identityWalk.residuals
      }),
      progress: ticket.progress,
      summary: ticket.summary,
      processedTargets: ticket.processedTargets,
      leaseToken: '',
      leaseExpiresAt: new Date(0),
      lastRunAt: db.serverDate()
    })
    return { status: DELETION_STATUS.PENDING_RETRY, continued: true, batches, residualIdentity: true }
  }

  const residuals = identityWalk.residuals || []
  if (residualWalk.count) {
    residuals.push({
      collection: 'moderation_jobs',
      field: 'fileID',
      via: 'host_linked',
      count: residualWalk.count
    })
  }
  if (residualWalk.mediaCount) {
    residuals.push({
      collection: 'media_checks',
      field: 'fileID',
      via: 'host_linked',
      count: residualWalk.mediaCount
    })
  }
  await writeLedger(db, {
    ticketId: ticket._id,
    action: LEDGER_ACTION.VERIFY,
    decision: residuals.length ? LEDGER_DECISION.FAILED : LEDGER_DECISION.COMPLETED,
    reason: residuals.length ? LEDGER_REASON.RESIDUAL_FOUND : LEDGER_REASON.VERIFY_OK,
    subjectId,
    actorId: 'system',
    targetType: 'ticket',
    targetId: ticket._id,
    seq: 9000,
    docCount: residuals.length
  })

  if (residuals.length) {
    await persist( {
      status: DELETION_STATUS.PENDING_RETRY,
      cursor: identityRestartCursor(),
      lastResiduals: residuals.map(item => item.collection + '.' + item.field),
      leaseToken: '',
      leaseExpiresAt: new Date(0)
    })
    logger.warn('deletion residual found', { deletionRequestId: ticket._id })
    return { status: DELETION_STATUS.PENDING_RETRY, residuals }
  }

  await writeLedger(db, {
    ticketId: ticket._id,
    action: LEDGER_ACTION.COMPLETE,
    decision: LEDGER_DECISION.COMPLETED,
    reason: LEDGER_REASON.COMPLETED,
    subjectId,
    actorId: 'system',
    targetType: 'ticket',
    targetId: ticket._id,
    seq: 9001
  })

  await persist( {
    status: DELETION_STATUS.EXECUTED,
    cursor: { scanKey: null, afterId: null },
    failedOps: [],
    lastBlockers: [],
    lastResiduals: [],
    leaseToken: '',
    leaseExpiresAt: new Date(0),
    openid: '',
    processedTargets: ticket.processedTargets,
    summary: ticket.summary,
    execution: Object.assign({
      executedAt: new Date(nowMs(now)),
      retained: [
        'member_logs:accounting_retained_subject_pseudonymized',
        'reviews/closed_complaints:free_text_legal_hold_not_anonymized',
        'moderation_jobs:technical_trace_unlinked_fileID_cleared_files_not_deleted_here',
        'moderation_reviews:decision_audit_subject_pseudonymized',
        'moderation_callback_inbox/outbox_events:no_subject_identity_handled_via_host',
        'moderation_worker_state:system_cursor_not_subject_scoped',
        'invariant_checks:state_machine_and_root_evidence_retained_unchanged_no_direct_pii',
        'invariant_events:append_only_audit_retained_unchanged_no_direct_pii',
        'invariant_worker_state:global_recovery_singleton_retained_unchanged',
        'audit_ledger:append_only_pseudonymous',
        'key_escrow:sealed_subject_placeholder_hosting'
      ]
    }, ticket.summary, { policyVersion: MATRIX_VERSION })
  })
  return { status: DELETION_STATUS.EXECUTED, batches }
}

async function processTicket(deps, ticket, budgetState) {
  try {
    return await processClaimedTicket(deps, ticket, budgetState)
  } catch (err) {
    if (!err || err.code !== LOST_LEASE_CODE) throw err
    return {
      status: ticket && ticket.status,
      lostLease: true,
      staleInvocation: true
    }
  }
}

async function runDeletionPhase(deps) {
  const options = Object.assign({}, DEFAULTS, (deps && deps.options) || {})
  const db = deps.db
  const now = deps.now || new Date()
  const log = deps.log || noopLog()
  const counters = {
    deletionTicketsClaimed: 0,
    deletionBatches: 0,
    deletionExecuted: 0,
    deletionBlocked: 0,
    deletionRetry: 0,
    deletionPhaseFailed: 0
  }
  const budgetState = { left: options.docBudget, spent: 0, byKind: {} }
  try {
    const candidates = await pickTickets(db, now, options.ticketLimit)
    for (const raw of candidates) {
      if (ACTIVE_DELETION_STATUSES.indexOf(raw.status) < 0) continue
      const claimed = await claimTicket(db, raw, now, options.leaseMs, 'cronTimeout')
      if (!claimed) continue
      counters.deletionTicketsClaimed++
      const result = await processTicket({
        db,
        now,
        deleteFilesStrict: deps.deleteFilesStrict,
        log,
        options
      }, claimed, budgetState)
      counters.deletionBatches += result.batches || 0
      if (!result.lostLease) {
        if (result.status === DELETION_STATUS.EXECUTED) counters.deletionExecuted++
        else if (result.blocked) counters.deletionBlocked++
        else counters.deletionRetry++
      }
      if (budgetState.left <= 0) break
    }
  } catch (e) {
    counters.deletionPhaseFailed = 1
    log.error('deletion phase failed', {}, e)
  }
  return {
    ok: true,
    counters,
    budget: {
      left: budgetState.left,
      spent: budgetState.spent || 0,
      byKind: budgetState.byKind || {},
      contract: DOC_BUDGET_CONTRACT
    }
  }
}

module.exports = {
  DEFAULTS,
  runDeletionPhase,
  processTicket,
  residualScan,
  findBlockers,
  pageBy,
  jobTake,
  chargeRead,
  DOC_BUDGET_CONTRACT,
  collectSubjectHostIds,
  writeCursorId,
  readCursorId,
  clearCursorId,
  CURSOR_ID_FLAGS
}
