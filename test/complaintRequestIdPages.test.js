// 新客户端在云调用超时后保留同一投诉草稿与 requestId,换文案才换业务键。

function mountPage(modulePath, method, id) {
  jest.resetModules()
  let config
  const calls = []
  let modal
  global.Page = value => { config = value }
  global.getApp = () => ({ getUser: async () => ({}) })
  global.wx = {
    showModal(options) { modal = options },
    showToast() {},
    cloud: {
      callFunction({ name, data }) {
        calls.push({ name, data })
        return Promise.reject(new Error('cloud function timeout'))
      }
    }
  }
  require(modulePath)
  const page = Object.create(config)
  page.data = JSON.parse(JSON.stringify(config.data))
  page.data.id = id
  page.setData = patch => Object.assign(page.data, patch)
  return { page, calls, open: () => modal }
}

afterEach(() => {
  delete global.Page
  delete global.getApp
  delete global.wx
})

describe('投诉 requestId 客户端重试', () => {
  test.each([
    ['订单详情', '../miniprogram/pages/orderDetail/orderDetail', 'complain', 'o1'],
    ['商品详情', '../miniprogram/pages/listingDetail/listingDetail', 'report', 'l1']
  ])('%s:超时重试复用键,换内容生成新键', async (_label, modulePath, method, id) => {
    const { page, calls, open } = mountPage(modulePath, method, id)
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

    page[method]()
    await open().success({ confirm: true, content: '商品或服务存在问题' })
    const firstId = calls[0].data.requestId
    expect(firstId).toEqual(expect.any(String))
    expect(page.data.complaintRequestId).toBe(firstId)

    page[method]()
    await open().success({ confirm: true, content: '商品或服务存在问题' })
    expect(calls[1].data.requestId).toBe(firstId)

    page[method]()
    await open().success({ confirm: true, content: '换一条新的投诉描述' })
    expect(calls[2].data.requestId).not.toBe(firstId)
    errSpy.mockRestore()
  })
})
