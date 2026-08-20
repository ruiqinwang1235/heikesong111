const { CATEGORIES, SLOTS } = require('../../utils/constants')
const { parseCity, isValidPhone, callFn, imageExt } = require('../../utils/util')
const config = require('../../utils/config')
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
  const [year, month, day] = dateValue.split('-').map(Number)
  return (Date.UTC(year, month - 1, day) - businessDateKey(Date.now())) / DAY_MS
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
    photos: [],          // 本地临时路径,提交时统一上传
    form: {
      category: '', desc: '', address: '', addressDetail: '',
      location: null, cityName: '', date: '', slot: '', slotKey: '',
      phone: '', contactName: ''
    },
    submitting: false
  },

  onLoad(options) {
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

  pickCategory(e) { this.setData({ 'form.category': e.currentTarget.dataset.key }) },

  // 快捷故障标签:点一下追加进描述
  addSymptom(e) {
    const s = e.currentTarget.dataset.s
    const d = this.data.form.desc
    if (d.includes(s)) return
    this.setData({ 'form.desc': d ? `${d},${s}` : s })
  },
  onInput(e) { this.setData({ [`form.${e.currentTarget.dataset.field}`]: e.detail.value }) },
  pickDate(e) { this.setData({ 'form.date': e.detail.value }) },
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
      fail: err => {
        if (/cancel/i.test((err && err.errMsg) || '')) return
        wx.showToast({ title: '无法打开相册/相机,请检查小程序权限设置', icon: 'none' })
      }
    })
  },

  removePhoto(e) {
    const index = Number(e.currentTarget.dataset.index)
    if (!Number.isInteger(index) || index < 0 || index >= this.data.photos.length) return
    const nextPhotos = this.data.photos.filter((_photo, i) => i !== index)
    this.updatePhotoRevision(nextPhotos)
    this.setData({ photos: nextPhotos })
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
      fail: err => {
        if ((err.errMsg || '').includes('auth')) {
          wx.showModal({
            title: '需要位置权限',
            content: '请在设置中允许使用位置信息,以便选择上门地址',
            confirmText: '去设置',
            success: r => { if (r.confirm) wx.openSetting() }
          })
        }
      }
    })
  },

  async submit() {
    if (this._publishSucceeded) return
    const f = this.data.form
    if (!f.category) return wx.showToast({ title: '请选择服务类型', icon: 'none' })
    if (!f.desc || f.desc.trim().length < 5) return wx.showToast({ title: '请描述故障情况(至少5个字)', icon: 'none' })
    if (!f.location) return wx.showToast({ title: '请选择上门地址', icon: 'none' })
    if (!f.date || !f.slotKey) return wx.showToast({ title: '请选择期望上门时间', icon: 'none' })
    // 选了今天但时段已结束,前端先拦一道(服务端有同样校验)
    const endHour = (SLOTS.find(s => s.key === f.slotKey) || {}).endHour || 24
    const [sy, sm, sd] = f.date.split('-').map(Number)
    if (calendarDayOffset(f.date) > 30) {
      return wx.showToast({ title: '最多可预约30天内的时间', icon: 'none' })
    }
    if (Date.UTC(sy, sm - 1, sd, endHour - 8) <= Date.now()) {
      return wx.showToast({ title: '该时段已过,请重新选择', icon: 'none' })
    }
    if (!isValidPhone(f.phone)) return wx.showToast({ title: '请填写正确的手机号', icon: 'none' })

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
      const photoPaths = this.data.photos.slice()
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
      this._requestId = null
      this._uploadedFileIDs = null
      this._uploadedPhotoPaths = null
      this._uploadHistoryFileIDs = []
      this._registeredFileIDs = []
      this._uploadRegistrationState = Object.create(null)
      this._photoRevision = 0
      this._photoRevisionPaths = []
      wx.showToast({ title: '发布成功', icon: 'success' })
      setTimeout(() => {
        wx.redirectTo({ url: `/pages/orderDetail/orderDetail?id=${res.orderId}` })
      }, 800)
    } catch (e) {
      // 明确业务拒绝时服务端可能已清理本批 fileIDs,禁止下一轮复用;
      // 写入未知/网络异常没有 ok:false,或带 unknown:true,必须保留缓存复用。
      if (e && e.ok === false && e.unknown !== true) {
        this._uploadedFileIDs = null
        this._uploadedPhotoPaths = null
        this.registerUploadedFiles(submittedFileIDs)
      }
    } finally {
      this.setData({ submitting: false })
    }
  }
})
