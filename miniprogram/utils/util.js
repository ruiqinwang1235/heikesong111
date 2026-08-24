// 通用工具
const { prepareCallPayload, echoAssociationIds } = require('./observability')

function pad(n) { return n < 10 ? '0' + n : '' + n }

// serverDate/Date/字符串 -> "07-26 14:30"
function formatTime(t) {
  if (!t) return ''
  const d = t instanceof Date ? t : new Date(t)
  if (isNaN(d.getTime())) return ''
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// 带年份的日期,用于会员有效期等长周期展示 "2026-10-26"
function formatDate(t) {
  if (!t) return ''
  const d = t instanceof Date ? t : new Date(t)
  if (isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

// 仅解析 picker 返回的 YYYY-MM-DD,避免 new Date('YYYY-MM-DD') 的 UTC 时区偏移。
function parseDateOnly(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''))
  if (!m) return null
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  if (d.getFullYear() !== Number(m[1]) ||
      d.getMonth() !== Number(m[2]) - 1 ||
      d.getDate() !== Number(m[3])) return null
  d.setHours(0, 0, 0, 0)
  return d
}

// 以本地日历日计算日期选择器的上界,不是简单给毫秒数加 30 天。
function addDays(t, days) {
  const d = t instanceof Date ? new Date(t.getTime()) : new Date(t)
  if (isNaN(d.getTime()) || !Number.isFinite(days)) return null
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() + days)
  return d
}

// 预约日期必须是今天至 today + maxDays(含边界)的本地日历日。
function isDateWithinDays(value, maxDays, now) {
  const target = parseDateOnly(value)
  const start = new Date(now || Date.now())
  if (!target || isNaN(start.getTime()) || !Number.isFinite(maxDays)) return false
  start.setHours(0, 0, 0, 0)
  const end = addDays(start, maxDays)
  return !!end && target.getTime() >= start.getTime() && target.getTime() <= end.getTime()
}

// 相对时间:"5分钟前 / 3小时前 / 07-26"
function relTime(t) {
  if (!t) return ''
  const d = t instanceof Date ? t : new Date(t)
  if (isNaN(d.getTime())) return ''
  const diff = Date.now() - d.getTime()
  if (diff < 60 * 1000) return '刚刚'
  if (diff < 3600 * 1000) return Math.floor(diff / 60000) + '分钟前'
  if (diff < 24 * 3600 * 1000) return Math.floor(diff / 3600000) + '小时前'
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

// 两坐标球面距离(km),用于订单池按距离展示
function distanceKm(lat1, lng1, lat2, lng2) {
  const rad = x => x * Math.PI / 180
  const R = 6371
  const dLat = rad(lat2 - lat1)
  const dLng = rad(lng2 - lng1)
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

// 从 chooseLocation 的 address 里解析城市名,解析不出返回空串
function parseCity(address) {
  if (!address) return ''
  const m = address.match(/(?:.+?(?:省|自治区))?(.+?(?:市|自治州|地区|盟))/)
  return m ? m[1] : ''
}

function isValidPhone(p) { return /^1[3-9]\d{9}$/.test(p) }

// 分页追加按 _id 去重:翻页期间订单状态变化会造成偏移漂移
function mergeById(oldList, newList) {
  const seen = new Set(oldList.map(o => o._id))
  const merged = oldList.slice()
  for (const item of newList) {
    if (seen.has(item._id)) continue
    seen.add(item._id)
    merged.push(item)
  }
  return merged
}

// 上传 cloudPath 的扩展名:从临时文件路径派生,白名单 jpg/jpeg/png
// 与服务端归属校验 /\.(jpg|jpeg|png)$/i 口径一致;HEIC 等白名单外格式回退 jpg
// (chooseMedia sizeType:['compressed'] 下微信通常已转码 jpg,回退兜原图直传的少数机型,
//  真实格式最终由服务端魔数校验把关)
function imageExt(tempPath) {
  const m = /\.(\w+)$/.exec(tempPath || '')
  const ext = m ? m[1].toLowerCase() : ''
  return ['jpg', 'jpeg', 'png'].indexOf(ext) >= 0 ? ext : 'jpg'
}

// 师傅入口的唯一状态归一化:未知/缺失档案按游客处理,登录失败由页面单独展示。
const MASTER_STATES = {
  GUEST: 'guest',
  PENDING: 'pending',
  REJECTED: 'rejected',
  APPROVED: 'approved'
}

function getMasterState(master) {
  const status = master && master.status
  if (status === MASTER_STATES.PENDING) return MASTER_STATES.PENDING
  if (status === MASTER_STATES.REJECTED) return MASTER_STATES.REJECTED
  if (status === MASTER_STATES.APPROVED) return MASTER_STATES.APPROVED
  return MASTER_STATES.GUEST
}

// pending 也进入订单池查看审核状态;guest/rejected 才进入资料页。
function getMasterEntryPath(state) {
  return state === MASTER_STATES.PENDING || state === MASTER_STATES.APPROVED
    ? '/pages/pool/pool'
    : '/pages/masterApply/masterApply'
}

// 首页和「我的」共用同一组入口文案,防止同一个状态在不同入口给出相反指引。
const MASTER_ENTRY_COPY = {
  guest: {
    entryText: '我要接单', joinText: '去入驻', joinTitle: '我是师傅',
    joinDescription: '不抽成 · 费用直收',
    roleTitle: '服务用户', roleDescription: '发布需求,让师傅上门服务', roleAction: '申请师傅入驻'
  },
  pending: {
    entryText: '审核中', joinText: '查看审核', joinTitle: '审核进行中',
    joinDescription: '资料审核通过后即可接单',
    roleTitle: '入驻审核中', roleDescription: '审核通过后即可接单', roleAction: '查看审核状态'
  },
  rejected: {
    entryText: '修改资料', joinText: '重新申请', joinTitle: '重新申请入驻',
    joinDescription: '根据驳回原因修改资料',
    roleTitle: '入驻未通过', roleDescription: '请修改资料后重新申请', roleAction: '修改资料'
  },
  approved: {
    entryText: '接单大厅', joinText: '去接单', joinTitle: '接单大厅',
    joinDescription: '待接订单与今日安排',
    roleTitle: '认证维修师傅', roleDescription: '已认证 · 可接单 · 可查看今日安排', roleAction: '进入接单大厅'
  }
}

function getMasterEntryCopy(state) {
  return MASTER_ENTRY_COPY[state] || MASTER_ENTRY_COPY[MASTER_STATES.GUEST]
}

function isUserCancel(err) {
  return /cancel/i.test((err && err.errMsg) || '')
}

// chooseMedia 失败不能静默;用户主动取消除外,其余失败给出可操作提示。
function showMediaPickFail(err) {
  if (isUserCancel(err)) return
  wx.showToast({ title: '无法打开相册/相机,请检查小程序权限设置', icon: 'none' })
}

// chooseLocation 的 auth deny 要能直达设置页,其他失败也必须有可见反馈。
function showLocationPickFail(err) {
  if (isUserCancel(err)) return
  const msg = (err && err.errMsg) || ''
  if (/auth|permission|scope|deny|denied/i.test(msg) && typeof wx.showModal === 'function') {
    return wx.showModal({
      title: '需要位置权限',
      content: '请在设置中允许使用位置信息,以便选择上门地址',
      confirmText: '去设置',
      success: r => {
        if (r.confirm && typeof wx.openSetting === 'function') wx.openSetting()
      }
    })
  }
  wx.showToast({ title: '无法选择位置,请检查微信位置权限或稍后重试', icon: 'none' })
}

// 云函数调用统一封装:写操作补齐关联 ID,失败弹toast并reject
function callFn(name, data) {
  const payload = prepareCallPayload(name, data)
  return wx.cloud.callFunction({ name, data: payload }).then(res => {
    const r = echoAssociationIds(res.result, payload)
    if (r && r.ok === false) {
      wx.showToast({ title: r.msg || '操作失败', icon: 'none' })
      return Promise.reject(r)
    }
    return r
  }).catch(err => {
    if (!(err && err.ok === false)) {
      console.error(`[${name}]`, err)
      wx.showToast({ title: '网络异常,请重试', icon: 'none' })
    } else {
      echoAssociationIds(err, payload)
    }
    return Promise.reject(err)
  })
}

module.exports = {
  formatTime, formatDate, parseDateOnly, addDays, isDateWithinDays,
  relTime, distanceKm, parseCity, isValidPhone, mergeById, imageExt, callFn,
  MASTER_STATES, getMasterState, getMasterEntryPath, getMasterEntryCopy,
  isUserCancel, showMediaPickFail, showLocationPickFail
}
