# STATUS — T0-06 删除全量与去标识化

- state: in_progress (offline gates green; not claiming passed)
- current: pageBy fail-closed; via/reserved/identity residual budgeted
- next: review session; PII detector / cloud storage / ACL unverified
- blockers: none for offline code; cannot mark passed
- done/total: 13/13 offline acceptance; unverified U1–U8 remain
- role: implementer
- model: xai-oauth / grok-4.6
- unverified: key escrow; platform logs; backups; real cloud/AppID; ledger ACL; console indexes; standalone residualScan; fileID substring is not a PII detector

`pageBy(_id)` 只把 not-found 当空页,权限/云错误上抛。via 命中后预算为 0 不再读 jobs。reserved 每 fileID 扣 1 读预算。residualIdentityScan 按字段扣预算并持久化 `residual-identity`。media 覆盖 processed/via/self 与 targetId===OPENID。

```
eslint .            → 0
sync-shared --check → ok
jest --runInBand    → 45 suites / 775 passed
preflight --check   → 26 pass / 2 expected placeholder fails
```

未改审查 worktree。未 push。不标 passed。
