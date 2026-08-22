const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const ROOT = path.join(__dirname, '..')
const SCRIPT = path.join(ROOT, 'scripts', 'preflight.js')
const CONFIG_WRITER = path.join(ROOT, 'scripts', 'write-preflight-config.js')
const { EXPECTED_FUNCTIONS, parseArgs, runPreflight } = require('../scripts/preflight')

function copyFixture() {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'aircon-preflight-'))
  fs.cpSync(ROOT, fixture, {
    recursive: true,
    filter: source => {
      const rel = path.relative(ROOT, source)
      if (!rel || rel.startsWith('..')) return true
      const top = rel.split(path.sep)[0]
      return !['node_modules', '.git', '.tmp', '.npm-cache', 'coverage'].includes(top)
    }
  })
  return fixture
}

function configureFixture(fixture) {
  const projectPath = path.join(fixture, 'project.config.json')
  const project = JSON.parse(fs.readFileSync(projectPath, 'utf8'))
  project.appid = 'wx1234567890abcdef'
  fs.writeFileSync(projectPath, `${JSON.stringify(project, null, 2)}\n`)

  const configPath = path.join(fixture, 'miniprogram', 'utils', 'config.js')
  let config = fs.readFileSync(configPath, 'utf8')
  config = config
    .replace("'YOUR_CLOUD_ENV_ID'", "'prod-env-123'")
    .replace("'某某家电维修服务有限公司'", "'Fixture Aircon Service Co Ltd'")
    .replace("'13800000000'", "'13912345678'")
    .replace("TPL_NEW_ORDER: '',", "TPL_NEW_ORDER: 'tpl-new-order-1234',")
    .replace("TPL_ORDER_TAKEN: '',", "TPL_ORDER_TAKEN: 'tpl-order-taken-1234',")
    .replace("TPL_ORDER_FINISH: '',", "TPL_ORDER_FINISH: 'tpl-order-finish-1234',")
    .replace("TPL_ORDER_REJECTED: '',", "TPL_ORDER_REJECTED: 'tpl-order-rejected-1234',")
  fs.writeFileSync(configPath, config)

  ensurePublishOrderRequestId(fixture)
}

function ensurePublishOrderRequestId(fixture) {
  // Keep the positive fixture valid both before and after T0-01 lands. If the
  // copied code already proves the final contract, leave it untouched; only
  // the current baseline needs this local fixture-only contract shim.
  const initial = runPreflight({ rootDir: fixture })
  const requestIdCheck = initial.checks.find(check => check.id === 'observability.publishOrderRequestId')
  if (!requestIdCheck || requestIdCheck.status === 'pass') return

  const publishOrderPath = path.join(fixture, 'cloudfunctions', 'publishOrder', 'index.js')
  let publishOrder = fs.readFileSync(publishOrderPath, 'utf8')
  const publishPagePath = path.join(fixture, 'miniprogram', 'pages', 'publish', 'publish.js')
  let publishPage = fs.readFileSync(publishPagePath, 'utf8')
  if (/\brequestId\b/.test(publishOrder) || /\brequestId\b/.test(publishPage)) {
    throw new Error('publishOrder fixture has a requestId implementation that the preflight checker did not recognize')
  }

  const eventDestructure = publishOrder.match(/const \{([^}\n]+)\}\s*=\s*event/)
  if (!eventDestructure) throw new Error('publishOrder fixture lacks an event destructure anchor')
  publishOrder = publishOrder.replace(eventDestructure[0],
    `const {${eventDestructure[1]}, requestId } = event\n  if (typeof requestId !== 'string' || !requestId || requestId.length > 64) return bad('fixture request id required')`)
  if (!/const order = \{\s*/.test(publishOrder)) throw new Error('publishOrder fixture lacks an order persistence anchor')
  publishOrder = publishOrder.replace(/const order = \{\s*/, match => `${match}    requestId,\n`)
  fs.writeFileSync(publishOrderPath, publishOrder)
  if (!/const fileIDs = \[\]/.test(publishPage)) throw new Error('publish page fixture lacks request id creation anchor')
  publishPage = publishPage.replace('const fileIDs = []', "const fileIDs = []\n      const requestId = 'fixture-request-1234'")
  const callData = publishPage.match(/callFn\(\s*['"]publishOrder['"]\s*,\s*\{\s*/)
  if (!callData) throw new Error('publish page fixture lacks publishOrder call anchor')
  publishPage = publishPage.replace(callData[0], `${callData[0]}\n        requestId,`)
  fs.writeFileSync(publishPagePath, publishPage)
}

function removePublishOrderRequestIdAnchors(fixture) {
  for (const rel of [
    'cloudfunctions/publishOrder/index.js',
    'miniprogram/pages/publish/publish.js'
  ]) {
    const absolute = path.join(fixture, rel)
    const source = fs.readFileSync(absolute, 'utf8')
    fs.writeFileSync(absolute, source.replace(/\brequestId\b/g, 'requestToken'))
  }
}

function installLoggerBehaviorFixture(fixture) {
  const logger = `'use strict'

const crypto = require('crypto')
const seen = new WeakSet()
const namespace = process.env.LOG_NAMESPACE || 'fixture'

module.exports = (fn) => {
  const emit = (level, msg, fields) => {
    const safeFields = fields && typeof fields === 'object' ? fields : {}
    seen.add(safeFields)
    const eventId = crypto.createHash('sha256').update(\`\${namespace}:\${fn}:\${msg}\`).digest('hex').slice(0, 12)
    const record = { level, fn, msg, ts: new Date().toISOString(), eventId, ...(safeFields || {}) }
    console.log(Buffer.from(JSON.stringify(record), 'utf8').toString('utf8'))
  }
  return {
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields)
  }
}
`
  for (const name of EXPECTED_FUNCTIONS) {
    fs.writeFileSync(path.join(fixture, 'cloudfunctions', name, 'logger.js'), logger)
  }
  fs.writeFileSync(path.join(fixture, 'cloudfunctions', '_shared', 'logger.js'), logger)
}

function installDisallowedRequireFixture(fixture) {
  const logger = `'use strict'

const disallowed = require('fs')
module.exports = () => ({
  info: () => console.log(JSON.stringify({ level: 'info', fn: 'fixture', msg: String(disallowed), ts: new Date().toISOString() }))
})
`
  for (const name of EXPECTED_FUNCTIONS) {
    fs.writeFileSync(path.join(fixture, 'cloudfunctions', name, 'logger.js'), logger)
  }
  fs.writeFileSync(path.join(fixture, 'cloudfunctions', '_shared', 'logger.js'), logger)
}

function makeExternalConfigDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aircon-preflight-config-'))
  const secrets = {
    PREFLIGHT_APPID: 'wx1234567890abcdef',
    PREFLIGHT_CLOUD_ENV: 'secret-env-123',
    PREFLIGHT_COMPANY_NAME: 'Secret Fixture Company',
    PREFLIGHT_SERVICE_PHONE: '13912345678',
    PREFLIGHT_TPL_NEW_ORDER: 'secret-new-order-1234',
    PREFLIGHT_TPL_ORDER_TAKEN: 'secret-order-taken-1234',
    PREFLIGHT_TPL_ORDER_FINISH: 'secret-order-finish-1234',
    PREFLIGHT_TPL_ORDER_REJECTED: 'secret-order-rejected-1234'
  }
  const result = spawnSync(process.execPath, [CONFIG_WRITER, dir], {
    cwd: ROOT,
    encoding: 'utf8',
    env: Object.assign({}, process.env, secrets)
  })
  expect(result.status).toBe(0)
  if (process.platform !== 'win32') {
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
    expect(fs.statSync(path.join(dir, 'project.config.json')).mode & 0o777).toBe(0o600)
    expect(fs.statSync(path.join(dir, 'miniprogram', 'utils')).mode & 0o777).toBe(0o700)
    expect(fs.statSync(path.join(dir, 'miniprogram', 'utils', 'config.js')).mode & 0o777).toBe(0o600)
  }
  return { dir, secrets }
}

describe('deployment preflight', () => {
  let fixtures = []

  afterEach(() => {
    for (const fixture of fixtures) fs.rmSync(fixture, { recursive: true, force: true })
    fixtures = []
  })

  test('占位配置明确失败且不回显配置值', () => {
    const report = runPreflight({ rootDir: ROOT })
    expect(report.ok).toBe(false)
    expect(report.checks.find(check => check.id === 'config.appid').status).toBe('fail')
    expect(report.checks.find(check => check.id === 'config.values').status).toBe('fail')
    expect(report.checks.find(check => check.id === 'observability.publishOrderRequestId')).toBeDefined()
    expect(JSON.stringify(report)).not.toContain('YOUR_CLOUD_ENV_ID')
    expect(JSON.stringify(report)).not.toContain('13800000000')
  })

  test('独立负例移除 publishOrder requestId 锚点后明确失败', () => {
    const fixture = copyFixture()
    fixtures.push(fixture)
    configureFixture(fixture)
    removePublishOrderRequestIdAnchors(fixture)
    const report = runPreflight({ rootDir: fixture })
    const check = report.checks.find(item => item.id === 'observability.publishOrderRequestId')
    expect(check.status).toBe('fail')
    expect(check.details.missing).toEqual(expect.arrayContaining([
      'cloudfunctions/publishOrder/index.js:receive',
      'cloudfunctions/publishOrder/index.js:validate',
      'cloudfunctions/publishOrder/index.js:persist',
      'miniprogram/pages/publish/publish.js:send'
    ]))
  })

  test('临时配置通过同一套静态门禁', () => {
    const fixture = copyFixture()
    fixtures.push(fixture)
    configureFixture(fixture)
    const report = runPreflight({ rootDir: fixture })
    expect(report.ok).toBe(true)
    expect(report.summary.failed).toBe(0)
  })

  test('结构化 logger 通过导出行为验证而非固定源码表达式', () => {
    const fixture = copyFixture()
    fixtures.push(fixture)
    configureFixture(fixture)
    installLoggerBehaviorFixture(fixture)
    const report = runPreflight({ rootDir: fixture })
    expect(report.checks.find(check => check.id === 'observability.logger').status).toBe('pass')
    expect(report.ok).toBe(true)
  })

  test('logger 行为探针只允许 crypto，并拒绝其他 require', () => {
    const fixture = copyFixture()
    fixtures.push(fixture)
    configureFixture(fixture)
    installDisallowedRequireFixture(fixture)
    const report = runPreflight({ rootDir: fixture })
    const loggerCheck = report.checks.find(check => check.id === 'observability.logger')
    expect(loggerCheck.status).toBe('fail')
    expect(loggerCheck.details.reason).toBe('probe-error')
    expect(report.ok).toBe(false)
  })

  test('Node 20 runtime 基线在 fixture 中通过且 lockfile root metadata 同步', () => {
    const fixture = copyFixture()
    fixtures.push(fixture)
    configureFixture(fixture)
    const report = runPreflight({ rootDir: fixture })
    const runtimeCheck = report.checks.find(check => check.id === 'runtime.node20')
    expect(runtimeCheck.status).toBe('pass')

    const packageJson = JSON.parse(fs.readFileSync(path.join(fixture, 'package.json'), 'utf8'))
    const lock = JSON.parse(fs.readFileSync(path.join(fixture, 'package-lock.json'), 'utf8'))
    expect(packageJson.engines.node).toBe('>=20 <21')
    expect(lock.name).toBe(packageJson.name)
    expect(lock.packages[''].name).toBe(packageJson.name)
    expect(lock.packages[''].engines.node).toBe(packageJson.engines.node)
  })

  test('Node engines 漂移会阻断 runtime 基线', () => {
    const fixture = copyFixture()
    fixtures.push(fixture)
    configureFixture(fixture)
    const packagePath = path.join(fixture, 'package.json')
    const packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8'))
    packageJson.engines.node = '>=21 <22'
    fs.writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`)
    const report = runPreflight({ rootDir: fixture })
    const runtimeCheck = report.checks.find(check => check.id === 'runtime.node20')
    expect(runtimeCheck.status).toBe('fail')
    expect(runtimeCheck.details.invalid).toContain('package.json:engines.node')
  })

  test('workflow setup-node 漂移会阻断 runtime 基线', () => {
    const fixture = copyFixture()
    fixtures.push(fixture)
    configureFixture(fixture)
    const workflowPath = path.join(fixture, '.github', 'workflows', 'test.yml')
    const workflow = fs.readFileSync(workflowPath, 'utf8').replace('node-version: 20', 'node-version: 21')
    fs.writeFileSync(workflowPath, workflow)
    const report = runPreflight({ rootDir: fixture })
    const runtimeCheck = report.checks.find(check => check.id === 'runtime.node20')
    expect(runtimeCheck.status).toBe('fail')
    expect(runtimeCheck.details.invalid).toContain('.github/workflows/test.yml:setup-node.node-version')
  })

  test('--root 未指定 --config-root 时配置根跟随 root，显式值仍优先', () => {
    const root = path.join(os.tmpdir(), 'aircon-preflight-root')
    const configRoot = path.join(os.tmpdir(), 'aircon-preflight-config-root')
    expect(parseArgs(['--root', root])).toMatchObject({
      rootDir: path.resolve(root),
      configRoot: path.resolve(root)
    })
    expect(parseArgs(['--config-root', configRoot, '--root', root])).toMatchObject({
      rootDir: path.resolve(root),
      configRoot: path.resolve(configRoot)
    })
  })

  test('--config-root 只覆盖发布值，仓库 root 仍负责目录存在性', () => {
    const fixture = copyFixture()
    fixtures.push(fixture)
    configureFixture(fixture)
    const external = makeExternalConfigDir()
    fixtures.push(external.dir)

    const externalProjectPath = path.join(external.dir, 'project.config.json')
    const externalProject = JSON.parse(fs.readFileSync(externalProjectPath, 'utf8'))
    externalProject.miniprogramRoot = 'not-a-repository-root/'
    externalProject.cloudfunctionRoot = 'not-a-cloudfunction-root/'
    fs.writeFileSync(externalProjectPath, `${JSON.stringify(externalProject, null, 2)}\n`)

    expect(runPreflight({ rootDir: fixture, configRoot: external.dir }).ok).toBe(true)
    fs.rmSync(path.join(fixture, 'cloudfunctions'), { recursive: true, force: true })
    const report = runPreflight({ rootDir: fixture, configRoot: external.dir })
    expect(report.checks.find(check => check.id === 'config.projectRoots').status).toBe('fail')
    expect(report.checks.find(check => check.id === 'cloudfunctions.layout').status).toBe('fail')
  })

  test('release secrets 缺失时非零，错误不回显 secret 值', () => {
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aircon-preflight-missing-'))
    fixtures.push(outputDir)
    const sentinel = 'should-never-be-printed-secret'
    const env = Object.assign({}, process.env)
    for (const key of [
      'PREFLIGHT_APPID', 'PREFLIGHT_CLOUD_ENV', 'PREFLIGHT_COMPANY_NAME', 'PREFLIGHT_SERVICE_PHONE',
      'PREFLIGHT_TPL_NEW_ORDER', 'PREFLIGHT_TPL_ORDER_TAKEN', 'PREFLIGHT_TPL_ORDER_FINISH', 'PREFLIGHT_TPL_ORDER_REJECTED'
    ]) delete env[key]
    env.PREFLIGHT_COMPANY_NAME = ''
    env.PREFLIGHT_SECRET_SENTINEL = sentinel
    const result = spawnSync(process.execPath, [CONFIG_WRITER, outputDir], { cwd: ROOT, encoding: 'utf8', env })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('PREFLIGHT_APPID')
    expect(`${result.stdout}\n${result.stderr}`).not.toContain(sentinel)
  })

  test('release 配置写入与预检报告都不回显 secret 值', () => {
    const fixture = copyFixture()
    fixtures.push(fixture)
    configureFixture(fixture)
    const external = makeExternalConfigDir()
    fixtures.push(external.dir)
    const report = runPreflight({ rootDir: fixture, configRoot: external.dir })
    const serialized = JSON.stringify(report)
    for (const value of Object.values(external.secrets)) expect(serialized).not.toContain(value)

    const result = spawnSync(process.execPath, [SCRIPT, '--check', '--json', '--root', fixture, '--config-root', external.dir], {
      cwd: ROOT,
      encoding: 'utf8'
    })
    expect(result.status).toBe(0)
    for (const value of Object.values(external.secrets)) expect(`${result.stdout}\n${result.stderr}`).not.toContain(value)
  })

  test('删号 host-linked 组合索引从 manifest 去掉后会阻断预检', () => {
    const fixture = copyFixture()
    fixtures.push(fixture)
    configureFixture(fixture)
    const manifestPath = path.join(fixture, 'docs', 'DEPLOYMENT_PREFLIGHT.md')
    const manifest = fs.readFileSync(manifestPath, 'utf8')
    const stripped = manifest.replace(
      '{ "collection": "moderation_jobs", "fields": [["targetId", "asc"], ["_id", "asc"]] },\n',
      ''
    )
    expect(stripped).not.toBe(manifest)
    fs.writeFileSync(manifestPath, stripped)
    const report = runPreflight({ rootDir: fixture })
    expect(report.ok).toBe(false)
    const indexCheck = report.checks.find(check => check.id === 'manifest.indexes')
    expect(indexCheck.status).toBe('fail')
    expect(indexCheck.details.missing.join(' ')).toContain('moderation_jobs|targetId:asc,_id:asc')
  })

  test('权限声明漂移会阻断预检', () => {
    const fixture = copyFixture()
    fixtures.push(fixture)
    configureFixture(fixture)
    const configPath = path.join(fixture, 'cloudfunctions', 'publishOrder', 'config.json')
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    config.permissions.openapi = config.permissions.openapi.filter(api => api !== 'security.mediaCheckAsync')
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
    const report = runPreflight({ rootDir: fixture })
    expect(report.ok).toBe(false)
    const permissionCheck = report.checks.find(check => check.id === 'cloudfunctions.permissions')
    expect(permissionCheck.status).toBe('fail')
    expect(permissionCheck.details.invalid).toContain('publishOrder:missing security.mediaCheckAsync')
  })

  test('覆盖率门槛与 CI 命令缺失会阻断', () => {
    const fixture = copyFixture()
    fixtures.push(fixture)
    configureFixture(fixture)
    const packagePath = path.join(fixture, 'package.json')
    const packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8'))
    delete packageJson.jest.coverageThreshold
    packageJson.scripts['test:coverage'] = 'jest'
    fs.writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`)
    const workflowPath = path.join(fixture, '.github', 'workflows', 'test.yml')
    fs.writeFileSync(workflowPath, fs.readFileSync(workflowPath, 'utf8').replace('npm run test:coverage', 'npm test'))
    const report = runPreflight({ rootDir: fixture })
    expect(report.checks.find(check => check.id === 'quality.coverageThreshold').status).toBe('fail')
    expect(report.checks.find(check => check.id === 'quality.ciCommands').status).toBe('fail')
  })

  test('关联协议模块缺失或事件泄漏 PII 会阻断', () => {
    const fixture = copyFixture()
    fixtures.push(fixture)
    configureFixture(fixture)
    fs.writeFileSync(path.join(fixture, 'cloudfunctions', '_shared', 'observability.js'), `
module.exports = {
  EVENT_TYPES: { ORDER_PUBLISHED: 'order.published' },
  resolveRequestContext: () => ({ correlationId: 'c', requestId: 'r' }),
  attachIds: (result) => result,
  withIds: (ctx, fields) => fields,
  makeBusinessEvent: ({ fields }) => fields,
  makeOutboxRecord: () => ({ apiResult: 'accepted', delivered: true }),
  makeMetricSample: () => ({})
}
`)
    const report = runPreflight({ rootDir: fixture })
    const check = report.checks.find(item => item.id === 'observability.protocol')
    expect(check.status).toBe('fail')
    expect(check.details.invalid.some(item => item.includes('event-pii') || item.includes('outbox-delivery-claim'))).toBe(true)
  })

  test('--check --json 输出可解析且失败时返回非零', () => {
    const result = spawnSync(process.execPath, [SCRIPT, '--check', '--json'], { cwd: ROOT, encoding: 'utf8' })
    expect(result.status).toBe(1)
    const report = JSON.parse(result.stdout)
    expect(report.ok).toBe(false)
    expect(report.checks).toEqual(expect.any(Array))
    expect(result.stdout).not.toContain('YOUR_CLOUD_ENV_ID')
  })
})
