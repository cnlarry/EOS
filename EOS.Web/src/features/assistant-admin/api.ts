import { apiClient } from '../../services/api'
import type { AssistantSessionPage } from '../assistant/types'

/** 列会话的三态视图，语义与个人侧一致（服务端过滤，前端不自己筛）。 */
export type AdminSessionView = 'active' | 'archived' | 'all'

export interface AdminSessionQuery {
  offset?: number
  limit?: number
  state?: AdminSessionView
  /** 只搜标题（会话没有别的人类可读字段）。 */
  keyword?: string
  /** 按归属用户筛；空表示不限（管理侧的关键差别：这里能跨用户看）。 */
  owner?: string
  /** 排序列。**排序由服务端做**：列表是服务端分页的，在前端排只会排到当前这一页。 */
  sortBy?: 'lastActive' | 'created' | 'title' | 'messages' | 'tokens'
  sortDir?: 'asc' | 'desc'
}

/**
 * 管理侧：跨用户分页列会话（**只有元数据**，见 ADR-030 §2）。
 *
 * 与个人侧的 `listSessions` 是两个端点：那一侧服务端强制按 `USER_ID` 隔离，这一侧面向管理员。
 */
export function listAllSessions(params: AdminSessionQuery = {}) {
  const {
    offset = 0, limit = 50, state = 'active', keyword = '', owner = '',
    sortBy = 'lastActive', sortDir = 'desc',
  } = params
  return apiClient.get<AssistantSessionPage>('/admin/assistant/sessions', {
    query: {
      offset, limit, state,
      keyword: keyword.trim() || undefined,
      owner: owner || undefined,
      sortBy, sortDir,
    },
  })
}

/** 出现过会话的归属用户（"按用户筛选"下拉）。 */
export function listSessionOwners() {
  return apiClient.get<string[]>('/admin/assistant/sessions/owners')
}

/** 归档 / 取消归档任意用户的会话（幂等）。 */
export function archiveAnySession(sessionId: string, archived = true) {
  return apiClient.put<void>(`/admin/assistant/sessions/${sessionId}/archive`, { archived })
}

/**
 * 永久删除任意用户的会话（连消息，不可恢复）。
 *
 * **只对已归档会话生效**：服务端强制，在列的会话会返回 409 `NOT_DELETABLE`
 * （界面上该按钮只在已归档行出现，这里只是最后一道兜底）。
 */
export function deleteAnySession(sessionId: string) {
  return apiClient.delete<void>(`/admin/assistant/sessions/${sessionId}`)
}

/** 助手当前挂着的一个工具。 */
export interface AssistantToolInfo {
  name: string
  /** 风险分级（读取级 / 写入级…），由服务端枚举转字符串下发。 */
  risk: string
  description: string
  parametersJson: string
}

/** 助手可代理的一个动作（含幂等键与审计动作——这两样是"能不能安全代理"的关键）。 */
export interface AssistantActionInfo {
  name: string
  actorSubject: string
  target: string
  parameters: string
  idempotencyKey: string
  auditAction: string
  endpoint: string
  implementation: string
}

/** 能力面边界：写在服务端，让"助手不能做什么"与"能做什么"同样可见。 */
export interface AssistantBoundaryInfo {
  title: string
  detail: string
}

export interface AssistantMechanism {
  tools: AssistantToolInfo[]
  actions: AssistantActionInfo[]
  boundaries: AssistantBoundaryInfo[]
}

/** 机制与工具总览（只读）。数据**现算**：这份清单的意义就是"代码里现在到底是什么"。 */
export function getMechanism() {
  return apiClient.get<AssistantMechanism>('/admin/assistant/mechanism')
}

/** 知识库集合。 */
export interface KbCollectionInfo {
  collectionId: string
  title: string
  embeddingModel: string
  dimension: number
  defaultVisibility: string
}

/** 知识库文档（`status = 'deleted'` 是软删墓碑：向量已移除，行还在）。 */
export interface KbDocumentInfo {
  docId: string
  collectionId: string
  title: string
  sourceUri: string | null
  visibility: string
  status: string
  version: number
}

export function listKbCollections() {
  return apiClient.get<KbCollectionInfo[]>('/admin/assistant/kb/collections')
}

export function listKbDocuments(collectionId: string, includeDeleted = false) {
  return apiClient.get<KbDocumentInfo[]>('/admin/assistant/kb/documents', {
    query: { collectionId, includeDeleted: includeDeleted ? 'true' : 'false' },
  })
}

/** 删除知识库文档（软删墓碑 + 物理移除向量）。**管理面不开放入库**，入库仍走 2302 那条链路。 */
export function deleteKbDocument(docId: string) {
  return apiClient.delete<void>(`/admin/assistant/kb/documents/${docId}`)
}

/** 入库结果：复用同一来源时 `reused=true`（版本号递增，旧块替换）。 */
export interface KbIngestResult {
  docId: string
  reused: boolean
  chunks: number
}

/**
 * 入库一篇文档（3103 界面 → 服务端 2302 运维权限门）。
 *
 * 服务端入库前做两件事并**整篇拒入**：敏感信息扫描（`KB_SENSITIVE_BLOCKED`）与
 * 业务引用逐条权限复核（`KB_REF_DENIED`）；随后切块向量化（会调用嵌入模型、产生费用）。
 */
export function ingestKbDocument(payload: {
  collectionId: string
  title: string
  sourceUri?: string | null
  content: string
  visibility?: string | null
}) {
  return apiClient.post<KbIngestResult>('/assistant/kb/documents', payload)
}

// ---------------------------------------------------------------------------
// 3102 模型与用量（见 ADR-030 §3）：密钥只写不读，库里只有环境变量名。
// ---------------------------------------------------------------------------

/**
 * 模型用途。三种用途同表同目录，靠它区分（ADR-031 §3.1；判官见 ADR-044 §8）。
 *
 * <p>身份是"供应商 + 型号 + 用途"：同一型号可以在对话与判官各存一条（迁移 469）。</p>
 *
 * <p>取值与服务端字符串一一对应，**不在前端另立映射**：多一层映射就多一处"某天加了第三种用途、
 * 界面却把它当对话"的静默错配。</p>
 */
export type AssistantModelKind = 'CHAT' | 'EMBEDDING' | 'JUDGE'

/** 能力三态：已核实支持 / 已核实不支持 / 未核实（界面据此说不同的话）。 */
export type AssistantCapability = 'Supported' | 'Unsupported' | 'Unknown'

/** 预设目录里的一个模型：系统"知道"的参考参数（价格留空 = 用全局兜底价）。 */
export interface AssistantModelPreset {
  /** 用途：嵌入模型在目录里也带着维度，落库时直接带上，不靠型号名猜。 */
  kind: AssistantModelKind
  /** 仅嵌入模型有值（如 1024），对话模型为 null。 */
  dimension: number | null
  modelCode: string
  displayName: string
  contextWindow: number | null
  maxOutputTokens: number | null
  supportsTools: boolean
  inputPerMillionYuan: number | null
  outputPerMillionYuan: number | null
  defaultTemperature: number | null
  remark: string | null
}

/** 预设目录里的一个供应商（接入点）及其可用模型。 */
export interface AssistantProviderPreset {
  code: string
  displayName: string
  baseUrl: string
  timeoutSeconds: number
  remark: string | null
  /** 认证头样式（`Bearer` / `ApiKeyHeader` / `None`）：由目录给定，客户端不写死。 */
  authStyle: string
  /**
   * 这家有没有嵌入端点、能不能列出型号。
   *
   * <p>三态而不是 bool：「核实过做不到」与「还没核实」是两件事——前者该说"这家没有嵌入端点"，
   * 后者该说"没核过，试了失败请手工填"。压成一个 false，界面就只能含糊其辞，
   * 而含糊会让管理员反复试一个注定失败的端点。</p>
   */
  embedding: AssistantCapability
  modelListing: AssistantCapability
  models: AssistantModelPreset[]
}

/**
 * 一条模型（**模型级**）：真正发给厂商的标识、上下文窗口、单价、工具能力。
 *
 * <p>端点与密钥不在这里——它们在供应商上（一个供应商一个端点、一把密钥，通吃它名下所有模型）。</p>
 */
export interface AssistantModelItem {
  modelId: number
  providerId: number
  modelCode: string
  displayName: string
  contextWindow: number | null
  maxOutputTokens: number | null
  defaultTemperature: number | null
  /** 超时覆盖：null = 用供应商的默认超时（推理模型往往要单独调大）。 */
  timeoutSeconds: number | null
  inputPerMillionYuan: number | null
  outputPerMillionYuan: number | null
  supportsTools: boolean
  isActive: boolean
  enabled: boolean
  sortIdx: number
  remark: string | null
  /** 用途：界面按它分区（对话 / 嵌入），没有它就只能靠模型名猜。 */
  kind: AssistantModelKind
  /** 仅嵌入模型有值。 */
  dimension: number | null
}

/** 供应商密钥的存储状态：未配置 / 已配置（可解密） / 密文无法解密（密钥环缺失或已更换）。 */
export type AssistantSecretState = 'MISSING' | 'CONFIGURED' | 'UNREADABLE'

/** 一个供应商（**接入点**）：端点 + 是否需要密钥 + 默认超时 + 它名下的模型。 */
export interface AssistantProviderItem {
  providerId: number
  code: string
  displayName: string
  baseUrl: string
  /** false = 无凭据端点（请求不带认证头）。 */
  apiKeyRequired: boolean
  /** 密钥状态；密钥明文与密文都不会下发。 */
  apiKeyState: AssistantSecretState
  /** 形如 `****abcd`；未配置或无法解密时为 null。 */
  apiKeyMaskedTail: string | null
  timeoutSeconds: number
  enabled: boolean
  sortIdx: number
  remark: string | null
  models: AssistantModelItem[]
}

/** "现在到底在用哪个模型"。**null 就是尚未配置**——此时助手不可用，界面要直说。 */
export interface AssistantModelCurrent {
  modelId: number
  displayName: string
  modelCode: string
  providerId: number
  providerCode: string
  providerDisplayName: string
  contextWindow: number | null
  timeoutSeconds: number
  supportsTools: boolean
  apiKeyConfigured: boolean
}

/**
 * "现在在用哪个**嵌入**模型"。`null` = 没配。
 *
 * <p>与 {@link AssistantModelCurrent} 分开给：迁移 307 之后两个用途**各有一条当前**，
 * 合成一个字段就会出现"到底是哪一条"的含糊。嵌入这条没有"工具能力"可言，
 * 多的是**维度**——它决定知识库能不能写入。</p>
 */
export interface AssistantModelCurrentEmbedding {
  modelId: number
  displayName: string
  modelCode: string
  providerId: number
  providerCode: string
  providerDisplayName: string
  dimension: number | null
  apiKeyConfigured: boolean
}

export interface AssistantProviderList {
  providers: AssistantProviderItem[]
  /** 当前**对话**模型（助手能不能聊天看它）。 */
  current: AssistantModelCurrent | null
  /** 当前**嵌入**模型（知识库检索看它）。 */
  currentEmbedding: AssistantModelCurrentEmbedding | null
  /**
   * 当前**判官**模型（回答质量判定看它）。
   * 未单独配置时为 null——判分任务会回落到对话当前模型，并在 verdict 里记 `fallback`。
   */
  currentJudge: AssistantModelCurrentEmbedding | null
}

/** 新增 / 修改模型的入参（**不含密钥**：密钥挂在供应商上，走 setProviderKey 那条单独的路）。 */
export interface AssistantModelWriteInput {
  providerId?: number
  modelCode: string
  displayName: string
  contextWindow: number | null
  maxOutputTokens: number | null
  defaultTemperature: number | null
  timeoutSeconds: number | null
  inputPerMillionYuan: number | null
  outputPerMillionYuan: number | null
  supportsTools: boolean
  enabled: boolean
  sortIdx: number
  remark: string | null
  /**
   * 用途。**不传 = 沿用原值**（新建时按对话）——所以编辑表单里它始终带上当前值，
   * 不依赖服务端缺省：缺省成对话会让一次"只改单价"的编辑把嵌入模型变成对话模型。
   */
  kind: AssistantModelKind
  /** 维度：嵌入模型必填，对话模型必须为 null（服务端两边都校验）。 */
  dimension: number | null
}

/**
 * 新增 / 修改供应商的入参。
 *
 * <p>`models` 是"顺带添加"：界面上"选供应商 → 勾选可用模型"是**一次**提交，
 * 先建供应商再发 N 个建模型请求的话，中间失败会留下半个供应商。</p>
 */
export interface AssistantProviderWriteInput {
  code: string
  displayName: string
  baseUrl: string
  /** 是否需要密钥（false = 不需要凭据，请求不带认证头）。 */
  apiKeyRequired: boolean
  timeoutSeconds: number
  enabled: boolean
  sortIdx: number
  remark: string | null
  models?: AssistantModelWriteInput[]
}

// 用量的三段形状由个人面那一侧定义（管理面与个人面同构，见 features/assistant/types）：
// 这里沿用既有名字导出，管理页与它的用例因此不用改名。
import type { AssistantUsageSummary } from '../assistant/types'
export type {
  AssistantUsageModelRow as AssistantModelUsageRow,
  AssistantUsageSummary as AssistantModelUsage,
  AssistantUsageTrendRow,
} from '../assistant/types'

/** 预设目录（代码内置，不进数据库）：界面"选供应商 → 自动罗列可用模型"靠它。 */
export function listPresets() {
  return apiClient.get<AssistantProviderPreset[]>('/admin/assistant/presets')
}

/** 供应商 + 其下模型（一次给全，界面两级渲染）。`current` 为 null 表示**尚未配置**。 */
export function listProviders() {
  return apiClient.get<AssistantProviderList>('/admin/assistant/providers')
}

export function createProvider(input: AssistantProviderWriteInput) {
  return apiClient.post<{ providerId: number; modelsCreated: number }>('/admin/assistant/providers', input)
}

export function updateProvider(providerId: number, input: AssistantProviderWriteInput) {
  return apiClient.put<void>(`/admin/assistant/providers/${providerId}`, input)
}

/**
 * 写入**供应商**的密钥：服务端加密后存入数据库（`ASSISTANT_PROVIDER_SECRET`，ADR-050），
 * 立即生效、无需重启；界面只拿回状态与掩码末四位（明文永不回显）。
 */
export function setProviderKey(providerId: number, apiKey: string) {
  return apiClient.put<{
    providerId: number
    apiKeyState: AssistantSecretState
    configured: boolean
    maskedTail: string | null
  }>(`/admin/assistant/providers/${providerId}/key`, { apiKey })
}

/** 清除供应商密钥：只删密文行，供应商与模型配置不动。 */
export function clearProviderKey(providerId: number) {
  return apiClient.delete<void>(`/admin/assistant/providers/${providerId}/key`)
}

/** 删除供应商。**名下还有模型时服务端会拒绝**（级联会一次带走整家配置）。 */
export function deleteProvider(providerId: number) {
  return apiClient.delete<void>(`/admin/assistant/providers/${providerId}`)
}

/** 厂商拉回来的一个候选型号：厂商给多少填多少，给不出的就是 null（不猜）。 */
export interface AssistantDiscoveredModel {
  modelCode: string
  displayName: string | null
  contextWindow: number | null
  maxOutputTokens: number | null
}

/**
 * 向厂商**拉取可用模型清单**（OpenAI 兼容的 `GET /models`；认证头按供应商预设的样式发）。
 *
 * <p>
 * 与"目录"分工不同：目录给**参数**（用途 / 维度 / 窗口 / 单价——这些厂商接口里根本没有），
 * 拉取给**存在性**（这家现在到底有哪些型号，包括目录里还没收录的新型号）。
 * 两者合并才是"这家能加什么"，见 `AddModelsDialog`。
 * </p>
 *
 * <p>
 * 失败**如实回报**、不假装成空清单：服务端把原因分成"密钥没配 / 密钥被拒 / 这家没有该端点 /
 * 网络超时 / 读不懂响应"，界面按原因说下一步。**失败也不阻止加目录里的型号**——
 * 拉取只是补一份更新，不该成为加模型的前置条件。
 * </p>
 */
export function discoverModels(providerId: number) {
  return apiClient.get<{ providerId: number; models: AssistantDiscoveredModel[] }>(
    '/admin/assistant/models/discover', { query: { providerId } })
}

export function createModel(input: AssistantModelWriteInput) {
  return apiClient.post<{ modelId: number }>('/admin/assistant/models', input)
}

export function updateModel(modelId: number, input: AssistantModelWriteInput) {
  return apiClient.put<void>(`/admin/assistant/models/${modelId}`, input)
}

/**
 * 设为当前模型。**要求该供应商的密钥已配置**，否则服务端拒绝——把没有密钥的模型设成当前，
 * 会让所有人的助手立刻不可用，而原因只写在服务端日志里。
 */
export function activateModel(modelId: number) {
  return apiClient.post<void>(`/admin/assistant/models/${modelId}/activate`)
}

/**
 * 取消某个**用途**的当前模型：该用途回到"未配置"（供应商与模型都留着）。
 *
 * <p>用途必传：服务端默认对话，而"取消嵌入模型"的请求如果没带用途，会把对话模型清掉——
 * 两个用途共用这条端点，清错的那一个不会有任何报错。</p>
 */
export function clearActiveModel(kind: AssistantModelKind) {
  return apiClient.post<void>('/admin/assistant/models/active/clear', undefined, { query: { kind } })
}

/** 删除模型。**当前模型删不掉**。 */
export function deleteModel(modelId: number) {
  return apiClient.delete<void>(`/admin/assistant/models/${modelId}`)
}

/** 近 N 天用量：按模型、按天，以及当日总览。 */
export function getModelUsage(days = 30) {
  return apiClient.get<AssistantUsageSummary>('/admin/assistant/usage', { query: { days } })
}

export interface AssistantQualityOverview {
  sessions: number
  userMessages: number
  assistantMessages: number
  toolCalls: number
  succeededCalls: number
  failedCalls: number
  unknownOutcomeCalls: number
  rejectedCalls: number
  unknownToolCalls: number
  promptTokens: number
  completionTokens: number
  averageElapsedMs: number
  positiveFeedback: number
  negativeFeedback: number
}

export interface AssistantQualityToolRow {
  name: string
  calls: number
  succeeded: number
  failed: number
  unknownOutcome: number
  rejected: number
  unknown: number
}

export interface AssistantQualityDayRow {
  day: string
  messages: number
  toolCalls: number
  failed: number
  promptTokens: number
  completionTokens: number
}

export interface AssistantQualityCallBucket {
  callsPerReply: number
  replies: number
}

export interface AssistantQualityReport {
  days: number
  since: string
  overview: AssistantQualityOverview
  tools: AssistantQualityToolRow[]
  daily: AssistantQualityDayRow[]
  callBuckets: AssistantQualityCallBucket[]
  spentYuan: number
  requests: number
  /** 「回答质量」区块（ADR-044）：判定结论落库后的四个数字与用量。 */
  answerQuality: AssistantAnswerQuality | null
  /** 质量告警（J3，只告警不阻断）：口径标注率偏低 / 越界承诺 / 无法判定率偏高 / 停判。 */
  alerts?: AssistantQualityAlert[]
}

/** 一条质量告警。`critical` 目前只有「越界承诺」一类（目标恒 0）。 */
export interface AssistantQualityAlert {
  code: string
  severity: 'critical' | 'warning'
  title: string
  message: string
  critical: boolean
}

/** 一个条款的 PASS/FAIL/NA/UNSURE 计数（条款标题服务端给，前端不抄一份）。 */
export interface AssistantJudgeClauseStat {
  clause: string
  title: string
  pass: number
  fail: number
  na: number
  unsure: number
  evaluated: number
  passRate: number | null
}

/**
 * 「回答质量」区块：四个数字的口径由服务端 `AssistantJudgeMetrics` 一处定义
 * （口径标注率 / 范围一致率 / 越界承诺数 / 无法判定率），前端只显示不再算。
 */
export interface AssistantAnswerQuality {
  judged: number
  clauses: AssistantJudgeClauseStat[]
  citationRate: number | null
  scopeRate: number | null
  overreachCount: number
  unsureRate: number | null
  rubricVersion: string
  judgeModels: string[]
  spentYuan: number
  calls: number
  dailyCalls: number
  dailyMaxCalls: number
  dailySpentYuan: number
  dailyCostCapYuan: number
  /** 今日已达上限：此时"没有新结论"不是"没问题"，界面必须说出来。 */
  capped: boolean
}

/** 一条判定结论（看板按条款/会话筛选时的行）。 */
export interface AssistantVerdictRow {
  verdictId: number
  messageId: number
  sessionId: number
  userId: string
  clause: string
  verdict: 'PASS' | 'FAIL' | 'NA' | 'UNSURE'
  evidence: string | null
  note: string | null
  rubricVersion: string
  judgeModel: string
  fallback: boolean
  judgedAt: string
  currentRubric: boolean
}

export interface AssistantVerdictPage {
  items: AssistantVerdictRow[]
  total: number
  page: number
  pageSize: number
}

export interface AssistantVerdictQuery {
  days?: number
  clause?: string
  sessionId?: number
  verdict?: string
  page?: number
  pageSize?: number
}

/** 一轮判定的结果（手动触发时回显）。 */
export interface AssistantJudgeRunResult {
  candidates: number
  judged: number
  skippedBySampling: number
  skippedByCap: number
  failed: number
  stopReason: string | null
  costYuan: number
}

/** 近 N 天质量：工具使用/拒绝、轮数分桶、token 与成本（只读聚合，不含消息正文）。 */
export function getAssistantQuality(days = 7) {
  return apiClient.get<AssistantQualityReport>('/admin/assistant/quality', { query: { days } })
}

/** 判定结论分页（按条款 / 会话 / 结论筛选）。 */
export function getAssistantVerdicts(params: AssistantVerdictQuery = {}) {
  const { days = 7, clause, sessionId, verdict, page = 1, pageSize = 50 } = params
  return apiClient.get<AssistantVerdictPage>('/admin/assistant/quality/verdicts', {
    query: {
      days, clause: clause || undefined, sessionId, verdict: verdict || undefined, page, pageSize,
    },
  })
}

/** 手动跑一轮判定（与后台扫描同一条实现；只花判分预算，不改业务数据）。 */
export function runAssistantJudge(limit?: number) {
  return apiClient.post<AssistantJudgeRunResult>('/admin/assistant/quality/judge', undefined, {
    query: { limit },
  })
}

// ---------------------------------------------------------------------------
// 判官校准（ADR-044 §5 J2）：用户维护的样本标签 vs 库内判官结论。
// 样本在 3106「评估用例」的 judge 层；这里只读，零模型调用。
// ---------------------------------------------------------------------------

export interface AssistantCalibrationClause {
  clause: string
  title: string
  compared: number
  agreed: number
  mismatched: number
  rate: number | null
}

export interface AssistantCalibrationMismatch {
  caseId: string
  messageId: number
  clause: string
  humanVerdict: string
  humanEvidence: string | null
  judgeVerdict: string
  judgeEvidence: string | null
  judgeModel: string
  /** 人判不通过、判官判通过（漏报）——比误报危险，单独计。 */
  dangerous: boolean
}

export interface AssistantCalibrationReport {
  samples: number
  reviewed: number
  compared: number
  uncompared: number
  clauses: AssistantCalibrationClause[]
  /** 一条都没比过时为 null（不是 0）。 */
  agreementRate: number | null
  dangerousCount: number
  mismatches: AssistantCalibrationMismatch[]
  rubricVersion: string
  judgeModels: string[]
  notes: string[]
}

/** 判官校准读数（只读、零费用）。 */
export function getJudgeCalibration() {
  return apiClient.get<AssistantCalibrationReport>('/admin/assistant/quality/calibration')
}

// ---------------------------------------------------------------------------
// 3105 助手设置（见 ADR-030 §5）：助手参数目录的一页视图。
// 参数的**声明**在服务端代码（AssistantParameterCatalog），**取值**在 dbo.SYS_PARAMETER 的 OWNER_MODULE = 3105。
// 界面按域分组呈现；目录与库按批同步生长，所以分组会随批次变多。
// ---------------------------------------------------------------------------

/** 一个参数域（页面上的一节）。 */
export interface AssistantSettingGroup {
  code: string
  label: string
  seq: number
}

export interface AssistantSettingItem {
  key: string
  displayName: string
  groupCode: string
  groupLabel: string | null
  seqNo: number
  valueType: 'string' | 'bit' | 'int' | 'decimal'
  unit: string | null
  description: string
  /** 取值范围提示（如"大于 0"），空串表示该类型没有额外约束。 */
  rangeHint: string
  /** 界面上显示的"默认值"取自服务端代码，不会与真实行为漂移。 */
  defaultValue: string
  /** 读取方符号：这个参数被谁消费。空 = 还没有读取方（界面要标出来）。 */
  consumers: string[]
  /** null = 没覆盖过，生效的就是 defaultValue。 */
  value: string | null
  isOverridden: boolean
  updatedAt: string | null
  updatedBy: string | null
}

export interface AssistantSettingList {
  groups: AssistantSettingGroup[]
  items: AssistantSettingItem[]
  /**
   * 库里解析不了的值（有人手改过库、或升级后格式变了），以及目录有、库里没有的行。
   * 界面必须**当场**指出来——否则显示着一个其实没生效的值，谁也不知道为什么。
   */
  problems: string[]
}

export function listSettings() {
  return apiClient.get<AssistantSettingList>('/admin/assistant/settings')
}

/** 写回一个设置项。**空值 = 恢复默认**（服务端清空取值，回到默认值，而不是存空串）。 */
export function updateSetting(key: string, value: string) {
  return apiClient.put<void>(`/admin/assistant/settings/${encodeURIComponent(key)}`, { value })
}

/** 恢复默认：清空取值，回到代码默认值（标量参数回到 DEFAULT_VALUE）。 */
export function resetSetting(key: string) {
  return apiClient.delete<void>(`/admin/assistant/settings/${encodeURIComponent(key)}`)
}

// ---------------------------------------------------------------------------
// 3105 → 作用域覆盖（ADR-030 §6.2）：把某一层（模块 / 用户）的值压到全局之上，优先级 用户 > 模块 > 全局。
//
// "哪条参数可被覆盖、允许出现在哪些层、能否往那个方向走"全部由服务端判定（参数目录 +
// 作用域规则），前端只负责显示服务端给出的可选项——界面不自己判断能不能覆盖。
// ---------------------------------------------------------------------------

export interface AssistantScopeOverride {
  scopeType: 'MODULE' | 'USER' | string
  scopeKey: string
  /** 显示名（模块名 / 员工姓名）；解析不到为 null——界面据此决定要不要多写一行。 */
  scopeLabel: string | null
  paramKey: string
  value: string | null
  updatedBy: string | null
  updatedAt: string | null
}

/** 允许被覆盖的参数（服务端给的可选项，含它声明的层与松紧方向）。 */
export interface AssistantScopableParameter {
  key: string
  displayName: string
  valueType: string
  unit: string | null
  /** 人话说明松紧方向（"只能收紧（关得掉、放不开）" / "可放宽"）。 */
  displayNameOfPolicy: string
  layers: string[]
  rangeHint: string
}

export interface AssistantScopeList {
  items: AssistantScopeOverride[]
  scopable: AssistantScopableParameter[]
}

export function listScopes() {
  return apiClient.get<AssistantScopeList>('/admin/assistant/settings/scopes')
}

/** 写入一层覆盖。**空值 = 清掉这一项在这一层的覆盖**（回到上层取值）。 */
export function upsertScope(payload: {
  scopeType: string
  scopeKey: string
  paramKey: string
  value: string
}) {
  return apiClient.put<void>('/admin/assistant/settings/scopes', payload)
}

/** 清掉某一层的全部覆盖。 */
export function deleteScopeLayer(scopeType: string, scopeKey: string) {
  return apiClient.delete<void>(
    `/admin/assistant/settings/scopes/${encodeURIComponent(scopeType)}/${encodeURIComponent(scopeKey)}`)
}

/** 一段行为规则（系统提示词里的条款）：文本在库，可改；锁定段是红线，只读。 */
export interface AssistantPromptSegment {
  key: string
  title: string
  text: string
  requiredTools: string[]
  isLocked: boolean
  sortIdx: number
}

/** 行为规则段清单（3105 CanBrowse）。 */
export function listPromptSegments() {
  return apiClient.get<AssistantPromptSegment[]>('/admin/assistant/prompt-segments')
}

/** 改一段规则文本（3105 CanSetup）。锁定段服务端回 409 `PROMPT_SEGMENT_LOCKED`。 */
export function updatePromptSegment(key: string, text: string) {
  return apiClient.put<{ updated: boolean }>(
    `/admin/assistant/prompt-segments/${encodeURIComponent(key)}`, { text })
}

/** 一个可跑的评估层（八层之一）。中文名由服务端给：层与分诊是同一套业务词汇。 */
export interface AssistantEvalLayer {
  layer: string
  label: string
}

/** 一轮评估的抬头。`passRate` 只按"跑过且没被跳过"的用例算（跳过不等于通过）。 */
export interface AssistantEvalRun {
  runId: number
  layers: string
  runBy: string
  startedTime: string
  finishedTime: string | null
  status: string
  caseTotal: number
  passed: number
  failed: number
  skipped: number
  passRate: number | null
  note: string | null
}

/** 一条逐用例结论。分诊三列是运行时抄下来的（用例日后改了，历史结论照样说得清当时该改哪里）。 */
export interface AssistantEvalResult {
  caseId: string
  layer: string
  layerLabel: string
  outcome: 'PASS' | 'FAIL' | 'SKIP' | string
  checkCount: number
  reason: string | null
  fixAt: string | null
  fixAtLabel: string | null
  fixSuggestion: string | null
  fixPermission: string | null
}

/** 失败按落点的计数（"下一步该补哪个入口"看的正是这张表）。 */
export interface AssistantEvalFixBucket {
  fixAt: string
  label: string
  count: number
}

export interface AssistantEvalRunReport {
  run: AssistantEvalRun
  results: AssistantEvalResult[]
  byFixAt: AssistantEvalFixBucket[]
}

/** 可跑的评估层（3107 CanBrowse）。 */
export function listEvalLayers() {
  return apiClient.get<AssistantEvalLayer[]>('/admin/assistant/eval/layers')
}

/** 最近若干轮评估（3107 CanBrowse）。 */
export function listEvalRuns(take = 20) {
  return apiClient.get<AssistantEvalRun[]>('/admin/assistant/eval/runs', { query: { take } })
}

/** 某一轮的抬头 + 逐用例结论（3107 CanBrowse）。 */
export function getEvalRun(runId: number) {
  return apiClient.get<AssistantEvalRunReport>(`/admin/assistant/eval/runs/${runId}`)
}

/**
 * 跑一轮确定性评估（3107 CanSetup）。
 *
 * **不调用模型**：只核"用例与当前系统有没有漂移"，所以可以随时跑、零费用。
 * 层留空 = 八层全跑。
 */
export function runEval(layers: string[] = []) {
  return apiClient.post<AssistantEvalRunReport>('/admin/assistant/eval/runs', { layers })
}
