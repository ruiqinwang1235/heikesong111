# T0-06 删除处置矩阵与 audit_ledger

> 状态:T0-05 / T0-08 schema 冻结后的仓库内终审矩阵。  
> 不是密钥托管、云日志保留期或备份删除的合规完成证明。  
> `keyEscrow.hosting=application-placeholder`，不得宣称生产密钥托管已就绪。

## 1. 伪名主体与密钥托管（占位）

- 主体格式:`sub_v1_` + `HMAC-SHA256(key, "subject-v1:" + OPENID)`。
- 工单 `_id` 使用随机 `del_` + 32 hex,不再用 `OPENID` 当文档 ID。
- 原始 `OPENID` 只以 AES-256-GCM 密文写入 `key_escrow`,环境变量 `DELETION_PSEUDONYM_KEY`（≥32 字节）和可选 `DELETION_PSEUDONYM_KEY_VERSION`。
- 当前 `hosting=application-placeholder`:这是写接口与文档占位,没有 HSM/KMS、没有轮换演练、没有访问审批、没有应急恢复。持有密钥的数据控制者仍可把 `subjectId` 关联回主体,**不能称为不可逆匿名**。
- 密钥缺失时新申请 fail-closed,不把原始 `OPENID` 写入新工单。

## 2. 最小 `audit_ledger`

| 字段 | 说明 |
| --- | --- |
| `_id` | 确定性事件 ID:`ae_` + `sha256(schemaVersion\|ticketId\|action\|targetType\|targetId\|seq)` 前 40 hex |
| `action` / `decision` / `reason` | 受版本控制的枚举,见 `_shared/deletionMatrix.js` |
| `subjectId` / `actorId` | 伪名主体,禁止原始 OPENID |
| `targetType` / `targetId` | 业务对象,不是用户标识 |
| `changedFields` / `changeDigest` | 字段名集合及其哈希,不含字段内容 |
| `createdAt` / `retainUntil` | 时间与保留期限（默认 3 年） |

约束:

- 禁止原始 OPENID、联系方式、地址、自由文本、fileID 进入账本。
- 应用层只追加:`add` 遇相同 `_id` 视为幂等成功; `updateLedger` / `removeLedger` 一律拒绝。
- **这不是存储层不可变,也不是密码学不可篡改。** 若云数据库没有不可变存储,不得把应用层限制宣称为不可篡改。
- 客户端不可读写。须在云数据库安全规则中配置 `audit_ledger` / `key_escrow` 对小程序端 `read:false, write:false`。模块内 `source=client` 会拒绝,但不能替代云端 ACL。
- 删除执行不可回滚,必须二次确认并写入本账本。备份/导出同样受本矩阵约束,当前未接入真实备份管道。

## 3. 集合 × 身份字段 × 原始 PII × 云文件 × 保留期

权威数据在 [`cloudfunctions/_shared/deletionMatrix.js`](../cloudfunctions/_shared/deletionMatrix.js)（`MATRIX_VERSION = 4`，执行结果写入 `deletion_requests.execution.policyVersion`）。`residualScan` 扫描 `scanIdentityFields`，并按 `HOST_LINKED_SCAN_PLAN` 核验主体宿主记录上的 `moderation_jobs.fileID` 与非 cleanupPending 的 `media_checks.fileID`(含 targetId===OPENID，cleanupPending 也要改伪名)。`fileID` 路径子串不是 PII 检测器。宿主扫描是「属主字段分页 → targetId 等值分页」，禁止全表扫 `moderation_jobs`。

`matrixCollections()` 只返回真实云数据库集合，并与 `AUTO_COLLECTIONS` 双向一致；唯一额外项是必须手工创建的 `config`。`wx_cloud_logs` 仍保留在策略表中披露平台例外，但标记为非数据库策略目标，不进入集合清单。

`docBudget` 单轮读预算（见 `DOC_BUDGET_CONTRACT`）包含：`resolveTarget`/`readEscrowRecord`、阻断门、身份/via/host/residual 的每次 `pageBy` 或点查计 1、每个 reserved fileID、`users.count`。工单游标只存 `pendingRowId`/`reservedFileIdx`/`reservedIndexes` 与 `*IsSubject` 布尔标记，禁止写入 fileID 或原始 OPENID。主体文档用 `pendingRowIsSubject`/`currentHostIsSubject`/`jobAfterIsSubject`/`mediaAfterIsSubject` 恢复，不用哨兵字符串。零预算不读 escrow。early persist 仅用 ticket.openid 消毒；没有 legacy target 则剥离全部可恢复 ID。不含租约、账本、mutation。

| 集合 | 身份字段 | 可扫描? | 原始 PII / 自由文本 / 位置 | 云文件 | 保留期 | 法律保留 | 处置 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `users` | `_id`, `openid` | 是 | `phone`, `contactName` | — | 无 | 否 | 删文档 |
| `masters` | `_id`, `openid` | 是 | `realName`, `phone` | 资质/头像 | 无 | 否 | 删文件后删档 |
| `orders`（用户） | `userOpenid` | 是 | `desc` / `address*` / `location` / 电话 | `photos` | 服务记录匿名化 | 否 | 匿名化为 `subjectId` |
| `orders`（师傅） | `masterOpenid` | 是 | `masterName`, `masterPhone` | — | 服务记录匿名化 | 否 | 师傅侧解除关联 |
| `listings` | `sellerOpenid` | 是 | `title`/`desc`/`sellerDisplayName` | `photos` | 无 | 否 | 硬删 |
| `reviews` | `userOpenid`/`masterOpenid` | 是 | `content` | — | 法定自由文本 | 是 | 伪名主体;文本**未匿名化** |
| `complaints` | `fromOpenid` | 是 | `content`/`handleNote` | — | 法定自由文本 | 是 | 仅已关闭;未结投诉阻断 |
| `member_logs` | `masterId`/`operator` | 是 | `masterName`/`note` | — | 账务凭证 | 是 | 主体伪名化 |
| `media_checks` | — | 否 | — | `fileID` | 技术痕迹 | 否 | 经宿主记录;cleanupPending 归 T0-05 |
| `upload_logs` | `openid` | 是 | — | `fileIDs` | 无 | 否 | 删文件后删文档 |
| `contact_logs` | `viewerOpenid` | 是 | — | — | 无 | 否 | 删文档 |
| `deletion_requests` | `openid`/`operator`/`lastRunBy`/`execution.operator` | 是 | `handleNote` | — | 工单证据 | 是 | 保留工单,清原始标识 |
| `cron_logs` | — | 否 | `error` | — | 系统留痕 | 否 | 不按用户删 |
| `moderation_jobs` | `targetId` | 等于主体时扫描;宿主 fileID 另按 HOST_LINKED_SCAN_PLAN | `lastError` | `fileID` | 审核技术痕迹 | 否 | 伪名 + 置空非 cleanupPending 的 fileID,**不删文件** |
| `moderation_callback_inbox` | — | 否 | `lastError` | — | 回调 capture | 否 | 经 `traceId -> job`;无主体字段 |
| `moderation_worker_state` | — | 否 | — | — | 系统游标 | 否 | 单例,不按用户删 |
| `outbox_events` | — | 否 | `cancelReason` | — | 通知 outbox | 否 | 经订单宿主;只有 `masterIdHash` |
| `moderation_reviews` | `operator`, `targetId` | 是 | `reason` | — | 审核决定审计 | 是 | 伪名主体;reason 未匿名化 |
| `invariant_checks` | 无主体字段；`targetId`/`complaintId` 为业务根键 | 否 | 无直接 PII；`lastError`/`enqueueReason`/`evidence.rule` 为机器诊断或原因码 | — | 不变量状态机证据（未新增保留天数） | 否 | 原样保留 check/root、状态、租约、重试、时间与机器证据 |
| `invariant_events` | 无主体字段；`checkId`/`orderId`/`complaintId` 为审计关联键 | 否 | 无直接 PII；`action`/`outcome`/`evidence.rule` 为机器码 | — | 追加式不变量审计（未新增保留天数） | 否 | 原样保留类型、结果、原因码、attempt 序号、时间与幂等证据 |
| `invariant_worker_state` | 无主体字段；`openCursor`/`heldCursor` 为业务根键 | 否 | schema 禁止原始用户 PII | — | 全局系统恢复状态（未新增保留天数） | 否 | `_id=default` 原样保留；禁止删、重置或伪名化 cursor/counter/恢复点 |
| `audit_ledger` | `subjectId`/`actorId` | 否(已是伪名) | 禁止 | — | 追加 3 年 | 否 | 服务端追加 |
| `key_escrow` | `_id`(subjectId) | 否 | 密封密文 | — | 占位密封 | 否 | 不宣称生产托管 |
| `config` | `adminOpenids` | 否(执行前阻断) | — | — | 交接闸 | 否 | 管理员必须先撤权 |
| `wx_cloud_logs` | 平台 | 否 | 平台 | 平台 | **业务无法回收** | 否 | 例外清单 |

法定保留自由文本的残余再识别风险:`free_text_may_still_identify_a_person`。内容安全接口不能替代 PII 识别,也不承诺匿名化。当前 `piiScan` 只是占位,不是检测器。

### 为何部分事件集合不按主体扫描

- `outbox_events` 以订单 `_id` + `targetVersion` 为键,`targetRefs.masterIdHash` 已是哈希,没有原始 OPENID。订单匿名化后 outbox 行保留作通知证据,删除 worker 不得把它当任务队列出队。
- `moderation_callback_inbox` 只存 `traceId` / payload digest / signature digest,通过 job 关联宿主,没有主体字段。
- `moderation_worker_state` 是 `_id=default` 的系统游标单例。
- `invariant_checks` 的真实写入 schema 只有确定性 check ID、订单/投诉根键、状态/租约/重试/时间、机器原因和结构化证据；没有 OPENID、联系方式、地址、位置、fileID 或用户自由文本。订单匿名化与已关闭投诉主体伪名化后，原 `orders._id` / `complaints._id` 仍是 worker 恢复与审计所需的真实根键，因此删除阶段不改写 check。
- `invariant_events` 通过确定性 `checkId` 和订单/投诉根键保留追加式审计。`kind` / `action` / `outcome` / `attempt` / `evidence.rule` 是机器类型、结果、原因码和序号，不是用户自由文本；真实 schema 没有直接用户 PII，因此删除阶段不更新或删除事件。
- `invariant_worker_state` 是全局 `_id=default` 恢复单例，不属于任何用户。其 cursor、告警、计数和恢复点必须整行原样保留；schema 测试禁止将 raw OPENID、手机号、姓名、地址、位置、文件或用户内容写入该集合。
- `moderation_jobs` 的 order/listing `targetId` 是宿主记录 ID;只有师傅资质/头像任务的 `targetId` 可能等于 OPENID。直接身份扫描仍按 `targetId === OPENID`。宿主关联任务必须先按 `orders.userOpenid` / `orders.masterOpenid` / `listings.sellerOpenid` / `masters._id|openid` 分页收集宿主 ID(并合并工单 `processedTargets`,因为商品会硬删),再按 `moderation_jobs.targetId` 等值分页。微信云开发要求这些 `where(等值)+orderBy(_id)` 使用组合索引,已写入 `HOST_LINKED_REQUIRED_INDEXES` / 预检 manifest / README;`masters._id` 等值走内置主键。`fileID` 可能含 `/orders/<OPENID>/` 或 `/listings/<OPENID>/`;删除阶段置空非 `cleanupPending` 的 `fileID`,主体型 `targetId` 改为伪名。`cleanupPending=true` 的 `fileID` 归 T0-05,本阶段不删云文件。
- 残留核验必须证明:属于被删主体的宿主记录上,不再残留含该主体的 `moderation_jobs.fileID`(T0-05 `cleanupPending` 例外)。这不是 `targetId === OPENID` 能单独覆盖的。

## 4. Worker 与 cron 阶段边界

- 状态:`open` / `running` / `pending_retry` / `executed` / `closed`。
- 每集合稳定游标(`scanKey` + `_id > afterId`)+ 小批量(默认 50)+ 租约(默认 60s)。
- 单轮文档预算用尽即停,工单保持可续跑。身份扫描、host-linked sweep 与 residual 共用 `docBudget`。双游标先 `processedTargets` 再属主每次 1 条再 `targetId` 分页。空宿主/无变更 jobs 也按读条数扣预算。`masters._id` 只做主键点查,避免 afterId 覆盖成全表 `_id>`。`processedTargets` 只记非主体宿主文档 ID,不写 `row.openid` 或原始 OPENID。self/via 暂停用 `currentHostIsSubject`,job/media 分页用 `jobAfterIsSubject`/`mediaAfterIsSubject`,不用把 OPENID 写入 `currentHostId`/`jobAfterId`/`mediaAfterId`。字面 `$subject` 是合法业务 ID,不得当哨兵。控制台索引仍未验证。
- 管理员仍在 `config.adminOpenids` 时阻断,不删数据。
- `cronTimeout` 阶段互斥:
  1. 隐私生命周期(完结订单 180 天)
  2. **删除阶段**:只认领 `deletion_requests`;跳过 `cleanupPending` 文件;不删 `moderation_jobs.fileID`
  3. **T0-05 媒体清理**:只重试 `media_checks.cleanupPending`;不再重放旧 `applyPending`
  4. 上传孤儿清理
- 删除执行不可回滚。旧的 `admin.executeDeletion` 仍保留给既有管理端路径,新申请走 cron worker。

## 5. 明确未完成 / 未验证

- 伪名化密钥的真实托管、轮换、审批、应急恢复。
- 微信云日志保留期配置与存量平台日志回收。
- 备份/导出副本按同一矩阵删除。
- 真实微信云 / AppID / 设备验收。
- 管理端交接 UI 与双人复核（T1-09）。
