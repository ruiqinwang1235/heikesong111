// M0 关联/指标/业务事件约定。只使用业务 ID 与父关联 ID,禁止原始 OPENID/手机号/地址/fileID。
// 微信媒体 traceId 只作为外部子标识;订阅消息 API accepted 不等于最终送达。
const ASSOCIATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

const EVENT_TYPES = {
  ORDER_SUBMIT: 'order.submit',
  ORDER_PUBLISHED: 'order.published',
  ORDER_GRAB_SUCCESS: 'order.grab.success',
  ORDER_GRAB_CONFLICT: 'order.grab.conflict',
  ORDER_FINISHED: 'order.finished',
  ORDER_CONFIRMED: 'order.confirmed',
  LISTING_DETAIL: 'listing.detail',
  LISTING_CONTACT: 'listing.contact',
  SUBSCRIBE_AUTH: 'subscribe.auth'
}

const METRIC_NAMES = {
  FN_INVOKE: 'fn.invoke',
  FN_REJECT: 'fn.business_reject',
  FN_ERROR: 'fn.system_error',
  FN_DURATION_MS: 'fn.duration_ms',
  QUEUE_DEPTH: 'queue.depth',
  QUEUE_OLDEST_AGE_MS: 'queue.oldest_age_ms',
  CRON_STAGE_MS: 'cron.stage_ms',
  CRON_LAST_SUCCESS_AT: 'cron.last_success_at'
}

const OUTBOX_API_RESULTS = { accepted: true, failed: true, unknown: true }
const AUTH_RESULTS = { authorized: true, denied: true, unknown: true }
const METRIC_UNITS = { count: true, ms: true, timestamp: true }
const METRIC_STATS = { count: true, p50: true, p95: true, max: true }
const QUEUES = { moderation: true, outbox: true, deletion: true }

const ALLOWED_ID_FIELDS = {
  correlationId: true,
  requestId: true,
  orderId: true,
  listingId: true,
  reviewId: true,
  complaintId: true,
  targetId: true,
  checkId: true,
  jobId: true,
  outboxId: true,
  eventId: true,
  traceId: true
}

const FORBIDDEN_KEY_RE = /(?:openid|unionid|phone|mobile|telephone|^tel$|address|addr|location|latitude|longitude|coordinate|fileid|cloudpath|filepath|tempurl|realname|contactname|nickname|idcard)/i

function normalizeAssociationId(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return ASSOCIATION_ID_PATTERN.test(trimmed) ? trimmed : ''
}

function resolveRequestContext(event) {
  const src = event && typeof event === 'object' ? event : {}
  return {
    correlationId: normalizeAssociationId(src.correlationId),
    requestId: normalizeAssociationId(src.requestId)
  }
}

function attachIds(result, ctx) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result
  const ids = ctx || {}
  if (ids.correlationId && result.correlationId == null) result.correlationId = ids.correlationId
  if (ids.requestId && result.requestId == null) result.requestId = ids.requestId
  return result
}

function isForbiddenKey(key) {
  return FORBIDDEN_KEY_RE.test(String(key || '').replace(/[\s_-]/g, ''))
}

function pickAllowedIds(fields) {
  const out = {}
  const src = fields && typeof fields === 'object' ? fields : {}
  for (const key of Object.keys(ALLOWED_ID_FIELDS)) {
    if (src[key] == null || src[key] === '') continue
    if (typeof src[key] === 'string' || typeof src[key] === 'number') out[key] = src[key]
  }
  return out
}

function withIds(ctx, fields) {
  const out = Object.assign({}, fields && typeof fields === 'object' ? fields : {})
  if (ctx && ctx.correlationId) out.correlationId = ctx.correlationId
  if (ctx && ctx.requestId) out.requestId = ctx.requestId
  return out
}

function inheritParentIds(parent, extra) {
  return withIds(parent, pickAllowedIds(extra))
}

function makeBusinessEvent({ type, ctx, fields } = {}) {
  const allowedType = Object.keys(EVENT_TYPES).some(key => EVENT_TYPES[key] === type)
  if (!allowedType) return null
  const src = fields && typeof fields === 'object' ? fields : {}
  const event = {
    type,
    ts: typeof src.ts === 'string' ? src.ts : new Date().toISOString()
  }
  Object.assign(event, inheritParentIds(ctx, src))
  if (typeof src.outcome === 'string') event.outcome = src.outcome
  if (typeof src.reasonCode === 'string') event.reasonCode = src.reasonCode
  if (typeof src.attempt === 'number') event.attempt = src.attempt
  if (typeof src.durationMs === 'number') event.durationMs = src.durationMs
  if (AUTH_RESULTS[src.authResult]) event.authResult = src.authResult
  if (OUTBOX_API_RESULTS[src.apiResult]) event.apiResult = src.apiResult
  for (const key of Object.keys(event)) {
    if (isForbiddenKey(key)) delete event[key]
  }
  return event
}

function makeOutboxRecord({ ctx, kind, attempt, authResult, apiResult, fields } = {}) {
  if (typeof kind !== 'string' || !kind) return null
  if (!OUTBOX_API_RESULTS[apiResult]) return null
  const record = {
    kind,
    attempt: typeof attempt === 'number' && attempt >= 0 ? attempt : 1,
    authResult: AUTH_RESULTS[authResult] ? authResult : 'unknown',
    apiResult,
    // accepted 只表示微信 API 接收,不是用户送达。
    deliveryClaim: 'not_claimed'
  }
  Object.assign(record, inheritParentIds(ctx, fields))
  delete record.delivered
  delete record.deliveryState
  return record
}

function makeMetricSample({ name, fn, value, unit, stat, queue, stage, window, ctx } = {}) {
  if (!Object.keys(METRIC_NAMES).some(key => METRIC_NAMES[key] === name)) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (!METRIC_UNITS[unit]) return null
  const sample = { name, value, unit, ts: new Date().toISOString() }
  if (typeof fn === 'string' && fn) sample.fn = fn
  if (METRIC_STATS[stat]) sample.stat = stat
  if (QUEUES[queue]) sample.queue = queue
  if (typeof stage === 'string' && stage) sample.stage = stage
  if (typeof window === 'string' && window) sample.window = window
  if (ctx && ctx.correlationId) sample.correlationId = ctx.correlationId
  if (ctx && ctx.requestId) sample.requestId = ctx.requestId
  return sample
}

module.exports = {
  ALLOWED_ID_FIELDS,
  ASSOCIATION_ID_PATTERN,
  AUTH_RESULTS,
  EVENT_TYPES,
  METRIC_NAMES,
  OUTBOX_API_RESULTS,
  attachIds,
  inheritParentIds,
  makeBusinessEvent,
  makeMetricSample,
  makeOutboxRecord,
  normalizeAssociationId,
  resolveRequestContext,
  withIds
}
