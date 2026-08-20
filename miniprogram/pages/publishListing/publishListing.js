// 发布空调商品(买空调频道):仅审核通过的师傅可用,onShow 资格闸引导入驻
// 提交幂等:onLoad 生成 requestId,云函数成功但客户端超时重试不会重复上架
const { CONDITIONS, UNIT_TYPES, HP_OPTIONS, USED_GRADES, USED_YEARS, BRAND_SUGGESTS } = require('../../utils/constants')
const {
  callFn, imageExt, getMasterState, getMasterEntryPath, MASTER_STATES, showMediaPickFail
} = require('../../utils/util')

function photoCacheKey(photos) { return photos.join('\u0001') }
function safePathSegment(value) {
  const normalized = String(value || '').trim()
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(normalized) ? normalized : 'request'
}

Page({
  data: {
    conditions: CONDITIONS,
    unitTypes: UNIT_TYPES,
    hpOptions: HP_OPTIONS,
    usedGrades: USED_GRADES,
    usedYearsList: USED_YEARS,
    brands: BRAND_SUGGESTS,
    photos: [],          // 本地临时路径,提交时统一上传
    form: {
      condition: '', unitType: '', hp: '', usedGrade: '', usedYears: '',
      brand: '', title: '', desc: '', price: ''
    },
    submitting: false
  },

  onLoad() {
    this._pageVisible = true
    // 发布幂等标识:同一次表单会话固定,服务端以 hash(openid+requestId) 作商品 _id
    this._requestId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
    this._photoSnapshotKey = ''
    this._photoRevision = 0
    this._photoUploadCache = { key: '', revision: 0, fileIDs: [], registeredCount: 0 }
    this._pendingUploadFileIDs = []
    this._uploadHistory = []
    this._successNavigated = false
    this._publishSucceeded = false
  },

  async onShow() {
    this._pageVisible = true
    if (this._publishSucceeded || this._successResult) return this.scheduleSuccessNavigation()
    const showGen = this._showGen = (this._showGen || 0) + 1
    // 资格闸:非审核通过的师傅引导入驻后返回(服务端有同样校验,这里是体验层)
    let g
    try {
      g = await getApp().getUser(true)
    } catch (e) {
      g = { loginError: true }
    }
    if (showGen !== this._showGen) return
    if (!g || g.loginError) {
      return wx.showModal({
        title: '登录失败',
        content: '网络异常,暂时无法确认师傅身份,请重试后再发布商品',
        confirmText: '重试',
        cancelText: '返回',
        success: r => {
          if (showGen !== this._showGen) return
          if (r.confirm) this.onShow()
          else wx.navigateBack()
        }
      })
    }
    const m = g.master
    const state = getMasterState(m)
    if (state === MASTER_STATES.APPROVED) return
    const content = state === MASTER_STATES.GUEST
      ? '发布空调商品需要先入驻并通过师傅审核,现在去申请入驻?'
      : (state === MASTER_STATES.PENDING
        ? '你的入驻申请正在审核中,可先查看师傅入口状态'
        : '入驻申请未通过,请修改资料重新申请后再发布商品')
    wx.showModal({
      title: '仅认证师傅可发布',
      content,
      confirmText: state === MASTER_STATES.PENDING ? '查看审核' : '去入驻',
      showCancel: true,
      success: (r) => {
        if (showGen !== this._showGen) return
        if (!r.confirm) return wx.navigateBack()
        const path = getMasterEntryPath(state)
        if (path === '/pages/pool/pool') return wx.switchTab({ url: path })
        wx.navigateTo({ url: path })
      }
    })
  },

  onHide() {
    this._pageVisible = false
    this._showGen = (this._showGen || 0) + 1
    if (this._successTimer) {
      clearTimeout(this._successTimer)
      this._successTimer = null
    }
  },

  scheduleSuccessNavigation() {
    if (!this._successResult || this._successNavigated || this._pageVisible === false) return
    if (this._successTimer) clearTimeout(this._successTimer)
    this._successTimer = setTimeout(() => {
      this._successTimer = null
      if (this._pageVisible === false || !this._successResult) return
      const res = this._successResult
      try {
        wx.redirectTo({
          url: `/pages/listingDetail/listingDetail?id=${res.listingId}`,
          success: () => {
            this._successResult = null
            this._successNavigated = true
          },
          fail: () => {
            // 页面实例仍在时保留结果,后续 onShow/submit 只重试导航。
            this._successNavigated = false
          }
        })
      } catch (e) {
        this._successNavigated = false
      }
    }, 800)
  },

  // 服务端明确成功后才清理当前幂等会话和照片批次。历史/待登记队列继续保留,
  // 这样 registerUpload 暂时失败时不会丢掉后续清理线索,也不会触碰可能已被商品引用的文件。
  clearSuccessfulPhotoSession() {
    this._requestId = null
    this._photoSnapshotKey = ''
    this._photoRevision = 0
    this._photoUploadCache = null
  },

  // 通用磁贴/chip 选择:data-field + data-key 动态 key
  pickOpt(e) {
    const { field, key } = e.currentTarget.dataset
    this.setData({ [`form.${field}`]: key })
  },
  pickBrand(e) { this.setData({ 'form.brand': e.currentTarget.dataset.b }) },
  onInput(e) { this.setData({ [`form.${e.currentTarget.dataset.field}`]: e.detail.value }) },

  addPhoto() {
    wx.chooseMedia({
      count: 6 - this.data.photos.length,
      mediaType: ['image'],
      sizeType: ['compressed'],
      success: res => {
        this.setData({ photos: this.data.photos.concat(res.tempFiles.map(f => f.tempFilePath)) })
      },
      fail: showMediaPickFail
    })
  },
  previewPhoto(e) {
    wx.previewImage({ current: e.currentTarget.dataset.src, urls: this.data.photos })
  },
  removePhoto(e) {
    const idx = Number(e.currentTarget.dataset.idx)
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.data.photos.length) return
    const photos = this.data.photos.slice()
    photos.splice(idx, 1)
    this.setData({ photos })
    wx.showToast({ title: '已移除该照片', icon: 'none' })
  },

  rememberUploadFileIDs(fileIDs) {
    const history = this._uploadHistory || (this._uploadHistory = [])
    for (const fileID of fileIDs || []) {
      if (fileID && !history.includes(fileID)) history.push(fileID)
    }
  },

  // 一个照片快照只绑定一个 revision:相同快照重试复用路径,照片集合变更后换新路径。
  beginPhotoBatch(photos) {
    const key = photoCacheKey(photos)
    let cache = this._photoUploadCache
    const hasSnapshot = !!this._photoSnapshotKey
    const keyChanged = hasSnapshot && this._photoSnapshotKey !== key
    if (!this._photoRevision) this._photoRevision = 1
    if (keyChanged) this._photoRevision += 1

    if (!cache || cache.key !== key || cache.revision !== this._photoRevision || cache.invalid) {
      if (cache && cache.fileIDs) this.rememberUploadFileIDs(cache.fileIDs)
      this._photoSnapshotKey = key
      cache = {
        key,
        revision: this._photoRevision,
        fileIDs: [],
        registeredCount: 0,
        invalid: false
      }
      this._photoUploadCache = cache
    } else {
      this._photoSnapshotKey = key
    }
    return cache
  },

  // 明确业务拒绝时服务端可能已删除当前文件,同一缓存不能再次作为成功 payload 使用。
  // 但 fileID 仍留在 history/pending 线索中,未知网络错误则不调用这里并继续复用。
  invalidatePhotoBatch(fileIDs) {
    const cache = this._photoUploadCache
    if (!cache) return
    this.rememberUploadFileIDs(fileIDs && fileIDs.length ? fileIDs : cache.fileIDs)
    cache.invalid = true
    this._photoRevision = Math.max(this._photoRevision || 0, cache.revision || 0) + 1
  },

  // requestId 重试时复用同一组已上传 fileID,避免云函数已成功但客户端超时后重复上传。
  async uploadPhotos(openid, photos) {
    if (!this._requestId) {
      this._requestId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
    }
    const cache = this.beginPhotoBatch(photos)
    const pending = this._pendingUploadFileIDs || (this._pendingUploadFileIDs = [])
    try {
      for (let i = cache.fileIDs.length; i < photos.length; i++) {
        try {
          // requestId 固定且索引稳定:即使本地缓存丢失,同一会话重试也复用同一对象路径。
          const up = await wx.cloud.uploadFile({
            cloudPath: `listings/${openid}/${safePathSegment(this._requestId)}/revision-${cache.revision}/${i}.${imageExt(photos[i])}`,
            filePath: photos[i]
          })
          cache.fileIDs.push(up.fileID)
          this.rememberUploadFileIDs([up.fileID])
          if (!pending.includes(up.fileID)) pending.push(up.fileID)
        } catch (err) {
          wx.showToast({ title: `第${i + 1}张照片上传失败,请重试`, icon: 'none' })
          throw err
        }
      }
    } finally {
      // 部分上传失败也先登记已成功文件;若登记失败,待登记队列跨照片快照保留到下次重试。
      await this.registerPendingUploads(cache)
    }

    return cache.fileIDs.slice()
  },

  async registerPendingUploads(cache) {
    const pending = this._pendingUploadFileIDs || []
    while (pending.length) {
      const batch = pending.slice(0, 6)
      try {
        const response = await wx.cloud.callFunction({
          name: 'registerUpload', data: { scene: 'listing', fileIDs: batch }
        })
        const result = response && response.result
        if (!result || result.ok === false) return
        pending.splice(0, batch.length)
        if (cache) {
          cache.registeredCount = cache.fileIDs.filter(fileID => !pending.includes(fileID)).length
        }
      } catch (e) {
        // 登记失败不阻断业务提交,但不能推进 registeredCount,下次同会话重试继续补登记。
        return
      }
    }
    if (cache) cache.registeredCount = cache.fileIDs.filter(fileID => !pending.includes(fileID)).length
  },

  async submit() {
    if (this.data.submitting || this._submitInFlight) return
    if (this._publishSucceeded || this._successResult) return this.scheduleSuccessNavigation()
    // 上传过程使用快照,避免用户继续编辑/移除照片时提交内容半新半旧。
    const f = Object.assign({}, this.data.form)
    const photos = this.data.photos.slice()
    if (!f.condition) return wx.showToast({ title: '请选择新机或二手机', icon: 'none' })
    if (f.condition === 'used' && !f.usedGrade) return wx.showToast({ title: '请选择成色', icon: 'none' })
    if (f.condition === 'used' && !f.usedYears) return wx.showToast({ title: '请选择使用年限', icon: 'none' })
    if (!f.unitType) return wx.showToast({ title: '请选择机型', icon: 'none' })
    if (!f.hp) return wx.showToast({ title: '请选择匹数', icon: 'none' })
    if (!f.brand.trim()) return wx.showToast({ title: '请填写品牌', icon: 'none' })
    if (f.title.trim().length < 4) return wx.showToast({ title: '标题至少4个字', icon: 'none' })
    if (f.desc.trim().length < 10) return wx.showToast({ title: '请描述商品情况(至少10个字)', icon: 'none' })
    if (!/^\d+$/.test(f.price.trim()) || Number(f.price) < 1 || Number(f.price) > 99999) {
      return wx.showToast({ title: '价格需为 1-99999 的整数(元)', icon: 'none' })
    }
    if (!photos.length) return wx.showToast({ title: '请至少上传1张商品照片', icon: 'none' })
    // 软提醒:照片少于3张不拦截,但给一次补拍机会(封面质量直接影响联系率)
    if (photos.length < 3) {
      const go = await new Promise(resolve => {
        wx.showModal({
          title: '照片有点少',
          content: `只传了${photos.length}张。建议至少3张:正面整机、铭牌/能效标识、细节或瑕疵处,买家更敢联系你。仍要发布吗?`,
          confirmText: '继续发布',
          cancelText: '再拍几张',
          success: r => resolve(r.confirm)
        })
      })
      if (!go) return
    }

    this._submitInFlight = true
    let uploadedFileIDs = []
    this.setData({ submitting: true })
    try {
      const openid = getApp().globalData.openid
      if (!openid) {
        wx.showToast({ title: '登录异常,请重启小程序', icon: 'none' })
        throw new Error('未登录')
      }
      uploadedFileIDs = await this.uploadPhotos(openid, photos)
      const res = await callFn('publishListing', {
        requestId: this._requestId,
        condition: f.condition,
        unitType: f.unitType,
        hp: f.hp,
        usedGrade: f.usedGrade,
        usedYears: f.usedYears,
        brand: f.brand.trim(),
        title: f.title.trim(),
        desc: f.desc.trim(),
        priceYuan: Number(f.price),
        photos: uploadedFileIDs
      })

      // 云调用返回空对象/缺少 listingId 时不能当作成功:这类响应与网络超时一样保留
      // requestId、revision 和 fileID,下一次同快照重试负责收敛服务端结果。
      if (!res || res.ok !== true || typeof res.listingId !== 'string' || !res.listingId) {
        const responseUnknown = { ok: false, unknown: true, msg: '发布状态未知,请重试' }
        wx.showToast({ title: responseUnknown.msg, icon: 'none' })
        throw responseUnknown
      }

      // 服务端确认成功后才清理幂等会话和当前上传缓存;失败/超时仍可原样重试。
      this._publishSucceeded = true
      this._successResult = res
      this.clearSuccessfulPhotoSession()
      if (this._pageVisible !== false) wx.showToast({ title: '发布成功', icon: 'success' })
      this.scheduleSuccessNavigation()
    } catch (e) {
      // 明确业务拒绝时服务端可能已清理本批 fileIDs,禁止下一轮复用;
      // 写入未知/网络异常没有 ok:false,或带 unknown:true,必须保留缓存复用。
      if (e && e.ok === false && e.unknown !== true) this.invalidatePhotoBatch(uploadedFileIDs)
      // callFn 已弹过错误提示;响应形状未知由上面的分支提示。
    } finally {
      this._submitInFlight = false
      this.setData({ submitting: false })
    }
  }
})
