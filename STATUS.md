# STATUS — T0-06 删除全量与去标识化

- state: passed (offline-verifiable subset)
- current: residual walk is budgeted; masters._id point-query isolated
- next: review session (qiji/claude-opus-5)
- blockers: none
- done/total: 13/13
- role: implementer
- model: xai-oauth / grok-4.6
- unverified: key escrow; platform logs; backups; real cloud/AppID; ledger ACL; console indexes

结论：`nextViaHost` 每次 1 条属主记录是正确有界读。processed/via/self 双 pass 会重复，via 跳过 `processedTargets`，解绑幂等。`drainHostJobs` 对无变更 jobs/空宿主按读条数扣预算是合理的。`masters._id` 必须主键点查，否则 afterId 会覆盖成全表 `_id>`。processTicket 里 residual 现在与 sweep 共用 `docBudget` 并持久化 residual 游标。

```
eslint .            → 0
sync-shared --check → ok
jest --runInBand    → 45 suites / 764 passed
```

未改审查 worktree。未 push。
