# STATUS — T0-06 删除全量与去标识化

- state: passed (offline gates green; U1–U8 unverified)
- current: typed afterIds + exact-value persist scan; zero-budget no escrow read
- next: independent review of new business SHA
- blockers: none for offline code
- done/total: 13/13 offline acceptance; unverified U1–U8 remain
- role: implementer
- model: xai-oauth / grok-4.6
- unverified: key escrow; platform logs; backups; real cloud/AppID; ledger ACL; console indexes; fileID substring; PII detector

`processedTargets` 不写 `row.openid`。7 个可恢复 ID 字段走 `*IsSubject` 标记；未知字段忽略。零预算不读 escrow：有 legacy openid 则消毒，否则剥离 recoverable IDs。持久 ticket 用递归 exact-value 检查，不等于 raw OPENID 或源 fileID。

```
eslint .            → 0
sync-shared --check → ok
jest --runInBand    → 45 suites / 795 passed / 0 failed
preflight --check   → 26 pass / 2 expected placeholder fails
```

未改审查 worktree。未 push。placeholder PII scan / key escrow / 云存储 / 真云真机仍为 unverified。
