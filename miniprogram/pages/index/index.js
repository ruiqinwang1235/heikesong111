const { CATEGORIES, ORDER_STATUS } = require('../../utils/constants')
const { callFn, getMasterState, getMasterEntryPath, getMasterEntryCopy } = require('../../utils/util')
const config = require('../../utils/config')

// 按设备本地时段问好(真实时间,无虚构信息)
function greetingText(hour) {
  if (hour < 5) return '夜深了'
  if (hour < 9) return '早上好'
  if (hour < 12) return '上午好'
  if (hour < 14) return '中午好'
  if (hour < 18) return '下午好'
  return '晚上好'
}

Page({
  data: {
    categories: CATEGORIES,
    statusMap: ORDER_STATUS,
    activeOrders: [],
    masterState: 'guest',
    isApprovedMaster: false,
    masterEntryText: '我要接单',
    masterJoinText: '去入驻',
    masterJoinTitle: '我是师傅',
    masterJoinDescription: '不抽成 · 费用直收',
    greeting: '',
    heroImage: '', // 换链成功才有值(https 临时链接),失败/留空走渐变回退版
    statusBarHeight: 44
  },

  onLoad() {
    this.setData({
      statusBarHeight: getApp().globalData.statusBarHeight || 44
    })
    this.resolveHero()
  },

  // hero 实景图:包内本地路径直接用;cloud:// fileID 需先换临时链接(存储"仅创建者可读写"
  // 下终端用户直读会 STORAGE_EXCEED_AUTHORITY)。任何失败都回退渐变版,不留破相 hero
  resolveHero() {
    const img = config.HERO_IMAGE
    if (!img) return
    if (!/^cloud:\/\//.test(img)) {
      this.setData({ heroImage: img })
      return
    }
    wx.cloud.getTempFileURL({ fileList: [img] }).then(r => {
      const f = r.fileList && r.fileList[0]
      if (f && f.status === 0 && f.tempFileURL) {
        this.setData({ heroImage: f.tempFileURL })
      } else {
        // status 非 0 = fileID 不存在或无读权限,errMsg 即真实原因
        console.warn('[hero] 换链失败,回退渐变版:', f && (f.errMsg || ('status ' + f.status)), img)
      }
    }).catch(e => console.warn('[hero] 换链失败,回退渐变版:', e && e.errMsg, img))
  },

  // 临时链接本身加载失败(链接过期/网络):同样回退渐变版,不留破相的半拉子 hero
  onHeroImgError() {
    if (this.data.heroImage) this.setData({ heroImage: '' })
  },

  onShow() {
    // onShow 会重复触发:较早一次登录/订单请求返回时,不能把新一轮状态盖回去。
    const gen = this._viewGen = (this._viewGen || 0) + 1
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: 0 })
    }
    // 问候语随 onShow 刷新:tab 常驻页挂后台数小时再回来,时段可能已跨过
    this.setData({ greeting: greetingText(new Date().getHours()) })
    this.refreshRole(gen)
    this.loadActiveOrders(gen)
  },

  onHide() {
    // 离开页面后让在途响应失效,返回时由新一轮 onShow 重新确认身份。
    this._viewGen = (this._viewGen || 0) + 1
  },

  async refreshRole(gen = this._viewGen) {
    // 首页是 tab 常驻页,返回时强制重新取师傅档案,入口不会停留在旧的 guest/pending 文案。
    const g = await getApp().getUser(true)
    if (gen !== this._viewGen || g.loginError) return
    const masterState = getMasterState(g.master)
    const copy = getMasterEntryCopy(masterState)
    this.setData({
      masterState,
      isApprovedMaster: masterState === 'approved',
      masterEntryText: copy.entryText,
      masterJoinText: copy.joinText,
      masterJoinTitle: copy.joinTitle,
      masterJoinDescription: copy.joinDescription
    })
  },

  async loadActiveOrders(gen = this._viewGen) {
    const g = await getApp().getUser()
    if (gen !== this._viewGen || g.loginError) return
    // 静默失败但留日志:首页进行中订单是辅助信息,不打扰用户
    const res = await callFn('getOrders', { action: 'userList', activeOnly: true })
      .catch(e => { console.error('loadActiveOrders failed', e); return null })
    if (res && gen === this._viewGen) this.setData({ activeOrders: res.data })
  },

  goPublish(e) {
    const category = e.currentTarget.dataset.category || ''
    wx.navigateTo({ url: `/pages/publish/publish?category=${category}` })
  },

  goDetail(e) {
    wx.navigateTo({ url: `/pages/orderDetail/orderDetail?id=${e.currentTarget.dataset.id}` })
  },

  async goMaster() {
    const navGen = this._masterNavGen = (this._masterNavGen || 0) + 1
    let g
    try {
      g = await getApp().getUser(true)
    } catch (e) {
      g = { loginError: true }
    }
    if (navGen !== this._masterNavGen) return
    if (!g || g.loginError) {
      return wx.showModal({
        title: '登录失败',
        content: '网络异常,暂时无法确认师傅身份,请重试后再进入师傅入口',
        confirmText: '重试',
        cancelText: '返回',
        success: r => { if (r.confirm) this.goMaster() }
      })
    }
    const path = getMasterEntryPath(getMasterState(g.master))
    if (path === '/pages/pool/pool') {
      wx.switchTab({ url: '/pages/pool/pool' })
      return
    }
    wx.navigateTo({ url: path })
  },

  goMarket() {
    wx.switchTab({ url: '/pages/market/market' })
  },

  onShareAppMessage() {
    return { title: '空调坏了?发个单,同城师傅上门修', path: '/pages/index/index' }
  }
})
