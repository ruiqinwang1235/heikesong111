// 伪名化密钥托管写接口(占位)
// 提供 subjectId 派生、主体密封/解封、key_escrow 幂等写入。
// 不实现 HSM/KMS 托管、轮换演练、访问审批或应急恢复——那些是环境与组织流程,
// 本模块存在不等于合规完成,也不能把伪名宣称为不可逆匿名。

const crypto = require('crypto')

const KEY_ENV = 'DELETION_PSEUDONYM_KEY'
const KEY_VERSION_ENV = 'DELETION_PSEUDONYM_KEY_VERSION'
const SUBJECT_PREFIX = 'sub_v1_'
const COLLECTION = 'key_escrow'

function getKeyMaterial() {
  try {
    const key = process.env[KEY_ENV]
    if (typeof key !== 'string') return { ok: false, code: 'KEY_ESCROW_UNAVAILABLE' }
    const trimmed = key.trim()
    if (Buffer.byteLength(trimmed, 'utf8') < 32) return { ok: false, code: 'KEY_ESCROW_UNAVAILABLE' }
    return {
      ok: true,
      key: trimmed,
      version: (process.env[KEY_VERSION_ENV] || 'dev-unhosted').trim() || 'dev-unhosted',
      hosting: 'application-placeholder'
    }
  } catch (e) {
    return { ok: false, code: 'KEY_ESCROW_UNAVAILABLE' }
  }
}

function deriveSubjectId(openid, key) {
  const digest = crypto.createHmac('sha256', key).update('subject-v1:' + String(openid), 'utf8').digest('hex')
  return SUBJECT_PREFIX + digest
}

function sealSubject(openid, key) {
  const keyHash = crypto.createHash('sha256').update(key, 'utf8').digest()
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', keyHash, iv)
  const enc = Buffer.concat([cipher.update(String(openid), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, tag, enc]).toString('base64')
}

function unsealSubject(sealed, key) {
  const buf = Buffer.from(String(sealed || ''), 'base64')
  if (buf.length < 29) throw new Error('sealed subject truncated')
  const iv = buf.subarray(0, 12)
  const tag = buf.subarray(12, 28)
  const enc = buf.subarray(28)
  const keyHash = crypto.createHash('sha256').update(key, 'utf8').digest()
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyHash, iv)
  decipher.setAuthTag(tag)
  return decipher.update(enc) + decipher.final('utf8')
}

function prepareSubject(openid) {
  const material = getKeyMaterial()
  if (!material.ok) return material
  if (!openid) return { ok: false, code: 'KEY_ESCROW_UNAVAILABLE' }
  return {
    ok: true,
    subjectId: deriveSubjectId(openid, material.key),
    sealedSubject: sealSubject(openid, material.key),
    keyVersion: material.version,
    hosting: material.hosting
  }
}

function resolveSealedSubject(sealed) {
  const material = getKeyMaterial()
  if (!material.ok) return material
  try {
    return { ok: true, openid: unsealSubject(sealed, material.key), keyVersion: material.version }
  } catch (e) {
    return { ok: false, code: 'KEY_ESCROW_UNSEAL_FAILED' }
  }
}

async function writeEscrowRecord(db, prepared, purpose) {
  if (!prepared || !prepared.ok) return { ok: false, code: (prepared && prepared.code) || 'KEY_ESCROW_UNAVAILABLE' }
  const row = {
    _id: prepared.subjectId,
    sealedSubject: prepared.sealedSubject,
    keyVersion: prepared.keyVersion,
    purpose: purpose || 'deletion_subject',
    hosting: prepared.hosting || 'application-placeholder',
    createdAt: db.serverDate()
  }
  try {
    await db.collection('key_escrow').add({ data: row })
    return { ok: true, subjectId: prepared.subjectId, duplicated: false }
  } catch (e) {
    const existing = (await db.collection('key_escrow').doc(prepared.subjectId).get()
      .catch(() => ({ data: null }))).data
    if (existing) return { ok: true, subjectId: prepared.subjectId, duplicated: true }
    throw e
  }
}

async function readEscrowRecord(db, subjectId) {
  const row = (await db.collection('key_escrow').doc(subjectId).get()
    .catch(() => ({ data: null }))).data
  if (!row) return { ok: false, code: 'KEY_ESCROW_NOT_FOUND' }
  const resolved = resolveSealedSubject(row.sealedSubject)
  if (!resolved.ok) return resolved
  return { ok: true, openid: resolved.openid, keyVersion: row.keyVersion, hosting: row.hosting }
}

module.exports = {
  KEY_ENV,
  KEY_VERSION_ENV,
  SUBJECT_PREFIX,
  COLLECTION,
  getKeyMaterial,
  deriveSubjectId,
  prepareSubject,
  resolveSealedSubject,
  writeEscrowRecord,
  readEscrowRecord
}
