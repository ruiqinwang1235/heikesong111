// 师傅入驻申请:新申请或被驳回后重新提交
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

const { CATEGORY_KEYS, QUAL_TYPE, normalizeCity } = require('./biz')
const verifyImages = require('./mediaFile')(cloud)
const deleteFilesStrict = require('./storage')(cloud)
const log = require('./logger')('applyMaster')
const moderation = require('./moderation')

function bad(msg) { return { ok: false, msg } }

async function supersedeJobs(ids) {
  const jobIds = Array.isArray(ids) ? ids.filter(Boolean) : []
  if (!jobIds.length) return
  await db.collection('moderation_jobs').where({
    _id: db.command.in(jobIds),
    status: db.command.in([
      moderation.JOB_STATUS.QUEUED,
      moderation.JOB_STATUS.SUBMITTING,
      moderation.JOB_STATUS.PENDING_CALLBACK
    ])
  }).update({ data: { status: moderation.JOB_STATUS.SUPERSEDED, lease: null, nextRetryAt: null, updatedAt: db.serverDate() } })
}

async function submitTargetJobs(targetType, targetId, jobs, content) {
  const textJob = jobs.find(job => job.kind === 'text')
  let textResult = { status: textJob && textJob.status }
  if (textJob && textJob.status === moderation.JOB_STATUS.QUEUED) {
    textResult = await moderation.submitModerationJob({ cloud, db, job: textJob, content, owner: 'applyMaster', log })
  }
  if (textResult.status === moderation.JOB_STATUS.PASS) {
    const target = await moderation.getTarget(db, targetType, targetId)
    const mediaJobs = []
    for (const id of (target && target.qualificationModerationJobIds) || (target && target.avatarModerationJobIds) || []) {
      const result = await db.collection('moderation_jobs').where({ _id: id }).limit(1).get()
      if (result.data[0] && result.data[0].kind === 'media' && result.data[0].status === moderation.JOB_STATUS.QUEUED) mediaJobs.push(result.data[0])
    }
    await Promise.all(mediaJobs.map(job => moderation.submitModerationJob({ cloud, db, job, owner: 'applyMaster', log })))
  }
  const current = await moderation.getTarget(db, targetType, targetId)
  const version = current && (targetType === moderation.TARGET_TYPE.MASTER_AVATAR
    ? current.avatarModerationVersion : current.qualificationModerationVersion)
  return {
    textResult,
    aggregate: await moderation.recomputeTarget(db, targetType, targetId, version, log)
  }
}

function qualificationFingerprint(value) {
  return moderation.digest({
    realName: String(value.realName || '').trim(),
    phone: String(value.phone || ''),
    serviceCity: String(value.serviceCity || '').trim(),
    cityKey: value.cityKey || '',
    categories: Array.isArray(value.categories) ? value.categories : [],
    intro: String(value.intro || '').trim(),
    companyName: String(value.companyName || '').trim(),
    qualPhotos: Array.isArray(value.qualPhotos) ? value.qualPhotos : [],
    qualTypes: Array.isArray(value.qualTypes) ? value.qualTypes : []
  }, 64)
}

async function deleteUnreferencedQualificationFiles(files, existing) {
  const candidates = Array.isArray(files) ? [...new Set(files.filter(Boolean))] : []
  if (!candidates.length) return { deleted: 0, skipped: 0 }
  let masters
  try {
    masters = (await db.collection('masters').limit(1000).get()).data
  } catch (e) {
    log.error('qualification cleanup reference scan failed', { stage: 'qualification_cleanup' }, e)
    return { deleted: 0, skipped: candidates.length, unknown: true }
  }
  const referenced = new Set()
  for (const master of [existing, ...masters]) {
    for (const field of ['qualPhotos', 'orphanQualPhotos']) {
      for (const fileID of (master && Array.isArray(master[field]) ? master[field] : [])) referenced.add(fileID)
    }
    for (const field of ['avatarPhoto', 'avatarApprovedPhoto']) {
      if (master && master[field]) referenced.add(master[field])
    }
  }
  const safe = candidates.filter(fileID => !referenced.has(fileID))
  if (!safe.length) return { deleted: 0, skipped: candidates.length }
  try {
    await deleteFilesStrict(safe)
    return { deleted: safe.length, skipped: candidates.length - safe.length }
  } catch (e) {
    log.error('unreferenced qualification cleanup failed', { stage: 'qualification_cleanup' }, e)
    return { deleted: 0, skipped: candidates.length, unknown: true }
  }
}

async function resumeAvatarModeration(master, avatarPhoto) {
  const version = master.avatarModerationVersion
  const prepared = await moderation.ensureTargetJobs(db, {
    targetType: moderation.TARGET_TYPE.MASTER_AVATAR,
    targetId: master._id,
    targetVersion: version,
    includeText: false,
    photos: [avatarPhoto],
    legacyType: 'masterAvatar'
  })
  const job = prepared.jobs[0]
  if (job && job.status === moderation.JOB_STATUS.QUEUED) {
    await moderation.submitModerationJob({ cloud, db, job, owner: 'applyMaster', log })
  }
  const current = await moderation.getTarget(db, moderation.TARGET_TYPE.MASTER_AVATAR, master._id)
  if (current && current.avatarModerationState === moderation.MODERATION_STATE.RISKY) {
    return bad('头像内容未通过审核,请更换后重试')
  }
  let avatarUrl = ''
  try {
    const { fileList } = await cloud.getTempFileURL({ fileList: [avatarPhoto] })
    avatarUrl = (fileList[0] && fileList[0].tempFileURL) || ''
  } catch (e) {}
  return {
    ok: true,
    avatarUrl,
    pending: !(current && current.avatarModerationState === moderation.MODERATION_STATE.APPROVED),
    msg: current && current.avatarModerationState === moderation.MODERATION_STATE.APPROVED
      ? undefined : '头像已受理,审核通过后公开'
  }
}

// 展示头像(选填):入驻通过后随时补传/更换,对买家公开展示在商品卖家卡与"我的"页。
// 与资质照片性质不同——公开照片,走与商品照片同口径的送检与违规摘除(type masterAvatar)
async function updateAvatar(event, OPENID) {
  const { avatarPhoto } = event
  if (typeof avatarPhoto !== 'string' || !avatarPhoto.includes(`/avatars/${OPENID}/`) || !/\.(jpg|jpeg|png)$/i.test(avatarPhoto)) {
    return bad('头像校验失败,请重新上传')
  }
  const master = (await db.collection('masters').where({ openid: OPENID }).get()).data[0]
  if (!master || master.status !== 'approved') return bad('仅认证师傅可设置展示头像')
  if (master.avatarPhoto === avatarPhoto && Number.isInteger(master.avatarModerationVersion) &&
      master.avatarModerationVersion > 0) {
    return resumeAvatarModeration(master, avatarPhoto)
  }
  // 魔数/大小校验不通过即删文件拒绝( 同口径,避免孤儿堆积)
  const imgErr = await verifyImages([avatarPhoto])
  if (imgErr) {
    await cloud.deleteFile({ fileList: [avatarPhoto] }).catch(e => log.error('clean rejected avatar failed', { stage: 'avatar_cleanup' }, e))
    return bad(imgErr)
  }

  // 新头像创建独立版本；只有最后一个已通过版本可公开，旧 callback 不能覆盖新版本。
  const oldIsApproved = moderation.isPublicAvatarApproved(master)
  const oldApprovedPhoto = oldIsApproved ? master.avatarApprovedPhoto : ''
  const oldApprovedVersion = oldIsApproved ? master.avatarApprovedVersion : null
  const nextVersion = (Number.isInteger(master.avatarModerationVersion) ? master.avatarModerationVersion : 0) + 1
  await supersedeJobs(master.avatarModerationJobIds)
  await db.collection('masters').where({ _id: master._id, openid: OPENID }).update({ data: {
    avatarPhoto,
    avatarModerationVersion: nextVersion,
    avatarModerationState: moderation.MODERATION_STATE.PENDING,
    avatarModerationApprovedVersion: null,
    avatarApprovedVersion: oldApprovedVersion,
    avatarApprovedPhoto: oldApprovedPhoto,
    avatarModerationJobIds: [],
    avatarModerationReason: '',
    moderationUpdatedAt: db.serverDate()
  } })

  // 任务先落库，再获取临时 URL/调用微信；提交前异常保留新头像 pending。
  let avatarUrl = ''
  const prepared = await moderation.ensureTargetJobs(db, {
    targetType: moderation.TARGET_TYPE.MASTER_AVATAR,
    targetId: master._id,
    targetVersion: nextVersion,
    includeText: false,
    photos: [avatarPhoto],
    legacyType: 'masterAvatar'
  }).catch(e => {
    log.error('avatar moderation task create failed', { stage: 'avatar_task_create' }, e)
    return null
  })
  if (prepared) {
    const job = prepared.jobs[0]
    if (job && job.status === moderation.JOB_STATUS.QUEUED) {
      await moderation.submitModerationJob({ cloud, db, job, owner: 'applyMaster', log })
    }
    const current = await moderation.getTarget(db, moderation.TARGET_TYPE.MASTER_AVATAR, master._id)
    try {
      const { fileList } = await cloud.getTempFileURL({ fileList: [avatarPhoto] })
      avatarUrl = (fileList[0] && fileList[0].tempFileURL) || ''
    } catch (e) { /* the task already recorded the result; do not expose a fileID */ }
    if (current && current.avatarModerationState === moderation.MODERATION_STATE.RISKY) {
      return bad('头像内容未通过审核,请更换后重试')
    }
  }

  return { ok: true, avatarUrl }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  // 师傅自服务动作(不进入驻申请主流程)
  if (event.action === 'updateAvatar') return updateAvatar(event, OPENID)
  const {
    realName, phone, serviceCity, categories = [], intro = '', companyName = '',
    idCardFront = '', idCardBack = '', certPhotos = [], bizLicensePhoto = ''
  } = event

  if (!realName || realName.trim().length < 2) return bad('请填写真实姓名')
  if (!/^1[3-9]\d{9}$/.test(phone)) return bad('请填写正确的手机号')
  if (!serviceCity) return bad('请填写服务城市')
  // 匹配键校验:手填"青岛"与订单侧"青岛市"归一到同一个 cityKey;
  // 归一后过短的输入(如只填"市"或单字)明确拒绝,不静默保存——否则师傅会永久看不到订单
  const cityKey = normalizeCity(serviceCity)
  if (cityKey.length < 2 || cityKey.length > 15) return bad('服务城市无法识别,请填写所在城市名,如"青岛"')
  // 品类白名单校验:直调云函数也无法写入未定义品类
  const cats = [...new Set(categories)]
  if (!cats.length || cats.some(c => !CATEGORY_KEYS.includes(c))) return bad('服务能力选择不合法')
  if (typeof companyName !== 'string' || companyName.trim().length > 30) return bad('门店/企业名称最多30字')

  // 资质材料:分槽位收集,落库为扁平 qualPhotos + 平行 qualTypes 标注(审核端按标签分组展示)
  // 删除/送检/归属校验等既有机制都只认扁平数组,不感知类型
  // 身份证两面硬性必传(:上线前无老客户端,不留不分类的兼容入口,直调也绕不开实名材料)
  if (typeof idCardFront !== 'string' || !idCardFront) return bad('请上传身份证人像面照片')
  if (typeof idCardBack !== 'string' || !idCardBack) return bad('请上传身份证国徽面照片')
  if (bizLicensePhoto && typeof bizLicensePhoto !== 'string') return bad('营业执照照片不合法')
  const certs = (Array.isArray(certPhotos) ? certPhotos : []).filter(p => typeof p === 'string' && p)
  if (certs.length > 3) return bad('资质证书最多3张')
  const qualPhotos = [idCardFront, idCardBack, ...certs]
  const qualTypes = [QUAL_TYPE.ID_FRONT, QUAL_TYPE.ID_BACK, ...certs.map(() => QUAL_TYPE.CERT)]
  if (bizLicensePhoto) {
    qualPhotos.push(bizLicensePhoto)
    qualTypes.push(QUAL_TYPE.BIZ_LICENSE)
  }
  if (qualPhotos.length > 6) return bad('照片最多6张')
  if (new Set(qualPhotos).size !== qualPhotos.length) return bad('存在重复照片,请检查后重新上传')
  // 照片归属与类型校验
  for (const fid of qualPhotos) {
    if (typeof fid !== 'string' || !fid.includes(`/quals/${OPENID}/`) || !/\.(jpg|jpeg|png)$/i.test(fid)) {
      return bad('资质照片校验失败,请重新上传')
    }
  }
  // 照片归属已验证为本人所有;此后再拒绝就删掉本次上传,避免孤儿文件堆积
  async function badAndClean(msg) {
    await cloud.deleteFile({ fileList: qualPhotos }).catch(e => log.error('clean qualPhotos failed', { stage: 'qualification_cleanup' }, e))
    return bad(msg)
  }
  // 真实类型与大小校验:扩展名可伪造,按文件魔数核验
  const imgErr = await verifyImages(qualPhotos)
  if (imgErr) return badAndClean(imgErr)

  const existing = (await db.collection('masters').where({ openid: OPENID }).get()).data[0]
  if (existing && existing.status === 'pending') return badAndClean('已提交过申请,请等待审核')
  if (existing && existing.status === 'approved') return badAndClean('您已是平台师傅,无需重复申请')
  const qualificationVersion = existing && Number.isInteger(existing.qualificationModerationVersion)
    ? existing.qualificationModerationVersion + 1 : 1

  const data = {
    openid: OPENID,
    realName: realName.trim(),
    phone,
    serviceCity: serviceCity.trim(),
    cityKey,               // 匹配键:池/通知/抢单按此匹配,serviceCity 只作展示
    categories: cats,
    intro: intro.trim(),
    companyName: companyName.trim(),
    qualPhotos,
    qualTypes,
    status: 'pending',
    rejectReason: '',
    qualRisk: false,
    qualificationModerationState: moderation.MODERATION_STATE.PENDING,
    qualificationModerationVersion: qualificationVersion,
    qualificationModerationApprovedVersion: null,
    qualificationModerationJobIds: [],
    moderationUpdatedAt: db.serverDate(),
    memberExpireAt: null,
    stats: { done: 0, reviewCount: 0, totalStars: 0, cancelled: 0 },
    appliedAt: db.serverDate()
  }

  let masterId
  if (existing) {
    // 旧资料替换顺序:先把新资料落库、旧文件记入待清理线索,落库成功后才删旧文件。
    // 反过来(先删后写)会出现"旧文件已删、写库失败"的窗口:档案里的 qualPhotos 指向
    // 已不可恢复的文件,新资料也没挂上。防误删:新资料引用的 fileID 绝不进清理清单
    const toClean = [...new Set([...(existing.orphanQualPhotos || []), ...(existing.qualPhotos || [])])]
      .filter(f => !qualPhotos.includes(f))
    data.orphanQualPhotos = toClean

    // 作废未完成的旧检测,避免旧回调把旧图结果打到新资料上
    await supersedeJobs(existing.qualificationModerationJobIds)
    await db.collection('media_checks').where({ targetId: existing._id, status: db.command.in(['pending', 'processing']) })
      .update({ data: { status: 'superseded' } }).catch(e => log.error('supersede media_checks failed', { stage: 'qualification_checks' }, e))

    // 被驳回后重新申请:保留会员/统计字段,覆盖资料
    delete data.memberExpireAt
    delete data.stats
    await db.collection('masters').doc(existing._id).update({ data })
    masterId = existing._id

    // 新资料已在档,现在才清旧文件;删失败保留 orphanQualPhotos 线索,下次重新申请/人工重试收敛,
    // 上传登记清理也把该字段视为已引用,不会误删
    if (toClean.length) {
      try {
        await deleteFilesStrict(toClean)
        await db.collection('masters').doc(existing._id).update({ data: { orphanQualPhotos: [] } })
          .catch(e => log.error('clear orphanQualPhotos failed(文件已删,重试按"不存在=成功"收敛)', { stage: 'qualification_cleanup' }, e))
      } catch (e) {
        log.error('clean old qualPhotos failed, kept in orphanQualPhotos', { stage: 'qualification_cleanup' }, e)
      }
    }
  } else {
    // openid 作文档ID,并发提交幂等
    await db.collection('masters').doc(OPENID).set({ data })
    masterId = OPENID
  }

 // 资质照片异步送检(scene 1=资料),违规由 mediaCheckCallback 标记 qualRisk 供审核参考
  // 任务先落库，再获取临时 URL/调用微信；管理员批准前缺字段或未聚合通过都拒绝。
  const prepared = await moderation.ensureTargetJobs(db, {
    targetType: moderation.TARGET_TYPE.MASTER_QUALIFICATION,
    targetId: masterId,
    targetVersion: qualificationVersion,
    content: `${realName} ${serviceCity} ${companyName} ${intro}`,
    textFields: 'realName,serviceCity,companyName,intro',
    photos: qualPhotos,
    legacyType: 'master'
  }).catch(e => {
    log.error('qualification moderation task create failed', { stage: 'qualification_task_create' }, e)
    return null
  })
  if (prepared) {
    const result = await submitTargetJobs(
      moderation.TARGET_TYPE.MASTER_QUALIFICATION,
      masterId,
      prepared.jobs,
      `${realName} ${serviceCity} ${companyName} ${intro}`
    )
    if (result.textResult.status === moderation.JOB_STATUS.RISKY) {
      await db.collection('masters').where({ _id: masterId, qualificationModerationVersion: qualificationVersion })
        .update({ data: { qualificationModerationState: moderation.MODERATION_STATE.RISKY, qualRisk: true, rejectReason: '资质内容未通过内容审核', moderationUpdatedAt: db.serverDate() } })
      return bad('资质内容含违规信息,请修改后重试')
    }
  }

  return { ok: true }
}
