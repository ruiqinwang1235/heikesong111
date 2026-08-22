// 前端闭环窄测:统一师傅入口、发单日期/照片和系统权限失败反馈。
const fs = require('fs')
const path = require('path')
const {
  addDays, formatDate, getMasterEntryPath, getMasterState, MASTER_STATES, isDateWithinDays
} = require('../miniprogram/utils/util')

const ROOT = path.join(__dirname, '..')
const FUTURE_DATE = formatDate(addDays(new Date(), 1))

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function flushPromises() {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

function mountPage(relativeFile, options = {}) {
  jest.resetModules()
  let config
  global.Page = pageConfig => { config = pageConfig }
  const toasts = []
  const wxMock = Object.assign({
    showToast: jest.fn(payload => toasts.push(payload)),
    showModal: jest.fn(),
    openSetting: jest.fn(),
    navigateTo: jest.fn(),
    navigateBack: jest.fn(),
    switchTab: jest.fn(),
    redirectTo: jest.fn(),
    chooseMedia: jest.fn(),
    chooseLocation: jest.fn(),
    showLoading: jest.fn(),
    hideLoading: jest.fn(),
    requestSubscribeMessage: jest.fn(),
    stopPullDownRefresh: jest.fn()
  }, options.wx)
  global.wx = wxMock
  const app = options.app || { getUser: jest.fn(async () => ({})), globalData: {} }
  global.getApp = () => app
  require(path.join(ROOT, relativeFile))
  const page = Object.create(config)
  page.data = JSON.parse(JSON.stringify(config.data))
  page.setData = function (patch, callback) {
    Object.keys(patch).forEach(key => {
      const parts = key.split('.')
      let target = this.data
      while (parts.length > 1) target = target[parts.shift()]
      target[parts[0]] = patch[key]
    })
    if (callback) callback()
  }
  page._toasts = toasts
  return { page, wx: wxMock, app }
}

afterEach(() => {
  jest.useRealTimers()
  delete global.Page
  delete global.getApp
  delete global.wx
})

describe('统一师傅入口状态', () => {
  test.each([
    [null, MASTER_STATES.GUEST, '/pages/masterApply/masterApply'],
    [{ status: 'pending' }, MASTER_STATES.PENDING, '/pages/pool/pool'],
    [{ status: 'rejected' }, MASTER_STATES.REJECTED, '/pages/masterApply/masterApply'],
    [{ status: 'approved' }, MASTER_STATES.APPROVED, '/pages/pool/pool']
  ])('档案 %j -> %s -> %s', (master, state, target) => {
    expect(getMasterState(master)).toBe(state)
    expect(getMasterEntryPath(state)).toBe(target)
  })

  test('首页 pending 入口进入订单池而不是重复填写申请', async () => {
    const { page, wx } = mountPage('miniprogram/pages/index/index.js', {
      app: { getUser: jest.fn(async () => ({ master: { status: 'pending' } })), globalData: {} }
    })
    await page.goMaster()
    expect(wx.switchTab).toHaveBeenCalledWith({ url: '/pages/pool/pool' })
    expect(wx.navigateTo).not.toHaveBeenCalled()
  })

  test('首页登录失败给出重试提示,不按游客误导入驻', async () => {
    const { page, wx } = mountPage('miniprogram/pages/index/index.js', {
      app: { getUser: jest.fn(async () => ({ loginError: true })), globalData: {} }
    })
    await page.goMaster()
    expect(wx.showModal).toHaveBeenCalledWith(expect.objectContaining({
      title: '登录失败', confirmText: '重试'
    }))
    expect(wx.navigateTo).not.toHaveBeenCalled()
    expect(wx.switchTab).not.toHaveBeenCalled()
  })

  test('商品入口登录失败给出重试提示,不进入重新入驻页', async () => {
    const { page, wx } = mountPage('miniprogram/pages/publishListing/publishListing.js', {
      app: { getUser: jest.fn(async () => ({ loginError: true })), globalData: {} }
    })
    page.onLoad()
    await page.onShow()
    expect(wx.showModal).toHaveBeenCalledWith(expect.objectContaining({
      title: '登录失败', confirmText: '重试'
    }))
    expect(wx.navigateTo).not.toHaveBeenCalled()
    expect(wx.switchTab).not.toHaveBeenCalled()
  })

  test('订单池四种身份都只由统一状态机决定渲染分支', async () => {
    const cases = [
      [undefined, 'guest'],
      [{ status: 'pending' }, 'pending'],
      [{ status: 'rejected', rejectReason: '资料不清晰' }, 'rejected'],
      [{ status: 'approved', categories: [], memberExpireAt: '' }, 'approved']
    ]
    for (const [master, expected] of cases) {
      const { page } = mountPage('miniprogram/pages/pool/pool.js', {
        app: { getUser: jest.fn(async () => ({ master })), globalData: {} }
      })
      page.loadPool = jest.fn()
      page._roleGen = 0
      await page.refresh(0)
      expect(page.data.state).toBe(expected)
    }
  })

  test('较早身份响应返回较晚时,不能覆盖新一轮状态', async () => {
    const oldLogin = deferred()
    const newLogin = deferred()
    const app = { getUser: jest.fn().mockReturnValueOnce(oldLogin.promise).mockReturnValueOnce(newLogin.promise), globalData: {} }
    const { page } = mountPage('miniprogram/pages/pool/pool.js', { app })
    page.loadPool = jest.fn()
    page._roleGen = 0
    const oldRefresh = page.refresh()
    const newRefresh = page.refresh()

    newLogin.resolve({ master: { status: 'pending' } })
    await newRefresh
    oldLogin.resolve({ master: { status: 'approved', categories: [] } })
    await oldRefresh
    expect(page.data.state).toBe('pending')
  })
})

describe('发单照片、日期和权限失败反馈', () => {
  test('发单照片可按索引移除,日期含今天和第30天但拒绝第31天', () => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 7, 20, 10, 0, 0))
    const { page } = mountPage('miniprogram/pages/publish/publish.js')
    page.data.photos = ['a.jpg', 'b.jpg', 'c.jpg']
    page.removePhoto({ currentTarget: { dataset: { idx: '1' } } })
    expect(page.data.photos).toEqual(['a.jpg', 'c.jpg'])

    const day30 = formatDate(addDays(new Date(), 30))
    const day31 = formatDate(addDays(new Date(), 31))
    page.pickDate({ detail: { value: day30 } })
    expect(page.data.form.date).toBe(day30)
    page.pickDate({ detail: { value: day31 } })
    expect(page.data.form.date).toBe(day30)
    expect(page._toasts[page._toasts.length - 1].title).toBe('上门日期需在今天至30天内')
    expect(isDateWithinDays(day30, 30, new Date())).toBe(true)
    expect(isDateWithinDays(day31, 30, new Date())).toBe(false)
  })

  test('第30个本地日的晚上时段可以提交,第31个本地日提交被拒', async () => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 7, 20, 10, 0, 0))
    const day30 = formatDate(addDays(new Date(), 30))
    const day31 = formatDate(addDays(new Date(), 31))
    const makeForm = date => ({
      category: 'repair', desc: '空调不制冷需要上门检查', address: '某小区', addressDetail: '',
      location: { latitude: 23, longitude: 113 }, cityName: '广州市', date,
      slot: '晚上 (18-21点)', slotKey: 'evening', phone: '13800138000', contactName: ''
    })
    const cloud = {
      uploadFile: jest.fn(async () => ({ fileID: 'unused' })),
      callFunction: jest.fn(async ({ name }) => name === 'publishOrder'
        ? { result: { ok: true, orderId: 'o-day30' } }
        : { result: { ok: true } })
    }
    const { page, wx } = mountPage('miniprogram/pages/publish/publish.js', {
      wx: { cloud }, app: { getUser: jest.fn(async () => ({})), globalData: { openid: 'open-1' } }
    })
    page.onLoad()
    page.data.form = makeForm(day30)
    await page.submit()
    expect(cloud.callFunction).toHaveBeenCalledWith(expect.objectContaining({
      name: 'publishOrder'
    }))

    const secondCloud = { callFunction: jest.fn() }
    const second = mountPage('miniprogram/pages/publish/publish.js', {
      wx: { cloud: secondCloud }, app: { getUser: jest.fn(async () => ({})), globalData: { openid: 'open-1' } }
    })
    second.page.data.form = makeForm(day31)
    await second.page.submit()
    expect(secondCloud.callFunction).not.toHaveBeenCalled()
    expect(second.wx.showToast).toHaveBeenCalledWith({
      title: '上门日期需在今天至30天内', icon: 'none'
    })
    expect(wx.redirectTo).not.toHaveBeenCalled()
  })

  test('chooseMedia 和 chooseLocation 的权限失败都可见反馈', () => {
    const { page, wx } = mountPage('miniprogram/pages/publish/publish.js')
    page.addPhoto()
    wx.chooseMedia.mock.calls[0][0].fail({ errMsg: 'chooseMedia:fail auth deny' })
    expect(wx.showToast).toHaveBeenCalledWith({
      title: '无法打开相册/相机,请检查小程序权限设置', icon: 'none'
    })

    page.chooseLocation()
    wx.chooseLocation.mock.calls[0][0].fail({ errMsg: 'chooseLocation:fail auth deny' })
    expect(wx.showModal).toHaveBeenCalledWith(expect.objectContaining({ title: '需要位置权限' }))
  })

  test('WXML 暴露照片删除控件和日期上界', () => {
    const wxml = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/publish/publish.wxml'), 'utf8')
    expect(wxml).toContain('catchtap="removePhoto"')
    expect(wxml).toContain('end="{{maxDate}}"')
  })

  test('商品图片长按删除控件传递索引', () => {
    const wxml = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/publishListing/publishListing.wxml'), 'utf8')
    expect(wxml).toContain('bindlongpress="removePhoto"')
    expect(wxml).toContain('bindlongpress="removePhoto" data-src="{{item}}" data-idx="{{index}}"')
    const { page } = mountPage('miniprogram/pages/publishListing/publishListing.js')
    page.data.photos = ['a.jpg', 'b.jpg']
    page.removePhoto({ currentTarget: { dataset: { idx: '1', src: 'b.jpg' } } })
    expect(page.data.photos).toEqual(['a.jpg'])
  })
})

describe('商品管理页返回失效刷新', () => {
  test('首次 onShow 不重复加载,从详情返回时刷新第一页', () => {
    const { page } = mountPage('miniprogram/pages/myListings/myListings.js')
    page.loadPage = jest.fn(() => Promise.resolve())
    page.onLoad()
    expect(page.loadPage).toHaveBeenCalledTimes(1)
    page.onShow()
    expect(page.loadPage).toHaveBeenCalledTimes(1)
    page.onShow()
    expect(page.loadPage).toHaveBeenCalledTimes(2)
    expect(page.data.loaded).toBe(false)
  })

  test('旧列表响应较晚返回时,不能覆盖返回后的新列表', async () => {
    const oldList = deferred()
    const newList = deferred()
    let call = 0
    const cloud = {
      callFunction: jest.fn(() => {
        call += 1
        return call === 1 ? oldList.promise : newList.promise
      })
    }
    const { page } = mountPage('miniprogram/pages/myListings/myListings.js', { wx: { cloud } })
    const oldLoad = page.loadPage(0)
    const newLoad = page.refresh()
    const listing = id => ({
      _id: id, status: 'on_sale', condition: 'new', unitType: 'wall', hp: 'hp1',
      title: id, priceYuan: 100
    })
    newList.resolve({ result: { data: [listing('new')], hasMore: false } })
    await newLoad
    oldList.resolve({ result: { data: [listing('old')], hasMore: false } })
    await oldLoad
    expect(page.data.listings.map(item => item._id)).toEqual(['new'])
  })
})

describe('提交页隐藏期间状态收敛与商品上传复用', () => {
  test('发单云函数在页面隐藏期间成功,返回后仍恢复按钮并安全跳转', async () => {
    jest.useFakeTimers()
    const publish = deferred()
    const cloud = {
      uploadFile: jest.fn(async () => ({ fileID: 'unused' })),
      callFunction: jest.fn(({ name }) => name === 'publishOrder' ? publish.promise : Promise.resolve({ result: { ok: true } }))
    }
    const { page, wx } = mountPage('miniprogram/pages/publish/publish.js', {
      wx: { cloud },
      app: { getUser: jest.fn(async () => ({})), globalData: { openid: 'open-1' } }
    })
    page._pageVisible = true
    page.data.form = {
      category: 'repair', desc: '空调不制冷需要上门检查', address: '某小区', addressDetail: '',
      location: { latitude: 23, longitude: 113 }, cityName: '广州市',
      date: FUTURE_DATE, slot: '上午 (8-12点)', slotKey: 'morning',
      phone: '13800138000', contactName: ''
    }
    const submitting = page.submit()
    expect(page.data.submitting).toBe(true)
    page.onHide()
    publish.resolve({ result: { ok: true, orderId: 'o-hidden' } })
    await submitting
    expect(page.data.submitting).toBe(false)
    expect(wx.redirectTo).not.toHaveBeenCalled()
    page.onShow()
    jest.advanceTimersByTime(800)
    expect(wx.redirectTo).toHaveBeenCalledWith({ url: '/pages/orderDetail/orderDetail?id=o-hidden' })
  })

  test('入驻云函数在页面隐藏期间成功,finally 仍清理 submitting 并在返回后导航', async () => {
    jest.useFakeTimers()
    const apply = deferred()
    const cloud = {
      uploadFile: jest.fn(async ({ filePath }) => ({ fileID: `cloud://qual/${filePath}` })),
      callFunction: jest.fn(({ name }) => name === 'applyMaster' ? apply.promise : Promise.resolve({ result: { ok: true } })),
      deleteFile: jest.fn(async () => ({}))
    }
    const { page, wx } = mountPage('miniprogram/pages/masterApply/masterApply.js', {
      wx: { cloud },
      app: { getUser: jest.fn(async () => ({})), globalData: { openid: 'open-1' } }
    })
    page._pageVisible = true
    page.data.form = {
      realName: '李师傅', phone: '13800138000', serviceCity: '广州市',
      categories: ['repair'], intro: '', companyName: ''
    }
    page.data.quals.idFront = 'front.jpg'
    page.data.quals.idBack = 'back.jpg'
    page.data.agreed = true
    const submitting = page.submit()
    await flushPromises()
    page.onHide()
    apply.resolve({ result: { ok: true } })
    await submitting
    expect(page.data.submitting).toBe(false)
    expect(wx.switchTab).not.toHaveBeenCalled()
    page.onShow()
    jest.advanceTimersByTime(900)
    expect(wx.switchTab).toHaveBeenCalledWith({ url: '/pages/pool/pool' })
  })

  test('入驻成功后身份刷新失败也保留成功结果,隐藏返回不能重复提交', async () => {
    jest.useFakeTimers()
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    const apply = deferred()
    const cloud = {
      uploadFile: jest.fn(async ({ filePath }) => ({ fileID: `cloud://qual/${filePath}` })),
      callFunction: jest.fn(({ name }) => name === 'applyMaster'
        ? apply.promise
        : Promise.resolve({ result: { ok: true } })),
      deleteFile: jest.fn(async () => ({}))
    }
    const app = {
      getUser: jest.fn()
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new Error('identity refresh timeout')),
      globalData: { openid: 'open-1' }
    }
    const { page, wx } = mountPage('miniprogram/pages/masterApply/masterApply.js', {
      wx: { cloud }, app
    })
    await page.onLoad()
    page._pageVisible = true
    page.data.form = {
      realName: '李师傅', phone: '13800138000', serviceCity: '广州市',
      categories: ['repair'], intro: '', companyName: ''
    }
    page.data.quals.idFront = 'front.jpg'
    page.data.quals.idBack = 'back.jpg'
    page.data.agreed = true
    const submitting = page.submit()
    await flushPromises()
    page.onHide()
    apply.resolve({ result: { ok: true } })
    await submitting
    expect(page.data.submitting).toBe(false)
    expect(page._successResult).toEqual({ ok: true })
    expect(cloud.callFunction.mock.calls.filter(call => call[0].name === 'applyMaster')).toHaveLength(1)

    await page.submit()
    expect(cloud.callFunction.mock.calls.filter(call => call[0].name === 'applyMaster')).toHaveLength(1)
    page.onShow()
    jest.advanceTimersByTime(900)
    expect(wx.switchTab).toHaveBeenCalledWith({ url: '/pages/pool/pool' })
    errorSpy.mockRestore()
  })

  test('头像旧换链晚到时不能覆盖刚更新的新头像', async () => {
    const oldURL = deferred()
    let userCount = 0
    const app = {
      getUser: jest.fn(() => {
        userCount += 1
        return Promise.resolve(userCount === 1
          ? { user: {}, master: { status: 'approved', avatarPhoto: 'old-file' } }
          : { user: {}, master: { status: 'approved', avatarPhoto: 'new-file' } })
      }),
      globalData: { openid: 'open-1' }
    }
    const cloud = {
      getTempFileURL: jest.fn(() => oldURL.promise),
      chooseMedia: jest.fn(async () => ({ tempFiles: [{ tempFilePath: 'new.jpg' }] })),
      uploadFile: jest.fn(async () => ({ fileID: 'new-file' })),
      callFunction: jest.fn(({ name }) => name === 'registerUpload'
        ? Promise.resolve({ result: { ok: true } })
        : Promise.resolve({ result: { ok: true, avatarUrl: 'new-url' } }))
    }
    const { page } = mountPage('miniprogram/pages/mine/mine.js', {
      wx: { cloud, chooseMedia: cloud.chooseMedia }, app
    })
    page.data.isApprovedMaster = true
    page.onShow()
    await flushPromises()
    expect(cloud.getTempFileURL).toHaveBeenCalledWith({ fileList: ['old-file'] })

    await page.changeAvatar()
    expect(page.data.avatarUrl).toBe('new-url')
    oldURL.resolve({ fileList: [{ tempFileURL: 'old-url' }] })
    await flushPromises()
    expect(page.data.avatarUrl).toBe('new-url')
  })

  test('发单超时后不改图不重复上传,同一 requestId/照片快照复用 fileID', async () => {
    jest.useFakeTimers()
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    let publishCount = 0
    const payloads = []
    const cloud = {
      uploadFile: jest.fn(async ({ cloudPath }) => ({ fileID: cloudPath })),
      callFunction: jest.fn(({ name, data }) => {
        if (name === 'registerUpload') return Promise.resolve({ result: { ok: true } })
        publishCount += 1
        payloads.push(data)
        return publishCount === 1
          ? Promise.reject(new Error('client timeout'))
          : Promise.resolve({ result: { ok: true, orderId: 'o-reused' } })
      })
    }
    const { page, wx } = mountPage('miniprogram/pages/publish/publish.js', {
      wx: { cloud }, app: { getUser: jest.fn(async () => ({})), globalData: { openid: 'open-1' } }
    })
    page.onLoad()
    page.data.form = {
      category: 'repair', desc: '空调不制冷需要上门检查', address: '某小区', addressDetail: '',
      location: { latitude: 23, longitude: 113 }, cityName: '广州市', date: FUTURE_DATE,
      slot: '上午 (8-12点)', slotKey: 'morning', phone: '13800138000', contactName: ''
    }
    page.data.photos = ['a.jpg', 'b.jpg', 'c.jpg']
    await page.submit()
    const requestId = page._requestId
    const firstPaths = wx.cloud.uploadFile.mock.calls.map(call => call[0].cloudPath)
    await page.submit()
    expect(payloads[1].requestId).toBe(requestId)
    expect(page._requestId).toBeNull()
    expect(wx.cloud.uploadFile).toHaveBeenCalledTimes(3)
    expect(firstPaths[0]).toContain(`/${requestId}/revision-1/0.`)
    expect(payloads[1].photos).toEqual(payloads[0].photos)
    jest.advanceTimersByTime(800)
    errorSpy.mockRestore()
  })

  test('发单超时后改图使用新 revision 路径,requestId 不变且旧 fileID 保留历史', async () => {
    jest.useFakeTimers()
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    let publishCount = 0
    const payloads = []
    const cloud = {
      uploadFile: jest.fn(async ({ cloudPath }) => ({ fileID: cloudPath })),
      callFunction: jest.fn(({ name, data }) => {
        if (name === 'registerUpload') return Promise.resolve({ result: { ok: true } })
        publishCount += 1
        payloads.push(data)
        return publishCount === 1
          ? Promise.reject(new Error('client timeout'))
          : Promise.resolve({ result: { ok: true, orderId: 'o-changed' } })
      })
    }
    const { page, wx } = mountPage('miniprogram/pages/publish/publish.js', {
      wx: { cloud }, app: { getUser: jest.fn(async () => ({})), globalData: { openid: 'open-1' } }
    })
    page.onLoad()
    page.data.form = {
      category: 'repair', desc: '空调不制冷需要上门检查', address: '某小区', addressDetail: '',
      location: { latitude: 23, longitude: 113 }, cityName: '广州市', date: FUTURE_DATE,
      slot: '上午 (8-12点)', slotKey: 'morning', phone: '13800138000', contactName: ''
    }
    page.data.photos = ['a.jpg', 'b.jpg', 'c.jpg']
    await page.submit()
    const requestId = page._requestId
    const firstPaths = wx.cloud.uploadFile.mock.calls.map(call => call[0].cloudPath)
    const firstIDs = payloads[0].photos
    expect(page._uploadHistoryFileIDs).toEqual(expect.arrayContaining(firstIDs))
    page.data.photos = ['changed.jpg', 'changed-2.jpg', 'changed-3.jpg']
    await page.submit()
    const secondPaths = wx.cloud.uploadFile.mock.calls.slice(3).map(call => call[0].cloudPath)
    expect(payloads[1].requestId).toBe(requestId)
    expect(page._requestId).toBeNull()
    expect(secondPaths.some(p => firstPaths.includes(p))).toBe(false)
    expect(secondPaths[0]).toContain(`/${requestId}/revision-2/0.`)
    expect(payloads[1].photos).not.toEqual(firstIDs)
    jest.advanceTimersByTime(800)
    errorSpy.mockRestore()
  })

  test('商品发布重试复用同一 requestId 的照片 fileID,不重复上传', async () => {
    jest.useFakeTimers()
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    let publishCount = 0
    const payloads = []
    const cloud = {
      uploadFile: jest.fn(async ({ filePath, cloudPath }) => ({ fileID: `cloud://listing/${cloudPath}/${filePath}` })),
      callFunction: jest.fn(({ name, data }) => {
        if (name === 'registerUpload') return Promise.resolve({ result: { ok: true } })
        publishCount += 1
        payloads.push(data)
        return publishCount === 1
          ? Promise.reject(new Error('client timeout'))
          : Promise.resolve({ result: { ok: true, listingId: 'l-reused' } })
      })
    }
    const { page, wx } = mountPage('miniprogram/pages/publishListing/publishListing.js', {
      wx: { cloud },
      app: { getUser: jest.fn(async () => ({ master: { status: 'approved' } })), globalData: { openid: 'open-1' } }
    })
    page.onLoad()
    page.data.form = {
      condition: 'new', unitType: 'wall', hp: 'hp1', usedGrade: '', usedYears: '',
      brand: '格力', title: '格力新机', desc: '这是一个足够长的商品描述文本', price: '1000'
    }
    page.data.photos = ['a.jpg', 'b.jpg', 'c.jpg']
    await page.submit()
    expect(page.data.submitting).toBe(false)
    expect(wx.cloud.uploadFile).toHaveBeenCalledTimes(3)
    const firstUploadPath = wx.cloud.uploadFile.mock.calls[0][0].cloudPath
    expect(firstUploadPath).toContain(`/${page._requestId}/revision-1/0.`)
    await page.submit()
    expect(wx.cloud.uploadFile).toHaveBeenCalledTimes(3)
    expect(payloads[1].photos).toEqual(payloads[0].photos)
    expect(page._requestId).toBeNull()
    expect(page._photoUploadCache).toBeNull()
    jest.advanceTimersByTime(800)
    errorSpy.mockRestore()
  })

  test('商品返回 unknown 响应时不失效缓存,同快照重试复用 fileID', async () => {
    jest.useFakeTimers()
    let publishCount = 0
    const payloads = []
    const cloud = {
      uploadFile: jest.fn(async ({ filePath, cloudPath }) => ({ fileID: `cloud://listing/${cloudPath}/${filePath}` })),
      callFunction: jest.fn(({ name, data }) => {
        if (name === 'registerUpload') return Promise.resolve({ result: { ok: true } })
        publishCount += 1
        payloads.push(data)
        return publishCount === 1
          ? Promise.resolve({ result: { ok: false, unknown: true, msg: '发布状态未知,请重试' } })
          : Promise.resolve({ result: { ok: true, listingId: 'l-response-unknown-retry' } })
      })
    }
    const { page } = mountPage('miniprogram/pages/publishListing/publishListing.js', {
      wx: { cloud },
      app: { getUser: jest.fn(async () => ({ master: { status: 'approved' } })), globalData: { openid: 'open-1' } }
    })
    page.onLoad()
    page.data.form = {
      condition: 'new', unitType: 'wall', hp: 'hp1', usedGrade: '', usedYears: '',
      brand: '格力', title: '格力新机', desc: '这是一个足够长的商品描述文本', price: '1000'
    }
    page.data.photos = ['a.jpg', 'b.jpg', 'c.jpg']

    await page.submit()
    const requestId = page._requestId
    const firstIDs = payloads[0].photos
    expect(page._photoUploadCache.invalid).toBe(false)
    expect(page._requestId).toBe(requestId)

    await page.submit()
    expect(cloud.uploadFile).toHaveBeenCalledTimes(3)
    expect(payloads[1].photos).toEqual(firstIDs)
    expect(page._requestId).toBeNull()
    jest.advanceTimersByTime(800)
  })

  test('商品超时后改图使用新 revision 路径,requestId 不变且不覆盖旧对象', async () => {
    jest.useFakeTimers()
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    let publishCount = 0
    const payloads = []
    const cloud = {
      uploadFile: jest.fn(async ({ filePath, cloudPath }) => ({ fileID: `cloud://listing/${cloudPath}/${filePath}` })),
      callFunction: jest.fn(({ name, data }) => {
        if (name === 'registerUpload') return Promise.resolve({ result: { ok: true } })
        publishCount += 1
        payloads.push(data)
        return publishCount === 1
          ? Promise.reject(new Error('client timeout'))
          : Promise.resolve({ result: { ok: true, listingId: 'l-changed' } })
      })
    }
    const { page, wx } = mountPage('miniprogram/pages/publishListing/publishListing.js', {
      wx: { cloud },
      app: { getUser: jest.fn(async () => ({ master: { status: 'approved' } })), globalData: { openid: 'open-1' } }
    })
    page.onLoad()
    page.data.form = {
      condition: 'new', unitType: 'wall', hp: 'hp1', usedGrade: '', usedYears: '',
      brand: '格力', title: '格力新机', desc: '这是一个足够长的商品描述文本', price: '1000'
    }
    page.data.photos = ['a.jpg', 'b.jpg', 'c.jpg']
    await page.submit()
    const requestId = page._requestId
    const firstPaths = wx.cloud.uploadFile.mock.calls.map(call => call[0].cloudPath)

    page.data.photos = ['changed.jpg', 'changed-2.jpg', 'changed-3.jpg']
    await page.submit()
    const secondPaths = wx.cloud.uploadFile.mock.calls.slice(3).map(call => call[0].cloudPath)
    expect(payloads[1].requestId).toBe(requestId)
    expect(page._requestId).toBeNull()
    expect(secondPaths).toHaveLength(3)
    expect(secondPaths.some(p => firstPaths.includes(p))).toBe(false)
    expect(secondPaths[0]).toContain(`/${requestId}/revision-2/0.`)
    expect(payloads[1].photos).not.toEqual(payloads[0].photos)
    jest.advanceTimersByTime(800)
    errorSpy.mockRestore()
  })

  test('商品明确业务拒绝会失效照片缓存,但保留旧 fileID history 并重新上传', async () => {
    jest.useFakeTimers()
    let publishCount = 0
    const payloads = []
    const cloud = {
      uploadFile: jest.fn(async ({ filePath, cloudPath }) => ({ fileID: `cloud://listing/${cloudPath}/${filePath}` })),
      callFunction: jest.fn(({ name, data }) => {
        if (name === 'registerUpload') return Promise.resolve({ result: { ok: true } })
        publishCount += 1
        payloads.push(data)
        return publishCount === 1
          ? Promise.resolve({ result: { ok: false, msg: '照片校验失败' } })
          : Promise.resolve({ result: { ok: true, listingId: 'l-after-reject' } })
      })
    }
    const { page } = mountPage('miniprogram/pages/publishListing/publishListing.js', {
      wx: { cloud },
      app: { getUser: jest.fn(async () => ({ master: { status: 'approved' } })), globalData: { openid: 'open-1' } }
    })
    page.onLoad()
    page.data.form = {
      condition: 'new', unitType: 'wall', hp: 'hp1', usedGrade: '', usedYears: '',
      brand: '格力', title: '格力新机', desc: '这是一个足够长的商品描述文本', price: '1000'
    }
    page.data.photos = ['a.jpg', 'b.jpg', 'c.jpg']
    await page.submit()
    const firstIDs = payloads[0].photos
    expect(page._photoUploadCache.invalid).toBe(true)
    expect(page._uploadHistory).toEqual(expect.arrayContaining(firstIDs))

    await page.submit()
    expect(page._requestId).toBeNull()
    expect(page._photoUploadCache).toBeNull()
    expect(cloud.uploadFile).toHaveBeenCalledTimes(6)
    expect(payloads[1].photos).not.toEqual(firstIDs)
    jest.advanceTimersByTime(800)
  })

  test('商品成功后导航失败,计时器已执行时重复点击只重试导航不再上传/发云函数', async () => {
    jest.useFakeTimers()
    const payloads = []
    const cloud = {
      uploadFile: jest.fn(async ({ filePath, cloudPath }) => ({ fileID: `cloud://listing/${cloudPath}/${filePath}` })),
      callFunction: jest.fn(({ name, data }) => {
        if (name === 'registerUpload') return Promise.resolve({ result: { ok: true } })
        payloads.push(data)
        return Promise.resolve({ result: { ok: true, listingId: 'l-navigation-retry' } })
      })
    }
    const { page, wx } = mountPage('miniprogram/pages/publishListing/publishListing.js', {
      wx: { cloud },
      app: { getUser: jest.fn(async () => ({ master: { status: 'approved' } })), globalData: { openid: 'open-1' } }
    })
    let redirectAttempts = 0
    wx.redirectTo.mockImplementation(options => {
      redirectAttempts += 1
      if (options.fail) options.fail({ errMsg: 'redirect failed (injected)' })
    })
    page.onLoad()
    page.data.form = {
      condition: 'new', unitType: 'wall', hp: 'hp1', usedGrade: '', usedYears: '',
      brand: '格力', title: '格力新机', desc: '这是一个足够长的商品描述文本', price: '1000'
    }
    page.data.photos = ['a.jpg', 'b.jpg', 'c.jpg']

    await page.submit()
    expect(page._publishSucceeded).toBe(true)
    expect(page._requestId).toBeNull()
    expect(cloud.uploadFile).toHaveBeenCalledTimes(3)
    expect(payloads).toHaveLength(1)

    jest.advanceTimersByTime(800)
    expect(redirectAttempts).toBe(1)
    expect(page._successResult).toEqual(expect.objectContaining({ listingId: 'l-navigation-retry' }))

    await page.submit()
    expect(cloud.uploadFile).toHaveBeenCalledTimes(3)
    expect(payloads).toHaveLength(1)
    jest.advanceTimersByTime(800)
    expect(redirectAttempts).toBe(2)
    expect(cloud.callFunction.mock.calls.filter(call => call[0].name === 'publishListing')).toHaveLength(1)
  })

  test('跨照片快照的登记队列按每批最多6个重试且保留全部历史', async () => {
    const registrations = []
    const cloud = {
      callFunction: jest.fn(({ name, data }) => {
        if (name !== 'registerUpload') return Promise.resolve({ result: { ok: true } })
        registrations.push(data.fileIDs.slice())
        return Promise.resolve({ result: { ok: true } })
      })
    }
    const { page } = mountPage('miniprogram/pages/publishListing/publishListing.js', {
      wx: { cloud }, app: { getUser: jest.fn(async () => ({ master: { status: 'approved' } })) }
    })
    page.onLoad()
    const history = Array.from({ length: 13 }, (_, i) => `cloud://listing/open-1/request/revision-1/${i}.jpg`)
    page._pendingUploadFileIDs = history.slice()
    page._uploadHistory = history.slice()

    await page.registerPendingUploads(page._photoUploadCache)
    expect(registrations.map(batch => batch.length)).toEqual([6, 6, 1])
    expect(registrations.flat()).toEqual(history)
    expect(page._pendingUploadFileIDs).toEqual([])
    expect(page._uploadHistory).toEqual(history)
  })

  test('部分上传后登记失败,改图重试仍补登记旧 fileID 且不丢追踪', async () => {
    jest.useFakeTimers()
    let uploadCount = 0
    let registerCount = 0
    const registrations = []
    const cloud = {
      uploadFile: jest.fn(async ({ filePath }) => {
        uploadCount += 1
        if (filePath === 'b.jpg' && uploadCount === 2) throw new Error('upload failed')
        return { fileID: `cloud://listing/${filePath}` }
      }),
      callFunction: jest.fn(({ name, data }) => {
        if (name === 'registerUpload') {
          registerCount += 1
          registrations.push(data.fileIDs.slice())
          return registerCount === 1
            ? Promise.reject(new Error('register unavailable'))
            : Promise.resolve({ result: { ok: true } })
        }
        return Promise.resolve({ result: { ok: true, listingId: 'l-after-retry' } })
      })
    }
    const { page } = mountPage('miniprogram/pages/publishListing/publishListing.js', {
      wx: { cloud },
      app: { getUser: jest.fn(async () => ({ master: { status: 'approved' } })), globalData: { openid: 'open-1' } }
    })
    page.onLoad()
    page.data.form = {
      condition: 'new', unitType: 'wall', hp: 'hp1', usedGrade: '', usedYears: '',
      brand: '格力', title: '格力新机', desc: '这是一个足够长的商品描述文本', price: '1000'
    }
    page.data.photos = ['a.jpg', 'b.jpg', 'c.jpg']
    await page.submit()
    expect(page._photoUploadCache.fileIDs).toEqual(['cloud://listing/a.jpg'])
    expect(page._photoUploadCache.registeredCount).toBe(0)

    // 改图会切换本地缓存 key,但旧的未登记 fileID 必须跟随队列一并补登记。
    page.data.photos = ['changed.jpg', 'changed-2.jpg', 'changed-3.jpg']
    await page.submit()
    expect(registrations[1]).toEqual([
      'cloud://listing/a.jpg', 'cloud://listing/changed.jpg',
      'cloud://listing/changed-2.jpg', 'cloud://listing/changed-3.jpg'
    ])
    expect(page._pendingUploadFileIDs).toEqual([])
    jest.advanceTimersByTime(800)
  })
})
