# STATUS — T0-06 删除全量与去标识化

- state: in_progress (offline gates green; not claiming passed)
- current: typed *IsSubject cursor; no raw OPENID/fileID on recoverable state
- next: fresh independent audit of this head; PII/key escrow/cloud/ACL unverified
- blockers: none for offline code; cannot mark passed
- done/total: 13/13 offline acceptance; unverified U1–U8 remain
- role: implementer
- model: xai-oauth / grok-4.6
- unverified: key escrow; platform logs; backups; real cloud/AppID; ledger ACL; console indexes; fileID substring; PII detector

`processedTargets` 不再写入 `row.openid`。可恢复 cursor 用 `currentHostIsSubject` / `pendingRowIsSubject` 等布尔标记代替原始 OPENID，字面 `$subject` 仍是合法文档 ID。self/via/residual/master reserved 低预算暂停后序列化不含 OPENID/fileID，重跑收敛。

```
eslint .            → 0
sync-shared --check → ok
jest --runInBand    → 45 suites / 789 passed
preflight --check   → 26 pass / 2 expected placeholder fails
```

未改审查 worktree。未 push。不标 passed。placeholder PII scan / key escrow / 云存储 / 真云真机仍为 unverified。
