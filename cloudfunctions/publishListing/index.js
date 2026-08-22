// 师傅发布空调商品(买空调频道):校验 -> 内容安全 -> 上架
// 交易形态是信息撮合:平台不代收货款,买家经 getListings.contact 按次取号电话联系(项目红线)
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command
const crypto = require('crypto')

const { LISTING_STATUS, LISTING_ENUMS, normalizeCity } = require('./biz')
const { makeBizNo, nextBizNo } = require('./bizNo')
const verifyImages = require('./mediaFile')(cloud)
const log = require('./logger')('publishListing')
const moderation = require('./moderation')
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const REQUEST_ID_FIELD = 'requestId'
const REQUEST_FINGERPRINT_FIELD = 'requestFingerprint'

function bad(msg, extra) { return Object.assign({ ok: false, msg }, extra || {}) }
function conflict(msg) { return bad(msg, { conflict: true }) }
function unknown(msg) { return bad(msg, { unknown: true }) }

function normalizeRequestId(requestId) {
  return typeof requestId === 'string' ? requestId.trim() : requestId
}

// 云存储 fileID 可能是 cloud://<env>/path,离线测试也允许直接传 /path。
// 只解析这两种形状,避免把合法命名空间藏在任意前缀或查询串之后。
function cloudPathOf(fileID) {
  if (fileID.startsWith('/')) return fileID
  const match = /^cloud:\/\/[^/]+(\/.*)$/.exec(fileID)
  return match ? match[1] : null
}

function isRequestPhotoPath(fileID, namespace) {
  if (typeof fileID !== 'string') return false
  const path = cloudPathOf(fileID)
  if (!path || !path.startsWith(namespace)) return false
  const relative = path.slice(namespace.length)
  if (!relative || relative.includes('\\') || relative.includes('?') || relative.includes('#')) return false
  const segments = relative.split('/')
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) return false

  // 也拦截编码后的 ../、反斜杠和分隔符,防止只检查原始字符串留下绕过路径。
  let decoded
  try {
    decoded = decodeURIComponent(relative)
  } catch (e) {
    return false
  }
  if (decoded.includes('\\') || decoded.split('/').some(segment => !segment || segment === '.' || segment === '..')) return false
  return true
}

// 业务指纹只从会落库的规范化输入生成。对象键排序让指纹不依赖调用方的键顺序,
// 数组顺序保留(第一张图是封面),因此照片顺序变化也会明确成为不同请求内容。
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((result, key) => {
      result[key] = canonicalize(value[key])
      return result
    }, {})
  }
  return value
}

function makeRequestFingerprint(payload) {
  return crypto.createHash('sha256')
    .update(JSON.stringify(canonicalize(payload)))
    .digest('hex')
}

function normalizeListingPayload({ condition, unitType, hp, usedGrade, usedYears, brand, title, desc, priceYuan, photos }) {
  return {
    condition: typeof condition === 'string' ? condition : '',
    unitType: typeof unitType === 'string' ? unitType : '',
    hp: typeof hp === 'string' ? hp : '',
    // 新机不会持久化二手字段,所以它们也不应影响新机请求的指纹。
    usedGrade: condition === 'used' && typeof usedGrade === 'string' ? usedGrade : '',
    usedYears: condition === 'used' && typeof usedYears === 'string' ? usedYears : '',
    brand: typeof brand === 'string' ? brand.trim() : '',
    title: typeof title === 'string' ? title.trim() : '',
    desc: typeof desc === 'string' ? desc.trim() : '',
    priceYuan: Number.isInteger(priceYuan) ? priceYuan : null,
    photos: Array.isArray(photos) ? photos.slice() : []
  }
}

function makeStoredListingFingerprint(listing) {
  return makeRequestFingerprint(normalizeListingPayload(listing))
}

// 商品编号规则收进 _shared/bizNo:GD+北京时间年月日时分+8位 crypto 随机,
// 落库前查重重试;保留本地包装只为兼容 _internals 单测口径
const makeListingNo = (nowMs, rand) => makeBizNo('GD', nowMs, rand)

// 发布幂等 ID:卖家作用域哈希作文档 _id,云函数成功但客户端超时重试不会重复上架
// (不能拿裸 requestId 当全局 _id:跨用户撞号会让幂等返回冒领他人商品)
function makeListingId(openid, requestId) {
  return crypto.createHash('sha256')
    .update(`${openid}:${normalizeRequestId(requestId)}`)
    .digest('hex')
    .slice(0, 32)
}

// 商品文案里不允许留联系方式:电话必须走 contact 接口按次下发+限频,
// 标题/描述里贴手机号/微信号/网址会把电话分层设计整个绕掉
const CONTACT_RE = /1[3-9]\d{9}|https?:\/\/|www\.|(?:微信|威信|薇信|wechat|vx|wx)\s*[:：号]/i

// 在架上限:只计 on_sale(与 updateListing.onShelf 同口径,防"先囤后架"绕限)
const MAX_ON_SALE = 20

async function getListing(listingId) {
  // where 查询对没有文档返回空数组,而数据库/权限故障直接抛出;
  // 不能把任意读故障当成不存在,否则 add 失败时可能误报成功或清理已引用照片。
  const result = await db.collection('listings').where({ _id: listingId }).limit(1).get()
  return result.data[0] || null
}

function reconcileExistingListing(existed, { OPENID, listingId, normalizedRequestId, requestFingerprint }) {
  if (!existed || existed.sellerOpenid !== OPENID ||
      existed.requestId && existed.requestId !== normalizedRequestId) {
    return conflict('请求标识冲突,请重新提交')
  }

  // 兼容没有内部幂等字段的存量文档:只能在完整落库内容能推导出同一指纹时复用,
  // 不能因确定性 _id 命中就把不同内容误报为已成功。
  const storedFingerprint = existed.requestFingerprint || makeStoredListingFingerprint(existed)
  if (storedFingerprint !== requestFingerprint) {
    return conflict('请求标识已用于其他内容,请重新提交')
  }
  return { ok: true, listingId, listingNo: existed.listingNo, duplicated: true }
}

function unknownWriteResult(listingId, e) {
  log.error('listing write outcome unknown', { listingId }, e)
  return unknown('发布状态未知,请重试')
}

async function ensureModeration(listing) {
  const prepared = await moderation.ensureTargetJobs(db, {
    targetType: moderation.TARGET_TYPE.LISTING,
    targetId: listing._id,
    targetVersion: listing.moderationVersion || 1,
    content: [listing.title, listing.brand, listing.desc].filter(Boolean).join(' '),
    textFields: 'title,brand,desc',
    photos: listing.photos,
    requestId: listing.requestId,
    listingId: listing._id,
    legacyType: 'listing'
  })
  const textJob = prepared.jobs.find(job => job.kind === 'text')
  let textResult = { status: textJob && textJob.status }
  if (textJob && textJob.status === moderation.JOB_STATUS.QUEUED) {
    textResult = await moderation.submitModerationJob({
      cloud, db, job: textJob,
      content: [listing.title, listing.brand, listing.desc].filter(Boolean).join(' '),
      owner: 'publishListing', log
    })
  }
  if (textResult.status === moderation.JOB_STATUS.PASS) {
    const current = await moderation.getTarget(db, moderation.TARGET_TYPE.LISTING, listing._id)
    const jobs = []
    for (const id of (current && current.moderationJobIds) || []) {
      const result = await db.collection('moderation_jobs').where({ _id: id }).limit(1).get()
      if (result.data[0] && result.data[0].kind === 'media' && result.data[0].status === moderation.JOB_STATUS.QUEUED) jobs.push(result.data[0])
    }
    await Promise.all(jobs.map(job => moderation.submitModerationJob({ cloud, db, job, owner: 'publishListing', log })))
  }
  const aggregate = await moderation.recomputeTarget(db, moderation.TARGET_TYPE.LISTING, listing._id, listing.moderationVersion || 1, log)
  if (textResult.status === moderation.JOB_STATUS.RISKY || aggregate.state === moderation.MODERATION_STATE.RISKY) {
    await moderation.supersedeTargetJobs(
      db,
      moderation.TARGET_TYPE.LISTING,
      listing._id,
      listing.moderationVersion || 1,
      'listing moderation rejected target',
      textJob ? [textJob._id] : []
    )
  }
  return { prepared, textResult, aggregate }
}

exports.main = async (event) => {
  const start = Date.now()
  const { OPENID } = cloud.getWXContext()
  const { requestId, condition, title, desc, brand, unitType, hp, priceYuan, usedGrade, usedYears, photos = [] } = event || {}

  // requestId 是云存储路径的一部分,必须先 trim 再按路径安全字符校验。
  // 该键不能被换写成裸 OPENID/requestId,文档 _id 始终只保存哈希。
  const normalizedRequestId = normalizeRequestId(requestId)
  if (typeof normalizedRequestId !== 'string' || !normalizedRequestId) return bad('请求标识缺失,请返回重试')
  if (!REQUEST_ID_PATTERN.test(normalizedRequestId)) return bad('请求标识格式不合法,请重试')

  if (!Array.isArray(photos) || photos.length < 1) return bad('请至少上传1张商品照片')
  if (photos.length > 6) return bad('照片最多6张')
  const photoNamespace = `/listings/${OPENID}/${normalizedRequestId}/`
  // 结构性归属校验放在幂等前查之前:任何请求都不能借旧请求/他人目录作为本请求照片。
  for (const fid of photos) {
    if (!isRequestPhotoPath(fid, photoNamespace) || !/\.(jpg|jpeg|png)$/i.test(fid)) {
      return bad('照片校验失败,请重新上传')
    }
  }

  const normalizedPayload = normalizeListingPayload({
    condition, unitType, hp, usedGrade, usedYears, brand, title, desc, priceYuan, photos
  })
  const requestFingerprint = makeRequestFingerprint(normalizedPayload)
  const listingId = makeListingId(OPENID, normalizedRequestId)

  // 幂等前查必须先于资格、内容、限频和照片清理:成功但响应未知后重试,
  // 即使师傅状态或后置闸门已经变化,同一指纹也只能返回原业务结果。
  let existed
  try {
    existed = await getListing(listingId)
  } catch (e) {
    return unknownWriteResult(listingId, e)
  }
  if (existed) {
    const result = reconcileExistingListing(existed, { OPENID, listingId, normalizedRequestId, requestFingerprint })
    if (result.ok) {
      const moderationResult = await ensureModeration(existed).catch(e => {
        log.error('existing listing moderation repair failed', { listingId }, e)
        return null
      })
      if (existed.moderationState === moderation.MODERATION_STATE.RISKY ||
          moderationResult &&
          (moderationResult.textResult.status === moderation.JOB_STATUS.RISKY ||
            moderationResult.aggregate.state === moderation.MODERATION_STATE.RISKY)) {
        return bad('内容含违规信息,请修改后重试')
      }
    }
    return result
  }

  // 卖家资格:仅审核通过的师傅(不要求会员在期;将来点数制/条数分级只改这一处)
  let master
  try {
    master = (await db.collection('masters').where({ openid: OPENID }).get()).data[0]
  } catch (e) {
    return unknownWriteResult(listingId, e)
  }
  if (!master || master.status !== 'approved') return bad('仅审核通过的师傅可发布商品')

  // 照片归属已验证为本人所有;此后再拒单就删掉本次上传,避免孤儿文件堆积
  async function badAndClean(msg) {
    await cloud.deleteFile({ fileList: photos }).catch(e => log.error('badAndClean deleteFile failed', { openid: OPENID }, e))
    return bad(msg)
  }

  if (!LISTING_ENUMS.CONDITIONS.includes(condition)) return bad('请选择新机或二手机')
  if (!LISTING_ENUMS.UNIT_TYPES.includes(unitType)) return bad('请选择机型')
  if (!LISTING_ENUMS.HP_KEYS.includes(hp)) return bad('请选择匹数')
  const isUsed = condition === 'used'
  if (isUsed) {
    if (!LISTING_ENUMS.USED_GRADES.includes(usedGrade)) return bad('请选择成色')
    if (!LISTING_ENUMS.USED_YEARS.includes(usedYears)) return bad('请选择使用年限')
  }
  if (typeof title !== 'string' || title.trim().length < 4) return bad('标题至少4个字')
  if (title.length > 30) return bad('标题最多30个字')
  if (typeof desc !== 'string' || desc.trim().length < 10) return bad('请描述一下商品情况(至少10个字)')
  if (desc.length > 500) return bad('描述太长了')
  if (typeof brand !== 'string' || !brand.trim()) return bad('请填写品牌')
  if (brand.length > 12) return bad('品牌名太长了')
  if (CONTACT_RE.test(`${title} ${brand} ${desc}`)) return badAndClean('请勿在商品信息中留联系方式,买家会通过平台电话联系您')
  if (!Number.isInteger(priceYuan) || priceYuan < 1 || priceYuan > 99999) return bad('价格需为 1-99999 的整数(元)')

  // 真实类型与大小校验:扩展名可伪造,按文件魔数核验
  const imgErr = await verifyImages(photos)
  if (imgErr) return badAndClean(imgErr)

  // 限频防刷:1小时最多发3件
  const recent = await db.collection('listings').where({
    sellerOpenid: OPENID,
    createdAt: _.gt(new Date(Date.now() - 3600 * 1000))
  }).count()
  if (recent.total >= 3) return badAndClean('发布太频繁,请1小时后再试')

  // 在架上限:防库存刷屏
  const onSale = await db.collection('listings').where({
    sellerOpenid: OPENID,
    status: LISTING_STATUS.ON_SALE
  }).count()
  if (onSale.total >= MAX_ON_SALE) return badAndClean(`在售商品已达上限(${MAX_ON_SALE}件),请先下架或删除部分商品`)

  // 编号落库前查重:撞候选换新,连续撞满明确失败而不是静默重复
  const listingNo = await nextBizNo('GD', async no =>
    (await db.collection('listings').where({ listingNo: no }).count()).total > 0)
  if (!listingNo) return badAndClean('编号生成失败,请重新提交')

  // 不存 realName 全名与 phone 快照:展示用派生的"张师傅",电话经 contact 接口实时取
  // (减 PII、免电话变更同步、减删号清理负担)
  const listing = {
    _id: listingId,
    listingNo,
    sellerOpenid: OPENID,
    sellerDisplayName: String(master.realName || '').slice(0, 1) + '师傅',
    cityName: master.serviceCity || '',
    cityKey: master.cityKey || normalizeCity(master.serviceCity),
    // 内部幂等 bookkeeping:使用计算属性避免被商品客户端字段白名单误当成可展示字段。
    [REQUEST_ID_FIELD]: normalizedRequestId,
    [REQUEST_FINGERPRINT_FIELD]: requestFingerprint,
    condition: normalizedPayload.condition,
    title: normalizedPayload.title,
    desc: normalizedPayload.desc,
    brand: normalizedPayload.brand,
    unitType: normalizedPayload.unitType,
    hp: normalizedPayload.hp,
    priceYuan: normalizedPayload.priceYuan,
    photos: normalizedPayload.photos,
    photosRisk: false,
    deleting: false,
    status: LISTING_STATUS.ON_SALE,
    // 上架业务状态不代表公开审核通过；缺字段的存量商品必须隐藏。
    moderationState: moderation.MODERATION_STATE.PENDING,
    moderationVersion: 1,
    moderationApprovedVersion: null,
    moderationJobIds: [],
    moderationUpdatedAt: db.serverDate(),
    createdAt: db.serverDate()
  }
  // 二手专属结构化参数;新机不写入这两个字段
  if (isUsed) {
    listing.usedGrade = normalizedPayload.usedGrade
    listing.usedYears = normalizedPayload.usedYears
  }

  try {
    await db.collection('listings').add({ data: listing })
  } catch (e) {
    // 唯一冲突和普通写失败都必须重读确定性根记录并核对 owner/requestId/fingerprint。
    // 重读失败或空读都属于写入结果未知:可能已经被引用的照片不能清理。
    let dup
    try {
      dup = await getListing(listingId)
    } catch (readError) {
      return unknownWriteResult(listingId, readError)
    }
    if (!dup) return unknownWriteResult(listingId, e)
    return reconcileExistingListing(dup, { OPENID, listingId, normalizedRequestId, requestFingerprint })
  }
  log.info('listing published', { listingId, listingNo, openid: OPENID, photoCount: normalizedPayload.photos.length, ms: Date.now() - start })

  const moderationResult = await ensureModeration(listing).catch(e => {
    log.error('listing moderation side effects failed, target remains pending', { listingId }, e)
    return null
  })
  if (moderationResult &&
      (moderationResult.textResult.status === moderation.JOB_STATUS.RISKY ||
        moderationResult.aggregate.state === moderation.MODERATION_STATE.RISKY)) {
    return bad('内容含违规信息,请修改后重试')
  }

  return { ok: true, listingId, listingNo }
}

// 仅供离线单测使用,云端运行不受影响
exports._internals = {
  makeListingNo,
  makeListingId,
  makeRequestFingerprint,
  makeStoredListingFingerprint,
  normalizeListingPayload,
  normalizeRequestId,
  isRequestPhotoPath,
  REQUEST_ID_PATTERN,
  CONTACT_RE,
  MAX_ON_SALE
}
