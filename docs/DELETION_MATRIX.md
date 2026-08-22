# T0-06 删除处置矩阵与 audit_ledger（草案）

> 状态:仓库内可离线落地的 T0-06A 草案 + T0-06B 子集。  
> 不是 T0-03 / T0-05 / T0-08 schema 冻结后的终审矩阵。  
> 不是密钥托管、云日志保留期或备份删除的合规完成证明。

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
- 应用层只追加:`add` 遇相同 `_id` 视为幂等成功;不提供业务更新/删除。
- **这不是存储层不可变,也不是密码学不可篡改。** 若云数据库没有不可变存储,不得把应用层限制宣称为不可篡改。
- 客户端不可读写。须在云数据库安全规则中配置 `audit_ledger` / `key_escrow` 对小程序端 `read:false, write:false`。模块内 `source=client` 会拒绝,但不能替代云端 ACL。

## 3. 集合 × 身份字段 × 自由文本/位置 × 云文件 × 云日志

权威数据在 [`cloudfunctions/_shared/deletionMatrix.js`](../cloudfunctions/_shared/deletionMatrix.js)。摘要:

| 集合 | 身份字段 | 自由文本 / 位置 | 云文件 | 处置 |
| --- | --- | --- | --- | --- |
| `users` | `_id`, `openid` | `contactName` | — | 删文档 |
| `masters` | `_id`, `openid` | `realName` | 资质/头像 | 删文件后删档 |
| `orders`（用户） | `userOpenid` | `desc` / `address*` / `location` | `photos` | 匿名化为 `subjectId`,清位置与描述 |
| `orders`（师傅） | `masterOpenid` | `masterName` | — | 师傅侧解除关联 |
| `listings` | `sellerOpenid` | `title`/`desc` | `photos` | 硬删 |
| `reviews` | `userOpenid`/`masterOpenid` | `content`（法定保留） | — | 伪名主体;自由文本**未匿名化** |
| `complaints` | `fromOpenid` | `content`/`handleNote`（法定保留） | — | 仅已关闭;未结投诉阻断 |
| `member_logs` | `masterId`/`operator` | `masterName`/`note` | — | 账务保留,主体伪名化 |
| `media_checks` | 路径可能含 openid | — | `fileID` | 商品记录删除;其余置空 fileID |
| `upload_logs` | `openid` | — | `fileIDs` | 删文件后删文档 |
| `contact_logs` | `viewerOpenid` | — | — | 删文档 |
| `deletion_requests` | 旧字段 `openid`/`operator` | `handleNote` | — | 保留工单,清原始标识 |
| `cron_logs` | — | `error` | — | 系统留痕,不按用户删 |
| `audit_ledger` | `subjectId` | 禁止自由文本 | — | 服务端追加 |
| `key_escrow` | `subjectId` | — | — | 密封密文占位 |
| `config` | `adminOpenids` | — | — | 管理员必须先撤权/交接 |
| `wx_cloud_logs` | 平台 | 平台 | 平台 | **业务删除无法回收** |

法定保留自由文本的残余再识别风险:`free_text_may_still_identify_a_person`。内容安全接口不能替代 PII 识别,也不承诺匿名化。当前 `piiScan` 只是占位,不是检测器。

## 4. Worker 行为

- 状态:`open` / `running` / `pending_retry` / `executed` / `closed`。
- 每集合稳定游标(`scanKey` + `_id > afterId`)+ 小批量(默认 50)+ 租约(默认 60s)。
- 单轮文档预算用尽即停,工单保持可续跑;完成前全集合按原 `OPENID` 做残留核验。
- 管理员仍在 `config.adminOpenids` 时阻断,不删数据。
- 删除执行不可回滚。旧的 `admin.executeDeletion` 仍保留给既有管理端路径,新申请走 cron worker。

## 5. 明确未完成

- 伪名化密钥的真实托管、轮换、审批、应急恢复。
- 微信云日志保留期配置与存量平台日志回收。
- 备份/导出副本按同一矩阵删除。
- outbox / 审核 / 业务事件 schema 冻结后的矩阵终审。
- 管理端交接 UI 与双人复核（T1-09）。
