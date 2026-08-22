// 客户端关联协议:写操作补齐 correlationId/requestId,供 callFn 校验并传播。
// requestId 是幂等业务键,已有合法值不得改写;correlationId 只用于检索,非法时重生。
// 这里不引入 Node crypto:小程序运行时没有该模块。
const ASSOCIATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

const WRITE_FUNCTIONS = {
  publishOrder: true,
  publishListing: true,
  grabOrder: true,
  finishOrder: true,
  confirmOrder: true,
  cancelOrder: true,
  submitReview: true,
  complain: true,
  applyMaster: true,
  requestDeletion: true,
  registerUpload: true,
  updateListing: true,
  admin: true
}

function isWriteFunction(name) {
  return !!WRITE_FUNCTIONS[name]
}

function normalizeAssociationId(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return ASSOCIATION_ID_PATTERN.test(trimmed) ? trimmed : ''
}

function generateAssociationId(prefix) {
  const head = prefix === 'r' ? 'r' : 'c'
  let n = ''
  for (let i = 0; i < 16; i++) n += Math.floor(Math.random() * 36).toString(36)
  return (head + Date.now().toString(36) + n).slice(0, 24)
}

function prepareCallPayload(name, data) {
  const payload = Object.assign({}, data && typeof data === 'object' ? data : {})
  if (!isWriteFunction(name)) return payload

  const existingCorr = normalizeAssociationId(payload.correlationId)
  payload.correlationId = existingCorr || generateAssociationId('c')

  if (payload.requestId === undefined || payload.requestId === null || payload.requestId === '') {
    payload.requestId = generateAssociationId('r')
  } else if (typeof payload.requestId === 'string') {
    payload.requestId = payload.requestId.trim()
  }
  return payload
}

function echoAssociationIds(result, payload) {
  if (!result || typeof result !== 'object') return result
  const ids = payload && typeof payload === 'object' ? payload : {}
  if (ids.correlationId && result.correlationId == null) result.correlationId = ids.correlationId
  if (ids.requestId && result.requestId == null) result.requestId = ids.requestId
  return result
}

module.exports = {
  ASSOCIATION_ID_PATTERN,
  WRITE_FUNCTIONS,
  echoAssociationIds,
  generateAssociationId,
  isWriteFunction,
  normalizeAssociationId,
  prepareCallPayload
}
