# T0-04 STATUS

- state: `in_progress`（审查 REWORK 回修已提交 cc35899，不声称 passed/merge）
- current: D5 回修落地，等待复审
- next: 审查复核 catch 重读、leaseUntil 谓词、_id 游标与 after-apply
- blockers: none
- done/total: 8/9（D6=wont）
- tests: 44 suites / 772 passed / 0 failed；eslint 0；sync-shared --check ok；preflight 仅占位 AppID/模板失败
- unverified: 真实云事务/索引、worker 触发器 ACL、5 分钟 P95、AppID/真机
