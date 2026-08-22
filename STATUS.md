# STATUS — T0-06 删除全量与去标识化

- state: passed (offline-verifiable subset)
- current: host-linked indexes exported and aligned with preflight/manifest
- next: review session (qiji/claude-opus-5)
- blockers: none
- done/total: 13/13
- role: implementer
- model: xai-oauth / grok-4.6
- unverified: key escrow hosting; platform logs; backups; real cloud/AppID; ledger cloud ACL; console indexes

`HOST_LINKED_REQUIRED_INDEXES` 已从 `_shared/deletionMatrix.js` 导出；5 条组合索引与 `scripts/preflight.js` `REQUIRED_INDEXES`、`docs/DEPLOYMENT_PREFLIGHT.md` manifest 一致。`masters._id` 走内置主键。已清理 `.dsh/`、`COORDINATION.md`、`docs/TECHNICAL_REPORT.md` 与 Jest 缓存。

```
eslint .                         → 0
sync-shared --check              → ok
jest --runInBand                 → 45 suites / 761 passed
preflight --check                → 26 pass / 2 fail (expected placeholders: config.appid, config.values)
```

父审查原始复跑：eslint=0、sync-check=ok、Jest 45/759 中 1 失败（预执行夹具 residualScan 只期望 host-linked）。未 push。
