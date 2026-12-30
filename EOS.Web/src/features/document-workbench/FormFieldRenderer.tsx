import type { ReactElement } from 'react'
import { Button } from '../../components/ui/Button'
import { ErpBooleanSwitch } from '../../components/common/ErpBooleanSwitch'
import { IconListDetails } from '@tabler/icons-react'
import type { FormFieldDefinition } from './formDefinition'
import { fieldVariant, isFullWidthField, type FieldVariant } from './formFieldKind'
import { FieldHelp } from './FieldHelp'
import { AreaCascade } from './AreaCascade'
import { formatFieldValue } from './fieldFormat'
import { canonicalizeDecimalValue } from './formEditorUtils'
import { fromDateTimeControlValue, toDateTimeControlValue } from './dateTimeValue'

/** 选择器按钮的视口矩形：多来源菜单据此在按钮下方/上方弹出，并把按钮与该边融为一体。 */
export interface ChooserAnchor {
  left: number
  right: number
  top: number
  bottom: number
  width: number
}

interface FormFieldRendererProps {
  field: FormFieldDefinition
  value: string
  error?: string
  onChange: (value: string) => void
  onChoose?: (field: FormFieldDefinition, anchor: ChooserAnchor) => void
  /** 标签右键进入字段设置（仅 canSetup 时传入，传入即启用右键菜单）；x/y 为右键落点坐标 */
  onFieldSetup?: (field: FormFieldDefinition, x: number, y: number) => void
  /** 复合单元格内联模式：不渲染标签与格线，只渲染控件（供复合格 [主][选择][从] 使用） */
  bare?: boolean
  /** 浏览态：全部字段走只读文本渲染 */
  viewing?: boolean
  /** 编辑态也按静态内容展示（虚拟列，或明细中的只读/服务端字段） */
  staticDisplay?: boolean
  /** 当前正在本字段上展开来源菜单：按钮让出该侧边框与圆角，与菜单融为一体 */
  chooserMenuKey?: string | null
  /** 来源菜单的弹出方向（up = 字段贴近屏幕下缘，菜单从按钮上方弹出） */
  chooserMenuDirection?: 'down' | 'up'
  /** 离开控件（失焦）：带正则的字段在此一刻校验内容（空值先按必填判定） */
  onFieldBlur?: (field: FormFieldDefinition, value: string) => void
}

interface ControlProps {
  field: FormFieldDefinition
  value: string
  disabled: boolean
  onChange: (value: string) => void
  /** 离开该控件：带正则的字段在此一刻校验内容（空值先按必填判定） */
  onBlur?: () => void
  /** 布尔控件是否显示「是/否」文字；电子表格格内只保留开关。 */
  showState?: boolean
  /** 布尔控件紧凑模式：轨道缩到 26×16，不撑高表格行。 */
  compact?: boolean
}

const controlClassName = (error?: string) => `form-control${error ? ' is-invalid' : ''}`

// ===== 控件变体注册表：新控件类型只加条目，不改页面编排 =====

function TextControl({ field, value, disabled, onChange, onBlur, error }: ControlProps & { error?: string }) {
  return (
    <input
      type="text"
      className={controlClassName(error)}
      value={value}
      maxLength={field.maxLength ?? undefined}
      // 格式要求用控件自身的 pattern 表达，不在下方另起一行显示正则文本：
      // 浏览器可据此原生长度/格式提示，正则细节不外显到界面上
      pattern={field.regex ?? undefined}
      placeholder={field.placeholder ?? undefined}
      disabled={disabled}
      onChange={event => onChange(event.target.value)}
      onBlur={onBlur}
    />
  )
}

/** decimal 变体：文本框 + inputmode，失焦按 DISPLAY_FORMAT 展示格式化；保存前经 canonicalizeDecimalValue 规范化 */
function DecimalControl({ field, value, disabled, onChange, onBlur, error }: ControlProps & { error?: string }) {
  const handleBlur = () => {
    if (disabled) return
    const canonical = canonicalizeDecimalValue(value)
    // 不可解析（含货币符号等）保留原值交由校验报错；可解析则套 DISPLAY_FORMAT 展示
    if (canonical && Number.isFinite(Number(canonical))) {
      const formatted = formatFieldValue(Number(canonical), field.dataType, field.displayFormat, { numericRole: field.numericRole })
      const next = formatted === '' ? canonical : formatted
      if (next !== value) onChange(next)
    }
    // 格式化之后再报校验结论：报的是用户终将看到的那串内容
    onBlur?.()
  }
  return (
    <input
      type="text"
      inputMode="decimal"
      className={controlClassName(error)}
      value={value}
      maxLength={field.maxLength ?? undefined}
      placeholder={field.placeholder ?? undefined}
      disabled={disabled}
      onChange={event => onChange(event.target.value)}
      onBlur={handleBlur}
    />
  )
}

function DateControl({ field, value, disabled, onChange, onBlur, error }: ControlProps & { error?: string }) {
  return (
    <input
      type="date"
      className={controlClassName(error)}
      value={toDateTimeControlValue(field.dataType, value)}
      disabled={disabled}
      onChange={event => onChange(fromDateTimeControlValue(event.target.value))}
      onBlur={onBlur}
    />
  )
}

/** datetime 变体：datetime-local + 秒分量；提交 yyyy-MM-ddTHH:mm:ss 本地朴素串 */
function DateTimeControl({ field, value, disabled, onChange, onBlur, error }: ControlProps & { error?: string }) {
  return (
    <input
      type="datetime-local"
      step={1}
      className={controlClassName(error)}
      value={toDateTimeControlValue(field.dataType, value)}
      disabled={disabled}
      onChange={event => onChange(fromDateTimeControlValue(event.target.value))}
      onBlur={onBlur}
    />
  )
}

/** 多行文本：高度按版式行高（ROW_SPAN）给——版式说 3 行高就真的是 3 行高 */
function TextareaControl({ field, value, disabled, onChange, onBlur, error }: ControlProps & { error?: string }) {
  const rowSpan = Math.max(2, field.rowSpan ?? 2)
  return (
    <textarea
      className={controlClassName(error)}
      rows={rowSpan}
      style={{ minHeight: `calc(var(--erp-form-control-height, 32px) * ${rowSpan})` }}
      value={value}
      maxLength={field.maxLength ?? undefined}
      placeholder={field.placeholder ?? undefined}
      disabled={disabled}
      onChange={event => onChange(event.target.value)}
      onBlur={onBlur}
    />
  )
}

function SelectControl({ field, value, disabled, onChange, onBlur, error }: ControlProps & { error?: string }) {
  return (
    <select
      className={`form-select${error ? ' is-invalid' : ''}`}
      value={value}
      disabled={disabled}
      onChange={event => onChange(event.target.value)}
      onBlur={onBlur}
    >
      {value === '' ? <option value="">{field.placeholder || '请选择'}</option> : null}
      {field.options.map(option => (
        <option key={option.value} value={option.value} disabled={option.disabled === true}>{option.label}</option>
      ))}
    </select>
  )
}

function CheckboxControl({ field, value, disabled, onChange, error, showState = true, compact = false }: ControlProps & { error?: string }) {
  return (
    <ErpBooleanSwitch
      label={field.label}
      checked={value === '1' || value === 'true'}
      disabled={disabled}
      invalid={Boolean(error)}
      showState={showState}
      compact={compact}
      onChange={checked => onChange(checked ? '1' : '0')}
    />
  )
}

const CONTROL_RENDERERS: Record<FieldVariant, (props: ControlProps & { error?: string }) => ReactElement> = {
  text: TextControl,
  decimal: DecimalControl,
  date: DateControl,
  datetime: DateTimeControl,
  textarea: TextareaControl,
  select: SelectControl,
  checkbox: CheckboxControl,
}

export function FormFieldRenderer({ field, value, error, onChange, onChoose, onFieldSetup, bare = false, viewing = false, staticDisplay = false, chooserMenuKey = null, chooserMenuDirection = 'down', onFieldBlur }: FormFieldRendererProps) {
  const variant = fieldVariant(field)
  const hasChooser = variant !== 'select' && Boolean(onChoose) && field.choosers.some(source => source.active && source.table)
  // 只读文本触发条件：浏览态全量；编辑/新增态仅 serverFilled 且无选择器的字段
  // 渲染只读文本（审计列/批核/结案字段不渲染输入框）。isReadonly/displayOnly 从字段渲染只读控件
  // （disabled 输入框）以保持组合字段左右宽度协调；带选择器的联动字段（CURR_ID/TAX_ID）
  // 保留只读框+可用选择按钮。
  const readOnlyStatic = viewing || staticDisplay || field.isVirtual || (field.serverFilled && !hasChooser)
  // 数据仅可选入（FIELDS.ONLY_CHOOSE）：值只能由选择器回填，键盘与粘贴一律不收。
  // 必须真有一个可用的选择入口才锁——没有入口还锁，字段就永远填不上（存量里存在
  // ONLY_CHOOSE=1 却没配数据来源的字段，那是元数据缺口，界面不替它兜成死结）；
  // 下拉、复选与日期本身就是选择控件，无需再加锁。
  // 只读/服务端填充的字段本来就 disabled（联动列由选择器带出），不靠这条再去锁，
  // 否则"必填星号该不该出现"会与只读口径打架。
  const chooseOnlyLocked = !readOnlyStatic && !field.isReadonly && !field.serverFilled
    && field.onlyChoose && hasChooser
    && (variant === 'text' || variant === 'decimal' || variant === 'textarea')
  const disabled = !readOnlyStatic && (field.isReadonly || field.serverFilled || chooseOnlyLocked)
  // 只读联动字段的选择按钮仍可用；serverFilled 无选择器时按钮无意义
  const chooserDisabled = field.serverFilled && !hasChooser
  // 本字段的来源菜单正展开：按钮让出朝向菜单的那侧边框与圆角（与菜单顶/底边融为一体）
  const menuOpen = chooserMenuKey === field.key

  let control: ReactElement
  if (readOnlyStatic && variant === 'checkbox') {
    // 浏览态布尔：渲染禁用的开关（勾选反映状态）
    control = CONTROL_RENDERERS.checkbox({
      field,
      value,
      disabled: true,
      onChange: () => {},
      error,
      showState: !bare,
      compact: bare,
    })
  } else if (readOnlyStatic) {
    // 只读文本（非复选框字段）
    const display = formatFieldValue(value, field.dataType, field.displayFormat, { numericRole: field.numericRole })
    control = (
      <span className={`erp-form-static${display ? '' : ' is-empty'}`} title={display || undefined}>
        {display || '—'}
      </span>
    )
  } else if (field.area) {
    control = <AreaCascade value={value} onChange={onChange} disabled={disabled} />
  } else {
    control = CONTROL_RENDERERS[variant]({
      field,
      value,
      disabled,
      onChange,
      error,
      showState: !bare,
      compact: bare,
      onBlur: onFieldBlur ? () => onFieldBlur(field, value) : undefined,
    })
  }

  const container = (
    <div
      className={`erp-form-control${readOnlyStatic ? ' is-static' : ''}`}
      data-field-key={field.key}
      // 锁住的输入框点不进也打不了字，原因写在容器上：悬停能看到"为什么不能输"，而不是一个哑掉的格子
      title={chooseOnlyLocked ? '该字段只能通过选择器录入' : undefined}
    >
      <div className="d-flex erp-control-row">
        {control}
        {hasChooser && !readOnlyStatic ? (
          <Button
            size="sm"
            variant="secondary"
            className={`erp-chooser-btn${menuOpen ? (chooserMenuDirection === 'up' ? ' is-menu-open-up' : ' is-menu-open') : ''}`}
            aria-label="选择"
            title={`选择${field.label}`}
            disabled={chooserDisabled}
            onClick={event => onChoose?.(field, event.currentTarget.getBoundingClientRect())}
          >
            <IconListDetails size={18} />
          </Button>
        ) : null}
      </div>
      {error ? <div className="invalid-feedback d-block">{error}</div> : null}
    </div>
  )
  if (bare) return container
  const fullWidth = isFullWidthField(field)
  const className = [
    'erp-form-field',
    fullWidth ? 'is-full' : '',
    readOnlyStatic ? 'is-static' : '',
    !readOnlyStatic && disabled ? 'is-readonly' : '',
    error ? 'has-error' : '',
  ].filter(Boolean).join(' ')
  return (
    <div className={className} data-field-key={field.key}>
      <div className="erp-form-label-row">
        <label
          className="erp-form-label"
          title={field.label}
          onContextMenu={onFieldSetup ? event => { event.preventDefault(); onFieldSetup(field, event.clientX, event.clientY) } : undefined}
        >
          {/* 只能选入的字段只是"不能手输"，仍然要用户填（选择器），必填星号照常显示 */}
          {field.label}{!readOnlyStatic && variant !== 'checkbox' && (!disabled || chooseOnlyLocked) && field.isRequired ? ' *' : ''}
        </label>
        {field.help ? <FieldHelp help={field.help} label={field.label} /> : null}
      </div>
      {container}
    </div>
  )
}
