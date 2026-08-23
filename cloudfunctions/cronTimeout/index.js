// 定时器(每小时):48小时无人接单/期望时段已过自动关闭;完成后72小时用户未确认自动确认
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

const { STATUS } = require('./biz')
const { ORDER_USER_CLEAR_FIELDS } = require('./deletionMatrix')
const { runDeletionPhase } = require('./deletionWorker')
const invariant = require('./invariant')
const deleteFilesStrict = require('./storage')(cloud)
const log = require('./logger')('cronTimeout')

async function startDbTransaction() {
  if (typeof db.startTransaction !== 'function') throw new Error('database transaction unavailable')
  const tx = await db.startTransaction()
  if (!tx || typeof tx.collection !== 'function' || typeof tx.commit !== 'function' || typeof tx.rollback !== 'function') {
    throw new Error('database transaction API incomplete')
  }
  return tx
}

async function rollbackQuietly(tx, fields) {
  if (!tx) return
  try { await tx.rollback() } catch (e) { log.error('dispute hold rollback failed', fields || {}, e) }
}

const DISPUTE_HOLD_PAGE_SIZE = 100

async function readDisputeHoldCursors() {
  // 游标读失败不能静默回到头部,否则固定头部数据会让后续记录永久饥饿;
  // 让调用方记录本轮失败并在下轮重试读取上一次已持久化的游标。
  const rows = (await db.collection('cron_logs').orderBy('startedAt', 'desc').limit(100).get()).data
  const latest = rows.filter(row => row.disputeHoldCursorReadFailed !== true).reduce((best, row) => {
    if (!best) return row
    const bestAt = new Date(best.startedAt || 0).getTime()
    const rowAt = new Date(row.startedAt || 0).getTime()
    return rowAt >= bestAt ? row : best
  }, null)
  const saved = latest && latest.disputeHoldCursors
  return {
    held: saved && saved.held ? saved.held : null,
    open: saved && saved.open ? saved.open : null,
    autoConfirm: saved && saved.autoConfirm ? saved.autoConfirm : null
  }
}

async function readCursorPage(collectionName, filter, cursor) {
  const page = async (withCursor) => {
    let query = db.collection(collectionName)
    if (withCursor) query = query.where({ _id: _.gt(cursor) })
    const raw = (await query.orderBy('_id', 'asc').limit(DISPUTE_HOLD_PAGE_SIZE).get()).data
    const data = raw.filter(row => Object.entries(filter).every(([key, value]) => row[key] === value))
    return { raw, data }
  }
  let pageData = await page(!!cursor)
  // 到达尾部后回到头部,而不是停在一个永久空页;每个周期最多处理一页,
  // 但游标会在有限步内轮转全部 key,不会被头部的 open/held 记录饿死。
  if (cursor && pageData.raw.length === 0) pageData = await page(false)
  const next = pageData.raw.length === DISPUTE_HOLD_PAGE_SIZE
    ? pageData.raw[pageData.raw.length - 1]._id : null
  return { data: pageData.data, next }
}

async function getOptionalDoc(collection, id) {
  // 空数组才代表不存在;权限、网络、索引等其他数据库错误保持抛出,
  // 由 reconcileOneDisputeHold 记录并让游标在后续周期重试。
  const result = await collection.where({ _id: id }).limit(1).get()
  return result.data[0] || null
}

// 投诉与冻结是跨集合不变量:有 open 订单投诉 => hold=true;没有 open 投诉
// => hold 最终应为 false。每个候选订单用事务重新读取并修复,避免 count 之后
// 直接 update 把并发新投诉刚建立的冻结清掉。clearOrphans=false 的前置扫描
// 只补 open 投诉缺失的 hold,把 pending_confirm 的残留冻结留给本轮旧逻辑清除,
// 从而保持“清除后下一轮再自动确认”的安全间隔。
async function reconcileOneDisputeHold(orderId, clearOrphans) {
  let tx
  let committed = false
  try {
    tx = await startDbTransaction()
    const order = await getOptionalDoc(tx.collection('orders'), orderId)
    if (!order) {
      await rollbackQuietly(tx, { orderId })
      return { changed: false, skipped: true }
    }
    const open = (await tx.collection('complaints').where({ orderId, status: 'open' }).count()).total
    const shouldHold = open > 0
    if (!shouldHold && !clearOrphans) {
      await rollbackQuietly(tx, { orderId })
      return { changed: false, hold: order.disputeHold === true }
    }
    if ((order.disputeHold === true) !== shouldHold) {
      const upd = await tx.collection('orders').doc(orderId).update({
        data: invariant.holdWrite(shouldHold, db)
      })
      if (upd.stats.updated !== 1) throw new Error('disputeHold changed concurrently')
      await tx.commit()
      committed = true
      return { changed: true, hold: shouldHold }
    }
    await tx.commit()
    committed = true
    return { changed: false, hold: shouldHold }
  } catch (e) {
    if (!committed) await rollbackQuietly(tx, { orderId })
    log.error('dispute hold reconcile failed, will retry', { orderId }, e)
    return { changed: false, failed: true }
  }
}

async function reconcileDisputeHolds(clearOrphans, result, cursors, scanOpen = true) {
  const ids = new Set()
  if (clearOrphans) {
    try {
      const page = await readCursorPage('orders', { disputeHold: true }, cursors.held)
      cursors.held = page.next
      for (const o of page.data) ids.add(o._id)
    } catch (e) {
      log.error('dispute hold held-page scan failed, will retry', {}, e)
      result.disputeHoldRepairFailed++
    }
  }
  if (scanOpen) {
    try {
      const page = await readCursorPage('complaints', { status: 'open' }, cursors.open)
      cursors.open = page.next
      for (const c of page.data) if (c.orderId) ids.add(c.orderId)
    } catch (e) {
      log.error('dispute hold open-page scan failed, will retry', {}, e)
      result.disputeHoldRepairFailed++
    }
  }

  for (const orderId of ids) {
    const repaired = await reconcileOneDisputeHold(orderId, clearOrphans)
    if (repaired.failed) result.disputeHoldRepairFailed++
    else if (repaired.changed && repaired.hold) result.disputeHoldsSet++
    else if (repaired.changed && repaired.hold === false) result.disputeHoldsCleared++
  }
  result.disputeHoldCursors = cursors
}

exports.main = async () => {
  // timer/worker invocation has no user identity.拒绝带 OPENID 的小程序客户端
  // 请求,并在任何业务查询/写入前退出;这只是应用层来源闸,不能替代云端 ACL
  // 与 trigger 配置。
  const context = cloud.getWXContext() || {}
  if (context.OPENID) return { ok: false, sourceRejected: true, msg: '仅允许定时任务调用' }

  const now = Date.now()
  const result = {
    closed: 0, expectClosed: 0,
    autoConfirmed: 0, autoConfirmHeld: 0, autoConfirmFailed: 0,
    disputeHoldsSet: 0, disputeHoldsCleared: 0, disputeHoldRepairFailed: 0,
    disputeHoldCursors: { held: null, open: null, autoConfirm: null },
    disputeHoldCursorReadFailed: false,
    statsCredited: 0, statsFailed: 0, statsFailedIds: [],
    reviewStatsCredited: 0, reviewStatsFailed: 0,
    privacyCleaned: 0, mediaCleanupRetried: 0, mediaApplyRetried: 0,
    uploadLogsResolved: 0, uploadOrphansCleaned: 0,
    deletionTicketsClaimed: 0, deletionBatches: 0, deletionExecuted: 0,
    deletionBlocked: 0, deletionRetry: 0, deletionPhaseFailed: 0,
    privacyCursor: null, error: ''
  }

  let disputeHoldCursors = { held: null, open: null, autoConfirm: null }
  let disputeHoldCursorReadFailed = false
  try {
    disputeHoldCursors = await readDisputeHoldCursors()
  } catch (e) {
    disputeHoldCursorReadFailed = true
    result.disputeHoldRepairFailed++
    result.disputeHoldCursorReadFailed = true
    log.error('dispute hold cursor read failed, will retry next run', {}, e)
  }
  result.disputeHoldCursors = disputeHoldCursors

  try {
    // 1) 超时未接单 -> 自动关闭
    const expiredPublish = await db.collection('orders').where({
      status: STATUS.PUBLISHED,
      publishedAt: _.lt(new Date(now - 48 * 3600 * 1000))
    }).update({
      data: {
        status: STATUS.CANCELLED,
        cancelBy: 'system',
        cancelReason: '48小时内无师傅接单,已自动关闭,可重新发布',
        cancelledAt: db.serverDate()
      }
    })
    result.closed = expiredPublish.stats.updated

    // 1b) 期望上门时段已过 -> 自动关闭
    //     订单池/抢单查询侧已按 expectEnd 过滤,这类单师傅侧不可见却在用户侧显示"待接单",
    //     不关就要白等到 48h;历史缺 expectEnd 字段的单不会命中,仍由 48h 分支兜底
    const expiredExpect = await db.collection('orders').where({
      status: STATUS.PUBLISHED,
      expectEnd: _.lt(new Date(now))
    }).update({
      data: {
        status: STATUS.CANCELLED,
        cancelBy: 'system',
        cancelReason: '期望上门时段已过,已自动关闭,可重新发布',
        cancelledAt: db.serverDate()
      }
    })
    result.expectClosed = expiredExpect.stats.updated

    // 2) 师傅标记完成后用户超时未确认 -> 自动确认
    // 单单隔离:一单出错只记数,不中断其他订单和后续清理阶段
    // 投诉冻结:有未结投诉的单不自动确认;disputeHold 进翻转的原子条件,
    //    堵住"查完投诉数之后、状态翻转之前"新投诉入场的竞态(complain 先打标记再建投诉)
    try {
      if (disputeHoldCursorReadFailed) {
        // 没有可靠游标时连自动确认也跳过,避免本轮读不到投诉候选却把订单
        // 翻成 completed;下一轮成功读游标后同一订单仍会被安全处理。
        result.autoConfirmFailed++
      } else {
        // 先把所有状态的 open 投诉补上冻结,再取 pending_confirm 快照。残留 hold
        // 不在这里清,保证清除与自动确认至少隔一个 cron 周期。
        await reconcileDisputeHolds(false, result, disputeHoldCursors)

        // 不在数据库查询上用 status+finishedAt 的固定前100条:长期被投诉冻结的
        // 头部订单会永久占住窗口。纯 _id 游标先扫描所有 pending_confirm 记录,
        // 再在应用层按时间筛选,游标因此会继续越过 held/recent 候选。
        const stalePage = await readCursorPage(
          'orders', { status: STATUS.PENDING_CONFIRM }, disputeHoldCursors.autoConfirm
        )
        disputeHoldCursors.autoConfirm = stalePage.next
        const stale = stalePage.data.filter(o => {
          const finishedAt = new Date(o.finishedAt).getTime()
          return !isNaN(finishedAt) && finishedAt < now - 72 * 3600 * 1000
        })

        for (const o of stale) {
          try {
            const openComplaints = (await db.collection('complaints')
              .where({ orderId: o._id, status: 'open' }).count()).total
            if (openComplaints > 0) { result.autoConfirmHeld++; continue }
            if (o.disputeHold) {
              // 投诉已关闭(或历史失败留下)的残留标记:本轮只清标记不翻转,下一轮再确认。
              // 清除本身也走事务,避免 count 后新投诉入场却被旧 cron 清掉。
              await reconcileOneDisputeHold(o._id, true)
              result.autoConfirmHeld++
              continue
            }
            const res = await db.collection('orders').where({
              _id: o._id, status: STATUS.PENDING_CONFIRM, disputeHold: _.neq(true)
            }).update({
              data: { status: STATUS.COMPLETED, autoConfirmed: true, statsCredited: false, confirmedAt: db.serverDate() }
            })
            // 计实际翻转数,不用 stale.length(并发下会虚报,)
            if (res.stats.updated > 0) result.autoConfirmed++
          } catch (e) {
            result.autoConfirmFailed++
            log.error('auto confirm failed, continue next order', { orderId: o._id }, e)
          }
        }
      }
    } catch (e) {
      // 阶段查询失败也不拖垮后面的记账与清理阶段
      result.autoConfirmFailed++
      log.error('auto confirm phase failed', {}, e)
    }

    // 对非 pending_confirm 订单也做一次有界不变量补偿:管理端或历史失败造成
    // 的孤立 hold 不应永远挡住重新投诉/业务恢复;补偿失败保留下一轮线索。
    if (!disputeHoldCursorReadFailed) await reconcileDisputeHolds(true, result, disputeHoldCursors, false)

    // 2b) 师傅完成数补账:状态翻转与统计累计解耦——翻转只打 statsCredited:false,
    // 这里统一记账;手动确认与自动确认共用同一把认领锁,去掉 autoConfirmed
    //     过滤后上一轮记账失败的单都会被重新拾起,不再"状态已完成但永久漏计"
    try {
      const uncredited = (await db.collection('orders').where({
        status: STATUS.COMPLETED, statsCredited: false
      }).limit(100).get()).data

      for (const o of uncredited) {
        let claimed = false
        try {
          // 先原子认领再累计:重复执行/并发触发下只有一次认领成功,stats.done 不会重复加
          const claim = await db.collection('orders').where({ _id: o._id, statsCredited: false })
            .update({ data: { statsCredited: true } })
          if (claim.stats.updated === 0) continue
          claimed = true
          if (o.masterOpenid) {
            const upd = await db.collection('masters').where({ openid: o.masterOpenid })
              .update({ data: { 'stats.done': _.inc(1) } })
            // 师傅档案已不存在(注销等):记账落空但不重试,留日志可查
            if (upd.stats.updated === 0) log.warn('stats credit: master not found', { orderId: o._id, masterOpenid: o.masterOpenid })
          }
          result.statsCredited++
        } catch (e) {
          result.statsFailed++
          result.statsFailedIds.push(o._id)
          log.error('stats credit failed, will retry next run', { orderId: o._id, masterOpenid: o.masterOpenid }, e)
          if (claimed) {
            // 认领回滚,下一轮重试;回滚也失败则该单漏计,靠日志与 statsFailedIds 人工对账
            await db.collection('orders').doc(o._id).update({ data: { statsCredited: false } })
              .catch(e2 => log.error('stats credit rollback failed, needs manual reconcile', { orderId: o._id }, e2))
          }
        }
      }
    } catch (e) {
      result.statsFailed++
      log.error('stats credit phase failed', {}, e)
    }

    // 2c) 评价统计补账:评价已落库但统计累计失败(review.statsApplied 仍 false),
    //     认领后按评价存档星级补记;与 submitReview 的即时记账共用同一把认领锁,不会双计。
    //     历史评价缺 statsApplied 字段不命中等值查询,不会被误补
    try {
      const unapplied = (await db.collection('reviews').where({ statsApplied: false }).limit(100).get()).data
      for (const rv of unapplied) {
        let claimed = false
        try {
          const claim = await db.collection('reviews').where({ _id: rv._id, statsApplied: false })
            .update({ data: { statsApplied: true } })
          if (claim.stats.updated === 0) continue
          claimed = true
          const upd = await db.collection('masters').where({ openid: rv.masterOpenid }).update({
            data: { 'stats.reviewCount': _.inc(1), 'stats.totalStars': _.inc(rv.stars) }
          })
          if (upd.stats.updated === 0) log.warn('review stats credit: master not found', { reviewId: rv._id, masterOpenid: rv.masterOpenid })
          result.reviewStatsCredited++
        } catch (e) {
          result.reviewStatsFailed++
          log.error('review stats credit failed, will retry next run', { reviewId: rv._id }, e)
          if (claimed) {
            await db.collection('reviews').doc(rv._id).update({ data: { statsApplied: false } })
              .catch(e2 => log.error('review stats rollback failed, needs manual reconcile', { reviewId: rv._id }, e2))
          }
        }
      }
    } catch (e) {
      result.reviewStatsFailed++
      log.error('review stats credit phase failed', {}, e)
    }

    // 3) 隐私生命周期:完结满180天的订单,清除联系方式/称呼/门牌并删除照片
    // 保留期从订单【完结时刻】起算(与隐私文案口径一致,);发布时间必然早于
    //    完结时间,先用带索引的 publishedAt 粗筛,再逐单按终态时间精判
    //    有未处理投诉的订单跳过;privacyCleaned 标记防重,_.neq(true) 同时命中缺字段的历史订单
    const RETENTION_MS = 180 * 24 * 3600 * 1000
    let privacyCursor = null
    try {
      const recent = (await db.collection('cron_logs').orderBy('startedAt', 'desc').limit(20).get()).data
      const saved = recent.find(row => row.privacyCursorReadFailed !== true)
      privacyCursor = saved && saved.privacyCursor ? saved.privacyCursor : null
    } catch (e) {
      log.error('privacy cursor read failed, restarting at head', {}, e)
    }
    const privacyFilter = {
      status: _.in([STATUS.COMPLETED, STATUS.CANCELLED]),
      publishedAt: _.lt(new Date(now - RETENTION_MS)),
      privacyCleaned: _.neq(true)
    }
    if (privacyCursor) privacyFilter._id = _.gt(privacyCursor)
    let stale2 = (await db.collection('orders').where(privacyFilter).orderBy('_id', 'asc').limit(50).get()).data
    if (privacyCursor && stale2.length === 0) {
      delete privacyFilter._id
      stale2 = (await db.collection('orders').where(privacyFilter).orderBy('_id', 'asc').limit(50).get()).data
    }
    result.privacyCursor = stale2.length === 50 ? stale2[stale2.length - 1]._id : null

    for (const o of stale2) {
      // 完结时间:确认(含自动确认)取 confirmedAt,取消取 cancelledAt;历史缺失保守回退发布时间
      const doneAt = new Date(o.confirmedAt || o.cancelledAt || o.publishedAt).getTime()
      if (isNaN(doneAt) || doneAt > now - RETENTION_MS) continue
      const openComplaints = (await db.collection('complaints')
        .where({ orderId: o._id, status: 'open' }).count()).total
      if (openComplaints > 0) continue
      try {
        // 删除失败不打清理标记,留给下一轮重试,文件线索不丢
        await deleteFilesStrict(o.photos)
      } catch (e) {
        log.error('privacy clean deleteFile failed, will retry next run', { orderId: o._id }, e)
        continue
      }
      await db.collection('orders').doc(o._id).update({
        data: Object.assign({}, ORDER_USER_CLEAR_FIELDS, {
          privacyCleaned: true, privacyCleanedAt: db.serverDate()
        })
      })
      result.privacyCleaned++
    }

    // 3b) 删除工单续跑:只认领 deletion_requests,按矩阵游标处理主体数据。
    //     本阶段不得出队 moderation_jobs / outbox_events / callback inbox,
    //     也不得删除 cleanupPending 已认领的文件(留给阶段 4)。
    try {
      const del = await runDeletionPhase({
        db,
        now: new Date(now),
        deleteFilesStrict,
        log
      })
      Object.assign(result, del.counters || {})
    } catch (e) {
      result.deletionPhaseFailed = 1
      log.error('deletion phase failed', {}, e)
    }

    // 4) T0-05 违规图删除失败补偿:只处理 media_checks.cleanupPending
    //    与删除阶段互斥,避免同一 fileID 被两个阶段重复 deleteFile。
    const pendingClean = (await db.collection('media_checks')
      .where({ cleanupPending: true }).limit(20).get()).data
    for (const c of pendingClean) {
      try {
        await deleteFilesStrict([c.fileID])
        await db.collection('media_checks').doc(c._id).update({
          data: { cleanupPending: false, cleanedAt: db.serverDate() }
        })
        result.mediaCleanupRetried++
      } catch (e) {
        log.error('media cleanup retry failed', { checkId: c._id, fileID: c.fileID }, e)
      }
    }
    // 4b) 新审核任务/回调 lease 恢复由 moderationWorker 处理。
    // cronTimeout 不再重放旧 media_checks 的业务摘图/下架分支，避免绕过
    // moderation_jobs 的版本、来源和 apply/aggregate 恢复状态机。
    // 5) 上传登记清理:registerUpload 登记满24h仍是 pending 的清单,
    //    核对文件是否已被业务记录引用;未引用的即"上传成功但提交未完成"的孤儿,删除。
    //    正常提交的清单也会走到这里被标记 resolved(其文件全部有引用,零删除)。
    // 删除失败不标记,留给下一轮重试(与隐私清理同策略,)
    const staleUploads = (await db.collection('upload_logs').where({
      status: 'pending',
      createdAt: _.lt(new Date(now - 24 * 3600 * 1000))
    }).limit(20).get()).data
    for (const up of staleUploads) {
      try {
        const referenced = new Set()
        if (up.scene === 'order') {
          // 登记发生在建单前几秒,取登记时刻(留1小时时钟余量)之后该用户的订单即可覆盖
          const orders = (await db.collection('orders').where({
            userOpenid: up.openid,
            publishedAt: _.gt(new Date(new Date(up.createdAt).getTime() - 3600 * 1000))
          }).limit(100).get()).data
          for (const o of orders) for (const p of (o.photos || [])) referenced.add(p)
        } else if (up.scene === 'listing') {
          // 商品:同口径按卖家近期上架核销(不加这个分支会掉进资质分支,商品图被当孤儿误删)
          const ls = (await db.collection('listings').where({
            sellerOpenid: up.openid,
            createdAt: _.gt(new Date(new Date(up.createdAt).getTime() - 3600 * 1000))
          }).limit(100).get()).data
          for (const l of ls) for (const p of (l.photos || [])) referenced.add(p)
        } else if (up.scene === 'avatar') {
          // 展示头像:核销 masters.avatarPhoto(不加此分支会掉进资质分支,头像被当孤儿误删)
          const m = (await db.collection('masters').where({ openid: up.openid }).get()).data[0]
          if (m && m.avatarPhoto) referenced.add(m.avatarPhoto)
        } else {
          // 资质:qualPhotos 在用;orphanQualPhotos 已有独立清理线索,不重复处理
          const m = (await db.collection('masters').where({ openid: up.openid }).get()).data[0]
          if (m) for (const p of [...(m.qualPhotos || []), ...(m.orphanQualPhotos || [])]) referenced.add(p)
        }
        const orphans = (up.fileIDs || []).filter(f => !referenced.has(f))
        if (orphans.length) await deleteFilesStrict(orphans)
        await db.collection('upload_logs').doc(up._id).update({
          data: { status: 'resolved', orphanCount: orphans.length, resolvedAt: db.serverDate() }
        })
        result.uploadLogsResolved++
        result.uploadOrphansCleaned += orphans.length
      } catch (e) {
        log.error('upload log cleanup failed, will retry next run', { logId: up._id, openid: up.openid }, e)
      }
    }
  } catch (e) {
    // 记录后继续走写日志,定时器失败不能再静默
    log.error('cronTimeout run failed', {}, e)
    result.error = (e && (e.errMsg || e.message)) || String(e)
  }

  // 运行留痕:管理后台"运营体检"读取最近一条判断定时器是否健康
  try {
    await db.collection('cron_logs').add({
      data: Object.assign({ startedAt: new Date(now), durationMs: Date.now() - now }, result)
    })
  } catch (e) {
    log.error('cron_logs write failed', {}, e)
  }

  return result
}
