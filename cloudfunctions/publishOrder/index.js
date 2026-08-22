// 用户发布维修需求:校验 -> 内容安全 -> 建单 -> 尽力通知同城师傅
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command
const crypto = require('crypto')

const { CATEGORY_KEYS, CATEGORY_NAMES, SLOTS, STATUS, normalizeCity } = require('./biz')
const { makeBizNo, nextBizNo } = require('./bizNo')
const verifyImages = require('./mediaFile')(cloud)
const log = require('./logger')('publishOrder')
const moderation = require('./moderation')
const observability = require('./observability')
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const DAY_MS = 24 * 60 * 60 * 1000
const BUSINESS_OFFSET_MS = 8 * 60 * 60 * 1000

function bad(msg) { return { ok: false, msg } }

function normalizeRequestId(requestId) {
  return typeof requestId === 'string' ? requestId.trim() : requestId
}

function businessDateKey(nowMs) {
  const shifted = new Date(nowMs + BUSINESS_OFFSET_MS)
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate())
}

function isRequestPhotoPath(fileID, namespace) {
  const marker = fileID.indexOf(namespace)
  if (marker < 0) return false
  // uploadFile 返回 cloud://<env>/path;也兼容测试/内部调用直接传 /path。
  // 不能接受把合法命名空间藏在任意前缀或查询字符串中。
  const prefix = fileID.slice(0, marker)
  if (prefix && !/^cloud:\/\/[^/]+$/.test(prefix)) return false
  const relative = fileID.slice(marker + namespace.length)
  return relative && !relative.split('/').some(segment => segment === '.' || segment === '..')
}

// 请求幂等 ID:用户作用域哈希作文档 _id,避免裸 requestId 跨用户撞号/冒领。
// 同一个 OPENID+requestId 永远映射到同一个订单,依靠 _id 唯一约束挡住并发 add。
function makeOrderId(openid, requestId) {
  return crypto.createHash('sha256').update(openid + ':' + normalizeRequestId(requestId)).digest('hex').slice(0, 32)
}

function makeLegacyRequestId() {
  // 旧调用方没有重试幂等保障:每次调用都生成新键,不能把业务内容指纹冒充请求键。
  return 'legacy-' + crypto.randomBytes(16).toString('hex')
}

// 每张图一条确定性审核任务:重试先看任务状态,并发用 pending -> submitting 条件更新抢占。
function makeMediaCheckId(orderId, fileID) {
  return crypto.createHash('sha256').update(orderId + ':' + fileID).digest('hex').slice(0, 32)
}

// 通知状态键只使用十六进制,可安全拼成 CloudBase 的点号路径。
function makeNotifyKey(masterId) {
  return crypto.createHash('sha256').update(String(masterId)).digest('hex').slice(0, 32)
}

function makeRequestFingerprint({ category, desc, photos, location, address, addressDetail, cityName, expectDate, slotKey, phone, contactName }) {
  const payload = {
    category,
    desc: typeof desc === 'string' ? desc.trim() : desc,
    photos: Array.isArray(photos) ? photos : photos || [],
    location: location && { latitude: location.latitude, longitude: location.longitude },
    address: address || '',
    addressDetail: addressDetail || '',
    cityName: cityName || '',
    expectDate: expectDate || '',
    slotKey: slotKey || '',
    phone: phone || '',
    contactName: contactName || ''
  }
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

function makeStoredOrderFingerprint(order) {
  const coordinates = order.location && order.location.coordinates
  return makeRequestFingerprint({
    category: order.category,
    desc: order.desc,
    photos: order.photos,
    location: coordinates
      ? { latitude: coordinates[1], longitude: coordinates[0] }
      : order.location,
    address: order.address,
    addressDetail: order.addressDetail,
    cityName: order.cityName,
    expectDate: order.expectDate,
    slotKey: order.expectSlot,
    phone: order.userPhone,
    contactName: order.userName
  })
}

async function getById(collectionName, id) {
  // where 查询对没有文档返回空数组,而数据库/权限故障直接抛出;
  // 不能把任意读故障当成不存在,否则后续 add 失败时可能误删原单照片。
  return (await db.collection(collectionName).where({ _id: id }).limit(1).get()).data[0] || null
}

async function getOrder(orderId) {
  return getById('orders', orderId)
}

// 先固定通知目标再建单,把"要通知谁"和订单一起落库。
// 后续发送只允许把本订单的某个目标从 pending 原子抢到 sending,重试不会再抢到 sent/sending。
async function makeNotificationPlan(cityKey) {
  try {
    const cfg = (await db.collection('config').doc('app').get()).data
    if (!cfg || !cfg.tplNewOrder) return { state: 'disabled', templateId: '', targets: [] }
    const masters = (await db.collection('masters').where({
      status: 'approved',
      cityKey,
      memberExpireAt: _.gt(new Date())
    }).orderBy('lastNotifiedAt', 'asc').limit(20).get()).data
    const seen = new Set()
    const targets = masters.filter(m => {
      const id = m._id || m.openid
      if (!id || !m.openid || seen.has(String(id))) return false
      seen.add(String(id))
      return true
    }).map(m => ({ masterId: m._id || m.openid, openid: m.openid }))
    return { state: 'ready', templateId: cfg.tplNewOrder, targets }
  } catch (e) {
    // 不确定目标不能伪装成确定的空集合;订单保留 unavailable,由后续 outbox/worker 接管。
    const error = String(e && (e.errMsg || e.message) || e || 'notification plan unavailable').slice(0, 200)
    log.error('notification plan unavailable', { cityKey, error }, e)
    return { state: 'unavailable', templateId: '', targets: [], error }
  }
}

function makeNotificationStates(targets) {
  const states = {}
  for (const target of targets) states[makeNotifyKey(target.masterId)] = 'pending'
  return states
}

// 目标先落库为 pending，再创建全部确定性任务，最后才允许触发任何微信内容安全 API。
// 文本任务通过后才提交图片任务；任一任务未 pass，目标都不会变成公开 approved。
// 微信媒体 traceId 只作为外部子标识，记在 moderation_jobs.traceId，不替代 requestId/orderId。
async function ensureModeration(order) {
  const prepared = await moderation.ensureTargetJobs(db, {
    targetType: moderation.TARGET_TYPE.ORDER,
    targetId: order._id,
    targetVersion: order.moderationVersion || 1,
    content: [order.desc, order.address, order.addressDetail, order.userName].filter(Boolean).join(' '),
    textFields: 'desc,address,addressDetail,userName',
    photos: order.photos,
    requestId: order.requestId,
    correlationId: order.correlationId,
    orderId: order._id,
    legacyType: 'order'
  })
  const textJob = prepared.jobs.find(job => job.kind === 'text')
  let textResult = { status: textJob && textJob.status }
  if (textJob && textJob.status === moderation.JOB_STATUS.QUEUED) {
    textResult = await moderation.submitModerationJob({
      cloud, db, job: textJob,
      content: [order.desc, order.address, order.addressDetail, order.userName].filter(Boolean).join(' '),
      owner: 'publishOrder', log
    })
  }
  if (textResult.status === moderation.JOB_STATUS.PASS) {
    const current = await moderation.getTarget(db, moderation.TARGET_TYPE.ORDER, order._id)
    const jobs = []
    for (const id of (current && current.moderationJobIds) || []) {
      const job = await db.collection('moderation_jobs').where({ _id: id }).limit(1).get()
      if (job.data[0] && job.data[0].kind === 'media' && job.data[0].status === moderation.JOB_STATUS.QUEUED) jobs.push(job.data[0])
    }
    await Promise.all(jobs.map(job => moderation.submitModerationJob({ cloud, db, job, owner: 'publishOrder', log })))
  }
  const aggregate = await moderation.recomputeTarget(db, moderation.TARGET_TYPE.ORDER, order._id, order.moderationVersion || 1, log)
  if (textResult.status === moderation.JOB_STATUS.RISKY || aggregate.state === moderation.MODERATION_STATE.RISKY) {
    await moderation.supersedeTargetJobs(
      db,
      moderation.TARGET_TYPE.ORDER,
      order._id,
      order.moderationVersion || 1,
      'order moderation rejected target',
      textJob ? [textJob._id] : []
    )
  }
  return { prepared, textResult, aggregate }
}

async function ensureNotification(order, target) {
  const key = makeNotifyKey(target.masterId)
  const statePath = 'notificationStates.' + key
  let claimed = false
  let sendStarted = false
  let sent = false
  try {
    // failed 只表示微信明确拒绝,允许下一次请求重试; unknown/sending 永不自动重发。
    let claim = await db.collection('orders').where({ _id: order._id, [statePath]: 'pending' })
      .update({ data: { [statePath]: 'sending' } })
    if (!claim.stats || claim.stats.updated !== 1) {
      claim = await db.collection('orders').where({ _id: order._id, [statePath]: 'failed' })
        .update({ data: { [statePath]: 'sending' } })
    }
    if (!claim.stats || claim.stats.updated !== 1) return
    claimed = true

    // 选中即打卡,与旧逻辑一致;只有本订单成功抢到目标才会更新一次。
    await db.collection('masters').where({ _id: target.masterId })
      .update({ data: { lastNotifiedAt: db.serverDate() } })
    sendStarted = true
    await cloud.openapi.subscribeMessage.send({
      touser: target.openid,
      templateId: order.notificationTemplateId,
      page: 'pages/pool/pool',
      data: {
        thing4: { value: order.categoryName },
        thing1: { value: (order.address || order.cityName).slice(0, 20) },
        thing7: { value: order.expectTime.slice(0, 20) }
      }
    })
    sent = true
    const done = await db.collection('orders').where({ _id: order._id, [statePath]: 'sending' })
      .update({ data: { [statePath]: 'sent' } })
    if (!done.stats || done.stats.updated !== 1) throw new Error('notification sent state not persisted')
  } catch (e) {
    if (claimed && !sendStarted) {
      // 外部调用尚未开始,确定不会产生通知,可安全回到 pending。
      await db.collection('orders').where({ _id: order._id, [statePath]: 'sending' })
        .update({ data: { [statePath]: 'pending' } })
        .catch(err => log.error('notification retry state update failed', { orderId: order._id, masterId: target.masterId }, err))
    } else if (claimed && !sent) {
      // 外部已开始但结果未知时必须封存 unknown;确定性拒绝才进入 failed 重试。
      const msg = String(e.errMsg || e.message || e)
      const code = Number(e && e.errCode)
      const unknown = e && (e.unknown === true || e.retryable === true) ||
        !Number.isNaN(code) && code < 0 ||
        /timeout|timed out|network|socket|ECONN|ETIMEDOUT|EAI_AGAIN|unknown/i.test(msg)
      const nextState = unknown ? 'unknown' : 'failed'
      await db.collection('orders').where({ _id: order._id, [statePath]: 'sending' })
        .update({ data: { [statePath]: nextState, notificationError: msg.slice(0, 200) } })
        .catch(err => log.error('notification outcome state update failed', { orderId: order._id, masterId: target.masterId }, err))
    } else if (claimed) {
      // 外部发送已经成功但 sent 标记失败,不回退到 pending,避免重试造成重复通知。
      log.error('notification sent but final state update failed', { orderId: order._id, masterId: target.masterId }, e)
    }
  }
}

async function ensureNotifications(order) {
  if (!(await moderation.isOrderOutboxReleased(db, order))) return
  const targets = Array.isArray(order.notificationTargets) ? order.notificationTargets : []
  if (order.notificationPlanState !== 'ready' || !order.notificationTemplateId || !targets.length || !order.notificationStates) return
  const tasks = targets.map(target => ensureNotification(order, target))
  let notifyTimer = null
  try {
    await Promise.race([
      Promise.all(tasks),
      new Promise(resolve => { notifyTimer = setTimeout(resolve, 3000) })
    ])
  } finally {
    if (notifyTimer) clearTimeout(notifyTimer)
  }
}

async function ensureSideEffects(order) {
  let moderationResult
  try {
    moderationResult = await ensureModeration(order)
  } catch (e) {
    // 任务写入/聚合失败不能放行；订单已经落库并保持 pending，下一次请求或 worker 收敛。
    log.error('moderation side effects failed, target remains pending', { orderId: order._id }, e)
    return { moderationResult: null, error: e }
  }
  const current = moderationResult.aggregate && moderationResult.aggregate.target
  if (current && moderationResult.aggregate.state === moderation.MODERATION_STATE.APPROVED) {
    await ensureNotifications(current).catch(e => log.error('notification side effects failed', { orderId: order._id }, e))
  }
  return { moderationResult }
}

// 订单号规则收进 _shared/bizNo:AC+北京时间年月日时分+8位 crypto 随机,
// 落库前查重重试;保留本地包装只为兼容 _internals 单测口径
const makeOrderNo = (nowMs, rand) => makeBizNo('AC', nowMs, rand)

async function handlePublishOrder(event) {
  const start = Date.now()
  const { OPENID } = cloud.getWXContext()
  const ctx = observability.resolveRequestContext(event)
  const { requestId, category, desc, photos = [], location, address, addressDetail = '', cityName, expectDate, slotKey, phone, contactName } = event

  const requestFingerprint = makeRequestFingerprint({
    category, desc, photos, location, address, addressDetail, cityName, expectDate, slotKey, phone, contactName
  })
  // 新客户端总会传 requestId;无字段旧直调每次生成随机兼容键,不提供重试幂等保障。
  // 显式空串仍按缺失拒绝,显式字符串先 trim 再参与哈希与存储。
  const normalizedRequestId = requestId === undefined
    ? makeLegacyRequestId()
    : normalizeRequestId(requestId)
  const legacyRequest = requestId === undefined
  if (typeof normalizedRequestId !== 'string' || !normalizedRequestId) return bad('请求标识缺失,请返回重试')
  if (!legacyRequest && !REQUEST_ID_PATTERN.test(normalizedRequestId)) return bad('请求标识格式不合法,请重试')
  // 随机 legacy 键无法证明客户端照片属于哪个请求命名空间,旧调用带照片必须拒绝且不清理。
  if (legacyRequest && photos.length) return bad('旧客户端暂不支持带照片发单,请升级后重试')
  const orderId = makeOrderId(OPENID, normalizedRequestId)

  // 必须在限频、照片清理和其他校验之前命中:云函数成功但响应超时后,
  // 重试不能因后置闸门变化而误删原单照片或返回失败。
  const existed = await getOrder(orderId)
  if (existed) {
    if (existed.userOpenid !== OPENID || (existed.requestId && existed.requestId !== normalizedRequestId)) {
      return bad('请求标识冲突,请返回重试')
    }
    const existingFingerprint = existed.requestFingerprint || makeStoredOrderFingerprint(existed)
    if (existingFingerprint !== requestFingerprint) {
      return bad('请求标识已用于其他内容,请重新提交')
    }
    const sideEffects = await ensureSideEffects(existed)
    if (existed.moderationState === moderation.MODERATION_STATE.RISKY ||
        sideEffects.moderationResult &&
        (sideEffects.moderationResult.textResult.status === moderation.JOB_STATUS.RISKY ||
          sideEffects.moderationResult.aggregate.state === moderation.MODERATION_STATE.RISKY)) {
      return bad('内容含违规信息,请修改后重试')
    }
    return { ok: true, orderId, orderNo: existed.orderNo, duplicated: true }
  }

  if (!CATEGORY_KEYS.includes(category)) return bad('请选择服务类型')
  if (!desc || desc.trim().length < 5) return bad('请描述一下故障情况(至少5个字)')
  if (desc.length > 500) return bad('描述太长了')
  // 坐标校验:云函数是最终信任边界,直调伪造的字符串/NaN/越界值不能等到
  // Geo.Point 抛异常才暴露;纬度 0 是合法值,不能用真值判断
  if (!location ||
      !Number.isFinite(location.latitude) || !Number.isFinite(location.longitude) ||
      Math.abs(location.latitude) > 90 || Math.abs(location.longitude) > 180) {
    return bad('请选择上门地址')
  }
  if (!cityName) return bad('地址无法识别城市,请重新选择')
  // 匹配键与展示名分离:"青岛市"/"青岛"归一到同一个 cityKey,池/通知/抢单按键匹配
  const cityKey = normalizeCity(cityName)
  if (!cityKey) return bad('地址无法识别城市,请重新选择')
  // 结构化时间校验:必须是白名单时段、未过期;上门日期按北京时间日历日放宽到今天+30整天
  const slot = SLOTS[slotKey]
  if (!slot || !/^\d{4}-\d{2}-\d{2}$/.test(expectDate || '')) return bad('请选择期望上门时间')
  const [ey, em, ed] = expectDate.split('-').map(Number)
  // Date.UTC 会把 2月31日 归一化成 3月2日而不是报错:反向核对年月日,拒掉不存在的日期,
  // 否则展示文本/expectEnd 过滤和用户所选日期会互相矛盾
  const probe = new Date(Date.UTC(ey, em - 1, ed))
  if (probe.getUTCFullYear() !== ey || probe.getUTCMonth() !== em - 1 || probe.getUTCDate() !== ed) {
    return bad('日期不合法')
  }
  const slotEndMs = Date.UTC(ey, em - 1, ed, slot.end - 8)
  const nowMs = Date.now()
  if (slotEndMs <= nowMs) return bad('期望时间已过,请重新选择')
  const dateOffsetDays = (Date.UTC(ey, em - 1, ed) - businessDateKey(nowMs)) / DAY_MS
  if (dateOffsetDays > 30) return bad('最多可预约30天内的时间')
  const expectTime = `${expectDate} ${slot.label}`

  if (!/^1[3-9]\d{9}$/.test(phone)) return bad('请填写正确的手机号')
  if (photos.length > 6) return bad('照片最多6张')
  // 照片归属与类型校验:必须是本人命名空间下上传的图片文件
  const photoNamespace = `/orders/${OPENID}/${normalizedRequestId}/`
  for (const fid of photos) {
    if (typeof fid !== 'string' || !isRequestPhotoPath(fid, photoNamespace) || !/\.(jpg|jpeg|png)$/i.test(fid)) {
      return bad('照片校验失败,请重新上传')
    }
  }

  // 照片归属已验证为本人所有;此后再拒单就删掉本次上传,避免孤儿文件堆积
  async function badAndClean(msg) {
    if (photos.length) await cloud.deleteFile({ fileList: photos }).catch(e => log.error('badAndClean deleteFile failed', { openid: OPENID }, e))
    return bad(msg)
  }

  // 真实类型与大小校验:扩展名可伪造,按文件魔数核验
  if (photos.length) {
    const imgErr = await verifyImages(photos)
    if (imgErr) return badAndClean(imgErr)
  }

  // 限频防刷:同一用户1小时内最多发3单
  const recent = await db.collection('orders').where({
    userOpenid: OPENID,
    publishedAt: _.gt(new Date(Date.now() - 3600 * 1000))
  }).count()
  if (recent.total >= 3) return badAndClean('发单太频繁,请1小时后再试')

  // 手机号回填到用户档案,下次发单免填
  await db.collection('users').where({ openid: OPENID })
    .update({ data: { phone, contactName: contactName || '' } })

  // 通知目标与订单一起固定,否则重试期间轮转游标变化会向另一批师傅发通知。
  const notificationPlan = await makeNotificationPlan(cityKey)

  // 单号落库前查重:撞候选换新,连续撞满明确失败而不是静默重复
  const orderNo = await nextBizNo('AC', async no =>
    (await db.collection('orders').where({ orderNo: no }).count()).total > 0)
  if (!orderNo) return badAndClean('单号生成失败,请重新提交')

  const order = {
    _id: orderId,
    orderNo,
    userOpenid: OPENID,
    userPhone: phone,
    userName: contactName || '',
    category,
    categoryName: CATEGORY_NAMES[category],
    desc: desc.trim(),
    photos,
    location: db.Geo.Point(location.longitude, location.latitude),
    address,               // 小区/POI级,抢单前对师傅可见
    addressDetail, // 门牌号等,仅订单双方可见
    cityName,
    cityKey, // 匹配键:池/通知/抢单按此匹配,cityName 只作展示
    expectTime,                       // 展示用文本
    expectDate,                       // 结构化:日期
    expectSlot: slotKey,              // 结构化:时段
    expectEnd: new Date(slotEndMs),   // 结构化:时段截止,订单池/抢单据此过滤过期需求
    status: STATUS.PUBLISHED,
    // 业务 status 与审核目标状态完全分离；公开查询只接受当前版本 approved。
    moderationState: moderation.MODERATION_STATE.PENDING,
    moderationVersion: 1,
    moderationApprovedVersion: null,
    moderationJobIds: [],
    moderationUpdatedAt: db.serverDate(),
    masterOpenid: '',
    reviewed: false,
    publishedAt: db.serverDate()
  }
  // 内部幂等/副作用 bookkeeping 不进入 getOrders 的公开订单形状,但与订单原子同写。
  Object.assign(order, {
    requestId: normalizedRequestId,
    ...(ctx.correlationId ? { correlationId: ctx.correlationId } : {}),
    requestFingerprint,
    notificationPlanState: notificationPlan.state,
    notificationPlanError: notificationPlan.error || '',
    notificationTemplateId: notificationPlan.templateId,
    notificationTargets: notificationPlan.targets,
    notificationStates: makeNotificationStates(notificationPlan.targets)
  })
  let saved = null
  try {
    await db.collection('orders').add({ data: order })
    saved = order
  } catch (e) {
    // _id 冲突 = 并发方已经落库;核对归属后继续补齐其尚未完成的副作用。
    let dup
    try {
      dup = await getOrder(orderId)
    } catch (readError) {
      // add 抛错后无法证明写入没有发生;二次读取也失败时绝不能删除可能已被订单引用的照片。
      log.error('order write outcome unknown; follow-up read failed', { orderId, openid: OPENID }, readError)
      return { ok: false, msg: '发布状态未知,请重试', unknown: true }
    }
    if (!dup) {
      // add 结果未知且读后不见不等于未落库;保留照片,同 requestId 的下一次调用负责收敛。
      log.error('order write outcome unknown; order not visible after add failure', { orderId, openid: OPENID }, e)
      return { ok: false, msg: '发布状态未知,请重试', unknown: true }
    }
    if (dup.userOpenid !== OPENID || (dup.requestId && dup.requestId !== normalizedRequestId)) {
      return bad('请求标识冲突,请返回重试')
    }
    if ((dup.requestFingerprint || makeStoredOrderFingerprint(dup)) !== requestFingerprint) {
      return bad('请求标识已用于其他内容,请重新提交')
    }
    saved = dup
  }

  log.info('order published', observability.withIds(ctx, {
    orderId, orderNo: saved.orderNo, openid: OPENID, photoCount: saved.photos.length, ms: Date.now() - start
  }))
  const sideEffects = await ensureSideEffects(saved)

  // 明确违规仍给发布者可理解的拒绝；订单与确定性任务都保留，既保留
  // requestFingerprint/requestId 冲突证据，也让同键重试稳定返回同一拒绝。
  if (saved === order && sideEffects.moderationResult &&
      (sideEffects.moderationResult.textResult.status === moderation.JOB_STATUS.RISKY ||
        sideEffects.moderationResult.aggregate.state === moderation.MODERATION_STATE.RISKY)) {
    return bad('内容含违规信息,请修改后重试')
  }

  return {
    ok: true,
    orderId,
    orderNo: saved.orderNo,
    ...(saved === order ? {} : { duplicated: true })
  }
}

exports.main = async (event) => {
  const ctx = observability.resolveRequestContext(event)
  return observability.attachIds(await handlePublishOrder(event), ctx)
}

// 仅供离线单测使用( 时区回归),云端运行不受影响
exports._internals = { makeOrderNo, makeOrderId, makeMediaCheckId, makeNotifyKey, makeRequestFingerprint, makeStoredOrderFingerprint }
