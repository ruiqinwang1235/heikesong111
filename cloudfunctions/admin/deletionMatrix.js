// T0-06 处置矩阵终审 + 删除/账本枚举目录(受版本控制)
// 本版在 T0-05 / T0-08 schema 冻结后补齐 moderation_jobs、
// moderation_callback_inbox、moderation_worker_state、outbox_events、
// moderation_reviews,以及 T0-04 invariant_checks/invariant_events/
// invariant_worker_state。新增业务 schema 必须只使用伪名主体,禁止原始
// OPENID/联系方式/地址/自由文本进入 audit_ledger;依法保留的自由文本
// 必须单独登记残余再识别风险。
//
// 应用层限制 ≠ 密码学不可篡改,也 ≠ 真正不可逆匿名。持有伪名化密钥的
// 数据控制者仍可把 subjectId 关联回主体。keyEscrow hosting 仍是
// application-placeholder,不得宣称生产密钥托管已就绪。

const MATRIX_VERSION = 4

const DELETION_STATUS = {
  OPEN: 'open',
  RUNNING: 'running',
  PENDING_RETRY: 'pending_retry',
  EXECUTED: 'executed',
  CLOSED: 'closed'
}

const ACTIVE_DELETION_STATUSES = [
  DELETION_STATUS.OPEN,
  DELETION_STATUS.RUNNING,
  DELETION_STATUS.PENDING_RETRY,
  DELETION_STATUS.EXECUTED
]

const LEDGER_ACTION = {
  REQUEST: 'deletion.request',
  BLOCKED: 'deletion.blocked',
  HANDOVER_REQUIRED: 'deletion.handover_required',
  BATCH: 'deletion.batch',
  BATCH_FAILED: 'deletion.batch_failed',
  VERIFY: 'deletion.verify',
  COMPLETE: 'deletion.complete'
}

const LEDGER_DECISION = {
  ACCEPTED: 'accepted',
  BLOCKED: 'blocked',
  CONTINUED: 'continued',
  COMPLETED: 'completed',
  FAILED: 'failed'
}

const LEDGER_REASON = {
  USER_REQUEST: 'user_request',
  ADMIN_HANDOVER_REQUIRED: 'admin_handover_required',
  ACTIVE_ORDER: 'active_order',
  OPEN_COMPLAINT: 'open_complaint',
  BATCH_OK: 'batch_ok',
  FILE_DELETE_FAILED: 'file_delete_failed',
  RESIDUAL_FOUND: 'residual_found',
  VERIFY_OK: 'verify_ok',
  COMPLETED: 'completed'
}

const DISPOSITION = {
  DELETE_DOC: 'delete_doc',
  ANONYMIZE: 'anonymize',
  UNLINK_SUBJECT: 'unlink_subject',
  RETAIN_LEGAL: 'retain_legal',
  RETAIN_TECHNICAL: 'retain_technical',
  RETAIN_TICKET: 'retain_ticket',
  RETAIN_SYSTEM: 'retain_system',
  SERVER_APPEND_ONLY: 'server_append_only',
  ESCROW_SEALED: 'escrow_sealed',
  HANDOVER_THEN_REMOVE: 'handover_then_remove',
  PLATFORM_NOT_RECOVERABLE: 'platform_not_recoverable'
}

const LEGAL_HOLD_FREE_TEXT = {
  piiScan: 'placeholder_not_a_detector',
  reviewRequired: true,
  contentSafetyIsNotPiiScan: true,
  residualReidentificationRisk: 'free_text_may_still_identify_a_person',
  retainReason: 'dispute_or_service_evidence'
}

// 180 天生命周期清理与删号用户侧订单共用的非法定保留字段
const ORDER_USER_CLEAR_FIELDS = {
  userPhone: '',
  userName: '',
  addressDetail: '',
  address: '',
  location: null,
  desc: '',
  masterPhone: '',
  photos: []
}

const DELETION_MATRIX = [
  {
    collection: 'users',
    identityFields: ['_id', 'openid'],
    scanIdentityFields: ['_id', 'openid'],
    rawPiiFields: ['phone', 'contactName'],
    freeTextFields: ['contactName'],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.DELETE_DOC,
    legalHold: false,
    retention: 'none_delete_doc',
    handledViaHost: null,
    notes: '档案删除;重新进入小程序会重建空档案'
  },
  {
    collection: 'masters',
    identityFields: ['_id', 'openid'],
    scanIdentityFields: ['_id', 'openid'],
    rawPiiFields: ['realName', 'phone'],
    freeTextFields: ['realName', 'rejectReason'],
    locationFields: ['serviceCity'],
    fileFields: ['qualPhotos', 'orphanQualPhotos', 'avatarPhoto'],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.DELETE_DOC,
    legalHold: false,
    retention: 'none_delete_doc',
    handledViaHost: null,
    notes: '资质/头像文件删净后删档;城市名单独看不构成直接标识,随档案删除'
  },
  {
    collection: 'orders',
    identityFields: ['userOpenid'],
    scanIdentityFields: ['userOpenid'],
    role: 'user',
    rawPiiFields: ['userPhone', 'userName', 'address', 'addressDetail', 'desc', 'location'],
    freeTextFields: ['desc', 'userName', 'address', 'addressDetail'],
    locationFields: ['location', 'address', 'addressDetail'],
    fileFields: ['photos'],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.ANONYMIZE,
    clearFields: ORDER_USER_CLEAR_FIELDS,
    legalHold: false,
    retention: 'service_record_anonymized',
    handledViaHost: null,
    notes: '服务记录保留;结构化直接标识、位置、故障描述与照片清除'
  },
  {
    collection: 'orders',
    identityFields: ['masterOpenid'],
    scanIdentityFields: ['masterOpenid'],
    role: 'master',
    rawPiiFields: ['masterName', 'masterPhone'],
    freeTextFields: ['masterName'],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.ANONYMIZE,
    clearFields: { masterName: '', masterPhone: '' },
    legalHold: false,
    retention: 'service_record_anonymized',
    handledViaHost: null,
    notes: '只处理师傅侧字段;用户侧是对方的服务记录'
  },
  {
    collection: 'listings',
    identityFields: ['sellerOpenid', 'removedBy'],
    scanIdentityFields: ['sellerOpenid', 'removedBy'],
    rawPiiFields: ['sellerDisplayName'],
    freeTextFields: ['title', 'desc', 'brand', 'sellerDisplayName'],
    locationFields: [],
    fileFields: ['photos'],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.DELETE_DOC,
    legalHold: false,
    retention: 'none_delete_doc',
    handledViaHost: null,
    notes: '营销内容无对手方法定凭证价值,照片删净后硬删。removedBy 是管理员 OPENID,按身份扫描改为伪名;不删他人商品。'
  },
  {
    collection: 'reviews',
    identityFields: ['userOpenid', 'masterOpenid'],
    scanIdentityFields: ['userOpenid', 'masterOpenid'],
    rawPiiFields: [],
    freeTextFields: ['content'],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.UNLINK_SUBJECT,
    legalHold: LEGAL_HOLD_FREE_TEXT,
    retention: 'legal_hold_free_text',
    handledViaHost: null,
    notes: '星级/内容作服务凭证保留;主体改为受控伪名。自由文本未承诺匿名化'
  },
  {
    collection: 'complaints',
    identityFields: ['fromOpenid'],
    scanIdentityFields: ['fromOpenid'],
    rawPiiFields: [],
    freeTextFields: ['content', 'handleNote'],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.UNLINK_SUBJECT,
    legalHold: LEGAL_HOLD_FREE_TEXT,
    retention: 'legal_hold_free_text',
    handledViaHost: null,
    notes: '仅处理已关闭投诉;未结投诉是阻断项。handleNote 同样是自由文本'
  },
  {
    collection: 'member_logs',
    identityFields: ['masterId', 'operator'],
    scanIdentityFields: ['masterId', 'operator'],
    rawPiiFields: ['masterName'],
    freeTextFields: ['masterName', 'note'],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.RETAIN_LEGAL,
    legalHold: {
      piiScan: 'placeholder_not_a_detector',
      reviewRequired: true,
      residualReidentificationRisk: 'amount_time_may_reidentify_with_other_records',
      retainReason: 'offline_membership_accounting'
    },
    retention: 'legal_accounting',
    handledViaHost: null,
    notes: '账务凭证保留金额/月数/时间;姓名清除,主体与操作者改为伪名'
  },
  {
    collection: 'media_checks',
    identityFields: [],
    scanIdentityFields: [],
    rawPiiFields: [],
    freeTextFields: [],
    locationFields: [],
    fileFields: ['fileID'],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.RETAIN_TECHNICAL,
    legalHold: false,
    retention: 'technical_legacy_media_trace',
    handledViaHost: 'listing/order/master host records; cleanupPending files belong to cron media-cleanup phase, not deletion file deletes',
    notes: '按宿主 targetId 分页置空非 cleanupPending 的 fileID;targetId===OPENID 一律改为伪名(含 cleanupPending,fileID 留给 T0-05)。残留核验覆盖 processed/via/self 与直接 targetId。fileID 只做路径子串匹配,不是 PII 检测器。'
  },
  {
    collection: 'upload_logs',
    identityFields: ['openid'],
    scanIdentityFields: ['openid'],
    rawPiiFields: [],
    freeTextFields: [],
    locationFields: [],
    fileFields: ['fileIDs'],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.DELETE_DOC,
    legalHold: false,
    retention: 'none_delete_doc',
    handledViaHost: null,
    notes: 'pending 先删登记文件,再删文档'
  },
  {
    collection: 'contact_logs',
    identityFields: ['viewerOpenid'],
    scanIdentityFields: ['viewerOpenid'],
    rawPiiFields: [],
    freeTextFields: [],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.DELETE_DOC,
    legalHold: false,
    retention: 'none_delete_doc',
    handledViaHost: null,
    notes: '_id 是哈希,按 viewerOpenid 清理'
  },
  {
    collection: 'deletion_requests',
    identityFields: ['openid', 'operator', 'lastRunBy', 'execution.operator'],
    scanIdentityFields: ['openid', 'operator', 'lastRunBy', 'execution.operator'],
    rawPiiFields: [],
    freeTextFields: ['handleNote'],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.RETAIN_TICKET,
    legalHold: {
      piiScan: 'placeholder_not_a_detector',
      reviewRequired: true,
      residualReidentificationRisk: 'legacy_tickets_may_have_stored_raw_openid',
      retainReason: 'deletion_process_evidence'
    },
    retention: 'ticket_evidence',
    handledViaHost: null,
    notes: '工单保留;原始 OPENID/操作者改为伪名,随机工单 ID,禁止用 OPENID 作 _id'
  },
  {
    collection: 'cron_logs',
    identityFields: [],
    scanIdentityFields: [],
    rawPiiFields: [],
    freeTextFields: ['error'],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.RETAIN_SYSTEM,
    legalHold: false,
    retention: 'system_ops',
    handledViaHost: 'system run record, not a subject collection',
    notes: '系统运行留痕,不按用户删;历史 error 字符串可能含残留,平台日志另见例外'
  },
  {
    collection: 'moderation_jobs',
    identityFields: ['targetId'],
    scanIdentityFields: ['targetId'],
    rawPiiFields: [],
    freeTextFields: ['lastError', 'cleanupLastError'],
    locationFields: [],
    fileFields: ['fileID'],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.UNLINK_SUBJECT,
    legalHold: false,
    retention: 'technical_moderation_trace',
    handledViaHost: 'order/listing jobs are keyed by host record id and are not equal to OPENID; only master_avatar/master_qualification targetId may equal the subject. Host-linked fileID residual uses HOST_LINKED_SCAN_PLAN, not a full-table scan.',
    notes: '无 OPENID 字段。master 目标的 targetId 可能等于 OPENID。order/listing fileID 云路径可能含 /orders/<OPENID>/ 或 /listings/<OPENID>/。删除阶段按宿主记录解绑:置空非 cleanupPending 的 fileID,主体型 targetId 改为伪名;cleanupPending fileID 归 T0-05,本阶段不删文件、不跑 apply/aggregate/outbox。'
  },
  {
    collection: 'moderation_callback_inbox',
    identityFields: [],
    scanIdentityFields: [],
    rawPiiFields: [],
    freeTextFields: ['lastError'],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.RETAIN_TECHNICAL,
    legalHold: false,
    retention: 'technical_callback_capture',
    handledViaHost: 'keyed by traceId -> moderation_jobs; payload stored as digest only; no subject identity field',
    notes: '只存 traceId/payloadDigest/signatureDigest,无 OPENID/fileID。不按主体扫描,也不由删除 worker 出队。'
  },
  {
    collection: 'moderation_worker_state',
    identityFields: [],
    scanIdentityFields: [],
    rawPiiFields: [],
    freeTextFields: [],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.RETAIN_SYSTEM,
    legalHold: false,
    retention: 'system_cursor',
    handledViaHost: 'singleton _id=default worker cursors; no subject data',
    notes: '审核 worker 游标单例,不按用户删,删除阶段禁止改写。'
  },
  {
    collection: 'outbox_events',
    identityFields: [],
    scanIdentityFields: [],
    rawPiiFields: [],
    freeTextFields: ['cancelReason'],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.RETAIN_TECHNICAL,
    legalHold: false,
    retention: 'notification_outbox_via_order',
    handledViaHost: 'keyed by orderId/targetId (order _id) and hashed masterIdHash; no raw OPENID. Host order anonymization does not delete the outbox row.',
    notes: 'T0-03/T0-08 事件集合。删除阶段禁止把 outbox 当任务队列处理或按主体删除。'
  },
  {
    collection: 'moderation_reviews',
    identityFields: ['operator', 'targetId'],
    scanIdentityFields: ['operator', 'targetId'],
    rawPiiFields: [],
    freeTextFields: ['reason'],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.UNLINK_SUBJECT,
    legalHold: {
      piiScan: 'placeholder_not_a_detector',
      reviewRequired: true,
      residualReidentificationRisk: 'free_text_reason_may_still_identify_a_person',
      retainReason: 'moderation_admin_decision_evidence'
    },
    retention: 'moderation_decision_audit',
    handledViaHost: null,
    notes: '管理员复核记录。operator 可能是管理员 OPENID;targetId 在师傅目标上可能等于 OPENID。reason 自由文本保留,未匿名化。'
  },
  {
    collection: 'invariant_checks',
    identityFields: [],
    scanIdentityFields: [],
    rootFields: ['_id', 'targetId', 'complaintId'],
    preserveFields: [
      '_id', 'kind', 'targetType', 'targetId', 'complaintId', 'status',
      'nextCheckAt', 'nextRetryAt', 'leaseUntil', 'leaseOwner', 'attempts',
      'lastCheckedAt', 'lastError', 'lastOutcome', 'evidence', 'enqueueReason',
      'createdAt', 'updatedAt'
    ],
    rawPiiFields: [],
    freeTextFields: [],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.RETAIN_TECHNICAL,
    legalHold: false,
    retention: 'invariant_state_machine_evidence',
    handledViaHost: 'targetId is orders._id; complaintId is complaints._id; neither is a raw subject identifier',
    notes: '真实 schema 无 OPENID/联系方式/地址/位置/文件/用户自由文本。保留确定性 check ID、根键、状态、租约、重试、时间、机器原因与证据,删除阶段不改写。'
  },
  {
    collection: 'invariant_events',
    identityFields: [],
    scanIdentityFields: [],
    rootFields: ['checkId', 'orderId', 'complaintId'],
    preserveFields: [
      '_id', 'checkId', 'kind', 'action', 'attempt', 'orderId', 'complaintId',
      'outcome', 'evidence', 'createdAt'
    ],
    rawPiiFields: [],
    freeTextFields: [],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.SERVER_APPEND_ONLY,
    legalHold: false,
    retention: 'append_only_invariant_audit',
    handledViaHost: 'checkId -> invariant_checks; orderId/complaintId are retained business root keys',
    notes: '真实 schema 无直接身份或用户 PII。保留确定性事件 ID、根/check 关联、类型、动作原因码、结果、attempt 序号、时间与幂等证据;只追加且删除阶段不改写。'
  },
  {
    collection: 'invariant_worker_state',
    identityFields: [],
    scanIdentityFields: [],
    rootFields: ['openCursor', 'heldCursor'],
    preserveFields: [
      '_id', 'openCursor', 'heldCursor', 'capacityAlarm', 'capacityAlarmAt',
      'legacyHeldAlarm', 'legacyHeldBacklog', 'failClosed', 'timedOut',
      'timeBudgetMs', 'opsUsed', 'openBacklog', 'heldBacklog', 'updatedAt'
    ],
    rawPiiFields: [],
    freeTextFields: [],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.RETAIN_SYSTEM,
    legalHold: false,
    retention: 'system_cursor',
    handledViaHost: 'global singleton _id=default; cursors are complaint/order root keys, not subject identity',
    notes: '全局不变量 worker 恢复单例,真实 schema 禁止原始用户 PII。删除阶段必须原样保留,不得删除、重置或伪名化 cursor/counter/恢复点。'
  },
  {
    collection: 'audit_ledger',
    identityFields: ['subjectId', 'actorId'],
    scanIdentityFields: [],
    rawPiiFields: [],
    freeTextFields: [],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.SERVER_APPEND_ONLY,
    legalHold: false,
    retention: 'append_only_3y',
    handledViaHost: 'already stores only pseudonymous subjectId/actorId; not scannable by raw OPENID',
    notes: '只含伪名主体与枚举码;客户端不可读写;应用层禁止更新/删除,不是密码学不可篡改'
  },
  {
    collection: 'key_escrow',
    identityFields: ['_id'],
    scanIdentityFields: [],
    rawPiiFields: [],
    freeTextFields: [],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.ESCROW_SEALED,
    legalHold: false,
    retention: 'sealed_subject_placeholder',
    handledViaHost: '_id is subjectId (HMAC), not raw OPENID; sealed ciphertext is not residual-scannable',
    notes: '密封主体密文。写接口与文档占位,hosting=application-placeholder,不代表 HSM/轮换/审批已完成'
  },
  {
    collection: 'config',
    identityFields: ['adminOpenids'],
    scanIdentityFields: [],
    rawPiiFields: [],
    freeTextFields: [],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.HANDOVER_THEN_REMOVE,
    legalHold: false,
    retention: 'admin_handover_gate',
    handledViaHost: 'array membership is a pre-execution blocker, not a post-executed residual field',
    notes: '管理员删号前必须从 adminOpenids 移除或完成交接,否则阻断。config.adminOpenids 是执行前门,不是 executed 后残留扫描字段。'
  },
  {
    collection: 'wx_cloud_logs',
    databaseCollection: false,
    identityFields: [],
    scanIdentityFields: [],
    rawPiiFields: [],
    freeTextFields: ['message'],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    legalHold: false,
    retention: 'platform_not_recoverable',
    handledViaHost: 'WeChat platform logs cannot be recovered by business deletion',
    notes: '微信云日志无法由业务删除流程回收;须在隐私说明中披露保留期与例外'
  }
]

const SCAN_PLAN = [
  { key: 'upload_logs.openid', collection: 'upload_logs', field: 'openid', action: 'delete_uploads' },
  { key: 'listings.sellerOpenid', collection: 'listings', field: 'sellerOpenid', action: 'delete_listings' },
  { key: 'listings.removedBy', collection: 'listings', field: 'removedBy', action: 'unlink_listing_removed_by' },
  { key: 'contact_logs.viewerOpenid', collection: 'contact_logs', field: 'viewerOpenid', action: 'delete_docs' },
  { key: 'orders.userOpenid', collection: 'orders', field: 'userOpenid', action: 'anonymize_order_user' },
  { key: 'orders.masterOpenid', collection: 'orders', field: 'masterOpenid', action: 'anonymize_order_master' },
  { key: 'reviews.userOpenid', collection: 'reviews', field: 'userOpenid', action: 'unlink_subject' },
  { key: 'reviews.masterOpenid', collection: 'reviews', field: 'masterOpenid', action: 'unlink_subject' },
  { key: 'complaints.fromOpenid', collection: 'complaints', field: 'fromOpenid', action: 'unlink_closed_complaint' },
  { key: 'member_logs.masterId', collection: 'member_logs', field: 'masterId', action: 'retain_member_log' },
  { key: 'member_logs.operator', collection: 'member_logs', field: 'operator', action: 'retain_member_log_operator' },
  { key: 'moderation_jobs.targetId', collection: 'moderation_jobs', field: 'targetId', action: 'unlink_moderation_job' },
  { key: 'moderation_reviews.operator', collection: 'moderation_reviews', field: 'operator', action: 'unlink_moderation_review' },
  { key: 'moderation_reviews.targetId', collection: 'moderation_reviews', field: 'targetId', action: 'unlink_moderation_review' },
  { key: 'masters.openid', collection: 'masters', field: 'openid', action: 'delete_master' },
  { key: 'users._id', collection: 'users', field: '_id', action: 'delete_user' },
  { key: 'deletion_requests.legacy_openid', collection: 'deletion_requests', field: 'openid', action: 'scrub_ticket' },
  { key: 'deletion_requests.operator', collection: 'deletion_requests', field: 'operator', action: 'scrub_ticket_actor' },
  { key: 'deletion_requests.lastRunBy', collection: 'deletion_requests', field: 'lastRunBy', action: 'scrub_ticket_actor' },
  { key: 'deletion_requests.execution.operator', collection: 'deletion_requests', field: 'execution.operator', action: 'scrub_ticket_actor' }
]

// 宿主关联扫描:moderation_jobs.targetId 是订单/商品/师傅文档 ID,不等于被删 OPENID。
// 查询契约(有界、走索引,禁止全表扫 moderation_jobs):
//   1. 按宿主集合的属主字段等值分页(orders.userOpenid/masterOpenid、
//      listings.sellerOpenid、masters._id/openid),每轮最多取 1 条宿主;
//   2. 先走工单 processedTargets(商品硬删后只能靠这份名单),再走属主分页,
//      最后把主体自身当 hostId;processed+via 可能重复扫到同一宿主,解绑幂等;
//   3. 再按 moderation_jobs.targetId == hostId 等值分页,每页 min(jobPageSize, 剩余预算)。
// sweep 与 residual 都持久化 host/job 双游标,单轮读/写不超过 docBudget。
// 空宿主与无变更 jobs 也按读条数扣预算。masters._id 只做主键点查,禁止 afterId 覆盖。
// processed+via 可能重复扫到同一宿主:via 跳过 processedTargets 中的 id,解绑/计数幂等。
// cleanupPending=true 的 fileID 归 T0-05 媒体清理,残留核验不计为删除阶段失败。
//
// 微信云开发:等值 where + 不同字段 orderBy / _id 范围游标必须有组合索引,
// 否则控制台会报 index not found(-502005)。已有 userOpenid+publishedAt、
// sellerOpenid+createdAt、targetType+targetId+status 不能覆盖 orderBy('_id')。
// masters._id 等值是主键点查,走内置 _id 索引,不另建复合索引。
const HOST_LINKED_REQUIRED_INDEXES = [
  { collection: 'orders', fields: [['userOpenid', 'asc'], ['_id', 'asc']] },
  { collection: 'orders', fields: [['masterOpenid', 'asc'], ['_id', 'asc']] },
  { collection: 'listings', fields: [['sellerOpenid', 'asc'], ['_id', 'asc']] },
  { collection: 'masters', fields: [['openid', 'asc'], ['_id', 'asc']] },
  { collection: 'moderation_jobs', fields: [['targetId', 'asc'], ['_id', 'asc']] },
  { collection: 'media_checks', fields: [['targetId', 'asc'], ['_id', 'asc']] }
]

const HOST_LINKED_SCAN_PLAN = [
  {
    key: 'moderation_jobs.host_linked',
    collection: 'moderation_jobs',
    field: 'targetId',
    action: 'unlink_moderation_job',
    residualField: 'fileID',
    queryContract: 'page-hosts-by-owner-then-jobs-by-targetId',
    hostPageSize: 100,
    jobPageSize: 50,
    requiredIndexes: HOST_LINKED_REQUIRED_INDEXES,
    primaryKeyQueries: [
      { collection: 'masters', ownerField: '_id', index: 'builtin-_id' }
    ],
    viaHosts: [
      { collection: 'orders', ownerField: 'userOpenid', hostIdField: '_id' },
      { collection: 'orders', ownerField: 'masterOpenid', hostIdField: '_id' },
      { collection: 'listings', ownerField: 'sellerOpenid', hostIdField: '_id' },
      { collection: 'masters', ownerField: '_id', hostIdField: '_id' },
      { collection: 'masters', ownerField: 'openid', hostIdField: '_id' }
    ]
  }
]

function hostLinkedScanPlan() {
  return HOST_LINKED_SCAN_PLAN.slice()
}

function matrixCollections() {
  return [...new Set(DELETION_MATRIX
    .filter(row => row.databaseCollection !== false)
    .map(row => row.collection))]
}

function findMatrixRows(collection) {
  return DELETION_MATRIX.filter(row => row.collection === collection)
}

function residualScanPlan() {
  const out = []
  const seen = new Set()
  for (const row of DELETION_MATRIX) {
    const fields = Array.isArray(row.scanIdentityFields) ? row.scanIdentityFields : []
    for (const field of fields) {
      const key = row.collection + '.' + field
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ collection: row.collection, field })
    }
  }
  return out
}

function declaredIdentityFields() {
  const out = []
  const seen = new Set()
  for (const row of DELETION_MATRIX) {
    for (const field of row.identityFields || []) {
      const key = row.collection + '.' + field
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        collection: row.collection,
        field,
        scannable: (row.scanIdentityFields || []).indexOf(field) >= 0
      })
    }
  }
  return out
}

module.exports = {
  MATRIX_VERSION,
  DELETION_STATUS,
  ACTIVE_DELETION_STATUSES,
  LEDGER_ACTION,
  LEDGER_DECISION,
  LEDGER_REASON,
  DISPOSITION,
  LEGAL_HOLD_FREE_TEXT,
  ORDER_USER_CLEAR_FIELDS,
  DELETION_MATRIX,
  SCAN_PLAN,
  HOST_LINKED_REQUIRED_INDEXES,
  HOST_LINKED_SCAN_PLAN,
  matrixCollections,
  findMatrixRows,
  residualScanPlan,
  hostLinkedScanPlan,
  declaredIdentityFields
}
