# Aircon Bang 项目最终技术报告

> 文档状态：`FINAL`（代码审计与离线门禁收口）<br>
> 代码结论：`CODE_ACCEPTED / OFFLINE_GATES_PASS`<br>
> 发布结论：`RELEASE_BLOCKED_EXTERNAL / No-Go`<br>
> 审计代码：`0905651a5b652b173eddbfea707989e99d5ed290`<br>
> 审计 tree：`d4b46175e320e657eb50ee9a28275c9a32c2f9ff`<br>
> 最终 reviewer 结论记录时间（UTC）：`2026-08-24T02:54:20.058266463Z`

本报告只收口精确代码对象上的仓库实现、离线门禁和独立复审。它不把代码接受等同于发布就绪，也不声称真实 AppID、云环境、生产配置、部署、迁移、真机、备份恢复、平台提交或生产运行已经完成。本报告不记录自身 docs 提交 SHA；后续如形成 release 候选，最终 `RELEASE_SHA` 只能由提交后的外部 `RELEASE-MANIFEST` 记录。

## 1. 执行结论与 Go/No-Go

### 1.1 结论

审计代码已经完成返工、原生宿主门禁和最终独立复审：

- `CODE_ACCEPTED`：最终 reviewer verdict 为 `PASS`，P0、P1、P2、P3 均无 actionable finding。
- `OFFLINE_GATES_PASS`：`status.env` 机械记录 `CODE_GATES_PASS=1`；全量 Jest、coverage threshold、ESLint、共享副本同步、累计 diff check 和证据合同均退出 0。
- `RELEASE_BLOCKED_EXTERNAL`：同一 `status.env` 机械记录 `RELEASE_READY=0`，发布仍为 `No-Go`，不得描述为 release ready。

发布阻断不是新的代码 rework，而是尚未提供的外部发布事实：

1. `config.appid` 与 `config.values` 两组发布配置检查仍失败。
2. 真实云环境的权限、索引、运行时、部署、回调、timer、ACL、密钥和性能未验收。
3. T0-09 迁移、核验、回滚与恢复演练未执行。
4. T0-10 双机三账号端到端验收未执行。
5. 备份恢复、合规/平台审批及黑客松提交材料未形成。

### 1.2 未来转为 Go 的必要条件

只有以下外部证据全部形成后，才可由外部发布清单重新做 Go/No-Go：

- 在受控环境注入真实 AppID、`CLOUD_ENV`、运营主体、客服电话、四个模板 ID、管理员身份和所需密钥/token；真实值不得提交到本报告。
- 在目标云环境完成运行时、20 个云函数、集合/索引、数据库与存储 ACL、OpenAPI、三个 timer、媒体 HMAC adapter/callback 和监控告警验收。
- 完成 T0-09 的 dry-run、可重入 backfill、计数守恒、cutover、回滚/roll-forward 与隔离恢复演练。
- 完成 T0-10 两部真机、至少三个隔离账号的场景矩阵，严重缺陷为零，证据不含 PII、fileID、签名或密钥。
- 完成备份/恢复、平台审批和提交材料复核，并由外部 `RELEASE-MANIFEST` 绑定最终 release 对象。

## 2. 审计对象与证据等级

### 2.1 精确审计对象

| 字段 | 机械值 | 来源 |
| --- | --- | --- |
| Audited code SHA | `0905651a5b652b173eddbfea707989e99d5ed290` | 原生门禁 `identity.env` 与最终 reviewer verdict |
| Audited tree | `d4b46175e320e657eb50ee9a28275c9a32c2f9ff` | 原生门禁 `identity.env`；本地 `git rev-parse <SHA>^{tree}` 复核一致 |
| Audited code parent | `ef60450e56a8c6e8b5e662cd7793022f9d3bfefa` | 本地 Git 对象复核 |
| 原生门禁 UTC 窗口 | `2026-08-24T02:39:26Z` 至 `2026-08-24T02:41:17Z` | `identity.env` / `status.env` |
| 最终 reviewer attempt UTC | `2026-08-24T02:41:17Z` 起；结论文件记录于 `2026-08-24T02:54:20.058266463Z` | attempt 路径时间戳与 verdict 文件 UTC mtime |
| 最终 reviewer verdict | `PASS` | 指定 verdict 原文 |
| Release readiness | `BLOCKED` | 指定 verdict 原文及 `RELEASE_READY=0` |

原生门禁证据目录：

`/root/.local/state/hackathon-finalize-supervisor/gates/run-20260824T023925Z`

最终 reviewer verdict：

`/root/.local/state/hackathon-finalize-supervisor/tasks/final-review-r1-0905651a5b65/attempt-1-20260824T024117Z.last.md`

`EVIDENCE.sha256` 实际列出 24 项，本次已逐项重算为 `OK`。最终 reviewer 原文中的“22 项”与当前机械清单行数不一致；本报告采用清单实际值 24/24，这一计数文本偏差不改变各文件哈希通过或 reviewer 的代码 verdict。审计对象是上述代码 SHA/tree，不是报告提交，也不是尚未生成的 release SHA。

### 2.2 证据等级

| 等级 | 本报告中的含义 | 可以证明 | 不能证明 |
| --- | --- | --- | --- |
| E0 仓库证据 | 精确 tree 中的源码、测试、声明和文档 | 实现入口、schema、静态契约存在 | 部署生效、云端行为或生产质量 |
| E1 离线验收 | 原生宿主门禁、独立探针和最终 reviewer | 桩环境行为、覆盖率门槛、代码 finding 关闭 | 真实 SDK、索引、ACL、timer、回调、真机或 P95 |
| E2 预发布验收 | 真实 AppID/云环境、控制台状态、两机三账号 | 目标环境权限、时序、性能与端到端结果 | 长期生产稳定性和真实用户结论 |
| E3 生产证据 | 受控发布后的监控、告警、恢复和事件复盘 | 实际运行表现 | 未采集的商业、合规或用户指标 |

本次达到 E0/E1；E2/E3 均未完成。

## 3. 系统库存

库存均从审计代码对象机械读取。

### 3.1 页面库存：13

`miniprogram/app.json` 注册页面为：

1. `pages/index/index`
2. `pages/market/market`
3. `pages/listingDetail/listingDetail`
4. `pages/publishListing/publishListing`
5. `pages/myListings/myListings`
6. `pages/publish/publish`
7. `pages/orders/orders`
8. `pages/orderDetail/orderDetail`
9. `pages/pool/pool`
10. `pages/masterApply/masterApply`
11. `pages/mine/mine`
12. `pages/admin/admin`
13. `pages/agreement/agreement`

### 3.2 可部署云函数库存：20

`_shared` 是共享母本，不是可部署云函数。20 个可部署目录为：

- 身份与管理：`login`、`admin`、`applyMaster`。
- 维修订单：`publishOrder`、`getOrders`、`grabOrder`、`finishOrder`、`confirmOrder`、`cancelOrder`、`submitReview`、`complain`。
- 商品：`publishListing`、`getListings`、`updateListing`。
- 媒体与隐私：`registerUpload`、`mediaCheckCallback`、`requestDeletion`。
- 调度与补偿：`cronTimeout`、`moderationWorker`、`invariantWorker`。

preflight 已核对函数 manifest 与这 20 个目录一致，且各目录具有入口、package metadata 与 lockfile。该结果不证明函数已上传到真实云环境。

### 3.3 集合库存：22 个自动集合 + 1 个手工集合

`AUTO_COLLECTIONS` 精确包含 22 个数据库集合：

- 核心业务（8）：`users`、`masters`、`orders`、`reviews`、`member_logs`、`complaints`、`listings`、`contact_logs`。
- 媒体与审核（6）：`media_checks`、`upload_logs`、`moderation_jobs`、`moderation_callback_inbox`、`moderation_worker_state`、`moderation_reviews`。
- 事件、删除与审计（5）：`outbox_events`、`deletion_requests`、`audit_ledger`、`key_escrow`、`cron_logs`。
- 不变量 worker（3）：`invariant_checks`、`invariant_events`、`invariant_worker_state`。

另有唯一需手工创建和配置的 `config` 集合，因此仓库声明的数据库集合部署库存为 23 个。平台 `wx_cloud_logs` 由删除策略披露为平台例外，不属于数据库集合清单。

## 4. 已实现能力与边界

| 能力 | E0/E1 已接受事实 | 仍未验证的边界 |
| --- | --- | --- |
| 服务端信任边界 | 身份来自云函数上下文；订单、商品、师傅与管理查询有角色校验和字段白名单 | 真实数据库/存储规则、OpenAPI 与越权负向测试 |
| 订单/商品状态机 | 条件更新、单赢家抢单、状态迁移、详情分层和市场取号逻辑通过离线回归 | 真实云条件更新、索引选择、并发时序与弱网 |
| 发单幂等 | `requestId`、确定性订单/审核任务/outbox、fingerprint 和结果未知后的重读收敛存在 | 真实超时、云端 commit 结果未知与上传链路 |
| 关键一致性 | 不变量 check/event、lease、共享预算、deadline 闸、恢复点和人工转交路径获最终 reviewer 接受 | 真实事务、timer、索引和五分钟墙钟 P95 |
| 内容审核 fail-closed | 目标级 `moderationState`、确定性 job、callback inbox、retry/dead-letter、原子释放 outbox 已通过 E1 | 真实审核权限、HMAC adapter、回调/ACL、存储清理和审核 P95 |
| 删除与去标识化 | Deletion Matrix v4、22 自动集合完整性、稳定游标、lease/version fencing、残留扫描和追加式 ledger 契约获 E1 接受 | 生产密钥托管、PII detector、云日志/备份删除、ledger ACL 与真实文件清理 |
| 可观测性 | `requestId` / `correlationId` / 业务 ID / `traceId` 协议、结构化 logger、事件和指标 schema 存在 | 生产 sink、告警、真实 trace 与消息最终送达 |
| 前端闭环 | 角色路由、表单、失效处理、刷新和错误状态有离线测试 | 开发者工具编译、包体、权限弹窗与真机交互 |
| 发布门禁 | Node 20 契约、manifest、preflight、coverage threshold、CI 命令和共享副本检查有效 | strict preflight 的真实配置与全部控制台状态 |

项目仍保持“不代收维修费或商品货款”的范围，没有支付、分账、退款和对账链路。未来在线支付属于独立资质与资金安全项目，不在本次验收范围。

## 5. T0-01 至 T0-10 状态

下表把代码/E1 与真实环境/E2-E3 分开；“代码接受”不等于该 T0 的发布验收已完成。

| T0 | 代码与离线状态 | 外部发布缺口 | 收口结论 |
| --- | --- | --- | --- |
| T0-01 配置与部署预检 | Node 20、manifest、preflight、coverage threshold 和 CI 契约通过 | 真实 AppID、云环境、主体、客服电话、四模板和目标云运行时未验收 | `OFFLINE_GATES_PASS / RELEASE_BLOCKED_EXTERNAL` |
| T0-02 云环境安全与索引 | 权限、索引、trigger、callback 声明及来源闸通过静态门禁 | 控制台索引、数据库/存储 ACL、OpenAPI、timer/ACL、冷启动和 drift 未验收 | `CODE_ACCEPTED / RELEASE_BLOCKED_EXTERNAL` |
| T0-03 发单幂等 | `requestId`、确定性副作用、fingerprint 与结果未知路径通过离线回归 | 真实超时重试、云存储与消息发送未验收 | `CODE_ACCEPTED / RELEASE_BLOCKED_EXTERNAL` |
| T0-04 关键一致性 | deadline、共享预算、事务恢复和 PII 返工获最终 reviewer `PASS` | 真实事务、timer、复合索引与五分钟 P95 未验收 | `CODE_ACCEPTED / RELEASE_BLOCKED_EXTERNAL` |
| T0-05 内容审核 | fail-closed 可见性、job/callback/dead-letter 与 outbox 释放通过 E1 | 真实审核权限、HMAC adapter、回调/ACL、文件清理与 P95 未验收 | `CODE_ACCEPTED / RELEASE_BLOCKED_EXTERNAL` |
| T0-06 删除与去标识化 | Matrix v4、22 自动集合、lease fencing、三类 invariant 集合策略和残留边界获 reviewer `PASS` | 生产密钥、PII detector、云日志/备份、ledger ACL 与文件残留未验收 | `CODE_ACCEPTED / RELEASE_BLOCKED_EXTERNAL` |
| T0-07 前端闭环 | 页面路由、表单和前端闭环离线回归通过 | 开发者工具、包体、权限、弱网和真机 smoke 未验收 | `CODE_ACCEPTED / RELEASE_BLOCKED_EXTERNAL` |
| T0-08 可观测性与门禁 | 关联协议、logger、事件/指标、coverage/preflight/CI 契约通过 E1 | 生产 sink、告警、真实 trace、订阅送达和运行指标未验收 | `CODE_ACCEPTED / RELEASE_BLOCKED_EXTERNAL` |
| T0-09 迁移与回滚 | 仓库有局部兼容/回填能力，但没有本次真实迁移执行证据 | dry-run、checkpoint、计数守恒、cutover、回滚/恢复均未执行 | `NOT_EXECUTED / RELEASE_BLOCKED_EXTERNAL` |
| T0-10 双机三账号 | 离线测试覆盖部分业务行为 | 无真实 AppID、两部真机、三账号或端到端证据包 | `NOT_EXECUTED / RELEASE_BLOCKED_EXTERNAL` |

## 6. Findings

### 6.1 已关闭的代码 findings

最终 reviewer 对审计 tree 给出 `PASS`，P0-P3 均无 actionable finding。此前代码 blocker 已由精确返工和独立探针关闭：

- **F-01 soft deadline / 共享预算：已关闭。** seed 后跨越截止线时为 0 claim、0 fallback、0 transaction、0 hold write；共享预算探针为 3 个 normal + 2 个 fallback = `workBudget 5`。已启动的第 2 个事务完成，第 3 个不启动；后续轮次恢复且 6 个确定性事件唯一、不重放。
- **F-02 Deletion Matrix 漏项：已关闭。** Matrix v4 覆盖 `AUTO_COLLECTIONS=22`，唯一额外手工集合为 `config`，`wx_cloud_logs` 被排除于数据库清单。真实删除阶段探针未访问/改写三个 invariant 集合；stale v3 与旧 lease 均被 fencing 拒绝，两入口均写入 v4。
- **F-03 不变量失败 PII：已关闭。** 真实 `runWorker` 注入包含 sentinel、手机号、详细地址和 28 字符 OpenID 的异常后，递归 DB 与共享 logger 命中均为 0；只保留固定机器码、checkId、orderId 和 attempts，之后恢复为 `settled/clear_hold`，事件保持唯一。

这些关闭结论只适用于审计 SHA/tree，不自动外推到任何后续代码对象。

### 6.2 仍开放的外部发布 blockers

原生 preflight 精确只有两组失败：

1. `config.appid`：`details.invalid = ["appid.placeholder"]`。
2. `config.values`：`details.invalid = ["CLOUD_ENV", "COMPANY_NAME", "TPL_NEW_ORDER", "TPL_ORDER_TAKEN", "TPL_ORDER_FINISH", "TPL_ORDER_REJECTED"]`。

这两组均属于发布配置，不是业务测试失败。不得通过伪造值、提交真实凭据或降低门禁消除。机械失败清单没有把 `SERVICE_PHONE` 列入 `details.invalid`；这也不能替代真实客服电话的主体归属和可用性验收。

`status.env` 还明确保留以下外部 blocker 类别：

- `real-cloud`：真实运行时、权限、索引、部署、事务、条件更新、timer、callback、ACL、存储、密钥和 P95。
- `real-device`：微信开发者工具、两部真机、三账号和端到端流程。
- `migration`：迁移执行、核验、回滚/roll-forward 和恢复演练。
- `submission-materials`：截图、视频、PPT、二维码、平台审批和提交。

## 7. 离线门禁

### 7.1 原生宿主结果

| 门禁 | 退出码/结果 | 机械证据 |
| --- | --- | --- |
| 证据完整性 | 24/24 SHA-256 重算 `OK` | `EVIDENCE.sha256` |
| Config contract | 0 | thresholds S78/B70/F65/L80；脚本为 `jest --coverage --runInBand` |
| Full Jest | 0；48/48 suites，940/940 tests，0 snapshots | `full_jest.log` / `full_jest.exit` |
| Coverage Jest | 0；48/48 suites，940/940 tests | `coverage.log` / `coverage.exit` |
| ESLint | 0，stderr/log 为空 | `eslint.exit` / `eslint.log` |
| Shared sync | 0；所有副本与母本一致 | `sync.exit` / `sync.log` |
| Diff check | 0，log 为空 | `diff_check.exit` / `diff_check.log` |
| Normal preflight | 0；静态报告 27 pass / 2 fail / 0 warning | `preflight.json` |
| Strict preflight | 1；同样 27 pass / 2 fail / 0 warning | `preflight-strict.json`；仅发布配置阻断 |
| Evidence contract | 0 | 汇总身份、preflight、测试数和 coverage 的机械合同 |
| 最终 reviewer | `VERDICT: PASS`；`RELEASE READINESS: BLOCKED` | 另完成相关独立 Jest 6/6 suites、186/186 tests，`--no-cache` |

Normal 模式退出 0 只表示非阻断静态报告成功生成；其 JSON 的 `ok=false` 和两组失败仍必须保留。Strict 模式按预期因同两组真实发布配置缺口退出 1。

### 7.2 覆盖率

| 指标 | Covered / Total | 覆盖率 | 门槛 | 结果 |
| --- | ---: | ---: | ---: | --- |
| Statements | 5047 / 6193 | 81.49% | 78% | pass |
| Branches | 4238 / 5822 | 72.79% | 70% | pass |
| Functions | 607 / 730 | 83.15% | 65% | pass |
| Lines | 4453 / 5202 | 85.60% | 80% | pass |

以上都是 E1 离线数字，不是生产覆盖率、性能或用户流量。本文档收口会话没有重跑业务测试，也没有安装依赖；数字逐字来自指定原生证据和最终 reviewer。

## 8. 真实云与发布缺口

| 范畴 | 仓库/E1 最多证明 | 发布前仍需的真实证据 |
| --- | --- | --- |
| 身份与配置 | 字段、形状、模板映射和占位检测存在 | 真实 AppID、`CLOUD_ENV`、主体、客服电话、四模板、管理员 OpenID；不得写入本报告 |
| 云函数 | Node 20 离线契约、20 份入口/package/lockfile 一致 | 控制台运行时、逐函数上传安装、OpenAPI 权限、冷启动和 SDK 兼容性 |
| 数据库 | 集合/索引声明与查询契约存在 | 集合/索引实际创建、索引选择、ACL、事务/条件更新和 drift |
| Timer 与 worker | 三个 trigger 声明、客户端拒绝和来源闸存在 | 原生 payload、频率、ACL、内部 token、积压恢复与墙钟 P95 |
| 媒体回调 | HMAC envelope、inbox、重试/去重和 fail-closed 代码存在 | 原生事件到 adapter 的签名/转发/送达、callback ACL、乱序/重复与审核 P95 |
| 存储与隐私 | 上传登记、清理、删除矩阵和伪名化代码存在 | 存储权限、临时链接边界、真实文件删除/残留、密钥托管/轮换、PII detector 和 ledger ACL |
| 消息与监控 | accepted/failed/unknown 口径、logger、事件/指标 schema 存在 | 模板审核、用户授权、最终送达、生产 sink、告警路由和值班演练 |
| 性能 | 离线桩和假时钟行为可验证 | timer、审核、读写路径的真实 P50/P95；本报告没有生产样本 |
| 客户端 | 13 个页面和离线前端测试 | 开发者工具编译、包体、权限、弱网、分享回流和真机闭环 |
| 合规/业务 | 数据边界和流程文档存在 | 主体资质、隐私指引、类目、合规/平台审批、真实用户或商业结果 |

不得从本报告推导上线、生产性能、真实用户、合规审批或平台审核已经完成。

## 9. T0-09 迁移与回滚

### 9.1 当前状态

迁移尚未执行。仓库中的局部 `backfillCityKeys` 或兼容处理不构成本次真实数据迁移、核验或回滚证据。

### 9.2 必须完成的闭环

| 阶段 | 必须产物 | 失败处理 |
| --- | --- | --- |
| 盘点 | 源/目标 schema、字段映射、受影响集合/索引、历史 UGC 默认不可见策略 | schema 或删除矩阵未冻结则停止 |
| Expand | 向前兼容字段、索引和代码先落地 | 回滚兼容代码，不破坏旧读路径 |
| Dry-run | 只读批次、跳过/例外、预计变更与脱敏摘要 | 不写业务数据，先修迁移规则 |
| Backfill | 稳定游标、checkpoint、lease、幂等批次 ID、可中断续跑 | 重跑不得重复副作用 |
| Verify | 输入/变更/跳过/失败计数守恒，抽样语义、待审可见性和残留扫描 | 任一不符禁止 cutover |
| Cutover | 版本门或 feature flag、错误/积压观察 | 触发回滚条件时回切兼容读 |
| Contract | 观察期与回滚窗口结束后再移除旧字段/索引 | 恢复演练前不得不可兼容收缩 |

迁移应覆盖审核状态/任务/outbox、伪名主体、Matrix v4 新增集合和历史城市键。验收包需包含迁移代码对象、dry-run、checkpoint、计数守恒、故障注入和回滚/恢复记录，但不得包含 PII 或密钥。

### 9.3 回滚边界

- 代码与兼容 schema 应支持回滚或 roll-forward，并保持待审内容 fail-closed。
- 索引/配置按向前兼容顺序应用和回退，记录前后 manifest 摘要与 drift。
- 只有存在无损逆变换的数据才能反向 backfill；否则保留兼容读并 roll-forward。
- 已执行的数据删除/去标识化不可回滚，也不得用备份恢复已删除身份数据。

## 10. T0-10 双机三账号验收

### 10.1 当前状态

双机三账号未执行。前置条件是已配置的真实预发布 AppID/云环境、两部物理设备、至少三个隔离微信账号、可操作管理员、已应用的索引/ACL/timer/callback、受控测试数据和可复位环境。

### 10.2 最小场景

| 场景 | 角色/设备 | 必须证明 |
| --- | --- | --- |
| 登录与路由 | A 普通用户；B/C 师傅；管理员 | 服务端角色、页面路由与权限一致 |
| 维修生命周期 | A 发单，B 抢单/完工，A 驳回或确认/评价 | 每个状态唯一、关联 ID 可追踪 |
| 并发抢单 | B/C 同时抢 A 的同一订单 | 仅一人成功，最终单一 master |
| 发单幂等 | A 弱网/成功响应丢失后复用 `requestId` | 单一订单/job/outbox，冲突 payload 被拒 |
| 商品闭环 | B 发布，A 浏览/取号，卖家和管理员变更状态 | 字段披露、限额、状态机与权限正确 |
| 内容审核 | 合规/违规内容及重复、延迟、乱序回调 | 未批准目标不公开，outbox 不提前释放 |
| Timer/不变量 | 超时订单、孤立投诉/hold、积压 | 真实 timer/索引、墙钟耗时、修复或转人工 |
| 删除 | 合格测试账号申请并执行 | Matrix v4、文件/结构化残留与审计链 |
| 权限/恢复 | 拒绝授权、伪造 worker/callback、云函数超时 | fail-closed、无越权副作用、页面可恢复 |

证据只保留脱敏账号代号、业务/关联 ID、UTC 时间、设备/版本和结果，不保留手机号、地址、原始 OpenID、fileID、签名、token 或密钥。

## 11. 部署、备份与恢复

### 11.1 部署状态与顺序

当前没有部署完成证据。后续应按以下顺序执行：

1. 外部流程锁定 release 候选代码 SHA/tree，并确认与本次已审计代码关系。
2. 在受控临时配置/secret store 下运行 fresh 门禁；真实值不得进入报告或普通提交。
3. 先应用兼容集合、索引和 ACL，再部署 20 个云函数并核验运行时/依赖。
4. 配置并负向验证三个 timer、HMAC adapter/callback、内部 token、OpenAPI 与存储权限。
5. 执行 T0-09，完成远端 drift 与关键查询核验。
6. 完成管理/公开查询、权限、回调、timer、订阅、删除和告警 smoke。
7. 完成 T0-10，再由外部 `RELEASE-MANIFEST` 记录最终对象和证据索引。

任一步失败都停止向下一阶段推进。

### 11.2 备份与恢复

当前没有备份成功、恢复成功、RPO/RTO 获批或灾备可用的证据。发布前至少需要：

- 定义数据库、云存储、配置、索引/ACL 声明和审计证据的备份范围及平台日志边界。
- 明确加密、最小访问、审批、保留和到期删除；备份同样受 Matrix v4 约束。
- 在不可兼容迁移前建立受控恢复点，记录版本、范围和校验摘要，不记录敏感值。
- 在隔离环境演练恢复，核对集合/文件计数、索引/ACL、关键读取、待审不可见、worker 不误触发和审计链可读。
- 恢复后重新应用删除/保留差异，防止已删身份数据重新出现。

## 12. 下一步

1. 外部配置负责人在受控环境提供并复核真实发布配置，重新运行 strict preflight；不得向本报告填值。
2. 云环境负责人完成运行时、部署、集合/索引、ACL、OpenAPI、timer、HMAC callback、密钥、存储和监控验收。
3. 数据负责人执行 T0-09，并交付不含 PII/secret 的迁移、核验、回滚和恢复证据。
4. 测试负责人执行 T0-10，补齐真机、三账号、并发、弱网、审核、timer、删除和恢复场景。
5. 发布/合规负责人完成备份恢复、隐私/类目/主体审批及截图、视频、PPT、二维码和平台提交材料。
6. 所有外部 blocker 关闭后，由外部 `RELEASE-MANIFEST` 重新聚合 Go/No-Go；在此之前持续保持 `RELEASE_BLOCKED_EXTERNAL / No-Go`。

## 13. 精简时间线

| UTC 时间/对象 | 事件 | 收口定位 |
| --- | --- | --- |
| 2026-08-23 / pre-final review | 发现 soft deadline、Deletion Matrix 漏项等累积树阻断 | 历史 rework 输入，现已关闭 |
| 2026-08-23T19:20:07Z 至 2026-08-24T02:39:25Z | 五个线性返工提交完成 deadline、矩阵、机器错误码、stale persistence 与 PII 收敛 | 构成最终审计代码对象 |
| 2026-08-24T02:39:26Z 至 02:41:17Z | 原生门禁运行，`CODE_GATES_PASS=1`、`RELEASE_READY=0` | `OFFLINE_GATES_PASS`，外部发布仍阻断 |
| 2026-08-24T02:41:17Z 至 02:54:20Z | 最终独立 reviewer 完成源码、探针、门禁和完整性审查 | `VERDICT: PASS`；`RELEASE READINESS: BLOCKED` |
| 本报告收口 | 固化审计对象、机械指标和全部外部 blocker | 不生成或记录 release SHA，不改变 No-Go |
