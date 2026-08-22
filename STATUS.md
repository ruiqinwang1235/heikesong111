# STATUS — T0-06 删除全量与去标识化

- state: passed (offline-verifiable subset)
- current: none; rebase + matrix freeze committed
- next: review session on `615cbaf`
- blockers: none
- done/total: 13/13 (unverified items remain listed)
- unverified: key escrow hosting=application-placeholder; platform logs; backups; real cloud/AppID/device

## 目标

落地仓库内可完成的 T0-06A/B，并在 T0-05/T0-08 schema 冻结后终审矩阵。不伪造合规完成，不宣称密码学不可篡改，不宣称密钥托管生产就绪。

## 提交

- branch: `codex/t006-deletion-privacy`
- rebase onto: `3f4ae8b` (T0-05 `4407e50` + T0-08 `829f52f`)
- old impl: `b083049` based on `aba25d8`
- rebased impl: `f2fcdc1`
- new HEAD: `615cbaf`
- model: xai-oauth / grok-4.6
- not pushed

## 冲突

4 files, union resolution:

- `cloudfunctions/_shared/collections.js`
- `cloudfunctions/admin/collections.js`
- `cloudfunctions/login/collections.js`
- `scripts/sync-shared.js`

`cronTimeout/index.js` auto-merged: kept T0-05 cleanupPending + no applyPending replay; kept T0-06 deletion phase and privacy cursor.

## 测试

```
TMPDIR=/tmp npx eslint .          → 0
node scripts/sync-shared.js --check → ok
TMPDIR=/tmp npx jest --runInBand  → 45 suites / 756 tests passed
```
