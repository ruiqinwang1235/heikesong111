// 结构化日志母本:单行 JSON 输出,只保留可检索的伪名主体和业务关联键
// 用法:const log = require('./logger')('grabOrder')
//       log.info('grab success', { orderId, openid: OPENID, ms: Date.now() - start })
// 约定:level/fn/msg/ts 为固定字段;requestId/correlationId/traceId 和业务 ID 可检索。
//       OPENID、手机号、地址、cloud fileID 和临时 URL 不能原样进入日志。
//
// LOG_PII_HMAC_KEY 是部署环境提供的至少 32 字节密钥,不是普通 hash。密钥缺失或
// 强度不足时主体标识直接 fail-safe 脱敏,因此日志平台的保留期、密钥轮换和访问
// 权限仍必须由真实环境配置。
const crypto = require('crypto')

const HMAC_KEY_ENV = 'LOG_PII_HMAC_KEY'
const REDACTED = {
  subject: '[REDACTED:subject]',
  phone: '[REDACTED:phone]',
  address: '[REDACTED:address]',
  file: '[REDACTED:file]',
  person: '[REDACTED:person]',
  email: '[REDACTED:email]',
  idCard: '[REDACTED:id-card]',
  url: '[REDACTED:url]',
  key: '[REDACTED:key]'
}

const CIRCULAR = '[Circular]'
const UNAVAILABLE = '[unavailable]'
const UNSERIALIZABLE = '[unserializable]'

// These expressions are intentionally conservative about what they redact from
// otherwise unlabelled strings. Key-based rules below cover structured values.
const PHONE_RE = /(?<!\d)(?:(?:\+?86)[-\s]?)?1[3-9](?:[-\s]?\d){9}(?!\d)/g
const LANDLINE_RE = /(?<!\d)0\d{2,3}[-\s]?\d{7,8}(?!\d)/g
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi
const ID_CARD_RE = /(?<![\dXx])[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![\dXx])/g
const CLOUD_FILE_RE = /cloud:\/\/[^\s"'<>，。；;,)\]}]+/gi
const URL_RE = /\bhttps?:\/\/[^\s"'<>，。；;,)\]}]+/gi
const SUBJECT_LABEL_RE = /((?:open\s*[_-]?id|union\s*[_-]?id)\s*[:=]\s*)([A-Za-z0-9_-]+)/gi
// Real WeChat OpenID/UnionID values are 28 characters, start with `o`, and use
// this restricted alphabet. The length/prefix boundary avoids treating short
// request or order IDs as subjects in unlabelled SDK messages and stacks.
const WECHAT_SUBJECT_RE = /(?<![A-Za-z0-9_-])o[A-Za-z0-9_-]{27}(?![A-Za-z0-9_-])/g
const ADDRESS_LABEL_RE = /((?:(?:详细|收货|家庭|联系)?(?:地址|住址|位置|定位)|address|location)\s*(?:是|为|[:：=])\s*)([^,，;；。.!！?？\r\n]+)/gi

const SUBJECT_KEY_RE = /(?:openid|unionid)|^(?:masterid|userid|sellerid|operator|operatorid|viewer|viewerid|actor|actorid|target|owner|ownerid|createdby|updatedby|subjectid|requesterid|reviewerid|approverid|performerid|removedby|lastrunby)$/i
const PHONE_KEY_RE = /(?:phone|mobile|telephone|tel|contactnumber|phonenumber)/i
const ADDRESS_KEY_RE = /(?:address|addr|location|latitude|longitude|coordinate|coordinates|^poi$|geohash)/i
const FILE_KEY_RE = /(?:fileid|fileids|filelist|cloudfile|cloudpath|filepath|tempfile|tempurl|temporaryurl|signedurl|downloadurl|mediaurl|(?:photos?|images?|avatar)(?:url|file|id)?$|url$)/i
const PERSON_KEY_RE = /^(?:realname|username|mastername|contactname|nickname|personname|name)$/i
const EMAIL_KEY_RE = /(?:email|mail)/i
const ID_CARD_KEY_RE = /(?:idcard|identitycard|identityno|身份证)/i
const SAFE_ID_KEY_RE = /^(?:requestid|correlationid|traceid|targetid|orderid|orderno|listingid|listingno|reviewid|complaintid|deletionrequestid|uploadid|checkid|logid|eventid|jobid|outboxid|auditid|memberlogid|businessid)$/i

function safeString(value) {
  if (typeof value === 'string') return value
  try { return String(value) } catch (e) { return UNSERIALIZABLE }
}

function getHmacKey() {
  try {
    const key = process.env[HMAC_KEY_ENV]
    if (typeof key !== 'string') return null
    const trimmed = key.trim()
    return Buffer.byteLength(trimmed, 'utf8') >= 32 ? trimmed : null
  } catch (e) {
    return null
  }
}

function pseudonymizeSubject(value) {
  if (value === null || value === undefined) return value
  const text = safeString(value)
  const key = getHmacKey()
  if (!key) return REDACTED.subject
  try {
    return `hmac-sha256:${crypto.createHmac('sha256', key).update(`subject:${text}`, 'utf8').digest('hex')}`
  } catch (e) {
    return REDACTED.subject
  }
}

function replaceRegex(text, regex, replacement) {
  regex.lastIndex = 0
  try { return text.replace(regex, replacement) } finally { regex.lastIndex = 0 }
}

function testRegex(regex, text) {
  regex.lastIndex = 0
  try { return regex.test(text) } finally { regex.lastIndex = 0 }
}

function sanitizeText(value) {
  let text = safeString(value)
  text = replaceRegex(text, CLOUD_FILE_RE, REDACTED.file)
  text = replaceRegex(text, URL_RE, REDACTED.url)
  text = replaceRegex(text, PHONE_RE, REDACTED.phone)
  text = replaceRegex(text, LANDLINE_RE, REDACTED.phone)
  text = replaceRegex(text, EMAIL_RE, REDACTED.email)
  text = replaceRegex(text, ID_CARD_RE, REDACTED.idCard)
  text = replaceRegex(text, ADDRESS_LABEL_RE, (match, prefix) => prefix + REDACTED.address)
  text = replaceRegex(text, SUBJECT_LABEL_RE, (match, prefix, subject) => prefix + pseudonymizeSubject(subject))
  text = replaceRegex(text, WECHAT_SUBJECT_RE, (subject) => pseudonymizeSubject(subject))
  return text
}

function normalizedKey(key) {
  return safeString(key).replace(/[\s_-]/g, '').toLowerCase()
}

function keyKind(key) {
  if (key === undefined || key === null) return null
  const text = safeString(key)
  const normalized = normalizedKey(text)
  // Explicit business IDs win before the broader subject-key rules. For example,
  // targetId is a media/business document ID, while target is a user identifier.
  if (SAFE_ID_KEY_RE.test(normalized)) return 'id'
  if (SUBJECT_KEY_RE.test(normalized) || normalized === 'openid' || normalized === 'unionid') return 'subject'
  if (PHONE_KEY_RE.test(normalized)) return 'phone'
  if (ADDRESS_KEY_RE.test(normalized)) return 'address'
  if (FILE_KEY_RE.test(normalized)) return 'file'
  if (PERSON_KEY_RE.test(normalized)) return 'person'
  if (EMAIL_KEY_RE.test(normalized)) return 'email'
  if (ID_CARD_KEY_RE.test(normalized)) return 'idCard'
  return null
}

function containsSensitiveKeyText(key) {
  const text = safeString(key)
  const phone = /(?<!\d)1[3-9]\d{9}(?!\d)/.test(text)
  const email = testRegex(EMAIL_RE, text)
  const cloudFile = testRegex(CLOUD_FILE_RE, text)
  const url = testRegex(URL_RE, text)
  return phone || email || cloudFile || url
}

function safeOutputKey(key) {
  const text = safeString(key)
  return containsSensitiveKeyText(text) ? REDACTED.key : text
}

function safeProperty(object, key) {
  try {
    return { ok: true, value: object[key] }
  } catch (e) {
    return { ok: false, value: UNAVAILABLE }
  }
}

function safeKeys(object) {
  try { return Object.keys(object) } catch (e) { return null }
}

function redactForKind(value, kind) {
  if (value === undefined || value === null || value === '') return value
  return REDACTED[kind] || REDACTED.file
}

function sanitizeSubjectValue(value) {
  if (value === undefined || value === null || value === '') return value
  if (typeof value === 'object' || typeof value === 'function' || typeof value === 'symbol') return REDACTED.subject
  return pseudonymizeSubject(value)
}

function setValue(object, key, value) {
  if (value === undefined) return
  Object.defineProperty(object, key, { value, enumerable: true, configurable: true, writable: true })
}

function sanitizeArray(value, seen) {
  const result = []
  seen.add(value)
  try {
    for (let i = 0; i < value.length; i++) result.push(sanitizeValue(value[i], undefined, seen))
  } catch (e) {
    result.push(UNSERIALIZABLE)
  } finally {
    seen.delete(value)
  }
  return result
}

function sanitizeObject(value, seen) {
  const keys = safeKeys(value)
  if (!keys) return UNSERIALIZABLE
  const result = {}
  seen.add(value)
  try {
    for (const key of keys) {
      const property = safeProperty(value, key)
      const kind = keyKind(key)
      const outputKey = safeOutputKey(key)
      if (!property.ok) {
        setValue(result, outputKey, UNAVAILABLE)
      } else if (kind === 'subject') {
        setValue(result, outputKey, sanitizeSubjectValue(property.value))
      } else if (kind === 'id') {
        setValue(result, outputKey, sanitizeValue(property.value, undefined, seen))
      } else if (kind) {
        setValue(result, outputKey, redactForKind(property.value, kind))
      } else {
        setValue(result, outputKey, sanitizeValue(property.value, key, seen))
      }
    }
  } catch (e) {
    setValue(result, 'serializationError', UNSERIALIZABLE)
  } finally {
    seen.delete(value)
  }
  return result
}

function sanitizeValue(value, key, seen) {
  const kind = keyKind(key)
  if (kind === 'subject') return sanitizeSubjectValue(value)
  if (kind === 'id') return sanitizeValue(value, undefined, seen)
  if (kind) return redactForKind(value, kind)
  if (value === undefined || value === null) return value
  if (typeof value === 'string') return sanitizeText(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'bigint') return sanitizeText(`${value}n`)
  if (typeof value === 'symbol') return '[symbol]'
  if (typeof value === 'function') return '[function]'
  if (seen.has(value)) return CIRCULAR

  try {
    if (value instanceof Error) return serializeErr(value, seen)
    if (value instanceof Date) return sanitizeText(value.toISOString())
    if (value instanceof RegExp) return sanitizeText(value.toString())
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) return `[Buffer:${value.length}]`
    if (Array.isArray(value)) return sanitizeArray(value, seen)
    if (value instanceof Map || value instanceof Set) {
      const size = safeProperty(value, 'size')
      return { type: value instanceof Map ? 'Map' : 'Set', size: size.ok ? size.value : 0 }
    }
    if (ArrayBuffer.isView(value)) return `[Binary:${value.byteLength}]`
    return sanitizeObject(value, seen)
  } catch (e) {
    return UNSERIALIZABLE
  }
}

function addErrorField(result, error, key, outputKey, seen) {
  const property = safeProperty(error, key)
  if (property.ok && property.value !== undefined) setValue(result, outputKey || key, sanitizeValue(property.value, key, seen))
}

function serializeErr(error, seen) {
  if (error === undefined || error === null) return undefined
  if (typeof error !== 'object') return { errMsg: sanitizeText(error) }
  if (seen.has(error)) return CIRCULAR

  seen.add(error)
  const result = {}
  try {
    const name = safeProperty(error, 'name')
    if (name.ok && name.value !== undefined) setValue(result, 'name', sanitizeText(name.value))
    const errMsg = safeProperty(error, 'errMsg')
    const message = safeProperty(error, 'message')
    if (errMsg.ok && errMsg.value !== undefined) {
      setValue(result, 'errMsg', sanitizeValue(errMsg.value, 'errMsg', seen))
    } else if (message.ok && message.value !== undefined) {
      setValue(result, 'errMsg', sanitizeValue(message.value, 'message', seen))
    }
    addErrorField(result, error, 'errCode', undefined, seen)
    addErrorField(result, error, 'code', undefined, seen)
    addErrorField(result, error, 'stack', undefined, seen)
    const keys = safeKeys(error)
    if (keys) {
      for (const key of keys) {
        if (['name', 'message', 'errMsg', 'errCode', 'code', 'stack'].includes(key)) continue
        const property = safeProperty(error, key)
        const kind = keyKind(key)
        const outputKey = safeOutputKey(key)
        if (!property.ok) setValue(result, outputKey, UNAVAILABLE)
        else if (kind === 'subject') setValue(result, outputKey, sanitizeSubjectValue(property.value))
        else if (kind === 'id') setValue(result, outputKey, sanitizeValue(property.value, undefined, seen))
        else if (kind) setValue(result, outputKey, redactForKind(property.value, kind))
        else setValue(result, outputKey, sanitizeValue(property.value, key, seen))
      }
    }
    if (!Object.keys(result).length) setValue(result, 'errMsg', UNSERIALIZABLE)
  } catch (e) {
    return { errMsg: UNSERIALIZABLE }
  } finally {
    seen.delete(error)
  }
  return result
}

module.exports = (fn) => {
  const safeFn = sanitizeText(fn)
  const emit = (level, msg, fields, err) => {
    const line = {}
    const sanitizedFields = sanitizeValue(fields, undefined, new WeakSet())
    if (sanitizedFields && typeof sanitizedFields === 'object' && !Array.isArray(sanitizedFields)) {
      for (const key of Object.keys(sanitizedFields)) setValue(line, key, sanitizedFields[key])
    }
    line.level = level
    line.fn = safeFn
    line.msg = sanitizeText(msg)
    if (err !== undefined && err !== null) line.err = serializeErr(err, new WeakSet())
    line.ts = new Date().toISOString()
    const out = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
    try {
      out(JSON.stringify(line))
    } catch (e2) {
      // Sanitization is deliberately defensive; this final fallback still has no user fields.
      out(JSON.stringify({ level, fn: safeFn, msg: sanitizeText(msg), ts: line.ts, logError: 'serialization_failed' }))
    }
  }
  return {
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields, err) => emit('warn', msg, fields, err),
    error: (msg, fields, err) => emit('error', msg, fields, err)
  }
}
