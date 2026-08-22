// T0-06A 处置矩阵草案 + 删除/账本枚举目录(受版本控制)
// 这是当前仓库内集合的草案,不是 T0-03/T0-05/T0-08 schema 冻结后的终审矩阵。
// 新增业务 schema 必须只使用伪名主体,禁止原始 OPENID/联系方式/地址/自由文本进入
// audit_ledger;依法保留的自由文本必须单独登记残余再识别风险。
//
// 应用层限制 ≠ 密码学不可篡改,也 ≠ 真正不可逆匿名。持有伪名化密钥的数据控制者
// 仍可把 subjectId 关联回主体。

const MATRIX_VERSION = 1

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
    freeTextFields: ['contactName'],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.DELETE_DOC,
    legalHold: false,
    notes: '档案删除;重新进入小程序会重建空档案'
  },
  {
    collection: 'masters',
    identityFields: ['_id', 'openid'],
    freeTextFields: ['realName', 'rejectReason'],
    locationFields: ['serviceCity'],
    fileFields: ['qualPhotos', 'orphanQualPhotos', 'avatarPhoto'],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.DELETE_DOC,
    legalHold: false,
    notes: '资质/头像文件删净后删档;城市名单独看不构成直接标识,随档案删除'
  },
  {
    collection: 'orders',
    identityFields: ['userOpenid'],
    role: 'user',
    freeTextFields: ['desc', 'userName', 'address', 'addressDetail'],
    locationFields: ['location', 'address', 'addressDetail'],
    fileFields: ['photos'],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.ANONYMIZE,
    clearFields: ORDER_USER_CLEAR_FIELDS,
    legalHold: false,
    notes: '服务记录保留;结构化直接标识、位置、故障描述与照片清除'
  },
  {
    collection: 'orders',
    identityFields: ['masterOpenid'],
    role: 'master',
    freeTextFields: ['masterName'],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.ANONYMIZE,
    clearFields: { masterName: '', masterPhone: '' },
    legalHold: false,
    notes: '只处理师傅侧字段;用户侧是对方的服务记录'
  },
  {
    collection: 'listings',
    identityFields: ['sellerOpenid'],
    freeTextFields: ['title', 'desc', 'brand', 'sellerDisplayName'],
    locationFields: [],
    fileFields: ['photos'],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.DELETE_DOC,
    legalHold: false,
    notes: '营销内容无对手方法定凭证价值,照片删净后硬删'
  },
  {
    collection: 'reviews',
    identityFields: ['userOpenid', 'masterOpenid'],
    freeTextFields: ['content'],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.UNLINK_SUBJECT,
    legalHold: LEGAL_HOLD_FREE_TEXT,
    notes: '星级/内容作服务凭证保留;主体改为受控伪名。自由文本未承诺匿名化'
  },
  {
    collection: 'complaints',
    identityFields: ['fromOpenid'],
    freeTextFields: ['content', 'handleNote'],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.UNLINK_SUBJECT,
    legalHold: LEGAL_HOLD_FREE_TEXT,
    notes: '仅处理已关闭投诉;未结投诉是阻断项。handleNote 同样是自由文本'
  },
  {
    collection: 'member_logs',
    identityFields: ['masterId', 'operator'],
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
    notes: '账务凭证保留金额/月数/时间;姓名清除,主体与操作者改为伪名'
  },
  {
    collection: 'media_checks',
    identityFields: [],
    freeTextFields: [],
    locationFields: [],
    fileFields: ['fileID'],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.RETAIN_TECHNICAL,
    legalHold: false,
    notes: '商品类随 listing 删除;订单/资质保留 traceId,fileID 含 openid 路径须置空'
  },
  {
    collection: 'upload_logs',
    identityFields: ['openid'],
    freeTextFields: [],
    locationFields: [],
    fileFields: ['fileIDs'],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.DELETE_DOC,
    legalHold: false,
    notes: 'pending 先删登记文件,再删文档'
  },
  {
    collection: 'contact_logs',
    identityFields: ['viewerOpenid'],
    freeTextFields: [],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.DELETE_DOC,
    legalHold: false,
    notes: '_id 是哈希,按 viewerOpenid 清理'
  },
  {
    collection: 'deletion_requests',
    identityFields: ['openid', 'operator', 'lastRunBy', 'execution.operator'],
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
    notes: '工单保留;原始 OPENID/操作者改为伪名,随机工单 ID,禁止用 OPENID 作 _id'
  },
  {
    collection: 'cron_logs',
    identityFields: [],
    freeTextFields: ['error'],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.RETAIN_SYSTEM,
    legalHold: false,
    notes: '系统运行留痕,不按用户删;历史 error 字符串可能含残留,平台日志另见例外'
  },
  {
    collection: 'audit_ledger',
    identityFields: ['subjectId', 'actorId'],
    freeTextFields: [],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.SERVER_APPEND_ONLY,
    legalHold: false,
    notes: '只含伪名主体与枚举码;客户端不可读写;应用层禁止更新/删除,不是密码学不可篡改'
  },
  {
    collection: 'key_escrow',
    identityFields: ['_id'],
    freeTextFields: [],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.ESCROW_SEALED,
    legalHold: false,
    notes: '密封主体密文。写接口与文档占位,不代表 HSM/轮换/审批已完成'
  },
  {
    collection: 'config',
    identityFields: ['adminOpenids'],
    freeTextFields: [],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.HANDOVER_THEN_REMOVE,
    legalHold: false,
    notes: '管理员删号前必须从 adminOpenids 移除或完成交接,否则阻断'
  },
  {
    collection: 'wx_cloud_logs',
    identityFields: [],
    freeTextFields: ['message'],
    locationFields: [],
    fileFields: [],
    cloudLogs: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    disposition: DISPOSITION.PLATFORM_NOT_RECOVERABLE,
    legalHold: false,
    notes: '微信云日志无法由业务删除流程回收;须在隐私说明中披露保留期与例外'
  }
]

const SCAN_PLAN = [
  { key: 'upload_logs.openid', collection: 'upload_logs', field: 'openid', action: 'delete_uploads' },
  { key: 'listings.sellerOpenid', collection: 'listings', field: 'sellerOpenid', action: 'delete_listings' },
  { key: 'contact_logs.viewerOpenid', collection: 'contact_logs', field: 'viewerOpenid', action: 'delete_docs' },
  { key: 'orders.userOpenid', collection: 'orders', field: 'userOpenid', action: 'anonymize_order_user' },
  { key: 'orders.masterOpenid', collection: 'orders', field: 'masterOpenid', action: 'anonymize_order_master' },
  { key: 'reviews.userOpenid', collection: 'reviews', field: 'userOpenid', action: 'unlink_subject' },
  { key: 'reviews.masterOpenid', collection: 'reviews', field: 'masterOpenid', action: 'unlink_subject' },
  { key: 'complaints.fromOpenid', collection: 'complaints', field: 'fromOpenid', action: 'unlink_closed_complaint' },
  { key: 'member_logs.masterId', collection: 'member_logs', field: 'masterId', action: 'retain_member_log' },
  { key: 'member_logs.operator', collection: 'member_logs', field: 'operator', action: 'retain_member_log_operator' },
  { key: 'masters.openid', collection: 'masters', field: 'openid', action: 'delete_master' },
  { key: 'users._id', collection: 'users', field: '_id', action: 'delete_user' },
  { key: 'deletion_requests.legacy_openid', collection: 'deletion_requests', field: 'openid', action: 'scrub_ticket' }
]

function matrixCollections() {
  return [...new Set(DELETION_MATRIX.map(row => row.collection))]
}

function findMatrixRows(collection) {
  return DELETION_MATRIX.filter(row => row.collection === collection)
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
  matrixCollections,
  findMatrixRows
}
