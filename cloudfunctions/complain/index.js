// 投诉/举报:订单投诉(订单双方)+ 商品举报(买空调频道,任何浏览者),管理端统一处理
const crypto = require('crypto')
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const _ = db.command

const textSafe = require('./textSafe')(cloud)
const log = require('./logger')('complain')
const invariant = require('./invariant')

function bad(msg) { return { ok: false, msg } }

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
  try { await tx.rollback() } catch (e) { log.error('transaction rollback failed, needs reconcile', fields || {}, e) }
}

async function getOptionalDoc(collection, id) {
  // 查询空结果代表文档不存在;查询/权限/网络异常保持抛出,不能被当成幂等成功。
  const result = await collection.where({ _id: id }).limit(1).get()
  return result.data[0] || null
}

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

// 新客户端必须在一次提交重试期间保持显式 requestId。
// 旧客户端没有这个字段时只能生成一次性兼容键:它不提供可靠幂等,但不会再用
// “用户+目标+内容”冒充请求键,所以关单后相同文案仍可合法发起新投诉。
function makeRequestKey({ requestId, openid }) {
  if (requestId === undefined) {
    const legacyRequestId = 'legacy:' + crypto.randomBytes(16).toString('hex')
    return {
      requestId: legacyRequestId,
      complaintId: 'c_' + digest(openid + '|legacy|' + legacyRequestId).slice(0, 48),
      legacy: true
    }
  }
  if (typeof requestId !== 'string' || !requestId.trim() || requestId.trim().length > 64) return null
  const raw = requestId.trim()
  return { requestId: raw, complaintId: 'c_' + digest(openid + '|explicit|' + raw).slice(0, 48), legacy: false }
}

function sameComplaint(row, expected) {
  const rowTarget = row.targetType || (row.orderId ? 'order' : row.listingId ? 'listing' : '')
  return rowTarget === expected.targetType &&
    row.orderId === expected.orderId && row.listingId === expected.listingId &&
    row.fromOpenid === expected.fromOpenid && row.content === expected.content
}

function idempotent(complaintId) {
  return { ok: true, complaintId, idempotent: true }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const { orderId, listingId, content = '', requestId } = event || {}

  if ((!orderId && !listingId) || typeof content !== 'string' || content.trim().length < 5) {
    return bad('请描述投诉内容(至少5个字)')
  }
  const cleanContent = content.trim()
  if (cleanContent.length > 500) return bad('内容太长了')

  const request = makeRequestKey({ requestId, openid: OPENID })
  if (!request) return bad('请求标识不合法,请重试')

  // 商品举报:与订单投诉共用集合与管理端处理流,按 targetType 区分渲染
  if (listingId) {
    const expected = {
      targetType: 'listing', listingId, fromOpenid: OPENID, content: cleanContent
    }
    const existing = await getOptionalDoc(db.collection('complaints'), request.complaintId)
    let listing = null
    // 已存在键不再经过内容安全/限频;真正的 payload 核验在下面事务快照中完成。
    if (!existing) {
      listing = await getOptionalDoc(db.collection('listings'), listingId)
      if (!listing) return bad('商品不存在')
      if (listing.sellerOpenid === OPENID) return bad('不能举报自己发布的商品')
      if (!(await textSafe(cleanContent))) return bad('内容含违规信息,请修改后重试')
    }

    // 去重键 listingId+举报人:同一人对同一商品最多一条待处理举报,不同买家可各自举报。
    // count+add 的并发窗口在举报场景保留:按人去重没有可原子抢占的标记位
    // (商品 disputeHold 会挡住不同买家的正当举报),穿透最多多一条运营工单,不涉账务;
    // 订单侧已用 disputeHold 抢占收口,见下方
    if (!existing) {
      const dup = await db.collection('complaints').where({
        listingId, fromOpenid: OPENID, status: 'open'
      }).count()
      if (dup.total > 0) return bad('您已举报过该商品,平台会尽快处理')
    }

    // 限频防刷:24小时内最多3条(与订单投诉共享额度)
    if (!existing) {
      const recent = await db.collection('complaints').where({
        fromOpenid: OPENID,
        createdAt: db.command.gt(new Date(Date.now() - 24 * 3600 * 1000))
      }).count()
      if (recent.total >= 3) return bad('今日投诉次数已达上限,可致电平台客服')
    }

    let tx
    let committed = false
    try {
      tx = await startDbTransaction()
      const inTx = await getOptionalDoc(tx.collection('complaints'), request.complaintId)
      if (inTx) {
        await rollbackQuietly(tx, { complaintId: request.complaintId, listingId })
        if (!sameComplaint(inTx, expected)) return bad('请求标识已用于其他投诉,请换一个请求标识')
        return idempotent(request.complaintId)
      }
      await tx.collection('complaints').add({
        data: {
          _id: request.complaintId,
          requestId: request.requestId,
          targetType: 'listing',
          listingId,
          listingNo: listing.listingNo,
          listingTitle: listing.title,
          fromOpenid: OPENID,
          fromRole: 'viewer',
          content: cleanContent,
          status: 'open',
          handleNote: '',
          createdAt: db.serverDate()
        }
      })
      await tx.commit()
      committed = true
      return { ok: true, complaintId: request.complaintId, legacy: request.legacy }
    } catch (e) {
      if (!committed) await rollbackQuietly(tx, { complaintId: request.complaintId, listingId })
      log.error('listing complaint transaction failed', { complaintId: request.complaintId, listingId }, e)
      try {
        const persisted = await getOptionalDoc(db.collection('complaints'), request.complaintId)
        if (persisted) {
          if (!sameComplaint(persisted, expected)) return bad('请求标识已用于其他投诉,请换一个请求标识')
          return idempotent(request.complaintId)
        }
      } catch (readError) {
        log.error('listing complaint recovery read failed, retry required', {
          complaintId: request.complaintId, listingId
        }, readError)
      }
      return bad('投诉提交失败,请稍后重试')
    }
  }

  const expected = {
    targetType: 'order', orderId, fromOpenid: OPENID, content: cleanContent
  }
  const existing = await getOptionalDoc(db.collection('complaints'), request.complaintId)
  // 已存在键的 payload 只在事务中核验,并且不重复调用外部内容安全或限频。
  if (!existing) {
    const order = await getOptionalDoc(db.collection('orders'), orderId)
    if (!order) return bad('订单不存在')
    if (order.userOpenid !== OPENID && order.masterOpenid !== OPENID) return bad('无权操作')
    if (!(await textSafe(cleanContent))) return bad('内容含违规信息,请修改后重试')
  }

  // 限频防刷:同一用户24小时内最多投诉3条(在抢占之前查,被限频的不占用去重闸)
  if (!existing) {
    const recent = await db.collection('complaints').where({
      fromOpenid: OPENID,
      createdAt: db.command.gt(new Date(Date.now() - 24 * 3600 * 1000))
    }).count()
    if (recent.total >= 3) return bad('今日投诉次数已达上限,可致电平台客服')
  }

  // 单订单去重:同一订单最多一条待处理投诉,已关闭的允许重新发起(纠纷复发)。
  // 先 count 预查挡住常见重复与存量数据(历史投诉的订单没有 disputeHold 标记),
  // 再用条件更新抢占 disputeHold 收口并发穿透——首个请求把标记从
  // "非 true"翻成 true 成功,预查后并发进来的后来者 updated===0 被拒。
  // 抢占同时就是投诉冻结:cron 自动确认的原子条件带 disputeHold,
  // 这个顺序保证投诉落在 pending_confirm 期间的订单不会被并发的自动确认翻成 completed;
  // 管理端关单时把标记翻回 false,重新发起的通道保持打开
  let tx
  let committed = false
  try {
    tx = await startDbTransaction()

    const inTx = await getOptionalDoc(tx.collection('complaints'), request.complaintId)
    if (inTx) {
      if (!sameComplaint(inTx, expected)) {
        await rollbackQuietly(tx, { complaintId: request.complaintId, orderId })
        return bad('请求标识已用于其他投诉,请换一个请求标识')
      }
      // 已提交但响应超时的重试:若旧数据恰好没有冻结标记,在同一事务里补回;
      // 正常新事务不会进入这里,因为 complaint 与 hold 一起提交。
      if (inTx.status === 'open') {
        const currentOrder = await getOptionalDoc(tx.collection('orders'), orderId)
        if (currentOrder && currentOrder.disputeHold !== true) {
          const repair = await tx.collection('orders').doc(orderId).update({
            data: invariant.holdWrite(true, db)
          })
          if (repair.stats.updated !== 1) throw new Error('disputeHold repair failed')
          await invariant.enqueueComplaintInvariant(tx, db, {
            orderId, complaintId: request.complaintId, reason: 'complaint_hold_repair'
          })
          await tx.commit()
          committed = true
          return idempotent(request.complaintId)
        }
      }
      await rollbackQuietly(tx, { complaintId: request.complaintId, orderId })
      return idempotent(request.complaintId)
    }

    // 所有去重与冻结判断都在事务快照内重做,外部 count 只用于早期限频。
    // 这样两个不同请求同时看到“没有 open 投诉”时,仍会在同一个订单写入上
    // 冲突,不会出现两条投诉或一条投诉无冻结。
    const currentOrder = await getOptionalDoc(tx.collection('orders'), orderId)
    if (!currentOrder) {
      await rollbackQuietly(tx, { complaintId: request.complaintId, orderId })
      return bad('订单不存在')
    }
    if (currentOrder.userOpenid !== OPENID && currentOrder.masterOpenid !== OPENID) {
      await rollbackQuietly(tx, { complaintId: request.complaintId, orderId })
      return bad('无权操作')
    }
    const dup = await tx.collection('complaints').where({ orderId, status: 'open' }).count()
    if (dup.total > 0 || currentOrder.disputeHold === true) {
      await rollbackQuietly(tx, { complaintId: request.complaintId, orderId })
      return bad('该订单已有待处理投诉,平台会尽快联系您')
    }

    const claim = await tx.collection('orders').where({ _id: orderId, disputeHold: _.neq(true) })
      .update({ data: invariant.holdWrite(true, db) })
    if (claim.stats.updated !== 1) {
      await rollbackQuietly(tx, { complaintId: request.complaintId, orderId })
      return bad('该订单已有待处理投诉,平台会尽快联系您')
    }

    await tx.collection('complaints').add({
      data: {
        _id: request.complaintId,
        requestId: request.requestId,
        targetType: 'order',
        orderId,
        orderNo: currentOrder.orderNo,
        orderStatus: currentOrder.status,
        fromOpenid: OPENID,
        fromRole: currentOrder.userOpenid === OPENID ? 'user' : 'master',
        content: cleanContent,
        status: 'open',
        handleNote: '',
        createdAt: db.serverDate()
      }
    })
    await invariant.enqueueComplaintInvariant(tx, db, {
      orderId, complaintId: request.complaintId, reason: 'complaint_created'
    })
    await tx.commit()
    committed = true
    return { ok: true, complaintId: request.complaintId, legacy: request.legacy }
  } catch (e) {
    if (!committed) await rollbackQuietly(tx, { complaintId: request.complaintId, orderId })
    log.error('order complaint transaction failed', { complaintId: request.complaintId, orderId }, e)
    try {
      const persisted = await getOptionalDoc(db.collection('complaints'), request.complaintId)
      if (persisted) {
        if (!sameComplaint(persisted, expected)) return bad('请求标识已用于其他投诉,请换一个请求标识')
        await invariant.alignOrderHold(db, orderId)
        return idempotent(request.complaintId)
      }
    } catch (readError) {
      log.error('order complaint recovery read failed, retry required', {
        complaintId: request.complaintId, orderId
      }, readError)
    }
    return bad('投诉提交失败,请稍后重试')
  }
}
