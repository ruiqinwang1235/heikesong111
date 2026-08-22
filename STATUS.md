# STATUS — T0-06 删除全量与去标识化

- state: in_progress (offline gates green; not claiming passed)
- current: reserved-row resume; cleanupPending targetId remap; docBudget contract
- next: parent re-audit; PII/cloud/ACL unverified
- blockers: none for offline code; cannot mark passed
- done/total: 13/13 offline acceptance; unverified U1–U8 remain
- role: implementer
- model: xai-oauth / grok-4.6
- unverified: key escrow; platform logs; backups; real cloud/AppID; ledger ACL; console indexes; fileID substring; PII detector

reserved 预算用尽停在当前行(`pendingRowId`/`reservedFileIdx`)续跑,不 `identityRestartCursor` 振荡。cleanupPending 的 `media_checks.targetId===OPENID` 仍改伪名,fileID 留给 T0-05。`DOC_BUDGET_CONTRACT` 计入 escrow 与 `users.count`; `spent+left` 守恒可测。

```
eslint .            → 0
sync-shared --check → ok
jest --runInBand    → 45 suites / 781 passed
preflight --check   → 26 pass / 2 expected placeholder fails
```

未改审查 worktree。未 push。不标 passed。
