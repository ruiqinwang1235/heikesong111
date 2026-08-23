'use strict'

// 发布前静态门禁。这个脚本只读仓库文件，不连接微信、云开发或网络。
// --check 才是阻断模式；--json 只改变输出格式，通常与 --check 一起使用。
const fs = require('fs')
const path = require('path')
const vm = require('vm')

const DEFAULT_ROOT = path.resolve(__dirname, '..')
const MANIFEST_PATH = 'docs/DEPLOYMENT_PREFLIGHT.md'
const NODE_ENGINE_CONTRACT = '>=20 <21'
const CI_NODE_VERSION = '20'
const RUNTIME_WORKFLOWS = [
  '.github/workflows/test.yml',
  '.github/workflows/release-preflight.yml'
]

const EXPECTED_FUNCTIONS = [
  'admin', 'applyMaster', 'cancelOrder', 'complain', 'confirmOrder', 'cronTimeout',
  'finishOrder', 'getListings', 'getOrders', 'grabOrder', 'login', 'mediaCheckCallback',
  'publishListing', 'publishOrder', 'registerUpload', 'requestDeletion', 'submitReview',
  'updateListing', 'moderationWorker', 'invariantWorker'
]

const TEMPLATE_DEFINITIONS = [
  { clientKey: 'TPL_NEW_ORDER', serverKey: 'tplNewOrder', functionName: 'publishOrder' },
  { clientKey: 'TPL_ORDER_TAKEN', serverKey: 'tplOrderTaken', functionName: 'grabOrder' },
  { clientKey: 'TPL_ORDER_FINISH', serverKey: 'tplOrderFinish', functionName: 'finishOrder' },
  { clientKey: 'TPL_ORDER_REJECTED', serverKey: 'tplOrderRejected', functionName: 'confirmOrder' }
]

const REQUIRED_INDEXES = [
  { collection: 'orders', fields: [['status', 'asc'], ['cityKey', 'asc'], ['category', 'asc'], ['publishedAt', 'desc']] },
  { collection: 'orders', fields: [['status', 'asc'], ['moderationState', 'asc'], ['cityKey', 'asc'], ['category', 'asc'], ['publishedAt', 'desc']] },
  { collection: 'orders', fields: [['userOpenid', 'asc'], ['publishedAt', 'desc']] },
  { collection: 'orders', fields: [['userOpenid', 'asc'], ['_id', 'asc']] },
  { collection: 'orders', fields: [['masterOpenid', 'asc'], ['acceptedAt', 'desc']] },
  { collection: 'orders', fields: [['masterOpenid', 'asc'], ['_id', 'asc']] },
  { collection: 'orders', fields: [['status', 'asc'], ['publishedAt', 'asc']] },
  { collection: 'orders', fields: [['status', 'asc'], ['finishedAt', 'asc']] },
  { collection: 'masters', fields: [['openid', 'asc']] },
  { collection: 'masters', fields: [['openid', 'asc'], ['_id', 'asc']] },
  { collection: 'masters', fields: [['status', 'asc']] },
  { collection: 'masters', fields: [['status', 'asc'], ['cityKey', 'asc'], ['memberExpireAt', 'asc']] },
  { collection: 'masters', fields: [['status', 'asc'], ['cityKey', 'asc'], ['memberExpireAt', 'asc'], ['lastNotifiedAt', 'asc']] },
  { collection: 'reviews', fields: [['orderId', 'asc']] },
  { collection: 'complaints', fields: [['orderId', 'asc'], ['status', 'asc']] },
  { collection: 'complaints', fields: [['fromOpenid', 'asc'], ['createdAt', 'desc']] },
  { collection: 'listings', fields: [['status', 'asc'], ['createdAt', 'desc']] },
  { collection: 'listings', fields: [['status', 'asc'], ['moderationState', 'asc'], ['createdAt', 'desc']] },
  { collection: 'listings', fields: [['status', 'asc'], ['condition', 'asc'], ['createdAt', 'desc']] },
  { collection: 'listings', fields: [['sellerOpenid', 'asc'], ['createdAt', 'desc']] },
  { collection: 'listings', fields: [['sellerOpenid', 'asc'], ['_id', 'asc']] },
  { collection: 'listings', fields: [['removedBy', 'asc'], ['_id', 'asc']] },
  { collection: 'listings', fields: [['sellerOpenid', 'asc'], ['status', 'asc']] },
  { collection: 'contact_logs', fields: [['viewerOpenid', 'asc']] },
  { collection: 'moderation_jobs', fields: [['traceId', 'asc'], ['createdAt', 'asc']] },
  { collection: 'moderation_jobs', fields: [['status', 'asc'], ['nextRetryAt', 'asc'], ['_id', 'asc']] },
  { collection: 'moderation_jobs', fields: [['targetType', 'asc'], ['targetId', 'asc'], ['status', 'asc']] },
  { collection: 'moderation_jobs', fields: [['targetId', 'asc'], ['_id', 'asc']] },
  { collection: 'media_checks', fields: [['targetId', 'asc'], ['_id', 'asc']] },
  { collection: 'moderation_callback_inbox', fields: [['status', 'asc'], ['nextRetryAt', 'asc'], ['_id', 'asc']] },
  { collection: 'outbox_events', fields: [['targetId', 'asc'], ['targetVersion', 'asc'], ['status', 'asc']] },
  { collection: 'moderation_reviews', fields: [['jobId', 'asc'], ['_id', 'asc']] },
  { collection: 'orders', fields: [['disputeHold', 'asc'], ['_id', 'asc']] },
  { collection: 'orders', fields: [['disputeHold', 'asc'], ['disputeHoldUpdatedAt', 'desc'], ['_id', 'desc']] },
  { collection: 'complaints', fields: [['status', 'asc'], ['_id', 'asc']] },
  { collection: 'complaints', fields: [['status', 'asc'], ['createdAt', 'asc'], ['_id', 'asc']] },
  { collection: 'invariant_checks', fields: [['status', 'asc'], ['nextCheckAt', 'asc'], ['_id', 'asc']] },
  { collection: 'invariant_checks', fields: [['status', 'asc'], ['nextRetryAt', 'asc'], ['_id', 'asc']] },
  { collection: 'invariant_checks', fields: [['status', 'asc'], ['leaseUntil', 'asc'], ['_id', 'asc']] },
  { collection: 'invariant_checks', fields: [['targetType', 'asc'], ['targetId', 'asc']] },
  { collection: 'invariant_events', fields: [['checkId', 'asc'], ['_id', 'asc']] }
]

const REQUIRED_CALLBACK = {
  name: 'mediaCheckCallback',
  event: 'wxa_media_check',
  mode: 'hmac-adapter',
  auth: 'hmac-shared-secret',
  adapter: 'hmac-gateway',
  secretEnv: 'MODERATION_CALLBACK_HMAC_KEY',
  adapterRequired: true,
  clientCallable: false,
  requiredBeforeRelease: true
}

const REQUIRED_TRIGGER = {
  functionName: 'cronTimeout',
  name: 'hourly-timeout',
  type: 'timer',
  config: '0 0 * * * * *'
}

const REQUIRED_MODERATION_TRIGGER = {
  functionName: 'moderationWorker',
  name: 'moderation-minute',
  type: 'timer',
  config: '0 */1 * * * * *',
  source: 'cloud.timer',
  clientCallable: false
}

const REQUIRED_INVARIANT_TRIGGER = {
  functionName: 'invariantWorker',
  name: 'invariant-minute',
  type: 'timer',
  config: '0 */1 * * * * *',
  source: 'cloud.timer',
  clientCallable: false,
  slaClaimed: false,
  freshWindowMs: 5 * 60 * 1000
}

const GUARDED_LOGGER_FUNCTIONS = [
  'grabOrder', 'publishOrder', 'cronTimeout', 'publishListing', 'getListings', 'updateListing'
]

const REQUEST_ID_ANCHORS = {
  publishListing: ['requestId', 'listingId'],
  admin: ['requestId'],
  publishOrder: ['orderId', 'traceId', 'correlationId'],
  grabOrder: ['correlationId'],
  mediaCheckCallback: ['traceId']
}

const COVERAGE_THRESHOLD = { lines: 80, statements: 78, branches: 70, functions: 65 }
const REQUIRED_CI_COMMANDS = ['npm run lint', 'npm run test:coverage', 'sync-shared.js --check', 'preflight.js']
const OBSERVABILITY_FUNCTIONS = ['publishOrder', 'grabOrder']

const PLACEHOLDER_RE = /(?:touristappid|your[_ -]?cloud|todo|tbd|replace|placeholder|example|sample|xxxx|待填|占位|示例|某某|你的)/i

function filePath(rootDir, rel) {
  return path.join(rootDir, ...rel.split('/'))
}

function hasFile(rootDir, rel) {
  try {
    return fs.statSync(filePath(rootDir, rel)).isFile()
  } catch (e) {
    return false
  }
}

function readText(rootDir, rel) {
  try {
    return fs.readFileSync(filePath(rootDir, rel), 'utf8')
  } catch (e) {
    return null
  }
}

function readJson(rootDir, rel) {
  const source = readText(rootDir, rel)
  if (source === null) return { value: null, error: 'missing' }
  try {
    return { value: JSON.parse(source), error: null }
  } catch (e) {
    return { value: null, error: 'invalid-json' }
  }
}

function readConfigModule(rootDir, rel) {
  const source = readText(rootDir, rel)
  if (source === null) return { value: null, error: 'missing' }
  try {
    const moduleObject = { exports: {} }
    const script = new vm.Script(source, { filename: rel })
    script.runInNewContext({ module: moduleObject, exports: moduleObject.exports }, { timeout: 1000 })
    return { value: moduleObject.exports, error: null }
  } catch (e) {
    return { value: null, error: 'invalid-module' }
  }
}

// Probe the logger contract through its exported factory instead of matching a
// particular implementation expression.  This keeps the gate compatible with
// sanitisation/error-handling refactors while still proving that one emitted
// record is valid JSON and contains the required fixed fields.
function probeStructuredLogger(source, filename = 'logger.js') {
  if (source === null) return { ok: false, reason: 'missing' }
  const output = []
  const moduleObject = { exports: {} }
  const restrictedRequire = moduleName => {
    if (moduleName !== 'crypto') throw new Error('logger dependency is not allowed')
    return require('crypto')
  }
  const emptyEnv = Object.freeze({})
  const capturedConsole = {
    log: (...args) => output.push({ method: 'log', args }),
    warn: (...args) => output.push({ method: 'warn', args }),
    error: (...args) => output.push({ method: 'error', args })
  }
  const context = vm.createContext({
    module: moduleObject,
    exports: moduleObject.exports,
    console: capturedConsole,
    require: restrictedRequire,
    process: Object.freeze({ env: emptyEnv }),
    Buffer
  })

  try {
    new vm.Script(source, { filename }).runInContext(context, { timeout: 1000 })
    new vm.Script(`
      if (typeof module.exports !== 'function') throw new Error('logger export')
      const logger = module.exports('preflight')
      if (!logger || typeof logger.info !== 'function') throw new Error('logger info')
      logger.info('preflight probe', { orderId: 'preflight-order' })
    `, { filename: `${filename}:probe` }).runInContext(context, { timeout: 1000 })
  } catch (error) {
    return { ok: false, reason: 'probe-error' }
  }

  if (output.length !== 1 || output[0].args.length !== 1 || typeof output[0].args[0] !== 'string') {
    return { ok: false, reason: 'not-single-json-line' }
  }

  let record
  try {
    record = JSON.parse(output[0].args[0])
  } catch (error) {
    return { ok: false, reason: 'invalid-json' }
  }
  if (!isRecord(record) || record.level !== 'info' || typeof record.fn !== 'string' ||
    typeof record.msg !== 'string' || typeof record.ts !== 'string' || Number.isNaN(Date.parse(record.ts))) {
    return { ok: false, reason: 'fixed-fields' }
  }
  return { ok: true }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isPlaceholder(value) {
  return typeof value !== 'string' || !value.trim() || PLACEHOLDER_RE.test(value)
}

function sorted(values) {
  return [...values].sort()
}

function sameArray(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => item === b[index])
}

function indexKey(index) {
  if (!isRecord(index) || typeof index.collection !== 'string' || !Array.isArray(index.fields)) return null
  const fields = []
  for (const field of index.fields) {
    if (!Array.isArray(field) || field.length !== 2 || typeof field[0] !== 'string' || !['asc', 'desc'].includes(field[1])) return null
    fields.push(`${field[0]}:${field[1]}`)
  }
  return `${index.collection}|${fields.join(',')}`
}

function addCheck(checks, id, status, message, details) {
  const item = { id, status, message }
  if (details && Object.keys(details).length) item.details = details
  checks.push(item)
}

function compareSet(actual, expected) {
  const actualSet = new Set(actual)
  const expectedSet = new Set(expected)
  return {
    missing: expected.filter(item => !actualSet.has(item)),
    unexpected: actual.filter(item => !expectedSet.has(item))
  }
}

function parseManifest(rootDir, checks) {
  const source = readText(rootDir, MANIFEST_PATH)
  if (source === null) {
    addCheck(checks, 'manifest.file', 'fail', '部署声明文件缺失', { files: [MANIFEST_PATH] })
    return null
  }
  const match = source.match(/<!--\s*PREFLIGHT-MANIFEST\s*([\s\S]*?)\s*PREFLIGHT-MANIFEST\s*-->/)
  if (!match) {
    addCheck(checks, 'manifest.file', 'fail', '部署声明缺少机器可读 manifest', { files: [MANIFEST_PATH] })
    return null
  }
  try {
    const manifest = JSON.parse(match[1])
    addCheck(checks, 'manifest.file', 'pass', '部署声明文件与 manifest 可解析')
    return manifest
  } catch (e) {
    addCheck(checks, 'manifest.file', 'fail', '部署声明中的 manifest 不是有效 JSON', { files: [MANIFEST_PATH] })
    return null
  }
}

function checkManifest(manifest, checks) {
  const functions = manifest && Array.isArray(manifest.functions) ? manifest.functions : []
  const functionDiff = compareSet(functions, EXPECTED_FUNCTIONS)
  addCheck(
    checks,
    'manifest.functions',
    functionDiff.missing.length || functionDiff.unexpected.length ? 'fail' : 'pass',
    functionDiff.missing.length || functionDiff.unexpected.length
      ? '部署声明中的云函数清单与仓库约定不一致'
      : '部署声明覆盖全部预期云函数目录',
    Object.assign({}, functionDiff.missing.length ? { missing: functionDiff.missing } : {}, functionDiff.unexpected.length ? { unexpected: functionDiff.unexpected } : {})
  )

  const runtime = manifest && isRecord(manifest.runtime) ? manifest.runtime : {}
  const runtimeProblems = []
  if (runtime.nodeEngine !== NODE_ENGINE_CONTRACT) runtimeProblems.push('nodeEngine')
  if (runtime.workflowNodeVersion !== CI_NODE_VERSION) runtimeProblems.push('workflowNodeVersion')
  if (runtime.cloudFunctionRuntime !== 'verify-in-console-before-release') runtimeProblems.push('cloudFunctionRuntime')
  addCheck(
    checks,
    'manifest.runtime',
    runtimeProblems.length ? 'fail' : 'pass',
    runtimeProblems.length
      ? '部署声明缺少 Node 20 离线基线或云函数运行时核实声明'
      : '部署声明记录 Node 20 离线基线，并明确云函数运行时需在控制台核实',
    runtimeProblems.length ? { invalid: runtimeProblems } : undefined
  )

  const actualIndexes = manifest && Array.isArray(manifest.indexes) ? manifest.indexes.map(indexKey) : []
  const expectedIndexes = REQUIRED_INDEXES.map(indexKey)
  const invalidIndexes = actualIndexes.filter(key => !key)
  const indexDiff = compareSet(actualIndexes.filter(Boolean), expectedIndexes)
  const duplicateIndexes = actualIndexes.filter((key, index) => key && actualIndexes.indexOf(key) !== index)
  const indexFail = invalidIndexes.length || indexDiff.missing.length || indexDiff.unexpected.length || duplicateIndexes.length
  addCheck(
    checks,
    'manifest.indexes',
    indexFail ? 'fail' : 'pass',
    indexFail
      ? '数据库索引声明不完整或存在重复/非法项'
      : '数据库索引声明覆盖订单池、订单、师傅、投诉、商品与取号查询',
    Object.assign(
      {},
      invalidIndexes.length ? { invalidCount: invalidIndexes.length } : {},
      indexDiff.missing.length ? { missing: indexDiff.missing } : {},
      indexDiff.unexpected.length ? { unexpected: indexDiff.unexpected } : {},
      duplicateIndexes.length ? { duplicates: sorted(duplicateIndexes) } : {}
    )
  )

  const templates = manifest && Array.isArray(manifest.templates) ? manifest.templates : []
  const actualTemplates = templates.map(item => isRecord(item) ? `${item.clientKey}|${item.serverKey}|${item.functionName}` : null)
  const expectedTemplates = TEMPLATE_DEFINITIONS.map(item => `${item.clientKey}|${item.serverKey}|${item.functionName}`)
  const templateDiff = compareSet(actualTemplates.filter(Boolean), expectedTemplates)
  const templateInvalid = actualTemplates.some(item => !item)
  addCheck(
    checks,
    'manifest.templates',
    templateInvalid || templateDiff.missing.length || templateDiff.unexpected.length ? 'fail' : 'pass',
    templateInvalid || templateDiff.missing.length || templateDiff.unexpected.length
      ? '订阅消息模板的客户端键、服务端键和使用函数映射不一致'
      : '订阅消息模板映射声明完整',
    Object.assign({}, templateDiff.missing.length ? { missing: templateDiff.missing } : {}, templateDiff.unexpected.length ? { unexpected: templateDiff.unexpected } : {})
  )

  const callbacks = manifest && Array.isArray(manifest.callbacks) ? manifest.callbacks : []
  const callbackMatches = callbacks.some(callback =>
    isRecord(callback) && Object.keys(REQUIRED_CALLBACK).every(key => callback[key] === REQUIRED_CALLBACK[key])
  )
  addCheck(
    checks,
    'manifest.callbacks',
    callbackMatches ? 'pass' : 'fail',
    callbackMatches ? '媒体审核回调的外部配置声明完整' : '缺少媒体审核回调的外部配置声明',
    callbackMatches ? undefined : { required: [REQUIRED_CALLBACK.name] }
  )

  const triggers = manifest && Array.isArray(manifest.triggers) ? manifest.triggers : []
  const cronTriggerMatches = triggers.some(trigger =>
    isRecord(trigger) && Object.keys(REQUIRED_TRIGGER).every(key => trigger[key] === REQUIRED_TRIGGER[key])
  )
  const moderationTriggerMatches = triggers.some(trigger =>
    isRecord(trigger) && Object.keys(REQUIRED_MODERATION_TRIGGER).every(key => trigger[key] === REQUIRED_MODERATION_TRIGGER[key])
  )
  const invariantTriggerMatches = triggers.some(trigger =>
    isRecord(trigger) && Object.keys(REQUIRED_INVARIANT_TRIGGER).every(key => trigger[key] === REQUIRED_INVARIANT_TRIGGER[key])
  )
  const triggerMatches = cronTriggerMatches && moderationTriggerMatches && invariantTriggerMatches
  addCheck(
    checks,
    'manifest.triggers',
    triggerMatches ? 'pass' : 'fail',
    triggerMatches ? '定时器、内容审核与不变量 worker 触发器声明完整' : '缺少 cronTimeout、moderationWorker 或 invariantWorker 定时器触发器声明',
    triggerMatches ? undefined : { required: [REQUIRED_TRIGGER.name, REQUIRED_MODERATION_TRIGGER.name, REQUIRED_INVARIANT_TRIGGER.name] }
  )

  const observability = manifest && isRecord(manifest.observability) ? manifest.observability : {}
  const requiredKeys = ['orderId', 'listingId', 'requestId', 'correlationId', 'traceId']
  const fixedFieldsOk = sameArray(observability.fixedFields, ['level', 'fn', 'msg', 'ts'])
  const correlationKeys = Array.isArray(observability.correlationKeys) ? observability.correlationKeys : []
  const correlationDiff = compareSet(correlationKeys, requiredKeys)
  const observationFail = observability.structuredLogger !== 'cloudfunctions/_shared/logger.js' ||
    !fixedFieldsOk || correlationDiff.missing.length
  addCheck(
    checks,
    'manifest.observability',
    observationFail ? 'fail' : 'pass',
    observationFail
      ? '可观测性发布声明缺少结构化日志或关联键基线'
      : '结构化日志与 requestId/correlationId/orderId/listingId/traceId 关联键声明完整',
    observationFail ? Object.assign({}, correlationDiff.missing.length ? { missing: correlationDiff.missing } : {}) : undefined
  )
}

function workflowSetupNodeBlocks(source) {
  const lines = source.split(/\r?\n/)
  const blocks = []
  for (let index = 0; index < lines.length; index++) {
    const start = lines[index].match(/^(\s*)-\s+uses:\s*actions\/setup-node@/)
    if (!start) continue
    const baseIndent = start[1].length
    const block = [lines[index]]
    for (let next = index + 1; next < lines.length; next++) {
      const nextStep = lines[next].match(/^(\s*)-\s+/)
      if (nextStep && nextStep[1].length <= baseIndent) break
      block.push(lines[next])
    }
    blocks.push(block.join('\n'))
  }
  return blocks
}

function workflowPinsNode20(source) {
  const blocks = workflowSetupNodeBlocks(source)
  if (!blocks.length) return false
  return blocks.every(block => {
    const versionLine = block.split(/\r?\n/).find(line => /^\s*node-version\s*:/.test(line))
    if (!versionLine) return false
    const match = versionLine.match(/^\s*node-version\s*:\s*['"]?([^'"\s#]+)['"]?\s*(?:#.*)?$/)
    return Boolean(match && match[1] === CI_NODE_VERSION)
  })
}

function checkRuntime(rootDir, checks) {
  const problems = []
  const packageResult = readJson(rootDir, 'package.json')
  const packageJson = packageResult.value
  if (packageResult.error || !isRecord(packageJson)) {
    problems.push(`package.json:${packageResult.error === 'missing' ? 'missing' : 'invalid'}`)
  } else if (!isRecord(packageJson.engines) || packageJson.engines.node !== NODE_ENGINE_CONTRACT) {
    problems.push('package.json:engines.node')
  }

  const lockResult = readJson(rootDir, 'package-lock.json')
  const lock = lockResult.value
  if (lockResult.error || !isRecord(lock)) {
    problems.push(`package-lock.json:${lockResult.error === 'missing' ? 'missing' : 'invalid'}`)
  } else {
    const lockRoot = isRecord(lock.packages) ? lock.packages[''] : null
    if (!isRecord(lockRoot) || !isRecord(packageJson) || lock.name !== packageJson.name || lockRoot.name !== packageJson.name) {
      problems.push('package-lock.json:root.name')
    }
    if (!isRecord(lockRoot) || !isRecord(lockRoot.engines) || lockRoot.engines.node !== NODE_ENGINE_CONTRACT) {
      problems.push('package-lock.json:packages[""].engines.node')
    }
  }

  for (const rel of RUNTIME_WORKFLOWS) {
    const source = readText(rootDir, rel)
    if (source === null) problems.push(`${rel}:missing`)
    else if (!workflowPinsNode20(source)) problems.push(`${rel}:setup-node.node-version`)
  }

  addCheck(
    checks,
    'runtime.node20',
    problems.length ? 'fail' : 'pass',
    problems.length
      ? '离线工具、根 lockfile 或 CI workflow 未统一固定 Node 20'
      : '根 package/lockfile engines 与两个 CI workflow 均固定 Node 20',
    problems.length ? { invalid: sorted(problems) } : undefined
  )
}

function checkAppConfig(rootDir, checks, configRoot = rootDir) {
  const projectRel = 'project.config.json'
  const configRel = 'miniprogram/utils/config.js'
  const repositoryProjectResult = readJson(rootDir, projectRel)
  const repositoryProject = repositoryProjectResult.value
  if (repositoryProjectResult.error) {
    addCheck(checks, 'config.project', 'fail', repositoryProjectResult.error === 'missing' ? '开发者工具项目配置缺失' : '开发者工具项目配置不是有效 JSON', { files: [projectRel] })
  }

  const valueProjectResult = configRoot === rootDir ? repositoryProjectResult : readJson(configRoot, projectRel)
  const valueProject = valueProjectResult.value
  if (configRoot !== rootDir && valueProjectResult.error) {
    addCheck(checks, 'config.externalValues', 'fail', valueProjectResult.error === 'missing' ? '临时配置目录缺少项目配置值' : '临时配置目录中的项目配置值不是有效 JSON', { files: [projectRel] })
  }

  const projectRootProblems = []
  if (isRecord(repositoryProject)) {
    // --config-root 只提供发布值；根目录和云函数存在性必须始终来自仓库 root。
    if (repositoryProject.miniprogramRoot !== 'miniprogram/' || !hasFile(rootDir, 'miniprogram/app.json')) projectRootProblems.push('miniprogramRoot')
    if (repositoryProject.cloudfunctionRoot !== 'cloudfunctions/' || !fs.existsSync(filePath(rootDir, 'cloudfunctions'))) projectRootProblems.push('cloudfunctionRoot')
  } else {
    projectRootProblems.push('project.config.json')
  }
  addCheck(
    checks,
    'config.projectRoots',
    projectRootProblems.length ? 'fail' : 'pass',
    projectRootProblems.length ? '小程序根目录配置缺失或与仓库目录不一致' : '小程序与云函数根目录配置一致',
    projectRootProblems.length ? { invalid: projectRootProblems } : undefined
  )

  const appidProblems = []
  const appid = isRecord(valueProject) ? valueProject.appid : null
  if (typeof appid !== 'string' || !appid.trim()) appidProblems.push('appid.missing')
  else if (isPlaceholder(appid)) appidProblems.push('appid.placeholder')
  else if (!/^wx[a-z0-9]{16}$/.test(appid)) appidProblems.push('appid.format')
  addCheck(
    checks,
    'config.appid',
    appidProblems.length ? 'fail' : 'pass',
    appidProblems.length ? 'AppID 仍是占位值、为空或格式不符合微信 AppID 基线（未输出具体值）' : 'AppID 已通过占位值与格式静态检查',
    appidProblems.length ? { invalid: appidProblems } : undefined
  )

  const configResult = readConfigModule(configRoot, configRel)
  const config = configResult.value
  if (configResult.error) {
    addCheck(checks, 'config.module', 'fail', configResult.error === 'missing' ? '小程序部署配置文件缺失' : '小程序部署配置无法静态解析', { files: [configRel] })
  }

  const requiredConfigKeys = ['CLOUD_ENV', 'COMPANY_NAME', 'SERVICE_PHONE', ...TEMPLATE_DEFINITIONS.map(item => item.clientKey)]
  const missingKeys = requiredConfigKeys.filter(key => !isRecord(config) || !Object.prototype.hasOwnProperty.call(config, key))
  addCheck(
    checks,
    'config.keys',
    missingKeys.length ? 'fail' : 'pass',
    missingKeys.length ? '部署配置缺少必需字段' : '部署配置字段集合完整',
    missingKeys.length ? { missing: missingKeys } : undefined
  )

  const valueProblems = []
  if (!isRecord(config) || isPlaceholder(config.CLOUD_ENV) || !/^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/.test(String(config.CLOUD_ENV || ''))) valueProblems.push('CLOUD_ENV')
  if (!isRecord(config) || isPlaceholder(config.COMPANY_NAME) || String(config.COMPANY_NAME || '').trim().length < 2) valueProblems.push('COMPANY_NAME')
  if (!isRecord(config) || isPlaceholder(config.SERVICE_PHONE) || !/^(?:1[3-9]\d{9}|0\d{2,3}-?\d{7,8}|400-?\d{3}-?\d{4})$/.test(String(config.SERVICE_PHONE || ''))) valueProblems.push('SERVICE_PHONE')
  for (const template of TEMPLATE_DEFINITIONS) {
    const value = isRecord(config) ? config[template.clientKey] : null
    if (typeof value !== 'string' || !value.trim() || isPlaceholder(value) || !/^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$/.test(value)) valueProblems.push(template.clientKey)
  }
  addCheck(
    checks,
    'config.values',
    valueProblems.length ? 'fail' : 'pass',
    valueProblems.length
      ? '云环境、运营主体、客服电话或订阅消息模板仍未替换为发布值（未输出具体值）'
      : '云环境、运营主体、客服电话和订阅消息模板通过占位值静态检查',
    valueProblems.length ? { invalid: valueProblems } : undefined
  )

  return { project: repositoryProject, config }
}

function listDirectories(rootDir, rel) {
  try {
    return fs.readdirSync(filePath(rootDir, rel), { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry => entry.name)
  } catch (e) {
    return []
  }
}

function listJsFiles(absoluteDir) {
  const result = []
  function visit(dir) {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (e) {
      return
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      const absolute = path.join(dir, entry.name)
      if (entry.isDirectory()) visit(absolute)
      else if (entry.isFile() && entry.name.endsWith('.js')) result.push(absolute)
    }
  }
  visit(absoluteDir)
  return result
}

function stripJsComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, '')
}

function dependencyMap(pkg) {
  const result = {}
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    if (!isRecord(pkg[section])) continue
    for (const [name, version] of Object.entries(pkg[section])) result[name] = version
  }
  return result
}

function dependencyDifferences(actual, expected) {
  const missing = []
  const mismatched = []
  const unexpected = []
  for (const [name, version] of Object.entries(expected)) {
    if (!Object.prototype.hasOwnProperty.call(actual, name)) missing.push(name)
    else if (actual[name] !== version) mismatched.push(name)
  }
  for (const name of Object.keys(actual)) if (!Object.prototype.hasOwnProperty.call(expected, name)) unexpected.push(name)
  return { missing, mismatched, unexpected }
}

function checkCloudFunctions(rootDir, checks) {
  const observed = listDirectories(rootDir, 'cloudfunctions').filter(name => name !== '_shared')
  const functionDiff = compareSet(observed, EXPECTED_FUNCTIONS)
  const layoutFail = functionDiff.missing.length || functionDiff.unexpected.length
  addCheck(
    checks,
    'cloudfunctions.layout',
    layoutFail ? 'fail' : 'pass',
    layoutFail ? '云函数目录清单与发布声明不一致' : '云函数目录清单完整',
    Object.assign({}, functionDiff.missing.length ? { missing: functionDiff.missing } : {}, functionDiff.unexpected.length ? { unexpected: functionDiff.unexpected } : {})
  )

  const packageProblems = []
  const sources = {}
  for (const name of sorted([...new Set([...EXPECTED_FUNCTIONS, ...observed])])) {
    const indexRel = `cloudfunctions/${name}/index.js`
    const packageRel = `cloudfunctions/${name}/package.json`
    const lockRel = `cloudfunctions/${name}/package-lock.json`
    const missing = [indexRel, packageRel, lockRel].filter(rel => !hasFile(rootDir, rel))
    if (missing.length) {
      packageProblems.push(...missing)
      continue
    }
    const packageResult = readJson(rootDir, packageRel)
    const lockResult = readJson(rootDir, lockRel)
    const pkg = packageResult.value
    const lock = lockResult.value
    if (packageResult.error || !isRecord(pkg)) packageProblems.push(`${name}/package.json`)
    if (lockResult.error || !isRecord(lock)) packageProblems.push(`${name}/package-lock.json`)
    if (!isRecord(pkg) || !isRecord(lock)) continue
    if (pkg.name !== name || pkg.main !== 'index.js') packageProblems.push(`${name}/package.json metadata`)
    if (typeof lock.lockfileVersion !== 'number' || lock.lockfileVersion < 2) packageProblems.push(`${name}/package-lock.json version`)
    const lockRoot = isRecord(lock.packages) && Object.prototype.hasOwnProperty.call(lock.packages, '') ? lock.packages[''] : null
    if (!isRecord(lockRoot) || lock.name !== pkg.name || lockRoot.name !== pkg.name || lockRoot.version !== pkg.version) {
      packageProblems.push(`${name}/package-lock.json root`)
    } else {
      const difference = dependencyDifferences(lockRoot.dependencies || {}, dependencyMap(pkg))
      if (difference.missing.length || difference.mismatched.length || difference.unexpected.length) {
        packageProblems.push(`${name}/package-lock.json dependencies`)
      }
    }
    const source = readText(rootDir, indexRel)
    if (source === null) continue
    sources[name] = source
    try {
      new vm.Script(source, { filename: indexRel })
    } catch (e) {
      packageProblems.push(`${name}/index.js syntax`)
    }
  }
  addCheck(
    checks,
    'cloudfunctions.packages',
    packageProblems.length ? 'fail' : 'pass',
    packageProblems.length
      ? '云函数 index.js、package.json 或 lockfile 缺失/不一致'
      : '云函数入口、package metadata 与 lockfile 静态一致',
    packageProblems.length ? { invalid: sorted(packageProblems) } : undefined
  )

  return { observed, sources }
}

function scanOpenapiPermissions(rootDir, checks, observed) {
  const problems = []
  for (const name of observed) {
    const dir = filePath(rootDir, `cloudfunctions/${name}`)
    const used = new Set()
    const indexSource = readText(rootDir, `cloudfunctions/${name}/index.js`) || ''
    for (const jsFile of listJsFiles(dir)) {
      if (path.basename(jsFile) === 'moderation.js' &&
          !/\b(submitModerationJob|runWorker)\b/.test(indexSource)) continue
      const source = stripJsComments(fs.readFileSync(jsFile, 'utf8'))
      for (const match of source.matchAll(/cloud\.openapi\.((?:[A-Za-z0-9_$]+\.)+[A-Za-z0-9_$]+)\s*\(/g)) used.add(match[1])
    }
    const configRel = `cloudfunctions/${name}/config.json`
    const configResult = readJson(rootDir, configRel)
    const config = configResult.value
    if (configResult.error === 'invalid-json') {
      problems.push(`${name}:config.json invalid`)
      continue
    }
    if (configResult.error === 'missing' && used.size) {
      problems.push(`${name}:config.json missing or invalid`)
      continue
    }
    const declared = isRecord(config) && isRecord(config.permissions) && Array.isArray(config.permissions.openapi)
      ? config.permissions.openapi
      : []
    const declaredSet = new Set(declared)
    for (const api of used) if (!declaredSet.has(api)) problems.push(`${name}:missing ${api}`)
    for (const api of declared) if (!used.has(api)) problems.push(`${name}:stale ${api}`)
    if (new Set(declared).size !== declared.length) problems.push(`${name}:duplicate permission`)
  }
  addCheck(
    checks,
    'cloudfunctions.permissions',
    problems.length ? 'fail' : 'pass',
    problems.length ? 'cloud.openapi 调用与云函数 config.json 权限声明不一致' : 'OpenAPI 调用与权限声明一致',
    problems.length ? { invalid: sorted(problems) } : undefined
  )
}

function checkTemplateSources(checks, sources) {
  const problems = []
  for (const template of TEMPLATE_DEFINITIONS) {
    const source = stripJsComments(sources[template.functionName] || '')
    if (!new RegExp(`\\bcfg\\.${template.serverKey}\\b`).test(source)) {
      problems.push(`${template.functionName}:cfg.${template.serverKey}`)
    }
  }
  addCheck(
    checks,
    'templates.serverUsage',
    problems.length ? 'fail' : 'pass',
    problems.length ? '订阅消息服务端配置键未在对应云函数中找到' : '订阅消息服务端配置键与对应云函数使用点一致',
    problems.length ? { invalid: sorted(problems) } : undefined
  )
}

function checkTrigger(rootDir, checks) {
  const rel = 'cloudfunctions/cronTimeout/config.json'
  const result = readJson(rootDir, rel)
  const config = result.value
  const triggers = isRecord(config) && Array.isArray(config.triggers) ? config.triggers : []
  const match = triggers.some(trigger => isRecord(trigger) &&
    trigger.name === REQUIRED_TRIGGER.name &&
    trigger.type === REQUIRED_TRIGGER.type &&
    trigger.config === REQUIRED_TRIGGER.config)
  const workerRel = 'cloudfunctions/moderationWorker/config.json'
  const workerResult = readJson(rootDir, workerRel)
  const workerConfig = workerResult.value
  const workerTriggers = isRecord(workerConfig) && Array.isArray(workerConfig.triggers) ? workerConfig.triggers : []
  const workerMatch = workerTriggers.some(trigger => isRecord(trigger) &&
    trigger.name === REQUIRED_MODERATION_TRIGGER.name &&
    trigger.type === REQUIRED_MODERATION_TRIGGER.type &&
    trigger.config === REQUIRED_MODERATION_TRIGGER.config)
  const workerClientClosed = isRecord(workerConfig) && isRecord(workerConfig.access) && workerConfig.access.clientCallable === false
  const invariantRel = 'cloudfunctions/invariantWorker/config.json'
  const invariantResult = readJson(rootDir, invariantRel)
  const invariantConfig = invariantResult.value
  const invariantTriggers = isRecord(invariantConfig) && Array.isArray(invariantConfig.triggers) ? invariantConfig.triggers : []
  const invariantMatch = invariantTriggers.some(trigger => isRecord(trigger) &&
    trigger.name === REQUIRED_INVARIANT_TRIGGER.name &&
    trigger.type === REQUIRED_INVARIANT_TRIGGER.type &&
    trigger.config === REQUIRED_INVARIANT_TRIGGER.config)
  const invariantClientClosed = isRecord(invariantConfig) && isRecord(invariantConfig.access) && invariantConfig.access.clientCallable === false
  const configMatch = match && workerMatch && workerClientClosed && invariantMatch && invariantClientClosed
  addCheck(
    checks,
    'cloudfunctions.trigger',
    configMatch ? 'pass' : 'fail',
    configMatch ? 'cronTimeout、moderationWorker 与 invariantWorker 定时器配置完整且 worker 关闭客户端调用' : 'cronTimeout/moderationWorker/invariantWorker 定时器或 worker ACL 声明缺失',
    configMatch ? undefined : { files: [rel, workerRel, invariantRel] }
  )
}

function checkModerationContracts(rootDir, checks, sources) {
  const shared = readText(rootDir, 'cloudfunctions/_shared/moderation.js') || ''
  const callbackSource = sources.mediaCheckCallback || ''
  const workerSource = sources.moderationWorker || ''
  const callbackConfigResult = readJson(rootDir, 'cloudfunctions/mediaCheckCallback/config.json')
  const callbackConfig = callbackConfigResult.value
  const callback = isRecord(callbackConfig) && isRecord(callbackConfig.callback) ? callbackConfig.callback : {}
  const problems = []
  for (const status of ['queued', 'submitting', 'pending_callback', 'pass', 'review', 'risky', 'unknown', 'dead_letter', 'superseded']) {
    if (!shared.includes("'" + status + "'")) problems.push('moderation_jobs.status:' + status)
  }
  if (!shared.includes('MODERATION_CALLBACK_HMAC_KEY') || !shared.includes('verifyCallbackEnvelope')) problems.push('callback HMAC fail-closed')
  if (!shared.includes('payloadDigest') || !shared.includes('signatureDigest') || /\n\s+payload:\s+extracted\.payload\b/.test(shared)) {
    problems.push('callback inbox payload minimization')
  }
  if (callbackConfigResult.error || callback.ingress !== 'hmac-adapter' ||
      callback.adapterRequired !== true || callback.auth !== 'hmac-shared-secret' ||
      callback.secretEnv !== 'MODERATION_CALLBACK_HMAC_KEY' ||
      !callbackConfig.access || callbackConfig.access.clientCallable !== false) {
    problems.push('mediaCheckCallback HMAC adapter/client ACL')
  }
  if (!callbackSource.includes('captureCallback') || callbackSource.includes('applyMediaRisk')) problems.push('callback capture-only boundary')
  if (!workerSource.includes('getWXContext') || !workerSource.includes('MODERATION_WORKER_TOKEN') ||
      !workerSource.includes('moderation-minute') || !workerSource.includes('cloud.timer')) {
    problems.push('moderationWorker source gate')
  }
  if (workerSource.includes('console.log') || workerSource.includes('console.warn') || workerSource.includes('console.error')) {
    problems.push('moderationWorker bare console')
  }
  for (const name of ['publishOrder', 'publishListing']) {
    const source = sources[name] || ''
    if (/\bremove\s*\(/.test(source) && /risky/i.test(source)) problems.push(name + ':risky target removal')
  }
  addCheck(
    checks,
    'moderation.contracts',
    problems.length ? 'fail' : 'pass',
    problems.length ? '内容审核 fail-closed/回调 adapter/worker 契约缺失' : '内容审核任务、回调脱敏、adapter 与 worker 来源闸静态声明完整',
    problems.length ? { invalid: sorted(problems) } : undefined
  )
}

function checkInvariantContracts(rootDir, checks, sources) {
  const shared = readText(rootDir, 'cloudfunctions/_shared/invariant.js') || ''
  const workerSource = sources.invariantWorker || ''
  const complainSource = sources.complain || ''
  const problems = []
  for (const status of ['queued', 'leased', 'settled', 'manual_triage']) {
    if (!shared.includes("'" + status + "'")) problems.push('invariant_checks.status:' + status)
  }
  for (const field of ['nextCheckAt', 'nextRetryAt', 'lastCheckedAt', 'leaseUntil', 'evidence']) {
    if (!shared.includes(field)) problems.push('invariant_checks.field:' + field)
  }
  if (!shared.includes('slaClaimed: false')) problems.push('must not claim 5min SLA')
  if (!shared.includes('FRESH_WINDOW_MS')) problems.push('fresh window')
  if (!shared.includes("status: CHECK_STATUS.QUEUED") || !shared.includes('nextCheckAt')) {
    problems.push('due query status+nextCheckAt')
  }
  if (!shared.includes('nextRetryAt: db.command.lt') && !shared.includes("[rangeField]: db.command.lt")) {
    problems.push('retry query nextRetryAt')
  }
  if (!shared.includes('leaseUntil: db.command.lt')) {
    problems.push('expired lease SELECT leaseUntil')
  }
  if (!complainSource.includes('enqueueComplaintInvariant')) problems.push('complain writes invariant event')
  if (!workerSource.includes('getWXContext') || !workerSource.includes('INVARIANT_WORKER_TOKEN') ||
      !workerSource.includes('invariant-minute') || !workerSource.includes('cloud.timer')) {
    problems.push('invariantWorker source gate')
  }
  if (workerSource.includes('console.log') || workerSource.includes('console.warn') || workerSource.includes('console.error')) {
    problems.push('invariantWorker bare console')
  }
  addCheck(
    checks,
    'invariant.contracts',
    problems.length ? 'fail' : 'pass',
    problems.length ? '投诉冻结不变量 worker 契约缺失' : '不变量检查事件、分钟级 worker 来源闸与 fresh-window 声明完整(未宣称 5 分钟 SLA)',
    problems.length ? { invalid: sorted(problems) } : undefined
  )
}

function checkCoverageAndCi(rootDir, checks) {
  const packageResult = readJson(rootDir, 'package.json')
  const pkg = packageResult.value
  const scripts = isRecord(pkg) && isRecord(pkg.scripts) ? pkg.scripts : {}
  const threshold = isRecord(pkg) && isRecord(pkg.jest) && isRecord(pkg.jest.coverageThreshold)
    ? pkg.jest.coverageThreshold.global
    : null
  const thresholdProblems = []
  if (!isRecord(threshold)) thresholdProblems.push('coverageThreshold.missing')
  else {
    for (const [key, min] of Object.entries(COVERAGE_THRESHOLD)) {
      if (typeof threshold[key] !== 'number' || threshold[key] < min) thresholdProblems.push(`coverageThreshold.${key}`)
    }
  }
  if (typeof scripts['test:coverage'] !== 'string' || !scripts['test:coverage'].includes('--coverage')) {
    thresholdProblems.push('scripts.test:coverage')
  }
  const collectFrom = isRecord(pkg) && isRecord(pkg.jest) && Array.isArray(pkg.jest.collectCoverageFrom)
    ? pkg.jest.collectCoverageFrom
    : []
  if (!collectFrom.includes('cloudfunctions/_shared/**/*.js') || !collectFrom.includes('miniprogram/utils/**/*.js')) {
    thresholdProblems.push('collectCoverageFrom')
  }
  addCheck(
    checks,
    'quality.coverageThreshold',
    thresholdProblems.length ? 'fail' : 'pass',
    thresholdProblems.length
      ? 'Jest coverageThreshold 或 test:coverage 未按第 8 节门槛执行'
      : 'Jest coverageThreshold 与 test:coverage 按 Lines/Statements/Branches/Functions 门槛执行',
    thresholdProblems.length ? { invalid: sorted(thresholdProblems) } : undefined
  )

  const ciProblems = []
  for (const rel of RUNTIME_WORKFLOWS) {
    const source = readText(rootDir, rel)
    if (source === null) {
      ciProblems.push(`${rel}:missing`)
      continue
    }
    for (const command of REQUIRED_CI_COMMANDS) {
      if (!source.includes(command)) ciProblems.push(`${rel}:${command}`)
    }
  }
  addCheck(
    checks,
    'quality.ciCommands',
    ciProblems.length ? 'fail' : 'pass',
    ciProblems.length
      ? 'CI workflow 未同时执行 lint、test:coverage、sync-shared 与 preflight'
      : '两个 CI workflow 均执行 lint、覆盖率门槛、sync-shared 与 preflight',
    ciProblems.length ? { invalid: sorted(ciProblems) } : undefined
  )
}

function checkObservability(rootDir, checks, sources) {
  const loggerRel = 'cloudfunctions/_shared/logger.js'
  const loggerSource = readText(rootDir, loggerRel)
  const loggerProbe = probeStructuredLogger(loggerSource, loggerRel)
  const loggerOk = loggerProbe.ok
  addCheck(
    checks,
    'observability.logger',
    loggerOk ? 'pass' : 'fail',
    loggerOk ? '结构化 logger 母本包含固定字段并输出单行 JSON' : '结构化 logger 母本缺失或不符合固定字段约定',
    loggerOk ? undefined : { files: [loggerRel], reason: loggerProbe.reason }
  )

  const copyProblems = []
  if (loggerSource !== null) {
    for (const name of EXPECTED_FUNCTIONS) {
      const rel = `cloudfunctions/${name}/logger.js`
      const copy = readText(rootDir, rel)
      if (copy === null) copyProblems.push(rel)
      else if (copy !== loggerSource) copyProblems.push(`${rel} drift`)
    }
  }
  addCheck(
    checks,
    'observability.loggerCopies',
    copyProblems.length ? 'fail' : 'pass',
    copyProblems.length ? '云函数 logger 副本缺失或与母本漂移' : '云函数 logger 副本与母本一致',
    copyProblems.length ? { invalid: sorted(copyProblems) } : undefined
  )

  const guardedProblems = []
  for (const name of GUARDED_LOGGER_FUNCTIONS) {
    const source = sources[name] || ''
    if (!source.includes("require('./logger')")) guardedProblems.push(`${name}:logger missing`)
    if (/console\.(log|warn|error)\s*\(/.test(source)) guardedProblems.push(`${name}:bare console`)
  }
  addCheck(
    checks,
    'observability.guardedFunctions',
    guardedProblems.length ? 'fail' : 'pass',
    guardedProblems.length ? '关键业务函数未满足结构化日志静态基线' : '关键业务函数使用结构化 logger 且无裸 console 输出',
    guardedProblems.length ? { invalid: sorted(guardedProblems) } : undefined
  )

  const anchorProblems = []
  for (const [name, anchors] of Object.entries(REQUEST_ID_ANCHORS)) {
    const source = sources[name] || ''
    for (const anchor of anchors) if (!new RegExp(`\\b${anchor}\\b`).test(source)) anchorProblems.push(`${name}:${anchor}`)
  }
  addCheck(
    checks,
    'observability.correlationKeys',
    anchorProblems.length ? 'fail' : 'pass',
    anchorProblems.length ? 'requestId/业务实体 ID/traceId 关联锚点缺失' : 'requestId、业务实体 ID 与媒体 traceId 关联锚点可由仓库证明',
    anchorProblems.length ? { missing: sorted(anchorProblems) } : undefined
  )

  const protocolProblems = []
  const obsRel = 'cloudfunctions/_shared/observability.js'
  const obsSource = readText(rootDir, obsRel)
  if (obsSource === null) protocolProblems.push(`${obsRel}:missing`)
  else {
    try {
      const moduleObject = { exports: {} }
      new vm.Script(obsSource, { filename: obsRel }).runInNewContext({
        module: moduleObject, exports: moduleObject.exports, console
      }, { timeout: 1000 })
      const obs = moduleObject.exports
      const requiredFns = ['resolveRequestContext', 'attachIds', 'withIds', 'makeBusinessEvent', 'makeOutboxRecord', 'makeMetricSample']
      for (const fn of requiredFns) if (typeof obs[fn] !== 'function') protocolProblems.push(`${obsRel}:${fn}`)
      if (typeof obs.makeBusinessEvent === 'function') {
        const leaked = obs.makeBusinessEvent({
          type: obs.EVENT_TYPES && obs.EVENT_TYPES.ORDER_PUBLISHED,
          ctx: { correlationId: 'corr-preflight', requestId: 'req-preflight' },
          fields: { orderId: 'order-1', openid: 'o-secret', phone: '13800138000', address: '某路1号', fileID: 'cloud://x/y' }
        })
        const serialized = JSON.stringify(leaked || {})
        if (!leaked || leaked.correlationId !== 'corr-preflight' || leaked.requestId !== 'req-preflight') {
          protocolProblems.push(`${obsRel}:event-ids`)
        }
        if (serialized.includes('o-secret') || serialized.includes('13800138000') || serialized.includes('某路1号') || serialized.includes('cloud://')) {
          protocolProblems.push(`${obsRel}:event-pii`)
        }
      }
      if (typeof obs.makeOutboxRecord === 'function') {
        const outbox = obs.makeOutboxRecord({
          ctx: { correlationId: 'corr-preflight', requestId: 'req-preflight' },
          kind: 'subscribe.new_order',
          attempt: 1,
          authResult: 'authorized',
          apiResult: 'accepted'
        })
        if (!outbox || outbox.apiResult !== 'accepted' || outbox.delivered || outbox.deliveryState) {
          protocolProblems.push(`${obsRel}:outbox-delivery-claim`)
        }
      }
    } catch (error) {
      protocolProblems.push(`${obsRel}:probe-error`)
    }
  }

  const clientRel = 'miniprogram/utils/observability.js'
  const clientSource = readText(rootDir, clientRel)
  const utilSource = readText(rootDir, 'miniprogram/utils/util.js') || ''
  if (clientSource === null) protocolProblems.push(`${clientRel}:missing`)
  else if (!/function prepareCallPayload/.test(clientSource) || !/correlationId/.test(clientSource)) {
    protocolProblems.push(`${clientRel}:prepareCallPayload`)
  }
  if (!/require\('\.\/observability'\)/.test(utilSource) || !/\bprepareCallPayload\b/.test(utilSource)) {
    protocolProblems.push('miniprogram/utils/util.js:callFn')
  }
  for (const name of OBSERVABILITY_FUNCTIONS) {
    const source = sources[name] || ''
    if (!source.includes("require('./observability')")) protocolProblems.push(`${name}:observability missing`)
    if (!/\bresolveRequestContext\b/.test(source) || !/\battachIds\b/.test(source)) protocolProblems.push(`${name}:attach`)
  }
  addCheck(
    checks,
    'observability.protocol',
    protocolProblems.length ? 'fail' : 'pass',
    protocolProblems.length
      ? '关联协议、业务事件或 outbox 约定缺失，或事件字段仍含 PII'
      : '客户端写操作关联协议与云函数事件/outbox 约定可被仓库证明，且不把 API accepted 写成送达',
    protocolProblems.length ? { invalid: sorted(protocolProblems) } : undefined
  )

  const publishOrderSource = stripJsComments(sources.publishOrder || '')
  const publishPageRel = 'miniprogram/pages/publish/publish.js'
  const publishPageSource = stripJsComments(readText(rootDir, publishPageRel) || '')
  const publishOrderRequestIdProblems = []
  const serverDestructuresRequestId = /\b(?:const|let|var)\s*\{[\s\S]*?\brequestId\b[\s\S]*?\}\s*=\s*event\b/.test(publishOrderSource)
  const serverValidatesRequestId = /\b(?:typeof\s+requestId|requestId\s*!==?\s*|requestId\s*===?\s*)/.test(publishOrderSource)
  const serverPersistsRequestId = /\b(?:const|let|var)\s+order\s*=\s*\{[\s\S]*?\brequestId\s*(?:,|:)/.test(publishOrderSource)
  const clientCallsPublishOrder = /\bcallFn\s*\(\s*['"]publishOrder['"][\s\S]*?\brequestId\s*(?:,|:)/.test(publishPageSource)
  if (!serverDestructuresRequestId) publishOrderRequestIdProblems.push('cloudfunctions/publishOrder/index.js:receive')
  if (!serverValidatesRequestId) publishOrderRequestIdProblems.push('cloudfunctions/publishOrder/index.js:validate')
  if (!serverPersistsRequestId) publishOrderRequestIdProblems.push('cloudfunctions/publishOrder/index.js:persist')
  if (!clientCallsPublishOrder) publishOrderRequestIdProblems.push(`${publishPageRel}:send`)
  addCheck(
    checks,
    'observability.publishOrderRequestId',
    publishOrderRequestIdProblems.length ? 'fail' : 'pass',
    publishOrderRequestIdProblems.length
      ? 'publishOrder 的最终 requestId 接收/校验/持久化/客户端传递尚未在当前代码中完整证明；需先合入 T0-01'
      : 'publishOrder 云函数与发单页面均证明 requestId 接收、校验、持久化和传递',
    publishOrderRequestIdProblems.length ? { missing: publishOrderRequestIdProblems } : undefined
  )

  const legacyConsole = Object.entries(sources)
    .filter(([, source]) => /console\.(log|warn|error)\s*\(/.test(source))
    .map(([name]) => name)
  addCheck(
    checks,
    'observability.legacyConsole',
    legacyConsole.length ? 'warn' : 'pass',
    legacyConsole.length
      ? '仍有历史裸 console 的函数；本门禁不把它伪称为结构化日志覆盖'
      : '云函数入口未发现历史裸 console',
    legacyConsole.length ? { functions: sorted(legacyConsole) } : undefined
  )
}

function runPreflight(options = {}) {
  const rootDir = path.resolve(typeof options === 'string' ? options : options.rootDir || DEFAULT_ROOT)
  const configRoot = path.resolve(typeof options === 'object' && options.configRoot ? options.configRoot : rootDir)
  const checks = []
  const manifest = parseManifest(rootDir, checks)
  checkManifest(manifest, checks)
  checkRuntime(rootDir, checks)
  checkAppConfig(rootDir, checks, configRoot)
  const cloud = checkCloudFunctions(rootDir, checks)
  scanOpenapiPermissions(rootDir, checks, cloud.observed)
  checkTemplateSources(checks, cloud.sources)
  checkTrigger(rootDir, checks)
  checkModerationContracts(rootDir, checks, cloud.sources)
  checkInvariantContracts(rootDir, checks, cloud.sources)
  checkObservability(rootDir, checks, cloud.sources)
  checkCoverageAndCi(rootDir, checks)

  const failures = checks.filter(check => check.status === 'fail')
  const warnings = checks.filter(check => check.status === 'warn')
  const passes = checks.filter(check => check.status === 'pass')
  return {
    schemaVersion: 1,
    mode: 'static',
    ok: failures.length === 0,
    summary: { passed: passes.length, failed: failures.length, warnings: warnings.length },
    checks,
    limitations: [
      '本门禁不连接微信/云开发，不验证真实 AppID、云环境权限、数据库索引已在控制台创建、回调已启用或模板已审核。',
      '本门禁不执行真机流程；媒体回调、订阅消息送达、云函数上传与定时器运行仍需部署后验证。',
      '仓库可证明客户端写操作经 callFn 传播 correlationId/requestId，并进入日志、moderation_jobs 与 outbox/事件约定；微信 API accepted 不代表最终送达，真实云端发送仍未验收。'
    ]
  }
}

function parseArgs(argv) {
  const options = { check: false, json: false, rootDir: DEFAULT_ROOT, configRoot: null, help: false }
  let configRootExplicit = false
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--check') options.check = true
    else if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--root') {
      index++
      if (!argv[index]) throw new Error('--root 需要路径')
      options.rootDir = path.resolve(argv[index])
      if (!configRootExplicit) options.configRoot = options.rootDir
    } else if (arg === '--config-root') {
      index++
      if (!argv[index]) throw new Error('--config-root 需要路径')
      options.configRoot = path.resolve(argv[index])
      configRootExplicit = true
    } else throw new Error(`未知参数: ${arg}`)
  }
  if (!options.configRoot) options.configRoot = options.rootDir
  return options
}

function printHuman(report) {
  console.log(`preflight ${report.ok ? 'PASS' : 'FAIL'} (static, no network)`)
  for (const check of report.checks) {
    const mark = check.status === 'pass' ? '✓' : check.status === 'warn' ? '!' : '✗'
    console.log(`${mark} ${check.id}: ${check.message}`)
    if (check.details) {
      for (const [key, values] of Object.entries(check.details)) {
        const list = Array.isArray(values) ? values : [values]
        console.log(`  ${key}: ${list.join(', ')}`)
      }
    }
  }
  console.log(`summary: ${report.summary.passed} passed, ${report.summary.failed} failed, ${report.summary.warnings} warnings`)
  for (const limitation of report.limitations) console.log(`note: ${limitation}`)
}

function main(argv = process.argv.slice(2)) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`preflight 参数错误: ${error.message}`)
    console.error('用法: node scripts/preflight.js [--check] [--json] [--root <fixture-or-repo>] [--config-root <config-dir>]')
    process.exitCode = 2
    return null
  }
  if (options.help) {
    console.log('用法: node scripts/preflight.js [--check] [--json] [--root <fixture-or-repo>] [--config-root <config-dir>]')
    console.log('--check 发现静态门禁失败时返回非零；--json 输出可供 CI/工具解析的安全报告。')
    return null
  }
  const report = runPreflight({ rootDir: options.rootDir, configRoot: options.configRoot })
  if (options.json) console.log(JSON.stringify(report, null, 2))
  else printHuman(report)
  if (options.check && !report.ok) process.exitCode = 1
  return report
}

if (require.main === module) main()

module.exports = {
  CI_NODE_VERSION,
  COVERAGE_THRESHOLD,
  EXPECTED_FUNCTIONS,
  NODE_ENGINE_CONTRACT,
  REQUIRED_INDEXES,
  RUNTIME_WORKFLOWS,
  TEMPLATE_DEFINITIONS,
  parseArgs,
  runPreflight
}
