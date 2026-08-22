# T0-04 STATUS

- state: `in_progress`（回修待复审 ee809d6，不声称 passed/merge）
- current: 复合索引 orderBy(range,_id) + catch 覆盖测试已补
- next: 审查复核 catch 无条件回写与同值 nextCheckAt 漏项
- blockers: none
- done/total: 8/9（D6=wont）
- tests: 44 suites / 774 passed / 0 failed；eslint 0；sync-shared --check ok；preflight 仅占位 AppID/模板失败
- unverified: 真实云事务/索引、timer ACL、5 分钟 P95、AppID/真机
