// 受控 HMAC adapter 转发的 wxa_media_check 回调只做 fail-closed capture。
// 业务文档、任务和文件处置由 moderationWorker 确定性认领；真实消息推送/ACL
// 仍需部署前在云环境验证，不能把微信原生回调直连此入口或当作客户端接口。
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const moderation = require('./moderation')

exports.main = async (event) => {
  const captured = await moderation.captureCallback(db, event || {})
  if (!captured.accepted) return 'rejected: ' + captured.reason
  return captured.duplicate
    ? 'captured duplicate: ' + captured.traceId
    : 'captured: ' + captured.traceId
}
