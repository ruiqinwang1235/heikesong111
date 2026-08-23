// T0-06A application-placeholder escrow contract only; this does not verify real KMS/HSM hosting or rotation.
const { fakeDb } = require('./stubs/fakeDb')
const {
  KEY_ENV,
  KEY_VERSION_ENV,
  SUBJECT_PREFIX,
  getKeyMaterial,
  deriveSubjectId,
  prepareSubject,
  resolveSealedSubject,
  writeEscrowRecord,
  readEscrowRecord
} = require('../cloudfunctions/_shared/keyEscrow')

const KEY = 't006-key-escrow-boundary-key-32bytes!'
const OPENID = 'openid-key-escrow-test'

let inheritedKey
let inheritedVersion

beforeAll(() => {
  inheritedKey = process.env[KEY_ENV]
  inheritedVersion = process.env[KEY_VERSION_ENV]
})

beforeEach(() => {
  process.env[KEY_ENV] = KEY
  process.env[KEY_VERSION_ENV] = 'test-v2'
})

afterEach(() => {
  delete global.__failNextAdd
})

afterAll(() => {
  if (inheritedKey === undefined) delete process.env[KEY_ENV]
  else process.env[KEY_ENV] = inheritedKey
  if (inheritedVersion === undefined) delete process.env[KEY_VERSION_ENV]
  else process.env[KEY_VERSION_ENV] = inheritedVersion
})

describe('key escrow application-placeholder 边界', () => {
  test('拒绝缺失/短密钥与空主体,空版本回退但仍明确 placeholder hosting', () => {
    delete process.env[KEY_ENV]
    expect(getKeyMaterial()).toEqual({ ok: false, code: 'KEY_ESCROW_UNAVAILABLE' })

    process.env[KEY_ENV] = 'too-short'
    expect(getKeyMaterial()).toEqual({ ok: false, code: 'KEY_ESCROW_UNAVAILABLE' })

    process.env[KEY_ENV] = KEY
    process.env[KEY_VERSION_ENV] = '   '
    expect(getKeyMaterial()).toMatchObject({
      ok: true,
      version: 'dev-unhosted',
      hosting: 'application-placeholder'
    })
    expect(prepareSubject('')).toEqual({ ok: false, code: 'KEY_ESCROW_UNAVAILABLE' })

    const prepared = prepareSubject(OPENID)
    expect(prepared).toMatchObject({
      ok: true,
      keyVersion: 'dev-unhosted',
      hosting: 'application-placeholder'
    })
    expect(prepared.subjectId).toBe(deriveSubjectId(OPENID, KEY))
    expect(prepared.subjectId).toMatch(new RegExp('^' + SUBJECT_PREFIX))
    expect(prepared.subjectId).not.toContain(OPENID)
    expect(prepared.sealedSubject).not.toContain(OPENID)
  })

  test('密封主体可解封,截断/篡改密文 fail closed,缺密钥不尝试解密', () => {
    const prepared = prepareSubject(OPENID)
    expect(resolveSealedSubject(prepared.sealedSubject)).toMatchObject({
      ok: true,
      openid: OPENID,
      keyVersion: 'test-v2'
    })
    expect(resolveSealedSubject('')).toEqual({ ok: false, code: 'KEY_ESCROW_UNSEAL_FAILED' })

    const tampered = Buffer.from(prepared.sealedSubject, 'base64')
    tampered[tampered.length - 1] ^= 1
    expect(resolveSealedSubject(tampered.toString('base64'))).toEqual({
      ok: false,
      code: 'KEY_ESCROW_UNSEAL_FAILED'
    })

    delete process.env[KEY_ENV]
    expect(resolveSealedSubject(prepared.sealedSubject)).toEqual({
      ok: false,
      code: 'KEY_ESCROW_UNAVAILABLE'
    })
  })

  test('写入幂等区分首次/重复,无既存记录的写失败继续抛出', async () => {
    const fx = { key_escrow: [] }
    const db = fakeDb(fx)
    expect(await writeEscrowRecord(db, null)).toEqual({
      ok: false,
      code: 'KEY_ESCROW_UNAVAILABLE'
    })
    expect(await writeEscrowRecord(db, { ok: false, code: 'PREPARE_FAILED' })).toEqual({
      ok: false,
      code: 'PREPARE_FAILED'
    })

    const prepared = prepareSubject(OPENID)
    const withDefaults = Object.assign({}, prepared, { hosting: '', keyVersion: 'test-v2' })
    const first = await writeEscrowRecord(db, withDefaults, '')
    expect(first).toEqual({ ok: true, subjectId: prepared.subjectId, duplicated: false })
    expect(fx.key_escrow[0]).toMatchObject({
      purpose: 'deletion_subject',
      hosting: 'application-placeholder'
    })
    const duplicate = await writeEscrowRecord(db, withDefaults, '')
    expect(duplicate).toEqual({ ok: true, subjectId: prepared.subjectId, duplicated: true })

    const other = prepareSubject('openid-no-existing-row')
    global.__failNextAdd = true
    await expect(writeEscrowRecord(db, other, 'deletion_subject')).rejects.toThrow('db write failed')
    expect(fx.key_escrow.find(row => row._id === other.subjectId)).toBeUndefined()
  })

  test('读取缺失/坏密文返回稳定错误,有效记录只返回受控解封结果', async () => {
    const fx = {
      key_escrow: [{
        _id: 'sub_bad',
        sealedSubject: 'truncated',
        keyVersion: 'old',
        hosting: 'application-placeholder'
      }]
    }
    const db = fakeDb(fx)
    expect(await readEscrowRecord(db, 'sub_missing')).toEqual({
      ok: false,
      code: 'KEY_ESCROW_NOT_FOUND'
    })
    expect(await readEscrowRecord(db, 'sub_bad')).toEqual({
      ok: false,
      code: 'KEY_ESCROW_UNSEAL_FAILED'
    })

    const prepared = prepareSubject(OPENID)
    await writeEscrowRecord(db, prepared, 'deletion_subject')
    expect(await readEscrowRecord(db, prepared.subjectId)).toEqual({
      ok: true,
      openid: OPENID,
      keyVersion: 'test-v2',
      hosting: 'application-placeholder'
    })
  })
})
