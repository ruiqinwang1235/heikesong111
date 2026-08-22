# STATUS — T0-06 删除全量与去标识化

- state: passed (offline-verifiable subset)
- current: host-linked compound indexes declared; sweep uses docBudget
- next: review session (qiji/claude-opus-5); console indexes unverified
- blockers: none
- done/total: 13/13
- model: xai-oauth / grok-4.6 (implementer)
- unverified: key escrow hosting; platform logs; backups; real cloud indexes/ACL; ledger cloud ACL

## 本轮审查返工

`where(ownerField=value).orderBy('_id')` 与 `where(targetId=hostId).orderBy('_id')` 在微信云开发需要组合索引；已有 `userOpenid+publishedAt` / `sellerOpenid+createdAt` / `targetType+targetId+status` 不能覆盖。`masters._id` 等值走内置主键，不另建复合索引。

已写入 `HOST_LINKED_REQUIRED_INDEXES`、预检 manifest、`REQUIRED_INDEXES`、README。去掉 `moderation_jobs.targetId+_id` 会阻断预检。

sweep 与身份扫描共用 `docBudget`，按 `hostOffset` 续跑。残留核验是完成门，只读必须扫完，不消耗 mutation 预算。

## 测试

```
TMPDIR=/tmp npx eslint .                         → 0
node scripts/sync-shared.js --check              → ok
TMPDIR=/tmp npx jest --runInBand --cacheDirectory=/tmp/jest-t006-cache
  → 45 suites / 761 tests passed
```

临时缓存已删除。未 push。未改审查 worktree。
