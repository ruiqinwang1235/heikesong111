# STATUS — T0-06 删除全量与去标识化

- state: passed (offline-verifiable subset)
- current: host/job dual-cursor sweep is strictly budgeted
- next: review session (qiji/claude-opus-5)
- blockers: none
- done/total: 13/13
- role: implementer
- model: xai-oauth / grok-4.6
- unverified: key escrow hosting; platform logs; backups; real cloud/AppID; ledger ACL; console indexes; residual completion-gate re-reads all hosts

T0-06 要求单轮严格有界。sweep 不再一次读完全部 owner 页，也不再一次扫完单 host 全部 jobs。身份扫描只记 `processedTargets`，job 解绑走持久 `currentHostId`/`jobAfterId`/`listIdx`/`hostAfterId`。`processedTargets` 与属主分页可能重复扫到同一宿主，解绑幂等。

```
eslint .              → 0
sync-shared --check   → ok
jest --runInBand      → 45 suites / 762 passed
```

未改审查 worktree。未 push。
