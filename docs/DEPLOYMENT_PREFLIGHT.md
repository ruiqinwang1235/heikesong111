# 发布预检与可观测性声明

`node scripts/preflight.js --check` 是发布前的仓库静态门禁。它只读取仓库文件，不访问网络、不连接微信或云开发，也不会把配置值、手机号、AppID、云环境 ID、openid 或模板 ID 写入报告。需要机器解析时使用：

```bash
node scripts/preflight.js --check --json
```

仓库离线工具和两个 GitHub Actions workflow 固定使用 Node 20（根 `package.json`/`package-lock.json` 的 `engines.node` 为 `>=20 <21`，workflow 的 `setup-node` 为 `20`）；`runtime.node20` 会检查这些仓库内可证明的契约。它不能证明微信云函数控制台实际选择的目标运行时，发布前必须在控制台核实云函数运行时版本；冷启动表现和 SDK 事务行为也仍未验证。

`--root <path>` 只用于对临时配置/fixture 运行同一套检查；`--config-root <path>` 只提供 runner 临时目录中的 `project.config.json`（AppID）与 `miniprogram/utils/config.js`（部署值），根目录结构、小程序入口和云函数目录始终从 `--root` 检查，两者都不会改变当前仓库文件。模板仓库中的占位配置应当失败；把真实部署配置放在未提交的临时 fixture 中，或在发布前替换配置后，静态门禁才会通过。

## 这套门禁能证明什么

- `project.config.json` 的 AppID 已不是占位值且符合形状，`miniprogram/utils/config.js` 的云环境、运营主体、客服电话和四个订阅消息模板已填写。
- 小程序/云函数根目录一致；20 个云函数目录都拥有 `index.js`、`package.json`、`package-lock.json`，且 package metadata 与 lockfile 根依赖一致。
- `cloud.openapi.*` 的静态调用与对应云函数 `config.json` 的 `permissions.openapi` 完全一致。
- 订单池、订单、师傅、投诉、商品、取号和删除 host-linked 游标查询所需的索引已经在仓库声明；声明与当前 README 的部署清单保持同一组字段和方向。`where(属主字段=值).orderBy('_id')` / `where(targetId=hostId).orderBy('_id')` 需要 `owner+_id` 与 `targetId+_id` 组合索引；`masters._id` 等值走内置主键。
- `mediaCheckCallback` 只接受受控 HMAC adapter 转发的 `wxa_media_check` envelope；`moderationWorker` 的分钟级 timer、内部来源闸和 `clientCallable=false` 声明存在且与代码目录对应。原生微信回调不能直接绕过 adapter。`invariantWorker` 以同样的分钟级 timer（`0 */1 * * * * *`）和 `clientCallable=false` 运行，**不宣称 5 分钟发现 SLA**；fresh-window 仅用于新投诉/新冻结查询。仓库声明 `invariant_checks` / `invariant_events` / `invariant_worker_state` 及对应复合索引。真实云索引、timer payload/ACL 仍未验证。
- `cloudfunctions/_shared/logger.js` 导出结构化 logger，并能输出带 `level`、`fn`、`msg`、`ts` 固定字段的单行 JSON；预检通过一次受控 logger 行为探针验证这一必要契约，不绑定具体源码表达式。关键业务函数的 logger 副本和关联键锚点也受静态检查。`publishOrder` 的客户端/云函数 `requestId` 是 T0-01 的硬依赖；若当前代码尚未合入该业务实现，预检应当失败，不能用已有 `orderId/traceId` 冒充完成。
- `callFn` 为写操作补齐并传播 `correlationId/requestId`；`cloudfunctions/_shared/observability.js` 约定业务事件、技术指标和 outbox 字段，事件/outbox 记录继承父关联 ID 且不得包含原始 OPENID/手机号/地址/fileID。微信 API `accepted` 不得写成最终送达。
- 根 `package.json` 的 Jest `coverageThreshold` 与 `test:coverage`、两个 GitHub Actions workflow 必须实际执行 lint、覆盖率门槛、`sync-shared --check` 和 preflight。

四个模板键的对应关系如下，客户端配置键和云端 `config/app` 文档字段必须在真实部署时填入同一业务模板：

| 客户端配置 | 云端配置 | 使用函数 |
| --- | --- | --- |
| `TPL_NEW_ORDER` | `tplNewOrder` | `publishOrder` |
| `TPL_ORDER_TAKEN` | `tplOrderTaken` | `grabOrder` |
| `TPL_ORDER_FINISH` | `tplOrderFinish` | `finishOrder` |
| `TPL_ORDER_REJECTED` | `tplOrderRejected` | `confirmOrder` |

审核部署约束：`MODERATION_CALLBACK_HMAC_KEY` 与 `MODERATION_WORKER_TOKEN` 都必须由真实环境注入且至少 32 字节。微信原生 `wxa_media_check` 事件先由受控 HMAC adapter 验签/规范化后再转发到 `mediaCheckCallback`；本仓库没有把原生事件伪称为自带该密钥。worker 原生 timer 采用约定的 `source=cloud.timer`、`triggerName=moderation-minute` 事件形状；手工内部调用必须携带强 token，客户端即使伪造同形状也会因云上下文 `OPENID` 被拒绝。真实 adapter、timer payload、ACL 和密钥配置仍未验证。

`outbox_events` 仅是审核通过后的确定性业务事件 release 记录，不是完整通知发送/重试系统，也不代表微信订阅消息最终送达。

## 关联键与日志边界

仓库已证明客户端写操作经 `callFn` 生成/保留 `correlationId/requestId`，云函数响应回传同一组 ID，日志、`moderation_jobs` 和 outbox/业务事件约定继承父关联 ID；微信媒体 `traceId` 只作为外部子标识，记在 `moderation_jobs.traceId`。真实云端发送、HMAC adapter 送达、worker timer/ACL、密钥注入、控制台状态和真机流程仍未验收，预检不会把 `accepted` 宣称为送达。

结构化 logger 副本由 `scripts/sync-shared.js` 维护。预检只把关键路径的结构化日志和关联键作为门禁，并如实报告仍存在的历史裸 `console`；它不会把历史输出伪称为结构化日志覆盖。普通 PR CI 只运行非阻断 JSON 预检，因为模板配置是故意占位；严格 `--check` 由 `release-preflight.yml` 先运行 lint、覆盖率和共享代码一致性检查，再使用 runner 临时目录和仓库 secrets 运行。缺少任一 secret 时，辅助脚本只报告 secret 名称，不打印值。

## 不能由静态预检证明的事项

以下项目必须在真实云环境和真机上另行完成，不能因为 `preflight` 通过就视为已验证：

- 真实 AppID、云环境权限、云存储“仅创建者可读写”权限、数据库集合权限和实际索引已在云控制台生效；
- 微信原生 `wxa_media_check` 消息推送、HMAC adapter 的真实签名/转发/送达链路、`mediaCheckCallback` 的 ACL 已启用并能到达回调入口；
- 订阅消息模板已申请、字段匹配、用户已授权且线上能送达；
- 所有云函数已“上传并部署：云端安装依赖”，`cronTimeout`、`moderationWorker` 与 `invariantWorker` 触发器已上传并运行；timer payload 是否真实符合 `source=cloud.timer/triggerName=moderation-minute|invariant-minute` 仍未验证；
- 两部手机的登录、并发抢单、媒体审核回调、订单闭环、买空调取号和删除账号流程。

<!-- PREFLIGHT-MANIFEST
{
  "version": 1,
  "functions": [
    "admin",
    "applyMaster",
    "cancelOrder",
    "complain",
    "confirmOrder",
    "cronTimeout",
    "finishOrder",
    "getListings",
    "getOrders",
    "grabOrder",
    "login",
    "mediaCheckCallback",
    "moderationWorker",
    "invariantWorker",
    "publishListing",
    "publishOrder",
    "registerUpload",
    "requestDeletion",
    "submitReview",
    "updateListing"
  ],
  "runtime": {
    "nodeEngine": ">=20 <21",
    "workflowNodeVersion": "20",
    "cloudFunctionRuntime": "verify-in-console-before-release"
  },
  "templates": [
    { "clientKey": "TPL_NEW_ORDER", "serverKey": "tplNewOrder", "functionName": "publishOrder" },
    { "clientKey": "TPL_ORDER_TAKEN", "serverKey": "tplOrderTaken", "functionName": "grabOrder" },
    { "clientKey": "TPL_ORDER_FINISH", "serverKey": "tplOrderFinish", "functionName": "finishOrder" },
    { "clientKey": "TPL_ORDER_REJECTED", "serverKey": "tplOrderRejected", "functionName": "confirmOrder" }
  ],
  "callbacks": [
    {
      "name": "mediaCheckCallback",
      "event": "wxa_media_check",
      "mode": "hmac-adapter",
      "auth": "hmac-shared-secret",
      "adapter": "hmac-gateway",
      "secretEnv": "MODERATION_CALLBACK_HMAC_KEY",
      "adapterRequired": true,
      "clientCallable": false,
      "requiredBeforeRelease": true
    }
  ],
  "triggers": [
    { "functionName": "cronTimeout", "name": "hourly-timeout", "type": "timer", "config": "0 0 * * * * *" },
    {
      "functionName": "moderationWorker",
      "name": "moderation-minute",
      "type": "timer",
      "config": "0 */1 * * * * *",
      "source": "cloud.timer",
      "clientCallable": false
    },
    {
      "functionName": "invariantWorker",
      "name": "invariant-minute",
      "type": "timer",
      "config": "0 */1 * * * * *",
      "source": "cloud.timer",
      "clientCallable": false,
      "slaClaimed": false,
      "freshWindowMs": 300000
    }
  ],
  "indexes": [
    { "collection": "orders", "fields": [["status", "asc"], ["cityKey", "asc"], ["category", "asc"], ["publishedAt", "desc"]] },
    { "collection": "orders", "fields": [["status", "asc"], ["moderationState", "asc"], ["cityKey", "asc"], ["category", "asc"], ["publishedAt", "desc"]] },
    { "collection": "orders", "fields": [["userOpenid", "asc"], ["publishedAt", "desc"]] },
    { "collection": "orders", "fields": [["userOpenid", "asc"], ["_id", "asc"]] },
    { "collection": "orders", "fields": [["masterOpenid", "asc"], ["acceptedAt", "desc"]] },
    { "collection": "orders", "fields": [["masterOpenid", "asc"], ["_id", "asc"]] },
    { "collection": "orders", "fields": [["status", "asc"], ["publishedAt", "asc"]] },
    { "collection": "orders", "fields": [["status", "asc"], ["finishedAt", "asc"]] },
    { "collection": "masters", "fields": [["openid", "asc"]] },
    { "collection": "masters", "fields": [["openid", "asc"], ["_id", "asc"]] },
    { "collection": "masters", "fields": [["status", "asc"]] },
    { "collection": "masters", "fields": [["status", "asc"], ["cityKey", "asc"], ["memberExpireAt", "asc"]] },
    { "collection": "masters", "fields": [["status", "asc"], ["cityKey", "asc"], ["memberExpireAt", "asc"], ["lastNotifiedAt", "asc"]] },
    { "collection": "reviews", "fields": [["orderId", "asc"]] },
    { "collection": "complaints", "fields": [["orderId", "asc"], ["status", "asc"]] },
    { "collection": "complaints", "fields": [["fromOpenid", "asc"], ["createdAt", "desc"]] },
    { "collection": "listings", "fields": [["status", "asc"], ["createdAt", "desc"]] },
    { "collection": "listings", "fields": [["status", "asc"], ["moderationState", "asc"], ["createdAt", "desc"]] },
    { "collection": "listings", "fields": [["status", "asc"], ["condition", "asc"], ["createdAt", "desc"]] },
    { "collection": "listings", "fields": [["sellerOpenid", "asc"], ["createdAt", "desc"]] },
    { "collection": "listings", "fields": [["sellerOpenid", "asc"], ["_id", "asc"]] },
    { "collection": "listings", "fields": [["removedBy", "asc"], ["_id", "asc"]] },
    { "collection": "listings", "fields": [["sellerOpenid", "asc"], ["status", "asc"]] },
    { "collection": "contact_logs", "fields": [["viewerOpenid", "asc"]] },
    { "collection": "moderation_jobs", "fields": [["traceId", "asc"], ["createdAt", "asc"]] },
    { "collection": "moderation_jobs", "fields": [["status", "asc"], ["nextRetryAt", "asc"], ["_id", "asc"]] },
    { "collection": "moderation_jobs", "fields": [["targetType", "asc"], ["targetId", "asc"], ["status", "asc"]] },
    { "collection": "moderation_jobs", "fields": [["targetId", "asc"], ["_id", "asc"]] },
    { "collection": "media_checks", "fields": [["targetId", "asc"], ["_id", "asc"]] },
    { "collection": "moderation_callback_inbox", "fields": [["status", "asc"], ["nextRetryAt", "asc"], ["_id", "asc"]] },
    { "collection": "outbox_events", "fields": [["targetId", "asc"], ["targetVersion", "asc"], ["status", "asc"]] },
    { "collection": "moderation_reviews", "fields": [["jobId", "asc"], ["_id", "asc"]] },
    { "collection": "orders", "fields": [["disputeHold", "asc"], ["_id", "asc"]] },
    { "collection": "orders", "fields": [["disputeHold", "asc"], ["disputeHoldUpdatedAt", "desc"], ["_id", "desc"]] },
    { "collection": "complaints", "fields": [["status", "asc"], ["_id", "asc"]] },
    { "collection": "complaints", "fields": [["status", "asc"], ["createdAt", "asc"], ["_id", "asc"]] },
    { "collection": "invariant_checks", "fields": [["status", "asc"], ["nextCheckAt", "asc"], ["_id", "asc"]] },
    { "collection": "invariant_checks", "fields": [["status", "asc"], ["nextRetryAt", "asc"], ["_id", "asc"]] },
    { "collection": "invariant_checks", "fields": [["status", "asc"], ["leaseUntil", "asc"], ["_id", "asc"]] },
    { "collection": "invariant_checks", "fields": [["targetType", "asc"], ["targetId", "asc"]] },
    { "collection": "invariant_events", "fields": [["checkId", "asc"], ["_id", "asc"]] }
  ],
  "observability": {
    "structuredLogger": "cloudfunctions/_shared/logger.js",
    "fixedFields": ["level", "fn", "msg", "ts"],
    "correlationKeys": ["orderId", "listingId", "requestId", "correlationId", "traceId"],
    "requestIdFlows": ["publishListing", "admin.grantMember", "publishOrder"],
    "traceIdFlows": ["publishOrder", "applyMaster", "mediaCheckCallback", "moderationWorker", "cronTimeout", "invariantWorker"],
    "notProven": [
      "cloud console state",
      "real-device flow",
      "wechat final delivery",
      "native wxa_media_check to HMAC adapter delivery",
      "moderationWorker native timer payload and ACL",
      "invariantWorker native timer payload and ACL",
      "MODERATION_CALLBACK_HMAC_KEY/MODERATION_WORKER_TOKEN/INVARIANT_WORKER_TOKEN production secret provisioning",
      "outbox event final notification delivery"
    ]
  }
}
PREFLIGHT-MANIFEST -->
