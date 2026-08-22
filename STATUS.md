# STATUS — T0-06 删除全量与去标识化

- state: passed (offline-verifiable subset)
- current: C2 host-linked residual assertion fixed; implementation unchanged
- next: review session only (qiji/claude-opus-5); no further impl unless rework
- blockers: none
- done/total: 13/13
- model: xai-oauth / grok-4.6 (implementer)
- unverified: key escrow hosting=application-placeholder; platform logs; backups; real cloud/AppID; ledger cloud ACL

## 本轮审查返工

父审查独立复跑 1 失败：`residualScan(db, TARGET)` 在预执行夹具上同时返回直接 `orders.userOpenid` 残留与 host-linked `moderation_jobs.fileID`。测试曾 `toEqual([host-linked])`，等于要求实现漏报直接身份残留。

修复：断言改为 `arrayContaining`，并按字段明确验证 host-linked 条目；同时断言订单/商品/师傅直接身份残留仍在，且 `moderation_jobs.targetId === OPENID` 扫描不能单独覆盖这些任务。未弱化 `residualScan`。

Host-linked 契约复查：

- 查询：先按 `orders.userOpenid|masterOpenid`、`listings.sellerOpenid`、`masters._id|openid` 等值分页收集宿主 `_id`，再按 `moderation_jobs.targetId` 等值分页。禁止全表扫。
- `cleanupPending=true` 的 fileID 归 T0-05；删除阶段不 `deleteFile`，残留核验不计失败。
- cronTimeout / requestDeletion 共享副本与母本一致。

## 测试

```
TMPDIR=/tmp npx eslint .                         → 0
node scripts/sync-shared.js --check              → ok
TMPDIR=/tmp npx jest --runInBand --cacheDirectory=/tmp/jest-t006-cache
  → 45 suites / 759 tests passed
```

临时缓存已删除。未 push。
