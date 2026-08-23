# Aircon Bang 项目最终技术报告草稿

> 文档状态：`DRAFT / FINALIZE AFTER REWORK`<br>
> 当前发布判断：公开发布 `No-Go`；最终决定尚未生成<br>
> 证据范围：仓库静态证据、离线门禁历史证据与本次只读机械盘点<br>
> 明确未覆盖：真实 AppID、云环境、微信开发者工具、真机、生产数据与生产运行指标

本报告重构并取代旧版正文及其末尾增量复审附录。所有“最终”字段必须在并行 rework 合入后，由独立复审对一个精确 Git 对象重新机械生成；本草稿不把起草提交、历史测试或静态声明冒充最终 release 证据。

## 1. 执行结论与 Go/No-Go

### 1.1 当前结论

当前状态是 **blocked / not ready for public launch**，公开发布维持 `No-Go`。这不是架构重写结论：微信原生小程序与微信云开发仍可作为主架构，当前应收敛 T0 交付和真实环境验收，而不是迁移框架、拆微服务或引入在线支付链路。

阻断公开发布的直接原因是：

1. T0-04 的 pre-final 累积实现存在软截止后仍可能启动最多 100 个 fallback 数据库/事务操作的问题。
2. T0-06 的版本化删除矩阵漏列 `invariant_checks`、`invariant_events`、`invariant_worker_state` 三个自动集合。
3. 并行修复尚未完成独立复审，不能沿用实施分支自报或旧 SHA verdict。
4. strict preflight 仍因真实 AppID 与发布配置缺失而失败。
5. T0-09 迁移/回滚与 T0-10 双机三账号验收均未交付。
6. timer、索引、事务、P95、回调、存储、密钥、ACL、订阅和监控均无真实环境证据。

因此，即使离线测试全绿，也不能改变当前 `No-Go`。最终的 `T0_FINAL_VERDICT` 与 `GO_NO_GO` 仍使用第 2.1 节占位字段，本节不提前填写。

### 1.2 允许转为 Go 的必要条件

只有同时满足以下条件，才可评估单城、小流量、受控试运营；任何一项缺失都保持 `No-Go`：

- 两个当前代码/隐私 finding 在新精确 SHA 上修复，并经独立复审关闭。
- 最终离线树在 Node 20 上通过测试、coverage threshold、lint、共享副本同步和 strict preflight；不得以占位配置换取假绿。
- T0-09 的可重入迁移、计数核验、代码/schema 回滚和恢复演练有可审计证据。
- 真实预发布环境完成索引、权限、timer、HMAC adapter、存储、密钥和监控验收。
- T0-10 在两部真机、至少三个账号上完整执行，严重缺陷为零且证据可按关联 ID 追踪。
- 外部 `RELEASE-MANIFEST` 在提交后记录最终 `RELEASE_SHA`；本报告不记录自己的提交 SHA。

## 2. 审计对象与证据等级

### 2.1 最终字段契约

以下占位符不得由人工摘抄旧报告替换，必须来自最终独立复审的同一个精确对象：

| 字段 | 草稿值 |
| --- | --- |
| `AUDITED_CODE_SHA` | `FINALIZE_AFTER_REWORK(AUDITED_CODE_SHA; source=git rev-parse <final-reviewed-code-ref>)` |
| `TREE` | `FINALIZE_AFTER_REWORK(TREE; source=git rev-parse <AUDITED_CODE_SHA>^{tree})` |
| `AUDIT_TIME` | `FINALIZE_AFTER_REWORK(AUDIT_TIME; source=/usr/bin/date -u +%Y-%m-%dT%H:%M:%SZ at final gate completion)` |
| `FUNCTION_COUNT` | `FINALIZE_AFTER_REWORK(FUNCTION_COUNT; source=/usr/bin/node inventory comparing deployable cloudfunction directories with PREFLIGHT-MANIFEST.functions)` |
| `COLLECTION_COUNT` | `FINALIZE_AFTER_REWORK(COLLECTION_COUNT; source=/usr/bin/node require cloudfunctions/_shared/collections.js AUTO_COLLECTIONS.length)` |
| `TEST_SUITES` | `FINALIZE_AFTER_REWORK(TEST_SUITES; source=final Jest JSON output for AUDITED_CODE_SHA)` |
| `TESTS_PASSED` | `FINALIZE_AFTER_REWORK(TESTS_PASSED; source=final Jest JSON output for AUDITED_CODE_SHA)` |
| `COVERAGE` | `FINALIZE_AFTER_REWORK(COVERAGE; source=final Jest coverage text-summary for AUDITED_CODE_SHA)` |
| `PREFLIGHT_SUMMARY` | `FINALIZE_AFTER_REWORK(PREFLIGHT_SUMMARY; source=/usr/bin/node scripts/preflight.js --check --json on AUDITED_CODE_SHA with release config fixture)` |
| `T0_FINAL_VERDICT` | `FINALIZE_AFTER_REWORK(T0_FINAL_VERDICT; source=final-review machine-readable acceptance matrix for AUDITED_CODE_SHA)` |
| `GO_NO_GO` | `FINALIZE_AFTER_REWORK(GO_NO_GO; source=external RELEASE-MANIFEST gate aggregation over final offline and real-environment evidence)` |

对象边界如下：

| 对象 | 定位 | 可作何种证据 |
| --- | --- | --- |
| `19c748177f9276187313b0300bc84581fdda0c5e` | **pre-final audited snapshot** | 可引用其历史离线结果和当时 findings；不得称为最终 release |
| `edb66080c5ff5c764c1db3137002be4a2fd4719d` | 审查文档提交；本草稿起点 | 只证明 review 记录的版本，不是 `AUDITED_CODE_SHA` |
| 本报告草稿提交 | 文档产物 | 报告正文不记录其 SHA，也不把它当代码审计对象 |
| 最终 release | rework、终审和真实环境验收后的外部对象 | `RELEASE_SHA` 只由提交后的外部 `RELEASE-MANIFEST` 记录 |

`19c7481..edb6608` 只改动 `PROGRESS.json` 和 `STATUS.md`；这能说明代码文件未随审查文档提交变化，但不能把 `edb6608` 重新命名为最终代码审计对象。

### 2.2 证据等级

| 等级 | 含义 | 可以证明 | 不能证明 |
| --- | --- | --- | --- |
| E0 仓库实现 | 源码、配置声明、manifest、测试代码存在 | 设计和实现入口存在 | 实现正确、部署生效或生产可用 |
| E1 离线验收 | 精确 Git 对象上的 Jest、coverage、lint、sync、静态 preflight 与定向探针 | 桩环境行为、静态契约和离线回归 | 真实 SDK、索引、ACL、timer、回调、真机或 P95 |
| E2 预发布验收 | 真实 AppID/云环境、控制台配置、两机三账号和受控故障注入 | 目标环境的权限、时序、性能和端到端行为 | 长期生产稳定性或真实用户指标 |
| E3 生产证据 | 受控发布后的监控、告警、恢复演练与事件复盘 | 实际运行质量 | 未采集或未定义的商业、合规和用户结论 |

本报告严格区分 E0、E1、E2、E3。“代码存在”“离线 accept”“真实环境通过”不得互相替代。

## 3. 系统库存

### 3.1 起草时只读机械盘点

以下是本草稿在 `edb6608` 起点、`/usr/bin/node` 下的只读观察。因代码与 `19c7481` 相同，可作为 pre-final 库存交叉核对；最终值仍必须填入第 2.1 节占位符。

| 项目 | 机械观察 | 来源与边界 |
| --- | --- | --- |
| Node | `/usr/bin/node v20.20.2` | 根 `package.json` 与 lockfile 均约束 `>=20 <21`；未使用 `/opt/node` 或 Node 24 |
| 小程序页面 | 13 个注册页面 | 解析 [`miniprogram/app.json`](../miniprogram/app.json)；最终页面数不由本行冻结 |
| 可部署云函数 | 20 个目录 | 同时具有 `index.js`、`package.json`、`package-lock.json` |
| manifest | 20 个函数，和目录集合完全一致 | [`docs/DEPLOYMENT_PREFLIGHT.md`](DEPLOYMENT_PREFLIGHT.md) 中机器可读 manifest；另观察到 41 条索引、3 个 trigger、1 个 callback、4 个模板映射 |
| 自动集合 | 22 个 | [`cloudfunctions/_shared/collections.js`](../cloudfunctions/_shared/collections.js) 的 `AUTO_COLLECTIONS`；`config/app` 需手工配置，不在自动清单 |
| 云函数 SDK | 20/20 个函数包只直接声明 `wx-server-sdk@2.6.3` | 每份 package 与 lockfile 根依赖一致，解析版本均为 `2.6.3`；不证明目标云运行时兼容性或供应链安全 |
| Git 历史 | 起点有 95 个可达提交、其中 5 个 merge、307 个 tracked paths | `git rev-list` / `git ls-tree`；只用于否定“仓库只有一提交”的旧说法，最终 release 计数可能变化 |

pre-final 的 20 个函数按职责分组为：

- 身份与管理：`login`、`admin`、`applyMaster`。
- 维修订单：`publishOrder`、`getOrders`、`grabOrder`、`finishOrder`、`confirmOrder`、`cancelOrder`、`submitReview`、`complain`。
- 商品：`publishListing`、`getListings`、`updateListing`。
- 媒体与合规：`registerUpload`、`mediaCheckCallback`、`requestDeletion`。
- 调度与补偿：`cronTimeout`、`moderationWorker`、`invariantWorker`。

pre-final 的 22 个自动集合为：

- 核心业务：`users`、`masters`、`orders`、`reviews`、`member_logs`、`complaints`、`listings`、`contact_logs`。
- 媒体与审核：`media_checks`、`upload_logs`、`moderation_jobs`、`moderation_callback_inbox`、`moderation_worker_state`、`moderation_reviews`。
- 事件、删除与审计：`outbox_events`、`deletion_requests`、`audit_ledger`、`key_escrow`、`cron_logs`。
- 一致性 worker：`invariant_checks`、`invariant_events`、`invariant_worker_state`。

### 3.2 已废止的旧口径

| 旧说法 | 当前处理 |
| --- | --- |
| 18 个云函数 | 已过期；pre-final 机械盘点为 20，最终使用 `FUNCTION_COUNT` 占位符 |
| 12 个自动集合 | 已过期；pre-final `AUTO_COLLECTIONS` 为 22，最终使用 `COLLECTION_COUNT` 占位符 |
| 36 suites / 565 tests | 仅属早期历史基线；不得覆盖 `19c7481` 的 48/926 历史证据，更不得冒充最终结果 |
| Node 24 复核 | 不再是有效工程基线；仓库与本次盘点均使用 Node 20 |
| 仓库只有一提交 | 已过期；`edb6608` 起点已有 95 个可达提交 |

## 4. 已实现能力与边界

| 能力 | E0 仓库证据 | 已知边界 |
| --- | --- | --- |
| 服务端信任边界 | 云函数从微信上下文获取调用身份；订单、商品、师傅与管理查询有角色判断和字段白名单 | 真实数据库/存储权限规则和越权负向测试尚无 E2 证据 |
| 订单与商品状态机 | 条件更新、单赢家抢单、订单双方详情与市场字段分层存在 | 真实云条件更新、复合索引选择与并发时序未验证 |
| 发单幂等 | 发单页固定会话 `requestId`；`publishOrder` 以调用身份与 `requestId` 生成确定性订单 ID，并保存 fingerprint | 真实网络超时、云端 commit 结果未知和照片上传链路仍需预发布故障注入 |
| 关键事务 | 会员日志/权益、订单投诉/冻结以及审核释放路径存在事务和重读收敛代码 | T0-04 worker 仍有 deadline finding；`wx-server-sdk@2.6.3` 真实事务行为未验证 |
| 内容审核 fail-closed | 目标级 `moderationState`、确定性 `moderation_jobs`、callback inbox、lease/retry、`dead_letter`、人工复核代码存在 | T0-05 仅 offline accept；真实内容安全权限、回调时序和审核 P95 未验证 |
| outbox 与死信 | 新订单 outbox 初始 `blocked_moderation`，审核通过后释放；审核/清理路径有 dead-letter 状态 | 当前 outbox 是业务事件/释放契约，不等于完整通知投递系统，也不证明微信最终送达 |
| HMAC 与内部来源闸 | 回调 envelope 以 `MODERATION_CALLBACK_HMAC_KEY` 校验；两个 worker 拒绝带客户端身份的调用，并检查 timer 事件形状或强 token | adapter、timer payload、ACL 与密钥注入均只到 E0/E1，不是已部署事实 |
| 删除、伪名化和审计 | 稳定游标 worker、`audit_ledger`、`key_escrow` 占位接口和版本化删除矩阵存在 | 三个 `invariant_*` 集合漏矩阵；PII detector、密钥托管、云日志/存储删除和 ledger ACL 未验证 |
| 可观测性 | `requestId` / `correlationId` / 业务 ID / `traceId` 关联协议、结构化 logger、事件与指标 schema 存在 | T0-08 仅 offline contract accept；生产 sink、告警和最终送达不可由仓库证明 |
| 发布门禁 | Node 20 约束、机器可读 manifest、`scripts/preflight.js`、Jest `coverageThreshold`、CI 命令和共享代码同步检查存在 | strict preflight 当前仍有两项真实发布占位失败；静态 pass 不证明控制台状态 |
| 前端闭环 | 师傅路由、发单 `requestId`、图片移除/校验、页面刷新与错误状态有仓库实现和离线测试 | 微信开发者工具编译、包体、权限弹窗和真机交互未验收 |

项目当前仍保持“不代收维修费或商品货款”的代码边界，没有支付、分账、退款和对账链路。任何未来在线支付都应作为独立资质、资金安全与合规项目，不属于本次 T0 发布范围。

## 5. T0-01 至 T0-10 状态矩阵

本表记录 `19c7481` / `edb6608` 起草快照，不是并行 rework 后的最终 verdict。最终整表由 `T0_FINAL_VERDICT` 占位符替换或确认。

| T0 | 实现与离线证据 | 真实环境证据 | 起草时状态 |
| --- | --- | --- | --- |
| T0-01 配置与部署预检 | Node 20、manifest、静态 preflight、coverage threshold 和 CI 契约存在 | AppID、云环境、主体、客服电话、模板和目标云运行时未验证 | **部分交付 / blocked by release config**；不能标完成 |
| T0-02 云环境安全与索引 | 权限、索引、trigger、callback 声明及 HMAC/source guard 存在 | 控制台索引、数据库/存储权限、OpenAPI、timer/ACL、冷启动与远端 drift 均未验证 | **未完成 E2 验收** |
| T0-03 发单幂等 | `requestId`、确定性订单/任务/outbox、payload fingerprint 与离线行为测试存在 | 真实超时重试、消息发送和云存储链路未验证 | **实现存在，任务级终审待定**；不得直接写 accept |
| T0-04 关键一致性 | 事务、不变量 check/event、分钟 worker 与大量离线用例存在 | 真实事务、timer、索引和五分钟墙钟 P95 缺失 | **rework / blocked**；deadline finding 未关闭 |
| T0-05 内容审核 | 目标级可见性、任务状态机、回调 inbox、dead-letter、outbox 原子释放已获历史离线复审 | 真实权限、HMAC adapter、回调、timer ACL、存储清理和审核 P95 缺失 | **offline accept only** |
| T0-06 删除与去标识化 | 游标删除、审计账本、伪名化、残留扫描与矩阵存在 | 密钥、PII detector、云日志/存储、备份与 ledger ACL 缺失 | **rework / blocked**；累计树漏三个 `invariant_*` 集合 |
| T0-07 前端闭环 | 路由、表单、页面失效和离线前端测试存在 | 开发者工具编译、包体、真机权限和关键页面 smoke 缺失 | **实现存在，未完成 E2 验收** |
| T0-08 可观测性与门禁 | 关联协议、logger、事件/指标口径、coverage/preflight/CI 契约获历史离线复审 | 生产 sink、告警、真实 trace、订阅送达和运行指标缺失 | **offline accept only** |
| T0-09 迁移与回滚 | 仓库有局部 `backfillCityKeys` 和审核旧记录辅助逻辑，但没有统一版本化迁移交付 | 无 dry-run、断点续跑、计数核验、回滚或恢复演练 | **未交付** |
| T0-10 双机三账号 | 报告/文档有场景清单，离线测试覆盖部分业务行为 | 无真实 AppID、两部真机、三账号或端到端证据包 | **未交付** |

结论约束：T0-05/T0-08 的 “offline accept” 只对应 E1；T0-04/T0-06 当前是 rework；T0-09/T0-10 当前是未交付。任何最终状态变化都必须绑定新的精确审计对象。

## 6. 当前 findings

### F-01 — Blocking：deadline 后仍启动 fallback 工作

pre-final `cloudfunctions/_shared/invariant.js` 中，受 `runGuard(result)` 保护的 seed/claim 阶段结束后，仍无条件调用 `triageUnclaimedSeeded(...)`；其循环没有 deadline 检查。独立探针在强制越过 deadline 后观察到：`timedOut=true`、`claimed=0`、`triagedUnclaimed=100`，并继续产生 100 个 MANUAL/hold 路径操作。

影响：50 秒软截止不能界定 60 秒硬超时前的剩余数据库、hold 和 transaction 工作，worker 可能在状态持久化前被平台终止。离线全量测试与 coverage 通过不能覆盖该语义探针。

关闭条件：新 SHA 必须在启动每个数据库/事务步骤前重新检查 deadline，或实现可证明、逐步扣减的安全收尾预算；定向探针、全量门禁和独立源码复审均须通过。并行修复尚未复审，本 finding 仍开着。

### F-02 — Blocking：删除矩阵漏三个自动集合

pre-final 机械差集为：

```text
AUTO_COLLECTIONS = 22
matrixCollections() = 21
missing = invariant_checks, invariant_events, invariant_worker_state
```

这三个集合由 T0-04 累积集成新增，却没有进入 T0-06 的版本化处置矩阵、文档和完整性门禁。现状不能支持“全集合删除/残留核验已覆盖”的结论。

关闭条件：逐集合声明身份字段、业务 ID、自由文本、保留/删除/伪名化策略、残留扫描和索引要求；更新文档，并增加 `AUTO_COLLECTIONS - matrixCollections() = []` 的阻断测试。并行修复尚未复审，本 finding 仍开着。

### F-03 — Gate：并行 rework 不是已接受结果

实施 worktree、实现方测试输出或新的未审 SHA 均不能自动改变本报告。必须对最终累积树复核 patch/merge 语义，确认共享母本与所有部署副本一致，并在同一精确树运行全部门禁后，才能更新最终字段。

### F-04 — Release blocking：strict preflight 仍有真实占位

本次只读 strict preflight 返回 27 passed / 2 failed，失败项为：

- `config.appid`：AppID 仍是占位或不符合发布形状。
- `config.values`：`CLOUD_ENV`、`COMPANY_NAME` 和四个订阅模板 ID 未成为发布值；客服电话也属于预检检查范围。

这两个失败不是业务测试失败，也不能通过提交真实凭据、伪造 AppID 或降低检查来消除。发布值应只在受控临时配置或部署环境注入。

最终复审还需报告是否出现新的 finding；本草稿不声明“除此之外无问题”。

## 7. 离线门禁

### 7.1 `19c7481` 历史证据

以下结果可以准确标为 pre-final `19c7481` 的历史证据，不得写成 rework 后 fresh 结果：

| 门禁 | `19c7481` 历史结果 | 解释 |
| --- | --- | --- |
| Node | `v20.20.2` | 符合根包 `>=20 <21` |
| Jest | 48 suites / 926 passed / 0 failed | E1 桩环境，不是云端验收 |
| Coverage | Statements 81.34% / Branches 72.50% / Functions 82.45% / Lines 85.43% | 高于 S78/B70/F65/L80 阈值 |
| ESLint | passed | 仅静态代码质量门禁 |
| Shared sync | passed | 母本与部署副本在该对象一致 |
| Strict preflight | 27 passed / 2 failed | 失败仅为 `config.appid` 与 `config.values` 发布占位；命令总体 exit 1 |

这组证据说明 19c 的离线回归和 coverage threshold 通过，但总体 release gate 仍未通过：两个语义 finding、发布配置以及 E2/E3 缺口都不由测试数量抵消。

### 7.2 本次草稿会话的只读检查

本次没有安装依赖，也没有重跑 Jest、coverage 或 lint，因此不会把历史 48/926 重写成 “fresh”。只执行了：

- `/usr/bin/node --version`：`v20.20.2`。
- 页面、函数、manifest、`AUTO_COLLECTIONS`、20 份 SDK package/lockfile 与 Git 计数的只读盘点。
- `/usr/bin/node scripts/preflight.js --check --json`：27 passed / 2 failed，和历史占位项一致。
- `/usr/bin/node scripts/sync-shared.js --check`：passed。
- `AUTO_COLLECTIONS - matrixCollections()` 探针：精确缺少三个 `invariant_*` 集合。

最终门禁必须在 `AUDITED_CODE_SHA` 上重新 fresh 执行，并填入 `TEST_SUITES`、`TESTS_PASSED`、`COVERAGE` 和 `PREFLIGHT_SUMMARY`。历史数字不能复制进这些字段。

## 8. 真实云与发布缺口

| 范畴 | 仓库目前最多证明 | 仍需 E2/E3 证据 |
| --- | --- | --- |
| AppID 与配置 | 字段、形状和占位检测存在 | 企业 AppID、真实云环境、运营主体、客服电话、四模板已审批且前后端一致 |
| 云函数运行时 | Node 20 离线契约和 20 份 SDK lockfile 一致 | 控制台实际运行时、逐函数部署/安装、冷启动和 `wx-server-sdk@2.6.3` 真实兼容性 |
| 数据库 | 41 条 pre-final 索引声明和查询契约存在 | 索引已创建、索引选择、权限规则、真实事务/条件更新和远端 drift 为零 |
| Timer 与 ACL | 三个 trigger 声明、`clientCallable=false` 与来源闸存在 | 原生 timer payload、运行频率、worker ACL、客户端伪造负向测试和五分钟墙钟 P95 |
| 媒体回调 | HMAC envelope、callback inbox、重试与去重代码存在 | 原生微信事件到受控 adapter 的签名/转发/送达、callback ACL、乱序/重复和审核 P95 |
| 存储 | 上传命名空间、登记和清理代码存在 | 存储权限、临时链接边界、违规/孤儿/删号文件真实删除和残留核验 |
| 密钥与隐私 | HMAC 环境变量名、伪名化接口、ledger 和矩阵存在 | 密钥生成/托管/轮换/审批、PII detector、云日志保留、ledger ACL 和管理员交接 |
| 订阅消息 | 模板映射、授权/accepted/failed/unknown 口径存在 | 模板审核、用户授权、真实发送和最终送达；API accepted 不能称为送达 |
| 监控 | 结构化 logger、指标/事件 schema 和健康查询存在 | 生产 sink、告警路由、阈值演练、值班响应和持续运行数据 |
| 性能 | 离线假时钟和桩测试存在 | 审核、invariant、读写路径的真实 P50/P95；本报告不伪造任何性能样本 |
| 客户端 | 页面和离线前端测试存在 | 微信开发者工具编译、包体、两部真机、权限、弱网、分享回流和三账号闭环 |
| 备份恢复 | 删除矩阵提到备份约束 | 备份范围、保留、加密、访问控制、恢复点、恢复演练和经批准的 RPO/RTO |

没有真实业务数据，因此本报告不提供生产、用户、商业、合规或转化数字；也不把目标阈值写成实测值。

## 9. T0-09 迁移与回滚

### 9.1 当前状态

T0-09 **未交付**。现有 `backfillCityKeys` 和审核旧记录辅助逻辑是局部能力，不构成统一的 schema 版本、可重入迁移、全量计数、发布顺序、回滚和恢复演练。

### 9.2 必须交付的迁移闭环

| 阶段 | 必须产物 | 失败处理 |
| --- | --- | --- |
| 计划与盘点 | 源/目标 schema 版本、字段映射、受影响集合/索引、历史 UGC 默认不可见策略 | 未冻结 schema 或矩阵时停止执行 |
| Expand | 向前兼容字段、索引和代码先部署；旧数据仍可读 | 代码回滚到兼容版本，不破坏旧读路径 |
| Dry-run | 只读扫描，输出批次输入、跳过、例外、预计变更和脱敏摘要 | 不写业务数据；异常先修规则 |
| Backfill | 稳定游标、checkpoint、lease、幂等批次 ID、可中断续跑 | 重跑同一批次不得重复副作用 |
| Verify | 源/目标/跳过/失败计数守恒，抽样字段规则、待审可见性、删除矩阵和残留扫描通过 | 任一计数或语义不符则禁止 cutover |
| Cutover | feature flag 或版本门控制新读写，观察错误、积压和审核可见性 | 触发条件满足时回切兼容读路径 |
| Contract | 仅在观察期和回滚窗口结束后移除旧字段/索引 | 未完成恢复演练前不得执行不可兼容收缩 |

迁移至少覆盖 `moderationState`、确定性审核任务/outbox、伪名主体、删除矩阵新增集合和历史城市键；相关路径应以超过 1000 条的预发布 fixture 验证稳定游标、中断续跑和不重不漏。fixture 规模是验收条件，不是生产数据声明。

### 9.3 回滚边界

- **代码与兼容 schema**：必须能回滚或 roll-forward，并证明回滚时不会公开待审 UGC。
- **索引与配置**：记录应用前后 manifest 与 drift，按兼容顺序回退。
- **数据 backfill**：只有定义逆变换且未丢信息的字段才可反向；否则保留兼容读或 roll-forward。
- **删除与去标识化**：一旦执行不可回滚，不能用备份恢复已依法删除的身份数据。防误操作依赖二次确认、权限隔离、审计证据和受保留策略约束的恢复点。

验收证据应包含精确迁移代码 SHA、dry-run 报告、各批 checkpoint、计数守恒、故障注入、回滚/恢复记录和脱敏日志；不得包含 PII 或密钥。

## 10. T0-10 双机三账号验收

### 10.1 当前状态与前置条件

T0-10 **未交付**。开始前必须具备真实预发布 AppID/云环境、两部物理设备、至少三个隔离微信账号、可操作管理员、已应用索引/权限/timer/callback、受控测试数据和一键环境复位。缺任一项不得把离线测试替代为终验。

### 10.2 最小场景矩阵

| 场景 | 角色/设备 | 必须留存的脱敏证据 |
| --- | --- | --- |
| 登录与角色路由 | A 普通用户；B/C 师傅；管理员 | 角色状态、页面路由、云函数结果和关联 ID |
| 维修完整生命周期 | A 发单，B 抢单/完工，A 驳回或确认/评价 | 每个状态、唯一业务 ID、事务结果与日志关联 |
| 并发抢单 | B/C 分别在两机同时抢 A 的同一订单 | 仅一个成功、失败方业务错误、最终单一 master |
| 发单幂等 | A 在成功响应丢失/弱网后复用同一 `requestId` | 单一订单/任务/outbox，payload 冲突被拒 |
| 商品闭环 | B 发布，A 浏览/取号；卖家改价/上下架/已售；管理员处理举报 | 字段披露、额度、状态机与权限证据 |
| 内容审核 | 合规/违规文本与图片、重复/延迟/乱序回调、dead-letter/人工复核 | 未批准目标始终不可公开，outbox 不提前释放 |
| Timer 与不变量 | 构造超时订单、投诉/hold 孤立状态和积压 | 真实 timer 触发、索引命中、墙钟耗时、修复或转人工 |
| 删除流程 | 无进行中业务的测试账号提交并执行删除 | 矩阵覆盖、文件/结构化残留、审计链和不可逆确认 |
| 权限与恢复 | 拒绝定位/相册、客户端伪造 worker/callback、云函数超时、分享回流 | fail-closed、无越权副作用、可理解错误和页面恢复 |

长周期清理应使用受控旧时间戳 fixture，不以自然等待代替；真实 timer 本身仍须连续运行并留证。证据包只记录脱敏账号代号、业务/关联 ID、时间、设备/版本和结果，不记录手机号、地址、原始 OPENID、fileID、签名或密钥。

## 11. 部署、备份与恢复

### 11.1 发布顺序

1. 独立复审锁定一个精确 `AUDITED_CODE_SHA` 与 `TREE`，工作树无额外差异。
2. 在 `/usr/bin/node` Node 20 环境运行 fresh Jest、coverage、lint、sync 和 preflight；真实配置只放受控临时 fixture 或部署 secret store。
3. 先应用向前兼容的集合/索引/权限，再部署云函数并确认 20 个或最终 `FUNCTION_COUNT` 个函数的运行时与依赖安装。
4. 配置并负向验证 `cronTimeout`、`moderationWorker`、`invariantWorker`、HMAC adapter、callback ACL、内部 token 和存储权限。
5. 执行 T0-09 dry-run/backfill/verify/cutover，再运行远端 drift check。
6. 完成管理查询、公开查询、权限、回调、timer、订阅和删除 smoke，观察队列、错误和告警。
7. 完成 T0-10；由外部 `RELEASE-MANIFEST` 记录 `RELEASE_SHA`、审计 tree、门禁摘要、环境 manifest 摘要和验收证据索引。

任何阶段失败都停止向下一阶段推进。不得把 secret、真实配置值、PII 或本报告自身提交 SHA 写入报告。

### 11.2 备份与恢复要求

- 定义数据库、云存储、配置、索引/权限声明和审计证据的备份范围；列明明确不在备份中的平台日志边界。
- 规定加密、最小访问、审批、保留与到期删除；备份同样受删除矩阵约束，不能成为永久 PII 副本。
- 每次不可兼容迁移前建立受控恢复点，并记录版本、范围和校验摘要，不记录敏感值。
- 在隔离环境执行恢复演练：校验集合/文件计数、索引/权限、关键业务读取、待审不可见、worker 不误触发和审计链可读。
- 经批准的 RPO/RTO 当前未定义；必须由业务与运维基于恢复演练设定，本报告不虚构数字。
- 已执行的数据删除和去标识化不可通过常规回滚恢复；恢复流程必须重新应用删除/保留差异，防止被删身份重新出现。

当前没有备份成功、恢复成功或灾备可用的 E2/E3 证据，不能写成已具备生产恢复能力。

## 12. 下一步

按以下顺序收口：

1. T0-04 修复 deadline 后 fallback；T0-06 把三个 `invariant_*` 集合纳入矩阵、文档和完整性阻断测试。两项都提交新的精确 SHA。
2. 独立 reviewer 在最终累积树复核 merge/共享副本语义，重跑语义探针和全部 Node 20 离线门禁，填充第 2.1 节所有占位字段。
3. 交付 T0-09 的版本化迁移、dry-run、断点续跑、计数守恒、兼容发布、回滚和恢复演练。
4. 在真实预发布环境完成 T0-01/T0-02，并补 T0-04/T0-05/T0-06/T0-08 的 timer、索引、事务、P95、回调、存储、密钥、ACL、订阅和监控证据。
5. 执行 T0-10 双机三账号验收，形成不含 PII/secret 的证据包。
6. 在外部 `RELEASE-MANIFEST` 生成最终 `RELEASE_SHA` 和 Go/No-Go 决定；在此之前持续保持公开发布 `No-Go`。

本草稿的交付目标是为最终复审提供可机械填充的报告框架，不是声称 T0、发布或生产准备已经完成。

## 13. 精简历史时间线

| 时间/对象 | 事件 | 本报告中的定位 |
| --- | --- | --- |
| 2026-08-20 / `17dd8ba` | 初版技术评估形成，记录 18 函数、12 集合、36/565、Node 24 和单提交等早期口径 | 历史背景；这些口径均已废止，不再作为当前事实 |
| 2026-08-23 | T0-05 与 T0-08 获离线 accept；T0-04/T0-06 经多轮 rework/整合 | 只能按 E1 与当时精确对象解释，不代表 E2/E3 |
| `19c7481` | T0-04 累积整合后的 pre-final 独立审查；48/926、coverage、lint/sync 与 27/2 preflight 证据形成，同时发现 deadline 与删除矩阵阻断 | **pre-final audited snapshot**，当前 blocked 基线 |
| `edb6608` | 更新 `PROGRESS.json` / `STATUS.md` 记录累积 rework verdict | 审查文档提交；本草稿起点，不是最终代码或 release SHA |
| rework 后终审 | 新精确对象、全部 fresh 门禁、真实环境证据和 T0-09/T0-10 结果待形成 | 由第 2.1 节最终字段与外部 `RELEASE-MANIFEST` 收口 |
