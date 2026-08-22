# STATUS — T0-06 删除全量与去标识化

- state: in_progress (offline gates green; not claiming passed)
- current: identity pageBy costs 1; pending reserved resume skips full page
- next: parent re-audit; PII/cloud/ACL unverified
- blockers: none for offline code; cannot mark passed
- done/total: 13/13 offline acceptance; unverified U1–U8 remain
- role: implementer
- model: xai-oauth / grok-4.6
- unverified: key escrow; platform logs; backups; real cloud/AppID; ledger ACL; console indexes; fileID substring; PII detector

身份 `pageBy` 按一次查询扣 1,不再按行数扣费。pending reserved 只续跑 fileID,不重读整页。12 行×1 图 + `docBudget=10` 不再卡在 idx=0。`applyAction` 的 `users.count` 有剩余预算才扣。cleanupPending targetId 改写保留。

```
eslint .            → 0
sync-shared --check → ok
jest --runInBand    → 45 suites / 782 passed
preflight --check   → 26 pass / 2 expected placeholder fails
```

未改审查 worktree。未 push。不标 passed。
