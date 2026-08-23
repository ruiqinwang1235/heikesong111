// 内容审核安全内核 —— 【母本】,修改后执行 node scripts/sync-shared.js 同步副本
//
// 这份模块只负责审核任务、目标聚合、回调 capture/replay 和最小 outbox
// release 契约。旧 media_checks 是兼容镜像，不是新状态源；旧字段缺失时
// 所有公开读取一律按未审核处理。
const crypto = require('crypto')

const JOB_STATUS = Object.freeze({
  QUEUED: 'queued',
  SUBMITTING: 'submitting',
  PENDING_CALLBACK: 'pending_callback',
  PASS: 'pass',
  REVIEW: 'review',
  RISKY: 'risky',
  UNKNOWN: 'unknown',
  DEAD_LETTER: 'dead_letter',
  SUPERSEDED: 'superseded'
})

const MODERATION_STATE = Object.freeze({
  PENDING: 'pending',
  APPROVED: 'approved',
  REVIEW: 'review',
  RISKY: 'risky',
  UNKNOWN: 'unknown',
  DEAD_LETTER: 'dead_letter',
  SUPERSEDED: 'superseded'
})

const TARGET_TYPE = Object.freeze({
  ORDER: 'order',
  LISTING: 'listing',
  MASTER_AVATAR: 'master_avatar',
  MASTER_QUALIFICATION: 'master_qualification'
})

const MAX_ATTEMPTS = 5
const LEASE_MS = 2 * 60 * 1000
const CALLBACK_RETRY_MS = 60 * 1000
const JOB_RETRY_BASE_MS = 30 * 1000
const OUTBOX_RELEASE_ATTEMPTS = 2

function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    if (value instanceof Date) return { $date: value.toISOString() }
    return Object.keys(value).sort().reduce((out, key) => {
      out[key] = stable(value[key])
      return out
    }, {})
  }
  return value
}

function stableStringify(value) { return JSON.stringify(stable(value)) }

function digest(value, length = 64) {
  return crypto.createHash('sha256').update(stableStringify(value), 'utf8').digest('hex').slice(0, length)
}

function hashText(value) { return digest(String(value || ''), 64) }

function makeModerationJobId({ targetType, targetId, targetVersion, assetKey, slot }) {
  // _id 只由稳定业务键的 hash 组成；即使 targetId 在存量系统中来自 OPENID,
  // 这里也绝不把裸值拼进任务 ID。
  return digest({ targetType, targetId, targetVersion, assetKey: assetKey || '', slot: slot || '' }, 32)
}

function makeCorrelationId({ targetType, targetId, targetVersion }) {
  return digest({ purpose: 'moderation-correlation', targetType, targetId, targetVersion }, 32)
}

function makeOutboxEventId({ eventType, targetId, targetVersion }) {
  return digest({ purpose: 'moderation-outbox', eventType, targetId, targetVersion }, 32)
}

function makeCallbackCaptureId(payload) { return digest({ purpose: 'moderation-callback', payload }, 48) }

function makeReviewId({ jobId, requestId, action }) {
  return digest({ purpose: 'moderation-review', jobId, requestId: requestId || '', action }, 32)
}

function normalizeTraceId(value) {
  if (typeof value !== 'string') return ''
  const traceId = value.trim()
  return /^[A-Za-z0-9:_-]{1,128}$/.test(traceId) ? traceId : ''
}

function normalizeLabel(value) {
  if (value === undefined || value === null || value === '') return null
  if (Number.isInteger(value) && value >= 0 && value <= 999999) return value
  if (typeof value === 'string' && value.length <= 32 && /^[A-Za-z0-9_-]+$/.test(value)) return value
  return null
}

function now(db) { return db && typeof db.serverDate === 'function' ? db.serverDate() : new Date() }

function asDate(value) {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function errorText(error) {
  return String(error && (error.errMsg || error.message) || error || 'unknown moderation error').slice(0, 240)
}

function errorCode(error) { return Number(error && error.errCode) }

function isExplicitRisky(error) {
  return errorCode(error) === 87014 || /87014/.test(errorText(error))
}

function isUnknownExternalError(error) {
  const text = errorText(error)
  const code = errorCode(error)
  return !!(error && (error.unknown === true || error.retryable === true)) ||
    (!Number.isNaN(code) && code < 0) ||
    /timeout|timed out|network|socket|ECONN|ETIMEDOUT|EAI_AGAIN|permission|authority|unknown/i.test(text)
}

function getSecret(name) {
  try {
    const value = process.env[name]
    return typeof value === 'string' && Buffer.byteLength(value.trim(), 'utf8') >= 32 ? value.trim() : null
  } catch (e) {
    return null
  }
}

function constantTimeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

function callbackPayload(event) {
  if (event && event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)) {
    return event.payload
  }
  const source = event && typeof event === 'object' ? event : {}
  return Object.keys(source).filter(key => !['signature', 'hmac', 'xSignature', 'x-signature', 'payload'].includes(key))
    .reduce((out, key) => { out[key] = source[key]; return out }, {})
}

function signCallbackEnvelope(event, secret) {
  const key = secret || getSecret('MODERATION_CALLBACK_HMAC_KEY')
  if (!key) return ''
  return crypto.createHmac('sha256', key).update(stableStringify(callbackPayload(event)), 'utf8').digest('hex')
}

function verifyCallbackEnvelope(event) {
  const key = getSecret('MODERATION_CALLBACK_HMAC_KEY')
  if (!key) return { ok: false, reason: 'missing_callback_secret' }
  const signature = event && (event.signature || event.hmac || event.xSignature || event['x-signature'])
  if (!constantTimeEqual(String(signature || '').toLowerCase(), signCallbackEnvelope(event, key))) {
    return { ok: false, reason: 'invalid_callback_signature' }
  }
  return { ok: true, payload: callbackPayload(event) }
}

function extractCallback(event) {
  const payload = callbackPayload(event)
  const traceId = normalizeTraceId(payload.trace_id || payload.traceId)
  const result = payload.result && typeof payload.result === 'object' ? payload.result : {}
  const suggest = result.suggest || payload.suggest || ''
  const normalizedSuggest = ['pass', 'review', 'risky'].includes(suggest) ? suggest : 'unknown'
  const rawLabel = result.label === undefined ? payload.label : result.label
  const invalidLabel = rawLabel !== undefined && normalizeLabel(rawLabel) === null
  return {
    payload,
    traceId,
    suggest: invalidLabel ? 'unknown' : normalizedSuggest,
    label: normalizeLabel(rawLabel),
    invalidLabel
  }
}

function targetCollection(targetType) {
  if (targetType === TARGET_TYPE.ORDER) return 'orders'
  if (targetType === TARGET_TYPE.LISTING) return 'listings'
  if (targetType === TARGET_TYPE.MASTER_AVATAR || targetType === TARGET_TYPE.MASTER_QUALIFICATION) return 'masters'
  return ''
}

function targetFields(targetType) {
  if (targetType === TARGET_TYPE.MASTER_AVATAR) {
    return { version: 'avatarModerationVersion', state: 'avatarModerationState', jobs: 'avatarModerationJobIds', approved: 'avatarModerationApprovedVersion' }
  }
  if (targetType === TARGET_TYPE.MASTER_QUALIFICATION) {
    return { version: 'qualificationModerationVersion', state: 'qualificationModerationState', jobs: 'qualificationModerationJobIds', approved: 'qualificationModerationApprovedVersion' }
  }
  return { version: 'moderationVersion', state: 'moderationState', jobs: 'moderationJobIds', approved: 'moderationApprovedVersion' }
}

function getTargetVersion(target, targetType) {
  if (!target) return null
  const value = target[targetFields(targetType).version]
  return Number.isInteger(value) && value > 0 ? value : null
}

function isCurrentTargetVersion(target, targetType, version) {
  return getTargetVersion(target, targetType) === version
}

function isPublicApproved(target, targetType) {
  if (!target || !isCurrentTargetVersion(target, targetType,
    getTargetVersion(target, targetType))) return false
  if (targetType === TARGET_TYPE.MASTER_AVATAR) {
    if (target.avatarModerationState !== MODERATION_STATE.APPROVED) return false
    if (!target.avatarPhoto && !target.avatarApprovedPhoto) return false
    if (!Number.isInteger(target.avatarModerationApprovedVersion) || target.avatarModerationApprovedVersion !== target.avatarModerationVersion) return false
    if (!Number.isInteger(target.avatarApprovedVersion) || target.avatarApprovedVersion !== target.avatarModerationVersion) return false
    return true
  }
  if (targetType === TARGET_TYPE.MASTER_QUALIFICATION) {
    return target.qualificationModerationState === MODERATION_STATE.APPROVED &&
      Number.isInteger(target.qualificationModerationApprovedVersion) &&
      target.qualificationModerationApprovedVersion === target.qualificationModerationVersion
  }
  if (target.moderationState !== MODERATION_STATE.APPROVED) return false
  if (!Number.isInteger(target.moderationApprovedVersion) ||
      target.moderationApprovedVersion !== target.moderationVersion) return false
  return true
}

function isPublicAvatarApproved(target) {
  if (!target || !target.avatarApprovedPhoto || !Number.isInteger(target.avatarApprovedVersion) || target.avatarApprovedVersion < 1) return false
  return true
}

function legacyStatusToJobStatus(status) {
  if (status === 'pass') return JOB_STATUS.PASS
  if (status === 'review') return JOB_STATUS.REVIEW
  if (status === 'risky') return JOB_STATUS.RISKY
  if (status === 'unknown') return JOB_STATUS.UNKNOWN
  if (status === 'superseded') return JOB_STATUS.SUPERSEDED
  if (status === 'dead_letter') return JOB_STATUS.DEAD_LETTER
  return JOB_STATUS.PENDING_CALLBACK
}

function jobStatusToLegacy(status) {
  if (status === JOB_STATUS.PENDING_CALLBACK || status === JOB_STATUS.SUBMITTING || status === JOB_STATUS.QUEUED) return 'pending'
  return status
}

async function getById(db, collectionName, id) {
  const result = await db.collection(collectionName).where({ _id: id }).limit(1).get()
  return result.data[0] || null
}

async function getTarget(db, targetType, targetId) {
  const collection = targetCollection(targetType)
  return collection ? getById(db, collection, targetId) : null
}

function textForTarget(target, targetType) {
  if (!target) return ''
  if (targetType === TARGET_TYPE.ORDER) {
    return [target.desc, target.address, target.addressDetail, target.userName].filter(Boolean).join(' ')
  }
  if (targetType === TARGET_TYPE.LISTING) {
    return [target.title, target.brand, target.desc].filter(Boolean).join(' ')
  }
  if (targetType === TARGET_TYPE.MASTER_QUALIFICATION) {
    return [target.realName, target.serviceCity, target.companyName, target.intro].filter(Boolean).join(' ')
  }
  return ''
}

function textRef(content, fields) {
  return { sha256: hashText(content), fields: fields || 'target-text' }
}

function normalizeSpec(spec) {
  const targetType = spec.targetType
  const targetId = String(spec.targetId)
  const targetVersion = Number(spec.targetVersion)
  const assetKey = spec.assetKey || 'text'
  const slot = spec.slot || assetKey
  return Object.assign({}, spec, {
    targetType, targetId, targetVersion, assetKey, slot,
    _id: makeModerationJobId({ targetType, targetId, targetVersion, assetKey, slot })
  })
}

function jobDocument(spec, db, createdAt) {
  const normalized = normalizeSpec(spec)
  const isMedia = normalized.kind === 'media'
  const data = {
    _id: normalized._id,
    jobId: normalized._id,
    targetType: normalized.targetType,
    targetId: normalized.targetId,
    targetVersion: normalized.targetVersion,
    assetKey: normalized.assetKey,
    assetVersion: normalized.targetVersion,
    slot: normalized.slot,
    kind: normalized.kind || (isMedia ? 'media' : 'text'),
    correlationId: normalized.correlationId || makeCorrelationId(normalized),
    requestId: normalized.requestId || '',
    orderId: normalized.orderId || '',
    listingId: normalized.listingId || '',
    fileID: normalized.fileID || '',
    textRef: normalized.textRef || null,
    status: JOB_STATUS.QUEUED,
    attempts: 0,
    nextRetryAt: createdAt,
    lease: null,
    traceId: '',
    lastError: '',
    cleanupState: null,
    cleanupAttempts: 0,
    cleanupNextRetryAt: null,
    cleanupLease: null,
    cleanupLastError: '',
    applyState: null,
    aggregateState: null,
    createdAt,
    updatedAt: createdAt
  }
  return data
}

async function findLegacyMediaCheck(db, spec) {
  if (!spec.legacyType || !spec.fileID) return null
  const result = await db.collection('media_checks').where({
    type: spec.legacyType, targetId: String(spec.targetId), fileID: spec.fileID
  }).orderBy('createdAt', 'asc').limit(1).get()
  return result.data[0] || null
}

async function ensureModerationJob(db, spec) {
  const normalized = normalizeSpec(spec)
  let job = await getById(db, 'moderation_jobs', normalized._id)
  if (job) return { job, created: false }

  const legacy = await findLegacyMediaCheck(db, normalized)
  const createdAt = now(db)
  const data = jobDocument(normalized, db, createdAt)
  if (legacy) {
    data.status = legacyStatusToJobStatus(legacy.status)
    data.traceId = legacy.traceId || ''
    data.lastError = legacy.lastError || ''
    data.attempts = Number(legacy.attempts) || 0
    data.nextRetryAt = legacy.nextRetryAt || createdAt
    data.legacyMediaCheckId = legacy._id
  }
  try {
    await db.collection('moderation_jobs').add({ data })
    return { job: data, created: true }
  } catch (e) {
    job = await getById(db, 'moderation_jobs', normalized._id)
    if (!job) throw e
    return { job, created: false }
  }
}

function legacyCheckData(job, status, extra) {
  const type = job.targetType === TARGET_TYPE.ORDER ? 'order'
    : job.targetType === TARGET_TYPE.LISTING ? 'listing'
      : job.targetType === TARGET_TYPE.MASTER_AVATAR ? 'masterAvatar' : 'master'
  return Object.assign({
    _id: job._id,
    traceId: job.traceId || '',
    type,
    targetId: job.targetId,
    fileID: job.fileID,
    status: jobStatusToLegacy(status),
    moderationJobId: job._id,
    targetVersion: job.targetVersion,
    createdAt: job.createdAt || new Date(),
    updatedAt: new Date()
  }, extra || {})
}

async function mirrorLegacyMediaCheck(db, job, extra) {
  if (!job || !job.fileID) return
  const checks = db.collection('media_checks')
  const status = jobStatusToLegacy(job.status)
  const existing = await getById(db, 'media_checks', job._id)
  if (existing) {
    await checks.doc(job._id).update({ data: Object.assign({
      traceId: job.traceId || existing.traceId || '', status,
      targetVersion: job.targetVersion, moderationJobId: job._id,
      updatedAt: db.serverDate()
    }, extra || {}) }).catch(() => {})
    return
  }
  const legacy = legacyCheckData(job, job.status, extra)
  try {
    await checks.add({ data: legacy })
  } catch (e) {
    // 兼容已有非确定性记录：它已经是安全的去重线索，不能因镜像写失败重发外部审核。
  }
}

async function attachJobs(db, targetType, targetId, targetVersion, jobIds) {
  const collection = targetCollection(targetType)
  if (!collection) return { stats: { updated: 0 } }
  const fields = targetFields(targetType)
  const field = fields.jobs
  const versionField = fields.version
  return db.collection(collection).where({ _id: targetId, [versionField]: targetVersion }).update({
    data: { [field]: [...new Set(jobIds)], moderationUpdatedAt: db.serverDate() }
  })
}

async function supersedeTargetJobs(db, targetType, targetId, targetVersion, reason, excludeIds) {
  const target = await getTarget(db, targetType, targetId)
  if (!target || !isCurrentTargetVersion(target, targetType, targetVersion)) return { stats: { updated: 0 } }
  const fields = targetFields(targetType)
  const excluded = new Set(Array.isArray(excludeIds) ? excludeIds : [])
  const ids = Array.isArray(target[fields.jobs]) ? target[fields.jobs].filter(id => !excluded.has(id)) : []
  let updated = 0
  for (const id of ids) {
    const result = await db.collection('moderation_jobs').where({
      _id: id,
      targetVersion,
      status: db.command.in([
        JOB_STATUS.QUEUED,
        JOB_STATUS.SUBMITTING,
        JOB_STATUS.PENDING_CALLBACK
      ])
    }).update({ data: {
      status: JOB_STATUS.SUPERSEDED,
      lease: null,
      nextRetryAt: null,
      lastError: reason || 'target aggregation already rejected',
      updatedAt: db.serverDate()
    } })
    updated += result.stats && result.stats.updated ? result.stats.updated : 0
    const job = await getById(db, 'moderation_jobs', id)
    if (job && job.status === JOB_STATUS.SUPERSEDED) await mirrorLegacyMediaCheck(db, job)
  }
  return { stats: { updated } }
}

async function ensureOutboxEvent(db, order) {
  const targetVersion = getTargetVersion(order, TARGET_TYPE.ORDER)
  if (!targetVersion) throw new Error('order moderation version missing')
  const eventId = makeOutboxEventId({ eventType: 'order.new_notification', targetId: order._id, targetVersion })
  const existing = await getById(db, 'outbox_events', eventId)
  if (existing) return existing
  const targetRefs = (Array.isArray(order.notificationTargets) ? order.notificationTargets : []).map(target => ({
    masterIdHash: digest(String(target.masterId || ''), 32)
  }))
  const data = {
    _id: eventId,
    eventId,
    eventType: 'order.new_notification',
    targetType: TARGET_TYPE.ORDER,
    targetId: order._id,
    orderId: order._id,
    requestId: order.requestId || '',
    correlationId: order.correlationId || '',
    targetVersion,
    status: 'blocked_moderation',
    targetRefs,
    templateConfigured: !!order.notificationTemplateId,
    attempts: 0,
    createdAt: db.serverDate(),
    updatedAt: db.serverDate()
  }
  try {
    await db.collection('outbox_events').add({ data })
    return data
  } catch (e) {
    const reread = await getById(db, 'outbox_events', eventId)
    if (!reread) throw e
    return reread
  }
}

function isOrderNotifiable(order) {
  return !!(order && order.status === 'published')
}

async function rollbackQuietly(tx) {
  if (!tx || typeof tx.rollback !== 'function') return
  try { await tx.rollback() } catch (e) {}
}

async function startOutboxTransaction(db) {
  if (!db || typeof db.startTransaction !== 'function') return null
  const tx = await db.startTransaction()
  if (!tx || typeof tx.collection !== 'function' || typeof tx.commit !== 'function' || typeof tx.rollback !== 'function') {
    await rollbackQuietly(tx)
    return null
  }
  return tx
}

function txDate(tx, db) {
  if (tx && typeof tx.serverDate === 'function') return tx.serverDate()
  return db.serverDate()
}

async function orderStateFromJobs(db, order) {
  const ids = Array.isArray(order && order.moderationJobIds) ? order.moderationJobIds : []
  const targetVersion = getTargetVersion(order, TARGET_TYPE.ORDER)
  const jobs = []
  for (const id of ids) {
    const job = await getById(db, 'moderation_jobs', id)
    if (job && job.targetType === TARGET_TYPE.ORDER && job.targetId === order._id &&
        job.targetVersion === targetVersion) jobs.push(job)
  }
  return stateFromJobs(jobs, ids)
}

async function readPersistedOrderRelease(db, orderId, targetVersion) {
  const eventId = makeOutboxEventId({
    eventType: 'order.new_notification', targetId: orderId, targetVersion
  })
  const current = await getTarget(db, TARGET_TYPE.ORDER, orderId)
  const event = await getById(db, 'outbox_events', eventId)
  return { current, event, eventId }
}

function persistedOrderReleaseComplete(snapshot, targetVersion) {
  const current = snapshot && snapshot.current
  const event = snapshot && snapshot.event
  return !!(current && event &&
    isOrderNotifiable(current) &&
    isCurrentTargetVersion(current, TARGET_TYPE.ORDER, targetVersion) &&
    isPublicApproved(current, TARGET_TYPE.ORDER) &&
    event.status === 'released' &&
    event.targetId === current._id &&
    event.targetVersion === targetVersion)
}

function persistedReleaseTerminalReason(snapshot, targetVersion) {
  if (!snapshot) return ''
  const current = snapshot && snapshot.current
  const event = snapshot && snapshot.event
  if (!current) return 'target_missing'
  if (!isCurrentTargetVersion(current, TARGET_TYPE.ORDER, targetVersion)) return 'target_version_changed'
  if (!event) return 'release_not_persisted'
  if (event.targetId !== current._id || event.targetVersion !== targetVersion) return 'release_target_mismatch'
  if (event.status === 'voided') return isOrderNotifiable(current) ? 'voided' : 'order_not_releasable'
  if (!['blocked_moderation', 'released'].includes(event.status)) return event.status || 'release_invalid_state'
  return ''
}

// approveTarget=true 仅由 recomputeTarget 在已观测全部 jobs=pass 时使用。
// 这里仍会在事务快照内重读 jobs，并把 order approved 与 outbox
// released 作为一个提交单元；提交响应未知时只回读根持久态并重试，
// 绝不用另一次非事务写把 order “补偿”回 pending。
async function releaseOrderOutbox(db, order, options = {}) {
  if (!order || !order._id) return { released: false, reason: 'target_missing' }
  const targetVersion = getTargetVersion(order, TARGET_TYPE.ORDER)
  if (!targetVersion) return { released: false, reason: 'target_version_changed' }
  const approveTarget = options.approveTarget === true
  const eventId = makeOutboxEventId({
    eventType: 'order.new_notification', targetId: order._id, targetVersion
  })
  let commitResponseUnknown = false
  let lastSnapshot = null

  for (let attempt = 1; attempt <= OUTBOX_RELEASE_ATTEMPTS; attempt++) {
    let tx
    try {
      tx = await startOutboxTransaction(db)
      if (!tx) {
        return { released: false, eventId, reason: 'transaction_unavailable', retryable: true }
      }
      const decline = async (reason, extra = {}) => {
        await rollbackQuietly(tx)
        return Object.assign({ released: false, eventId, reason }, extra)
      }
      const current = await getTarget(tx, TARGET_TYPE.ORDER, order._id)
      if (!current) return decline('target_missing')
      if (!isCurrentTargetVersion(current, TARGET_TYPE.ORDER, targetVersion)) {
        return decline('target_version_changed', { target: current })
      }
      const event = await getById(tx, 'outbox_events', eventId)
      if (!event) return decline('release_not_persisted', { target: current })
      if (event.targetId !== current._id || event.targetVersion !== targetVersion) {
        return decline('release_target_mismatch', { target: current })
      }

      // 撤单与释放使用同一事务快照；若事务外在途中撤单，提交冲突
      // 会转入下方持久态回读，下一次尝试只会 void，不会 release。
      if (!isOrderNotifiable(current)) {
        if (event.status === 'voided') {
          return decline('order_not_releasable', { target: current, duplicate: true })
        }
        if (!['blocked_moderation', 'released'].includes(event.status)) {
          return decline(event.status || 'release_invalid_state', { target: current })
        }
        const cancelledAt = txDate(tx, db)
        const cancelled = await tx.collection('outbox_events').where({
          _id: eventId,
          targetId: current._id,
          targetVersion,
          status: event.status
        }).update({ data: {
          status: 'voided',
          cancelReason: 'order_not_releasable',
          cancelledAt,
          updatedAt: cancelledAt
        } })
        if (!cancelled.stats || cancelled.stats.updated !== 1) {
          return decline('release_conflict', { target: current, retryable: true })
        }
        await tx.commit()
        return {
          released: false, eventId, reason: 'order_not_releasable', target: current,
          changed: true, voided: true, commitResponseUnknown
        }
      }

      if (event.status === 'voided') return decline('voided', { target: current })
      if (!['blocked_moderation', 'released'].includes(event.status)) {
        return decline(event.status || 'release_invalid_state', { target: current })
      }

      let desired = isPublicApproved(current, TARGET_TYPE.ORDER)
        ? MODERATION_STATE.APPROVED : MODERATION_STATE.PENDING
      if (approveTarget) desired = await orderStateFromJobs(tx, current)
      if (desired !== MODERATION_STATE.APPROVED) {
        return decline('jobs_not_approved', { target: current, observedState: desired })
      }
      if (!approveTarget && !isPublicApproved(current, TARGET_TYPE.ORDER)) {
        return decline('target_not_approved', { target: current })
      }

      if (event.status === 'released' && isPublicApproved(current, TARGET_TYPE.ORDER)) {
        await rollbackQuietly(tx)
        return {
          released: true, eventId, duplicate: true, changed: false,
          target: current, commitResponseUnknown
        }
      }

      const releasedAt = txDate(tx, db)
      const approvalData = {
        moderationState: MODERATION_STATE.APPROVED,
        moderationApprovedVersion: targetVersion,
        moderationReason: '',
        moderationUpdatedAt: releasedAt,
        moderationOutboxReleaseAt: releasedAt
      }
      const approval = await tx.collection('orders').where({
        _id: current._id,
        status: 'published',
        moderationVersion: targetVersion
      }).update({ data: approvalData })
      if (!approval.stats || approval.stats.updated !== 1) {
        return decline('order_not_releasable', { target: current, retryable: true })
      }

      if (event.status === 'blocked_moderation') {
        const release = await tx.collection('outbox_events').where({
          _id: eventId,
          targetId: current._id,
          targetVersion,
          status: 'blocked_moderation'
        }).update({ data: {
          status: 'released',
          releasedAt,
          cancelReason: '',
          updatedAt: releasedAt
        } })
        if (!release.stats || release.stats.updated !== 1) {
          return decline('release_not_persisted', { target: current, retryable: true })
        }
      }

      await tx.commit()
      return {
        released: true,
        eventId,
        duplicate: event.status === 'released',
        changed: true,
        converged: event.status === 'released',
        target: Object.assign({}, current, approvalData),
        commitResponseUnknown
      }
    } catch (e) {
      commitResponseUnknown = true
      await rollbackQuietly(tx)
      try {
        lastSnapshot = await readPersistedOrderRelease(db, order._id, targetVersion)
      } catch (readError) {
        lastSnapshot = null
      }

      if (persistedOrderReleaseComplete(lastSnapshot, targetVersion)) {
        if (attempt < OUTBOX_RELEASE_ATTEMPTS) continue
        return {
          released: true, eventId, duplicate: true, changed: false,
          target: lastSnapshot.current, commitResponseUnknown: true
        }
      }
      const terminalReason = persistedReleaseTerminalReason(lastSnapshot, targetVersion)
      if (terminalReason) {
        if (terminalReason === 'order_not_releasable' && lastSnapshot.event &&
            lastSnapshot.event.status !== 'voided' && attempt < OUTBOX_RELEASE_ATTEMPTS) continue
        return {
          released: false,
          eventId,
          reason: terminalReason,
          target: lastSnapshot && lastSnapshot.current,
          retryable: terminalReason === 'order_not_releasable' &&
            !!(lastSnapshot && lastSnapshot.event && lastSnapshot.event.status !== 'voided'),
          commitResponseUnknown: true
        }
      }
      if (attempt < OUTBOX_RELEASE_ATTEMPTS) continue
      return {
        released: false,
        eventId,
        reason: lastSnapshot ? 'release_conflict' : 'release_outcome_unknown',
        target: lastSnapshot && lastSnapshot.current,
        retryable: true,
        commitResponseUnknown: true
      }
    }
  }

  return { released: false, eventId, reason: 'release_outcome_unknown', retryable: true }
}

async function cancelOrderOutbox(db, order, reason) {
  const targetVersion = getTargetVersion(order, TARGET_TYPE.ORDER)
  if (!targetVersion) return { cancelled: false, reason: 'order moderation version missing' }
  const eventId = makeOutboxEventId({ eventType: 'order.new_notification', targetId: order._id, targetVersion })
  const cancel = await db.collection('outbox_events').where({
    _id: eventId,
    targetVersion,
    status: db.command.in(['blocked_moderation', 'released'])
  }).update({ data: {
    status: 'voided',
    cancelReason: String(reason || 'moderation voided').slice(0, 120),
    cancelledAt: db.serverDate(),
    updatedAt: db.serverDate()
  } })
  if (cancel.stats && cancel.stats.updated === 1) return { cancelled: true, eventId, duplicate: false }
  const event = await getById(db, 'outbox_events', eventId)
  if (event && event.status === 'voided') return { cancelled: true, eventId, duplicate: true }
  return { cancelled: false, eventId, reason: event ? event.status : 'missing' }
}

async function isOrderOutboxReleased(db, order) {
  if (!order || !isPublicApproved(order, TARGET_TYPE.ORDER)) return false
  const eventId = makeOutboxEventId({ eventType: 'order.new_notification', targetId: order._id, targetVersion: order.moderationVersion })
  const event = await getById(db, 'outbox_events', eventId)
  return !!(event && event.status === 'released' && event.targetVersion === order.moderationVersion)
}

function stateFromJobs(jobs, requiredIds) {
  if (!Array.isArray(requiredIds) || !requiredIds.length) return MODERATION_STATE.PENDING
  const byId = new Map(jobs.map(job => [job._id, job]))
  const required = requiredIds.map(id => byId.get(id)).filter(Boolean)
  if (required.length !== requiredIds.length) return MODERATION_STATE.PENDING
  if (required.every(job => job.status === JOB_STATUS.PASS)) return MODERATION_STATE.APPROVED
  if (required.some(job => job.status === JOB_STATUS.RISKY)) return MODERATION_STATE.RISKY
  if (required.some(job => job.status === JOB_STATUS.REVIEW)) return MODERATION_STATE.REVIEW
  if (required.some(job => job.status === JOB_STATUS.DEAD_LETTER)) return MODERATION_STATE.DEAD_LETTER
  if (required.some(job => job.status === JOB_STATUS.UNKNOWN)) return MODERATION_STATE.UNKNOWN
  if (required.some(job => job.status === JOB_STATUS.SUPERSEDED)) return MODERATION_STATE.SUPERSEDED
  return MODERATION_STATE.PENDING
}

async function recomputeTarget(db, targetType, targetId, targetVersion, log) {
  const target = await getTarget(db, targetType, targetId)
  if (!target) return { state: MODERATION_STATE.SUPERSEDED, target: null, changed: false }
  if (!isCurrentTargetVersion(target, targetType, targetVersion)) {
    return { state: MODERATION_STATE.SUPERSEDED, target, changed: false, stale: true }
  }
  const fields = targetFields(targetType)
  const ids = target[fields.jobs]
  const jobs = []
  if (Array.isArray(ids)) {
    for (const id of ids) {
      const job = await getById(db, 'moderation_jobs', id)
      if (job) jobs.push(job)
    }
  }
  const desired = stateFromJobs(jobs, ids)
  if (targetType === TARGET_TYPE.ORDER &&
      (desired === MODERATION_STATE.RISKY || desired === MODERATION_STATE.DEAD_LETTER)) {
    try { await cancelOrderOutbox(db, target, desired) } catch (e) {
      if (log) log.error('moderation outbox cancel failed', { orderId: targetId, desired }, e)
    }
  }
  if (desired === MODERATION_STATE.APPROVED && targetType === TARGET_TYPE.ORDER) {
    try { await ensureOutboxEvent(db, target) } catch (e) {
      if (log) log.error('moderation outbox create failed', { orderId: targetId }, e)
      return { state: MODERATION_STATE.PENDING, target, changed: false, error: 'outbox_create_failed' }
    }
    let release
    try {
      release = await releaseOrderOutbox(db, target, { approveTarget: true })
    } catch (e) {
      if (log) log.error('moderation outbox release failed', { orderId: targetId }, e)
      return {
        state: MODERATION_STATE.PENDING,
        target,
        changed: false,
        error: 'outbox_release_unknown',
        retryable: true
      }
    }
    const persistedTarget = release.target || target
    if (!release.released) {
      const persistedState = isCurrentTargetVersion(persistedTarget, TARGET_TYPE.ORDER, targetVersion) &&
        typeof persistedTarget.moderationState === 'string'
        ? persistedTarget.moderationState : MODERATION_STATE.PENDING
      return {
        state: persistedState,
        target: persistedTarget,
        changed: !!release.changed,
        error: release.reason === 'release_outcome_unknown'
          ? 'outbox_release_unknown' : 'outbox_release_failed',
        releaseReason: release.reason,
        retryable: !!release.retryable,
        commitResponseUnknown: !!release.commitResponseUnknown,
        outboxReleased: false
      }
    }
    return {
      state: MODERATION_STATE.APPROVED,
      target: persistedTarget,
      changed: !!release.changed,
      outboxReleased: true,
      duplicate: !!release.duplicate,
      converged: !!release.converged,
      commitResponseUnknown: !!release.commitResponseUnknown
    }
  }
  const collection = targetCollection(targetType)
  const versionField = fields.version
  const stateField = fields.state
  const approvedVersionField = fields.approved
  const data = {
    [stateField]: desired,
    moderationUpdatedAt: db.serverDate(),
    moderationReason: desired === MODERATION_STATE.APPROVED ? '' : desired
  }
  if (targetType === TARGET_TYPE.MASTER_AVATAR) {
    data[approvedVersionField] = desired === MODERATION_STATE.APPROVED ? targetVersion : null
    // avatarApprovedVersion/avatarApprovedPhoto 是最后一个公开版本，不能因新版本 pending/risky 被清空。
  } else {
    data[approvedVersionField] = desired === MODERATION_STATE.APPROVED ? targetVersion : null
  }
  const update = await db.collection(collection).where({ _id: targetId, [versionField]: targetVersion }).update({ data })
  if (desired === MODERATION_STATE.APPROVED && update.stats && update.stats.updated === 1) {
    try {
      await getTarget(db, targetType, targetId)
    } catch (e) {
      await db.collection(collection).where({
        _id: targetId,
        [versionField]: targetVersion,
        [stateField]: MODERATION_STATE.APPROVED
      }).update({ data: {
        [stateField]: MODERATION_STATE.PENDING,
        [approvedVersionField]: null,
        moderationReason: 'approved target reread failed',
        moderationUpdatedAt: db.serverDate()
      } }).catch(() => {})
      throw e
    }
  }
  return { state: desired, target: await getTarget(db, targetType, targetId), changed: !!(update.stats && update.stats.updated), outboxReleased: desired === MODERATION_STATE.APPROVED }
}

async function initializeTarget(db, targetType, targetId, initialVersion = 1) {
  const target = await getTarget(db, targetType, targetId)
  if (!target) return null
  const fields = targetFields(targetType)
  const versionField = fields.version
  const stateField = fields.state
  const jobsField = fields.jobs
  if (Number.isInteger(target[versionField]) && target[versionField] > 0 && typeof target[stateField] === 'string') return target
  await db.collection(targetCollection(targetType)).where({ _id: targetId }).update({ data: {
    [versionField]: initialVersion,
    [stateField]: MODERATION_STATE.PENDING,
    [jobsField]: [],
    [fields.approved]: null,
    moderationUpdatedAt: db.serverDate()
  } })
  return getTarget(db, targetType, targetId)
}

function jobSpecForText({ targetType, targetId, targetVersion, content, fields, requestId, orderId, listingId, correlationId }) {
  return {
    targetType, targetId, targetVersion, assetKey: 'text', slot: 'body', kind: 'text',
    textRef: textRef(content, fields), requestId, orderId, listingId, correlationId
  }
}

function jobSpecForMedia({ targetType, targetId, targetVersion, fileID, slot, requestId, orderId, listingId, legacyType, correlationId }) {
  return {
    targetType, targetId, targetVersion, assetKey: hashText(fileID), slot, kind: 'media', fileID,
    requestId, orderId, listingId, legacyType, correlationId
  }
}

async function ensureTargetJobs(db, options) {
  const target = await initializeTarget(db, options.targetType, options.targetId, options.targetVersion || 1)
  if (!target) return { target: null, jobs: [] }
  const targetVersion = getTargetVersion(target, options.targetType)
  const jobs = []
  const content = options.content === undefined ? textForTarget(target, options.targetType) : options.content
  if (options.includeText !== false) {
    jobs.push((await ensureModerationJob(db, jobSpecForText({
      targetType: options.targetType, targetId: options.targetId, targetVersion, content,
      fields: options.textFields, requestId: options.requestId,
      orderId: options.orderId, listingId: options.listingId,
      correlationId: options.correlationId
    }))).job)
  }
  const photos = Array.isArray(options.photos) ? options.photos : []
  for (let index = 0; index < photos.length; index++) {
    jobs.push((await ensureModerationJob(db, jobSpecForMedia({
      targetType: options.targetType, targetId: options.targetId, targetVersion,
      fileID: photos[index], slot: `photo:${index}`, requestId: options.requestId,
      orderId: options.orderId, listingId: options.listingId, legacyType: options.legacyType,
      correlationId: options.correlationId
    }))).job)
  }
  await attachJobs(db, options.targetType, options.targetId, targetVersion, jobs.map(job => job._id))
  if (options.targetType === TARGET_TYPE.ORDER) await ensureOutboxEvent(db, await getTarget(db, options.targetType, options.targetId))
  return { target: await getTarget(db, options.targetType, options.targetId), jobs }
}

async function updateJob(db, id, whereStatus, data) {
  const filter = { _id: id }
  if (whereStatus) filter.status = whereStatus
  return db.collection('moderation_jobs').where(filter).update({ data: Object.assign({ updatedAt: db.serverDate() }, data) })
}

function backoff(attempts) { return JOB_RETRY_BASE_MS * Math.min(32, Math.max(1, 2 ** Math.max(0, attempts - 1))) }

async function failBeforeExternal(db, job, error) {
  const attempts = Number(job.attempts) || 0
  const message = errorText(error)
  if (attempts >= MAX_ATTEMPTS) {
    await updateJob(db, job._id, JOB_STATUS.SUBMITTING, { status: JOB_STATUS.DEAD_LETTER, lastError: message, nextRetryAt: null, lease: null })
    return JOB_STATUS.DEAD_LETTER
  }
  await updateJob(db, job._id, JOB_STATUS.SUBMITTING, {
    status: JOB_STATUS.QUEUED, lastError: message,
    nextRetryAt: new Date(Date.now() + backoff(attempts)), lease: null
  })
  return JOB_STATUS.QUEUED
}

async function markUnknown(db, job, error, extra) {
  await updateJob(db, job._id, JOB_STATUS.SUBMITTING, Object.assign({
    status: JOB_STATUS.UNKNOWN, lastError: errorText(error), nextRetryAt: null, lease: null
  }, extra || {}))
  return JOB_STATUS.UNKNOWN
}

async function finishJob(db, job, status, extra) {
  await updateJob(db, job._id, JOB_STATUS.SUBMITTING, Object.assign({
    status, lastError: '', nextRetryAt: null, lease: null, outcomeAt: db.serverDate()
  }, extra || {}))
  return status
}

async function claimJob(db, job, owner, nowMs) {
  const leaseExpiresAt = new Date(nowMs + LEASE_MS)
  const r = await db.collection('moderation_jobs').where({ _id: job._id, status: JOB_STATUS.QUEUED }).update({ data: {
    status: JOB_STATUS.SUBMITTING,
    attempts: db.command.inc(1),
    lease: { owner, expiresAt: leaseExpiresAt },
    updatedAt: db.serverDate()
  } })
  return r.stats && r.stats.updated === 1 ? Object.assign({}, job, {
    status: JOB_STATUS.SUBMITTING, attempts: (Number(job.attempts) || 0) + 1,
    lease: { owner, expiresAt: leaseExpiresAt }
  }) : null
}

async function submitModerationJob({ cloud, db, job, content, owner = 'publisher', log }) {
  if (!job || ![JOB_STATUS.QUEUED].includes(job.status)) return { status: job && job.status, skipped: true }
  const claimed = await claimJob(db, job, owner, Date.now())
  if (!claimed) return { skipped: true }
  let externalStarted = false
  try {
    const target = await getTarget(db, claimed.targetType, claimed.targetId)
    if (claimed.kind === 'media' && (!target || !isCurrentTargetVersion(target, claimed.targetType, claimed.targetVersion))) {
      await finishJob(db, claimed, JOB_STATUS.SUPERSEDED)
      await mirrorLegacyMediaCheck(db, Object.assign({}, claimed, { status: JOB_STATUS.SUPERSEDED }))
      return { status: JOB_STATUS.SUPERSEDED }
    }
    if (claimed.kind === 'text') {
      const body = content === undefined ? textForTarget(target, claimed.targetType) : content
      if (!body) {
        const status = await failBeforeExternal(db, claimed, new Error('moderation text unavailable'))
        return { status }
      }
      externalStarted = true
      await cloud.openapi.security.msgSecCheck({ content: body })
      await finishJob(db, claimed, JOB_STATUS.PASS)
      await recomputeTarget(db, claimed.targetType, claimed.targetId, claimed.targetVersion, log)
      return { status: JOB_STATUS.PASS }
    }

    let temp
    try {
      temp = await cloud.getTempFileURL({ fileList: [claimed.fileID] })
    } catch (e) {
      const status = await failBeforeExternal(db, claimed, e)
      await mirrorLegacyMediaCheck(db, Object.assign({}, claimed, { status }))
      await recomputeTarget(db, claimed.targetType, claimed.targetId, claimed.targetVersion, log)
      return { status }
    }
    const file = temp && Array.isArray(temp.fileList) ? temp.fileList[0] : null
    if (!file || !file.tempFileURL) {
      const status = await failBeforeExternal(db, claimed, new Error('temporary URL unavailable'))
      await mirrorLegacyMediaCheck(db, Object.assign({}, claimed, { status }))
      await recomputeTarget(db, claimed.targetType, claimed.targetId, claimed.targetVersion, log)
      return { status }
    }
    externalStarted = true
    const response = await cloud.openapi.security.mediaCheckAsync({
      mediaUrl: file.tempFileURL, mediaType: 2, version: 2,
      scene: claimed.targetType === TARGET_TYPE.MASTER_QUALIFICATION ? 1 : 3,
      openid: target && (target.userOpenid || target.sellerOpenid || target.openid)
    })
    const traceId = response && (response.traceId || response.trace_id)
    if (!traceId) {
      const status = await markUnknown(db, claimed, new Error('media check traceId missing'))
      await mirrorLegacyMediaCheck(db, Object.assign({}, claimed, { status }))
      await recomputeTarget(db, claimed.targetType, claimed.targetId, claimed.targetVersion, log)
      return { status }
    }
    await finishJob(db, claimed, JOB_STATUS.PENDING_CALLBACK, { traceId })
    await mirrorLegacyMediaCheck(db, Object.assign({}, claimed, { status: JOB_STATUS.PENDING_CALLBACK, traceId }))
    return { status: JOB_STATUS.PENDING_CALLBACK, traceId }
  } catch (e) {
    // 内容安全调用一旦开始，异常结果不能判断微信是否已经接受；绝不自动重发。
    const status = isExplicitRisky(e) ? JOB_STATUS.RISKY : (externalStarted || isUnknownExternalError(e) ? JOB_STATUS.UNKNOWN : await failBeforeExternal(db, claimed, e))
    if (status === JOB_STATUS.RISKY) {
      await finishJob(db, claimed, status, { lastError: 'content rejected' })
      if (claimed.kind === 'text') {
        await supersedeTargetJobs(
          db,
          claimed.targetType,
          claimed.targetId,
          claimed.targetVersion,
          'text moderation rejected target',
          [claimed._id]
        )
      } else {
        await applyRiskDocument(db, cloud, claimed, log)
      }
    }
    else if (status === JOB_STATUS.UNKNOWN) await markUnknown(db, claimed, e)
    await mirrorLegacyMediaCheck(db, Object.assign({}, claimed, { status }))
    await recomputeTarget(db, claimed.targetType, claimed.targetId, claimed.targetVersion, log).catch(error => {
      if (log) log.error('moderation aggregation failed after submit error', { jobId: claimed._id }, error)
    })
    if (log) log.error('moderation submit failed', { jobId: claimed._id, traceId: claimed.traceId }, e)
    return { status }
  }
}

async function supersedeJob(db, job, reason) {
  const update = await db.collection('moderation_jobs').where({
    _id: job._id, status: db.command.in([JOB_STATUS.QUEUED, JOB_STATUS.SUBMITTING, JOB_STATUS.PENDING_CALLBACK])
  }).update({ data: { status: JOB_STATUS.SUPERSEDED, lease: null, nextRetryAt: null, lastError: reason || 'target version superseded', updatedAt: db.serverDate() } })
  await mirrorLegacyMediaCheck(db, Object.assign({}, job, { status: JOB_STATUS.SUPERSEDED }))
  return update
}

async function cleanupRiskyFile(db, cloud, job, log) {
  if (!job || !job.fileID) return { skipped: true }
  const current = await getById(db, 'moderation_jobs', job._id)
  if (current && current.cleanupState === 'done') return { skipped: true, cleaned: true }
  if (current && ['submitted', 'unknown', 'dead_letter', 'manual_review'].includes(current.cleanupState)) {
    return { skipped: true, cleanupPending: true }
  }
  const retryAt = current && asDate(current.cleanupNextRetryAt)
  if (retryAt && retryAt.getTime() > Date.now()) return { skipped: true, notDue: true }
  const attempts = Number(current && current.cleanupAttempts) || 0
  if (attempts >= MAX_ATTEMPTS) {
    await db.collection('moderation_jobs').where({ _id: job._id }).update({ data: {
      cleanupState: 'dead_letter',
      cleanupPending: true,
      manualReviewRequired: true,
      cleanupLease: null,
      cleanupNextRetryAt: null,
      cleanupLastError: 'risky file cleanup exceeded retry limit',
      updatedAt: db.serverDate()
    } }).catch(() => {})
    return { deadLetter: true, manualReviewRequired: true }
  }
  const lease = { owner: 'moderation-cleanup', expiresAt: new Date(Date.now() + LEASE_MS) }
  const claim = await db.collection('moderation_jobs').where({
    _id: job._id,
    cleanupState: db.command.neq('submitted')
  }).update({ data: {
    cleanupState: 'submitted',
    cleanupPending: true,
    cleanupAttempts: db.command.inc(1),
    cleanupLease: lease,
    cleanupNextRetryAt: null,
    updatedAt: db.serverDate()
  } }).catch(() => ({ stats: { updated: 0 } }))
  if (!claim.stats || claim.stats.updated !== 1) {
    const reread = await getById(db, 'moderation_jobs', job._id)
    if (reread && ['submitted', 'unknown', 'dead_letter', 'manual_review'].includes(reread.cleanupState)) {
      return { skipped: true, cleanupPending: reread.cleanupState !== 'done' }
    }
    return { cleanupPending: true }
  }
  if (!cloud || typeof cloud.deleteFile !== 'function') {
    await db.collection('moderation_jobs').where({ _id: job._id }).update({ data: {
      cleanupState: 'retryable',
      cleanupPending: true,
      cleanupLease: null,
      cleanupNextRetryAt: new Date(Date.now() + backoff(attempts + 1)),
      cleanupLastError: 'risky file cleanup unavailable',
      updatedAt: db.serverDate()
    } }).catch(() => {})
    return { cleanupPending: true }
  }
  let externalError = null
  try {
    await cloud.deleteFile({ fileList: [job.fileID] })
  } catch (e) {
    externalError = e
  }
  if (!externalError) {
    // 若删除成功但这次回写失败，保持 submitted；lease 恢复会标为 unknown/manual_review，
    // 绝不把“可能已删除”的外部调用盲目重发。
    try {
      await db.collection('moderation_jobs').where({ _id: job._id, cleanupState: 'submitted' }).update({ data: {
      cleanupState: 'done',
      cleanupPending: false,
      cleanupLease: null,
      cleanupNextRetryAt: null,
      cleanedAt: db.serverDate(),
      updatedAt: db.serverDate()
      } })
      return { cleaned: true }
    } catch (e) {
      if (log) log.error('risky media cleanup result write unknown', { jobId: job._id }, e)
      return { cleanupPending: true, unknown: true }
    }
  }
  const unknown = isUnknownExternalError(externalError)
  await db.collection('moderation_jobs').where({ _id: job._id, cleanupState: 'submitted' }).update({ data: {
    cleanupState: unknown ? 'unknown' : 'retryable',
    cleanupPending: true,
    manualReviewRequired: unknown ? true : false,
    cleanupLease: null,
    cleanupNextRetryAt: unknown ? null : new Date(Date.now() + backoff(attempts + 1)),
    cleanupLastError: errorText(externalError),
    updatedAt: db.serverDate()
  } }).catch(() => {})
  if (unknown) {
    if (log) log.error('risky media cleanup outcome unknown', { jobId: job._id }, externalError)
    return { cleanupPending: true, unknown: true, manualReviewRequired: true }
  }
  if (log) log.error('risky media cleanup deferred', { jobId: job._id }, externalError)
  return { cleanupPending: true }
}

async function applyRiskDocument(db, cloud, job, log) {
  const target = await getTarget(db, job.targetType, job.targetId)
  if (!target || !isCurrentTargetVersion(target, job.targetType, job.targetVersion)) {
    await supersedeJob(db, job, 'risk callback target version is stale')
    return { stale: true }
  }
  if (job.targetType === TARGET_TYPE.MASTER_AVATAR) return applyAvatarRisk(db, job, log, cloud)
  if (job.targetType === TARGET_TYPE.MASTER_QUALIFICATION) {
    const update = await db.collection('masters').where({ _id: job.targetId, qualificationModerationVersion: job.targetVersion })
      .update({ data: { qualRisk: true, qualificationModerationState: MODERATION_STATE.RISKY, moderationUpdatedAt: db.serverDate() } })
    if (!update.stats || update.stats.updated !== 1) {
      const after = await getTarget(db, TARGET_TYPE.MASTER_QUALIFICATION, job.targetId)
      if (!after || after.qualificationModerationState !== MODERATION_STATE.RISKY) {
        throw new Error('qualification risk target apply not persisted')
      }
    }
    await cleanupRiskyFile(db, cloud, job, log)
    return { applied: true }
  }
  const collection = targetCollection(job.targetType)
  const update = await db.collection(collection).where({ _id: job.targetId, moderationVersion: job.targetVersion })
    .update({ data: { photos: db.command.pull(job.fileID), photosRisk: true, moderationUpdatedAt: db.serverDate() } })
  if (!update.stats || update.stats.updated !== 1) {
    const after = await getTarget(db, job.targetType, job.targetId)
    if (!after || !isCurrentTargetVersion(after, job.targetType, job.targetVersion) ||
        Array.isArray(after.photos) && after.photos.includes(job.fileID)) {
      throw new Error('risky media target apply not persisted')
    }
  }
  if (job.targetType === TARGET_TYPE.LISTING) {
    const left = await getTarget(db, TARGET_TYPE.LISTING, job.targetId)
    if (left && !(left.photos || []).length) {
      await db.collection('listings').where({
        _id: job.targetId,
        moderationVersion: job.targetVersion,
        status: 'on_sale'
      }).update({ data: {
        status: 'off_shelf',
        offShelfAt: db.serverDate(),
        offShelfReason: '照片违规已移除,请删除该商品后重新发布',
        moderationUpdatedAt: db.serverDate()
      } })
    }
  }
  await cleanupRiskyFile(db, cloud, job, log)
  return { applied: true }
}

async function writeModerationReview(db, spec) {
  const _id = makeReviewId(spec)
  const existing = await getById(db, 'moderation_reviews', _id)
  if (existing) return { review: existing, created: false }
  const data = {
    _id,
    jobId: spec.jobId,
    targetType: spec.targetType || '',
    targetId: spec.targetId || '',
    targetVersion: Number.isInteger(spec.targetVersion) ? spec.targetVersion : null,
    action: spec.action,
    decision: spec.decision || '',
    operator: spec.operator || '',
    reason: String(spec.reason || '').slice(0, 200),
    requestId: spec.requestId || '',
    createdAt: db.serverDate()
  }
  try {
    await db.collection('moderation_reviews').add({ data })
    return { review: data, created: true }
  } catch (e) {
    const reread = await getById(db, 'moderation_reviews', _id)
    if (!reread) throw e
    return { review: reread, created: false }
  }
}

async function retryDeadLetterJob(db, job, operator, requestId) {
  if (!job || job.status !== JOB_STATUS.DEAD_LETTER) return { ok: false, reason: 'not_dead_letter' }
  const update = await db.collection('moderation_jobs').where({
    _id: job._id,
    status: JOB_STATUS.DEAD_LETTER
  }).update({ data: {
    status: JOB_STATUS.QUEUED,
    attempts: 0,
    nextRetryAt: db.serverDate(),
    lastError: '',
    lease: null,
    lastRetryBy: operator || '',
    lastRetryAt: db.serverDate(),
    updatedAt: db.serverDate()
  } })
  if (!update.stats || update.stats.updated !== 1) {
    const current = await getById(db, 'moderation_jobs', job._id)
    if (current && current.status === JOB_STATUS.QUEUED) return { ok: true, duplicated: true }
    return { ok: false, reason: 'retry_not_persisted' }
  }
  await writeModerationReview(db, {
    jobId: job._id, requestId, action: 'retry', operator,
    targetType: job.targetType, targetId: job.targetId, targetVersion: job.targetVersion
  })
  return { ok: true, duplicated: false }
}

async function applyManualDecision(db, cloud, job, decision, operator, reason, requestId, log) {
  if (!job) return { ok: false, reason: 'missing_job' }
  if (![JOB_STATUS.REVIEW, JOB_STATUS.UNKNOWN, JOB_STATUS.DEAD_LETTER].includes(job.status)) {
    return { ok: false, reason: 'not_decidable' }
  }
  if (![JOB_STATUS.PASS, JOB_STATUS.RISKY, JOB_STATUS.REVIEW].includes(decision)) {
    return { ok: false, reason: 'invalid_decision' }
  }
  const gate = await db.collection('moderation_jobs').where({
    _id: job._id,
    status: db.command.in([JOB_STATUS.REVIEW, JOB_STATUS.UNKNOWN, JOB_STATUS.DEAD_LETTER])
  }).update({ data: {
    status: decision,
    applyState: 'pending',
    aggregateState: 'pending',
    manualDecision: decision,
    manualOperator: operator || '',
    manualReason: String(reason || '').slice(0, 200),
    manualAt: db.serverDate(),
    lease: null,
    nextRetryAt: null,
    lastError: decision === JOB_STATUS.RISKY ? 'manual reject' : '',
    updatedAt: db.serverDate()
  } })
  if (!gate.stats || gate.stats.updated !== 1) {
    const current = await getById(db, 'moderation_jobs', job._id)
    if (current && current.manualDecision === decision && current.applyState === 'applied') {
      return { ok: true, duplicated: true }
    }
    return { ok: false, reason: 'decision_not_persisted' }
  }
  const settled = Object.assign({}, job, { status: decision })
  await applyCallbackEffects(db, cloud, settled, log)
  await writeModerationReview(db, {
    jobId: job._id, requestId, action: 'decide', decision, operator, reason,
    targetType: job.targetType, targetId: job.targetId, targetVersion: job.targetVersion
  })
  return { ok: true, duplicated: false }
}

async function applyCallbackEffects(db, cloud, job, log) {
  const currentJob = await getById(db, 'moderation_jobs', job._id)
  if (!currentJob) return { applied: false, missing: true }
  const status = currentJob.status
  if (![JOB_STATUS.PASS, JOB_STATUS.REVIEW, JOB_STATUS.RISKY, JOB_STATUS.UNKNOWN].includes(status)) {
    return { applied: false, pending: true }
  }
  if (currentJob.applyState !== 'applied') {
    if (status === JOB_STATUS.RISKY && currentJob.kind === 'media') {
      await applyRiskDocument(db, cloud, currentJob, log)
    }
    if (status === JOB_STATUS.PASS && currentJob.targetType === TARGET_TYPE.MASTER_AVATAR) {
      await applyAvatarPass(db, currentJob, log)
    }
    const marked = await db.collection('moderation_jobs').where({
      _id: currentJob._id,
      status,
      applyState: db.command.neq('applied')
    }).update({ data: {
      applyState: 'applied',
      appliedAt: db.serverDate(),
      updatedAt: db.serverDate()
    } })
    if (!marked.stats || marked.stats.updated !== 1) {
      const afterMark = await getById(db, 'moderation_jobs', currentJob._id)
      if (!afterMark || afterMark.applyState !== 'applied') throw new Error('moderation business apply state not persisted')
    }
  }
  const afterApply = await getById(db, 'moderation_jobs', currentJob._id)
  if (!afterApply || afterApply.aggregateState !== 'applied') {
    const aggregate = await recomputeTarget(db, currentJob.targetType, currentJob.targetId, currentJob.targetVersion, log)
    if (aggregate && aggregate.error) throw new Error(aggregate.error)
    const markedAggregate = await db.collection('moderation_jobs').where({
      _id: currentJob._id,
      status,
      applyState: 'applied',
      aggregateState: db.command.neq('applied')
    }).update({ data: {
      aggregateState: 'applied',
      aggregatedAt: db.serverDate(),
      updatedAt: db.serverDate()
    } })
    if (!markedAggregate.stats || markedAggregate.stats.updated !== 1) {
      const afterAggregate = await getById(db, 'moderation_jobs', currentJob._id)
      if (!afterAggregate || afterAggregate.aggregateState !== 'applied') throw new Error('moderation aggregate state not persisted')
    }
  }
  const finalJob = await getById(db, 'moderation_jobs', currentJob._id)
  await mirrorLegacyMediaCheck(db, Object.assign({}, finalJob || currentJob, { status }), {
    suggest: status, label: (finalJob || currentJob).label, checkedAt: db.serverDate(), applyPending: false
  })
  return { applied: true, aggregateApplied: true }
}

async function applyCallbackOutcome(db, job, outcome, log, cloud) {
  const target = await getTarget(db, job.targetType, job.targetId)
  if (!target || !isCurrentTargetVersion(target, job.targetType, job.targetVersion)) {
    await supersedeJob(db, job, 'callback target version is stale')
    return { applied: false, stale: true }
  }
  const status = outcome.suggest
  const gate = await db.collection('moderation_jobs').where({
    _id: job._id, status: JOB_STATUS.PENDING_CALLBACK, targetVersion: job.targetVersion
  }).update({ data: {
    status,
    label: outcome.label,
    callbackAt: db.serverDate(),
    lease: null,
    nextRetryAt: null,
    applyState: 'pending',
    aggregateState: 'pending',
    lastError: status === JOB_STATUS.RISKY ? 'content rejected' : '',
    updatedAt: db.serverDate()
  } })
  if (!gate.stats || gate.stats.updated !== 1) {
    const settled = await getById(db, 'moderation_jobs', job._id)
    if (!settled || ![JOB_STATUS.PASS, JOB_STATUS.REVIEW, JOB_STATUS.RISKY, JOB_STATUS.UNKNOWN].includes(settled.status)) {
      return { applied: false, duplicate: true }
    }
    const effects = await applyCallbackEffects(db, cloud, settled, log)
    return Object.assign({ duplicate: true }, effects)
  }
  const settled = Object.assign({}, job, { status, label: outcome.label })
  const effects = await applyCallbackEffects(db, cloud, settled, log)
  return Object.assign({}, effects, { aggregate: await getTarget(db, job.targetType, job.targetId) })
}

async function applyAvatarRisk(db, job, log, cloud) {
  const target = await getTarget(db, TARGET_TYPE.MASTER_AVATAR, job.targetId)
  if (!target || !isCurrentTargetVersion(target, TARGET_TYPE.MASTER_AVATAR, job.targetVersion)) return { stale: true }
  const update = await db.collection('masters').where({
    _id: job.targetId,
    avatarModerationVersion: job.targetVersion,
    avatarPhoto: job.fileID
  }).update({ data: {
    avatarPhoto: '',
    avatarModerationState: MODERATION_STATE.RISKY,
    avatarModerationApprovedVersion: null,
    moderationUpdatedAt: db.serverDate(), avatarModerationReason: '照片审核未通过'
  } })
  if (!update.stats || update.stats.updated !== 1) {
    const after = await getTarget(db, TARGET_TYPE.MASTER_AVATAR, job.targetId)
    if (!after || after.avatarModerationState !== MODERATION_STATE.RISKY ||
        !isCurrentTargetVersion(after, TARGET_TYPE.MASTER_AVATAR, job.targetVersion) ||
        after.avatarPhoto === job.fileID) {
      if (log) log.warn('avatar risk target changed before apply', { jobId: job._id })
      return { stale: true }
    }
  }
  await cleanupRiskyFile(db, cloud, job, log)
  return { applied: true }
}

async function applyAvatarPass(db, job, log) {
  const target = await getTarget(db, TARGET_TYPE.MASTER_AVATAR, job.targetId)
  if (!target || !isCurrentTargetVersion(target, TARGET_TYPE.MASTER_AVATAR, job.targetVersion)) {
    await supersedeJob(db, job, 'avatar callback target version is stale')
    return { stale: true }
  }
  const update = await db.collection('masters').where({
    _id: job.targetId, avatarModerationVersion: job.targetVersion, avatarPhoto: job.fileID
  }).update({ data: {
    avatarModerationState: MODERATION_STATE.APPROVED,
    avatarModerationApprovedVersion: job.targetVersion,
    avatarApprovedPhoto: job.fileID,
    avatarApprovedVersion: job.targetVersion,
    avatarModerationReason: '', moderationUpdatedAt: db.serverDate()
  } })
  if (update.stats && update.stats.updated === 0 && log) log.warn('avatar pass target changed before apply', { jobId: job._id })
  return { applied: !!(update.stats && update.stats.updated) }
}

async function captureCallback(db, event) {
  const verified = verifyCallbackEnvelope(event)
  if (!verified.ok) return { accepted: false, reason: verified.reason }
  const extracted = extractCallback(event)
  if (!extracted.traceId) return { accepted: false, reason: 'missing_trace_id' }
  const signature = String(event.signature || event.hmac || event.xSignature || event['x-signature'] || '')
  const payloadDigest = digest(verified.payload, 64)
  const captureId = makeCallbackCaptureId({
    traceId: extracted.traceId,
    suggest: extracted.suggest,
    label: extracted.label,
    payloadDigest
  })
  const data = {
    _id: captureId,
    captureId,
    traceId: extracted.traceId,
    suggest: extracted.suggest,
    label: extracted.label,
    payloadDigest,
    signatureDigest: digest(signature, 32),
    status: 'queued',
    attempts: 0,
    nextRetryAt: db.serverDate(),
    lease: null,
    lastError: '',
    receivedAt: db.serverDate(),
    updatedAt: db.serverDate()
  }
  const existing = await getById(db, 'moderation_callback_inbox', data._id)
  if (existing) return { accepted: true, duplicate: true, captureId: data._id, traceId: data.traceId }
  try { await db.collection('moderation_callback_inbox').add({ data }) } catch (e) {
    const reread = await getById(db, 'moderation_callback_inbox', data._id)
    if (!reread) return { accepted: false, reason: 'capture_write_failed' }
    return { accepted: true, duplicate: true, captureId: data._id, traceId: data.traceId }
  }
  return { accepted: true, duplicate: false, captureId: data._id, traceId: data.traceId }
}

async function findJobByTrace(db, traceId) {
  const result = await db.collection('moderation_jobs').where({ traceId }).orderBy('createdAt', 'asc').limit(2).get()
  if (result.data.length > 1) return { ambiguous: true, jobs: result.data }
  if (result.data[0]) return result.data[0]
  // 回调可能先到；兼容旧 media_checks 的 trace 线索，worker 会创建确定性 job。
  const legacy = await db.collection('media_checks').where({ traceId }).orderBy('createdAt', 'asc').limit(2).get()
  if (legacy.data.length > 1) return { ambiguous: true, legacy: legacy.data }
  const check = legacy.data[0]
  if (!check) return null
  const targetType = check.type === 'order' ? TARGET_TYPE.ORDER
    : check.type === 'listing' ? TARGET_TYPE.LISTING
      : check.type === 'masterAvatar' ? TARGET_TYPE.MASTER_AVATAR : TARGET_TYPE.MASTER_QUALIFICATION
  const target = await getTarget(db, targetType, check.targetId)
  const targetVersion = getTargetVersion(target, targetType) || Number(check.targetVersion) || 1
  return (await ensureModerationJob(db, jobSpecForMedia({
    targetType, targetId: check.targetId, targetVersion, fileID: check.fileID,
    slot: check.slot || 'photo:legacy', legacyType: check.type,
    orderId: targetType === TARGET_TYPE.ORDER ? check.targetId : '',
    listingId: targetType === TARGET_TYPE.LISTING ? check.targetId : ''
  }))).job
}

async function claimCallback(db, capture, owner, nowMs) {
  const r = await db.collection('moderation_callback_inbox').where({ _id: capture._id, status: 'queued' }).update({ data: {
    status: 'processing', attempts: db.command.inc(1), lease: { owner, expiresAt: new Date(nowMs + LEASE_MS) }, updatedAt: db.serverDate()
  } })
  return r.stats && r.stats.updated === 1
}

async function processCallbackCapture(db, capture, log, owner = 'moderation-worker', cloud, nowMs = Date.now()) {
  if (!capture || capture.status !== 'queued') return { skipped: true }
  const retryAt = asDate(capture.nextRetryAt)
  if (retryAt && retryAt.getTime() > nowMs) return { skipped: true, notDue: true }
  if (!(await claimCallback(db, capture, owner, nowMs))) return { skipped: true }
  const match = await findJobByTrace(db, capture.traceId)
  if (match && match.ambiguous) {
    const jobs = Array.isArray(match.jobs) ? match.jobs : []
    for (const job of jobs) {
      await db.collection('moderation_jobs').where({
        _id: job._id,
        status: JOB_STATUS.PENDING_CALLBACK
      }).update({ data: {
        status: JOB_STATUS.DEAD_LETTER,
        lastError: 'ambiguous callback trace',
        lease: null,
        nextRetryAt: null,
        updatedAt: db.serverDate()
      } }).catch(() => {})
    }
    await db.collection('moderation_callback_inbox').doc(capture._id).update({ data: {
      status: 'dead_letter',
      lastError: 'ambiguous callback trace',
      lease: null,
      nextRetryAt: null,
      updatedAt: db.serverDate()
    } })
    return { status: 'dead_letter', ambiguous: true }
  }
  const job = match
  if (!job) {
    if ((Number(capture.attempts) || 0) + 1 >= MAX_ATTEMPTS) {
      await db.collection('moderation_callback_inbox').doc(capture._id).update({ data: {
        status: 'dead_letter', lastError: 'unknown trace', lease: null, nextRetryAt: null, updatedAt: db.serverDate()
      } })
      return { status: 'dead_letter', unknownTrace: true }
    }
    await db.collection('moderation_callback_inbox').doc(capture._id).update({ data: {
      status: 'queued', lastError: 'trace not registered yet', nextRetryAt: new Date(nowMs + CALLBACK_RETRY_MS), lease: null, updatedAt: db.serverDate()
    } })
    return { status: 'queued', unknownTrace: true }
  }
  const target = await getTarget(db, job.targetType, job.targetId)
  if (!target || !isCurrentTargetVersion(target, job.targetType, job.targetVersion)) {
    await supersedeJob(db, job, 'callback target version is stale')
    await db.collection('moderation_callback_inbox').doc(capture._id).update({ data: { status: 'superseded', lease: null, nextRetryAt: null, updatedAt: db.serverDate() } })
    return { status: 'superseded' }
  }
  let outcome
  if (capture.suggest === 'pass' || capture.suggest === 'review' || capture.suggest === 'risky') {
    outcome = await applyCallbackOutcome(db, job, capture, log, cloud)
  } else {
    outcome = await applyCallbackOutcome(db, job, {
      suggest: JOB_STATUS.UNKNOWN,
      label: capture.label
    }, log, cloud)
    outcome.unknown = true
  }
  await db.collection('moderation_callback_inbox').doc(capture._id).update({ data: {
    status: 'processed', lease: null, nextRetryAt: null, processedAt: db.serverDate(), updatedAt: db.serverDate()
  } })
  return Object.assign({ status: 'processed' }, outcome || {})
}

function legacyTargetType(type) {
  if (type === 'order') return TARGET_TYPE.ORDER
  if (type === 'listing') return TARGET_TYPE.LISTING
  if (type === 'masterAvatar') return TARGET_TYPE.MASTER_AVATAR
  if (type === 'master') return TARGET_TYPE.MASTER_QUALIFICATION
  return null
}

function legacySuggest(check) {
  if (['pass', 'review', 'risky', 'unknown'].includes(check && check.suggest)) return check.suggest
  if (['pass', 'review', 'risky', 'unknown'].includes(check && check.status)) return check.status
  return 'unknown'
}

function legacyLabel(value) {
  if (Number.isInteger(value) && value >= 0 && value <= 999999) return value
  if (typeof value === 'string' && value.length <= 32 && /^[A-Za-z0-9_-]+$/.test(value)) return value
  return null
}

async function importLegacyMediaCheck(db, cloud, check, log) {
  if (check && check.moderationJobId) {
    const currentJob = await getById(db, 'moderation_jobs', check.moderationJobId)
    if (currentJob) return { skipped: true, alreadyImported: true }
  }
  const targetType = legacyTargetType(check && check.type)
  if (!targetType || !check.targetId || !check.fileID) {
    await db.collection('media_checks').where({ _id: check && check._id }).update({ data: {
      migrationState: 'manual_review',
      migrationError: 'legacy moderation record lacks target/file reference',
      updatedAt: db.serverDate()
    } }).catch(() => {})
    return { manualReview: true }
  }
  const targetVersionHint = Number(check.targetVersion) > 0 ? Number(check.targetVersion) : 1
  const target = await initializeTarget(db, targetType, String(check.targetId), targetVersionHint)
  if (!target) return { skipped: true }
  const targetVersion = getTargetVersion(target, targetType)
  if (Number(check.targetVersion) > 0 && targetVersion !== Number(check.targetVersion)) {
    await db.collection('media_checks').where({ _id: check._id }).update({ data: {
      status: 'superseded',
      migrationState: 'superseded_stale_version',
      updatedAt: db.serverDate()
    } }).catch(() => {})
    return { superseded: true }
  }
  const ensured = await ensureModerationJob(db, jobSpecForMedia({
    targetType,
    targetId: String(check.targetId),
    targetVersion,
    fileID: check.fileID,
    slot: check.slot || 'photo:legacy',
    legacyType: check.type,
    orderId: targetType === TARGET_TYPE.ORDER ? String(check.targetId) : '',
    listingId: targetType === TARGET_TYPE.LISTING ? String(check.targetId) : ''
  }))
  let job = ensured.job
  const fields = targetFields(targetType)
  const targetJobs = Array.isArray(target[fields.jobs]) ? target[fields.jobs] : []
  if (!targetJobs.includes(job._id)) {
    await attachJobs(db, targetType, String(check.targetId), targetVersion, [...targetJobs, job._id])
  }
  const hasFinalLegacyOutcome = ['processing', 'pass', 'review', 'risky', 'unknown'].includes(check.status) ||
    ['pass', 'review', 'risky', 'unknown'].includes(check.suggest)
  if (hasFinalLegacyOutcome && job.status !== JOB_STATUS.PASS && job.status !== JOB_STATUS.REVIEW &&
      job.status !== JOB_STATUS.RISKY && job.status !== JOB_STATUS.UNKNOWN) {
    const status = legacySuggest(check)
    await db.collection('moderation_jobs').where({
      _id: job._id,
      status: db.command.in([JOB_STATUS.QUEUED, JOB_STATUS.SUBMITTING, JOB_STATUS.PENDING_CALLBACK])
    }).update({ data: {
      status,
      label: legacyLabel(check.label),
      traceId: check.traceId || '',
      applyState: 'pending',
      aggregateState: 'pending',
      lease: null,
      nextRetryAt: null,
      lastError: status === JOB_STATUS.RISKY ? 'legacy content rejected' : '',
      updatedAt: db.serverDate()
    } })
    job = await getById(db, 'moderation_jobs', job._id)
    if (job) {
      await applyCallbackEffects(db, cloud, job, log)
      await db.collection('media_checks').where({ _id: check._id }).update({ data: {
        status: jobStatusToLegacy(job.status),
        migrationState: 'imported_applied',
        updatedAt: db.serverDate()
      } }).catch(() => {})
      return { imported: true, applied: true }
    }
  }
  await db.collection('media_checks').where({ _id: check._id }).update({ data: {
    migrationState: 'imported_pending',
    moderationJobId: job._id,
    updatedAt: db.serverDate()
  } }).catch(() => {})
  return { imported: true, pending: true }
}

async function migrateLegacyMediaChecks(db, cloud, options = {}) {
  const limit = Math.max(1, Math.min(100, Number(options.limit) || 25))
  const page = await readStablePage(db, 'media_checks', options.cursor || null, limit)
  const result = { cursor: options.cursor || null, imported: 0, applied: 0, manualReview: 0, errors: 0 }
  let scanned = 0
  for (const check of page.data) {
    if (options.deadline && Date.now() >= options.deadline) break
    scanned++
    try {
      const outcome = await importLegacyMediaCheck(db, cloud, check, options.log)
      if (outcome.imported) result.imported++
      if (outcome.applied) result.applied++
      if (outcome.manualReview) result.manualReview++
    } catch (e) {
      result.errors++
      if (options.log) options.log.error('legacy moderation migration failed', { checkId: check._id }, e)
      break
    }
    result.cursor = check._id
  }
  if (scanned === page.data.length) result.cursor = page.next
  return result
}

function isLeaseExpired(lease, nowMs) {
  if (!lease) return true
  const expires = asDate(lease.expiresAt)
  if (!expires) return true
  return expires.getTime() < nowMs
}

// 回收条件必须钉死“读到的那份 lease token”(status + owner + expiresAt)。
// 只用 status 会让陈旧 worker 把已经换了新 lease 的文档覆盖掉。
function expiredLeaseWhere(base, lease, field) {
  const filter = Object.assign({}, base)
  if (!lease) {
    filter[field] = null
    return filter
  }
  filter[field + '.owner'] = lease.owner
  filter[field + '.expiresAt'] = lease.expiresAt
  return filter
}

function updateHit(result) {
  return !!(result && result.stats && result.stats.updated === 1)
}

async function recoverExpiredLeases(db, nowMs, log, options = {}) {
  const limit = Math.max(1, Math.min(100, Number(options.limit) || 100))
  const deadline = options.deadline || (nowMs + Math.max(1, Number(options.timeBudgetMs) || 5000))
  const result = {
    jobCursor: options.jobCursor || null,
    callbackCursor: options.callbackCursor || null,
    cleanupCursor: options.cleanupCursor || null,
    jobs: 0,
    callbacks: 0,
    cleanups: 0,
    deadLettered: 0
  }
  const jobPage = await readStablePage(db, 'moderation_jobs', options.jobCursor || null, limit, { status: JOB_STATUS.SUBMITTING })
  let jobScanned = 0
  for (const job of jobPage.data) {
    if (Date.now() >= deadline) break
    jobScanned++
    if (!isLeaseExpired(job.lease, nowMs)) continue
    try {
      const update = await db.collection('moderation_jobs').where(
        expiredLeaseWhere({ _id: job._id, status: JOB_STATUS.SUBMITTING }, job.lease, 'lease')
      ).update({
        data: {
          status: JOB_STATUS.UNKNOWN,
          lastError: 'submission lease expired; external outcome unknown',
          nextRetryAt: null,
          lease: null,
          updatedAt: db.serverDate()
        }
      })
      if (updateHit(update)) result.jobs++
    } catch (e) {
      if (log) log.error('moderation lease recovery failed', { jobId: job._id }, e)
    }
  }
  result.jobCursor = jobScanned === jobPage.data.length ? jobPage.next : (jobScanned ? jobPage.data[jobScanned - 1]._id : result.jobCursor)

  if (Date.now() >= deadline) return result
  const callbackPage = await readStablePage(db, 'moderation_callback_inbox', options.callbackCursor || null, limit, { status: 'processing' })
  let callbackScanned = 0
  for (const capture of callbackPage.data) {
    if (Date.now() >= deadline) break
    callbackScanned++
    if (!isLeaseExpired(capture.lease, nowMs)) continue
    const attempts = Number(capture.attempts) || 0
    const status = attempts >= MAX_ATTEMPTS ? 'dead_letter' : 'queued'
    try {
      const update = await db.collection('moderation_callback_inbox').where(
        expiredLeaseWhere({ _id: capture._id, status: 'processing' }, capture.lease, 'lease')
      ).update({
        data: {
          status,
          lastError: status === 'dead_letter' ? 'callback processing lease expired' : 'callback processing lease expired; retrying',
          nextRetryAt: status === 'dead_letter' ? null : new Date(nowMs + backoff(attempts)),
          lease: null,
          updatedAt: db.serverDate()
        }
      })
      if (updateHit(update)) {
        if (status === 'dead_letter') result.deadLettered++
        else result.callbacks++
      }
    } catch (e) {
      if (log) log.error('moderation callback lease recovery failed', { captureId: capture._id }, e)
    }
  }
  result.callbackCursor = callbackScanned === callbackPage.data.length ? callbackPage.next : (callbackScanned ? callbackPage.data[callbackScanned - 1]._id : result.callbackCursor)
  if (Date.now() >= deadline) return result
  const cleanupPage = await readStablePage(db, 'moderation_jobs', options.cleanupCursor || null, limit, {
    cleanupPending: true,
    cleanupState: 'submitted'
  })
  let cleanupScanned = 0
  for (const job of cleanupPage.data) {
    if (Date.now() >= deadline) break
    cleanupScanned++
    if (!isLeaseExpired(job.cleanupLease, nowMs)) continue
    try {
      const update = await db.collection('moderation_jobs').where(
        expiredLeaseWhere({
          _id: job._id,
          cleanupPending: true,
          cleanupState: 'submitted'
        }, job.cleanupLease, 'cleanupLease')
      ).update({ data: {
        cleanupState: 'unknown',
        cleanupLease: null,
        cleanupNextRetryAt: null,
        manualReviewRequired: true,
        cleanupLastError: 'cleanup lease expired; external outcome unknown',
        updatedAt: db.serverDate()
      } })
      if (updateHit(update)) {
        result.cleanups++
        result.deadLettered++
      }
    } catch (e) {
      if (log) log.error('moderation cleanup lease recovery failed', { jobId: job._id }, e)
    }
  }
  result.cleanupCursor = cleanupScanned === cleanupPage.data.length ? cleanupPage.next : (cleanupScanned ? cleanupPage.data[cleanupScanned - 1]._id : result.cleanupCursor)
  return result
}

async function readStablePage(db, collectionName, cursor, limit, filters = {}) {
  let query = db.collection(collectionName)
  const where = Object.assign({}, filters)
  if (cursor) where._id = db.command.gt(cursor)
  if (Object.keys(where).length) query = query.where(where)
  const data = (await query.orderBy('_id', 'asc').limit(limit).get()).data
  return { data, next: data.length === limit ? data[data.length - 1]._id : null }
}

async function saveWorkerState(db, state) {
  await db.collection('moderation_worker_state').doc('default').set({ data: Object.assign({ _id: 'default' }, state) })
}

async function loadWorkerState(db) {
  try { return (await db.collection('moderation_worker_state').doc('default').get()).data } catch (e) { return { callbackCursor: null, jobCursor: null } }
}

async function runWorker({ cloud, db, log, batchSize = 25, timeBudgetMs = 5000, owner = 'moderation-worker' }) {
  const started = Date.now()
  const result = { callbacks: 0, jobs: 0, recovered: 0, legacyImported: 0, deadLettered: 0, errors: 0, callbackCursor: null, jobCursor: null }
  const state = await loadWorkerState(db)
  const recovery = await recoverExpiredLeases(db, started, log, {
    limit: batchSize,
    deadline: started + timeBudgetMs,
      jobCursor: state.recoveryJobCursor || null,
      callbackCursor: state.recoveryCallbackCursor || null,
      cleanupCursor: state.recoveryCleanupCursor || null
  }).catch(e => {
    if (log) log.error('moderation lease recovery failed', {}, e)
    return {
      jobCursor: state.recoveryJobCursor || null,
      callbackCursor: state.recoveryCallbackCursor || null,
      cleanupCursor: state.recoveryCleanupCursor || null,
      jobs: 0,
      callbacks: 0,
      cleanups: 0,
      deadLettered: 0
    }
  })
  result.recovered = recovery.jobs + recovery.callbacks + recovery.cleanups
  result.deadLettered += recovery.deadLettered
  let callbackPage
  try { callbackPage = await readStablePage(db, 'moderation_callback_inbox', state.callbackCursor || null, batchSize) } catch (e) {
    if (log) log.error('moderation callback cursor read failed', {}, e)
    result.errors++
    return result
  }
  result.callbackCursor = state.callbackCursor || null
  let callbackScanned = 0
  for (const capture of callbackPage.data) {
    if (Date.now() - started >= timeBudgetMs) break
    if (capture.status !== 'queued') {
      callbackScanned++
      result.callbackCursor = capture._id
      continue
    }
    const retryAt = asDate(capture.nextRetryAt)
    if (retryAt && retryAt.getTime() > Date.now()) {
      callbackScanned++
      result.callbackCursor = capture._id
      continue
    }
    try {
      const outcome = await processCallbackCapture(db, capture, log, owner, cloud)
      if (outcome.status === 'processed' || outcome.status === 'superseded') result.callbacks++
      if (outcome.status === 'dead_letter') result.deadLettered++
      callbackScanned++
      result.callbackCursor = capture._id
    } catch (e) {
      result.errors++
      if (log) log.error('moderation callback processing failed', { captureId: capture._id }, e)
      break
    }
  }
  if (callbackScanned === callbackPage.data.length) result.callbackCursor = callbackPage.next

  let jobPage
  try { jobPage = await readStablePage(db, 'moderation_jobs', state.jobCursor || null, batchSize) } catch (e) {
    if (log) log.error('moderation job cursor read failed', {}, e)
    result.errors++
    await saveWorkerState(db, {
      callbackCursor: result.callbackCursor,
      jobCursor: state.jobCursor || null,
      recoveryJobCursor: recovery.jobCursor,
      recoveryCallbackCursor: recovery.callbackCursor,
      recoveryCleanupCursor: recovery.cleanupCursor,
      updatedAt: db.serverDate(),
      legacyCursor: state.legacyCursor || null
    })
    return result
  }
  result.jobCursor = state.jobCursor || null
  let jobScanned = 0
  for (const job of jobPage.data) {
    if (Date.now() - started >= timeBudgetMs) break
    if (job.status !== JOB_STATUS.QUEUED) {
      jobScanned++
      result.jobCursor = job._id
      continue
    }
    const retryAt = asDate(job.nextRetryAt)
    if (retryAt && retryAt.getTime() > Date.now()) {
      jobScanned++
      result.jobCursor = job._id
      continue
    }
    try {
      const outcome = await submitModerationJob({ cloud, db, job, owner, log })
      if (outcome && outcome.status) result.jobs++
      if (outcome && outcome.status === JOB_STATUS.DEAD_LETTER) result.deadLettered++
      jobScanned++
      result.jobCursor = job._id
    } catch (e) {
      result.errors++
      if (log) log.error('moderation job processing failed', { jobId: job._id }, e)
      break
    }
  }
  if (jobScanned === jobPage.data.length) result.jobCursor = jobPage.next
  let cleanupPage
  try {
    cleanupPage = await readStablePage(db, 'moderation_jobs', state.cleanupCursor || null, batchSize, { cleanupPending: true })
  } catch (e) {
    if (log) log.error('moderation cleanup cursor read failed', {}, e)
    result.errors++
    cleanupPage = { data: [], next: null }
  }
  let cleanupScanned = 0
  let cleanupCursor = state.cleanupCursor || null
  for (const job of cleanupPage.data) {
    if (Date.now() - started >= timeBudgetMs) break
    cleanupScanned++
    cleanupCursor = job._id
    if (job.cleanupState !== 'retryable') continue
    const cleanupRetryAt = asDate(job.cleanupNextRetryAt)
    if (cleanupRetryAt && cleanupRetryAt.getTime() > Date.now()) continue
    try {
      const cleanup = await cleanupRiskyFile(db, cloud, job, log)
      if (cleanup.cleaned || cleanup.deadLetter) result.jobs++
      if (cleanup.deadLetter) result.deadLettered++
    } catch (e) {
      result.errors++
      if (log) log.error('moderation cleanup processing failed', { jobId: job._id }, e)
      break
    }
  }
  if (cleanupScanned === cleanupPage.data.length) cleanupCursor = cleanupPage.next
  let legacyCursor = state.legacyCursor || null
  if (Date.now() - started < timeBudgetMs) {
    try {
      const legacy = await migrateLegacyMediaChecks(db, cloud, {
        cursor: state.legacyCursor || null,
        limit: batchSize,
        deadline: started + timeBudgetMs,
        log
      })
      legacyCursor = legacy.cursor
      result.legacyImported += legacy.imported
      result.deadLettered += legacy.manualReview
      result.errors += legacy.errors
    } catch (e) {
      result.errors++
      if (log) log.error('legacy moderation cursor read failed', {}, e)
    }
  }
  await saveWorkerState(db, {
    callbackCursor: result.callbackCursor,
    jobCursor: result.jobCursor,
    cleanupCursor,
    legacyCursor,
    recoveryJobCursor: recovery.jobCursor,
    recoveryCallbackCursor: recovery.callbackCursor,
    recoveryCleanupCursor: recovery.cleanupCursor,
    updatedAt: db.serverDate()
  })
  return result
}

module.exports = {
  JOB_STATUS, MODERATION_STATE, TARGET_TYPE, MAX_ATTEMPTS, LEASE_MS,
  stableStringify, digest, hashText, makeModerationJobId, makeCorrelationId,
  makeOutboxEventId, makeCallbackCaptureId, makeReviewId, signCallbackEnvelope, verifyCallbackEnvelope,
  extractCallback, isPublicApproved, isPublicAvatarApproved, isCurrentTargetVersion, getTargetVersion,
  getTarget, textForTarget, textRef, jobSpecForText, jobSpecForMedia,
  ensureModerationJob, ensureTargetJobs, initializeTarget, attachJobs, supersedeTargetJobs,
  submitModerationJob, recomputeTarget, ensureOutboxEvent, releaseOrderOutbox, cancelOrderOutbox,
  isOrderOutboxReleased, captureCallback, findJobByTrace, processCallbackCapture,
  recoverExpiredLeases, runWorker, mirrorLegacyMediaCheck, applyAvatarPass, applyAvatarRisk,
  applyRiskDocument, cleanupRiskyFile, errorText, writeModerationReview,
  retryDeadLetterJob, applyManualDecision
}
