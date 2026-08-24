# 项目交接说明

更新时间：2026-08-24 15:17（Asia/Shanghai）

仓库：<https://github.com/ruiqinwang1235/heikesong111>

目标分支：`main`；交接技术基线：commit `2e666be58fa9804c939688d59b11c6508bda6f81`，tree `d8dc4d586cfe63326d5a8b23f69fc9ed770b7591`。

## 一句话结论

代码与离线门禁已通过，GitHub 托管测试也已成功；项目仍是 `RELEASE_BLOCKED_EXTERNAL / No-Go`，下一位负责人必须完成真实微信配置、云环境、迁移/恢复、真机验收和提交材料，才能重新做 Go/No-Go。

独立 reviewer 的 `PASS` 只覆盖 commit `0905651a5b652b173eddbfea707989e99d5ed290`、tree `d4b46175e320e657eb50ee9a28275c9a32c2f9ff`。其后的优化已经过完整离线门禁，但尚未由独立 reviewer 复核，不能把旧结论直接外推到当前代码。

## 本阶段修改了什么

本阶段差异范围为 [`6a0fd42..2e666be`](https://github.com/ruiqinwang1235/heikesong111/compare/6a0fd42...2e666be)，其中代码优化提交为 [`cc8bb123db5fa7b4e45f6fdf31956e013a61c634`](https://github.com/ruiqinwang1235/heikesong111/commit/cc8bb123db5fa7b4e45f6fdf31956e013a61c634)。

| 文件 | 修改 | 作用 |
| --- | --- | --- |
| `cloudfunctions/getOrders/index.js` | 先判断订单参与者权限，再并行读取评价与师傅档案；兼容缺少 `stats` 的存量档案 | 拒绝路径不再读取私有集合，也不会因旧数据缺字段导致详情异常 |
| `cloudfunctions/getListings/index.js` | 围观者先通过删除、状态和审核可见性检查，再读取卖家档案 | 隐藏商品更早拒绝，减少无效数据库读取 |
| `miniprogram/utils/util.js` | `mergeById` 在遍历新页时同步更新去重集合 | 同一分页响应内部的重复 `_id` 只保留首次记录 |
| `scripts/sync-shared.js` | 每个母本只读取一次，使用 Buffer 比较，只写内容变化的副本 | 重复同步不再改写 78 个无变化副本 |
| `test/getOrdersDetail.test.js` | 新增越权不读评价、缺失 `stats` 两个回归用例 | 锁定订单详情优化行为 |
| `test/getListings.test.js` | 新增不可见商品不读卖家档案用例 | 锁定商品详情早拒绝行为 |
| `test/util.test.js` | 新增新页内部重复 `_id` 用例 | 锁定分页去重行为 |
| `.github/workflows/test.yml` | 推送监听 `master` 和 `main`，保留 PR，并增加手动运行入口 | 新仓库默认分支和人工复验均可运行 CI |
| `README.md`、`STATUS.md`、`PROGRESS.json` | 更新测试数量、审计边界、优化结果和交接状态 | 人工说明与机器状态保持一致 |

## 已验证的证据

| 门禁 | 结果 |
| --- | --- |
| 云主机 Node.js | `20.20.2` |
| Jest | 48/48 suites、944/944 tests 通过 |
| 覆盖率 | Statements 81.44%、Branches 72.75%、Functions 83.12%、Lines 85.53% |
| ESLint | 通过 |
| 共享副本检查 | 通过；重复同步为 `0/78 copies updated` |
| 依赖审计 | 334 个包，0 vulnerabilities |
| 静态发布预检 | 27 pass、2 fail、0 warning；两项失败均为未提供的真实发布配置 |
| GitHub Actions | run [`32700261461`](https://github.com/ruiqinwang1235/heikesong111/actions/runs/32700261461) 在 commit `2e666be` 上成功；本次由 `workflow_dispatch` 触发 |

复验命令：

```bash
npm ci
npm run lint
npm run test:coverage
node scripts/sync-shared.js --check
node scripts/preflight.js --json
```

严格发布预检必须在受控临时配置目录中执行，不要把真实密钥或生产配置提交到仓库：

```bash
node scripts/preflight.js --check --config-root <受控临时配置目录>
```

## 下一位负责人必须完成的事项

以下均为发布前 P0；当前没有证据时不得标记完成。

| 任务 | 需要完成的结果 |
| --- | --- |
| `T0-01` 真实发布配置 | 提供并核验 AppID、`CLOUD_ENV`、运营主体、客服电话、四个订阅模板 ID、管理员 OpenID 和目标 Node 运行时；严格 preflight 全绿。真实值不得提交到 Git。 |
| `T0-02` 云部署与权限 | 部署全部云函数；创建集合和 README 指定的复合索引；核验数据库/存储 ACL、OpenAPI、三个 timer、媒体审核回调及远端 drift。 |
| `T0-03` 至 `T0-08` 真实云验证 | 在预发布环境完成超时/未知提交结果故障注入、事务与条件更新、timer、HMAC 回调、内容安全、密钥轮换、PII/日志、监控告警、真实 trace 与墙钟 P95 验证。 |
| `T0-09` 迁移与恢复 | 完成 dry-run、可重入 backfill、checkpoint、计数守恒、cutover、回滚/roll-forward、隔离恢复、真实备份恢复和删除差异重放；形成 RPO/RTO 证据。 |
| `T0-10` 真机端到端 | 使用微信开发者工具、两部物理设备和至少三个隔离账号，覆盖用户、师傅、管理员、并发抢单、买空调、弱网和关键隐私路径，并保存证据包。 |
| 合规与提交 | 完成类目/隐私/平台审批，准备截图、演示视频、PPT、二维码和平台提交记录；清理测试数据。 |

完整阻塞项和验收证据路径见 [`PROGRESS.json`](PROGRESS.json)，发布步骤见 [`README.md`](README.md)，技术边界见 [`docs/TECHNICAL_REPORT.md`](docs/TECHNICAL_REPORT.md)，删除/恢复要求见 [`docs/DELETION_MATRIX.md`](docs/DELETION_MATRIX.md)。

## 仍可独立处理的非微信维护项

这些不是当前发布阻塞项，应与 P0 发布工作分开处理：

1. 对交接技术基线 `2e666be` 做一次独立代码复核，重点复核 `0905651..2e666be` 的增量，并在结论中记录精确 commit/tree。
2. 诊断常规 `main` push 未自动产生 Actions 运行的问题。`2e666be` 和交接文档提交 `4f3fe20` 的普通推送均未排队；工作流已被 GitHub 识别为 active，仓库 Actions 已启用且允许全部 Actions，手动运行成功。下一步应检查推送凭据产生事件的方式和仓库 Actions 日志；修复前每次推送后手动运行 `test`，不要通过空提交掩盖原因。
3. 将 Jest 29 / ESLint 8 的大版本迁移作为单独维护任务处理。当前 `npm audit` 为 0，升级不是发布阻塞项；升级时必须阅读目标版本官方迁移文档并完整回归。

## 建议接手顺序

1. 拉取 `main`，确认交接基线是当前 HEAD 的祖先：`git merge-base --is-ancestor 2e666be HEAD`。
2. 使用 Node 20 执行上述五条离线复验命令。
3. 先做独立增量复核；若代码有变化，重新记录 commit/tree 和门禁结果。
4. 获得受控微信/云环境权限后，按 `T0-01` → `T0-10` 顺序收集原生证据，不用离线测试替代真实云或真机结果。
5. 每关闭一个任务，同步更新本文件、`STATUS.md` 和 `PROGRESS.json`；所有 P0 关闭后，重新生成 `RELEASE-MANIFEST` 并做最终 Go/No-Go。

## 交接边界

- 当前没有未提交代码；GitHub `main` 与优化分支在交接准备前均指向 `2e666be`。
- 云主机验证工作树为 `/root/work/wt-non-wechat-opt-20260824`，交接准备前已快进到 `2e666be`；它是验证副本，不代表微信云环境已部署。
- 不要提交 AppID 对应生产配置、OpenID、token、密钥、用户数据或真机证据中的个人信息。
- 在真实外部证据补齐前，保持 `RELEASE_READY=0`。
