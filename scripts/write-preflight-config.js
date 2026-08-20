'use strict'

// 仅供 release-preflight workflow 写入 runner 临时目录；不写回仓库，也不打印秘密值。
const fs = require('fs')
const path = require('path')

const REQUIRED_ENV = [
  'PREFLIGHT_APPID', 'PREFLIGHT_CLOUD_ENV', 'PREFLIGHT_COMPANY_NAME', 'PREFLIGHT_SERVICE_PHONE',
  'PREFLIGHT_TPL_NEW_ORDER', 'PREFLIGHT_TPL_ORDER_TAKEN', 'PREFLIGHT_TPL_ORDER_FINISH', 'PREFLIGHT_TPL_ORDER_REJECTED'
]

function main() {
  const outputArg = process.argv[2]
  if (!outputArg) {
    console.error('需要一个专用的临时配置目录')
    process.exitCode = 2
    return
  }
  const outputDir = path.resolve(outputArg)
  const missing = REQUIRED_ENV.filter(name => !process.env[name])
  if (missing.length) {
    console.error(`release preflight 缺少 secret: ${missing.join(', ')}`)
    process.exitCode = 2
    return
  }
  fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 })
  fs.chmodSync(outputDir, 0o700)

  function writePrivateFile(filePath, contents) {
    fs.writeFileSync(filePath, contents, { mode: 0o600 })
    fs.chmodSync(filePath, 0o600)
  }

  writePrivateFile(path.join(outputDir, 'project.config.json'), `${JSON.stringify({
    miniprogramRoot: 'miniprogram/',
    cloudfunctionRoot: 'cloudfunctions/',
    appid: process.env.PREFLIGHT_APPID
  }, null, 2)}\n`)
  const config = {
    CLOUD_ENV: process.env.PREFLIGHT_CLOUD_ENV,
    COMPANY_NAME: process.env.PREFLIGHT_COMPANY_NAME,
    SERVICE_PHONE: process.env.PREFLIGHT_SERVICE_PHONE,
    TPL_NEW_ORDER: process.env.PREFLIGHT_TPL_NEW_ORDER,
    TPL_ORDER_TAKEN: process.env.PREFLIGHT_TPL_ORDER_TAKEN,
    TPL_ORDER_FINISH: process.env.PREFLIGHT_TPL_ORDER_FINISH,
    TPL_ORDER_REJECTED: process.env.PREFLIGHT_TPL_ORDER_REJECTED
  }
  const configDir = path.join(outputDir, 'miniprogram', 'utils')
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 })
  fs.chmodSync(path.join(outputDir, 'miniprogram'), 0o700)
  fs.chmodSync(configDir, 0o700)
  writePrivateFile(path.join(configDir, 'config.js'), `module.exports = ${JSON.stringify(config, null, 2)}\n`)
}

if (require.main === module) main()

module.exports = { main }
