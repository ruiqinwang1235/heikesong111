const { CATEGORIES, SLOTS } = require('../../utils/constants')
const {
  parseCity, isValidPhone, callFn, imageExt, showMediaPickFail, showLocationPickFail
} = require('../../utils/util')
const config = require('../../utils/config')
const MAX_EXPECT_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000
const BUSINESS_OFFSET_MS = 8 * 60 * 60 * 1000
const REGISTER_UPLOAD_BATCH_SIZE = 6

function businessDateKey(nowMs) {
  const shifted = new Date(nowMs + BUSINESS_OFFSET_MS)
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate())
}

function formatBusinessDate(nowMs) {
  const d = new Date(businessDateKey(nowMs))
  const pad = value => String(value).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}

function calendarDayOffset(dateValue) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateValue || ''))
  if (!match) return NaN
  const year = Number(match[1]); const month = Number(match[2]); const day = Number(match[3])
  const target = Date.UTC(year, month - 1, day)
  const parsed = new Date(target)
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) return NaN
  return (target - businessDateKey(Date.now())) / DAY_MS
}

function samePhotoPaths(left, right) {
  return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
    left.every((photo, index) => photo === right[index])
}

Page({
  data: {
    categories: CATEGORIES,
    symptoms: ['不制冷', '漏水', '异响', '不开机', '遥控失灵'],
    timeSlots: SLOTS.map(s => s.label),
    today: formatBusinessDate(Date.now()),
    maxDate: formatBusinessDate(Date.now() + MAX_EXPECT_DAYS * DAY_MS),
    photos: [],          // 本地临时路径,提交时统一上传
    form: {
      category: '', desc: '', address: '', addressDetail: '',
      location: null, cityName: '', date: '', slot: '', slotKey: '',
      phone: '', contactName: ''
    },
    submitting: false
  },

  onLoad(options = {}) {
    this._pageVisible = true
    this.refreshDateBounds()
    if (options.category) this.setData({ 'form.category': options.category })
    // 同一表单会话固定 requestId;云函数响应超时后的重试必须复用它。
    this._requestId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
    this._uploadedFileIDs = null
    this._uploadedPhotoPaths = null
    this._uploadHistoryFileIDs = []
    this._registeredFileIDs = []
    this._uploadRegistrationState = Object.create(null)
    this._photoRevision = 0
    this._photoRevisionPaths = []
    this._publishSucceeded = false
    this.loadUserProfile()
  },

  async loadUserProfile() {
    // 老用户回填手机号和称呼
    const g = await getApp().getUser()
    if (g.user) {
      this.setData({
        'form.phone': this.data.form.phone || g.user.phone || '',
        'form.contactName': this.data.form.contactName || g.user.contactName || ''
      })
    }
  },

  onShow() {
    this._pageVisible = true
    this.refreshDateBounds()
    this.scheduleSuccessNavigation()
  },

  refreshDateBounds() {
    const now = Date.now()
    const bounds = {
      today: formatBusinessDate(now),
      maxDate: formatBusinessDate(now + MAX_EXPECT_DAYS * DAY_MS)
    }
    if (bounds.today !== this.data.today || bounds.maxDate !== this.data.maxDate) this.setData(bounds)
  },

  // 成功结果持久在当前页面实例中:隐藏期间不跳转,返回后再安全导航,不把成功当成失败重提。
  scheduleSuccessNavigation() {
    if (!this._successResult || this._successNavigated || this._pageVisible === false) return
    if (this._successTimer) clearTimeout(this._successTimer)
    this._successTimer = setTimeout(() => {
      this._successTimer = null
      if (this._pageVisible === false || !this._successResult) return
      const res = this._successResult
      this._successResult = null
      this._successNavigated = true
      wx.redirectTo({ url: `/pages/orderDetail/orderDetail?id=${res.orderId}` })
    }, 800)
  },

  pickCategory(e) { this.setData({ 'form.category': e.currentTarget.dataset.key }) },

  // 快捷故障标签:点一下追加进描述
  addSymptom(e) {
    const s = e.currentTarget.dataset.s
    const d = this.data.form.desc
    if (d.includes(s)) return
    this.setData({ 'form.desc': d ? `${d},${s}` : s })
  },
  onInput(e) { this.setData({ [`form.${e.currentTarget.dataset.field}`]: e.detail.value }) },
  pickDate(e) {
    const value = e.detail.value
    const offset = calendarDayOffset(value)
    if (!Number.isInteger(offset) || offset < 0) {
      return wx.showToast({ title: '上门日期需在今天至30天内', icon: 'none' })
    }
    if (calendarDayOffset(value) > 30) {
      return wx.showToast({ title: '上门日期需在今天至30天内', icon: 'none' })
    }
    this.setData({ 'form.date': value })
  },
  pickSlot(e) {
    const s = SLOTS[Number(e.detail.value)]
    this.setData({ 'form.slot': s.label, 'form.slotKey': s.key })
  },

  updatePhotoRevision(photoPaths) {
    const paths = Array.isArray(photoPaths) ? photoPaths : []
    if (!samePhotoPaths(this._photoRevisionPaths, paths)) {
      this._photoRevision = (this._photoRevision || 0) + 1
      this._photoRevisionPaths = paths.slice()
      this._uploadedFileIDs = null
      this._uploadedPhotoPaths = null
    }
    return this._photoRevision || 0
  },

  addPhoto() {
    wx.chooseMedia({
      count: 6 - this.data.photos.length,
      mediaType: ['image'],
      sizeType: ['compressed'],
      success: res => {
        // 照片集合变化后,revision 和旧 fileIDs 一起失效,下一次提交走新对象路径。
        // requestId 不随表单变化自动切换:若旧请求已落单,服务端 fingerprint 会明确冲突;
        // 用户要发起新业务请求应退出并重新进入页面,取得新的会话键。
        const nextPhotos = this.data.photos.concat(res.tempFiles.map(f => f.tempFilePath))
        this.updatePhotoRevision(nextPhotos)
        this.setData({ photos: nextPhotos })
      },
      // 用户主动取消也走 fail(errMsg 含 cancel),不提示;隐私指引未生效/权限被拒等
      // 真实失败必须有可见反馈,否则表现为"点了没反应"(对齐 masterApply.onPickFail)
      fail: showMediaPickFail
    })
  },

  removePhoto(e) {
    const idx = Number(e.currentTarget.dataset.idx)
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.data.photos.length) return
    const nextPhotos = this.data.photos.filter((_photo, index) => index !== idx)
    this.updatePhotoRevision(nextPhotos)
    this.setData({ photos: nextPhotos })
    wx.showToast({ title: '已移除该照片', icon: 'none' })
  },

  registerUploadedFiles(fileIDs) {
    const allFileIDs = Array.from(new Set(
      (this._uploadHistoryFileIDs || []).concat(fileIDs || []).filter(Boolean)
    ))
    this._uploadHistoryFileIDs = allFileIDs
    const states = this._uploadRegistrationState || (this._uploadRegistrationState = Object.create(null))
    const pending = allFileIDs.filter(id => states[id] !== 'pending' && states[id] !== 'registered')
    if (!pending.length) return
    const batches = []
    for (let i = 0; i < pending.length; i += REGISTER_UPLOAD_BATCH_SIZE) {
      batches.push(pending.slice(i, i + REGISTER_UPLOAD_BATCH_SIZE))
    }
    // 逐批登记;每批不超过 registerUpload 的上限,失败状态保留,下次提交从历史集合重试。
    return Promise.all(batches.map(batch => {
      batch.forEach(id => { states[id] = 'pending' })
      this._registeredFileIDs = Array.from(new Set((this._registeredFileIDs || []).concat(batch)))
      return Promise.resolve().then(() => wx.cloud.callFunction({
        name: 'registerUpload', data: { scene: 'order', fileIDs: batch }
      })).then(() => {
        batch.forEach(id => { states[id] = 'registered' })
      }).catch(() => {
        batch.forEach(id => { states[id] = 'failed' })
      })
    }))
  },

  previewPhoto(e) {
    wx.previewImage({ current: e.currentTarget.dataset.src, urls: this.data.photos })
  },

  chooseLocation() {
    wx.chooseLocation({
      success: res => {
        const cityName = parseCity(res.address)
        this.setData({
          'form.address': res.name || res.address,
          'form.location': { latitude: res.latitude, longitude: res.longitude },
          'form.cityName': cityName
        })
        if (!cityName) wx.showToast({ title: '未识别到城市,请重选或换个地点', icon: 'none' })
      },
      fail: showLocationPickFail
    })
  },

  async submit() {
    if (this.data.submitting || this._submitInFlight) return
    if (this._publishSucceeded || this._successResult) return this.scheduleSuccessNavigation()
    // 固定一次提交的表单和照片快照,上传期间的输入/移除不会造成字段与文件错位。
    const f = Object.assign({}, this.data.form)
    const photos = this.data.photos.slice()
    if (!f.category) return wx.showToast({ title: '请选择服务类型', icon: 'none' })
    if (!f.desc || f.desc.trim().length < 5) return wx.showToast({ title: '请描述故障情况(至少5个字)', icon: 'none' })
    if (!f.location) return wx.showToast({ title: '请选择上门地址', icon: 'none' })
    if (!f.date || !f.slotKey) return wx.showToast({ title: '请选择期望上门时间', icon: 'none' })
    const dayOffset = calendarDayOffset(f.date)
    if (!Number.isInteger(dayOffset) || dayOffset < 0) {
      return wx.showToast({ title: '上门日期需在今天至30天内', icon: 'none' })
    }
    if (calendarDayOffset(f.date) > 30) {
      return wx.showToast({ title: '上门日期需在今天至30天内', icon: 'none' })
    }
    // 选了今天但时段已结束,前端先拦一道(服务端有同样校验)
    const slot = SLOTS.find(s => s.key === f.slotKey)
    if (!slot) return wx.showToast({ title: '请选择有效的上门时段', icon: 'none' })
    const endHour = slot.endHour
    const [sy, sm, sd] = f.date.split('-').map(Number)
    if (Date.UTC(sy, sm - 1, sd, endHour - 8) <= Date.now()) {
      return wx.showToast({ title: '该时段已过,请重新选择', icon: 'none' })
    }
    if (!isValidPhone(f.phone)) return wx.showToast({ title: '请填写正确的手机号', icon: 'none' })

    this._submitInFlight = true
    // 订阅"被接单通知"必须在点击的同步上下文里请求(放到 await 之后真机会静默失败)
    const tmplIds = [config.TPL_ORDER_TAKEN, config.TPL_ORDER_FINISH].filter(Boolean)
    if (tmplIds.length) {
      // 发单后一并请求"接单成功"与"完成待确认"订阅:一次性模板各授权一次收一条
      wx.requestSubscribeMessage({ tmplIds, complete: () => {} })
    }

    this.setData({ submitting: true })
    let submittedFileIDs = []
    try {
      // 先传照片到云存储(路径带 openid/requestId/revision 命名空间和图片索引,
      // 同一照片快照重试指向同一对象,照片集合变化则不会覆盖旧 revision)
      const openid = getApp().globalData.openid
      if (!openid) {
        wx.showToast({ title: '登录异常,请重启小程序', icon: 'none' })
        throw new Error('未登录')
      }
      const photoPaths = photos
      const photoRevision = this.updatePhotoRevision(photoPaths)
      const canReuseUploads = samePhotoPaths(this._uploadedPhotoPaths, photoPaths) &&
        Array.isArray(this._uploadedFileIDs) && this._uploadedFileIDs.length === photoPaths.length
      let fileIDs = canReuseUploads
        ? this._uploadedFileIDs.slice()
        : []
      if (!canReuseUploads && photoPaths.length) {
        fileIDs = []
        try {
          for (let i = 0; i < photoPaths.length; i++) {
            try {
              const up = await wx.cloud.uploadFile({
                cloudPath: `orders/${openid}/${this._requestId}/revision-${photoRevision}/${i}.${imageExt(photoPaths[i])}`,
                filePath: photoPaths[i]
              })
              fileIDs.push(up.fileID)
              if (up.fileID) {
                this._uploadHistoryFileIDs = Array.from(new Set((this._uploadHistoryFileIDs || []).concat(up.fileID)))
              }
            } catch (err) {
              wx.showToast({ title: `第${i + 1}张照片上传失败,请重试`, icon: 'none' })
              throw err
            }
          }
        } finally {
          // 上传登记:已传成功的 fileID 报给服务端,后续提交失败/中途放弃时
          // 由 cronTimeout 清理孤儿文件;登记本身尽力而为,失败不阻断发单
          this.registerUploadedFiles(fileIDs)
        }
        // 只有整组照片上传完成才缓存;网络超时重试会复用这一组 fileIDs。
        if (samePhotoPaths(this.data.photos, photoPaths)) {
          this._uploadedFileIDs = fileIDs.slice()
          this._uploadedPhotoPaths = photoPaths.slice()
        }
      }
      // 缓存上传批次的重试可能跳过 upload finally,仍要补登记失败的 fileIDs。
      this.registerUploadedFiles(fileIDs)
      submittedFileIDs = fileIDs.slice()

      const res = await callFn('publishOrder', {
        requestId: this._requestId,
        category: f.category,
        desc: f.desc,
        photos: fileIDs,
        location: f.location,
        address: f.address,
        addressDetail: f.addressDetail,
        cityName: f.cityName,
        expectDate: f.date,
        slotKey: f.slotKey,
        phone: f.phone,
        contactName: f.contactName
      })

      // 服务端确认成功后才清理幂等会话和上传缓存;失败/超时仍可原样重试。
      this._publishSucceeded = true
      this._successResult = res
      this._requestId = null
      this._uploadedFileIDs = null
      this._uploadedPhotoPaths = null
      this._uploadHistoryFileIDs = []
      this._registeredFileIDs = []
      this._uploadRegistrationState = Object.create(null)
      this._photoRevision = 0
      this._photoRevisionPaths = []
      if (this._pageVisible !== false) wx.showToast({ title: '发布成功', icon: 'success' })
      this.scheduleSuccessNavigation()
    } catch (e) {
      // 明确业务拒绝时服务端可能已清理本批 fileIDs,禁止下一轮复用;
      // 写入未知/网络异常没有 ok:false,或带 unknown:true,必须保留缓存复用。
      if (e && e.ok === false && e.unknown !== true) {
        this._uploadedFileIDs = null
        this._uploadedPhotoPaths = null
        this.registerUploadedFiles(submittedFileIDs)
      }
    } finally {
      this._submitInFlight = false
      this.setData({ submitting: false })
    }
  },

  onHide() {
    this._pageVisible = false
    if (this._successTimer) {
      clearTimeout(this._successTimer)
      this._successTimer = null
    }
  }
})
