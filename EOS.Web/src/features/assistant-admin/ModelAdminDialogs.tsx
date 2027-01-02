import { useMutation, useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { EmptyState, ErrorState, LoadingState } from '../../components/common/AsyncState'
import { Button } from '../../components/ui/Button'
import { Modal } from '../../components/ui/Modal'
import { useToast } from '../../components/ui/toastContext'
import { describeApiError } from '../../lib/errors'
import {
  clearProviderKey, createModel, createProvider, discoverModels, listPresets, setProviderKey, updateModel,
  updateProvider,
} from './api'
import type {
  AssistantModelItem, AssistantModelKind, AssistantModelPreset,
  AssistantModelWriteInput, AssistantProviderItem, AssistantProviderPreset, AssistantProviderWriteInput,
} from './api'

/**
 * 现有知识库集合的维度。**只作提示的默认值，不是权威**——权威是集合行上的 `DIMENSION`，
 * 服务端会按它拒绝不一致的写入。放在这里是为了少填一次最常见的那个数（1024），
 * 而不是替人决定：改过集合维度的人要自己看一眼这句话。
 */
const KNOWN_COLLECTION_DIMENSION = 1024

const KIND_LABEL: Record<AssistantModelKind, string> = {
  CHAT: '对话',
  EMBEDDING: '嵌入',
  JUDGE: '判官',
}

/**
 * 目录里一条型号**可以选哪些用途**。
 *
 * <p>对话型号也能当判官：判官不是第三种型号，而是"把一个对话模型钉住"——换对话模型时
 * 判官不跟着换，历史判定才可比。嵌入没有第二种用途，它连对话能力都没有。</p>
 */
const KIND_CHOICES_OF: Record<AssistantModelKind, AssistantModelKind[]> = {
  CHAT: ['CHAT', 'JUDGE'],
  EMBEDDING: ['EMBEDDING'],
  JUDGE: ['JUDGE'],
}

/** 厂商新列出的型号：三种用途都可能对，由人选（不猜）。 */
const VENDOR_KIND_CHOICES: AssistantModelKind[] = ['CHAT', 'EMBEDDING', 'JUDGE']

/**
 * 空字符串代表"不传该参数"，所以这里区分"空"与"0"。
 *
 * <p>刻意不导出：这个文件只导出组件，否则 React Fast Refresh 会失效（改了组件不热更新）。</p>
 */
function parseOptionalNumber(value: string): number | null {
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

function optionalText(value: number | null | undefined): string {
  return value == null ? '' : String(value)
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="mb-2">
      <label className="form-label mb-1">{label}</label>
      {children}
      {hint && <div className="form-hint">{hint}</div>}
    </div>
  )
}

/**
 * 从**预设目录**添加供应商：选一家 → 自动带出端点与它的可用模型 → 勾选要启用的 → 一次提交。
 *
 * <p>
 * 价格来自预设（多数为"留空 = 用全局兜底价"，因为各家单价随账号折扣与时段变），
 * 落库后可以在模型上逐条改——预设给的是初值，不是权威。
 * </p>
 */
export function PresetPickerDialog({ usedCodes, onClose, onSaved }: {
  usedCodes: string[]
  onClose: () => void
  onSaved: () => void
}) {
  const toast = useToast()
  const presets = useQuery({ queryKey: ['assistant-admin-presets'], queryFn: listPresets })

  // 已经存在同 CODE 的供应商就不再列出来：CODE 上有唯一约束，重复添加只会在服务端撞一个
  // 看不懂的错（也让界面无法解释"为什么它不让加"）
  const available = useMemo(
    () => (presets.data ?? []).filter(item => !usedCodes.includes(item.code)),
    [presets.data, usedCodes],
  )

  const [code, setCode] = useState('')
  const preset: AssistantProviderPreset | undefined = useMemo(
    () => available.find(item => item.code === code) ?? available[0],
    [available, code],
  )

  const [form, setForm] = useState<AssistantProviderWriteInput>({
    code: '', displayName: '', baseUrl: '', apiKeyRequired: true, timeoutSeconds: 300,
    enabled: true, sortIdx: 0, remark: null,
  })
  const [selected, setSelected] = useState<string[]>([])

  // 选中的预设换了就把表单带出来——这是"预设"的意义所在
  useEffect(() => {
    if (!preset) return
    setCode(preset.code)
    setForm({
      code: preset.code,
      displayName: preset.displayName,
      baseUrl: preset.baseUrl,
      apiKeyRequired: preset.authStyle !== 'None',
      timeoutSeconds: preset.timeoutSeconds,
      enabled: true,
      sortIdx: 0,
      remark: preset.remark ?? null,
    })
    setSelected(preset.models.map(item => item.modelCode))
  }, [preset])

  const save = useMutation({
    mutationFn: () => createProvider({
      ...form,
      models: (preset?.models ?? [])
        .filter(item => selected.includes(item.modelCode))
        .map(item => toPresetModelWrite(item)),
    }),
    onSuccess: (result) => {
      toast.notify({
        // 只说事实（建了几个模型）：下一步该点什么，页面上那几个按钮就摆在那里，
      // 再在提示里复述一遍就是噪声
      message: result.modelsCreated > 0
        ? `已添加供应商，并创建 ${result.modelsCreated} 个模型。`
        : '已添加供应商（没有随附型号，可以「添加模型」补）。',
        variant: 'success',
      })
      onSaved()
    },
    onError: (error) => toast.notify({ message: describeApiError(error, '添加失败。'), variant: 'danger' }),
  })

  const custom = preset?.code === 'custom'
  const canSave = form.displayName.trim().length > 0 && form.baseUrl.trim().length > 0

  return (
    // scrollable：字段 + 模型清单一起有 600 多 px，矮窗口里整窗会高过视口——
    // 滚动收进 body 之后，页脚的「添加 / 取消」始终在屏幕内
    <Modal title="添加供应商" ariaLabel="添加供应商" size="lg" scrollable onClose={onClose}
      footer={<>
        <Button variant="secondary" onClick={onClose}>取消</Button>
        <Button variant="primary" loading={save.isPending} disabled={!canSave}
          onClick={() => save.mutate()}>添加</Button>
      </>}>
      {presets.isPending ? <LoadingState label="正在加载预设目录…" /> : presets.isError ? (
        <ErrorState message={describeApiError(presets.error, '加载预设目录失败。')} onRetry={() => void presets.refetch()} />
      ) : (
        <>
          <Field label="供应商" hint="选一家就会带出它的端点、默认参数与可用模型（都可以改）。">
            <select className="form-select" value={preset?.code ?? ''} aria-label="预设供应商"
              onChange={(event) => setCode(event.target.value)}>
              {available.map(item => (
                <option key={item.code} value={item.code}>
                  {item.displayName}{item.models.length > 0 ? `（${item.models.length} 个模型）` : ''}
                </option>
              ))}
            </select>
          </Field>

          {/* 目录里的 CODE 都被占完时必须解释一句：否则这里是一个空下拉 + 一个永远点不动的按钮，
              看起来像页面坏了。这确实是个限制（CODE 决定客户端实现），说明白比藏起来好。 */}
          {available.length === 0 && (
            <div className="alert alert-warning py-2">
              <div className="small">
                预设目录里的供应商都已经添加过了。同一个 CODE 只能有一个接入点（CODE 决定用哪个客户端实现），
                所以要再加一个同类型的接入点，请先删掉已有的那一个。
              </div>
            </div>
          )}

          <div className="row">
            <div className="col-md-6">
              <Field label="显示名">
                <input className="form-control" value={form.displayName} aria-label="显示名"
                  onChange={(event) => setForm({ ...form, displayName: event.target.value })} />
              </Field>
            </div>
            <div className="col-md-6">
              <Field label="端点" hint="不含 /chat/completions 的根地址。" >
                <input className="form-control font-monospace" value={form.baseUrl} aria-label="端点"
                  placeholder="https://"
                  onChange={(event) => setForm({ ...form, baseUrl: event.target.value })} />
              </Field>
            </div>
          </div>

          <div className="row">
            <div className="col-md-6">
              <Field label="默认超时（秒）">
                <input type="number" className="form-control" value={form.timeoutSeconds} aria-label="默认超时"
                  onChange={(event) => setForm({ ...form, timeoutSeconds: Number(event.target.value) })} />
              </Field>
            </div>
            <div className="col-md-6 d-flex align-items-end pb-2">
              <label className="form-check">
                <input type="checkbox" className="form-check-input" checked={form.apiKeyRequired}
                  aria-label="需要密钥"
                  onChange={(event) => setForm({ ...form, apiKeyRequired: event.target.checked })} />
                <span className="form-check-label">需要密钥</span>
              </label>
            </div>
          </div>
          <div className="form-hint mb-2">
            {custom
              ? '需要密钥的供应商在添加后由「密钥」录入一次（加密保存、不回显）；关掉表示这个端点不需要凭据（本机/内网服务）。'
              : '需要密钥的供应商在添加后由「密钥」录入一次（加密保存、不回显）；关掉表示这个端点不需要凭据。'}
          </div>

          {!custom && (
            <Field label="要启用的模型"
              hint="勾选的会一起落库。预设里的价格多数留空（= 用全局兜底价），落库后可以逐条改。">
              {(preset?.models.length ?? 0) === 0 ? (
                <div className="text-secondary small">这家预设没有内置模型清单，添加后自行新增。</div>
              ) : (
                <div className="d-flex flex-column gap-1">
                  {preset!.models.map(item => (
                    <label key={item.modelCode} className="form-check mb-0">
                      <input type="checkbox" className="form-check-input"
                        checked={selected.includes(item.modelCode)}
                        aria-label={item.modelCode}
                        onChange={(event) => setSelected(event.target.checked
                          ? [...selected, item.modelCode]
                          : selected.filter(code2 => code2 !== item.modelCode))} />
                      <span className="form-check-label">
                        <span className="font-monospace">{item.modelCode}</span>
                        <span className="text-secondary small ms-2">
                          {item.displayName}
                          {/* 用途必须标出来：目录里同时有对话与嵌入模型时，光看型号名分不出
                              "这个能不能当对话模型用" */}
                          {' · '}{KIND_LABEL[item.kind]}
                          {item.dimension ? `（${item.dimension} 维）` : ''}
                          {item.kind === 'CHAT' && item.contextWindow
                            ? ` · 窗口 ${item.contextWindow.toLocaleString('zh-CN')}`
                            : ''}
                          {item.kind === 'CHAT' ? (item.supportsTools ? ' · 支持工具' : ' · 不支持工具') : ''}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </Field>
          )}

        </>
      )}
    </Modal>
  )
}

function toPresetModelWrite(preset: AssistantModelPreset): AssistantModelWriteInput {
  return {
    modelCode: preset.modelCode,
    displayName: preset.displayName,
    contextWindow: preset.contextWindow,
    maxOutputTokens: preset.maxOutputTokens,
    defaultTemperature: preset.defaultTemperature,
    timeoutSeconds: null,
    inputPerMillionYuan: preset.inputPerMillionYuan,
    outputPerMillionYuan: preset.outputPerMillionYuan,
    supportsTools: preset.supportsTools,
    enabled: true,
    sortIdx: 0,
    remark: preset.remark,
    // 用途与维度**照目录带过来**：目录就是为"不用你猜"而存在的，落到库里再由服务端按用途校验
    kind: preset.kind,
    dimension: preset.dimension,
  }
}

/** 供应商编辑：端点 / 是否需要密钥 / 默认超时 / 启用 / 排序。CODE 只能从目录里选。 */
export function ProviderEditorDialog({ provider, usedCodes, onClose, onSaved }: {
  provider: AssistantProviderItem
  usedCodes: string[]
  onClose: () => void
  onSaved: () => void
}) {
  const toast = useToast()
  const presets = useQuery({ queryKey: ['assistant-admin-presets'], queryFn: listPresets })
  const [form, setForm] = useState<AssistantProviderWriteInput>({
    code: provider.code,
    displayName: provider.displayName,
    baseUrl: provider.baseUrl,
    apiKeyRequired: provider.apiKeyRequired,
    timeoutSeconds: provider.timeoutSeconds,
    enabled: provider.enabled,
    sortIdx: provider.sortIdx,
    remark: provider.remark,
  })

  const save = useMutation({
    mutationFn: () => updateProvider(provider.providerId, form),
    onSuccess: () => {
      toast.notify({ message: '已保存，立即生效。', variant: 'success' })
      onSaved()
    },
    onError: (error) => toast.notify({ message: describeApiError(error, '保存失败。'), variant: 'danger' }),
  })

  // CODE 决定用哪个客户端实现，所以只能取目录里有的；已占用的其它 CODE 不再列出
  const codes = (presets.data ?? [])
    .filter(item => item.code === provider.code || !usedCodes.includes(item.code))
    .map(item => item.code)

  return (
    <Modal title={`编辑供应商：${provider.displayName}`} ariaLabel="编辑供应商" size="lg" onClose={onClose}
      footer={<>
        <Button variant="secondary" onClick={onClose}>取消</Button>
        <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>保存</Button>
      </>}>
      {/* 与"编辑模型"同一口径：一律两列等宽、按语义两两配对 */}
      <div className="row">
        <div className="col-md-6">
          <Field label="供应商类型" hint="它决定用哪个客户端实现，所以只能从目录里选。">
            <select className="form-select" value={form.code} aria-label="供应商类型"
              onChange={(event) => setForm({ ...form, code: event.target.value })}>
              {codes.map(item => <option key={item} value={item}>{item}</option>)}
            </select>
          </Field>
        </div>
        <div className="col-md-6">
          <Field label="显示名">
            <input className="form-control" value={form.displayName} aria-label="显示名"
              onChange={(event) => setForm({ ...form, displayName: event.target.value })} />
          </Field>
        </div>
      </div>
      <div className="row">
        <div className="col-md-6">
          <Field label="端点" hint="不含 /chat/completions 的根地址。改它会让正在用的模型换一个发请求的地方。">
            <input className="form-control font-monospace" value={form.baseUrl} aria-label="端点"
              onChange={(event) => setForm({ ...form, baseUrl: event.target.value })} />
          </Field>
        </div>
        <div className="col-md-6 d-flex align-items-end pb-2">
          <label className="form-check">
            <input type="checkbox" className="form-check-input" checked={form.apiKeyRequired}
              aria-label="需要密钥"
              onChange={(event) => setForm({ ...form, apiKeyRequired: event.target.checked })} />
            <span className="form-check-label">需要密钥（关掉 = 不发凭据）</span>
          </label>
        </div>
      </div>
      <div className="row">
        <div className="col-md-6">
          <Field label="默认超时（秒）" hint="模型可以单独覆盖。">
            <input type="number" className="form-control" value={form.timeoutSeconds} aria-label="默认超时"
              onChange={(event) => setForm({ ...form, timeoutSeconds: Number(event.target.value) })} />
          </Field>
        </div>
        <div className="col-md-6">
          <Field label="排序号">
            <input type="number" className="form-control" value={form.sortIdx} aria-label="排序号"
              onChange={(event) => setForm({ ...form, sortIdx: Number(event.target.value) })} />
          </Field>
        </div>
      </div>
      <div className="row">
        <div className="col-md-6 d-flex align-items-end pb-2">
          <label className="form-check">
            <input type="checkbox" className="form-check-input" checked={form.enabled} aria-label="启用"
              onChange={(event) => setForm({ ...form, enabled: event.target.checked })} />
            <span className="form-check-label">启用（停用 = 名下所有模型一起下线）</span>
          </label>
        </div>
      </div>
      <Field label="备注">
        <input className="form-control" value={form.remark ?? ''} aria-label="备注"
          onChange={(event) => setForm({ ...form, remark: event.target.value || null })} />
      </Field>
    </Modal>
  )
}

/** 设置供应商密钥：只写不读。 */
export function ProviderKeyDialog({ provider, onClose, onSaved }: {
  provider: AssistantProviderItem
  onClose: () => void
  onSaved: () => void
}) {
  const toast = useToast()
  const [apiKey, setApiKey] = useState('')

  const save = useMutation({
    mutationFn: () => setProviderKey(provider.providerId, apiKey.trim()),
    onSuccess: (result) => {
      toast.notify({
        message: `密钥已加密保存（${result.maskedTail}），立即生效。`,
        variant: 'success',
      })
      onSaved()
    },
    onError: (error) => toast.notify({ message: describeApiError(error, '写入密钥失败。'), variant: 'danger' }),
  })

  const clear = useMutation({
    mutationFn: () => clearProviderKey(provider.providerId),
    onSuccess: () => {
      toast.notify({ message: '密钥已清除：该供应商在重新录入前不能调用。', variant: 'success' })
      onSaved()
    },
    onError: (error) => toast.notify({ message: describeApiError(error, '清除密钥失败。'), variant: 'danger' }),
  })

  const confirmClear = () => {
    if (window.confirm(
      `确定清除供应商「${provider.displayName}」的密钥吗？\n\n清除后需重新录入才能恢复调用。`)) {
      clear.mutate()
    }
  }

  return (
    <Modal title={`设置密钥：${provider.displayName}`} ariaLabel="设置密钥" onClose={onClose}
      footer={<>
        {provider.apiKeyState !== 'MISSING' && (
          <Button variant="ghost" loading={clear.isPending} onClick={confirmClear}>清除密钥</Button>
        )}
        <Button variant="secondary" onClick={onClose}>取消</Button>
        <Button variant="primary" loading={save.isPending} disabled={apiKey.trim().length === 0}
          onClick={() => save.mutate()}>写入</Button>
      </>}>
      <div className="alert alert-warning py-2">
        <div className="fw-semibold">密钥加密后保存，不会再显示出来</div>
        <div className="small">
          提交后会经服务端加密存入数据库，界面上只保留末四位；这一把密钥由该供应商名下所有模型共用。
          提交后无法回看，只能重新设置。
        </div>
      </div>
      {provider.apiKeyState === 'UNREADABLE' && (
        <div className="alert alert-danger py-2">
          <div className="small">当前保存的密钥无法解密（密钥环缺失或已更换），请重新录入一把。</div>
        </div>
      )}
      <label className="form-label mb-1">密钥</label>
      <input type="password" className="form-control font-monospace" value={apiKey} autoFocus
        aria-label="密钥" autoComplete="new-password"
        onChange={(event) => setApiKey(event.target.value)} />
      {provider.apiKeyState === 'CONFIGURED' && (
        <div className="form-hint">当前已配置 {provider.apiKeyMaskedTail}，写入会覆盖它。</div>
      )}
    </Modal>
  )
}

/**
 * 模型编辑 / 新增：用途与维度（嵌入）/ 标识 / 窗口 / 输出 / 温度 / 超时覆盖 / 单价 / 工具能力。
 *
 * <p>`model` 为 <c>null</c> = **新增**。一条路共用同一个表单：新增与编辑的字段集完全一样，
 * 分成两个对话框只会让"新增时漏掉某个字段"这种错在两边不同步。</p>
 */
export function ModelEditorDialog({ model, providerId, providers, onClose, onSaved }: {
  model: AssistantModelItem | null
  providerId: number
  providers: AssistantProviderItem[]
  onClose: () => void
  onSaved: () => void
}) {
  const toast = useToast()
  const [form, setForm] = useState<AssistantModelWriteInput>({
    providerId,
    modelCode: model?.modelCode ?? '',
    displayName: model?.displayName ?? '',
    contextWindow: model?.contextWindow ?? null,
    maxOutputTokens: model?.maxOutputTokens ?? null,
    defaultTemperature: model?.defaultTemperature ?? null,
    timeoutSeconds: model?.timeoutSeconds ?? null,
    inputPerMillionYuan: model?.inputPerMillionYuan ?? null,
    outputPerMillionYuan: model?.outputPerMillionYuan ?? null,
    supportsTools: model?.supportsTools ?? true,
    enabled: model?.enabled ?? true,
    sortIdx: model?.sortIdx ?? 0,
    remark: model?.remark ?? null,
    // 用途**始终带上当前值**，不依赖服务端缺省：缺省成对话会让一次"只改单价"的编辑
    // 把嵌入模型变成对话模型，而这件事不会有任何报错
    kind: model?.kind ?? 'CHAT',
    dimension: model?.dimension ?? null,
  })
  // 可空的数字用文本框承载：留空 = 不传该参数，与"填 0"是两回事
  const [texts, setTexts] = useState({
    contextWindow: optionalText(model?.contextWindow),
    maxOutputTokens: optionalText(model?.maxOutputTokens),
    defaultTemperature: optionalText(model?.defaultTemperature),
    timeoutSeconds: optionalText(model?.timeoutSeconds),
    inputPerMillionYuan: optionalText(model?.inputPerMillionYuan),
    outputPerMillionYuan: optionalText(model?.outputPerMillionYuan),
    dimension: optionalText(model?.dimension),
  })
  const set = useCallback(<K extends keyof typeof texts>(key: K, value: string) => {
    setTexts(previous => ({ ...previous, [key]: value }))
    setForm(previous => ({ ...previous, [key]: parseOptionalNumber(value) }))
  }, [])

  const setKind = useCallback((kind: AssistantModelKind) => {
    setForm(previous => ({
      ...previous,
      kind,
      // 切换用途时把**另一用途才有意义的字段清空**：留着它们会在保存时被一并写进库里，
      // 表现为一条嵌入模型带着"窗口 1048576、温度 0.3、支持工具"这类没人会去看的垃圾。
      // 判官与对话同族：窗口 / 最大输出 / 温度 / 输出单价对判定仍然有意义（判定要稳，温度应低），
      // 只有"支持工具"对判官没有意义——判定不调工具。
      contextWindow: kind === 'EMBEDDING' ? null : previous.contextWindow,
      maxOutputTokens: kind === 'EMBEDDING' ? null : previous.maxOutputTokens,
      defaultTemperature: kind === 'EMBEDDING' ? null : previous.defaultTemperature,
      outputPerMillionYuan: kind === 'EMBEDDING' ? null : previous.outputPerMillionYuan,
      supportsTools: kind === 'CHAT' ? previous.supportsTools : false,
      // 维度留空时给个可用初值（现有集合就是 1024），但**仍然摆在屏幕上让人确认**：
      // 换成别的维度要先改集合，那一步不可能被这个默认值替人决定
      dimension: kind === 'EMBEDDING' ? (previous.dimension ?? KNOWN_COLLECTION_DIMENSION) : null,
    }))
    if (kind === 'EMBEDDING') {
      setTexts(previous => ({
        ...previous,
        contextWindow: '', maxOutputTokens: '', defaultTemperature: '', outputPerMillionYuan: '',
        dimension: previous.dimension.trim().length === 0
          ? String(KNOWN_COLLECTION_DIMENSION)
          : previous.dimension,
      }))
    }
  }, [])

  /**
   * 模型标识与预设对上时，**窗口与最大输出由厂商公开值决定，不给改**——这两个数改错了不会报错，
   * 只会让助手要么被厂商拒（算大了）、要么白丢历史（算小了），属于"改了没有意义、改坏看不出来"的参数。
   * 只有预设里没有的型号（自建端点、厂商刚出的新型号）才需要管理员自己填。
   */
  const presets = useQuery({ queryKey: ['assistant-admin-presets'], queryFn: listPresets })
  const providerCode = providers.find(item => item.providerId === form.providerId)?.code
  const presetModel = useMemo(
    () => presets.data
      ?.find(item => item.code === providerCode)
      ?.models.find(item => item.modelCode === form.modelCode),
    [presets.data, providerCode, form.modelCode])
  const lockedByPreset = presetModel !== undefined
  const isEmbedding = form.kind === 'EMBEDDING'
  const canSave = form.modelCode.trim().length > 0
    && form.displayName.trim().length > 0
    // 嵌入模型的维度是**必填**：没有它，服务端会拒（这里先挡住，省一次往返）
    && (!isEmbedding || (form.dimension != null && form.dimension > 0))

  const save = useMutation({
    // 新增那条把返回的 modelId 丢掉：这个对话框的调用方只关心"成了没有"，
    // 保留它会让两条分支的返回类型不一致（void 对 { modelId }）
    mutationFn: () => model
      ? updateModel(model.modelId, form)
      : createModel(form).then(() => undefined),
    onSuccess: () => {
      toast.notify({
        message: model ? '已保存，立即生效。' : '已新增该模型。接下来用「设为当前」让它生效。',
        variant: 'success',
      })
      onSaved()
    },
    onError: (error) => toast.notify({ message: describeApiError(error, '保存失败。'), variant: 'danger' }),
  })

  return (
    <Modal
      title={model ? `模型参数：${model.displayName}` : '新增模型：目录里没有的型号'}
      ariaLabel={model ? '模型参数' : '新增模型'}
      // scrollable：字段多（对话模型 10 个控件），矮窗口里整窗会高过视口——
      // 那时只能滚外层，而滚外层会把「保存 / 取消」一起推出屏幕。
      // 交给它把滚动收进 body：内容在窗口内滚，页脚始终钉在底部
      scrollable
      size="lg" onClose={onClose}
      footer={<>
        <Button variant="secondary" onClick={onClose}>取消</Button>
        <Button variant="primary" loading={save.isPending} disabled={!canSave}
          onClick={() => save.mutate()}>保存</Button>
      </>}>
      {/* 改参数是**高阶操作**（加模型时参数已按目录落库），但这件事不必在对话框里写一段话——
          会点开它的人已经在做高阶操作了。字段本身就说明能改什么 */}
      {/* 一律两列等宽：字段按语义两两配对（身份 / 展示 / 量与行为 / 价钱 / 开关），
          不再出现"三个一组"（那会让第三项独占一行的左半边，看起来像没对齐）。 */}
      <div className="row">
        <div className="col-md-6">
          <Field label="所属供应商">
            <select className="form-select" value={form.providerId} aria-label="所属供应商"
              onChange={(event) => setForm({ ...form, providerId: Number(event.target.value) })}>
              {providers.map(item => <option key={item.providerId} value={item.providerId}>{item.displayName}</option>)}
            </select>
          </Field>
        </div>
        <div className="col-md-6">
          <Field label="模型标识" hint="真正发给厂商的那个字符串，例如 deepseek-reasoner。">
            <input className="form-control font-monospace" value={form.modelCode} aria-label="模型标识"
              onChange={(event) => setForm({ ...form, modelCode: event.target.value })} />
          </Field>
        </div>
      </div>
      {/* 用途与维度紧挨着身份：模型标识的含义取决于用途（同一个字符串不会既是对话模型又是嵌入模型） */}
      <div className="row">
        <div className="col-md-6">
          <Field label="用途" hint={
            model && form.kind !== model.kind
              ? `改用途＝把这条模型搬到另一个槽。它若正作为${KIND_LABEL[model.kind]}的当前模型，`
                + `请先「取消${KIND_LABEL[model.kind]}当前」再改，否则服务端会拒绝。`
              : '对话用于聊天，嵌入用于知识库检索，判官只对已落库的回答做条款级判定（ADR-044）。三者各有一条「当前」。'
          }>
            <select className="form-select" value={form.kind} aria-label="用途"
              onChange={(event) => setKind(event.target.value as AssistantModelKind)}>
              <option value="CHAT">对话</option>
              <option value="EMBEDDING">嵌入</option>
              <option value="JUDGE">判官（回答质量判定）</option>
            </select>
          </Field>
        </div>
        <div className="col-md-6">
          {isEmbedding && (
            <Field label="维度"
              hint={`必须与知识库集合登记的维度一致（现有集合登记为 ${KNOWN_COLLECTION_DIMENSION}），否则入库会被拒。`}>
              <input className="form-control" inputMode="numeric" value={texts.dimension} aria-label="维度"
                placeholder="例如 1024"
                onChange={(event) => set('dimension', event.target.value)} />
            </Field>
          )}
        </div>
      </div>
      <div className="row">
        <div className="col-md-6">
          <Field label="显示名">
            <input className="form-control" value={form.displayName} aria-label="显示名"
              onChange={(event) => setForm({ ...form, displayName: event.target.value })} />
          </Field>
        </div>
        <div className="col-md-6">
          <Field label="排序号" hint="列表里的先后顺序。">
            <input type="number" className="form-control" value={form.sortIdx} aria-label="排序号"
              onChange={(event) => setForm({ ...form, sortIdx: Number(event.target.value) })} />
          </Field>
        </div>
      </div>
      {isEmbedding ? (
        <>
          <div className="row">
            <div className="col-md-6">
              <Field label="超时覆盖（秒）" hint="留空 = 用供应商的默认超时。">
                <input className="form-control" inputMode="numeric" value={texts.timeoutSeconds} aria-label="超时覆盖"
                  placeholder="留空 = 用供应商默认" onChange={(event) => set('timeoutSeconds', event.target.value)} />
              </Field>
            </div>
            <div className="col-md-6">
              <Field label="输入单价（元/百万 token）" hint="留空 = 用全局兜底价。">
                <input className="form-control" inputMode="decimal" value={texts.inputPerMillionYuan} aria-label="输入单价"
                  placeholder="留空 = 全局兜底" onChange={(event) => set('inputPerMillionYuan', event.target.value)} />
              </Field>
            </div>
          </div>
          <div className="alert alert-info py-2">
            <div className="small">
              嵌入模型不摆上下文窗口、最大输出、温度、输出单价与工具调用这几项：它们不会出现在向量请求里，
              存了也无人读。需要的只有维度（决定向量能不能存）与输入单价（计费用）。
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="row">
            <div className="col-md-6">
              <Field label="上下文窗口（token）"
                hint={lockedByPreset
                  ? '来自预设（厂商公开值），不需要改。'
                  : '会被用来裁剪历史；留空按保守默认 16384 处理。'}>
                <input className="form-control" inputMode="numeric" value={texts.contextWindow} aria-label="上下文窗口"
                  readOnly={lockedByPreset} placeholder="留空 = 未知"
                  onChange={(event) => set('contextWindow', event.target.value)} />
              </Field>
            </div>
            <div className="col-md-6">
              <Field label="最大输出（token）"
                hint={lockedByPreset ? '来自预设（厂商公开值），不需要改。' : '留空 = 不传该参数。'}>
                <input className="form-control" inputMode="numeric" value={texts.maxOutputTokens} aria-label="最大输出"
                  readOnly={lockedByPreset} placeholder="留空 = 厂商默认"
                  onChange={(event) => set('maxOutputTokens', event.target.value)} />
              </Field>
            </div>
          </div>
          <div className="row">
            <div className="col-md-6">
              <Field label="默认温度" hint="0–2；留空 = 不传该参数。">
                <input className="form-control" inputMode="decimal" value={texts.defaultTemperature} aria-label="默认温度"
                  placeholder="留空 = 厂商默认" onChange={(event) => set('defaultTemperature', event.target.value)} />
              </Field>
            </div>
            <div className="col-md-6">
              <Field label="超时覆盖（秒）" hint="留空 = 用供应商的默认超时。">
                <input className="form-control" inputMode="numeric" value={texts.timeoutSeconds} aria-label="超时覆盖"
                  placeholder="留空 = 用供应商默认" onChange={(event) => set('timeoutSeconds', event.target.value)} />
              </Field>
            </div>
          </div>
          <div className="row">
            <div className="col-md-6">
              <Field label="输入单价（元/百万 token）" hint="留空 = 用全局兜底价。">
                <input className="form-control" inputMode="decimal" value={texts.inputPerMillionYuan} aria-label="输入单价"
                  placeholder="留空 = 全局兜底" onChange={(event) => set('inputPerMillionYuan', event.target.value)} />
              </Field>
            </div>
            <div className="col-md-6">
              <Field label="输出单价（元/百万 token）" hint="留空 = 用全局兜底价。">
                <input className="form-control" inputMode="decimal" value={texts.outputPerMillionYuan} aria-label="输出单价"
                  placeholder="留空 = 全局兜底" onChange={(event) => set('outputPerMillionYuan', event.target.value)} />
              </Field>
            </div>
          </div>
          <div className="row">
            <div className="col-md-6 d-flex align-items-end pb-2">
              <label className="form-check">
                <input type="checkbox" className="form-check-input" checked={form.supportsTools} aria-label="支持工具调用"
                  disabled={lockedByPreset}
                  onChange={(event) => setForm({ ...form, supportsTools: event.target.checked })} />
                <span className="form-check-label">
                  支持工具调用（不支持时不会带 tools 去请求）{lockedByPreset ? '　来自预设，不需要改' : ''}
                </span>
              </label>
            </div>
          </div>
        </>
      )}
      <div className="row">
        <div className="col-md-6 d-flex align-items-end pb-2">
          <label className="form-check">
            <input type="checkbox" className="form-check-input" checked={form.enabled} aria-label="启用"
              onChange={(event) => setForm({ ...form, enabled: event.target.checked })} />
            <span className="form-check-label">启用（停用后不能设为当前）</span>
          </label>
        </div>
      </div>
      <Field label="备注">
        <input className="form-control" value={form.remark ?? ''} aria-label="备注"
          onChange={(event) => setForm({ ...form, remark: event.target.value || null })} />
      </Field>
    </Modal>
  )
}

/**
 * 加模型：打开就**自动拉厂商清单**，与**目录**合并成"这家能加什么"。
 *
 * <p>
 * 两者分工不同，缺一不可：
 * </p>
 *
 * <ul>
 * <li>**厂商清单**（`GET /models`，进对话框就拉）回答"这家现在有哪些型号"——
 * 包括目录里还没收录的新型号。型号名的拼写以厂商为准，那才是真正会发出去的字符串；</li>
 * <li>**目录**给**参数**：用途、维度、窗口、参考单价——这些厂商接口里根本没有
 * （`/models` 只报标识，个别厂商顺手给窗口与最大输出）。所以目录里收录过的型号
 * **选中即落库**，参数一起进去。</li>
 * </ul>
 *
 * <p>
 * 拉取失败**不阻止加模型**：清单降级成"目录里的型号"，并在筛选行下用一句话说明原因、可重试。
 * 加目录里的型号本来是本地动作，不该被一次出网失败卡住。
 * </p>
 *
 * <p>
 * 厂商列了、目录里没有的型号（厂商刚出的新型号）需要人选**用途**（嵌入还要给维度）——
 * 这不是"让人填表"，而是这条信息客观上不存在，只能由人指定。不选就不给加。
 * </p>
 *
 * <p>
 * **判重按"型号 + 用途"**：身份是"供应商 + 型号 + 用途"，所以同一型号可以既当对话、又当判官
 * （判官要单独钉住，换对话模型不该把判官一起换掉）。已经以某种用途落库的那一种在这里标「已加」，
 * 其余用途照旧可加；三种用途都落库了才整行不再列出。
 * </p>
 *
 * <p>
 * **手填表单只剩一个出口**（自建端点 / 清单里都没有的型号），作为**次要动作**放在底栏。
 * </p>
 */
export function AddModelsDialog({ provider, onClose, onSaved, onManual }: {
  provider: AssistantProviderItem
  onClose: () => void
  onSaved: () => void
  /** 清单里没有的型号时的出口：转手工新增（复用模型编辑器）。 */
  onManual: () => void
}) {
  const toast = useToast()
  const presets = useQuery({ queryKey: ['assistant-admin-presets'], queryFn: listPresets })
  const preset = presets.data?.find(item => item.code === provider.code)

  // 进对话框就拉。**关掉自动重试**：重试会把"密钥不对"刷成"网络不稳定"，恰好抹掉最有用的那条信息
  const discovered = useQuery({
    queryKey: ['assistant-admin-discover', provider.providerId],
    queryFn: () => discoverModels(provider.providerId),
    retry: false,
  })

  const [keyword, setKeyword] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  /** 每行选定的用途：目录行的初值来自目录，厂商新列出的必须人选；嵌入还要维度。 */
  const [picks, setPicks] = useState<Record<string, { kind: AssistantModelKind | ''; dimension: string }>>({})

  /**
   * 已落库的 **(型号, 用途)** 组合：判重必须带上用途。
   *
   * <p>身份是"供应商 + 型号 + 用途"：同一个型号可以既当对话、又当判官（判官要单独钉住，
   * 换对话模型不会连带换掉它），所以按型号判重会把"再加一条判官"这条路堵死。</p>
   */
  const existingPairs = useMemo(
    () => new Set(provider.models.map(item => `${item.modelCode}|${item.kind}`)),
    [provider.models])

  const isAdded = useCallback(
    (modelCode: string, kind: AssistantModelKind | '') =>
      kind !== '' && existingPairs.has(`${modelCode}|${kind}`),
    [existingPairs])

  /** 目录里收录、且还有用途没落库的型号。 */
  const catalogRows = useMemo(
    () => (preset?.models ?? [])
      .filter(item => KIND_CHOICES_OF[item.kind].some(kind => !existingPairs.has(`${item.modelCode}|${kind}`)))
      .sort((left, right) => left.modelCode.localeCompare(right.modelCode)),
    [preset, existingPairs])

  /** 厂商列了、目录里没有的：只有型号名（厂商顺带给的窗口与最大输出也留着），用途要人选。 */
  const vendorOnlyRows = useMemo(() => {
    const known = new Set((preset?.models ?? []).map(item => item.modelCode))
    return (discovered.data?.models ?? [])
      .filter(item => !known.has(item.modelCode)
        && VENDOR_KIND_CHOICES.some(kind => !existingPairs.has(`${item.modelCode}|${kind}`)))
  }, [discovered.data, preset, existingPairs])

  /** 这一行当前选定的用途：目录行默认取目录值，厂商新列出的由人选（'' = 还没选）。 */
  const kindOf = (modelCode: string, fallback: AssistantModelKind | '' = '') =>
    picks[modelCode]?.kind ?? fallback

  const visibleCatalog = useMemo(() => {
    const text = keyword.trim().toLowerCase()
    return catalogRows.filter(item => text.length === 0
      || item.modelCode.toLowerCase().includes(text)
      || item.displayName.toLowerCase().includes(text))
  }, [catalogRows, keyword])

  const visibleVendorOnly = useMemo(() => {
    const text = keyword.trim().toLowerCase()
    return vendorOnlyRows.filter(item => text.length === 0
      || item.modelCode.toLowerCase().includes(text)
      || (item.displayName ?? '').toLowerCase().includes(text))
  }, [vendorOnlyRows, keyword])

  const visibleCodes = [
    ...visibleCatalog.map(item => item.modelCode),
    ...visibleVendorOnly.map(item => item.modelCode),
  ]

  const toggle = (modelCode: string) => setSelected(previous =>
    previous.includes(modelCode)
      ? previous.filter(item => item !== modelCode)
      : [...previous, modelCode])

  const allSelected = visibleCodes.length > 0 && visibleCodes.every(code => selected.includes(code))
  // 全选/清空只作用于**当前列出的**那些：筛选之后"全选"却把看不见的也选上，
  // 落库时会多出一批没人确认过的行；反过来，清空也不该把筛选之外已经勾好的丢掉
  const toggleAll = () => setSelected(allSelected
    ? selected.filter(code => !visibleCodes.includes(code))
    : [...new Set([...selected, ...visibleCodes])])

  const setPick = (modelCode: string, patch: Partial<{ kind: AssistantModelKind | ''; dimension: string }>) =>
    setPicks(previous => ({
      ...previous,
      [modelCode]: { ...(previous[modelCode] ?? { kind: '' as const, dimension: '' }), ...patch },
    }))

  /** 勾了但还没给用途（嵌入还缺维度）的那些：它们不能提交——参数客观上不存在，不能猜。 */
  const incomplete = selected.filter(code => {
    if (!vendorOnlyRows.some(item => item.modelCode === code)) return false
    const pick = picks[code]
    if (!pick || pick.kind === '') return true
    return pick.kind === 'EMBEDDING' && (Number(pick.dimension) || 0) <= 0
  })

  const save = useMutation({
    // 逐条顺序创建：没有"批量加到已有供应商"的端点。中途失败时如实说清已建成几个——
    // 报一句"保存失败"会让管理员重来一次，然后撞在唯一约束上
    mutationFn: async () => {
      let created = 0
      for (const item of catalogRows.filter(one => selected.includes(one.modelCode))) {
        // **连同目录里的参考参数一起落库**：用途 / 维度 / 窗口 / 最大输出 / 工具能力 / 参考单价。
        // 用途可能被改成判官（同一型号既对话又判官），此时窗口与单价照旧有用，工具能力没有意义。
        const kind = kindOf(item.modelCode, item.kind) as AssistantModelKind
        await createModel({
          ...toPresetModelWrite(item),
          providerId: provider.providerId,
          kind,
          supportsTools: kind === 'CHAT' ? item.supportsTools : false,
          dimension: kind === 'EMBEDDING' ? item.dimension : null,
        })
        created++
      }
      for (const item of vendorOnlyRows.filter(one => selected.includes(one.modelCode))) {
        const pick = picks[item.modelCode]!
        const kind = pick.kind as AssistantModelKind
        const isEmbedding = kind === 'EMBEDDING'
        await createModel({
          providerId: provider.providerId,
          modelCode: item.modelCode,
          displayName: item.displayName ?? item.modelCode,
          // 厂商给了窗口与最大输出就带上（实测 DeepSeek 给，多数厂商不给），其余留空
          contextWindow: isEmbedding ? null : item.contextWindow ?? null,
          maxOutputTokens: isEmbedding ? null : item.maxOutputTokens ?? null,
          defaultTemperature: null,
          timeoutSeconds: null,
          inputPerMillionYuan: null,
          outputPerMillionYuan: null,
          // 判官不调工具，嵌入没有对话能力：只有对话模型才带"支持工具"
          supportsTools: kind === 'CHAT',
          enabled: true,
          sortIdx: 0,
          remark: null,
          kind,
          dimension: isEmbedding ? Number(pick.dimension) : null,
        })
        created++
      }
      return created
    },
    onSuccess: (created) => {
      toast.notify({
        message: `已添加 ${created} 个模型。接下来在需要的那一条上点「设为当前」。`,
        variant: 'success',
      })
      onSaved()
    },
    onError: (error) => toast.notify({
      message: `添加中断：${describeApiError(error, '添加模型失败。')}——已成功落库的那些会保留，可关闭后刷新查看。`,
      variant: 'danger',
    }),
  })

  return (
    // scrollable：型号多时整窗会高过视口。滚动交给 body（而不是像原来那样给列表
    // 自己一个 maxHeight）——一层滚动比"窗口里再套一个小滚动区"清楚，页脚也始终可见
    <Modal title={`添加模型：${provider.displayName}`} ariaLabel="添加模型" size="lg" scrollable onClose={onClose}
      footer={<>
        <Button variant="secondary" onClick={onClose}>取消</Button>
        {/* 清单里都没有的型号（自建端点、厂商还没列出的）从这条次要出口走手填 */}
        <Button variant="ghost" onClick={onManual}>清单里没有，手工填</Button>
        <Button variant="primary" loading={save.isPending}
          disabled={selected.length === 0 || incomplete.length > 0}
          onClick={() => save.mutate()}>
          添加{selected.length > 0 ? `（${selected.length} 个）` : ''}
        </Button>
      </>}>
      {presets.isPending ? <LoadingState label="正在读取预设目录…" /> : presets.isError ? (
        <ErrorState message={describeApiError(presets.error, '读取预设目录失败。')}
          onRetry={() => void presets.refetch()} />
      ) : catalogRows.length + vendorOnlyRows.length === 0 ? (
        <EmptyState
          title="这家能加的型号都加过了"
          // 清单没拉到时不说"都加过了"——那只说明**看到**的这些都加过了
          description={discovered.isError
            ? '厂商清单这次没拉到，可能还有清单外的型号——用下面的「清单里没有，手工填」。'
            : '要加清单里没有的型号，用下面的「清单里没有，手工填」。'} />
      ) : (
        <>
          <div className="row g-2 align-items-end mb-1">
            <div className="col-md-6">
              <label className="form-label small mb-1" htmlFor="add-models-keyword">筛选</label>
              <input id="add-models-keyword" className="form-control form-control-sm font-monospace"
                value={keyword} placeholder="按型号名筛选"
                onChange={(event) => setKeyword(event.target.value)} />
            </div>
            <div className="col-md-6 text-secondary small">
              共 {catalogRows.length + vendorOnlyRows.length} 个可加；已选 {selected.length} 个。
            </div>
          </div>
          <div className="form-hint mb-1">
            同一型号可以在不同用途各存一条：判官要单独钉住，换对话模型不会连带换掉它；同一用途只能有一条。
          </div>

          {/* 拉取状态只在"还没回来"与"失败"时说：成功时说一句"厂商清单 N 条"是把列表本身复述一遍 */}
          {discovered.isPending && <div className="form-hint">正在读取厂商清单…</div>}
          {discovered.isError && (
            <div className="form-hint">
              厂商清单这次没拉到：{describeApiError(discovered.error, '拉取失败。')}
              {' '}
              <Button size="sm" variant="ghost" onClick={() => void discovered.refetch()}>重试</Button>
            </div>
          )}
          {incomplete.length > 0 && (
            <div className="form-hint">
              有 {incomplete.length} 个型号还没有用途（嵌入还要给维度）——它们是厂商新列出的，
              目录里还没有对应参数。
            </div>
          )}

          {visibleCodes.length === 0 ? (
            <div className="text-secondary small p-2">没有匹配「{keyword.trim()}」的型号。</div>
          ) : (
            <>
              <label className="form-check mb-2">
                <input type="checkbox" className="form-check-input" checked={allSelected}
                  aria-label="全选" onChange={toggleAll} />
                <span className="form-check-label small">全选（当前列出的 {visibleCodes.length} 个）</span>
              </label>

              <div className="d-flex flex-column gap-1">
                {visibleCatalog.map(item => {
                  const kind = kindOf(item.modelCode, item.kind)
                  const added = isAdded(item.modelCode, kind)
                  const isEmbedding = kind === 'EMBEDDING'
                  return (
                    <div key={item.modelCode} className="border rounded p-2">
                      <div className="d-flex align-items-center gap-2 flex-wrap">
                        <label className="form-check mb-0">
                          <input type="checkbox" className="form-check-input"
                            checked={selected.includes(item.modelCode)}
                            disabled={added}
                            aria-label={item.modelCode}
                            onChange={() => toggle(item.modelCode)} />
                          <span className="form-check-label">
                            <span className="font-monospace">{item.modelCode}</span>
                            <span className="text-secondary small ms-2">
                              {item.displayName}
                              {/* 维度只在嵌入上有意义；窗口 / 单价对判官同样有用（判定要稳、也要算成本），
                                  只有"支持工具"是对话独有的——判官不调工具 */}
                              {item.dimension ? `（${item.dimension} 维）` : ''}
                              {!isEmbedding && item.contextWindow
                                ? ` · 窗口 ${item.contextWindow.toLocaleString('zh-CN')}`
                                : ''}
                              {kind === 'CHAT' ? (item.supportsTools ? ' · 支持工具' : ' · 不支持工具') : ''}
                              {item.inputPerMillionYuan != null ? ` · 参考单价 入 ¥${item.inputPerMillionYuan}` : ''}
                              {!isEmbedding && item.outputPerMillionYuan != null
                                ? ` / 出 ¥${item.outputPerMillionYuan}`
                                : ''}
                            </span>
                          </span>
                        </label>

                        {/* 用途可以改：对话型号也能当判官（同一型号两个用途各一条），
                            已经以某种用途落库的那种在这里标「已加」并且不可勾选。
                            只有一种可选用途的行（嵌入）不摆这个下拉——一个只有一项的下拉是噪声 */}
                        {KIND_CHOICES_OF[item.kind].length > 1 && (
                          <span className="d-flex align-items-center gap-1 ms-auto">
                            <select className="form-select form-select-sm" style={{ width: 110 }}
                              aria-label={`${item.modelCode} 的用途`} value={kind}
                              onChange={(event) => setPick(item.modelCode, {
                                kind: event.target.value as AssistantModelKind,
                              })}>
                              {KIND_CHOICES_OF[item.kind].map(choice => (
                                <option key={choice} value={choice} disabled={isAdded(item.modelCode, choice)}>
                                  {KIND_LABEL[choice]}{isAdded(item.modelCode, choice) ? '（已加）' : ''}
                                </option>
                              ))}
                            </select>
                          </span>
                        )}
                      </div>
                      {item.remark && <div className="form-hint">{item.remark}</div>}
                    </div>
                  )
                })}

                {visibleVendorOnly.map(item => {
                  const pick = picks[item.modelCode]
                  const chosen = selected.includes(item.modelCode)
                  return (
                    <div key={item.modelCode} className="border rounded p-2">
                      <div className="d-flex align-items-center gap-2 flex-wrap">
                        <label className="form-check mb-0">
                          <input type="checkbox" className="form-check-input" checked={chosen}
                            aria-label={item.modelCode}
                            onChange={() => toggle(item.modelCode)} />
                          <span className="form-check-label">
                            <span className="font-monospace">{item.modelCode}</span>
                            <span className="text-secondary small ms-2">
                              {item.displayName ?? '厂商新列出的型号'}
                              {item.contextWindow ? ` · 窗口 ${item.contextWindow.toLocaleString('zh-CN')}` : ''}
                              {item.maxOutputTokens
                                ? ` · 最大输出 ${item.maxOutputTokens.toLocaleString('zh-CN')}`
                                : ''}
                            </span>
                          </span>
                        </label>

                        {/* 目录里没有它 → 用途只能由人指定（嵌入还要维度）。
                            不选就不给加：这两个值猜不出来，猜错会得到一个永远打不通的行 */}
                        {chosen && (
                          <span className="d-flex align-items-center gap-1 ms-auto">
                            <select className="form-select form-select-sm" style={{ width: 130 }}
                              aria-label={`${item.modelCode} 的用途`} value={pick?.kind ?? ''}
                              onChange={(event) => setPick(item.modelCode, {
                                kind: event.target.value as AssistantModelKind | '',
                              })}>
                              <option value="">选用途…</option>
                              {VENDOR_KIND_CHOICES.map(choice => (
                                <option key={choice} value={choice} disabled={isAdded(item.modelCode, choice)}>
                                  {KIND_LABEL[choice]}{isAdded(item.modelCode, choice) ? '（已加）' : ''}
                                </option>
                              ))}
                            </select>
                            {pick?.kind === 'EMBEDDING' && (
                              <input className="form-control form-control-sm" style={{ width: 110 }}
                                inputMode="numeric" placeholder="维度"
                                aria-label={`${item.modelCode} 的维度`}
                                value={pick.dimension}
                                onChange={(event) => setPick(item.modelCode, { dimension: event.target.value })} />
                            )}
                          </span>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            </>
          )}
        </>
      )}
    </Modal>
  )
}
