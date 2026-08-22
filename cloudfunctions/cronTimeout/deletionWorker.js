// 删除 worker:随机工单上的稳定游标、小批量、租约与完成前残留核验
// 由 cronTimeout 删除阶段调用;超过 1000 条靠续跑收敛,不在单次 limit(1000) 内假装完成。
// 管理员主体必须先从 config.adminOpenids 撤权/交接。
// 本阶段只处理 deletion_requests 工单;不得把 moderation_jobs / outbox_events
// / callback inbox 当任务队列出队,也不得删除 T0-05 cleanupPending 已认领的文件。

const {
  DELETION_STATUS,
  ACTIVE_DELETION_STATUSES,
  LEDGER_ACTION,
  LEDGER_DECISION,
  LEDGER_REASON,
  ORDER_USER_CLEAR_FIELDS,
  SCAN_PLAN,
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

async function pageBy(db, collection, field, value, afterId, limit) {
  const filter = {}
  filter[field] = value
  if (afterId) filter._id = db.command.gt(afterId)
  const rows = (await db.collection(collection).where(filter).orderBy('_id', 'asc').limit(limit).get()).data
  return {
    rows,
    next: rows.length === limit ? rows[rows.length - 1]._id : null
  }
}

async function updateTicket(db, ticketId, data) {
  await db.collection('deletion_requests').doc(ticketId).update({ data })
}

async function writeLedger(db, event) {
  return appendLedger(db, event, { source: 'server' })
}

function changedFieldNames(clearFields) {
  return Object.keys(clearFields || {})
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

async function loadReservedCleanupFiles(db) {
  // T0-05 cleanupPending 文件归媒体清理阶段,删除阶段不得再删同一 fileID。
  // 必须分页扫完,不能用固定前 100 条让后续记录与删除阶段重叠。
  const reserved = new Set()
  let afterId = null
  for (;;) {
    let query = db.collection('media_checks').where({ cleanupPending: true }).orderBy('_id', 'asc').limit(100)
    if (afterId) query = db.collection('media_checks').where({ cleanupPending: true, _id: db.command.gt(afterId) }).orderBy('_id', 'asc').limit(100)
    const rows = (await query.get()).data || []
    rows.forEach(row => { if (row.fileID) reserved.add(row.fileID) })
    if (rows.length < 100) break
    afterId = rows[rows.length - 1]._id
  }
  return reserved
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
  const cfg = (await db.collection('config').doc('app').get().catch(() => ({ data: null }))).data
  return (cfg && cfg.adminOpenids) || []
}

async function findBlockers(db, target, ticket) {
  const blockers = []
  const reasons = []
  const admins = await loadAdminOpenids(db)
  if (admins.indexOf(target) >= 0) {
    blockers.push('管理员未交接或未撤权')
    reasons.push(LEDGER_REASON.ADMIN_HANDOVER_REQUIRED)
    return { blockers, reasons }
  }

  const userActive = (await db.collection('orders').where({
    userOpenid: target,
    status: db.command.in(ACTIVE_ORDER_STATUSES)
  }).limit(1).get()).data
  if (userActive.length) {
    blockers.push('进行中订单(作为用户)')
    reasons.push(LEDGER_REASON.ACTIVE_ORDER)
  }
  const masterActive = (await db.collection('orders').where({
    masterOpenid: target,
    status: db.command.in(ACTIVE_ORDER_STATUSES)
  }).limit(1).get()).data
  if (masterActive.length) {
    blockers.push('进行中订单(作为师傅)')
    reasons.push(LEDGER_REASON.ACTIVE_ORDER)
  }

  const ownOpen = (await db.collection('complaints').where({
    fromOpenid: target,
    status: 'open'
  }).count()).total
  if (ownOpen) {
    blockers.push('本人发起的未结投诉')
    reasons.push(LEDGER_REASON.OPEN_COMPLAINT)
  }

  // 涉及其订单的未结投诉:按游标扫双方订单 ID,避免 limit(1000) 漏检
  if (!blockers.length) {
    const related = await hasRelatedOpenComplaint(db, target)
    if (related) {
      blockers.push('涉及其订单的未结投诉')
      reasons.push(LEDGER_REASON.OPEN_COMPLAINT)
    }
  }

  if (ticket && ticket.adminHandover && ticket.adminHandover.pending) {
    blockers.push('管理员未交接或未撤权')
    reasons.push(LEDGER_REASON.ADMIN_HANDOVER_REQUIRED)
  }
  return { blockers, reasons }
}

async function hasRelatedOpenComplaint(db, target) {
  for (const field of ['userOpenid', 'masterOpenid']) {
    let afterId = null
    for (;;) {
      const page = await pageBy(db, 'orders', field, target, afterId, 100)
      const ids = page.rows.map(row => row._id)
      if (ids.length) {
        const cnt = (await db.collection('complaints').where({
          orderId: db.command.in(ids),
          status: 'open'
        }).count()).total
        if (cnt) return true
      }
      if (!page.next) break
      afterId = page.next
    }
  }
  return false
}

async function applyAction(deps, ticket, target, subjectId, step, rows, failedFiles) {
  const { db, deleteFilesStrict, deletedFiles, reservedFiles } = deps
  const summary = ticket.summary || {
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
  }
  const processedTargets = ticket.processedTargets || { orders: [], listings: [], masters: [] }
  let handled = 0

  for (const row of rows) {
    if (step.action === 'delete_uploads') {
      if (row.status === 'pending' && !(await tryDeleteFiles(deleteFilesStrict, row.fileIDs, failedFiles, 'upload_logs', deletedFiles, reservedFiles))) continue
      await db.collection('upload_logs').doc(row._id).remove()
      summary.uploadLogsRemoved++
      if (row.fileIDs && row.fileIDs.length && row.status === 'pending') summary.filesDeleted += row.fileIDs.length
    } else if (step.action === 'delete_listings') {
      if (!(await tryDeleteFiles(deleteFilesStrict, row.photos, failedFiles, 'listing photos', deletedFiles, reservedFiles))) continue
      await db.collection('listings').doc(row._id).remove()
      // cleanupPending 记录属于 T0-05 媒体清理阶段,保留到阶段 4 再删文件并清标记。
      await db.collection('media_checks').where({ targetId: row._id, cleanupPending: db.command.neq(true) }).remove()
      summary.listingsRemoved++
      if (row.photos) summary.filesDeleted += (row.photos || []).filter(Boolean).length
      processedTargets.listings.push(row._id)
    } else if (step.action === 'delete_docs') {
      await db.collection(step.collection).doc(row._id).remove()
      if (step.collection === 'contact_logs') summary.contactLogsRemoved++
    } else if (step.action === 'anonymize_order_user') {
      if (!(await tryDeleteFiles(deleteFilesStrict, row.photos, failedFiles, 'order photos', deletedFiles, reservedFiles))) continue
      const data = Object.assign({
        userOpenid: subjectId,
        privacyCleaned: true,
        deletionCleanedAt: db.serverDate()
      }, ORDER_USER_CLEAR_FIELDS)
      await db.collection('orders').doc(row._id).update({ data })
      summary.ordersAnonymized++
      if (row.photos) summary.filesDeleted += (row.photos || []).filter(Boolean).length
      processedTargets.orders.push(row._id)
    } else if (step.action === 'anonymize_order_master') {
      await db.collection('orders').doc(row._id).update({
        data: { masterOpenid: subjectId, masterName: '', masterPhone: '' }
      })
      summary.masterOrdersAnonymized++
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
      // 只解绑主体与清空 fileID;绝不删除 job.fileID,也不改 status/outbox。
      await db.collection('moderation_jobs').doc(row._id).update({
        data: { targetId: subjectId, fileID: '', deletionUnlinkedAt: db.serverDate() }
      })
      summary.moderationJobsUnlinked++
    } else if (step.action === 'unlink_moderation_review') {
      await db.collection('moderation_reviews').doc(row._id).update({
        data: setPathData(step.field, subjectId)
      })
      summary.moderationReviewsUnlinked++
    } else if (step.action === 'delete_master') {
      const masterFiles = [].concat(row.qualPhotos || [], row.orphanQualPhotos || [], row.avatarPhoto ? [row.avatarPhoto] : [])
      await db.collection('media_checks').where({ targetId: row._id, status: 'pending' })
        .update({ data: { status: 'superseded' } })
      if (!(await tryDeleteFiles(deleteFilesStrict, masterFiles, failedFiles, 'masterPhotos', deletedFiles, reservedFiles))) continue
      await db.collection('masters').doc(row._id).remove()
      summary.masterRemoved = true
      summary.filesDeleted += masterFiles.filter(Boolean).length
      processedTargets.masters.push(row._id)
    } else if (step.action === 'delete_user') {
      try {
        await db.collection('users').doc(row._id).remove()
      } catch (e) {
        failedFiles.push({ tag: 'users.remove', count: 1 })
        continue
      }
      const left = (await db.collection('users').where({ _id: target }).count()).total
      if (left === 0) summary.userRemoved = true
      else failedFiles.push({ tag: 'users.remove', count: 1 })
    } else if (step.action === 'scrub_ticket') {
      await db.collection('deletion_requests').doc(row._id).update({
        data: { openid: '', operator: row.operator ? subjectId : '', lastRunBy: row.lastRunBy ? subjectId : '' }
      })
      summary.ticketsScrubbed++
    } else if (step.action === 'scrub_ticket_actor') {
      await db.collection('deletion_requests').doc(row._id).update({
        data: setPathData(step.field, subjectId)
      })
      summary.ticketsScrubbed++
    }
    handled++
  }

  if (processedTargets.orders.length || processedTargets.masters.length) {
    const scrubTargets = processedTargets.orders.concat(processedTargets.masters)
    if (scrubTargets.length) {
      const rmc = await db.collection('media_checks').where({ targetId: db.command.in(scrubTargets) })
        .update({ data: { fileID: '' } })
      summary.mediaChecksUnlinked = (rmc.stats && rmc.stats.updated) || summary.mediaChecksUnlinked
    }
  }

  ticket.summary = summary
  ticket.processedTargets = processedTargets
  return handled
}

async function residualScan(db, target) {
  const residuals = []
  for (const check of residualScanPlan()) {
    const filter = {}
    filter[check.field] = target
    const total = (await db.collection(check.collection).where(filter).count()).total
    if (total > 0) residuals.push({ collection: check.collection, field: check.field, count: total })
  }
  return residuals
}

async function claimTicket(db, ticket, now, leaseMs, owner) {
  const token = 'lease_' + nowMs(now) + '_' + Math.random().toString(36).slice(2, 10)
  const leaseExpiresAt = new Date(nowMs(now) + leaseMs)
  const base = {
    status: DELETION_STATUS.RUNNING,
    leaseOwner: owner,
    leaseToken: token,
    leaseExpiresAt
  }
  if (ticket.status === DELETION_STATUS.RUNNING) {
    if (!leaseExpired(ticket, now)) return null
    const res = await db.collection('deletion_requests').where({
      _id: ticket._id,
      status: DELETION_STATUS.RUNNING,
      leaseToken: ticket.leaseToken || ''
    }).update({ data: base })
    if (!res.stats.updated) return null
  } else {
    const res = await db.collection('deletion_requests').where({
      _id: ticket._id,
      status: ticket.status
    }).update({ data: base })
    if (!res.stats.updated) return null
  }
  return Object.assign({}, ticket, base)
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

async function resolveTarget(db, ticket) {
  if (ticket.subjectId) {
    const rec = await readEscrowRecord(db, ticket.subjectId)
    if (rec.ok) return { ok: true, target: rec.openid, subjectId: ticket.subjectId }
  }
  if (ticket.openid) return { ok: true, target: ticket.openid, subjectId: ticket.subjectId || 'legacy' }
  if (ticket._id && !String(ticket._id).startsWith('del_')) {
    return { ok: true, target: ticket._id, subjectId: ticket.subjectId || 'legacy' }
  }
  return { ok: false, code: 'SUBJECT_UNRESOLVED' }
}

function nextScanIndex(ticket) {
  const cursor = ticket.cursor || {}
  if (!cursor.scanKey) return 0
  const idx = SCAN_PLAN.findIndex(step => step.key === cursor.scanKey)
  return idx < 0 ? 0 : idx
}

async function processTicket(deps, ticket, budgetState) {
  const { db, now, deleteFilesStrict, log, options } = deps
  const logger = log || noopLog()
  const failedFiles = []
  const resolved = await resolveTarget(db, ticket)
  if (!resolved.ok) {
    await updateTicket(db, ticket._id, {
      status: DELETION_STATUS.PENDING_RETRY,
      lastError: resolved.code,
      leaseToken: '',
      leaseExpiresAt: new Date(0)
    })
    return { status: DELETION_STATUS.PENDING_RETRY, reason: resolved.code }
  }
  const target = resolved.target
  const subjectId = resolved.subjectId === 'legacy'
    ? (ticket.subjectId || 'sub_legacy')
    : resolved.subjectId

  const blocked = await findBlockers(db, target, ticket)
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
    await updateTicket(db, ticket._id, {
      status: DELETION_STATUS.OPEN,
      lastBlockers: blocked.blockers,
      lastBlockedAt: db.serverDate(),
      leaseToken: '',
      leaseExpiresAt: new Date(0)
    })
    return { status: DELETION_STATUS.OPEN, blocked: true, blockers: blocked.blockers }
  }

  ticket.summary = ticket.summary || {}
  ticket.processedTargets = ticket.processedTargets || { orders: [], listings: [], masters: [] }
  const deletedFiles = new Set()
  const reservedFiles = await loadReservedCleanupFiles(db)
  let scanIdx = nextScanIndex(ticket)
  let afterId = (ticket.cursor && ticket.cursor.afterId) || null
  let batches = 0

  while (scanIdx < SCAN_PLAN.length && budgetState.left > 0) {
    const step = SCAN_PLAN[scanIdx]
    const take = Math.min(options.batchSize, budgetState.left)
    const page = await pageBy(db, step.collection, step.field, target, afterId, take)
    if (!page.rows.length) {
      scanIdx += 1
      afterId = null
      await updateTicket(db, ticket._id, {
        cursor: { scanKey: SCAN_PLAN[scanIdx] ? SCAN_PLAN[scanIdx].key : null, afterId: null }
      })
      continue
    }

    const handled = await applyAction(
      { db, deleteFilesStrict, deletedFiles, reservedFiles },
      ticket, target, subjectId, step, page.rows, failedFiles
    )
    budgetState.left -= page.rows.length
    batches += 1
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
      await updateTicket(db, ticket._id, {
        cursor: { scanKey: step.key, afterId: page.next },
        progress: ticket.progress,
        summary: ticket.summary,
        processedTargets: ticket.processedTargets,
        status: DELETION_STATUS.RUNNING
      })
    } else {
      scanIdx += 1
      afterId = null
      await updateTicket(db, ticket._id, {
        cursor: { scanKey: SCAN_PLAN[scanIdx] ? SCAN_PLAN[scanIdx].key : null, afterId: null },
        progress: ticket.progress,
        summary: ticket.summary,
        processedTargets: ticket.processedTargets
      })
    }
  }

  if (failedFiles.length) {
    await updateTicket(db, ticket._id, {
      status: DELETION_STATUS.PENDING_RETRY,
      failedOps: failedFiles.map(item => item.tag),
      leaseToken: '',
      leaseExpiresAt: new Date(0),
      lastRunAt: db.serverDate()
    })
    return { status: DELETION_STATUS.PENDING_RETRY, batches, failed: failedFiles.length }
  }

  if (scanIdx < SCAN_PLAN.length || afterId) {
    await updateTicket(db, ticket._id, {
      status: DELETION_STATUS.PENDING_RETRY,
      leaseToken: '',
      leaseExpiresAt: new Date(0),
      lastRunAt: db.serverDate()
    })
    return { status: DELETION_STATUS.PENDING_RETRY, continued: true, batches }
  }

  // 用户文档可能本来就不存在:核验通过才算 userRemoved
  const userLeft = (await db.collection('users').where({ _id: target }).count()).total
  if (userLeft === 0) {
    ticket.summary = Object.assign({}, ticket.summary, { userRemoved: true })
  }

  const residuals = await residualScan(db, target)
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
    await updateTicket(db, ticket._id, {
      status: DELETION_STATUS.PENDING_RETRY,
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

  await updateTicket(db, ticket._id, {
    status: DELETION_STATUS.EXECUTED,
    failedOps: [],
    lastBlockers: [],
    lastResiduals: [],
    leaseToken: '',
    leaseExpiresAt: new Date(0),
    openid: '',
    execution: Object.assign({
      executedAt: new Date(nowMs(now)),
      retained: [
        'member_logs:accounting_retained_subject_pseudonymized',
        'reviews/closed_complaints:free_text_legal_hold_not_anonymized',
        'moderation_jobs:technical_trace_unlinked_fileID_cleared_files_not_deleted_here',
        'moderation_reviews:decision_audit_subject_pseudonymized',
        'moderation_callback_inbox/outbox_events:no_subject_identity_handled_via_host',
        'moderation_worker_state:system_cursor_not_subject_scoped',
        'audit_ledger:append_only_pseudonymous',
        'key_escrow:sealed_subject_placeholder_hosting'
      ]
    }, ticket.summary)
  })
  return { status: DELETION_STATUS.EXECUTED, batches }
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
  const budgetState = { left: options.docBudget }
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
      if (result.status === DELETION_STATUS.EXECUTED) counters.deletionExecuted++
      else if (result.blocked) counters.deletionBlocked++
      else counters.deletionRetry++
      if (budgetState.left <= 0) break
    }
  } catch (e) {
    counters.deletionPhaseFailed = 1
    log.error('deletion phase failed', {}, e)
  }
  return { ok: true, counters }
}

module.exports = {
  DEFAULTS,
  runDeletionPhase,
  processTicket,
  residualScan,
  findBlockers,
  pageBy
}
